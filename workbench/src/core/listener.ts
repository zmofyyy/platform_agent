import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { dedupeKey, normalizeEvent } from "./event.ts";
import type { NormalizedEvent, RawEvent } from "./event.ts";
import { matchesSource } from "./sources.ts";
import type { SourceRegistry } from "./sources.ts";

export interface ListenerOptions {
  port?: number;
  host?: string;
  /** Reject deliveries that fail authentication (shared secret, signature, ...). */
  verify?: (req: IncomingMessage, body: string) => boolean | Promise<boolean>;
  onEvent: (event: NormalizedEvent) => void | Promise<void>;
  onError?: (err: Error) => void;
  /** Dedupe window in milliseconds. */
  dedupeTtlMs?: number;
  maxBodyBytes?: number;
  /** Extra routes (inbox, review, ...). Return true when the request was handled. */
  extraRoutes?: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;
  /** Configurable event sources: which paths are accepted and what they accept. */
  sources?: SourceRegistry;
}

/**
 * Stage 01 — external event intake. Accepts webhook deliveries and manual posts,
 * normalizes them and drops duplicates.
 */
export class EventListener {
  #server: Server | undefined;
  #seen = new Map<string, number>();
  #opts: ListenerOptions;

  constructor(opts: ListenerOptions) {
    this.#opts = opts;
  }

  async listen(): Promise<{ port: number; url: string }> {
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch((err: unknown) => {
        this.#opts.onError?.(err as Error);
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      });
    });
    this.#server = server;
    const port = this.#opts.port ?? 0;
    const host = this.#opts.host ?? "127.0.0.1";
    await new Promise<void>((resolve) => server.listen(port, host, () => resolve()));
    const address = server.address();
    const actual = typeof address === "object" && address ? address.port : port;
    return { port: actual, url: `http://${host}:${actual}` };
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (this.#opts.extraRoutes && (await this.#opts.extraRoutes(req, res, url))) return;
    if (req.method === "GET" && url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, seen: this.#seen.size }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    if (!url.pathname.startsWith("/hooks/") && url.pathname !== "/events") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    const body = await readBody(req, this.#opts.maxBodyBytes ?? 1_000_000);
    if (this.#opts.verify) {
      const ok = await this.#opts.verify(req, body);
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }

    let payload: RawEvent;
    try {
      payload = JSON.parse(body) as RawEvent;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_json" }));
      return;
    }
    const registry = this.#opts.sources;
    const configured = registry && url.pathname.startsWith("/hooks/") ? registry.byPath(url.pathname) : undefined;
    if (registry && url.pathname.startsWith("/hooks/") && !configured) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown_source", path: url.pathname }));
      return;
    }

    // The configured source type wins over the URL slug: a source may live on a
    // custom path while still being, for example, a "slack.event" source.
    const slug = url.pathname.startsWith("/hooks/") ? url.pathname.slice("/hooks/".length) : payload.source;
    const raw: RawEvent = { ...payload, source: configured?.type ?? (slug || payload.source) };

    let event: NormalizedEvent;
    try {
      event = normalizeEvent(raw);
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (err as Error).message }));
      return;
    }

    if (configured) {
      const match = matchesSource(configured, event);
      if (!match.ok) {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "filtered", reason: match.reason, source: configured.id }));
        return;
      }
    }

    const key = dedupeKey(event);
    const ttl = configured?.dedupeTtl
      ? parseDuration(configured.dedupeTtl) ?? this.#opts.dedupeTtlMs ?? 5 * 60 * 1000
      : this.#opts.dedupeTtlMs ?? 5 * 60 * 1000;
    const now = Date.now();
    for (const [k, at] of this.#seen) if (now - at > ttl) this.#seen.delete(k);
    if (this.#seen.has(key)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "duplicate", id: event.id }));
      return;
    }
    this.#seen.set(key, now);

    try {
      await this.#opts.onEvent(event);
    } catch (err) {
      this.#opts.onError?.(err as Error);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "handler_failed" }));
      return;
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "accepted", id: event.id }));
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    // Windows/libuv asserts if sockets are torn down while the server handle is closing:
    // drop idle connections first, give them a tick, then hard-close the rest.
    server.closeIdleConnections?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** "30m" / "24h" / "45s" -> milliseconds */
export function parseDuration(value: string): number | undefined {
  const m = /^(\d+)(s|m|h|d)$/.exec(value.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "s") return n * 1000;
  if (unit === "m") return n * 60 * 1000;
  if (unit === "h") return n * 60 * 60 * 1000;
  return n * 24 * 60 * 60 * 1000;
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
