#!/usr/bin/env node
/**
 * Mock `codex app-server`: speaks the same JSONL protocol over stdio so the
 * workbench can run end-to-end without a real codex install.
 * Usage: node scripts/mock-codex.ts   (spawned by the app-server client)
 */
import { createInterface } from "node:readline";
import { MockAppServer } from "../src/appserver/mock-server.ts";
import type { Json, RpcRequest } from "../src/appserver/types.ts";

const mock = new MockAppServer({
  requestApproval: process.env.MOCK_REQUEST_APPROVAL === "1",
  scenario: process.env.MOCK_SCENARIO === "error" ? "error" : "normal",
  onLog: (line) => { if (process.env.MOCK_VERBOSE === "1") process.stderr.write(`[mock] ${line}\n`); },
});

let nextServerRequestId = 1000;
mock.onNotification((n) => {
  process.stdout.write(JSON.stringify(n) + "\n");
});
mock.onServerRequest(async (id, method, params) => {
  const requestId = nextServerRequestId++;
  const answer = await new Promise<Json>((resolve) => {
    const onMessage = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        let msg: RpcRequest & { result?: Json };
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === requestId && "result" in msg) {
          process.stdin.off("data", onMessage);
          resolve(msg.result ?? {});
        }
      }
    };
    process.stdin.on("data", onMessage);
    process.stdout.write(JSON.stringify({ id: requestId, method, params }) + "\n");
  });
  return answer;
});

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg: RpcRequest;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg.method) return; // client response to a server request, not a new request
  try {
    const result = await mock.handle(msg);
    process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: String(err) } }) + "\n");
  }
});
