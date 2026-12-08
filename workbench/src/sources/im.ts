import { spawn } from "node:child_process";
import * as http from "node:http";
import * as https from "node:https";
import type { RawEvent } from "../core/event.ts";

/** One message pulled from an IM queue. */
export interface ImMessage {
  id: string;
  conversation: string;
  /** id of the message that started the thread, when the IM provides one */
  thread?: string;
  sender: { id: string; bot?: boolean };
  /** the message mentions the agent account */
  mentions_me?: boolean;
  text: string;
  at?: string;
  url?: string;
}

export interface ImPullResult {
  /** the agent identity on this IM, when the transport knows it */
  me?: string;
  items: ImMessage[];
  /** opaque read position for the next pull */
  next?: string;
}

/** A source kind that pulls messages instead of receiving them. */
export interface ImTransport {
  /** since is the read position for this conversation (null on first pull) */
  pull(since: string | null, conversation?: string): Promise<ImPullResult>;
}

export class ImTransportError extends Error {}

/**
 * CLI transport: runs `<command> pull --after <position> --json` and reads one JSON object.
 * This keeps the source pluggable: any IM CLI with a JSON pull command works.
 */
export class CliImTransport implements ImTransport {
  #program: string;
  #extraArgs: string[];
  #conversationArg: string;

  /**
   * command: the program to run (a full path is fine).
   * args: extra arguments placed before "pull".
   */
  constructor(command: string, args?: string, conversationArg = "--conversation") {
    this.#conversationArg = conversationArg;
    if (args !== undefined) {
      this.#program = command.trim();
      this.#extraArgs = splitArgs(args);
      return;
    }
    const parts = splitArgs(command);
    this.#program = parts[0] ?? command.trim();
    this.#extraArgs = parts.slice(1);
  }

  async pull(since: string | null, conversation?: string): Promise<ImPullResult> {
    const args = [...this.#extraArgs, "pull"];
    if (conversation) args.push(normalizeArgName(this.#conversationArg), conversation);
    if (since) args.push("--after", since);
    args.push("--json");
    const raw = await run(this.#program, args);
    return parsePull(raw);
  }
}

/** HTTP transport: reads the same JSON shape from a gateway endpoint. */
export class HttpImTransport implements ImTransport {
  #url: string;
  #token?: string;
  #tokenEnv?: string;
  #conversationParam: string;

  /** token may be given inline, but tokenEnv is preferred: the env var is read at pull time. */
  constructor(url: string, token?: string, tokenEnv?: string, conversationParam = "conversation") {
    this.#url = url;
    this.#token = token;
    this.#tokenEnv = tokenEnv;
    this.#conversationParam = conversationParam;
  }

  /** The bearer token: from the environment variable first, then the inline value. */
  resolveToken(): string | undefined {
    if (this.#tokenEnv) {
      const fromEnv = process.env[this.#tokenEnv];
      if (fromEnv) return fromEnv;
    }
    return this.#token;
  }

  async pull(since: string | null, conversation?: string): Promise<ImPullResult> {
    const url = new URL(this.#url);
    if (conversation) url.searchParams.set(this.#conversationParam, conversation);
    if (since) url.searchParams.set("after", since);
    const token = this.resolveToken();
    const client = url.protocol === "https:" ? https : http;
    const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = client.request(
        url,
        {
          method: "GET",
          headers: {
            ...(token ? { authorization: "Bearer " + token } : {}),
            // no keep-alive: a pooled socket would keep the process alive
            connection: "close",
          },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => { data += chunk; });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    if (status < 200 || status >= 300) throw new ImTransportError("IM pull failed with HTTP " + status);
    return parsePull(body);
  }
}

/** CLI flags start with --; accept both "conversation" and "--conversation". */
export function normalizeArgName(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith("--") ? trimmed : "--" + trimmed.replace(/^-+/, "");
}

/** Split a command line, keeping quoted segments together. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of line.trim()) {
    if (ch === "\"") { quoted = !quoted; continue; }
    if (/\s/.test(ch) && !quoted) {
      if (current) { out.push(current); current = ""; }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

export function parsePull(raw: string): ImPullResult {
  const text = raw.trim();
  if (!text) return { items: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // some CLIs print one JSON object per line
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const items: ImMessage[] = [];
    for (const line of lines) {
      try {
        const one = JSON.parse(line) as ImPullResult;
        items.push(...(one.items ?? []));
      } catch {
        // ignore non-JSON noise
      }
    }
    return { items };
  }
  if (Array.isArray(parsed)) return { items: parsed as ImMessage[] };
  const obj = parsed as ImPullResult;
  return { me: obj.me, items: obj.items ?? [], next: obj.next };
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString(); });
    child.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    child.on("error", (e) => reject(new ImTransportError(String(e))));
    child.on("exit", (code) => {
      if (code === 0) resolve(out);
      else reject(new ImTransportError("IM pull exited with " + code + ": " + err.trim()));
    });
  });
}

/** Turn pulled IM messages into pipeline events. */
export function imMessageToEvent(message: ImMessage, source: { type: string; agentMention?: string }): RawEvent {
  const text = message.text ?? "";
  const title = text.split("\n")[0].slice(0, 120);
  return {
    source: source.type,
    type: "message",
    sender: message.sender?.id ?? "unknown",
    repo: message.conversation,
    title,
    body: text,
    labels: message.mentions_me ? ["mentions-agent"] : [],
    paths: [],
    conversationId: message.thread ?? message.conversation,
    id: message.id,
  };
}
