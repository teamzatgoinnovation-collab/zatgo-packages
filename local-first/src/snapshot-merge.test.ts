import { test } from "node:test";
import assert from "node:assert/strict";
import { maxModified, mergeDelta, pullAllPages } from "./snapshot-merge.ts";

test("mergeDelta upserts, drops tombstones, never mutates", () => {
  const existing = [{ id: "a", v: 1 }, { id: "b", v: 1 }];
  const out = mergeDelta(existing, [{ id: "a", v: 2 }, { id: "b", disabled: 1 }, { id: "c", v: 1 }]);
  assert.deepEqual(out.map((r) => r.id).sort(), ["a", "c"]);
  assert.equal(existing.length, 2);
});

test("maxModified keeps the newest and the previous cursor", () => {
  assert.equal(maxModified([{ modified: "2026-01-02" }, { modified: "2026-01-01" }], null), "2026-01-02");
  assert.equal(maxModified([], "x"), "x");
});

test("pullAllPages stops on a short page", async () => {
  const pages = [[{ id: "1" }, { id: "2" }], [{ id: "3" }]];
  assert.equal((await pullAllPages(async (p) => pages[p - 1] ?? [], 2)).length, 3);
});
