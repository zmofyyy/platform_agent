import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventListener } from "../src/core/listener.ts";
import { SourceRegistry, evaluateFilter, matchesSource } from "../src/core/sources.ts";
import { normalizeEvent } from "../src/core/event.ts";

function event(overrides: Record<string, unknown> = {}) {
  return normalizeEvent({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    body: "@codex fix",
    ...overrides,
  } as never);
}

test("事件源注册表可以增删改查并落盘", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-src-"));
  const file = join(dir, "sources.json");
  const reg = new SourceRegistry(file);

  const created = reg.add({ type: "github.webhook", events: ["issue_comment"], filter: "mention(@codex)" });
  assert.equal(created.id, "github.webhook");
  assert.equal(created.path, "/hooks/github.webhook");
  assert.equal(created.enabled, true);
  assert.equal(reg.list().length, 1);

  const updated = reg.update(created.id, { enabled: false, dedupeTtl: "24h" });
  assert.equal(updated?.enabled, false);
  assert.equal(updated?.dedupeTtl, "24h");

  const reloaded = new SourceRegistry(file);
  assert.equal(reloaded.list().length, 1, "配置应落盘");
  assert.equal(reloaded.get(created.id)?.enabled, false);

  assert.equal(reg.remove(created.id), true);
  assert.equal(reg.list().length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("工作流 trigger 会给注册表做初始种子", () => {
  const reg = new SourceRegistry();
  reg.seedFromWorkflow([{ type: "github.webhook", events: ["issue_comment"], filter: "mention(@codex)" }]);
  assert.equal(reg.list().length, 1);
  assert.equal(reg.list()[0].path, "/hooks/github.webhook");
  assert.equal(reg.list()[0].filter, "mention(@codex)");
  reg.seedFromWorkflow([{ type: "slack.event" }]);
  assert.equal(reg.list().length, 1, "已有配置时不应重复播种");
});

test("事件源匹配规则：停用 / 类型 / 事件类型 / 过滤", () => {
  const base = { id: "s", type: "github.webhook", path: "/hooks/github.webhook", events: ["issue_comment"], enabled: true };
  assert.equal(matchesSource(base, event()).ok, true);
  assert.equal(matchesSource({ ...base, enabled: false }, event()).ok, false);
  assert.equal(matchesSource({ ...base, type: "slack.event" }, event()).ok, false);
  assert.equal(matchesSource({ ...base, events: ["issues"] }, event()).ok, false);
  assert.equal(matchesSource({ ...base, filter: "mention(@codex)" }, event()).ok, true);
  assert.equal(matchesSource({ ...base, filter: "mention(@other)" }, event()).ok, false);
  assert.equal(evaluateFilter("mention(@codex)", event()), true);
  assert.equal(evaluateFilter("mention(@other)", event()), false);
});

test("监听器按事件源注册表放行或拦截投递", async () => {
  const reg = new SourceRegistry();
  reg.add({ type: "github.webhook", events: ["issue_comment"], filter: "mention(@codex)" });
  reg.add({ type: "slack.event", events: ["message"], enabled: false });

  const seen: string[] = [];
  const listener = new EventListener({
    port: 0,
    sources: reg,
    onEvent: (e) => { seen.push(e.id); },
  });
  const { url } = await listener.listen();

  const post = (path: string, body: unknown) =>
    fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));

  const unknown = await post("/hooks/nope", { type: "issue_comment", sender: "x" });
  assert.equal(unknown.status, 404, "未配置的事件源路径应被拒绝");

  const disabled = await post("/hooks/slack.event", { type: "message", sender: "x", body: "hi" });
  assert.equal(disabled.status, 202);
  assert.equal(disabled.body.status, "filtered");

  const wrongType = await post("/hooks/github.webhook", { type: "pull_request", sender: "x", body: "hi" });
  assert.equal(wrongType.status, 202);
  assert.equal(wrongType.body.status, "filtered");

  const filtered = await post("/hooks/github.webhook", { type: "issue_comment", sender: "x", body: "没有提到机器人" });
  assert.equal(filtered.status, 202);
  assert.equal(filtered.body.status, "filtered");

  const ok = await post("/hooks/github.webhook", { type: "issue_comment", sender: "github:team:platform", body: "@codex 修一下" });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.status, "accepted");
  assert.equal(seen.length, 1, "只有通过规则的事件才进入编排");

  await listener.close();
});

test("自定义路径的事件源按配置的类型判定，而不是 URL 片段", async () => {
  const reg = new SourceRegistry();
  reg.add({ type: "slack.event", path: "/hooks/slack/mentions", events: [], filter: "mention(@codex)" });
  const seen: string[] = [];
  const listener = new EventListener({ port: 0, sources: reg, onEvent: (e) => { seen.push(e.source); } });
  const { url } = await listener.listen();

  const res = await fetch(url + "/hooks/slack/mentions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "message", sender: "slack:team", body: "@codex 看一下" }),
  });
  assert.equal(res.status, 202);
  const body = (await res.json()) as { status: string };
  assert.equal(body.status, "accepted");
  assert.deepEqual(seen, ["slack.event"], "事件类型应取自事件源配置");

  await listener.close();
});
