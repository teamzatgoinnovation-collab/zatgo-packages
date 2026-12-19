import { drainOutbox, type SessionView } from "./drain.ts";
import { attentionCount, pendingCount, recoverInterrupted } from "./outbox-state.ts";
import { maxModified, mergeDelta, pullAllPages } from "./snapshot-merge.ts";
import type { ConflictPolicy, LocalStore, OutboxOp, RemoteAdapter, SyncState, SyncStatus } from "./types.ts";

export type { SessionView };

export type EngineOptions = {
  store: LocalStore;
  remote: RemoteAdapter;
  session: () => SessionView;
  /** Entities pulled into the local store. */
  entities: string[];
  /** Per entity; default `parkForReview` (never generic last-write-wins for financial data). */
  conflicts?: Record<string, ConflictPolicy>;
  /** Called on a 403 to tell a lost session from a plain permission error. */
  probeAuth?: () => Promise<boolean>;
  onStatus?: (s: SyncStatus) => void;
  now?: () => number;
  pageSize?: number;
};

export class SyncEngine {
  private running = false;
  private status: SyncStatus = { state: "idle", message: null, pending: 0, needsAttention: 0, lastSyncedAt: null };
  private o: EngineOptions;

  constructor(options: EngineOptions) {
    this.o = options;
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  private async setStatus(state: SyncState, message: string | null = null, extra: Partial<SyncStatus> = {}) {
    const ops = await this.o.store.listOutbox();
    this.status = { ...this.status, ...extra, state, message, pending: pendingCount(ops), needsAttention: attentionCount(ops) };
    this.o.onStatus?.(this.status);
  }

  /** Call once at boot: ops interrupted mid-send are replayed (same client id = safe). */
  async recover(): Promise<void> {
    for (const op of recoverInterrupted(await this.o.store.listOutbox())) await this.o.store.putOutbox(op);
    await this.setStatus("idle");
  }

  /** Push the outbox, then pull deltas. Safe to call from timers and reconnect events; overlapping calls are dropped. */
  async run(opts: { manual?: boolean } = {}): Promise<SyncStatus> {
    if (this.running) return this.status;
    this.running = true;
    try {
      const pushed = await this.push(opts);
      if (pushed) await this.pull();
    } finally {
      this.running = false;
    }
    return this.status;
  }

  /** Returns true when the queue was drained or is idle (so pulling is worthwhile). */
  private async push(opts: { manual?: boolean }): Promise<boolean> {
    const now = this.o.now ?? Date.now;
    await this.setStatus("syncing");
    const res = await drainOutbox<OutboxOp>({
      list: () => this.o.store.listOutbox(),
      put: (op) => this.o.store.putOutbox(op),
      send: async (op) => {
        const r = await this.o.remote.push(op);
        const issues = r.issues ?? [];
        return { result: r.result, review: Boolean(r.review) || issues.length > 0, issues };
      },
      session: this.o.session,
      probeAuth: this.o.probeAuth,
      manual: opts.manual,
      now,
      // A conflict on an entity the app marked "serverWins" is settled (the server row stays); anything else is parked.
      onPermanent: (op, info, message) =>
        info.status === 409 && (this.o.conflicts?.[op.entity] ?? "parkForReview") === "serverWins"
          ? { done: { result: "", review: true, issues: [{ kind: "superseded", detail: message }] } }
          : { park: true },
      onSynced: () => {
        this.status = { ...this.status, lastSyncedAt: now() };
      },
    });
    await this.setStatus(res.state, res.message);
    // Pull only when nothing is waiting to be sent: otherwise the server rows lag the queue.
    return res.state === "idle" && res.message === null;
  }

  /** Pull `modified > cursor` for every entity; unsynced local ops stay overlaid by the adapter, never overwritten. */
  async pull(): Promise<void> {
    const size = this.o.pageSize ?? 100;
    for (const entity of this.o.entities) {
      const cursor = await this.o.store.getCursor(entity);
      const rows = await pullAllPages((page) => this.o.remote.changes(entity, cursor.modified, page, size), size);
      const merged = mergeDelta(cursor.modified === null ? [] : await this.o.store.getRows(entity), rows);
      await this.o.store.putRows(entity, merged);
      await this.o.store.setCursor({ entity, modified: maxModified(rows, cursor.modified), fullPullAt: cursor.modified === null ? (this.o.now ?? Date.now)() : cursor.fullPullAt });
    }
    await this.setStatus("idle", null, { lastSyncedAt: (this.o.now ?? Date.now)() });
  }
}
