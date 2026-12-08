import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { NormalizedEvent } from "./event.ts";
import { validateRule } from "./rules.ts";
import type { Rule } from "./rules.ts";

export type SourceKind = "webhook" | "im";

export interface EventSourceConfig {
  id: string;
  /** event source type, e.g. "github.webhook" */
  type: string;
  /** delivery path on the workbench listener, e.g. "/hooks/github.webhook" */
  path: string;
  /** accepted event types; empty means "all" */
  events: string[];
  /** optional filter, e.g. "mention(@codex)" or a plain substring */
  filter?: string;
  /** dedupe window, e.g. "24h" */
  dedupeTtl?: string;
  enabled: boolean;
  description?: string;
  /** Authorization rules: first match wins, see src/core/rules.ts */
  rules?: Rule[];
  /** mention that addresses the agent on this source, e.g. "@codex" */
  agentMention?: string;
  /** senders this source treats as allowed (its own policy part) */
  allowedSenders?: string[];
  /** bot identities on this source */
  bots?: string[];
  /** webhook sources receive pushes, im sources are polled */
  kind?: SourceKind;
  /** im: which IM this source talks to, e.g. slack / feishu / discord */
  provider?: string;
  /** im: poll interval in seconds */
  pollSeconds?: number;
  /** im: how to pull messages */
  transport?: "cli" | "http";
  /** im + cli: the program to run (a full path is fine) */
  command?: string;
  /** im + cli: extra arguments placed before "pull" */
  args?: string;
  /** im + http: gateway endpoint returning the same JSON shape */
  url?: string;
  /** im + http: bearer token (inline; prefer tokenEnv) */
  token?: string;
  /** im + http: environment variable holding the bearer token, read at pull time */
  tokenEnv?: string;
  /** im: query/CLI parameter name used for the conversation id */
  conversationParam?: string;
  /** im: conversations this source accepts */
  channels?: string[];
  /** im: receive only mentions or every message */
  listen?: "mentions" | "all";
}

export interface SourceMatch {
  ok: boolean;
  reason: string;
  source?: EventSourceConfig;
}

/**
 * Filter syntax kept intentionally small:
 *   mention(@codex)  -> body/title must contain "@codex"
 *   <substring>      -> body/title must contain the substring
 */
export function evaluateFilter(filter: string, event: NormalizedEvent): boolean {
  const text = ((event.title ?? "") + " " + event.body).toLowerCase();
  const mention = /^mention\((.+)\)$/.exec(filter.trim());
  if (mention) return text.includes(mention[1].toLowerCase());
  return text.includes(filter.trim().toLowerCase());
}

export function matchesSource(source: EventSourceConfig, event: NormalizedEvent): SourceMatch {
  if (!source.enabled) return { ok: false, reason: "Event source is disabled", source };
  if (source.type !== "*" && source.type !== event.source) {
    return { ok: false, reason: "Event source type mismatch", source };
  }
  if (source.events.length && !source.events.includes(event.type)) {
    return { ok: false, reason: "Event type not in the allowed list: " + source.events.join(", "), source };
  }
  if (source.filter && !evaluateFilter(source.filter, event)) {
    return { ok: false, reason: "Did not pass the filter: " + source.filter, source };
  }
  return { ok: true, reason: "Matched event source " + source.id, source };
}

/**
 * Runtime registry of event sources. The workflow YAML seeds it on first boot;
 * afterwards the workbench can add/edit/remove sources without touching YAML.
 */
export class SourceRegistry {
  #sources = new Map<string, EventSourceConfig>();
  #file: string | undefined;

  constructor(file?: string) {
    this.#file = file;
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as EventSourceConfig[];
        for (const s of parsed) this.#sources.set(s.id, s);
      } catch {
        // a broken file must not stop the workbench from booting
      }
    }
  }

  list(): EventSourceConfig[] {
    return [...this.#sources.values()];
  }

  get(id: string): EventSourceConfig | undefined {
    return this.#sources.get(id);
  }

  add(config: Omit<EventSourceConfig, "id"> & { id?: string }): EventSourceConfig {
    assertValidRules(config.rules);
    const id = config.id ?? slug(config.type);
    const record: EventSourceConfig = {
      id,
      type: config.type,
      path: config.path ?? "/hooks/" + config.type,
      events: config.events ?? [],
      filter: config.filter,
      dedupeTtl: config.dedupeTtl,
      enabled: config.enabled !== false,
      description: config.description,
      rules: config.rules,
      agentMention: config.agentMention,
      allowedSenders: config.allowedSenders,
      bots: config.bots,
      kind: config.kind ?? "webhook",
      provider: config.provider,
      pollSeconds: config.pollSeconds,
      transport: config.transport,
      command: config.command,
      args: config.args,
      url: config.url,
      token: config.token,
      tokenEnv: config.tokenEnv,
      conversationParam: config.conversationParam,
      channels: config.channels,
      listen: config.listen,
    };
    this.#sources.set(id, record);
    this.#save();
    return record;
  }

  update(id: string, patch: Partial<EventSourceConfig>): EventSourceConfig | undefined {
    if (patch.rules) assertValidRules(patch.rules);
    const current = this.#sources.get(id);
    if (!current) return undefined;
    const next: EventSourceConfig = { ...current, ...patch, id: current.id };
    this.#sources.set(id, next);
    this.#save();
    return next;
  }

  remove(id: string): boolean {
    const ok = this.#sources.delete(id);
    if (ok) this.#save();
    return ok;
  }

  /** Find the source that should handle a delivery path. */
  byPath(path: string): EventSourceConfig | undefined {
    return this.list().find((s) => s.path === path);
  }

  /** Sources that accept a given event source type. */
  byType(type: string): EventSourceConfig[] {
    return this.list().filter((s) => s.type === type || s.type === "*");
  }

  /** Seed from the workflow's trigger section (only when nothing is registered yet). */
  seedFromWorkflow(sources: {
    type: string;
    events?: string[];
    filter?: string;
    dedupe?: { ttl?: string };
    rules?: Rule[];
    agentMention?: string;
    allowedSenders?: string[];
    bots?: string[];
    kind?: "webhook" | "im";
    provider?: string;
    pollSeconds?: number;
    transport?: "cli" | "http";
    command?: string;
    url?: string;
    token?: string;
    channels?: string[];
    listen?: "mentions" | "all";
  }[]): void {
    if (this.#sources.size > 0) return;
    this.#seed(sources);
  }

  /** Drop everything and re-seed from the workflow (used by the resync action). */
  resetFromWorkflow(sources: {
    type: string;
    events?: string[];
    filter?: string;
    dedupe?: { ttl?: string };
    rules?: Rule[];
    agentMention?: string;
    allowedSenders?: string[];
    bots?: string[];
    kind?: "webhook" | "im";
    provider?: string;
    pollSeconds?: number;
    transport?: "cli" | "http";
    command?: string;
    url?: string;
    token?: string;
    channels?: string[];
    listen?: "mentions" | "all";
  }[]): void {
    this.#sources.clear();
    this.#seed(sources);
    this.#save();
  }

  #seed(sources: {
    type: string;
    events?: string[];
    filter?: string;
    dedupe?: { ttl?: string };
    rules?: Rule[];
    agentMention?: string;
    allowedSenders?: string[];
    bots?: string[];
    kind?: "webhook" | "im";
    provider?: string;
    pollSeconds?: number;
    transport?: "cli" | "http";
    command?: string;
    url?: string;
    token?: string;
    channels?: string[];
    listen?: "mentions" | "all";
  }[]): void {
    for (const s of sources) {
      this.add({
        id: slug(s.type),
        type: s.type,
        path: "/hooks/" + s.type,
        events: s.events ?? [],
        filter: s.filter,
        dedupeTtl: s.dedupe?.ttl,
        enabled: true,
        description: "Seeded from the workflow trigger config",
        rules: s.rules,
        agentMention: s.agentMention,
        allowedSenders: s.allowedSenders,
        bots: s.bots,
        kind: s.kind ?? "webhook",
        provider: s.provider,
        pollSeconds: s.pollSeconds,
        transport: s.transport,
        command: s.command,
        url: s.url,
        token: s.token,
        channels: s.channels,
        listen: s.listen,
      });
    }
  }

  #save(): void {
    if (!this.#file) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#file, JSON.stringify(this.list(), null, 2), "utf8");
  }
}

function assertValidRules(rules: Rule[] | undefined): void {
  for (const rule of rules ?? []) {
    if (rule.effect !== "accept" && rule.effect !== "infer" && rule.effect !== "ignore") {
      throw new Error("规则效果只能是 accept / infer / ignore：" + String(rule.effect));
    }
    try {
      validateRule(rule.when);
    } catch (err) {
      throw new Error("Invalid rule condition: " + rule.when + "（" + (err as Error).message + "）");
    }
  }
}

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "-");
}
