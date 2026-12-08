import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RawEvent } from "./event.ts";
import type { EventSourceConfig, SourceRegistry } from "./sources.ts";
import { imMessageToEvent } from "../sources/im.ts";
import type { ImTransport } from "../sources/im.ts";

export interface PollerOptions {
  sources: SourceRegistry;
  onEvent: (event: RawEvent) => Promise<void>;
  /** builds the transport for a source (CLI or HTTP pull) */
  transportFor?: (source: EventSourceConfig) => ImTransport | undefined;
  onError?: (error: Error, source: EventSourceConfig) => void;
  /** file used to persist read positions across restarts */
  positionsFile?: string;
}

/**
 * Pulls messages from IM sources on a schedule.
 * Webhook sources are push based and never polled; IM sources are pull based.
 */
export class SourcePoller {
  #timers = new Map<string, NodeJS.Timeout>();
  #running = new Set<string>();
  positions: Record<string, string> = {};

  #opts: PollerOptions;

  constructor(opts: PollerOptions) {
    this.#opts = opts;
    this.positions = loadPositions(opts.positionsFile);
  }

  start(): void {
    for (const source of this.#opts.sources.list()) {
      if (source.kind !== "im" || !source.enabled) continue;
      this.#schedule(source);
    }
  }

  stop(): void {
    for (const timer of this.#timers.values()) clearInterval(timer);
    this.#timers.clear();
  }

  /** Re-schedule after the source registry changed (added, edited, removed or resynced). */
  restart(): void {
    this.stop();
    this.start();
  }

  #schedule(source: EventSourceConfig): void {
    const existing = this.#timers.get(source.id);
    if (existing) clearInterval(existing);
    const everyMs = Math.max(5, source.pollSeconds ?? 30) * 1000;
    const timer = setInterval(() => {
      void this.pollOnce(source.id);
    }, everyMs);
    timer.unref?.();
    this.#timers.set(source.id, timer);
    void this.pollOnce(source.id);
  }

  /** Pull once and feed the pipeline. Returns how many events were delivered. */
  async pollOnce(sourceId: string): Promise<number> {
    const source = this.#opts.sources.get(sourceId);
    if (!source || source.kind !== "im" || !source.enabled) return 0;
    if (this.#running.has(sourceId)) return 0;
    this.#running.add(sourceId);
    try {
      const transport = this.#opts.transportFor?.(source);
      if (!transport) {
        this.#opts.onError?.(new Error("IM source has no transport configured (set command or url)"), source);
        return 0;
      }
      // One pull per conversation, each with its own read position.
      const conversations = source.channels?.length ? source.channels : [undefined];
      let delivered = 0;
      for (const conversation of conversations) {
        const key = positionKey(sourceId, conversation);
        const since = this.positions[key] ?? null;
        const result = await transport.pull(since, conversation);
        for (const message of result.items ?? []) {
          if (conversation && message.conversation && message.conversation !== conversation) continue;
          if (source.listen === "mentions" && !message.mentions_me) continue;
          const event = imMessageToEvent(message, source);
          await this.#opts.onEvent(event);
          delivered += 1;
        }
        if (result.next) {
          this.positions[key] = result.next;
          savePositions(this.#opts.positionsFile, this.positions);
        } else if (result.items?.length) {
          this.positions[key] = result.items[result.items.length - 1].id;
          savePositions(this.#opts.positionsFile, this.positions);
        }
      }
      return delivered;
    } catch (err) {
      this.#opts.onError?.(err as Error, source);
      return 0;
    } finally {
      this.#running.delete(sourceId);
    }
  }
}

/** Positions are tracked per source AND per conversation. */
export function positionKey(sourceId: string, conversation?: string): string {
  return sourceId + "::" + (conversation ?? "*");
}

function loadPositions(file?: string): Record<string, string> {
  if (!file) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

function savePositions(file: string | undefined, positions: Record<string, string>): void {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(positions, null, 2), "utf8");
  } catch {
    // positions are best effort
  }
}
