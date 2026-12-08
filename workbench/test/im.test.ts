import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { CliImTransport, HttpImTransport, imMessageToEvent, parsePull } from "../src/sources/im.ts";
import { SourcePoller } from "../src/core/poller.ts";
import { SourceRegistry } from "../src/core/sources.ts";
import { normalizeEvent } from "../src/core/event.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockCli = join(here, "..", "scripts", "mock-im-cli.ts");
// the mock keeps per-conversation positions; every test gets its own state file
function freshMockState(): void {
  const dir = mkdtempSync(join(tmpdir(), "wb-im-state-"));
  process.env.MOCK_IM_STATE = join(dir, "mock-im-state.json");
}
const cliCommand = process.execPath;
const cliArgs = mockCli;

test("CLI transport 按 pull --after <pos> --json 拉取消息", async () => {
  freshMockState();
  const transport = new CliImTransport(cliCommand, cliArgs);
  const first = await transport.pull(null);
  assert.equal(first.items.length, 2);
  assert.equal(first.items[0].sender.id, "slack:team:platform");
  assert.equal(first.items[0].conversation, "team-eng");
  assert.equal(first.items[0].mentions_me, true);
  assert.equal(first.next, "team-eng-m1b");

  const second = await transport.pull(first.next);
  assert.equal(second.items.length, 0, "带上位置后不应重复拉到旧消息");
});

test("pull 输出既支持对象也支持 JSON 数组", () => {
  assert.equal(parsePull(JSON.stringify({ items: [{ id: "a" }] })).items.length, 1);
  assert.equal(parsePull(JSON.stringify([{ id: "a" }, { id: "b" }])).items.length, 2);
  assert.equal(parsePull("").items.length, 0);
});

test("IM 消息转成流水线事件", () => {
  const event = imMessageToEvent(
    { id: "m1", conversation: "team-eng", sender: { id: "slack:u1" }, mentions_me: true, text: "@codex look" },
    { type: "im.slack", agentMention: "@codex" },
  );
  assert.equal(event.source, "im.slack");
  assert.equal(event.type, "message");
  assert.equal(event.sender, "slack:u1");
  assert.equal(event.repo, "team-eng");
  assert.equal(event.conversationId, "team-eng");
  assert.equal(event.id, "m1");
  assert.ok(event.labels.includes("mentions-agent"));
});

test("轮询器拉取 IM 消息并推进读取位置", async () => {
  freshMockState();
  const dir = mkdtempSync(join(tmpdir(), "wb-im-"));
  const positionsFile = join(dir, "positions.json");
  const registry = new SourceRegistry();
  registry.add({
    type: "im.slack",
    kind: "im",
    provider: "slack",
    transport: "cli",
    command: cliCommand,
    args: cliArgs,
    pollSeconds: 30,
    listen: "all",
    allowedSenders: ["slack:team:platform"],
  });

  const seen: string[] = [];
  const poller = new SourcePoller({
    sources: registry,
    positionsFile,
    transportFor: (source) => (source.kind === "im" && source.command ? new CliImTransport(source.command, source.args) : undefined),
    onEvent: async (event) => { seen.push(event.id); },
  });

  const delivered = await poller.pollOnce("im.slack");
  assert.equal(delivered, 2);
  assert.deepEqual(seen, ["team-eng-m1a", "team-eng-m1b"]);
  assert.equal(poller.positions["im.slack::*"], "team-eng-m1b");

  const again = await poller.pollOnce("im.slack");
  assert.equal(again, 0, "读取位置推进后不应重复投递");
  assert.equal(seen.length, 2);

  rmSync(dir, { recursive: true, force: true });
});

test("listen=mentions 时只投递点名消息", async () => {
  freshMockState();
  const registry = new SourceRegistry();
  registry.add({ type: "im.slack", kind: "im", transport: "cli", command: cliCommand,
    args: cliArgs, listen: "mentions" });
  const seen: string[] = [];
  const poller = new SourcePoller({
    sources: registry,
    transportFor: (source) => (source.command ? new CliImTransport(source.command, source.args) : undefined),
    onEvent: async (event) => { seen.push(event.id); },
  });
  const delivered = await poller.pollOnce("im.slack");
  assert.equal(delivered, 1);
  assert.deepEqual(seen, ["team-eng-m1a"]);
});

test("channels 指定要拉取的会话，每个会话各拉一次", async () => {
  freshMockState();
  const registry = new SourceRegistry();
  registry.add({ type: "im.slack", kind: "im", transport: "cli", command: cliCommand,
    args: cliArgs, listen: "all", channels: ["team-eng", "team-ops"] });
  const seen: string[] = [];
  const poller = new SourcePoller({
    sources: registry,
    transportFor: (source) => (source.command ? new CliImTransport(source.command, source.args) : undefined),
    onEvent: async (event) => { seen.push(event.id); },
  });
  const delivered = await poller.pollOnce("im.slack");
  assert.equal(delivered, 4, "两个会话各两条");
  assert.ok(seen.some((id) => id.startsWith("team-eng-")));
  assert.ok(seen.some((id) => id.startsWith("team-ops-")));
  assert.equal(poller.positions["im.slack::team-eng"], "team-eng-m1b");
  assert.equal(poller.positions["im.slack::team-ops"], "team-ops-m1b");
});

test("mentions_agent 也能看 IM 的点名标记", async () => {
  freshMockState();
  const registry = new SourceRegistry();
  registry.add({ type: "im.slack", kind: "im", transport: "cli", command: cliCommand,
    args: cliArgs, listen: "all" });
  const seen: string[] = [];
  const poller = new SourcePoller({
    sources: registry,
    transportFor: (source) => (source.command ? new CliImTransport(source.command, source.args) : undefined),
    onEvent: async (event) => { seen.push(event.id); },
  });
  await poller.pollOnce("im.slack");
  const mentionEvent = normalizeEvent({
    source: "im.slack",
    type: "message",
    sender: "slack:team:platform",
    repo: "team-eng",
    body: "@codex look",
    labels: ["mentions-agent"],
    id: "m9",
  } as never);
  assert.ok(mentionEvent.labels.includes("mentions-agent"));
  assert.equal(seen.length, 2);
});

test("按会话逐个拉取，每个会话有自己的游标", async () => {
  const registry = new SourceRegistry();
  registry.add({ type: "im.slack", kind: "im", transport: "cli", command: cliCommand, args: cliArgs, listen: "all", channels: ["team-eng", "team-ops"] });

  const calls: { conversation?: string; since: string | null }[] = [];
  const seen: string[] = [];
  const poller = new SourcePoller({
    sources: registry,
    transportFor: (source) => ({
      pull: async (since: string | null, conversation?: string) => {
        calls.push({ conversation, since });
        return { items: [], next: "pos-" + conversation };
      },
    }),
    onEvent: async (event) => { seen.push(event.id); },
  });

  await poller.pollOnce("im.slack");
  assert.equal(calls.length, 2, "两个会话应各拉一次");
  assert.deepEqual(calls.map((c) => c.conversation), ["team-eng", "team-ops"]);
  assert.deepEqual(calls.map((c) => c.since), [null, null], "首次拉取没有位置");

  assert.equal(poller.positions["im.slack::team-eng"], "pos-team-eng");
  assert.equal(poller.positions["im.slack::team-ops"], "pos-team-ops");

  await poller.pollOnce("im.slack");
  assert.deepEqual(calls.slice(2).map((c) => c.since), ["pos-team-eng", "pos-team-ops"], "第二次应带上各自的位置");
});

test("token 走环境变量：优先用 env，其次用内联值", () => {
  process.env.WB_TEST_TOKEN = "from-env";
  const withEnv = new HttpImTransport("http://127.0.0.1:1/hook", "inline-token", "WB_TEST_TOKEN");
  assert.equal(withEnv.resolveToken(), "from-env");

  const missingEnv = new HttpImTransport("http://127.0.0.1:1/hook", "inline-token", "WB_MISSING_TOKEN");
  assert.equal(missingEnv.resolveToken(), "inline-token");

  const envOnly = new HttpImTransport("http://127.0.0.1:1/hook", undefined, "WB_TEST_TOKEN");
  assert.equal(envOnly.resolveToken(), "from-env");
  delete process.env.WB_TEST_TOKEN;
});
