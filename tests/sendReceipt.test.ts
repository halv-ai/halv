import assert from "node:assert/strict";
import test from "node:test";
import { holdForSend } from "../src/sendReceipt.ts";

function place() {
  const events: string[] = [];
  const receipt = holdForSend({
    clear: () => events.push("clear"),
    discard: () => events.push("discard"),
    giveBack: () => events.push("give back"),
  });
  return { events, receipt };
}

test("a send empties the field and holds the message until storage answers", () => {
  const { events, receipt } = place();
  assert.deepEqual(events, ["clear"]);
  receipt.stored();
  assert.deepEqual(events, ["clear", "discard"]);
});

test("a refused message goes back to its place", () => {
  const { events, receipt } = place();
  receipt.refused();
  assert.deepEqual(events, ["clear", "give back"]);
});

test("only the first end of a receipt counts", () => {
  const stored = place();
  stored.receipt.stored();
  stored.receipt.refused();
  assert.deepEqual(stored.events, ["clear", "discard"], "a late error does not offer a stored message again");

  const refused = place();
  refused.receipt.refused();
  refused.receipt.refused();
  refused.receipt.stored();
  assert.deepEqual(refused.events, ["clear", "give back"], "the message comes back once");
});

test("a place without an action can still end its receipt", () => {
  assert.doesNotThrow(() => holdForSend({}).stored());
  assert.doesNotThrow(() => holdForSend({}).refused());
});
