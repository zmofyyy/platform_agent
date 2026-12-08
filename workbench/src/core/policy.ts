import type { ConfigApprovalPolicy } from "./wire.ts";
import type { Sandbox } from "./sandbox.ts";
import { matchRules } from "./rules.ts";
import type { RuleContext } from "./rules.ts";
import type { SourceRegistry } from "./sources.ts";
import type { NormalizedEvent } from "./event.ts";
import type { Workflow } from "./workflow.ts";

export type InteractionMode = "authorized" | "unknown_sender" | "observe";

export interface Decision {
  mode: InteractionMode;
  approvalPolicy: ConfigApprovalPolicy;
  sandbox: Sandbox;
  approvalsReviewer: "user" | "auto_review";
  reason: string;
  matchedRule: string;
  /** how strong this request is */
  strength: "explicit" | "inferred" | "not_admitted";
  /** name of the rule that decided, when a rule table was used */
  rule?: string;
  denied: boolean;
}

/** Stage 02 — permission first. */
export function decide(workflow: Workflow, event: NormalizedEvent, sources?: SourceRegistry): Decision {
  const p = workflow.policy;

  // A source may carry its own authorization rules (dsh-style admission table).
  // First matching rule wins and decides both the tier and the strength.
  const source = sources?.byType(event.source)[0];
  if (source?.rules?.length) {
    const ctx: RuleContext = {
      agentMention: source.agentMention,
      allowedSenders: source.allowedSenders ?? p.sender.allow,
      bots: source.bots,
    };
    const outcome = matchRules(source.rules, event, ctx);
    if (outcome) {
      if (outcome.effect === "accept") {
        return {
          mode: "authorized",
          approvalPolicy: p.approvalPolicy,
          sandbox: p.sandbox,
          approvalsReviewer: p.approvalsReviewer,
          reason: "Rule matched: " + outcome.reason,
          matchedRule: outcome.reason,
          strength: "explicit",
          rule: outcome.rule.when,
          denied: false,
        };
      }
      if (outcome.effect === "infer") {
        return {
          mode: "unknown_sender",
          approvalPolicy: "untrusted",
          sandbox: { type: "readOnly" },
          approvalsReviewer: p.approvalsReviewer,
          reason: "Rule matched (inferred candidate): " + outcome.reason,
          matchedRule: outcome.reason,
          strength: "inferred",
          rule: outcome.rule.when,
          denied: false,
        };
      }
      return {
        mode: "observe",
        approvalPolicy: "never",
        sandbox: { type: "readOnly" },
        approvalsReviewer: p.approvalsReviewer,
        reason: "Rule rejected: " + outcome.reason,
        matchedRule: outcome.reason,
        strength: "not_admitted",
        rule: outcome.rule.when,
        denied: true,
      };
    }
  }
  if (!workflow.enabled) {
    return {
      mode: "observe",
      approvalPolicy: "never",
      sandbox: { type: "readOnly" },
      approvalsReviewer: "user",
      reason: "Workflow is disabled",
      matchedRule: "workflow.enabled=false",
      strength: "not_admitted",
      denied: true,
    };
  }
  if (p.mode === "observe") {
    return {
      mode: "observe",
      approvalPolicy: "never",
      sandbox: { type: "readOnly", networkAccess: false },
      approvalsReviewer: p.approvalsReviewer,
      reason: "Observe mode: read-only analysis, nothing is written",
      matchedRule: "policy.mode=observe",
      strength: "not_admitted",
      denied: false,
    };
  }

  const rule = p.sender.allow.find((pattern) => matchesSender(pattern, event.sender));
  if (rule) {
    return {
      mode: "authorized",
      approvalPolicy: p.approvalPolicy,
      sandbox: p.sandbox,
      approvalsReviewer: p.approvalsReviewer,
      reason: `Sender is on the allowlist: ${rule}`,
      matchedRule: rule,
      strength: "explicit",
      denied: false,
    };
  }

  if (p.sender.unknown === "reject") {
    return {
      mode: "unknown_sender",
      approvalPolicy: "untrusted",
      sandbox: { type: "readOnly" },
      approvalsReviewer: p.approvalsReviewer,
      reason: `Sender ${event.sender} is not on the allowlist, rejected by policy`,
      matchedRule: "policy.sender.unknown=reject",
      strength: "not_admitted",
      denied: true,
    };
  }

  return {
    mode: "unknown_sender",
    approvalPolicy: "untrusted",
    sandbox: { type: "readOnly" },
    approvalsReviewer: p.approvalsReviewer,
    reason: `Sender ${event.sender} is not authorized: read-only first, writes need a human approval`,
    matchedRule: "policy.sender.unknown=hold_for_approval",
    strength: "inferred",
    denied: false,
  };
}

export function matchesSender(pattern: string, sender: string): boolean {
  if (pattern === sender) return true;
  if (pattern.endsWith("*")) return sender.startsWith(pattern.slice(0, -1));
  return false;
}
