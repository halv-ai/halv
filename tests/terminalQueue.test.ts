import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStatusEntry } from "../src/agentPaneStatus.ts";
import { createTerminalQueue, terminalQueueStep } from "../src/terminalQueue.ts";

const entry = (
  status: AgentStatusEntry["status"],
  turnSeq = 5,
  source: AgentStatusEntry["source"] = "hook",
): AgentStatusEntry => ({ sessionId: "session", status, turnSeq, source, updatedAt: 1, unread: false, waitSeq: 0 });
const step = (value: AgentStatusEntry | undefined, change: { expired?: boolean; typing?: boolean } = {}) =>
  terminalQueueStep({ entry: value, afterTurn: 4, expired: false, typing: false, ...change });

test("the next message goes out only after a new turn ends well", () => {
  for (const source of ["presence", "hook", "rollout", "terminal"] as const) {
    assert.equal(step(entry("done", 5, source)), "send");
    assert.equal(step(entry("done", 4, source)), "wait", "that turn started before the message");
  }
  assert.equal(step(entry("done"), { typing: true }), "hold");
  assert.equal(step(entry("failed")), "hold");
  assert.equal(step(entry("interrupted")), "hold");
});

test("a turn that runs keeps the queue, also after the grace time", () => {
  for (const status of ["working", "needsInput", "needsApproval"] as const) {
    for (const expired of [false, true]) assert.equal(step(entry(status), { expired }), "wait");
  }
});

test("a signal that cannot tell the end of a turn never sends", () => {
  for (const source of ["title", "process", "none"] as const) {
    for (const status of ["working", "done"] as const) {
      assert.equal(step(entry(status, 5, source)), "wait");
      assert.equal(step(entry(status, 5, source), { expired: true }), "hold");
    }
  }
  assert.equal(step(undefined), "wait");
  assert.equal(step(undefined, { expired: true }), "hold");
  assert.equal(step(entry("idle"), { expired: true }), "hold");
});

function queueOf(queued: boolean, status?: AgentStatusEntry) {
  const state = { queued, status, sending: false, calls: [] as string[] };
  const queue = createTerminalQueue(() => ({
    status: () => state.status,
    typing: () => false,
    session: () => "session",
    hasQueued: () => state.queued,
    sending: () => state.sending,
    dispatch: () => { state.calls.push("send"); },
    hold: () => { state.calls.push("hold"); },
  }), 60_000);
  const report = (...args: Parameters<typeof entry>) => {
    state.status = entry(...args);
    queue.paneChanged();
  };
  return { state, queue, report };
}

test("a turn that ends before the terminal confirms its message counts when it confirms", () => {
  const { state, queue, report } = queueOf(true, entry("done", 4));
  const wait = queue.start("a", "session", false);
  report("done", 5);
  assert.deepEqual(state.calls, []);
  queue.settle("a", wait, true);
  assert.deepEqual(state.calls, ["send"]);
  assert.equal(queue.blocks("a"), false);
});

test("the first turn of a new terminal can start before its message is on record", () => {
  const { state, queue } = queueOf(true, entry("done", 1));
  const wait = queue.start("a", "session", true);
  queue.settle("a", wait, true);
  assert.deepEqual(state.calls, ["send"]);
});

test("a turn that ends with no queue holds nothing", () => {
  const { state, queue, report } = queueOf(false, entry("done", 4));
  const wait = queue.start("a", "session", false);
  queue.settle("a", wait, true);
  report("interrupted", 5);
  assert.deepEqual(state.calls, []);
});

test("a message that the terminal does not take holds the messages behind it", () => {
  const { state, queue } = queueOf(true);
  const wait = queue.start("a", "session", false);
  queue.settle("a", wait, false);
  assert.deepEqual(state.calls, ["hold"]);
  assert.equal(queue.blocks("a"), false);
  for (const change of [{ queued: false }, { sending: true }]) {
    const other = queueOf(true);
    Object.assign(other.state, change);
    const wait = other.queue.start("a", "session", false);
    other.queue.settle("a", wait, false);
    assert.deepEqual(other.state.calls, []);
  }
});

test("a turn that the user started in the terminal keeps the queue until it ends", () => {
  const { state, queue, report } = queueOf(true, entry("working", 4));
  assert.equal(queue.blocks("a"), true);
  queue.follow("a");
  report("done", 4);
  assert.deepEqual(state.calls, ["send"]);
});

test("a message on its way to a busy agent still waits for its own turn", () => {
  const { state, queue, report } = queueOf(true, entry("working", 4));
  const wait = queue.start("a", "session", false);
  queue.follow("a");
  queue.settle("a", wait, true);
  report("done", 4);
  assert.deepEqual(state.calls, []);
  report("done", 5);
  assert.deepEqual(state.calls, ["send"]);
});

for (const delivered of [true, false]) {
  test(`the late result of a message (${delivered ? "delivered" : "refused"}) leaves the wait of the next one alone`, () => {
    const { state, queue, report } = queueOf(true, entry("done", 4));
    const first = queue.start("a", "session", false);
    const second = queue.start("a", "session", false);
    queue.settle("a", first, delivered);
    report("done", 5);
    assert.deepEqual(state.calls, []);
    assert.equal(queue.blocks("a"), true, "the second message is still on its way");
    queue.settle("a", second, true);
    assert.deepEqual(state.calls, ["send"]);
    queue.settle("a", first, delivered);
    assert.deepEqual(state.calls, ["send"]);
  });
}
