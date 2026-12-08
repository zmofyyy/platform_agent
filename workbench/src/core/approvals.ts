import type { Json } from "../appserver/types.ts";

export interface ApprovalRequest {
  id: string;
  method: string;
  params: Json;
  receivedAt: string;
  /** Policy decision in force for the turn that raised the request. */
  context?: Json;
}

export type ApprovalHandler = (req: ApprovalRequest) => Promise<{ decision: string }> | { decision: string };

/**
 * Approval center: every server-initiated approval lands here.
 * With no handler installed the safe default is to decline, never to silently allow.
 */
export class ApprovalCenter {
  #queue: ApprovalRequest[] = [];
  #waiters = new Map<string, (result: { decision: string }) => void>();
  handler: ApprovalHandler | undefined;

  record(method: string, params: Json): ApprovalRequest {
    const req: ApprovalRequest = {
      id: `appr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      method,
      params,
      receivedAt: new Date().toISOString(),
    };
    this.#queue.push(req);
    return req;
  }

  async decide(method: string, params: Json, context?: Json): Promise<{ decision: string }> {
    const req = this.record(method, params);
    if (context !== undefined) req.context = context;
    if (this.handler) return await this.handler(req);
    return { decision: "decline" };
  }

  /** Resolve a request that was escalated to a human. */
  resolve(id: string, decision: string): boolean {
    const waiter = this.#waiters.get(id);
    if (!waiter) return false;
    this.#waiters.delete(id);
    waiter({ decision });
    return true;
  }

  /** Escalate to a human; resolves when someone calls resolve(). */
  awaitHuman(id: string): Promise<{ decision: string }> {
    return new Promise((resolve) => this.#waiters.set(id, resolve));
  }

  pending(): ApprovalRequest[] { return [...this.#queue]; }
}
