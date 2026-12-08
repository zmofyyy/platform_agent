#!/usr/bin/env node
/**
 * Runnable workbench service: external listener + orchestrator + one app-server process per repo.
 *
 *   node scripts/workbench.ts
 *   curl -X POST http://127.0.0.1:8787/hooks/github.webhook -H 'content-type: application/json' -d '{"type":"issue_comment","sender":"github:team:platform","repo":"acme/payments","title":"checkout 502","body":"@codex fix","labels":["bug"],"paths":["src/checkout.ts"],"conversationId":"issue-1"}'
 *
 * Backend selection:
 *   CODEX_CMD="codex app-server --listen stdio://"   use a real codex (or another app-server)
 *   WORKBENCH_BACKEND=real|mock                      force one of them (default: auto-detect)
 *
 * Review endpoints (workbench-only delivery):
 *   GET  /inbox                  list items waiting for a human
 *   POST /inbox/:id/review       {"decision":"approved"|"rejected"}
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerClient } from "../src/appserver/client.ts";
import { RepoProcessPool } from "../src/appserver/process-pool.ts";
import { ApprovalCenter } from "../src/core/approvals.ts";
import { EventListener } from "../src/core/listener.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { TraceStore } from "../src/core/store.ts";
import { SourceRegistry } from "../src/core/sources.ts";
import type { EventSourceConfig } from "../src/core/sources.ts";
import { SourcePoller } from "../src/core/poller.ts";
import { CliImTransport, HttpImTransport } from "../src/sources/im.ts";
import { deriveDecisions, deriveMetrics, deriveTickets, deriveTriggers } from "../src/core/tickets.ts";
import { loadWorkflow } from "../src/core/workflow.ts";

const here = dirname(fileURLToPath(import.meta.url));
const workflowPath = process.env.WORKBENCH_WORKFLOW?.trim() ?? join(here, "..", "workflows", "example.yaml");
const workflow = loadWorkflow(workflowPath);
const store = new TraceStore();
const approvals = new ApprovalCenter();
// Event sources are configurable at runtime; the workflow YAML only seeds them.
const stateDir = process.env.WORKBENCH_STATE_DIR ?? join(here, "..", ".workbench");
const sources = new SourceRegistry(join(stateDir, "sources.json"));
sources.seedFromWorkflow(workflow.trigger?.sources ?? []);

function hasCommand(cmd: string): boolean {
  const probe = process.platform === "win32"
    ? spawnSync("where", [cmd], { encoding: "utf8" })
    : spawnSync("which", [cmd], { encoding: "utf8" });
  return probe.status === 0 && Boolean((probe.stdout ?? "").trim());
}

function resolveBackend(): { name: string; command: string; args: string[] } {
  const raw = process.env.CODEX_CMD?.trim();
  if (raw) {
    const parts = raw.split(/\s+/);
    return { name: "custom", command: parts[0], args: parts.slice(1) };
  }
  const explicit = process.env.WORKBENCH_BACKEND?.trim().toLowerCase();
  if (explicit === "mock") return { name: "mock", command: process.execPath, args: [join(here, "mock-codex.ts")] };
  if (explicit === "real" || hasCommand("codex")) {
    return { name: "real", command: "codex", args: ["app-server", "--listen", "stdio://"] };
  }
  return { name: "mock", command: process.execPath, args: [join(here, "mock-codex.ts")] };
}

const backend = resolveBackend();
let orchestrator!: Orchestrator;

const pool = new RepoProcessPool({
  create: async (repo) => {
    const client = new AppServerClient({
      command: backend.command,
      args: backend.args,
      env: { MOCK_REQUEST_APPROVAL: backend.name === "mock" ? "1" : "" },
      onNotification: (n) => orchestrator.onNotification(repo, n),
      onServerRequest: (r) => orchestrator.onServerRequest(repo, r),
    });
    await client.start();
    console.log("[workbench] repo=" + repo + " app-server pid=" + (client.pid ?? "?") + " cmd=" + backend.command);
    return client;
  },
});

orchestrator = new Orchestrator({
  workflow,
  store,
  approvals,
  pool,
  sources,
  cwdForRepo: (repo) => join(here, "..", "..", repo.replace(/[^a-zA-Z0-9._-]/g, "_") || "repo"),
});

// No human in the loop yet: the auto-review tier accepts, the user tier waits for the workbench UI.
approvals.handler = async (req) => {
  const mode = String((req.context as { mode?: string } | undefined)?.mode ?? "unknown_sender");
  const decision = mode === "authorized" ? "accept" : "decline";
  console.log("[workbench] approval " + req.method + " · tier=" + mode + " → " + decision);
  return { decision };
};

const listener = new EventListener({
  port: Number(process.env.PORT ?? 8787),
  sources,
  verify: process.env.WORKBENCH_TOKEN
    ? (req) => req.headers["x-workbench-token"] === process.env.WORKBENCH_TOKEN
    : undefined,
  onEvent: async (event) => {
    const before = store.size;
    const result = await orchestrator.handle(event);
    console.log("\n[workbench] event " + event.id + " · " + result.decision.mode);
    for (const entry of store.list().slice(before)) {
      console.log("  [" + entry.stage.padEnd(9) + "] " + entry.message);
    }
  },
  onError: (err) => console.error("[workbench] error: " + err.message),
  extraRoutes: async (req, res, url) => {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/ui")) {
      const html = readFileSync(join(here, "..", "src", "ui", "dashboard.html"), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return true;
    }
    if (req.method === "GET" && url.pathname === "/ui/rules.js") {
      const script = readFileSync(join(here, "..", "src", "ui", "rules.js"), "utf8");
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(script);
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/sources/resync") {
      sources.resetFromWorkflow(workflow.trigger?.sources ?? []);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sources: sources.list().map(redactSource) }));
      poller.restart();
      return true;
    }
    if (req.method === "GET" && url.pathname === "/api/sources") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sources: sources.list().map(redactSource) }));
      poller.restart();
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/sources") {
      const body = await readBody(req);
      let cfg: Record<string, unknown>;
      try {
        cfg = JSON.parse(body) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return true;
      }
      if (typeof cfg.type !== "string" || !cfg.type) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "type_required" }));
        return true;
      }
      let created;
      try {
        created = sources.add(cfg as never);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
        return true;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(redactSource(created)));
      poller.restart();
      return true;
    }
    const sourceRoute = /^\/api\/sources\/([^/]+)$/.exec(url.pathname);
    if (sourceRoute && req.method === "PATCH") {
      const body = await readBody(req);
      let patch: Record<string, unknown>;
      try {
        patch = JSON.parse(body) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return true;
      }
      let updated;
      try {
        updated = sources.update(sourceRoute[1], patch as never);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
        return true;
      }
      if (!updated) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(redactSource(updated)));
      poller.restart();
      return true;
    }
    if (sourceRoute && req.method === "DELETE") {
      const ok = sources.remove(sourceRoute[1]);
      poller.restart();
      res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { ok: true } : { error: "not_found" }));
      return true;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(workbenchState()));
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/trace/clear") {
      store.clear();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }
    if (req.method === "GET" && url.pathname === "/inbox") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: orchestrator.inbox.list() }));
      return true;
    }
    const review = /^\/inbox\/([^/]+)\/review$/.exec(url.pathname);
    if (req.method === "POST" && review) {
      const body = await readBody(req);
      let decision = "approved";
      let note: string | undefined;
      try {
        const parsed = JSON.parse(body) as { decision?: string; note?: string };
        if (parsed.decision === "rejected") decision = "rejected";
        note = parsed.note;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return true;
      }
      const item = orchestrator.inbox.review(review[1], decision, note);
      if (!item) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(item));
      return true;
    }
    return false;
  },
});

function redactSource(source: EventSourceConfig): EventSourceConfig {
  const { token, ...rest } = source;
  return rest as EventSourceConfig;
}

function workbenchState() {
  const rawRuns = orchestrator.runs;
  const runs = rawRuns.map((run) => {
    const outcomes = run.outcomes;
    const status = outcomes.length === 0
      ? (run.skipped ?? "skipped")
      : outcomes.every((o) => o.status === "completed")
        ? "completed"
        : outcomes[0].status;
    return {
      at: run.event.receivedAt,
      event_id: run.event.id,
      source: run.event.source,
      type: run.event.type,
      sender: run.event.sender,
      title: run.event.title ?? run.event.type,
      mode: run.decision.mode,
      approval: run.decision.approvalPolicy,
      sandbox: run.decision.sandbox.type,
      roles: outcomes.map((o) => o.role),
      status,
      deliveries: run.deliveries.map((d) => d.target),
      skipped: run.skipped,
    };
  });
  const inboxItems = orchestrator.inbox.list();
  const tickets = deriveTickets(rawRuns, inboxItems);
  const triggers = deriveTriggers(rawRuns);
  const decisions = deriveDecisions(rawRuns);
  const metrics = deriveMetrics(rawRuns, tickets, sources.list().map((s) => ({ id: s.type, enabled: s.enabled })));
  return {
    backend: backend.name,
    workflow: { id: workflow.id, name: workflow.name },
    trace: store.list(),
    inbox: inboxItems,
    threads: orchestrator.threadRegistry.list(),
    roles: workflow.agents.map((a) => ({ role: a.role, instructions: a.instructions })),
    sources: sources.list().map(redactSource),
    positions: poller.positions,
    runs,
    tickets,
    triggers,
    decisions,
    metrics,
    policy: workflow.policy,
    delivery: workflow.delivery,
    steps: workflow.steps,
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const poller = new SourcePoller({
  sources,
  positionsFile: join(stateDir, "positions.json"),
  transportFor: (source: EventSourceConfig) => {
    if (source.kind !== "im") return undefined;
    if (source.transport === "http" && source.url) {
      return new HttpImTransport(source.url, source.token, source.tokenEnv, source.conversationParam);
    }
    if (source.command) {
      return new CliImTransport(source.command, source.args, source.conversationParam);
    }
    return undefined;
  },
  onEvent: async (event) => {
    const before = store.size;
    const result = await orchestrator.handle(event);
    console.log("[workbench] pulled " + event.source + " -> " + result.decision.mode);
    for (const entry of store.list().slice(before)) {
      console.log("  [" + entry.stage.padEnd(9) + "] " + entry.message);
    }
  },
  onError: (err, source) => {
    console.error("[workbench] IM pull failed for " + source.id + ": " + err.message);
  },
});
poller.start();

const { url } = await listener.listen();
console.log("[workbench] listening on " + url + "/hooks/<source> · health check " + url + "/healthz · inbox " + url + "/inbox");
console.log("[workbench] app-server backend: " + backend.name + " (" + [backend.command, ...backend.args].join(" ") + ")");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void (async () => {
      await listener.close();
      poller.stop();
      await pool.closeAll();
      process.exit(0);
    })();
  });
}
