import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Json } from "../appserver/types.ts";

export type Stage = "source" | "policy" | "execution" | "delivery" | "system";

export interface TraceEvent {
  ts: string;
  stage: Stage;
  message: string;
  data?: Json;
}

/** Append-only event trace: the "EVENT TRACE" line in the workbench, expanded. */
export class TraceStore {
  #events: TraceEvent[] = [];

  #file?: string;

  constructor(file?: string) {
    this.#file = file;
    if (file) mkdirSync(dirname(file), { recursive: true });
  }

  append(stage: Stage, message: string, data?: Json): TraceEvent {
    const event: TraceEvent = { ts: new Date().toISOString(), stage, message, ...(data === undefined ? {} : { data }) };
    this.#events.push(event);
    if (this.#file) appendFileSync(this.#file, JSON.stringify(event) + "\n", "utf8");
    return event;
  }

  list(stage?: Stage): TraceEvent[] {
    return stage ? this.#events.filter((e) => e.stage === stage) : [...this.#events];
  }

  get size(): number { return this.#events.length; }

  clear(): void { this.#events = []; }
}
