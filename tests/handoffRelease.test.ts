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
  const { watcher, timers, asked } = fixture(["Handoff prompt", "Handoff prompt", null]);
  let marked = true;
  let releases = 0;
  const release = () => { releases += 1; marked = false; };
  watcher.watch("c1", () => marked, release);
  await settle();
  assert.equal(releases, 0);
  assert.equal(timers.length, 1);
  // A `done` event can arrive before the native turn returns: one more read,
  // but no second timer for the same conversation.
  watcher.watch("c1", () => marked, release);
  await settle();
  assert.equal(releases, 0);
  assert.equal(timers.length, 1);
  timers.shift()!();
  await settle();
  assert.equal(releases, 1);
  assert.deepEqual(asked, ["c1", "c1", "c1"]);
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

test("a failed native read does not lock the conversation; native checks still apply", async () => {
  const { watcher } = fixture([new Error("IPC unavailable")]);
  let releases = 0;
  watcher.watch("c1", () => true, () => { releases += 1; });
  await settle();
  assert.equal(releases, 1);
});
