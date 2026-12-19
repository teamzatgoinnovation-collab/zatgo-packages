import { test } from "node:test";
import assert from "node:assert/strict";
import { backoffMs, classifyFailure, failureInfo } from "./classify.ts";

test("classifies failures", () => {
  assert.equal(classifyFailure({ network: true }), "transient");
  assert.equal(classifyFailure({ status: 503 }), "transient");
  assert.equal(classifyFailure({ status: 429 }), "transient");
  assert.equal(classifyFailure({ status: 401 }), "auth");
  assert.equal(classifyFailure({ status: 403 }), "auth");
  assert.equal(classifyFailure({ status: 404 }), "switched-off");
  assert.equal(classifyFailure({ status: 417 }), "permanent");
});

test("a bare Error is a rejection, not a network failure", () => {
  assert.deepEqual(failureInfo(new Error("x")), { status: 422 });
  assert.deepEqual(failureInfo(Object.assign(new Error("x"), { network: true })), { network: true });
});

test("backoff grows, is capped and jitters within 20%", () => {
  assert.equal(backoffMs(1, () => 0.5), 5000);
  assert.equal(backoffMs(2, () => 0.5), 10000);
  assert.ok(backoffMs(30, () => 1) <= 300_000);
  assert.equal(backoffMs(1, () => 0), 4000);
});
