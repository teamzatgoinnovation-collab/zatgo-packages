import { classifyFailure, failureInfo } from "./classify.ts";
import {
  attentionCount,
  markNeedsAttention,
  markPaused,
  markRetry,
  markRetryNow,
  markSending,
  markSynced,
  nextDue,
  pendingCount,
  recoverInterrupted,
} from "./outbox-state.ts";
import { maxModified, mergeDelta, pullAllPages } from "./snapshot-merge.ts";
import type { ConflictPolicy, LocalStore, RemoteAdapter, SyncState, SyncStatus } from "./types.ts";

export type SessionView = {
  /** Network reachable (connectivity probe). */
  online: boolean;
  /** Signed in with a live session. */
  authenticated: boolean;
  user: string | null;
  site: string;
};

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

const norm = (s: string) => s.trim().replace(/\/$/, "").toLowerCase();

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
    for (;;) {
      const s = this.o.session();
      if (!s.online) {
        await this.setStatus("offline", "The site cannot be reached. Changes stay saved on this device and sync by themselves.");
        return false;
      }
      const all = (await this.o.store.listOutbox()).filter((o) => o.state !== "synced");
      if (!s.authenticated || !s.user) {
        await this.setStatus("paused-auth", all[0] ? `Sign in as ${all[0].user} to sync` : "Sign in to sync");
        return false;
      }
      if (all.length === 0) return true;
      const mine = all.filter((o) => o.user.toLowerCase() === s.user!.toLowerCase() && norm(o.site) === norm(s.site));
      if (mine.length === 0) {
        await this.setStatus("wrong-user", `Waiting changes belong to ${all[0].user}; they sync when that user signs in`);
        return false;
      }
      if (opts.manual) for (const o of mine) if (o.state === "retry_wait") await this.o.store.putOutbox(markRetryNow(o));
      const live = (await this.o.store.listOutbox()).filter((o) => mine.some((m) => m.id === o.id));
      const due = nextDue(live, now());
      if (!due) {
        await this.setStatus("idle");
        return !live.some((o) => o.state === "retry_wait");
      }

      await this.setStatus("syncing");
      const sending = markSending(due);
      await this.o.store.putOutbox(sending);
      try {
        const r = await this.o.remote.push(sending);
        await this.o.store.putOutbox(markSynced(sending, r, now()));
        await this.setStatus("syncing", null, { lastSyncedAt: now() });
      } catch (err) {
        const info = failureInfo(err);
        const message = err instanceof Error ? err.message : "Sync failed";
        const kind = classifyFailure(info);
        if (kind === "transient") {
          await this.o.store.putOutbox(markRetry(sending, message, now()));
          await this.setStatus("idle", `Retrying: ${message}`);
          return false;
        }
        if (kind === "auth") {
          // A 403 from a still-valid login is a permission problem for this op, not a lost session.
          const stillIn = info.status === 403 && this.o.probeAuth ? await this.o.probeAuth().catch(() => false) : false;
          if (stillIn) {
            await this.o.store.putOutbox(markNeedsAttention(sending, `Not allowed: ${message}`));
            continue;
          }
          await this.o.store.putOutbox(markPaused(sending, "Sign in again to sync"));
          await this.setStatus("paused-auth", `Sign in as ${sending.user} to sync`);
          return false;
        }
        if (kind === "switched-off") {
          await this.o.store.putOutbox(markPaused(sending, message));
          await this.setStatus("paused-off", "This feature is switched off on the site; changes stay saved here until it is back on");
          return false;
        }
        const policy = this.o.conflicts?.[sending.entity] ?? "parkForReview";
        if (info.status === 409 && policy === "serverWins") {
          await this.o.store.putOutbox(markSynced(sending, { result: "", review: true, issues: [{ kind: "superseded", detail: message }] }, now()));
        } else {
          await this.o.store.putOutbox(markNeedsAttention(sending, message));
        }
      }
    }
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
