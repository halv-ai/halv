import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import { emptyHeldQueueState, heldQueuesToSave, parseHeldQueue, queueWaitReason, restoreHeldQueues, serializeHeldQueue } from "../src/heldQueue.ts";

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

test("only held conversations with queued messages are saved", () => {
  const queued = [item("a", "c1"), item("b", "c2"), item("c", "c1")];
  const saved = heldQueuesToSave(queued, new Set(["c1", "c3"]));
  assert.deepEqual([...saved.keys()], ["c1"]);
  assert.deepEqual(parseHeldQueue("c1", saved.get("c1")!).map((entry) => entry.id), ["a", "c"]);
  assert.equal(heldQueuesToSave(queued, new Set()).size, 0);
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
