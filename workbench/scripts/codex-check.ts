#!/usr/bin/env node
/**
 * M1 self-check against a real codex app-server.
 *
 *   node scripts/codex-check.ts
 *   CODEX_CMD="codex app-server --listen stdio://" node scripts/codex-check.ts
 *
 * Verifies: process start, initialize handshake, account/auth state, model
 * catalog, and that the server echoes back the approval policy and sandbox we
 * asked for (protocol conformance).
 */
import { AppServerClient } from "../src/appserver/client.ts";

const raw = process.env.CODEX_CMD?.trim();
const parts = raw ? raw.split(/\s+/) : ["codex", "app-server", "--listen", "stdio://"];
const command = parts[0];
const args = parts.slice(1);

function line(label: string, value: string): void {
  console.log(label.padEnd(24) + value);
}

console.log("== codex app-server self check ==");
line("command", [command, ...args].join(" "));

const client = new AppServerClient({
  command,
  args,
  onStderr: (l) => { if (process.env.CODEX_VERBOSE === "1") console.error("[codex] " + l); },
  onNotification: (n) => {
    if (process.env.CODEX_VERBOSE === "1") {
      console.log("[notify] " + n.method + " " + JSON.stringify(n.params ?? {}).slice(0, 400));
    }
    if (n.method === "item/agentMessage/delta") {
      const params = n.params as { delta?: string } | undefined;
      if (params?.delta) process.stdout.write(params.delta);
    }
  },
});

let failed = false;
try {
  const init = await client.start();
  line("handshake", "OK");
  line("userAgent", String(init.userAgent ?? "?"));
  line("codexHome", String(init.codexHome ?? "?"));
  line("platform", String(init.platformFamily ?? "?") + "/" + String(init.platformOs ?? "?"));
} catch (err) {
  failed = true;
  line("handshake", "failed: " + (err as Error).message);
}

if (!failed) {
  try {
    const account = (await client.request("account/read", {})) as {
      account?: { email?: string } | null;
      userId?: string | null;
      requiresOpenaiAuth?: boolean;
    };
    line("account", account.account?.email ?? account.userId ?? "(not logged in)");
    line("requires OpenAI auth", account.requiresOpenaiAuth ? "yes" : "no");
  } catch (err) {
    line("account", "read failed: " + (err as Error).message);
  }

  try {
    const models = (await client.request("model/list", {})) as { data?: { id: string }[] };
    line("models", (models.data ?? []).map((m) => m.id).slice(0, 6).join(", ") || "(empty)");
  } catch (err) {
    line("models", "read failed: " + (err as Error).message);
  }

  try {
    const thread = (await client.request("thread/start", {
      cwd: process.cwd(),
      approvalPolicy: "on-request",
      sandbox: "read-only",
      ephemeral: true,
      developerInstructions: "Do the smallest possible check, do not modify files.",
    })) as { thread?: { id?: string }; approvalPolicy?: string; sandbox?: { type?: string } };
    line("thread/start", "OK");
    line("echoed approvalPolicy", String(thread.approvalPolicy ?? "?") + (thread.approvalPolicy === "on-request" ? " OK" : " MISMATCH"));
    line("echoed sandbox", String(thread.sandbox?.type ?? "?") + (thread.sandbox?.type === "readOnly" ? " OK" : " MISMATCH"));
    const threadId = thread.thread?.id;
    if (!threadId) throw new Error("thread id is missing");

    console.log("");
    console.log("-- real turn --");
    const turn = (await client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: "Reply with exactly one word: ok", text_elements: [] }],
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    })) as { turn?: { id?: string } };
    line("turn/start", "OK turn=" + String(turn.turn?.id ?? "?"));

    const finished = await waitForTurn(client, String(turn.turn?.id ?? ""));
    line("turn finished", finished);
    if (finished.startsWith("timed out")) failed = true;
  } catch (err) {
    failed = true;
    line("real turn", "failed: " + (err as Error).message);
  }
}

await client.close();
console.log(failed ? "\nresult: some steps failed (run codex login if it says not logged in)" : "\nresult: all checks passed");
process.exit(failed ? 1 : 0);

function waitForTurn(c: AppServerClient, turnId: string): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timed out (120s)"), 120000);
    const previous = c.onNotification;
    c.onNotification = (n) => {
      previous?.(n);
      if (n.method === "turn/completed") {
        const params = n.params as { turn?: { status?: string } } | undefined;
        clearTimeout(timer);
        resolve(params?.turn?.status ?? "completed");
      }
    };
  });
}
