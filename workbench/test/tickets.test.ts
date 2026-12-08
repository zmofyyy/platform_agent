import test from "node:test";
import assert from "node:assert/strict";
import { deriveDecisions, deriveMetrics, deriveTickets, deriveTriggers } from "../src/core/tickets.ts";
import type { RunResult } from "../src/core/orchestrator.ts";
import type { InboxItem } from "../src/core/inbox.ts";

function makeRun(overrides: Partial<RunResult> = {}): RunResult {
  return {
    event: {
      id: "evt-1", source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
      repo: "acme/payments", title: "checkout 502", body: "@codex fix", labels: ["bug"], paths: [],
      conversationId: "issue-1", receivedAt: new Date().toISOString(),
    },
    decision: {
      mode: "authorized", approvalPolicy: "onRequest", sandbox: { type: "workspaceWrite" },
      approvalsReviewer: "user", reason: "发送者命中授权名单", matchedRule: "github:team:platform", denied: false,
    },
    assignments: [],
    outcomes: [],
    deliveries: [],
    ...overrides,
  } as RunResult;
}

function pendingItem(id: string): InboxItem {
  return {
    id, workflowId: "wf", createdAt: new Date().toISOString(), summary: "s", detail: {},
    requiresReview: true, status: "pending", sourceEvent: {},
  } as InboxItem;
}

test("有待复核交付时 Ticket 处于 awaiting-review", () => {
  const run = makeRun({
    outcomes: [{ role: "planner", threadId: "th-1", turnId: "turn-1", status: "completed", output: "ok", approvals: 0, resumed: false }],
    deliveries: [{ target: "workbench.inbox", summary: "s", humanReview: true, status: "pending", inboxItemId: "inbox-1" }],
  });
  const tickets = deriveTickets([run], [pendingItem("inbox-1")]);
  assert.equal(tickets[0].stage, "awaiting-review");
  assert.equal(tickets[0].needsHuman, true);
  assert.equal(tickets[0].stageLabel, "Awaiting review");
});

test("分配失败时 Ticket 处于 blocked 且需要人处理", () => {
  const run = makeRun({
    outcomes: [{ role: "planner", threadId: "th-1", turnId: "turn-1", status: "failed", output: "", approvals: 0, resumed: false, error: "boom" }],
  });
  const tickets = deriveTickets([run], []);
  assert.equal(tickets[0].stage, "blocked");
  assert.equal(tickets[0].needsHuman, true);
  assert.ok(tickets[0].attention);
});

test("没有分配时是 queued，进行中是 working，全完成是 ended", () => {
  assert.equal(deriveTickets([makeRun()], [])[0].stage, "queued");
  const running = makeRun({ outcomes: [{ role: "planner", threadId: "t", turnId: "u", status: "inProgress", output: "", approvals: 0, resumed: false }] });
  assert.equal(deriveTickets([running], [])[0].stage, "working");
  const done = makeRun({ outcomes: [{ role: "planner", threadId: "t", turnId: "u", status: "completed", output: "x", approvals: 0, resumed: false }] });
  const ticket = deriveTickets([done], [])[0];
  assert.equal(ticket.stage, "ended");
  assert.equal(ticket.state, "ended");
});

test("强度映射：authorized=explicit，unknown_sender=inferred，observe=not_admitted", () => {
  const mk = (mode: string) => makeRun({ decision: { ...makeRun().decision, mode } as never });
  assert.equal(deriveTickets([mk("authorized")], [])[0].mandate.strength, "explicit");
  assert.equal(deriveTickets([mk("unknown_sender")], [])[0].mandate.strength, "inferred");
  assert.equal(deriveTickets([mk("observe")], [])[0].mandate.strength, "not_admitted");
});

test("Trigger 与 Decision 记录判定结果", () => {
  const denied = makeRun({ decision: { ...makeRun().decision, denied: true, reason: "策略拒绝" } as never });
  assert.equal(deriveTriggers([denied])[0].outcome, "stop");
  assert.equal(deriveDecisions([denied])[0].outcome, "stop");
  const skipped = makeRun({ skipped: "没有触发器接收来源 x/y" });
  assert.equal(deriveTriggers([skipped])[0].outcome, "filtered");
  assert.equal(deriveTriggers([makeRun()])[0].outcome, "accept");
});

test("指标统计 24 小时内的触发与待办", () => {
  const runs = [makeRun(), makeRun({ skipped: "filtered" })];
  const tickets = deriveTickets(runs, []);
  const metrics = deriveMetrics(runs, tickets, [{ id: "github.webhook", enabled: true }]);
  assert.equal(metrics.last24h.triggers, 2);
  assert.equal(metrics.last24h.accepted, 1);
  assert.equal(metrics.last24h.filtered, 1);
  assert.equal(metrics.sourceCounts[0].received, 2);
});

test("Ticket id 来自事件 id，裁剪历史后不会错位", () => {
  const withOutcome = (id: string) => makeRun({
    event: { ...makeRun().event, id },
    outcomes: [{ role: "planner", threadId: "t", turnId: "u", status: "completed", output: "x", approvals: 0, resumed: false }],
  });
  const runs = [withOutcome("evt-a"), withOutcome("evt-b")];
  const tickets = deriveTickets(runs, []);
  assert.equal(tickets[0].id, "tkt-evt-a");
  assert.equal(tickets[1].id, "tkt-evt-b");
  const triggers = deriveTriggers(runs);
  assert.equal(triggers[0].ticketId, "tkt-evt-a");
  assert.equal(triggers[1].ticketId, "tkt-evt-b");
});
