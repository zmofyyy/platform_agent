import type { RunResult, TurnOutcome } from "./orchestrator.ts";
import type { Decision } from "./policy.ts";
import type { InboxItem } from "./inbox.ts";

/** Ticket stages, mirroring dsh-superagent: one stage per Ticket, first match wins. */
export type TicketStage =
  | "awaiting-review"
  | "blocked"
  | "queued"
  | "waiting"
  | "working"
  | "ended";

export const STAGE_LABELS: Record<TicketStage, string> = {
  "awaiting-review": "Awaiting review",
  blocked: "Blocked · Failed",
  queued: "Queued",
  waiting: "Waiting for a trigger",
  working: "Working",
  ended: "Ended",
};

export interface TicketAssignment {
  role: string;
  threadId: string;
  turnId: string;
  status: string;
  approvals: number;
  resumed: boolean;
  output: string;
  error?: string;
}

export interface TicketMandate {
  policyVersion: string;
  scope: string;
  strength: "explicit" | "inferred" | "not_admitted";
  sender: string;
  matchedRule: string;
  approvalPolicy: string;
}

export interface TicketDelivery {
  target: string;
  status: string;
  inboxItemId?: string;
}

export interface Ticket {
  id: string;
  title: string;
  source: string;
  actor: string;
  at: string;
  mode: string;
  state: "open" | "ended";
  stage: TicketStage;
  stageLabel: string;
  needsHuman: boolean;
  attention?: string;
  mandate: TicketMandate;
  assignments: TicketAssignment[];
  deliveries: TicketDelivery[];
  conversationKey: string;
}

export interface TriggerRecord {
  id: string;
  at: string;
  source: string;
  type: string;
  actor: string;
  title: string;
  outcome: "accept" | "filtered" | "stop";
  reason: string;
  ticketId?: string;
}

export interface DecisionRecord {
  at: string;
  triggerId: string;
  outcome: "accept" | "filtered" | "stop";
  strength: "explicit" | "inferred" | "not_admitted";
  reason: string;
  matchedRule: string;
  ticketId?: string;
}

/** Ticket ids must survive history trimming, so they derive from the event id. */
export function ticketIdFor(eventId: string): string {
  return "tkt-" + eventId.replace(/[^a-zA-Z0-9._-]/g, "-");
}

export function strengthOf(decision: Decision): TicketMandate["strength"] {
  return decision.strength ?? (decision.mode === "authorized" ? "explicit" : decision.mode === "observe" ? "not_admitted" : "inferred");
}

export function deriveTickets(runs: RunResult[], inbox: InboxItem[]): Ticket[] {
  const pendingById = new Map<string, InboxItem>();
  for (const item of inbox) {
    if (item.status === "pending") pendingById.set(item.id, item);
  }

  return runs.map((run) => {
    const assignments: TicketAssignment[] = run.outcomes.map((o: TurnOutcome) => ({
      role: o.role,
      threadId: o.threadId,
      turnId: o.turnId,
      status: o.status,
      approvals: o.approvals,
      resumed: o.resumed,
      output: o.output,
      error: o.error,
    }));
    const deliveries: TicketDelivery[] = run.deliveries.map((d) => ({
      target: d.target,
      status: d.status,
      inboxItemId: d.inboxItemId,
    }));
    const pendingReview = deliveries.filter((d) => d.inboxItemId && pendingById.has(d.inboxItemId));
    const failed = assignments.filter((a) => a.status === "failed" || a.status === "timeout" || a.status === "interrupted");
    const running = assignments.filter((a) => a.status === "inProgress");
    const allDone = assignments.length > 0 && assignments.every((a) => a.status === "completed");

    let stage: TicketStage;
    let attention: string | undefined;
    if (pendingReview.length > 0) {
      stage = "awaiting-review";
      attention = "Needs your review before it can close";
    } else if (failed.length > 0) {
      stage = "blocked";
      attention = failed[0].error ?? failed[0].role + " did not finish";
    } else if (assignments.length === 0) {
      stage = "queued";
    } else if (running.length > 0) {
      stage = "working";
    } else if (allDone) {
      stage = "ended";
    } else {
      stage = "waiting";
    }

    return {
      id: ticketIdFor(run.event.id),
      title: run.event.title ?? run.event.type,
      source: run.event.source,
      actor: run.event.sender,
      at: run.event.receivedAt,
      mode: run.decision.mode,
      state: stage === "ended" ? "ended" : "open",
      stage,
      stageLabel: STAGE_LABELS[stage],
      needsHuman: stage === "awaiting-review" || stage === "blocked",
      attention,
      mandate: {
        policyVersion: "policy@v1",
        scope: run.decision.sandbox.type,
        strength: strengthOf(run.decision),
        sender: run.event.sender,
        matchedRule: run.decision.rule ?? run.decision.matchedRule,
        approvalPolicy: run.decision.approvalPolicy,
      },
      assignments,
      deliveries,
      conversationKey: run.event.conversationId ?? run.event.id,
    };
  });
}

export function deriveTriggers(runs: RunResult[]): TriggerRecord[] {
  return runs.map((run) => ({
    id: run.event.id,
    at: run.event.receivedAt,
    source: run.event.source,
    type: run.event.type,
    actor: run.event.sender,
    title: run.event.title ?? run.event.type,
    outcome: run.decision.denied ? "stop" : run.skipped ? "filtered" : "accept",
    reason: run.decision.reason,
    ticketId: run.outcomes.length || run.deliveries.length ? ticketIdFor(run.event.id) : undefined,
  }));
}

export function deriveDecisions(runs: RunResult[]): DecisionRecord[] {
  return runs.map((run) => ({
    at: run.event.receivedAt,
    triggerId: run.event.id,
    outcome: run.decision.denied ? "stop" : run.skipped ? "filtered" : "accept",
    strength: strengthOf(run.decision),
    reason: run.decision.reason,
    matchedRule: run.decision.matchedRule,
    ticketId: run.outcomes.length || run.deliveries.length ? ticketIdFor(run.event.id) : undefined,
  }));
}

export interface PanelMetrics {
  last24h: { triggers: number; accepted: number; filtered: number; tickets: number; needingHuman: number };
  load: { repo: string; running: number }[];
  sourceCounts: { id: string; received: number; filtered: number; enabled: boolean }[];
}

export function deriveMetrics(
  runs: RunResult[],
  tickets: Ticket[],
  sources: { id: string; enabled: boolean }[],
): PanelMetrics {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recent = runs.filter((r) => Date.parse(r.event.receivedAt) >= cutoff);
  const loadMap = new Map<string, number>();
  for (const t of tickets) {
    if (t.stage !== "working") continue;
    loadMap.set(t.source, (loadMap.get(t.source) ?? 0) + 1);
  }
  const sourceCounts = sources.map((source) => {
    const mine = recent.filter((r) => r.event.source === source.id);
    return {
      id: source.id,
      received: mine.length,
      filtered: mine.filter((r) => r.skipped || r.decision.denied).length,
      enabled: source.enabled,
    };
  });
  return {
    last24h: {
      triggers: recent.length,
      accepted: recent.filter((r) => !r.skipped && !r.decision.denied).length,
      filtered: recent.filter((r) => r.skipped || r.decision.denied).length,
      tickets: tickets.length,
      needingHuman: tickets.filter((t) => t.needsHuman).length,
    },
    load: [...loadMap.entries()].map(([repo, running]) => ({ repo, running })),
    sourceCounts,
  };
}
