import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalAdapter, MemoryStore, SyncEngine, type OutboxOp, type RemoteAdapter, type Row, type SessionView } from "./index.ts";

function setup(over: Partial<RemoteAdapter> = {}, session: Partial<SessionView> = {}, conflicts?: Record<string, "serverWins" | "parkForReview">) {
  const store = new MemoryStore();
  const sess: SessionView = { online: true, authenticated: true, user: "u@x", site: "https://s.example/", ...session };
  const server = new Map<string, string>(); // clientId -> doc name (idempotent)
  const pushes: string[] = [];
  const remote: RemoteAdapter = {
    changes: async () => [],
    push: async (op: OutboxOp) => {
      pushes.push(op.clientId);
      if (!server.has(op.clientId)) server.set(op.clientId, `DOC-${server.size + 1}`);
      return { result: server.get(op.clientId)! };
    },
    ...over,
  };
  const now = { t: 1_000_000 };
  const engine = new SyncEngine({ store, remote, session: () => sess, entities: ["customer"], conflicts, now: () => now.t });
  const adapter = new LocalAdapter(store, () => ({ user: "u@x", site: "https://s.example" }), () => now.t);
  return { store, engine, adapter, sess, pushes, server, now, remote };
}

test("offline create is visible locally, then synced once", async () => {
  const { adapter, engine, store, pushes } = setup();
  await adapter.create("invoice", { total: 10 }, "cid-1");
  const rows = await adapter.list("invoice");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]._local, true);
  await engine.run();
  assert.deepEqual(pushes, ["cid-1"]);
  assert.equal((await store.listOutbox())[0].state, "synced");
  assert.equal((await store.listOutbox())[0].result, "DOC-1");
});

test("offline: nothing is sent, op stays queued", async () => {
  const { adapter, engine, pushes } = setup({}, { online: false });
  await adapter.create("invoice", {}, "cid-1");
  const st = await engine.run();
  assert.equal(st.state, "offline");
  assert.equal(st.pending, 1);
  assert.equal(pushes.length, 0);
});

test("a lost response replays the SAME client id and creates no duplicate", async () => {
  let first = true;
  const ctx = setup();
  const realPush = ctx.remote.push;
  ctx.remote.push = async (op) => {
    const r = await realPush(op); // reaches the server...
    if (first) { first = false; throw Object.assign(new Error("timeout"), { network: true }); } // ...but the reply is lost
    return r;
  };
  await ctx.adapter.create("invoice", {}, "cid-1");
  await ctx.engine.run();
  assert.equal((await ctx.store.listOutbox())[0].state, "retry_wait");
  ctx.now.t += 10 * 60_000;
  await ctx.engine.run();
  assert.equal(ctx.server.size, 1);
  assert.equal((await ctx.store.listOutbox())[0].state, "synced");
});

test("permanent rejection parks the op and the queue moves on", async () => {
  const ctx = setup({
    push: async (op) => {
      if (op.clientId === "bad") throw Object.assign(new Error("Invalid"), { status: 417 });
      return { result: "OK" };
    },
  });
  await ctx.adapter.create("invoice", {}, "bad");
  await ctx.adapter.create("invoice", {}, "good");
  const st = await ctx.engine.run();
  const ops = await ctx.store.listOutbox();
  assert.equal(ops.find((o) => o.id === "bad")!.state, "needs_attention");
  assert.equal(ops.find((o) => o.id === "good")!.state, "synced");
  assert.equal(st.needsAttention, 1);
});

test("401 pauses the queue without burning a retry", async () => {
  const ctx = setup({ push: async () => { throw Object.assign(new Error("no"), { status: 401 }); } });
  await ctx.adapter.create("invoice", {}, "c");
  const st = await ctx.engine.run();
  assert.equal(st.state, "paused-auth");
  const op = (await ctx.store.listOutbox())[0];
  assert.equal(op.state, "pending");
  assert.equal(op.attempts, 0);
});

test("another user's ops are not sent", async () => {
  const ctx = setup({}, { user: "other@x" });
  await ctx.adapter.create("invoice", {}, "c");
  const st = await ctx.engine.run();
  assert.equal(st.state, "wrong-user");
  assert.equal(ctx.pushes.length, 0);
});

test("409 conflict: parked by default, superseded under serverWins", async () => {
  const conflict = { push: async () => { throw Object.assign(new Error("changed on server"), { status: 409 }); } };
  const a = setup(conflict);
  await a.adapter.update("customer", "C1", { phone: "1" }, "2026-01-01");
  await a.engine.run();
  assert.equal((await a.store.listOutbox())[0].state, "needs_attention");
  const b = setup(conflict, {}, { customer: "serverWins" });
  await b.adapter.update("customer", "C1", { phone: "1" }, "2026-01-01");
  await b.engine.run();
  const op = (await b.store.listOutbox())[0];
  assert.equal(op.state, "synced");
  assert.equal(op.review, true);
});

test("pull applies deltas and tombstones, and advances the cursor", async () => {
  const calls: (string | null)[] = [];
  const data: Row[][] = [
    [{ id: "a", modified: "2026-01-01" }, { id: "b", modified: "2026-01-02" }],
    [{ id: "b", modified: "2026-01-03", disabled: 1 }],
  ];
  let n = 0;
  const ctx = setup({ changes: async (_e, since, page) => { calls.push(since); return page === 1 ? data[n++] ?? [] : []; } });
  await ctx.engine.run();
  assert.equal((await ctx.store.getRows("customer")).length, 2);
  await ctx.engine.run();
  assert.deepEqual((await ctx.store.getRows("customer")).map((r) => r.id), ["a"]);
  assert.deepEqual(calls.filter((c) => c !== null), ["2026-01-02"]);
  assert.equal((await ctx.store.getCursor("customer")).modified, "2026-01-03");
});

test("pending local edit overlays a pulled row and delete hides it", async () => {
  const ctx = setup();
  await ctx.store.putRows("customer", [{ id: "C1", name: "Old", modified: "1" }]);
  await ctx.adapter.update("customer", "C1", { name: "New" }, "1");
  assert.equal((await ctx.adapter.get("customer", "C1"))!.name, "New");
  await ctx.adapter.remove("customer", "C1", "1");
  assert.equal(await ctx.adapter.get("customer", "C1"), null);
});

test("recover() replays an op interrupted mid-send", async () => {
  const ctx = setup();
  const op = await ctx.adapter.create("invoice", {}, "c");
  await ctx.store.putOutbox({ ...op, state: "sending", attempts: 1 });
  await ctx.engine.recover();
  await ctx.engine.run();
  assert.equal((await ctx.store.listOutbox())[0].state, "synced");
});
