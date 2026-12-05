import assert from "node:assert/strict";
import test from "node:test";
import { createHandoffReleaseWatcher, createHandoffStop } from "../src/handoffRelease.ts";
import type { PendingHandoff } from "../src/ipc.ts";

const original = { attemptId: "native-a", requestId: null, text: "Handoff prompt" };

function fixture(reads: Array<PendingHandoff | null | Error>) {
  const timers: Array<() => void> = [];
  const asked: string[] = [];
  const watcher = createHandoffReleaseWatcher({
    readPending: async (conversationId) => {
      asked.push(conversationId);
      const next = reads.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
    schedule: (callback) => { timers.push(callback); },
  });
  return { watcher, timers, asked };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("keeps the conversation held while the native claim is set, then releases once", async () => {
  const { watcher, timers, asked } = fixture([original, null]);
  let marked = true;
  let releases = 0;
  const release = () => { releases += 1; marked = false; };
  watcher.watch("c1", () => marked, release);
  await settle();
  assert.equal(releases, 0);
  assert.equal(timers.length, 1);
  // A second watch request cannot start another read or timer.
  watcher.watch("c1", () => marked, release);
  await settle();
  assert.equal(releases, 0);
  assert.equal(timers.length, 1);
  timers.shift()!();
  await settle();
  assert.equal(releases, 1);
  assert.deepEqual(asked, ["c1", "c1"]);
  assert.equal(timers.length, 0);
});

test("stops when another conversation replaced the marker", async () => {
  const { watcher, timers } = fixture([original]);
  let marked = true;
  let releases = 0;
  watcher.watch("c1", () => marked, () => { releases += 1; });
  await settle();
  marked = false;
  timers.shift()!();
  await settle();
  assert.equal(releases, 0);
  assert.equal(timers.length, 0);
});

test("failed native reads keep the guard until a read confirms release", async () => {
  const { watcher, timers, asked } = fixture([
    original, new Error("IPC unavailable"), original, null,
  ]);
  let releases = 0;
  watcher.watch("c1", () => releases === 0, () => { releases += 1; });
  await settle();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(releases, 0);
    assert.equal(timers.length, 1);
    timers.shift()!();
    await settle();
  }
  assert.equal(releases, 1);
  assert.equal(timers.length, 0);
  assert.deepEqual(asked, ["c1", "c1", "c1", "c1"]);
});

test("a failed or obsolete refresh retries without starting a second watch", async () => {
  const { watcher, timers, asked } = fixture([null, null, null]);
  let refreshes = 0;
  let finishFirstRefresh!: () => void;
  const firstRefresh = new Promise<void>((resolve) => { finishFirstRefresh = resolve; });
  const refresh = async () => {
    refreshes += 1;
    if (refreshes === 1) {
      await firstRefresh;
      throw new Error("Storage unavailable");
    }
    return refreshes === 3;
  };
  watcher.watch("c1", () => true, refresh);
  await settle();
  watcher.watch("c1", () => true, refresh);
  await settle();
  assert.equal(refreshes, 1);
  assert.equal(timers.length, 0);
  finishFirstRefresh();
  await settle();
  for (let i = 0; i < 2; i += 1) {
    assert.equal(timers.length, 1);
    timers.shift()!();
    await settle();
  }
  assert.equal(refreshes, 3);
  assert.deepEqual(asked, ["c1", "c1", "c1"]);
  assert.equal(timers.length, 0);
});

test("a new native attempt with the same text invalidates a held release refresh", async () => {
  const replacement = { ...original, attemptId: "native-b" };
  const { watcher, timers } = fixture([null, replacement]);
  const storage = Promise.withResolvers<void>();
  const published: string[] = [];
  let attemptId = "native-a";
  watcher.watch("c1", () => true, async (confirmRelease) => {
    const releasedAttempt = attemptId;
    await storage.promise;
    if (!await confirmRelease(() => attemptId === releasedAttempt)) return false;
    published.push(releasedAttempt);
    return true;
  }, (pending) => { attemptId = pending.attemptId; });
  await settle();
  storage.resolve();
  await settle();
  assert.deepEqual(published, [], "A cannot publish its stale refresh over B");
  assert.equal(attemptId, "native-b");
  assert.equal(timers.length, 1);
});

for (const boundary of ["pending read", "cancel result"] as const) {
  test(`a late ${boundary} does not issue another Stop after the send settles`, async () => {
    const pending = Promise.withResolvers<PendingHandoff>();
    const cancellation = Promise.withResolvers<void>();
    const delivery = Promise.withResolvers<void>();
    const requestId = "request-a";
    const claim = { ...original, requestId };
    const calls: string[] = [];
    const timers: Array<() => void> = [];
    const stop = createHandoffStop({
      requestId,
      conversationId: () => "c1",
      isCurrent: () => true,
      readPending: () => boundary === "pending read" ? pending.promise : Promise.resolve(claim),
      cancel: (_conversationId, attemptId) => { calls.push(attemptId); return cancellation.promise; },
      schedule: (callback) => { timers.push(callback); },
    });
    const sent = stop.dispatch(() => delivery.promise);
    stop.stop();
    await settle();
    const expected = boundary === "cancel result" ? [claim.attemptId] : [];
    assert.deepEqual(calls, expected);
    delivery.resolve();
    await sent;
    if (boundary === "pending read") pending.resolve(claim);
    else cancellation.reject(new Error("Late transport error"));
    await settle();
    assert.deepEqual(calls, expected);
    assert.equal(timers.length, 0);
  });
}
