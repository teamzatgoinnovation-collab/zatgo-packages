import { backoffMs } from "./classify.ts";
import type { OpIssue, OutboxOp } from "./types.ts";

export type NewOpInput = Omit<
  OutboxOp,
  "state" | "attempts" | "nextAttemptAt" | "lastError" | "result" | "review" | "issues" | "syncedAt"
>;

export function newOp(input: NewOpInput): OutboxOp {
  return { ...input, state: "pending", attempts: 0, nextAttemptAt: 0, lastError: null, result: null, review: false, issues: [], syncedAt: null };
}

export const markSending = (op: OutboxOp): OutboxOp => ({ ...op, state: "sending", attempts: op.attempts + 1 });

export function markSynced(op: OutboxOp, r: { result: string; review?: boolean; issues?: OpIssue[] }, now: number): OutboxOp {
  const issues = r.issues ?? [];
  return { ...op, state: "synced", lastError: null, result: r.result, review: Boolean(r.review) || issues.length > 0, issues, syncedAt: now };
}

/** Transient failure: wait with backoff, then the same op is replayed. */
export const markRetry = (op: OutboxOp, error: string, now: number, rand?: () => number): OutboxOp => ({
  ...op,
  state: "retry_wait",
  lastError: error,
  nextAttemptAt: now + backoffMs(op.attempts, rand),
});

/** Permanent failure: parked for a person; never auto-retried. */
export const markNeedsAttention = (op: OutboxOp, error: string): OutboxOp => ({ ...op, state: "needs_attention", lastError: error });

/** Queue-wide pause: back to pending without burning a retry. */
export const markPaused = (op: OutboxOp, error: string): OutboxOp => ({
  ...op,
  state: "pending",
  attempts: Math.max(0, op.attempts - 1),
  lastError: error,
  nextAttemptAt: 0,
});

export const markRetryNow = (op: OutboxOp): OutboxOp => ({ ...op, state: "pending", nextAttemptAt: 0 });

/** After a restart a `sending` op may or may not have reached the server: replay it (same client id = safe). */
export const recoverInterrupted = (ops: OutboxOp[]): OutboxOp[] =>
  ops.map((o) => (o.state === "sending" ? { ...o, state: "pending" as const, nextAttemptAt: 0 } : o));

export const isUnsynced = (op: OutboxOp): boolean => op.state !== "synced";
export const pendingCount = (ops: OutboxOp[]): number => ops.filter(isUnsynced).length;
export const attentionCount = (ops: OutboxOp[]): number => ops.filter((o) => o.state === "needs_attention").length;
export const byQueueOrder = (a: OutboxOp, b: OutboxOp): number => a.seq - b.seq || a.createdAt - b.createdAt;

/**
 * Next op to send: strict FIFO. Parked ops are skipped; a head op waiting for its backoff blocks the ones behind
 * it (they would fail for the same reason, and order is kept).
 */
export function nextDue(ops: OutboxOp[], now: number): OutboxOp | null {
  const head = ops.filter((o) => o.state === "pending" || o.state === "retry_wait" || o.state === "sending").sort(byQueueOrder)[0];
  if (!head || head.state === "sending" || head.nextAttemptAt > now) return null;
  return head;
}

/** Keep the newest `keep` synced ops; everything unsynced is always kept. */
export function pruneSynced(ops: OutboxOp[], keep = 100): OutboxOp[] {
  const drop = new Set(
    ops.filter((o) => o.state === "synced").sort((a, b) => (b.syncedAt ?? 0) - (a.syncedAt ?? 0)).slice(keep).map((o) => o.id),
  );
  return ops.filter((o) => !drop.has(o.id));
}
