import type { DeliveryTarget, Workflow } from "./workflow.ts";
import type { NormalizedEvent } from "./event.ts";
import type { Inbox } from "./inbox.ts";
import type { TraceStore } from "./store.ts";

export interface DeliveryRecord {
  target: string;
  channel?: string;
  summary: string;
  humanReview: boolean;
  status: "delivered" | "pending" | "skipped";
  inboxItemId?: string;
}

export interface DeliveryResult {
  records: DeliveryRecord[];
  inboxItemId?: string;
}

/**
 * Stage 04 — delivery.
 * M1 scope: the workbench inbox is the only channel. External write-back
 * (GitHub comments, IM, ...) is intentionally not wired yet; declaring it in
 * the workflow keeps the target visible as "skipped" instead of silently
 * dropping it.
 */
export async function deliver(
  workflow: Workflow,
  event: NormalizedEvent,
  summary: string,
  detail: unknown,
  inbox: Inbox,
  store: TraceStore,
): Promise<DeliveryResult> {
  const records: DeliveryRecord[] = [];
  let inboxItemId: string | undefined;

  for (const target of workflow.delivery ?? []) {
    if (target.type === "workbench.inbox") {
      const item = inbox.add({
        workflowId: workflow.id,
        summary,
        detail: detail as never,
        requiresReview: target.requireHumanReview !== false,
        sourceEvent: event as unknown as never,
      });
      inboxItemId = item.id;
      records.push({
        target: target.type,
        channel: target.channel,
        summary,
        humanReview: item.requiresReview,
        status: item.requiresReview ? "pending" : "delivered",
        inboxItemId: item.id,
      });
      store.append("delivery", `Delivered to the workbench inbox ${item.id}, waiting for human review`, {
        requiresReview: item.requiresReview,
      });
      continue;
    }

    records.push({
      target: target.type,
      channel: target.channel,
      summary,
      humanReview: target.requireHumanReview !== false,
      status: "skipped",
    });
    store.append("delivery", `Channel ${target.type} is not wired up yet, keeping this in the workbench inbox only`);
  }

  return { records, inboxItemId };
}

/** Helper used by the workflow YAML to describe an external target. */
export function isExternalTarget(target: DeliveryTarget): boolean {
  return target.type !== "workbench.inbox";
}
