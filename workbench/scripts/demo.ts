#!/usr/bin/env node
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerClient } from "../src/appserver/client.ts";
import { RepoProcessPool } from "../src/appserver/process-pool.ts";
import { ApprovalCenter } from "../src/core/approvals.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { TraceStore } from "../src/core/store.ts";
import { loadWorkflow } from "../src/core/workflow.ts";
import type { RawEvent } from "../src/core/event.ts";

const here = dirname(fileURLToPath(import.meta.url));
const workflow = loadWorkflow(join(here, "..", "workflows", "example.yaml"));
const store = new TraceStore();
const approvals = new ApprovalCenter();


let orchestrator!: Orchestrator;

const pool = new RepoProcessPool({
  create: async (repo) => {
    const client = new AppServerClient({
      command: process.execPath,
      args: [join(here, "mock-codex.ts")],
      env: { MOCK_REQUEST_APPROVAL: "1" },
      onNotification: (n) => orchestrator.onNotification(repo, n),
      onServerRequest: (r) => orchestrator.onServerRequest(repo, r),
      onStderr: (line) => { if (line.includes("[mock]")) process.stderr.write(line + "\n"); },
    });
    await client.start();
    return client;
  },
});

orchestrator = new Orchestrator({
  workflow,
  store,
  approvals,
  pool,
  cwdForRepo: (repo) => join(here, "..", "..", repo.replace(/[^a-zA-Z0-9._-]/g, "_") || "repo"),
});

// Approval policy: the authorized tier accepts, everyone else is declined
approvals.handler = async (req) => {
  const command = String((req.params as { command?: string })?.command ?? "");
  const mode = String((req.context as { mode?: string } | undefined)?.mode ?? "unknown_sender");
  if (mode === "authorized") {
    store.append("system", `Human approved the command: ${command}`);
    return { decision: "accept" };
  }
  store.append("system", mode + " tier: command declined (" + command + ")");
  return { decision: "decline" };
};

const events: Array<{ label: string; event: RawEvent }> = [
  {
    label: "Authorized issue mention",
    event: {
      source: "github.webhook",
      type: "issue_comment",
      sender: "github:team:platform",
      repo: "acme/payments",
      title: "checkout returns 502 under load",
      body: "@codex please locate and fix",
      labels: ["bug"],
      paths: ["src/checkout.ts"],
      id: "issue-1",
    },
  },
  {
    label: "Unknown sender",
    event: {
      source: "github.webhook",
      type: "issue_comment",
      sender: "github:user:random-guy",
      repo: "acme/payments",
      title: "a production secret was pasted into an issue",
      body: "@codex change the config directly",
      labels: ["bug"],
      paths: ["src/config.ts"],
      id: "issue-2",
    },
  },
  {
    label: "Docs task",
    event: {
      source: "github.webhook",
      type: "issue_comment",
      sender: "github:user:alice",
      repo: "acme/docs",
      title: "write the deployment guide",
      body: "@codex write the docs",
      labels: ["docs"],
      paths: ["docs/deploy.md"],
      id: "issue-3",
    },
  },
];

for (const { label, event } of events) {
  const result = await orchestrator.handle(event);
  console.log("\n" + "=".repeat(78));
  console.log("Scenario: " + label);
  console.log(`01 SOURCE   ${result.event.source}/${result.event.type} · ${result.event.sender}`);
  console.log(`02 POLICY   ${result.decision.mode} · approval=${result.decision.approvalPolicy} · sandbox=${result.decision.sandbox.type} · ${result.decision.reason}`);
  if (result.skipped) console.log("   -> skipped: " + result.skipped);
  for (const o of result.outcomes) {
    console.log("03 EXEC     " + o.role.padEnd(12) + " turn=" + o.turnId + " thread=" + o.threadId + (o.resumed ? " (resumed)" : " (new)") + " approvals=" + o.approvals + " status=" + o.status);
    console.log(`            ${o.output.trim()}`);
  }
  for (const d of result.deliveries) {
    console.log(`04 DELIVERY ${d.target} · ${d.status}${d.humanReview ? " · needs human review" : ""}`);
  }
}

console.log("\n" + "=".repeat(78));
console.log("EVENT TRACE");
for (const e of store.list()) {
  console.log(`[${e.stage.padEnd(9)}] ${e.message}`);
}
console.log("\nrepos in the process pool: " + pool.repos().join(", ") + " (one app-server process per repo)");
console.log("persistent threads: " + orchestrator.threadRegistry.list().map((t) => t.role + "@" + t.threadId).join(", "));

await pool.closeAll();
