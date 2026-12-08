import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  InitializeParams,
  InitializeResult,
  Json,
  RpcNotification,
  RpcRequest,
  RpcResponse,
} from "./types.ts";

export interface AppServerClientOptions {
  /** e.g. "codex" with args ["app-server", "--listen", "stdio://"] */
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  clientInfo?: { name: string; title?: string; version: string };
  capabilities?: InitializeParams["capabilities"];
  onNotification?: (n: RpcNotification) => void;
  onServerRequest?: (r: RpcRequest) => Json | void | Promise<Json | void>;
  onStderr?: (line: string) => void;
}

type Pending = { resolve: (v: Json) => void; reject: (e: Error) => void };

/**
 * Thin client for the codex app-server JSON-RPC-over-JSONL protocol.
 * Transport: newline-delimited JSON on the child process stdio.
 */
export class AppServerClient {
  #proc: ChildProcessWithoutNullStreams | undefined;
  #pending = new Map<number | string, Pending>();
  #nextId = 1;
  #buffer = "";
  #startPromise: Promise<InitializeResult> | undefined;
  #closed = false;

  #opts: AppServerClientOptions;

  constructor(opts: AppServerClientOptions) {
    this.#opts = opts;
  }

  get pid(): number | undefined { return this.#proc?.pid; }

  async start(): Promise<InitializeResult> {
    if (this.#startPromise) return this.#startPromise;
    this.#startPromise = this.#handshake();
    return this.#startPromise;
  }

  async #handshake(): Promise<InitializeResult> {
    const spawnPlan = resolveSpawn(this.#opts.command, this.#opts.args ?? []);
    const proc = spawn(spawnPlan.cmd, spawnPlan.args, {
      cwd: this.#opts.cwd,
      env: { ...process.env, ...this.#opts.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: spawnPlan.shell,
    });
    this.#proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => this.#onData(chunk));
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) this.#opts.onStderr?.(line);
      }
    });
    proc.on("exit", (code) => {
      this.#closed = true;
      for (const [, p] of this.#pending) p.reject(new Error(`app-server exited with code ${code}`));
      this.#pending.clear();
    });

    const init = await this.request("initialize", {
      clientInfo: this.#opts.clientInfo ?? { name: "codex-workbench", version: "0.1.0" },
      capabilities: this.#opts.capabilities ?? {},
    } satisfies InitializeParams);
    this.notify("initialized", undefined);
    return init as unknown as InitializeResult;
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let index: number;
    while ((index = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (!line) continue;
      let msg: RpcRequest | RpcResponse | RpcNotification;
      try {
        msg = JSON.parse(line);
      } catch {
        this.#opts.onStderr?.(`[non-json] ${line}`);
        continue;
      }
      this.#dispatch(msg);
    }
  }

  #dispatch(msg: RpcRequest | RpcResponse | RpcNotification): void {
    if ("method" in msg && "id" in msg) {
      // server-initiated request (approval): the client must answer with the same id
      void Promise.resolve(this.#opts.onServerRequest?.(msg)).then(
        (result) => this.#send({ id: msg.id, result: (result ?? {}) as Json }),
        (err: unknown) => this.#send({ id: msg.id, error: { code: -32603, message: String(err) } }),
      );
      return;
    }
    if ("method" in msg) {
      this.#opts.onNotification?.(msg);
      return;
    }
    const pending = this.#pending.get(msg.id);
    if (!pending) return;
    this.#pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    else pending.resolve(msg.result ?? {});
  }

  #send(payload: Json): void {
    if (!this.#proc || this.#closed) return;
    this.#proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  request(method: string, params?: Json): Promise<Json> {
    if (this.#closed) return Promise.reject(new Error("app-server client is closed"));
    const id = this.#nextId++;
    const promise = new Promise<Json>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#send({ id, method, ...(params === undefined ? {} : { params }) });
    return promise;
  }

  notify(method: string, params?: Json): void {
    this.#send({ method, ...(params === undefined ? {} : { params }) });
  }

  /** Answer a server-initiated request (approvals) with the same id. */
  respond(id: number | string, result: Json): void {
    this.#send({ id, result });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#proc?.kill();
  }
}

/**
 * On Windows the npm-installed codex lives behind a .cmd/.ps1 shim that Node
 * cannot exec directly - it needs a shell. Real .exe binaries are spawned as-is.
 */
export function resolveSpawn(command: string, args: string[]): { cmd: string; args: string[]; shell: boolean } {
  if (process.platform !== "win32") return { cmd: command, args, shell: false };
  if (/\.exe$/i.test(command)) return { cmd: command, args, shell: false };
  // npm shims (codex.cmd / codex.ps1) need cmd.exe; build the command line ourselves
  // so the arguments stay properly escaped.
  const quote = (s: string) => (/\s/.test(s) && !/^".*"$/.test(s) ? '"' + s + '"' : s);
  const line = [quote(command), ...args.map(quote)].join(" ");
  const wrapped = line.startsWith('"') ? '"' + line + '"' : line;
  return { cmd: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", wrapped], shell: false };
}
