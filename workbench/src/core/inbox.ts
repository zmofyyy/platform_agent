import type { Json } from "../appserver/types.ts";

export interface InboxItem {
  id: string;
  workflowId: string;
  createdAt: string;
  summary: string;
  detail: Json;
  /** Human review is required before the delivery counts as done. */
  requiresReview: boolean;
  status: "pending" | "approved" | "rejected";
  reviewedAt?: string;
  reviewNote?: string;
  sourceEvent: Json;
}

/**
 * Stage 04 — workbench inbox.
 * Everything the workflow wants a human to look at lands here; nothing is
 * pushed back to an external system unless a reviewer approves it.
 */
export class Inbox {
  #items = new Map<string, InboxItem>();

  #file?: string;

  constructor(file?: string) {
    this.#file = file;
  }

  add(item: Omit<InboxItem, "id" | "createdAt" | "status"> & { id?: string }): InboxItem {
    const record: InboxItem = {
      ...item,
      id: item.id ?? `inbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
      status: "pending",
    };
    this.#items.set(record.id, record);
    return record;
  }

  review(id: string, decision: "approved" | "rejected", note?: string): InboxItem | undefined {
    const item = this.#items.get(id);
    if (!item) return undefined;
    item.status = decision;
    item.reviewedAt = new Date().toISOString();
    if (note) item.reviewNote = note;
    return item;
  }

  get(id: string): InboxItem | undefined { return this.#items.get(id); }

  list(status?: InboxItem["status"]): InboxItem[] {
    const all = [...this.#items.values()];
    return status ? all.filter((i) => i.status === status) : all;
  }

  get size(): number { return this.#items.size; }
}
