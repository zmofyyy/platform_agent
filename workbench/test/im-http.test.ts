import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { CliImTransport, HttpImTransport, imMessageToEvent, normalizeArgName, parsePull } from "../src/sources/im.ts";
import { SourcePoller } from "../src/core/poller.ts";
import { SourceRegistry } from "../src/core/sources.ts";
import { normalizeEvent } from "../src/core/event.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockCli = join(here, "..", "scripts", "mock-im-cli.ts");
const cliCommand = process.execPath;
const cliArgs = mockCli;

test("HTTP 源：会话参数与 bearer token 真的发到了服务端", async () => {
  const seen: { url: string; auth: string | undefined }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", auth: req.headers.authorization });
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const conversation = url.searchParams.get("conversation") ?? "none";
    const after = url.searchParams.get("after");
    res.writeHead(200, { "content-type": "application/json" });
    if (!after) {
      res.end(JSON.stringify({ me: "codex", items: [{ id: conversation + "-1", conversation, sender: { id: "u1" }, mentions_me: true, text: "@codex hi" }], next: conversation + "-1" }));
      return;
    }
    res.end(JSON.stringify({ items: [], next: after }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  process.env.WB_HTTP_TOKEN = "secret-token";
  const transport = new HttpImTransport("http://127.0.0.1:" + port + "/hook", undefined, "WB_HTTP_TOKEN");
  assert.equal(transport.resolveToken(), "secret-token");

  const registry = new SourceRegistry();
  registry.add({ type: "im.http", kind: "im", transport: "http", url: "http://127.0.0.1:" + port + "/hook", tokenEnv: "WB_HTTP_TOKEN", channels: ["room-a", "room-b"], listen: "all" });
  const delivered: string[] = [];
  const poller = new SourcePoller({
    sources: registry,
    transportFor: (source) => (source.url ? new HttpImTransport(source.url, source.token, source.tokenEnv, source.conversationParam) : undefined),
    onEvent: async (event) => { delivered.push(event.id); },
  });
  const count = await poller.pollOnce("im.http");

  assert.equal(count, 2, "两个会话各拉一条");
  assert.deepEqual(delivered.sort(), ["room-a-1", "room-b-1"]);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => s.auth === "Bearer secret-token"), "token 应作为 bearer 发送");
  assert.ok(seen.some((s) => s.url.includes("conversation=room-a")));
  assert.ok(seen.some((s) => s.url.includes("conversation=room-b")));
  assert.equal(poller.positions["im.http::room-a"], "room-a-1");
  assert.equal(poller.positions["im.http::room-b"], "room-b-1");

  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.WB_HTTP_TOKEN;
});

test("CLI 会话参数名自动补 --", async () => {
  const calls: string[][] = [];
  const transport = {
    pull: async () => ({ items: [] }),
  };
  void transport;
  void calls;
  assert.equal(normalizeArgName("conversation"), "--conversation");
  assert.equal(normalizeArgName("--conversation"), "--conversation");
  assert.equal(normalizeArgName("  --channel  "), "--channel");
});
