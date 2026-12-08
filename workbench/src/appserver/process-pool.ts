import type { AppServerClient } from "./client.ts";

export interface RepoProcessPoolOptions {
  /** Called once per repo; must return a started-or-startable client. */
  create: (repo: string) => AppServerClient | Promise<AppServerClient>;
  idleTimeoutMs?: number;
}

/**
 * One app-server process per repository — isolation by process, per the agreed
 * topology: a repo's threads, sandbox and credentials never share a process
 * with another repo.
 */
export class RepoProcessPool {
  #clients = new Map<string, { client: AppServerClient; timer?: NodeJS.Timeout }>();
  #idleTimeoutMs: number;

  #opts: RepoProcessPoolOptions;

  constructor(opts: RepoProcessPoolOptions) {
    this.#opts = opts;
    this.#idleTimeoutMs = opts.idleTimeoutMs ?? 10 * 60 * 1000;
  }

  async acquire(repo: string): Promise<AppServerClient> {
    const existing = this.#clients.get(repo);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = undefined;
      return existing.client;
    }
    const client = await this.#opts.create(repo);
    this.#clients.set(repo, { client });
    return client;
  }

  get size(): number { return this.#clients.size; }

  repos(): string[] { return [...this.#clients.keys()]; }

  scheduleIdleShutdown(repo: string): void {
    const entry = this.#clients.get(repo);
    if (!entry) return;
    entry.timer = setTimeout(() => {
      void this.closeRepo(repo);
    }, this.#idleTimeoutMs);
    entry.timer.unref?.();
  }

  async closeRepo(repo: string): Promise<void> {
    const entry = this.#clients.get(repo);
    if (!entry) return;
    this.#clients.delete(repo);
    if (entry.timer) clearTimeout(entry.timer);
    await entry.client.close();
  }

  async closeAll(): Promise<void> {
    for (const repo of [...this.#clients.keys()]) await this.closeRepo(repo);
  }
}
