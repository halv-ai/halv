import assert from "node:assert/strict";
import test from "node:test";
import {
  createReviewCommentStore, formatReviewMessage, pendingInTargetOrder, reviewCommentKey, reviewFeedback,
  turnReviewScope,
} from "../src/reviewComments.ts";

test("review drafts add, edit, delete, persist and clear only the versions sent", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, text: string) => { data.set(key, text); },
  };
  const first = reviewCommentKey(turnReviewScope("conversation", "turn"), "a.ts:1");
  const second = reviewCommentKey(turnReviewScope("conversation", "turn"), "a.ts:2");
  const rail = reviewCommentKey("/project", "a.ts:1");
  const store = createReviewCommentStore(storage);
  store.set(first, "Original");
  store.set(second, "Delete me");
  store.set(rail, "Other scope");
  store.set(first, "Edited");
  store.set(second, "");
  const restored = createReviewCommentStore(storage);
  assert.deepEqual(restored.getSnapshot(), { [rail]: "Other scope", [first]: "Edited" });
  const sent = { [first]: "Edited" };
  restored.set(first, "Changed while sending");
  restored.clearSent(sent);
  assert.equal(restored.getSnapshot()[first], "Changed while sending");
  restored.clearSent({ [first]: "Changed while sending" });
  assert.deepEqual(createReviewCommentStore(storage).getSnapshot(), { [rail]: "Other scope" });
  restored.prune((key) => key === rail);
  assert.deepEqual(createReviewCommentStore(storage).getSnapshot(), {});
});

test("review drafts are bounded and malformed storage is tolerated", () => {
  let raw = "{broken";
  const storage = { getItem: () => raw, setItem: (_key: string, text: string) => { raw = text; } };
  const store = createReviewCommentStore(storage);
  assert.deepEqual(store.getSnapshot(), {});
  for (let n = 0; n < 210; n++) store.set(reviewCommentKey("/project", String(n)), "x".repeat(2_100));
  const restored = createReviewCommentStore(storage).getSnapshot();
  assert.equal(Object.keys(restored).length, 200);
  assert.equal(restored[reviewCommentKey("/project", "0")], undefined);
  assert.equal(restored[reviewCommentKey("/project", "209")].length, 2_000);
});

test("review feedback formats old and new file locations in one message", () => {
  const feedback = [
    ...reviewFeedback("src/a.ts", { id: "left", kind: "delete", oldLine: 7, text: "" }, " Restore this. "),
    ...reviewFeedback("src/b.ts", { id: "right", kind: "add", newLine: 9, text: "" }, "Explain this.\nAdd a test."),
    ...reviewFeedback("src/b.ts", { id: "context:l", kind: "context", oldLine: 10, newLine: 11, text: "" }, "Keep the old behavior."),
  ];
  assert.equal(formatReviewMessage("turn 123", feedback), [
    "Address this code review feedback for turn 123:",
    "",
    "- src/a.ts:7 (old): Restore this.",
    "- src/b.ts:9 (new): Explain this.\nAdd a test.",
    "- src/b.ts:11 (new): Keep the old behavior.",
  ].join("\n"));
});

test("review feedback follows the diff order, not the order the comments were written", () => {
  const scope = turnReviewScope("conversation", "turn");
  const line = (n: number) => reviewCommentKey(scope, `a.ts:${n}`);
  const store = createReviewCommentStore(null);
  store.set(line(3), "Third");
  store.set(line(1), "First");
  store.set(line(2), "  ");
  store.set(line(3), "Third, edited");
  store.set(reviewCommentKey("/other", "a.ts:0"), "Other scope");
  const targets = new Map([1, 2, 3].map((n) => [line(n), n]));
  assert.deepEqual(pendingInTargetOrder(store.getSnapshot(), targets), [
    [line(1), "First"],
    [line(3), "Third, edited"],
  ]);
});

test("a scope snapshot stays the same object while only other scopes change", () => {
  const first = turnReviewScope("conversation", "first");
  const second = turnReviewScope("conversation", "second");
  const store = createReviewCommentStore(null);
  store.set(reviewCommentKey(first, "a"), "One");
  const before = store.getScopeSnapshot(first);
  assert.deepEqual(before, { [reviewCommentKey(first, "a")]: "One" });
  store.set(reviewCommentKey(second, "a"), "Two");
  store.set(reviewCommentKey(second, "a"), "Two, edited");
  assert.equal(store.getScopeSnapshot(first), before);
  assert.equal(store.hasScope(second), true);
  store.set(reviewCommentKey(first, "a"), "One, edited");
  assert.notEqual(store.getScopeSnapshot(first), before);
  assert.equal(store.hasScope(turnReviewScope("conversation", "none")), false);
});

test("a store with a write delay writes once typing pauses, and on flush", async () => {
  const writes: string[] = [];
  const storage = { getItem: () => null, setItem: (_key: string, text: string) => { writes.push(text); } };
  const key = reviewCommentKey("/project", "a.ts:1");
  const store = createReviewCommentStore(storage, { writeDelayMs: 20 });
  for (const text of ["L", "Lo", "Log"]) store.set(key, text);
  assert.equal(store.getSnapshot()[key], "Log");
  assert.equal(writes.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(writes.map((text) => JSON.parse(text)), [{ [key]: "Log" }]);
  store.set(key, "Log it");
  store.flush();
  assert.deepEqual(JSON.parse(writes.at(-1)!), { [key]: "Log it" });
  store.flush();
  assert.equal(writes.length, 2);
});
