import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliImTransport } from "./src/sources/im.ts";
import { SourcePoller } from "./src/core/poller.ts";
import { SourceRegistry } from "./src/core/sources.ts";
const here = dirname(fileURLToPath(import.meta.url));
const cliArgs = join(here, "scripts", "mock-im-cli.ts");
const registry = new SourceRegistry();
registry.add({ type: "im.slack", kind: "im", transport: "cli", command: process.execPath, args: cliArgs, pollSeconds: 5, listen: "mentions", agentMention: "@codex", allowedSenders: ["slack:team:platform"], channels: ["team-eng", "team-ops"], conversationParam: "--conversation" });
const seen: string[] = [];
const poller = new SourcePoller({
  sources: registry,
  transportFor: (s) => (s.command ? new CliImTransport(s.command, s.args, s.conversationParam) : undefined),
  onEvent: async (e) => { seen.push(e.id + " conv=" + e.repo); },
  onError: (err, s) => console.log("ERR", s.id, err.message),
});
const n = await poller.pollOnce("im.slack");
console.log("delivered", n, seen);
console.log("positions", poller.positions);
