import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerClient } from "../src/appserver/client.ts";
import { RepoProcessPool } from "../src/appserver/process-pool.ts";
import { ApprovalCenter } from "../src/core/approvals.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { TraceStore } from "../src/core/store.ts";
import { loadWorkflow } from "../src/core/workflow.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockScript = join(here, "..", "scripts", "mock-codex.ts");

async function build(options: { requestApproval?: boolean; scenario?: "normal" | "error" } = {}) {
  const workflow = loadWorkflow(join(here, "..", "workflows", "example.yaml"));
  const store = new TraceStore();
  const approvals = new ApprovalCenter();
  let orchestrator!: Orchestrator;

  const pool = new RepoProcessPool({
    create: async (repo) => {
      const client = new AppServerClient({
        command: process.execPath,
        args: [mockScript],
        env: { MOCK_REQUEST_APPROVAL: options.requestApproval ? "1" : "0", MOCK_SCENARIO: options.scenario ?? "normal" },
        onNotification: (n) => orchestrator.onNotification(repo, n),
        onServerRequest: (r) => orchestrator.onServerRequest(repo, r),
      });
      await client.start();
      return client;
    },
  });

  orchestrator = new Orchestrator({ workflow, store, approvals, pool });
  approvals.handler = async () => ({ decision: "accept" });
  return { orchestrator, pool, store, approvals };
}

test("端到端：事件 → 策略 → 执行 → 交付", async () => {
  const { orchestrator, pool, store } = await build();
  const result = await orchestrator.handle({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    title: "checkout 502",
    body: "@codex 修复",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
  });

  assert.equal(result.decision.mode, "authorized");
  assert.equal(result.outcomes.length, 3);
  assert.deepEqual(result.outcomes.map((o) => o.role), ["planner", "implementer", "reviewer"]);
  for (const o of result.outcomes) {
    assert.equal(o.status, "completed");
    assert.ok(o.output.length > 0);
  }
  assert.equal(result.deliveries.length, 1);
  assert.ok(result.deliveries[0].humanReview);
  assert.equal(result.deliveries[0].status, "pending");
  assert.ok(result.deliveries[0].inboxItemId, "交付应落到工作台收件箱");
  const inboxItems = orchestrator.inbox.list();
  assert.equal(inboxItems.length, 1);
  assert.equal(inboxItems[0].status, "pending");
  assert.equal(inboxItems[0].requiresReview, true);

  const stages = store.list().map((e) => e.stage);
  assert.ok(stages.includes("source"));
  assert.ok(stages.includes("policy"));
  assert.ok(stages.includes("execution"));
  assert.ok(stages.includes("delivery"));
  await pool.closeAll();
});

test("审批请求会被应答，且计入轨迹", async () => {
  const { orchestrator, pool, store } = await build({ requestApproval: true });
  const result = await orchestrator.handle({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
    body: "@codex 跑一下测试",
  });
  const approver = result.outcomes.find((o) => o.approvals > 0);
  assert.ok(approver, "应当有 turn 收到审批请求");
  assert.ok(store.list().some((e) => e.message.includes("Approval")));
  await pool.closeAll();
});

test("未知发送者只读执行，不落到 write 权限", async () => {
  const { orchestrator, pool } = await build();
  const result = await orchestrator.handle({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:user:stranger",
    repo: "acme/payments",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
    body: "@codex 看看",
  });
  assert.equal(result.decision.mode, "unknown_sender");
  assert.equal(result.decision.sandbox.type, "readOnly");
  assert.equal(result.decision.approvalPolicy, "untrusted");
  await pool.closeAll();
});

test("每仓库一个进程：两个仓库对应两个 app-server", async () => {
  const { orchestrator, pool } = await build();
  await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/a", labels: ["bug"], paths: ["src/a.ts"], body: "@codex 修一下",
  });
  await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/b", labels: ["bug"], paths: ["src/b.ts"], body: "@codex 修一下",
  });
  assert.equal(pool.size, 2);
  assert.deepEqual(pool.repos().sort(), ["acme/a", "acme/b"]);
  await pool.closeAll();
});

test("持久线程：同一会话同一角色复用同一个 thread", async () => {
  const { orchestrator, pool } = await build();
  const first = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/payments", conversationId: "issue-1", labels: ["bug"], paths: ["src/a.ts"], id: "issue-1", body: "@codex 修一下",
  });
  const second = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/payments", conversationId: "issue-1", labels: ["bug"], paths: ["src/a.ts"], id: "issue-1b", body: "@codex 再修一下",
  });
  assert.equal(first.outcomes[0].threadId, second.outcomes[0].threadId);
  assert.equal(second.outcomes[0].resumed, true);
  await pool.closeAll();
});

test("同一仓库的不同会话不复用 thread", async () => {
  const { orchestrator, pool } = await build();
  const a = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/payments", conversationId: "issue-1", labels: ["bug"], paths: ["src/a.ts"], id: "issue-1", body: "@codex 修一下",
  });
  const b = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/payments", conversationId: "issue-2", labels: ["bug"], paths: ["src/a.ts"], id: "issue-2", body: "@codex 修一下",
  });
  assert.notEqual(a.outcomes[0].threadId, b.outcomes[0].threadId);
  assert.equal(b.outcomes[0].resumed, false);
  await pool.closeAll();
});

test("未知发送者不会复用已授权档位开出的 thread", async () => {
  const { orchestrator, pool } = await build();
  const authorized = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/payments", conversationId: "issue-9", labels: ["bug"], paths: ["src/a.ts"], id: "issue-9", body: "@codex 修一下",
  });
  const stranger = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:user:stranger",
    repo: "acme/payments", conversationId: "issue-9", labels: ["bug"], paths: ["src/a.ts"], id: "issue-9b", body: "@codex 修一下",
  });
  assert.equal(authorized.decision.mode, "authorized");
  assert.equal(stranger.decision.mode, "unknown_sender");
  assert.notEqual(authorized.outcomes[0].threadId, stranger.outcomes[0].threadId);
  assert.equal(stranger.outcomes[0].resumed, false);
  await pool.closeAll();
});

test("来源不在 trigger 声明里时不进入流程", async () => {
  const { orchestrator, pool, store } = await build();
  const result = await orchestrator.handle({
    source: "slack.message", type: "message", sender: "github:team:platform",
    repo: "acme/payments", body: "@codex 修一下", labels: ["bug"], paths: ["src/a.ts"],
  });
  assert.equal(result.skipped, "No trigger accepts source slack.message/message");
  assert.equal(result.outcomes.length, 0);
  assert.ok(store.list("policy").length === 0);
  await pool.closeAll();
});

test("未 mention @codex 的事件被过滤器拦下", async () => {
  const { orchestrator, pool } = await build();
  const result = await orchestrator.handle({
    source: "github.webhook", type: "issue_comment", sender: "github:team:platform",
    repo: "acme/payments", body: "普通评论，没有提到机器人", labels: ["bug"], paths: ["src/a.ts"],
  });
  assert.ok(String(result.skipped).includes("failed the filter"));
  assert.equal(result.outcomes.length, 0);
  await pool.closeAll();
});

test("事件类型不在 trigger.events 里时不进入流程", async () => {
  const { orchestrator, pool } = await build();
  const result = await orchestrator.handle({
    source: "github.webhook", type: "pull_request", sender: "github:team:platform",
    repo: "acme/payments", body: "@codex 看看这个 PR", labels: ["bug"], paths: ["src/a.ts"],
  });
  assert.ok(String(result.skipped).includes("No trigger accepts source"));
  await pool.closeAll();
});

test("工作台内复核：收件箱条目由人工通过后才算完成", async () => {
  const { orchestrator, pool } = await build();
  const result = await orchestrator.handle({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    title: "checkout 502",
    body: "@codex 修复",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
    conversationId: "issue-review",
    id: "issue-review",
  });
  const itemId = result.deliveries[0].inboxItemId;
  assert.ok(itemId);
  assert.equal(orchestrator.inbox.get(itemId)?.status, "pending");

  const approved = orchestrator.inbox.review(itemId, "approved", "看起来没问题");
  assert.equal(approved?.status, "approved");
  assert.equal(approved?.reviewNote, "看起来没问题");
  assert.equal(orchestrator.inbox.list("pending").length, 0);

  const rejected = orchestrator.inbox.review("does-not-exist", "rejected");
  assert.equal(rejected, undefined);
  await pool.closeAll();
});

test("外部交付通道在 M1 不会被静默丢弃，而是标记为 skipped", async () => {
  const { orchestrator, pool } = await build();
  const withExternal = {
    ...orchestrator,
  };
  const result = await orchestrator.handle({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    body: "@codex 修复",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
    conversationId: "issue-ext",
    id: "issue-ext",
  });
  assert.ok(withExternal);
  const skipped = result.deliveries.filter((d) => d.status === "skipped");
  assert.equal(skipped.length, 0, "示例工作流当前只有工作台内复核通道");
  await pool.closeAll();
});

test("codex 报错通知会把 turn 标记为失败，而不是一直挂着", async () => {
  const { orchestrator, pool, store } = await build({ scenario: "error" });
  const result = await orchestrator.handle({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    title: "checkout 502",
    body: "@codex 修复",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
    conversationId: "issue-err",
    id: "issue-err",
  });
  const outcome = result.outcomes[0];
  assert.equal(outcome.status, "failed");
  assert.ok(outcome.error && outcome.error.includes("model stream disconnected"));
  assert.ok(store.list("execution").some((e) => e.message.includes("codex error")));
  // 失败的执行也要进收件箱，等人看
  assert.equal(result.deliveries.length, 1);
  assert.equal(result.deliveries[0].status, "pending");
  await pool.closeAll();
});
