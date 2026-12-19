import { test } from "node:test";
import assert from "node:assert/strict";
import { markDone, markNeedsAttention, markPaused, markRetry, markSending, newOp, nextDue, nextWakeAt, pruneSynced, recoverInterrupted, type QueueItem } from "./outbox-state.ts";

// An app's own record shape (extra fields, different result names) must work with the shared state machine.
type AppRec = QueueItem & { invoice: string | null };
const rec = (id: string, over: Partial<AppRec> = {}): AppRec => ({
  id, seq: Number(id.replace(/\D/g, "")) || 0, createdAt: 1, state: "pending", attempts: 0, nextAttemptAt: 0, lastError: null, syncedAt: null, invoice: null, ...over,
});

test("generic over an app's own record; extra fields survive", () => {
  const sent = markSending(rec("a1"));
  assert.equal(sent.attempts, 1);
  const done = markDone(sent, { invoice: "SINV-1" }, 99);
  assert.equal(done.invoice, "SINV-1");
  assert.equal(done.state, "synced");
  assert.equal(done.syncedAt, 99);
});

test("strict FIFO: a head waiting for backoff blocks the ones behind; parked ones are skipped", () => {
  const head = markRetry(markSending(rec("a1")), "net", 1000, () => 0.5);
  const queue = [head, rec("a2"), markNeedsAttention(rec("a3"), "bad")];
  assert.equal(nextDue(queue, 1000), null);
  assert.equal(nextDue(queue, head.nextAttemptAt)?.id, "a1");
  assert.equal(nextWakeAt(queue), head.nextAttemptAt);
  assert.equal(nextDue([rec("a2"), markNeedsAttention(rec("a1"), "bad")], 0)?.id, "a2");
});

test("pause does not burn a retry; interrupted sends are replayed", () => {
  const p = markPaused(markSending(rec("a1")), "login");
  assert.equal(p.attempts, 0);
  assert.equal(p.state, "pending");
  assert.equal(recoverInterrupted([markSending(rec("a1"))])[0].state, "pending");
});

test("pruneSynced keeps the newest and every unsynced", () => {
  const synced = [1, 2, 3].map((n) => markDone(rec(`s${n}`), {}, n));
  const out = pruneSynced([...synced, rec("p9")], 2);
  assert.deepEqual(out.map((r) => r.id).sort(), ["p9", "s2", "s3"]);
});

test("newOp starts pending", () => {
  const o = newOp({ id: "c", entity: "x", op: "create", clientId: "c", baseModified: null, payload: {}, user: "u", site: "s", seq: 1, createdAt: 1 });
  assert.equal(o.state, "pending");
});
