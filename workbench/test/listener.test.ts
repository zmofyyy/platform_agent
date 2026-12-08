import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerClient } from "../src/appserver/client.ts";
import { RepoProcessPool } from "../src/appserver/process-pool.ts";
import { ApprovalCenter } from "../src/core/approvals.ts";
import { EventListener } from "../src/core/listener.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { TraceStore } from "../src/core/store.ts";
import { loadWorkflow } from "../src/core/workflow.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockScript = join(here, "..", "scripts", "mock-codex.ts");

async function stack() {
  const workflow = loadWorkflow(join(here, "..", "workflows", "example.yaml"));
  const store = new TraceStore();
  const approvals = new ApprovalCenter();
  let orchestrator!: Orchestrator;
  const pool = new RepoProcessPool({
    create: async (repo) => {
      const client = new AppServerClient({
        command: process.execPath,
        args: [mockScript],
        onNotification: (n) => orchestrator.onNotification(repo, n),
        onServerRequest: (r) => orchestrator.onServerRequest(repo, r),
      });
      await client.start();
      return client;
    },
  });
  orchestrator = new Orchestrator({ workflow, store, approvals, pool });
  approvals.handler = async () => ({ decision: "accept" });
  return { orchestrator, pool, store };
}

const payload = {
  type: "issue_comment",
  sender: "github:team:platform",
  repo: "acme/payments",
  title: "checkout 502",
  body: "@codex fix",
  labels: ["bug"],
  paths: ["src/checkout.ts"],
  conversationId: "issue-1",
  id: "issue-1",
};

test("webhook 投递会被接收并跑完四段式", async () => {
  const { orchestrator, pool, store } = await stack();
  const listener = new EventListener({ port: 0, onEvent: (e) => orchestrator.handle(e) });
  const { url } = await listener.listen();

  const res = await fetch(`${url}/hooks/github.webhook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 202);
  const body = (await res.json()) as { status: string };
  assert.equal(body.status, "accepted");

  const stages = store.list().map((e) => e.stage);
  assert.ok(stages.includes("source"));
  assert.ok(stages.includes("policy"));
  assert.ok(stages.includes("execution"));
  assert.ok(stages.includes("delivery"));

  await listener.close();
  await pool.closeAll();
});

test("重复投递会被去重", async () => {
  const { orchestrator, pool, store } = await stack();
  const listener = new EventListener({ port: 0, onEvent: (e) => orchestrator.handle(e) });
  const { url } = await listener.listen();

  const post = () =>
    fetch(`${url}/hooks/github.webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).then((r) => r.json() as Promise<{ status: string }>);

  assert.equal((await post()).status, "accepted");
  assert.equal((await post()).status, "duplicate");
  const arrivals = store.list("source").filter((e) => e.message.includes("Event arrived"));
  assert.equal(arrivals.length, 1);

  await listener.close();
  await pool.closeAll();
});

test("校验不通过的投递被拒绝", async () => {
  const { orchestrator, pool } = await stack();
  const listener = new EventListener({
    port: 0,
    verify: (req) => req.headers["x-token"] === "secret",
    onEvent: (e) => orchestrator.handle(e),
  });
  const { url } = await listener.listen();

  const res = await fetch(`${url}/hooks/github.webhook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 401);

  await listener.close();
  await pool.closeAll();
});
