export interface ThreadRecord {
  threadId: string;
  role: string;
  repo: string;
  conversationKey: string;
  turns: string[];
  createdAt: string;
  lastUsedAt: string;
}

/**
 * Persistent thread registry (default policy): one durable thread per
 * (repo, role, conversation) so follow-up work keeps its context.
 */
export class ThreadRegistry {
  #map = new Map<string, ThreadRecord>();

  static key(repo: string, role: string, conversationKey: string): string {
    return `${repo}::${role}::${conversationKey}`;
  }

  get(key: string): ThreadRecord | undefined { return this.#map.get(key); }

  put(record: ThreadRecord): void { this.#map.set(`${record.repo}::${record.role}::${record.conversationKey}`, record); }

  recordTurn(key: string, turnId: string): void {
    const rec = this.#map.get(key);
    if (!rec) return;
    rec.turns.push(turnId);
    rec.lastUsedAt = new Date().toISOString();
  }

  list(): ThreadRecord[] { return [...this.#map.values()]; }
}
