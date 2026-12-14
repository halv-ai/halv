import assert from "node:assert/strict";
import test from "node:test";
import {
  createReviewCommentStore, formatReviewMessage, MAX_REVIEW_COMMENTS, pendingInTargetOrder, reviewCommentKey,
  deliverTurnReview, reviewFeedback, turnReviewScope,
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
  for (let n = 0; n < 200; n++) store.set(reviewCommentKey("/project", String(n)), "x".repeat(2_100));
  const restored = createReviewCommentStore(storage).getSnapshot();
  assert.equal(Object.keys(restored).length, 200);
  assert.equal(restored[reviewCommentKey("/project", "199")].length, 2_000);
  // Storage edited by hand to hold more than the maximum keeps the newest.
  raw = JSON.stringify(Object.fromEntries(
    Array.from({ length: 210 }, (_, n) => [reviewCommentKey("/project", String(n)), "x"]),
  ));
  const trimmed = createReviewCommentStore(storage).getSnapshot();
  assert.equal(Object.keys(trimmed).length, 200);
  assert.equal(trimmed[reviewCommentKey("/project", "0")], undefined);
  assert.equal(trimmed[reviewCommentKey("/project", "209")], "x");
});

test("a full store refuses a new draft instead of dropping the oldest", () => {
  const store = createReviewCommentStore(null);
  for (let n = 0; n < MAX_REVIEW_COMMENTS; n++) {
    assert.equal(store.set(reviewCommentKey("/project", String(n)), `Draft ${n}`), true);
  }
  assert.equal(store.isFull(), true);
  assert.equal(store.set(reviewCommentKey("/project", "new"), "One more"), false);
  assert.equal(store.getSnapshot()[reviewCommentKey("/project", "new")], undefined);
  assert.equal(store.getSnapshot()[reviewCommentKey("/project", "0")], "Draft 0");
  // Editing or deleting an existing draft still works, and frees a place.
  assert.equal(store.set(reviewCommentKey("/project", "0"), "Draft 0, edited"), true);
  assert.equal(store.set(reviewCommentKey("/project", "1"), ""), true);
  assert.equal(store.isFull(), false);
  assert.equal(store.set(reviewCommentKey("/project", "new"), "One more"), true);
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

test("a store with a write delay writes typing at most once per delay, and on flush", async () => {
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

test("sent drafts leave storage at once, so a quit right after sending cannot send them again", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, text: string) => { data.set(key, text); },
  };
  const sent = reviewCommentKey(turnReviewScope("conversation", "turn"), "a.ts:1");
  const kept = reviewCommentKey(turnReviewScope("conversation", "turn"), "a.ts:2");
  const store = createReviewCommentStore(storage, { writeDelayMs: 60_000 });
  store.set(sent, "Fix this");
  store.flush();
  store.set(kept, "Typed after the send started");
  // Sending clears the sent draft. No flush and no timer: the app quits now.
  store.clearSent({ [sent]: "Fix this" });
  const reopened = createReviewCommentStore(storage);
  assert.equal(reopened.getSnapshot()[sent], undefined);
  assert.equal(reopened.getSnapshot()[kept], "Typed after the send started");
  assert.deepEqual(pendingInTargetOrder(reopened.getSnapshot(), new Map([[sent, null]])), []);
  // Pruned and deleted drafts also leave storage at once.
  store.prune((key) => key === kept);
  assert.deepEqual(createReviewCommentStore(storage).getSnapshot(), {});
  store.set(sent, "Again");
  store.set(sent, "");
  assert.deepEqual(createReviewCommentStore(storage).getSnapshot(), {});
});

test("a released scope drops its cached snapshot", () => {
  const first = turnReviewScope("conversation", "first");
  const second = turnReviewScope("conversation", "second");
  const store = createReviewCommentStore(null);
  store.set(reviewCommentKey(first, "a"), "One");
  store.getScopeSnapshot(first);
  store.getScopeSnapshot(second);
  assert.equal(store.cachedScopeCount(), 2);
  store.releaseScope(second);
  assert.equal(store.cachedScopeCount(), 1);
  store.releaseScope(first);
  assert.equal(store.cachedScopeCount(), 0);
  assert.deepEqual(store.getScopeSnapshot(first), { [reviewCommentKey(first, "a")]: "One" });
});

function storedCounter(initial: number) {
  const state = { stored: initial, counts: 0 };
  return { state, countStored: async () => { state.counts += 1; return state.stored; } };
}

test("a direct or queued review that reaches the agent counts once, before the send", async () => {
  const { state, countStored } = storedCounter(1);
  const sent = await deliverTurnReview({
    countStored,
    deliver: async () => { state.stored += 1; return true; },
  });
  assert.equal(sent, true);
  assert.equal(state.counts, 1);
});

test("a direct or queued review stored before its turn failed counts as delivered", async () => {
  const { state, countStored } = storedCounter(1);
  const sent = await deliverTurnReview({
    countStored,
    // chat_send stores the message, then the provider call fails.
    deliver: async () => { state.stored += 1; return false; },
  });
  assert.equal(sent, true);
  assert.equal(state.counts, 2);
});

test("a direct or queued review that never got stored is not delivered", async () => {
  const refused = storedCounter(1);
  assert.equal(await deliverTurnReview({ countStored: refused.countStored, deliver: async () => false }), false);
  // Removed from the queue before it went out: settled false, nothing stored.
  const thrown = storedCounter(0);
  assert.equal(await deliverTurnReview({
    countStored: thrown.countStored,
    deliver: async () => { throw new Error("queue cleared"); },
  }), false);
  assert.equal(thrown.state.counts, 2);
});

test("a review whose count fails falls back to the send result", async () => {
  const failing = async () => { throw new Error("storage busy"); };
  assert.equal(await deliverTurnReview({ countStored: failing, deliver: async () => true }), true);
  assert.equal(await deliverTurnReview({ countStored: failing, deliver: async () => false }), false);
  let calls = 0;
  const failsAfter = async () => { calls += 1; if (calls > 1) throw new Error("gone"); return 0; };
  assert.equal(await deliverTurnReview({ countStored: failsAfter, deliver: async () => false }), false);
});

test("a steered review is delivered when the steer succeeds, with no count", async () => {
  assert.equal(await deliverTurnReview({ deliver: async () => true }), true);
  assert.equal(await deliverTurnReview({ deliver: async () => { throw new Error("turn ended"); } }), false);
});
