import { test } from "node:test";
import assert from "node:assert/strict";
import { drainOutbox, type Owned, type SessionView } from "./drain.ts";

type Rec = Owned & { invoice: string | null };
const rec = (n: number, over: Partial<Rec> = {}): Rec => ({
  id: `c${n}`, seq: n, createdAt: n, state: "pending", attempts: 0, nextAttemptAt: 0, lastError: null, syncedAt: null,
  user: "cashier@x", site: "https://s.example", invoice: null, ...over,
});

function run(records: Rec[], send: (r: Rec) => Promise<Partial<Rec>>, over: Partial<Parameters<typeof drainOutbox<Rec>>[0]> = {}, sess: Partial<SessionView> = {}) {
  const db = new Map(records.map((r) => [r.id, r]));
  const session: SessionView = { online: true, authenticated: true, user: "cashier@x", site: "https://s.example/", ...sess };
  const p = drainOutbox<Rec>({
    list: async () => [...db.values()],
    put: async (r) => void db.set(r.id, r),
    send,
    session: () => session,
    now: () => 1_000,
    ...over,
  });
  return { db, p };
}

test("a 403 on a still-valid login parks that record and the queue moves on", async () => {
  const { db, p } = run(
    [rec(1), rec(2)],
    async (r) => {
      if (r.id === "c1") throw Object.assign(new Error("no"), { status: 403 });
      return { invoice: "SINV-2" };
    },
    { probeAuth: async () => true },
  );
  const res = await p;
  assert.equal(db.get("c1")!.state, "needs_attention");
  assert.match(db.get("c1")!.lastError!, /^Not allowed/);
  assert.equal(db.get("c2")!.invoice, "SINV-2");
  assert.deepEqual([res.synced, res.parked], [1, 1]);
});

test("a 403 with a lost login pauses without burning a retry", async () => {
  const { db, p } = run([rec(1)], async () => { throw Object.assign(new Error("no"), { status: 403 }); }, { probeAuth: async () => false });
  const res = await p;
  assert.equal(res.state, "paused-auth");
  assert.equal(db.get("c1")!.attempts, 0);
});

test("offline asks for a fresh probe before giving up, and uses custom messages", async () => {
  let probed = false;
  const sess: SessionView = { online: false, authenticated: true, user: "cashier@x", site: "https://s.example" };
  const res = await drainOutbox<Rec>({
    list: async () => [rec(1)], put: async () => {}, send: async () => ({}),
    session: () => sess,
    recheck: async () => { probed = true; sess.online = false; },
    messages: { offline: "custom offline" },
  });
  assert.equal(probed, true);
  assert.deepEqual([res.state, res.message], ["offline", "custom offline"]);
});

test("transient failure stops the queue and reports a network failure", async () => {
  let net = 0;
  const { db, p } = run([rec(1), rec(2)], async () => { throw Object.assign(new Error("down"), { network: true }); }, { onNetworkFailure: () => net++ });
  const res = await p;
  assert.equal(db.get("c1")!.state, "retry_wait");
  assert.equal(db.get("c2")!.state, "pending");
  assert.equal(net, 1);
  assert.match(res.message!, /^Retrying/);
});

test("manual run retries a record that is waiting for its backoff", async () => {
  const { db, p } = run([rec(1, { state: "retry_wait", nextAttemptAt: 99_999_999, attempts: 1 })], async () => ({ invoice: "SINV-1" }), { manual: true });
  await p;
  assert.equal(db.get("c1")!.state, "synced");
});
