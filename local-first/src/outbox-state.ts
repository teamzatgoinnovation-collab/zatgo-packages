import { backoffMs } from "./classify.ts";
import type { OpIssue, OutboxOp, OutboxState } from "./types.ts";

/**
 * What the queue logic needs from a record. An app's own outbox record (e.g. zatgo-pos's `OutboxRecord`, whose
 * on-disk shape must not change) satisfies this, so the state machine is shared without migrating stored data.
 */
export type QueueItem = {
  id: string;
  seq: number;
  createdAt: number;
  state: OutboxState;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  syncedAt: number | null;
};

export type NewOpInput = Omit<
  OutboxOp,
  "state" | "attempts" | "nextAttemptAt" | "lastError" | "result" | "review" | "issues" | "syncedAt"
>;

export function newOp(input: NewOpInput): OutboxOp {
  return { ...input, state: "pending", attempts: 0, nextAttemptAt: 0, lastError: null, result: null, review: false, issues: [], syncedAt: null };
}

export const markSending = <T extends QueueItem>(op: T): T => ({ ...op, state: "sending", attempts: op.attempts + 1 });

/** Accepted by the server: `patch` carries the app's own result fields (invoice number, review flag ...). */
export const markDone = <T extends QueueItem>(op: T, patch: Partial<T>, now: number): T => ({
  ...op,
  ...patch,
  state: "synced",
  lastError: null,
  syncedAt: now,
});

export function markSynced(op: OutboxOp, r: { result: string; review?: boolean; issues?: OpIssue[] }, now: number): OutboxOp {
  const issues = r.issues ?? [];
  return markDone(op, { result: r.result, review: Boolean(r.review) || issues.length > 0, issues }, now);
}

/** Transient failure: wait with backoff, then the same op is replayed. */
export const markRetry = <T extends QueueItem>(op: T, error: string, now: number, rand?: () => number): T => ({
  ...op,
  state: "retry_wait",
  lastError: error,
  nextAttemptAt: now + backoffMs(op.attempts, rand),
});

/** Permanent failure: parked for a person; never auto-retried. */
export const markNeedsAttention = <T extends QueueItem>(op: T, error: string): T => ({ ...op, state: "needs_attention", lastError: error });

/** Queue-wide pause: back to pending without burning a retry. */
export const markPaused = <T extends QueueItem>(op: T, error: string): T => ({
  ...op,
  state: "pending",
  attempts: Math.max(0, op.attempts - 1),
  lastError: error,
  nextAttemptAt: 0,
});

export const markRetryNow = <T extends QueueItem>(op: T): T => ({ ...op, state: "pending", nextAttemptAt: 0 });

/** After a restart a `sending` op may or may not have reached the server: replay it (same client id = safe). */
export const recoverInterrupted = <T extends QueueItem>(ops: T[]): T[] =>
  ops.map((o) => (o.state === "sending" ? { ...o, state: "pending" as const, nextAttemptAt: 0 } : o));

export const isUnsynced = (op: QueueItem): boolean => op.state !== "synced";
export const pendingCount = (ops: QueueItem[]): number => ops.filter(isUnsynced).length;
export const attentionCount = (ops: QueueItem[]): number => ops.filter((o) => o.state === "needs_attention").length;
export const byQueueOrder = (a: QueueItem, b: QueueItem): number => a.seq - b.seq || a.createdAt - b.createdAt;

/**
 * Next op to send: strict FIFO. Parked ops are skipped; a head op waiting for its backoff blocks the ones behind
 * it (they would fail for the same reason, and order is kept).
 */
export function nextDue<T extends QueueItem>(ops: T[], now: number): T | null {
  const head = ops.filter((o) => o.state === "pending" || o.state === "retry_wait" || o.state === "sending").sort(byQueueOrder)[0];
  if (!head || head.state === "sending" || head.nextAttemptAt > now) return null;
  return head;
}

/** Earliest time a worker should wake for the head of the queue (null = nothing waiting). */
export function nextWakeAt(ops: QueueItem[]): number | null {
  const head = ops.filter((o) => o.state === "pending" || o.state === "retry_wait").sort(byQueueOrder)[0];
  return head ? head.nextAttemptAt : null;
}

/** Keep the newest `keep` synced ops; everything unsynced is always kept. */
export function pruneSynced<T extends QueueItem>(ops: T[], keep = 100): T[] {
  const drop = new Set(
    ops.filter((o) => o.state === "synced").sort((a, b) => (b.syncedAt ?? 0) - (a.syncedAt ?? 0)).slice(keep).map((o) => o.id),
  );
  return ops.filter((o) => !drop.has(o.id));
}
