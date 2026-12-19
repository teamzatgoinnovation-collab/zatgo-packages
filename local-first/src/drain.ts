import { classifyFailure, failureInfo } from "./classify.ts";
import type { FailureInfo } from "./types.ts";
import {
  markDone,
  markNeedsAttention,
  markPaused,
  markRetry,
  markRetryNow,
  markSending,
  nextDue,
  type QueueItem,
} from "./outbox-state.ts";
import type { SyncState } from "./types.ts";

export type SessionView = {
  /** Network reachable (connectivity probe). */
  online: boolean;
  /** Signed in with a live session. */
  authenticated: boolean;
  user: string | null;
  site: string;
};

/** What a queued record must carry so the drain can tell whose it is. */
export type Owned = QueueItem & { user: string; site: string };

export type DrainMessages = {
  offline: string;
  signIn: (who: string | null) => string;
  wrongUser: (who: string | null) => string;
  switchedOff: string;
  notAllowed: (detail: string) => string;
  signInAgain: string;
  retrying: (detail: string) => string;
};

export const DEFAULT_MESSAGES: DrainMessages = {
  offline: "The site cannot be reached. Changes stay saved on this device and sync by themselves.",
  signIn: (who) => (who ? `Sign in as ${who} to sync` : "Sign in to sync"),
  wrongUser: (who) => `Waiting changes belong to ${who ?? "another user"}; they sync when that user signs in`,
  switchedOff: "This feature is switched off on the site; changes stay saved here until it is back on",
  notAllowed: (d) => `Not allowed: ${d}`,
  signInAgain: "Sign in again to sync",
  retrying: (d) => `Retrying: ${d}`,
};

/** A permanent rejection can still be settled by the app (e.g. "server wins" on a conflict): return a patch to finish the record. */
export type PermanentDecision<T> = { park: true } | { done: Partial<T> };

export type DrainOptions<T extends Owned> = {
  /** Every stored record (synced ones too). */
  list: () => Promise<T[]>;
  put: (rec: T) => Promise<void>;
  /** Replay one record with its ORIGINAL client id (the server is idempotent on it). Return the fields to store on success. */
  send: (rec: T) => Promise<Partial<T>>;
  session: () => SessionView;
  /** Called when the network looks down, to take a fresh probe before giving up. */
  recheck?: () => Promise<void>;
  /** Called on a 403 to tell a lost session from a plain permission error. */
  probeAuth?: () => Promise<boolean>;
  onNetworkFailure?: () => void;
  onSynced?: (rec: T, patch: Partial<T>) => void;
  onPermanent?: (rec: T, info: FailureInfo, message: string) => PermanentDecision<T>;
  messages?: Partial<DrainMessages>;
  manual?: boolean;
  now?: () => number;
  /** Before each attempt, so a UI can show "syncing". */
  onSending?: () => void;
};

export type DrainResult = { state: SyncState; message: string | null; synced: number; parked: number };

const norm = (s: string) => s.trim().replace(/\/$/, "").toLowerCase();

/**
 * Send the queue: strict FIFO per owner, one at a time. Stops on a transient failure (backoff), a lost login or a
 * switched-off feature; a permanently rejected record is parked and the queue moves on.
 * `state: "idle"` with a null message = drained (or nothing due).
 */
export async function drainOutbox<T extends Owned>(o: DrainOptions<T>): Promise<DrainResult> {
  const now = o.now ?? Date.now;
  const msg: DrainMessages = { ...DEFAULT_MESSAGES, ...o.messages };
  let synced = 0;
  let parked = 0;
  const stop = (state: SyncState, message: string | null): DrainResult => ({ state, message, synced, parked });

  for (;;) {
    let s = o.session();
    if (!s.online && o.recheck) {
      await o.recheck();
      s = o.session();
    }
    if (!s.online) return stop("offline", msg.offline);

    const waiting = (await o.list()).filter((r) => r.state !== "synced");
    if (!s.authenticated || !s.user) return stop("paused-auth", msg.signIn(waiting[0]?.user ?? null));
    if (waiting.length === 0) return stop("idle", null);

    const mine = waiting.filter((r) => r.user.toLowerCase() === s.user!.toLowerCase() && norm(r.site) === norm(s.site));
    if (mine.length === 0) return stop("wrong-user", msg.wrongUser(waiting[0]?.user ?? null));

    if (o.manual) for (const r of mine) if (r.state === "retry_wait") await o.put(markRetryNow(r));
    const ids = new Set(mine.map((r) => r.id));
    const due = nextDue((await o.list()).filter((r) => ids.has(r.id)), now());
    if (!due) return stop("idle", null);

    o.onSending?.();
    const sending = markSending(due);
    await o.put(sending);
    try {
      const patch = await o.send(sending);
      await o.put(markDone(sending, patch, now()));
      synced++;
      o.onSynced?.(sending, patch);
    } catch (err) {
      const info = failureInfo(err);
      const message = err instanceof Error ? err.message : "Sync failed";
      const kind = classifyFailure(info);
      if (kind === "transient") {
        await o.put(markRetry(sending, message, now()));
        if (info.network) o.onNetworkFailure?.();
        return stop("idle", msg.retrying(message));
      }
      if (kind === "auth") {
        // A 403 from a still-valid login is a permission problem for this record, not a lost session.
        const stillIn = info.status === 403 && o.probeAuth ? await o.probeAuth().catch(() => false) : false;
        if (stillIn) {
          await o.put(markNeedsAttention(sending, msg.notAllowed(message)));
          parked++;
          continue;
        }
        await o.put(markPaused(sending, msg.signInAgain));
        return stop("paused-auth", msg.signIn(sending.user));
      }
      if (kind === "switched-off") {
        await o.put(markPaused(sending, message));
        return stop("paused-off", msg.switchedOff);
      }
      const decision = o.onPermanent?.(sending, info, message) ?? { park: true as const };
      if ("done" in decision) {
        await o.put(markDone(sending, decision.done, now()));
        synced++;
      } else {
        await o.put(markNeedsAttention(sending, message));
        parked++;
      }
    }
  }
}
