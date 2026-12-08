import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "scripts", "workbench.ts");
const PORT = 18931;

async function startService(): Promise<{ proc: ChildProcess; stop: () => Promise<void> }> {
  const stateDir = mkdtempSync(join(tmpdir(), "wb-state-"));
  const proc = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: String(PORT), WORKBENCH_BACKEND: "mock", WORKBENCH_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("服务启动超时")), 20000);
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("error", reject);
  });
  return {
    proc,
    stop: () => new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill();
    }),
  };
}

test("工作台服务提供看板页面与状态接口", async () => {
  const svc = await startService();
  try {
    const page = await fetch("http://127.0.0.1:" + PORT + "/ui");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes("Superagent workbench"), "看板应包含标题栏");
    assert.ok(html.includes('data-page="overview"') && html.includes('data-page="execution"'), "看板应包含 dsh 式标签页");
    assert.ok(html.includes("/api/state"), "看板应轮询状态接口");

    const state = await (await fetch("http://127.0.0.1:" + PORT + "/api/state")).json() as {
      backend: string;
      workflow: { id: string };
      roles: { role: string }[];
      runs: unknown[];
      trace: unknown[];
      inbox: unknown[];
    };
    assert.equal(state.backend, "mock");
    assert.equal(state.workflow.id, "issue-triage-fix");
    assert.ok(state.roles.length >= 3, "应返回角色库");
    assert.ok(Array.isArray(state.runs));
    assert.ok(Array.isArray(state.tickets), "应返回 Ticket 视图");
    assert.ok(Array.isArray(state.triggers), "应返回 Trigger 视图");
    assert.ok(Array.isArray(state.decisions), "应返回 Eval 判定视图");
    assert.ok(state.metrics && typeof state.metrics.last24h === "object", "应返回面板指标");
    assert.ok(Array.isArray(state.trace));
    assert.ok(Array.isArray(state.inbox));

    const injected = await fetch("http://127.0.0.1:" + PORT + "/hooks/github.webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "issue_comment",
        sender: "github:team:platform",
        repo: "acme/payments",
        title: "checkout 502",
        body: "@codex fix",
        labels: ["bug"],
        paths: ["src/checkout.ts"],
        conversationId: "issue-api",
        id: "issue-api",
      }),
    });
    assert.equal(injected.status, 202);

    const after = await (await fetch("http://127.0.0.1:" + PORT + "/api/state")).json() as {
      runs: { mode: string; roles: string[] }[];
      inbox: { id: string; status: string }[];
    };
    assert.equal(after.runs.length, 1);
    assert.equal(after.tickets.length, 1, "一次运行应对应一张 Ticket");
    assert.equal(after.tickets[0].stage, "awaiting-review", "产出待复核时 Ticket 应处于待复核");
    assert.equal(after.tickets[0].mandate.strength, "explicit", "授权发送者应为明确请求");
    assert.equal(after.triggers.length, 1);
    assert.equal(after.decisions.length, 1);
    assert.equal(after.runs[0].mode, "authorized");
    assert.equal(after.inbox.length, 1);
    assert.equal(after.inbox[0].status, "pending");

    const review = await fetch("http://127.0.0.1:" + PORT + "/inbox/" + after.inbox[0].id + "/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approved", note: "ok" }),
    });
    assert.equal(review.status, 200);
    const reviewed = (await review.json()) as { status: string };
    assert.equal(reviewed.status, "approved");

    // 规则表可以通过接口写入，并立刻影响判定
    const rulePatch = await fetch("http://127.0.0.1:" + PORT + "/api/sources/github.webhook", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentMention: "@codex",
        allowedSenders: ["github:team:platform"],
        bots: ["github:bot:ci"],
        rules: [
          { when: "sender in allowlist and mentions_agent", effect: "accept", name: "名单内明确请求" },
          { when: "mentions_agent", effect: "infer", name: "名单外推断" },
        ],
      }),
    });
    assert.equal(rulePatch.status, 200);
    const ruledSource = (await rulePatch.json()) as { rules: { effect: string }[]; agentMention: string };
    assert.equal(ruledSource.rules.length, 2);
    assert.equal(ruledSource.rules[0].effect, "accept");
    assert.equal(ruledSource.agentMention, "@codex");

    const resync = await fetch("http://127.0.0.1:" + PORT + "/api/sources/resync", { method: "POST" });
    assert.equal(resync.status, 200);
    const resynced = (await resync.json()) as { sources: { id: string }[] };
    assert.ok(resynced.sources.length >= 1, "重新同步应恢复工作流种子的事件源");

    const created = await fetch("http://127.0.0.1:" + PORT + "/api/sources", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "slack.event", path: "/hooks/slack.event", events: ["message"], enabled: true }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { id: string; path: string };
    assert.equal(createdBody.path, "/hooks/slack.event");

    const patched = await fetch("http://127.0.0.1:" + PORT + "/api/sources/" + createdBody.id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter: "mention(@codex)", enabled: false }),
    });
    assert.equal(patched.status, 200);
    const patchedBody = (await patched.json()) as { filter: string; enabled: boolean };
    assert.equal(patchedBody.filter, "mention(@codex)");
    assert.equal(patchedBody.enabled, false);

    const removed = await fetch("http://127.0.0.1:" + PORT + "/api/sources/" + createdBody.id, { method: "DELETE" });
    assert.equal(removed.status, 200);
  } finally {
    await svc.stop();
  }
});
