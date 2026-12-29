import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import { emptyHeldQueueState, heldQueuesToSave, parseHeldQueue, queueWaitReason, restoredQueueAppends, restoreHeldQueues, serializeHeldQueue } from "../src/heldQueue.ts";
// @ts-expect-error Node's test runner needs the source extension.
import { NEW_THREAD } from "../src/types.ts";

const item = (id: string, conversationId: string, extra = {}) => ({
  id,
  text: `text ${id}`,
  conversationId,
  ...extra,
});

test("a held queue keeps its order and its failed first message after a round trip", () => {
  const items = [
    item("first", "c1", { failedFirstSend: true, editableText: "first" }),
    item("second", "c1", { mentions: ["a.ts"] }),
  ];
  assert.deepEqual(parseHeldQueue("c1", serializeHeldQueue(items)), items);
});

test("damaged text and items of another conversation give no messages", () => {
  assert.deepEqual(parseHeldQueue("c1", "{not json"), []);
  assert.deepEqual(parseHeldQueue("c1", '{"a":1}'), []);
  assert.deepEqual(
    parseHeldQueue("c1", serializeHeldQueue([item("a", "c2"), item("b", "c1")])),
    [item("b", "c1")],
  );
});

test("each conversation with queued messages is saved, held or not", () => {
  const none = new Set<string>();
  const queued = [item("a", "c1"), item("b", "c2"), item("c", "c1"), item("d", NEW_THREAD), { ...item("e", ""), conversationId: null }];
  for (const held of [none, new Set(["c1", "c3", NEW_THREAD])]) {
    const saved = heldQueuesToSave(queued, { held, releasing: none });
    assert.deepEqual([...saved.keys()], ["c1", "c2"]);
    assert.deepEqual(parseHeldQueue("c1", saved.get("c1")!).map((entry) => entry.id), ["a", "c"]);
  }
});

test("a goal message or a turn review is saved only in a held or released queue", () => {
  const none = new Set<string>();
  const c1 = new Set(["c1"]);
  for (const queued of [[item("a", "c1", { origin: "goal" })], [item("a", "c1", { turnReview: true })]]) {
    assert.equal(heldQueuesToSave(queued, { held: none, releasing: none }).size, 0);
    assert.equal(heldQueuesToSave(queued, { held: c1, releasing: none }).size, 1);
    assert.equal(heldQueuesToSave(queued, { held: none, releasing: c1 }).size, 1);
  }
});

test("the first message after a restart goes to the end, unless a first message failed", () => {
  const next = item("next", "c1");
  assert.equal(restoredQueueAppends([next], false), true);
  assert.equal(restoredQueueAppends([next], true), false);
  assert.equal(restoredQueueAppends([item("first", "c1", { failedFirstSend: true }), next], false), false);
  assert.equal(restoredQueueAppends([item("first", "c1", { failedFirstSend: false }), next], true), true);
});

test("a saved row with no usable messages is deleted when the app opens", () => {
  const rows = [
    { conversationId: "gone", queue: serializeHeldQueue([item("a", "gone")]) },
    { conversationId: "c1", queue: "{not json" },
    { conversationId: "c2", queue: serializeHeldQueue([item("b", "c2")]) },
  ];
  const step = restoreHeldQueues(emptyHeldQueueState, [], rows, new Set(["c1", "c2"]));
  assert.deepEqual(step.writes.filter((write) => write.queue === null).map((write) => write.conversationId), ["gone", "c1"]);
  assert.deepEqual(step.queued.map((entry) => entry.id), ["b"]);
  assert.deepEqual([...step.state.held], ["c2"]);
});

test("the queue note says that the first message did not send only while it is not in the history", () => {
  const wait = { firstMessageSent: false, held: true, routeHeld: false, running: false };
  assert.equal(queueWaitReason(wait), "first-failed");
  assert.equal(queueWaitReason({ ...wait, firstMessageSent: true }), "held");
  assert.equal(queueWaitReason({ ...wait, running: true }), "held");
  assert.equal(queueWaitReason({ ...wait, held: false }), null);
});

test("the queue note gives the unconfirmed route as the reason, but not during a turn", () => {
  for (const held of [false, true]) {
    const wait = { firstMessageSent: true, held, routeHeld: true, running: false };
    assert.equal(queueWaitReason(wait), "route");
    assert.equal(queueWaitReason({ ...wait, running: true }), held ? "held" : null);
  }
});

test("the queue note gives the turn in the terminal as the reason while the queue is not held", () => {
  const wait = { firstMessageSent: true, held: false, routeHeld: false, running: false, terminal: true };
  assert.equal(queueWaitReason(wait), "terminal");
  assert.equal(queueWaitReason({ ...wait, held: true }), "held");
  assert.equal(queueWaitReason({ ...wait, routeHeld: true }), "route");
  assert.equal(queueWaitReason({ ...wait, running: true }), null);
});
