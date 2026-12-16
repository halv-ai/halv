import assert from "node:assert/strict";
import { test } from "node:test";
import { promptHistory, stepPromptRecall } from "../src/promptHistory.ts";

const entries = promptHistory([
  { role: "user", content: "First" },
  { role: "assistant", content: "Reply" },
  { role: "user", content: " Second \n", mentions: ["src/a.ts"] },
  { role: "user", content: "Second" },
  { role: "user", content: "  " },
  { role: "user", content: "Third", mentions: null },
]);

test("the prompt history has the user's texts without blanks or repeats in a row", () => {
  assert.deepEqual(entries, [
    { text: "First", mentions: [] },
    { text: "Second", mentions: ["src/a.ts"] },
    { text: "Third", mentions: [] },
  ]);
});

test("a message without a mentions field gets its files from the text", () => {
  const text = "Check @{src/lib.rs} and @{docs/a b.md} later";
  const expected = ["src/lib.rs", "docs/a b.md"];
  const history = promptHistory([{ role: "user", content: text }]);
  assert.deepEqual(history, [{ text, mentions: expected }]);
  assert.deepEqual(stepPromptRecall(history, null, "", "older")!.entry.mentions, expected);
  assert.deepEqual(promptHistory([{ role: "user", content: text, mentions: null }]), history);
});

test("the arrows walk to the oldest text and back to an empty draft", () => {
  const third = stepPromptRecall(entries, null, "", "older")!;
  assert.deepEqual(third, { recall: { index: 2, text: "Third" }, entry: entries[2] });
  const second = stepPromptRecall(entries, third.recall, "Third", "older")!;
  assert.equal(second.entry.text, "Second");
  const first = stepPromptRecall(entries, second.recall, "Second", "older")!;
  assert.equal(first.entry.text, "First");
  assert.equal(stepPromptRecall(entries, first.recall, "First", "older"), null);
  assert.equal(stepPromptRecall(entries, first.recall, "First", "newer")!.entry.text, "Second");
  assert.deepEqual(stepPromptRecall(entries, third.recall, "Third", "newer"), {
    recall: null,
    entry: { text: "", mentions: [] },
  });
});

test("an arrow never replaces text that the user wrote", () => {
  const recall = { index: 2, text: "Third" };
  assert.equal(stepPromptRecall(entries, null, "My draft", "older"), null);
  assert.equal(stepPromptRecall(entries, recall, "Third, but longer", "older"), null);
  assert.equal(stepPromptRecall(entries, null, "", "newer"), null);
  assert.equal(stepPromptRecall([], null, "", "older"), null);
});

test("a recalled text keeps its place when the history changes", () => {
  const recall = { index: 2, text: "Third" };
  assert.equal(stepPromptRecall(entries.slice(1), recall, "Third", "older")!.entry.text, "Second");
  assert.equal(stepPromptRecall(entries.slice(0, 2), recall, "Third", "older"), null);
});
