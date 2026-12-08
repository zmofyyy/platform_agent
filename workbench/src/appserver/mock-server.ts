import type { Json, RpcNotification, RpcRequest } from "./types.ts";

export interface MockOptions {
  /** whether the scripted turn asks for command approval before finishing */
  requestApproval?: boolean;
  /** 'error' makes the turn fail with a non-retryable error notification */
  scenario?: "normal" | "error";
  onLog?: (line: string) => void;
}

/**
 * In-process stand-in for `codex app-server`. Speaks the same JSONL protocol so the
 * workbench can be developed and tested without a real codex install.
 */
export class MockAppServer {
  #nextThread = 1;
  #nextTurn = 1;
  #threads = new Map<string, { id: string; cwd: string; instructions: string; role: string }>();
  #emit: (n: RpcNotification) => void = () => {};
  #serverRequest: (id: number | string, method: string, params: Json) => Promise<Json> = async () => ({});

  #opts: MockOptions;

  constructor(opts: MockOptions = {}) {
    this.#opts = opts;
  }

  onNotification(cb: (n: RpcNotification) => void): void { this.#emit = cb; }
  onServerRequest(cb: (id: number | string, method: string, params: Json) => Promise<Json>): void {
    this.#serverRequest = cb;
  }

  async handle(msg: RpcRequest): Promise<Json> {
    const { method, params } = msg;
    this.#opts.onLog?.(`-> ${method}`);
    switch (method) {
      case "initialize":
        return {
          userAgent: "codex-mock/0.1",
          codexHome: "/mock/codex-home",
          platformFamily: "windows",
          platformOs: "windows",
        };
      case "initialized":
        return {};
      case "thread/start": {
        const p = (params ?? {}) as Record<string, Json>;
        const id = `mock-thread-${this.#nextThread++}`;
        const instructions = String(p.developerInstructions ?? "");
        this.#threads.set(id, { id, cwd: String(p.cwd ?? "."), instructions, role: detectRole(instructions) });
        return {
          thread: { id, cwd: p.cwd, status: "active" },
          model: String(p.model ?? "mock-model"),
          modelProvider: "mock",
          cwd: p.cwd,
          approvalPolicy: p.approvalPolicy ?? null,
          approvalsReviewer: p.approvalsReviewer ?? "user",
          sandbox: p.sandbox ?? { type: "readOnly", networkAccess: false },
        };
      }
      case "thread/resume": {
        const p = (params ?? {}) as { threadId?: string };
        const thread = this.#threads.get(String(p.threadId));
        return { thread: { id: String(p.threadId), cwd: thread?.cwd, status: "active" }, model: "mock-model" };
      }
      case "turn/start": {
        const p = (params ?? {}) as { threadId?: string; input?: { type: string; text?: string }[] };
        const thread = this.#threads.get(String(p.threadId));
        const turnId = `mock-turn-${this.#nextTurn++}`;
        const text = (p.input ?? []).map((i) => i.text ?? "").join("\n");
        this.#script(thread?.role ?? "auto", turnId, String(p.threadId), text);
        return { turn: { id: turnId, status: "inProgress", items: [] } };
      }
      case "review/start": {
        const turnId = `mock-turn-${this.#nextTurn++}`;
        this.#emit({
          method: "turn/started",
          params: { threadId: "mock-review-thread", turn: { id: turnId, status: "inProgress" } },
        });
        this.#emit({
          method: "item/agentMessage/delta",
          params: { threadId: "mock-review-thread", turnId, itemId: "review-item", delta: "Review passed: the changes stay focused." },
        });
        this.#emit({
          method: "turn/completed",
          params: { threadId: "mock-review-thread", turn: { id: turnId, status: "completed" } },
        });
        return { turn: { id: turnId, status: "inProgress" }, reviewThreadId: "mock-review-thread" };
      }
      case "turn/interrupt":
        return {};
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  #script(role: string, turnId: string, threadId: string, prompt: string): void {
    const steps: Array<() => void> = [];
    steps.push(() => {
      this.#emit({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    });
    steps.push(() => {
      this.#emit({
        method: "item/started",
        params: { threadId, turnId, item: { id: "agent-item", type: "agentMessage" } },
      });
      this.#emit({
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "agent-item", delta: roleOutput(role, prompt) },
      });
      this.#emit({
        method: "item/completed",
        params: { threadId, turnId, item: { id: "agent-item", type: "agentMessage", text: roleOutput(role, prompt) } },
      });
    });
    if (this.#opts.scenario === "error") {
      steps.push(() => {
        this.#emit({
          method: "error",
          params: {
            threadId,
            turnId,
            error: { message: "mock: model stream disconnected", codexErrorInfo: { responseStreamDisconnected: {} } },
            willRetry: false,
          },
        });
      });
    } else if (this.#opts.requestApproval) {
      steps.push(() => {
        void this.#serverRequest(0, "item/commandExecution/requestApproval", {
          threadId,
          turnId,
          itemId: "cmd-item",
          command: "npm test",
          cwd: ".",
          reason: "run tests before delivery",
        }).then((decision) => {
          const ok = (decision as { decision?: string })?.decision === "accept";
          if (!ok) {
            this.#emit({
              method: "turn/completed",
              params: { threadId, turn: { id: turnId, status: "interrupted" } },
            });
            return;
          }
          this.#finish(turnId, threadId);
        });
      });
    } else {
      steps.push(() => this.#finish(turnId, threadId));
    }

    let i = 0;
    const tick = () => {
      if (i >= steps.length) return;
      steps[i++]();
      setTimeout(tick, 2);
    };
    setTimeout(tick, 2);
  }

  #finish(turnId: string, threadId: string): void {
    this.#emit({
      method: "item/fileChange/patchUpdated",
      params: { threadId, turnId, itemId: "file-item", patch: "--- a/src/app.ts\n+++ b/src/app.ts\n@@\n+// fix\n" },
    });
    this.#emit({
      method: "turn/diff/updated",
      params: { threadId, turnId, diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@\n+// fix\n" },
    });
    this.#emit({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed", items: [] } },
    });
  }
}

function detectRole(instructions: string): string {
  for (const role of ["planner", "implementer", "reviewer"]) {
    if (instructions.toLowerCase().includes(role)) return role;
  }
  return "auto";
}

function roleOutput(role: string, prompt: string): string {
  const firstLine = prompt.split("\n").find((l) => l.trim()) ?? "";
  switch (role) {
    case "planner":
      return `[Plan] Split "${firstLine.slice(0, 40)}" into 3 steps: locate, fix, test.`;
    case "implementer":
      return `[Implementation] Changed 1 file and added a test: ${firstLine.slice(0, 40)}`;
    case "reviewer":
      return `[Review] No blocking issues, ready to merge.`;
    default:
      return `[Result] Handled: ${firstLine.slice(0, 60)}`;
  }
}
