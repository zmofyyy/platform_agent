import type { NormalizedEvent } from "./event.ts";
import type { AgentRole, Workflow, WorkflowStep } from "./workflow.ts";

export interface Assignment {
  role: string;
  agent: AgentRole;
  step: WorkflowStep;
  index: number;
}

/** Stage 03 — route an event to the roles that should work on it. */
export function route(workflow: Workflow, event: NormalizedEvent): Assignment[] {
  const assigned = new Set<string>();
  for (const rule of workflow.routing.rules ?? []) {
    if (evaluateCondition(rule.when, event)) {
      for (const role of rule.assign ?? []) assigned.add(role);
      break;
    }
  }
  if (assigned.size === 0) {
    for (const role of workflow.routing.default ?? []) assigned.add(role);
  }
  if (assigned.size === 0) return [];

  const byRole = new Map(workflow.agents.map((a) => [a.role, a]));
  const out: Assignment[] = [];
  workflow.steps.forEach((step, index) => {
    if (!assigned.has(step.agent)) return;
    const agent = byRole.get(step.agent);
    if (!agent) return;
    out.push({ role: step.agent, agent, step, index });
  });
  return out;
}

/**
 * Tiny condition language used by routing rules:
 *   labels contains 'bug' && paths match 'src/**'
 * Supports contains / match / = over labels, paths, type, sender, repo, title, source.
 */
export function evaluateCondition(expr: string, event: NormalizedEvent): boolean {
  if (!expr || !expr.trim()) return true;
  const clauses = expr.split("&&").map((c) => c.trim()).filter(Boolean);
  return clauses.every((clause) => evaluateClause(clause, event));
}

function evaluateClause(clause: string, event: NormalizedEvent): boolean {
  let negate = false;
  let body = clause;
  if (/^not\s+/i.test(body)) {
    negate = true;
    body = body.replace(/^not\s+/i, "");
  }
  const m = /^([a-zA-Z_]+)\s+(contains|match|equals?)\s+'([^']*)'$/.exec(body);
  if (!m) return false;
  const [, field, op, value] = m;
  const actual = fieldValue(field, event);
  let hit = false;
  if (op === "contains") {
    hit = actual.some((v) => v.includes(value));
  } else if (op === "match") {
    hit = actual.some((v) => globToRegExp(value).test(v));
  } else {
    hit = actual.some((v) => v === value);
  }
  return negate ? !hit : hit;
}

function fieldValue(field: string, event: NormalizedEvent): string[] {
  switch (field) {
    case "labels": return event.labels;
    case "paths": return event.paths;
    case "type": return [event.type];
    case "sender": return [event.sender];
    case "repo": return event.repo ? [event.repo] : [];
    case "title": return event.title ? [event.title] : [];
    case "source": return [event.source];
    default: return [];
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}
