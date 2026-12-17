import assert from "node:assert/strict";
import test from "node:test";
import { conversationContext, mentionCandidates, mentionTokenAt, referencedText, textWithoutReferences, transcript } from "../src/conversationMentions.ts";

const row = {
  id: "one", title: "API Design", projectId: 1, draftOnly: false,
  archivedAt: null, updatedAt: "2026-01-01",
};

test("mentions search recent titles in this project and exclude current, archived, draft and selected rows", () => {
  const rows = [
    row,
    { ...row, id: "other", projectId: 2 },
    { ...row, id: "self" },
    { ...row, id: "draft", draftOnly: true },
    { ...row, id: "archive", archivedAt: 1 },
    { ...row, id: "two", title: "New API", updatedAt: "2026-02-01" },
  ];
  assert.deepEqual(mentionCandidates(rows, 1, "self", "api").map(r => r.id), ["two", "one"]);
  assert.deepEqual(mentionCandidates(rows, 1, "self", "DESIGN"), [row]);
  assert.deepEqual(mentionCandidates(rows, 1, "self", "", ["two"]), [row]);
  assert.deepEqual(mentionCandidates(rows, null, null, ""), []);
});

test("a space after the term ends the search, and the next word continues it", () => {
  const token = (draft: string) => mentionTokenAt(draft, draft.length);
  assert.equal(token("ask @api")?.query, "api");
  assert.equal(token("ask @api "), null);
  assert.equal(token("@api  "), null);
  assert.deepEqual(mentionCandidates([row], 1, null, token("@api d")!.query), [row]);
  assert.deepEqual(mentionCandidates([row], 1, null, token("@api design")!.query), [row]);
});

const turns = [
  { role: "system", content: "hidden", error: false },
  { role: "user", content: "question", error: false },
  { role: "assistant", content: "failed", error: true },
  { role: "assistant", content: "answer", error: false },
] as const;

test("transcript includes only successful dialogue, in order", () => {
  const expected = "user: question\nassistant: answer";
  assert.equal(transcript(turns, expected.length), expected);
});

test("truncation marks omitted history and keeps the most recent content", () => {
  const recent = transcript([{ ...turns[1], content: "old".repeat(100) }, ...turns], 65);
  assert.ok(recent.length <= 65);
  assert.match(recent, /truncated/);
  const unicode = transcript([{ ...turns[1], content: "🌕".repeat(40) }], 51);
  assert.match(unicode, /user: 🌕+$/u);
  assert.ok(unicode.length <= 51);
  assert.ok(recent.endsWith("user: question\nassistant: answer"));
  assert.ok(transcript([{ ...turns[1], content: "a".repeat(500) + "end" }], 60).endsWith("end"));
});

test("visible references stay separate from the shared agent context budget", () => {
  const sources = ["Design", "Release"].map(title => ({
    title, messages: [{ ...turns[1], content: "x".repeat(40000) + title + " end" }],
  }));
  assert.equal(referencedText(" Compare ", sources), "Compare\n@Design\n@Release");
  assert.equal(referencedText("", [row]), "@API Design");
  assert.equal(textWithoutReferences(referencedText(" Compare ", sources), sources), "Compare");
  assert.equal(textWithoutReferences(referencedText("", [row]), [row]), "");
  assert.equal(textWithoutReferences("Compare", []), "Compare");
  // Only the titles that Halv added go away.
  assert.equal(textWithoutReferences("Ask @API Design", [row]), "Ask @API Design");
  assert.equal(conversationContext([]), undefined);
  for (const budget of [100, 8000]) {
    const context = conversationContext(sources, budget)!;
    assert.ok(context.length <= budget * 4);
    assert.match(context, /Design end/);
    assert.match(context, /Release end/);
    assert.match(context, /truncated/);
  }
});

test("mention queries follow the caret, including spaces, and ignore email and file chips", () => {
  assert.equal(mentionTokenAt("@", 1)?.query, "");
  assert.deepEqual(mentionTokenAt("See @API De later", 11), {
    start: 4, end: 11, query: "API De", key: "4:API De",
  });
  assert.equal(mentionTokenAt("x@host", 6), null);
  assert.equal(mentionTokenAt("@{file} ", 8), null);
  assert.equal(mentionTokenAt("@API\nnext", 9), null);
});
