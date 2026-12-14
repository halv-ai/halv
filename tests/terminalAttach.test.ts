import assert from "node:assert/strict";
import test from "node:test";
import {
  awaitTerminalAttachStage,
  TerminalAttachTimeout,
} from "../src/terminalAttach.ts";

function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  return {
    timers: {
      setTimeout: (callback: () => void) => {
        const id = next++;
        pending.set(id, callback);
        return id;
      },
      clearTimeout: (handle: unknown) => {
        pending.delete(handle as number);
      },
    },
    fireAll() {
      for (const [id, callback] of [...pending]) {
        pending.delete(id);
        callback();
      }
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

test("a step that never finishes names its stage in the timeout", async () => {
  for (const stage of ["listener", "snapshot", "replay"] as const) {
    const clock = manualTimers();
    const waiting = awaitTerminalAttachStage(
      new Promise<never>(() => undefined),
      stage,
      new AbortController().signal,
      10_000,
      clock.timers,
    );
    clock.fireAll();
    await assert.rejects(waiting, (error: unknown) => {
      assert.ok(error instanceof TerminalAttachTimeout);
      assert.equal(error.stage, stage);
      assert.equal(error.timeoutMs, 10_000);
      return true;
    });
  }
});

test("a step that finishes in time returns its value and clears its timer", async () => {
  const clock = manualTimers();
  const value = await awaitTerminalAttachStage(
    Promise.resolve("snapshot"),
    "snapshot",
    new AbortController().signal,
    10_000,
    clock.timers,
  );
  assert.equal(value, "snapshot");
  assert.equal(clock.pendingCount, 0);
});

test("a cancelled attach is not reported as a timeout", async () => {
  const clock = manualTimers();
  const lifetime = new AbortController();
  const waiting = awaitTerminalAttachStage(
    new Promise<never>(() => undefined),
    "replay",
    lifetime.signal,
    10_000,
    clock.timers,
  );
  lifetime.abort();
  await assert.rejects(waiting, (error: unknown) => {
    assert.ok(!(error instanceof TerminalAttachTimeout));
    return true;
  });
  assert.equal(clock.pendingCount, 0);
});
