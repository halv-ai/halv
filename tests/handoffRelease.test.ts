import assert from "node:assert/strict";
import test from "node:test";
import { createHandoffReleaseWatcher } from "../src/handoffRelease.ts";

function fixture(reads: Array<string | null | Error>) {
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
  const { watcher, timers, asked } = fixture(["Handoff prompt", null]);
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
  const { watcher, timers } = fixture(["Handoff prompt"]);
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
    "Handoff prompt", new Error("IPC unavailable"), "Handoff prompt", null,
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
