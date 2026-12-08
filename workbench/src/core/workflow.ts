import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { ConfigApprovalPolicy, ConfigSandbox } from "./wire.ts";
import type { Rule } from "./rules.ts";

export type UnknownSenderPolicy = "hold_for_approval" | "reject";
export type WorkflowMode = "authorized" | "unknown_sender" | "observe";
export type ThreadPolicy = "ephemeral_per_task" | "persistent_per_conversation";

export interface TriggerSource {
  type: string;
  events?: string[];
  filter?: string;
  dedupe?: { key?: string; ttl?: string };
  /** authorization rules; first match wins */
  rules?: Rule[];
  /** mention that addresses the agent, e.g. "@codex" */
  agentMention?: string;
  /** this source's own allowed list */
  allowedSenders?: string[];
  /** bot identities on this source */
  bots?: string[];
  /** webhook sources receive pushes, im sources are polled */
  kind?: "webhook" | "im";
  provider?: string;
  pollSeconds?: number;
  transport?: "cli" | "http";
  command?: string;
  url?: string;
  token?: string;
  channels?: string[];
  listen?: "mentions" | "all";
}

export interface PolicyConfig {
  sender: { allow: string[]; unknown: UnknownSenderPolicy };
  mode: WorkflowMode;
  approvalPolicy: ConfigApprovalPolicy;
  approvalsReviewer: "user" | "auto_review";
  sandbox: ConfigSandbox;
  budget: { maxTurns?: number; maxTokens?: number; maxMinutes?: number };
  concurrency: { maxRunning?: number; perRepo?: number };
}

export interface AgentRole {
  role: string;
  model?: string;
  effort?: string;
  instructions: string;
  sandbox?: ConfigSandbox;
  outputSchema?: string;
}

export interface RoutingRule { when: string; assign: string[] }

export interface RoutingConfig {
  rules?: RoutingRule[];
  default?: string[];
  threadPolicy?: ThreadPolicy;
}

export interface WorkflowStep {
  id: string;
  agent: string;
  needs?: string[];
  parallel?: boolean;
  via?: "turn/start" | "review/start";
}

export interface DeliveryTarget {
  type: string;
  on?: string[];
  requireHumanReview?: boolean;
  channel?: string;
}

export interface Workflow {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { sources: TriggerSource[] };
  policy: PolicyConfig;
  agents: AgentRole[];
  routing: RoutingConfig;
  steps: WorkflowStep[];
  delivery: DeliveryTarget[];
}

const MODES: WorkflowMode[] = ["authorized", "unknown_sender", "observe"];
const APPROVALS: ConfigApprovalPolicy[] = ["untrusted", "onRequest", "never"];

export function parseWorkflow(text: string, sourcePath = "<inline>"): Workflow {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new Error(`${sourcePath}: YAML parse failed — ${(err as Error).message}`);
  }
  return validateWorkflow(raw, sourcePath);
}

export function loadWorkflow(path: string): Workflow {
  return parseWorkflow(readFileSync(path, "utf8"), path);
}

export function validateWorkflow(raw: unknown, sourcePath = "<inline>"): Workflow {
  const fail = (msg: string): never => {
    throw new Error(`${sourcePath}: ${msg}`);
  };
  if (!raw || typeof raw !== "object") return fail("workflow must be an object");
  const w = raw as Record<string, unknown>;
  if (typeof w.id !== "string" || !w.id) return fail("missing id");
  if (typeof w.name !== "string" || !w.name) return fail("missing name");

  const policy = (w.policy ?? {}) as Record<string, unknown>;
  const sender = (policy.sender ?? {}) as Record<string, unknown>;
  const mode = (policy.mode ?? "authorized") as WorkflowMode;
  if (!MODES.includes(mode)) return fail(`invalid policy.mode: ${String(policy.mode)}`);
  const approvalPolicy = (policy.approvalPolicy ?? "onRequest") as ConfigApprovalPolicy;
  if (!APPROVALS.includes(approvalPolicy)) return fail(`invalid policy.approvalPolicy: ${String(policy.approvalPolicy)}`);
  const reviewer = (policy.approvalsReviewer ?? "user") as "user" | "auto_review";
  if (reviewer !== "user" && reviewer !== "auto_review") return fail(`invalid policy.approvalsReviewer: ${String(reviewer)}`);
  const unknown = (sender.unknown ?? "hold_for_approval") as UnknownSenderPolicy;
  if (unknown !== "hold_for_approval" && unknown !== "reject") return fail(`invalid policy.sender.unknown: ${String(unknown)}`);
  const sandbox = (policy.sandbox ?? { type: "workspaceWrite" }) as ConfigSandbox;
  if (!sandbox || typeof sandbox !== "object" || !("type" in sandbox)) return fail("policy.sandbox is missing type");

  const agents = (w.agents ?? []) as AgentRole[];
  if (!Array.isArray(agents) || agents.length === 0) return fail("agents must not be empty");
  for (const a of agents) {
    if (!a?.role) return fail("an agent entry is missing role");
    if (typeof a.instructions !== "string") return fail(`agent ${a.role} is missing instructions`);
  }
  const roles = new Set(agents.map((a) => a.role));

  const routing = (w.routing ?? {}) as RoutingConfig;
  for (const rule of routing.rules ?? []) {
    for (const role of rule.assign ?? []) {
      if (!roles.has(role)) return fail(`routing rule references an unknown role: ${role}`);
    }
  }
  for (const role of routing.default ?? []) {
    if (!roles.has(role)) return fail(`routing.default references an unknown role: ${role}`);
  }

  const steps = (w.steps ?? []) as WorkflowStep[];
  const stepIds = new Set<string>();
  for (const s of steps) {
    if (!s?.id) return fail("a step entry is missing id");
    if (stepIds.has(s.id)) return fail(`duplicate step id: ${s.id}`);
    stepIds.add(s.id);
    if (!roles.has(s.agent)) return fail(`step ${s.id} references an unknown role: ${s.agent}`);
    for (const need of s.needs ?? []) {
      if (!stepIds.has(need)) return fail(`step ${s.id} depends on a missing step: ${need}`);
    }
  }

  return {
    id: w.id,
    name: w.name,
    enabled: w.enabled !== false,
    trigger: { sources: ((w.trigger as any)?.sources ?? []) as TriggerSource[] },
    policy: {
      sender: { allow: (sender.allow ?? []) as string[], unknown },
      mode,
      approvalPolicy,
      approvalsReviewer: reviewer,
      sandbox,
      budget: (policy.budget ?? {}) as PolicyConfig["budget"],
      concurrency: (policy.concurrency ?? {}) as PolicyConfig["concurrency"],
    },
    agents,
    routing: {
      rules: routing.rules ?? [],
      default: routing.default ?? [],
      threadPolicy: routing.threadPolicy ?? "persistent_per_conversation",
    },
    steps,
    delivery: (w.delivery ?? []) as DeliveryTarget[],
  };
}
