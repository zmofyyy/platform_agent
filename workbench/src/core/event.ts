import type { Json } from "../appserver/types.ts";

export interface RawEvent {
  source: string;
  type: string;
  sender: string;
  repo?: string;
  title?: string;
  body?: string;
  labels?: string[];
  paths?: string[];
  id?: string;
  /** Stable id of the conversation this event belongs to (e.g. issue number). */
  conversationId?: string;
}

export interface NormalizedEvent {
  id: string;
  source: string;
  type: string;
  sender: string;
  repo?: string;
  title?: string;
  body: string;
  labels: string[];
  paths: string[];
  conversationId?: string;
  receivedAt: string;
  raw?: Json;
}

/** Normalize any inbound event into the single shape the pipeline understands. */
export function normalizeEvent(raw: RawEvent): NormalizedEvent {
  if (!raw?.source) throw new Error("event.source is required");
  if (!raw?.type) throw new Error("event.type is required");
  if (!raw?.sender) throw new Error("event.sender is required");
  return {
    id: raw.id ?? `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    source: raw.source,
    type: raw.type,
    sender: raw.sender,
    repo: raw.repo,
    title: raw.title,
    body: raw.body ?? "",
    labels: raw.labels ?? [],
    paths: raw.paths ?? [],
    conversationId: raw.conversationId,
    receivedAt: new Date().toISOString(),
    raw: raw as unknown as Json,
  };
}

/**
 * Stable key used by listeners to drop duplicate deliveries.
 * Prefers the id the sender supplied; falls back to the conversation id and
 * finally to a content hash, so repeated deliveries without an id are still
 * recognised as duplicates.
 */
export function dedupeKey(event: NormalizedEvent): string {
  const externalId = (event.raw as { id?: string } | undefined)?.id;
  const stable =
    externalId ??
    event.conversationId ??
    hash([event.source, event.type, event.sender, event.repo ?? "", event.body].join("|"));
  return [event.source, event.repo ?? "-", event.type, stable].join("|");
}

/** FNV-1a, good enough for de-duplication keys. */
function hash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
