import assert from "node:assert/strict";
import test from "node:test";
import { median, p95 } from "./perf/stats.ts";

test("median sorts samples without changing them and handles even and odd counts", () => {
  const samples = [4, 1, 3, 2];
  assert.equal(median(samples), 2.5);
  assert.deepEqual(samples, [4, 1, 3, 2]);
  assert.equal(median([4, 1, 3]), 3);
});

test("p95 uses nearest rank and keeps the slower of two samples", () => {
  assert.equal(p95(Array.from({ length: 20 }, (_, index) => 20 - index)), 19);
  assert.equal(p95([16, 100]), 100);
  assert.throws(() => p95([]), /No samples/);
  assert.throws(() => median([]), /No samples/);
});
