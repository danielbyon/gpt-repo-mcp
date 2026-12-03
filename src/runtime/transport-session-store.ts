export type ClosableTransport = {
  close(): Promise<void>;
};

export type SessionReservation<T extends ClosableTransport> = {
  commit(sessionId: string, transport: T): void;
  release(): void;
};

/** Reports store lifecycle boundaries; observers cannot change the store outcome. */
export type TransportSessionLifecycleEvent<T> = Readonly<{
  type: "registered" | "selected" | "removed" | "expired" | "closed" | "close_failed";
  sessionId: string;
  transport: T;
  cause: "reservation_commit" | "registered_lookup" | "transport_close_callback" | "request_failure_close" | "post_dispatch_close" | "idle_expiration" | "shutdown";
}>;

type SessionEntry<T> = {
  transport: T;
  lastAccessedAt: number;
};

export class TransportSessionStore<T extends ClosableTransport> {
  private readonly sessions = new Map<string, SessionEntry<T>>();
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private readonly onLifecycle?: (event: TransportSessionLifecycleEvent<T>) => void;
  private reservations = 0;

  constructor(options: {
    maxSessions: number;
    idleTtlMs: number;
    now?: () => number;
    onLifecycle?: (event: TransportSessionLifecycleEvent<T>) => void;
  }) {
    this.maxSessions = options.maxSessions;
    this.idleTtlMs = options.idleTtlMs;
    this.now = options.now ?? Date.now;
    this.onLifecycle = options.onLifecycle;
  }

  get size(): number {
    return this.sessions.size;
  }

  async reserve(): Promise<SessionReservation<T> | undefined> {
    await this.sweepExpired();
    if (this.sessions.size + this.reservations >= this.maxSessions) {
      return undefined;
    }
    this.reservations += 1;
    let active = true;
    const release = (): void => {
      if (!active) return;
      active = false;
      this.reservations -= 1;
    };
    return {
      commit: (sessionId, transport) => {
        if (!active) {
          throw new Error("Session reservation is no longer active.");
        }
        release();
        this.sessions.set(sessionId, { transport, lastAccessedAt: this.now() });
        this.observe({ type: "registered", sessionId, transport, cause: "reservation_commit" });
      },
      release
    };
  }

  get(sessionId: string): T | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    entry.lastAccessedAt = this.now();
    if (this.onLifecycle) {
      this.observe({ type: "selected", sessionId, transport: entry.transport, cause: "registered_lookup" });
    }
    return entry.transport;
  }

  remove(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    const removed = this.sessions.delete(sessionId);
    if (removed) {
      this.observe({ type: "removed", sessionId, transport: entry.transport, cause: "transport_close_callback" });
    }
    return removed;
  }

  async sweepExpired(): Promise<{ expired: number; close_failures: number }> {
    const deadline = this.now() - this.idleTtlMs;
    const expired = [...this.sessions.entries()].filter(([, entry]) => entry.lastAccessedAt <= deadline);
    for (const [sessionId] of expired) {
      this.sessions.delete(sessionId);
    }
    for (const [sessionId, entry] of expired) {
      this.observe({ type: "expired", sessionId, transport: entry.transport, cause: "idle_expiration" });
    }
    const closeFailures = await closeTransports(expired, (event) => this.observe(event), "idle_expiration");
    return { expired: expired.length, close_failures: closeFailures };
  }

  async close(
    sessionId: string,
    cause: "request_failure_close" | "post_dispatch_close" = "post_dispatch_close"
  ): Promise<boolean> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    this.sessions.delete(sessionId);
    this.observe({ type: "removed", sessionId, transport: entry.transport, cause });
    try {
      await entry.transport.close();
      this.observe({ type: "closed", sessionId, transport: entry.transport, cause });
    } catch (error) {
      this.observe({ type: "close_failed", sessionId, transport: entry.transport, cause });
      throw error;
    }
    return true;
  }

  async closeAll(): Promise<{ closed: number; close_failures: number }> {
    const entries = [...this.sessions.entries()];
    this.sessions.clear();
    this.reservations = 0;
    for (const [sessionId, entry] of entries) {
      this.observe({ type: "removed", sessionId, transport: entry.transport, cause: "shutdown" });
    }
    const closeFailures = await closeTransports(entries, (event) => this.observe(event), "shutdown");
    return { closed: entries.length, close_failures: closeFailures };
  }

  private observe(event: TransportSessionLifecycleEvent<T>): void {
    try {
      this.onLifecycle?.(event);
    } catch {
      // Lifecycle observation must never change session-store behavior.
    }
  }
}

async function closeTransports<T extends ClosableTransport>(
  entries: Array<[string, SessionEntry<T>]>,
  observe: (event: TransportSessionLifecycleEvent<T>) => void,
  cause: TransportSessionLifecycleEvent<T>["cause"]
): Promise<number> {
  const closing = entries.map(([sessionId, entry]) => entry.transport.close().then(
    () => observe({ type: "closed", sessionId, transport: entry.transport, cause }),
    (error: unknown) => {
      observe({ type: "close_failed", sessionId, transport: entry.transport, cause });
      throw error;
    }
  ));
  const results = await Promise.allSettled(closing);
  return results.filter((result) => result.status === "rejected").length;
}
