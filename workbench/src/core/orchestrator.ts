import type { Json, RpcNotification, RpcRequest } from "../appserver/types.ts";
import { NOTIFICATIONS, SERVER_REQUESTS } from "../appserver/types.ts";
import type { AppServerClient } from "../appserver/client.ts";
import type { RepoProcessPool } from "../appserver/process-pool.ts";
import { decide } from "./policy.ts";
import { matchesTrigger } from "./trigger.ts";
import type { Decision } from "./policy.ts";
import { route } from "./dispatcher.ts";
import type { Assignment } from "./dispatcher.ts";
import { normalizeEvent } from "./event.ts";
import type { NormalizedEvent, RawEvent } from "./event.ts";
import type { TraceStore } from "./store.ts";
import type { DeliveryTarget, Workflow } from "./workflow.ts";
import { ThreadRegistry } from "./threads.ts";
import type { SourceRegistry } from "./sources.ts";
import { Inbox } from "./inbox.ts";
import { deliver } from "./delivery.ts";
import { toWireApprovalPolicy, toWireSandboxMode, toWireSandboxPolicy } from "./wire.ts";
import type { ApprovalCenter } from "./approvals.ts";

export interface DeliveryRecord {
  target: string;
  channel?: string;
  summary: string;
  humanReview: boolean;
  status: "delivered" | "pending" | "skipped";
}

export interface TurnOutcome {
  role: string;
  threadId: string;
  turnId: string;
  status: string;
  output: string;
  diff?: string;
  approvals: number;
  resumed: boolean;
  error?: string;
}

export interface RunResult {
  event: NormalizedEvent;
  decision: Decision;
  assignments: Assignment[];
  outcomes: TurnOutcome[];
  deliveries: DeliveryRecord[];
  skipped?: string;
}

export interface OrchestratorOptions {
  workflow: Workflow;
  pool: RepoProcessPool;
  store: TraceStore;
  approvals: ApprovalCenter;
  threads?: ThreadRegistry;
  inbox?: Inbox;
  /** Runtime event-source registry (overrides the workflow trigger list when present). */
  sources?: SourceRegistry;
  cwdForRepo?: (repo: string) => string;
  deliver?: (target: DeliveryTarget, summary: string, event: NormalizedEvent) => DeliveryRecord | Promise<DeliveryRecord>;
}

interface Sink {
  repo: string;
  turnId: string;
  threadId: string;
  deltas: string[];
  diff?: string;
  status: string;
  approvals: number;
  finished: boolean;
  errors: string[];
  warnings: string[];
  lastError?: string;
  done: Promise<void>;
  resolveDone: () => void;
}

/**
 * Sinks are scoped per repo process AND turn: thread/turn ids are only unique
 * inside one app-server, and the workbench runs one process per repository.
 */
function sinkKey(repo: string, turnId: string): string {
  return `${repo}::${turnId}`;
}

/**
 * The four-stage pipeline: source -> policy -> execution -> delivery.
 * Notifications from every repo process are funnelled into per-turn sinks.
 */
export class Orchestrator {
  #sinks = new Map<string, Sink>();
  #currentDecision: Decision | undefined;
  #orphans = new Map<string, RpcNotification[]>();
  #runs: RunResult[] = [];
  #threads: ThreadRegistry;
  #inbox: Inbox;

  #opts: OrchestratorOptions;

  constructor(opts: OrchestratorOptions) {
    this.#opts = opts;
    this.#threads = opts.threads ?? new ThreadRegistry();
    this.#inbox = opts.inbox ?? new Inbox();
  }

  get threadRegistry(): ThreadRegistry { return this.#threads; }

  /** Recent runs (most recent last), for the workbench dashboard. */
  get runs(): RunResult[] { return [...this.#runs]; }

  get inbox(): Inbox { return this.#inbox; }

  /** Entry point: feed a raw listener payload through the whole pipeline. */
  async handle(raw: RawEvent): Promise<RunResult> {
    const event = normalizeEvent(raw);
    this.#opts.store.append("source", `Event arrived: ${event.source}/${event.type} from ${event.sender}`, {
      id: event.id,
      repo: event.repo ?? null,
    });

    const trigger = matchesTrigger(this.#opts.workflow, event, this.#opts.sources);
    if (!trigger.matched) {
      this.#opts.store.append("source", `Not entering the pipeline: ${trigger.reason}`);
      return {
        event,
        decision: {
          mode: "observe",
          approvalPolicy: "never",
          sandbox: { type: "readOnly" },
          approvalsReviewer: "user",
          reason: trigger.reason,
          matchedRule: "trigger",
          denied: true,
        },
        assignments: [],
        outcomes: [],
        deliveries: [],
        skipped: trigger.reason,
      };
    }
    this.#opts.store.append("source", `Trigger matched: ${trigger.reason}`);

    const decision = decide(this.#opts.workflow, event, this.#opts.sources);
    this.#opts.store.append("policy", `Decision: ${decision.mode} · ${decision.reason}`, {
      approvalPolicy: decision.approvalPolicy,
      sandbox: decision.sandbox as unknown as Json,
      denied: decision.denied,
    });
    if (decision.denied) {
      this.#opts.store.append("delivery", "Rejected by policy, no codex session started");
      const denied: RunResult = { event, decision, assignments: [], outcomes: [], deliveries: [], skipped: "policy denied" };
      this.#runs.push(denied);
      this.#trimRuns();
      return denied;
    }

    const assignments = route(this.#opts.workflow, event);
    if (assignments.length === 0) {
      this.#opts.store.append("execution", "Routing matched no role, the task ends here");
      const empty: RunResult = { event, decision, assignments: [], outcomes: [], deliveries: [], skipped: "no assignment" };
      this.#runs.push(empty);
      this.#trimRuns();
      return empty;
    }

    const maxTurns = this.#opts.workflow.policy.budget.maxTurns ?? Infinity;
    const outcomes: TurnOutcome[] = [];
    let rootTurnId: string | undefined;
    for (const assignment of assignments) {
      if (outcomes.length >= maxTurns) {
        this.#opts.store.append("execution", `Turn budget ${maxTurns} reached, skipping ${assignment.role}`);
        break;
      }
      const outcome = await this.#runTurn(assignment, event, decision, outcomes, rootTurnId);
      outcomes.push(outcome);
      rootTurnId ??= outcome.turnId;
    }

    const summary = summarize(outcomes);
    const delivery = await deliver(
      this.#opts.workflow,
      event,
      summary,
      { outcomes },
      this.#inbox,
      this.#opts.store,
    );
    const deliveries = delivery.records;
    this.#opts.store.append("delivery", `Delivery finished: ${deliveries.map((d) => d.target).join(", ") || "none"}`, {
      humanReview: deliveries.some((d) => d.humanReview),
    });

    this.#runs.push({ event, decision, assignments, outcomes, deliveries });
    this.#trimRuns();
    return { event, decision, assignments, outcomes, deliveries };
  }

  #trimRuns(): void {
    if (this.#runs.length > 25) this.#runs.splice(0, this.#runs.length - 25);
  }

  /** Route a notification into the sink of its turn. */
  onNotification(repo: string, n: RpcNotification): void {
    const params = (n.params ?? {}) as Record<string, Json | undefined>;
    const turnId = (params.turnId as string | undefined) ?? (params.turn as { id?: string } | undefined)?.id;
    if (!turnId) return;
    const threadId = (params.threadId as string | undefined) ?? "";
    const key = sinkKey(repo, turnId);
    const sink = this.#sinks.get(key) ?? this.#findByTurnId(turnId);
    if (!sink) {
      const buf = this.#orphans.get(key) ?? [];
      if (buf.length < 500) buf.push(n);
      this.#orphans.set(key, buf);
      return;
    }
    this.#apply(sink, n, params);
  }

  /** Fallback lookup when a notification arrives without a thread id. */
  #findByTurnId(repo: string, turnId: string): Sink | undefined {
    for (const sink of this.#sinks.values()) {
      if (sink.repo === repo && sink.turnId === turnId && !sink.finished) return sink;
    }
    return undefined;
  }

  /** Answer server-initiated requests (approvals) through the approval center. */
  async onServerRequest(repo: string, r: RpcRequest): Promise<Json> {
    const params = (r.params ?? {}) as Record<string, Json | undefined>;
    const turnId = params.turnId as string | undefined;
    if (turnId) {
      const sink = this.#sinks.get(sinkKey(repo, turnId)) ?? this.#findByTurnId(repo, turnId);
      if (sink) sink.approvals += 1;
    }
    const isApproval = r.method === SERVER_REQUESTS.commandApproval || r.method === SERVER_REQUESTS.fileChangeApproval;
    if (!isApproval) return {};
    const result = await this.#opts.approvals.decide(
      r.method,
      r.params ?? {},
      this.#currentDecision as unknown as Json | undefined,
    );
    this.#opts.store.append("execution", `Approval ${r.method} -> ${result.decision}`, { turnId: turnId ?? null });
    return result as unknown as Json;
  }

  #apply(sink: Sink, n: RpcNotification, params: Record<string, Json | undefined>): void {
    switch (n.method) {
      case NOTIFICATIONS.agentMessageDelta: {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta) sink.deltas.push(delta);
        break;
      }
      case NOTIFICATIONS.itemCompleted: {
        const item = params.item as { type?: string; text?: string } | undefined;
        if (item?.type === "agentMessage" && item.text && sink.deltas.length === 0) sink.deltas.push(item.text);
        break;
      }
      case NOTIFICATIONS.fileChangePatchUpdated: {
        const patch = typeof params.patch === "string" ? params.patch : "";
        if (patch) sink.diff = (sink.diff ?? "") + patch;
        break;
      }
      case NOTIFICATIONS.turnDiffUpdated: {
        const diff = typeof params.diff === "string" ? params.diff : "";
        if (diff) sink.diff = diff;
        break;
      }
      case NOTIFICATIONS.turnCompleted: {
        const turn = params.turn as { status?: string } | undefined;
        sink.status = turn?.status ?? "completed";
        sink.finished = true;
        sink.resolveDone();
        break;
      }
      case NOTIFICATIONS.error: {
        const error = params.error as { message?: string } | undefined;
        const willRetry = params.willRetry === true;
        const message = (error?.message ?? "unknown error") + (willRetry ? " (will retry)" : "");
        sink.errors.push(message);
        sink.lastError = message;
        this.#opts.store.append("execution", "codex error: " + message, { turnId: sink.turnId });
        if (!willRetry) {
          sink.status = "failed";
          sink.finished = true;
          sink.resolveDone();
        }
        break;
      }
      case NOTIFICATIONS.warning: {
        const message = typeof params.message === "string" ? params.message : "warning";
        sink.warnings.push(message);
        this.#opts.store.append("execution", "codex warning: " + message, { turnId: sink.turnId });
        break;
      }
      default:
        break;
    }
  }

  #ensureSink(repo: string, turnId: string, threadId: string): Sink {
    const key = sinkKey(repo, turnId);
    const existing = this.#sinks.get(key);
    if (existing && !existing.finished) return existing;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const sink: Sink = {
      repo,
      turnId,
      threadId,
      deltas: [],
      status: "inProgress",
      approvals: 0,
      errors: [],
      warnings: [],
      done,
      resolveDone,
      finished: false,
    };
    this.#sinks.set(key, sink);
    const buffered = this.#orphans.get(key);
    if (buffered) {
      for (const n of buffered) this.#apply(sink, n, (n.params ?? {}) as Record<string, Json | undefined>);
      this.#orphans.delete(key);
    }
    return sink;
  }

  async #runTurn(
    assignment: Assignment,
    event: NormalizedEvent,
    decision: Decision,
    previous: TurnOutcome[],
    rootTurnId: string | undefined,
  ): Promise<TurnOutcome> {
    const repo = event.repo ?? "default";
    this.#currentDecision = decision;
    const client = await this.#opts.pool.acquire(repo);
    const cwd = this.#opts.cwdForRepo?.(repo) ?? process.cwd();
    // Threads are per conversation, never per repo: two issues in one repo must not share a thread.
    const conversationKey = event.conversationId ?? `${event.repo ?? "default"}#${event.title ?? event.id}`;
    // The interaction tier is part of the key: a thread opened under "authorized" must never be
    // resumed by an "unknown_sender" run (widening trust by accident).
    const tierKey = `${decision.mode}:${conversationKey}`;
    const threadKey = ThreadRegistry.key(repo, assignment.role, tierKey);
    const persistent = (this.#opts.workflow.routing.threadPolicy ?? "persistent_per_conversation") === "persistent_per_conversation";

    let threadId = "";
    let resumed = false;
    const existing = persistent ? this.#threads.get(threadKey) : undefined;
    if (existing) {
      try {
        await client.request("thread/resume", { threadId: existing.threadId });
        threadId = existing.threadId;
        resumed = true;
      } catch {
        threadId = "";
      }
    }
    if (!threadId) {
      const res = await client.request("thread/start", {
        cwd,
        ...(assignment.agent.model ? { model: assignment.agent.model } : {}),
        approvalPolicy: toWireApprovalPolicy(decision.approvalPolicy),
        sandbox: toWireSandboxMode(decision.sandbox),
        developerInstructions: assignment.agent.instructions,
        ephemeral: false,
      });
      threadId = String((res as { thread: { id: string } }).thread.id);
      this.#threads.put({
        threadId,
        role: assignment.role,
        repo,
        conversationKey: tierKey,
        turns: [],
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      });
    }
    this.#opts.store.append("execution", `${assignment.role} uses thread ${threadId}${resumed ? " (resumed)" : " (new)"}`, {
      repo,
      approvalPolicy: decision.approvalPolicy,
    });

    const prompt = buildPrompt(event, assignment, previous);
    const res = await client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
      approvalPolicy: toWireApprovalPolicy(decision.approvalPolicy),
      sandboxPolicy: toWireSandboxPolicy(decision.sandbox),
      ...(assignment.agent.effort ? { effort: assignment.agent.effort } : {}),
      ...(assignment.agent.model ? { model: assignment.agent.model } : {}),
      ...(previous.length ? { parentTurnId: previous[previous.length - 1].turnId } : {}),
      ...(rootTurnId ? { rootTurnId } : {}),
    });
    const turnId = String((res as { turn: { id: string } }).turn.id);
    this.#threads.recordTurn(threadKey, turnId);
    const sink = this.#ensureSink(repo, turnId, threadId);
    const timeoutMs = (this.#opts.workflow.policy.budget.maxMinutes ?? 30) * 60 * 1000;
    const timedOut = await Promise.race([
      sink.done.then(() => false),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timedOut) {
      sink.status = "timeout";
      // The server-side turn keeps running unless we interrupt it - otherwise it could
      // still write files after we gave up on it.
      try {
        await client.request("turn/interrupt", { threadId, turnId });
        this.#opts.store.append("execution", `${assignment.role} turn ${turnId} interrupted`);
      } catch (err) {
        this.#opts.store.append("execution", `${assignment.role} turn ${turnId} interrupt failed: ` + (err as Error).message);
      }
      this.#opts.store.append("execution", `${assignment.role} turn ${turnId} timed out (limit ${Math.round(timeoutMs / 60000)} min)`);
    }

    this.#opts.store.append("execution", `${assignment.role} turn ${turnId} ${sink.status}`, {
      approvals: sink.approvals,
      outputChars: sink.deltas.join("").length,
    });

    const outcome: TurnOutcome = {
      role: assignment.role,
      threadId,
      turnId,
      status: sink.status,
      output: sink.deltas.join(""),
      diff: sink.diff,
      approvals: sink.approvals,
      resumed,
      error: sink.lastError,
    };

    if (assignment.step.via === "review/start") {
      const review = await this.#runReview(client, repo, threadId, assignment, outcome);
      if (review) outcome.output = `${outcome.output}\n${review}`;
    }
    return outcome;
  }

  async #runReview(
    client: AppServerClient,
    repo: string,
    threadId: string,
    assignment: Assignment,
    outcome: TurnOutcome,
  ): Promise<string | undefined> {
    const res = await client.request("review/start", {
      threadId,
      target: { type: "custom", instructions: assignment.agent.instructions },
    });
    const reviewTurnId = String((res as { turn: { id: string } }).turn.id);
    const reviewThreadId = String((res as { reviewThreadId?: string }).reviewThreadId ?? "review");
    const sink = this.#ensureSink(repo, reviewTurnId, reviewThreadId);
    await sink.done;
    this.#opts.store.append("execution", `Independent review finished: ${sink.deltas.join("")}`, { reviewTurnId });
    outcome.status = outcome.status === "completed" ? sink.status : outcome.status;
    return sink.deltas.join("");
  }

  async #deliver(event: NormalizedEvent, summary: string): Promise<DeliveryRecord[]> {
    const records: DeliveryRecord[] = [];
    for (const target of this.#opts.workflow.delivery ?? []) {
      if (this.#opts.deliver) {
        const rec = await this.#opts.deliver(target, summary, event);
        records.push(rec);
        continue;
      }
      const rec: DeliveryRecord = {
        target: target.type,
        channel: target.channel,
        summary,
        humanReview: target.requireHumanReview === true,
        status: target.type === "github.comment" ? "pending" : "delivered",
      };
      if (target.type === "github.comment") {
        this.#opts.store.append("delivery", "GitHub write-back needs credentials and repo access, staying pending");
      }
      records.push(rec);
    }
    return records;
  }
}

function buildPrompt(event: NormalizedEvent, assignment: Assignment, previous: TurnOutcome[]): string {
  const lines = [
    `[Task] ${event.title ?? event.type}`,
    `[Source] ${event.source} · ${event.sender} · ${event.repo ?? "-"}`,
    `[Body] ${event.body}`,
    `[Role] ${assignment.role}`,
  ];
  if (event.labels.length) lines.push(`[Labels] ${event.labels.join(", ")}`);
  if (event.paths.length) lines.push(`[Paths] ${event.paths.join(", ")}`);
  const last = previous[previous.length - 1];
  if (last) lines.push(`[Previous output] ${last.role}: ${last.output}`);
  lines.push(`[Your instructions] ${assignment.agent.instructions}`);
  return lines.join("\n");
}

function summarize(outcomes: TurnOutcome[]): string {
  if (outcomes.length === 0) return "no output";
  return outcomes
    .map((o) => {
      const body = o.output.trim() || (o.error ? "（no output）" : "(no output)");
      const tail = o.status && o.status !== "completed" ? ` [${o.status}]` : "";
      return `${o.role}${tail}: ${body}`;
    })
    .join("\n");
}
