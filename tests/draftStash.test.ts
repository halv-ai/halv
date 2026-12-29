import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  addStashedDraft,
  DRAFT_STASH_LIMIT,
  draftStashScope,
  mentionPathsInText,
  movedReferences,
  readDraftStash,
  recoverWaitingDrafts,
  referenceScope,
  removeStashedDraft,
  waitingDraftScope,
  writeDraftStash,
} from "../src/draftStash.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

function draft(id: string, text = `text ${id}`) {
  return { id, text, mentions: [], stashedAt: 1 };
}

test("a conversation with sent messages has its own stash, a draft row uses its project's", () => {
  assert.equal(
    draftStashScope({ conversationId: "c1", draftOnly: false, projectId: 2 }),
    "conversation:c1",
  );
  // Clearing a draft row's text deletes the row: the stash stays with the project.
  assert.equal(
    draftStashScope({ conversationId: "c1", draftOnly: true, projectId: 2 }),
    "new:2",
  );
  assert.equal(
    draftStashScope({ conversationId: null, draftOnly: false, projectId: null }),
    "new:none",
  );
});

test("two drafts of a project keep their own references", () => {
  const [first, second] = [referenceScope("c1", 2), referenceScope("c2", 2)];
  const composer = referenceScope(null, 2);
  let references = new Map([[composer, ["a"]], [referenceScope(null, 3), ["c"]]]);
  references = movedReferences(references, composer, first);
  references.set(composer, ["b"]);
  references = movedReferences(references, composer, second);
  assert.deepEqual([references.get(first), references.get(second)], [["a"], ["b"]]);
  assert.equal(references.has(composer), false);
  assert.deepEqual(references.get(referenceScope(null, 3)), ["c"]);
  // The first message changes the stash of a draft, and not its references.
  assert.equal(draftStashScope({ conversationId: "c1", draftOnly: true, projectId: 2 }), composer);
  assert.equal(draftStashScope({ conversationId: "c1", draftOnly: false, projectId: 2 }), first);
});

test("a draft that loses its row adds its references to the new conversation, once each", () => {
  const references = new Map([["new:2", ["a", "b"]], ["conversation:c1", ["b", "c"]]]);
  assert.deepEqual([...movedReferences(references, "conversation:c1", "new:2")], [["new:2", ["a", "b", "c"]]]);
  assert.equal(movedReferences(references, "conversation:c2", "new:2"), references);
  assert.equal(movedReferences(references, "new:2", "new:2"), references);
});

test("the mentions of a text are its @{path} tokens, once each", () => {
  assert.deepEqual(
    mentionPathsInText("see @{src/a.ts} and @{docs/b c.md}, again @{src/a.ts} @plain"),
    ["src/a.ts", "docs/b c.md"],
  );
  assert.deepEqual(mentionPathsInText("no mentions"), []);
});

test("a stash puts the newest draft first and refuses an empty one", () => {
  const first = addStashedDraft([], draft("a"));
  assert.equal(first.ok, true);
  const second = addStashedDraft(first.list, draft("b"));
  assert.deepEqual(second.list.map((item) => item.id), ["b", "a"]);
  const empty = addStashedDraft(second.list, draft("c", "   "));
  assert.deepEqual(empty, { ok: false, reason: "empty", list: second.list });
});

test("a full stash refuses a new draft instead of dropping an old one", () => {
  let list: ReturnType<typeof readDraftStash> = [];
  for (let index = 0; index < DRAFT_STASH_LIMIT; index += 1) {
    const result = addStashedDraft(list, draft(String(index)));
    assert.equal(result.ok, true);
    list = result.list;
  }
  const refused = addStashedDraft(list, draft("extra"));
  assert.equal(refused.ok, false);
  assert.equal(refused.ok ? null : refused.reason, "full");
  assert.equal(refused.list.length, DRAFT_STASH_LIMIT);
  assert.equal(refused.list.some((item) => item.id === "extra"), false);
  assert.equal(refused.list.some((item) => item.id === "0"), true);
  // Deleting one makes room again.
  const room = addStashedDraft(removeStashedDraft(list, "5"), draft("extra"));
  assert.equal(room.ok, true);
});

test("each scope keeps its own list in storage, and an empty list removes the scope", () => {
  const storage = memoryStorage();
  writeDraftStash(storage, "conversation:c1", [draft("a")]);
  writeDraftStash(storage, "new:2", [draft("b"), draft("c")]);
  assert.deepEqual(readDraftStash(storage, "conversation:c1").map((item) => item.id), ["a"]);
  assert.deepEqual(readDraftStash(storage, "new:2").map((item) => item.id), ["b", "c"]);
  writeDraftStash(storage, "conversation:c1", []);
  assert.deepEqual(readDraftStash(storage, "conversation:c1"), []);
  assert.deepEqual(Object.keys(JSON.parse([...storage.values.values()][0]!)), ["new:2"]);
});

test("unreadable storage and malformed entries read as an empty stash", () => {
  const storage = memoryStorage();
  storage.setItem("halv.composer.draftStash.v1", "{not json");
  assert.deepEqual(readDraftStash(storage, "new:2"), []);
  storage.setItem(
    "halv.composer.draftStash.v1",
    JSON.stringify({ "new:2": [draft("ok"), { id: 3 }, null], other: "x" }),
  );
  assert.deepEqual(readDraftStash(storage, "new:2").map((item) => item.id), ["ok"]);
  assert.deepEqual(readDraftStash(storage, "other"), []);
  assert.deepEqual(readDraftStash(null, "new:2"), []);
});

test("the copies of unsaved text go to the stash of their projects after a restart, once", () => {
  const storage = memoryStorage();
  writeDraftStash(storage, "new:2", [draft("old")]);
  writeDraftStash(storage, waitingDraftScope("a", 2), [draft("typed"), draft("queued")]);
  writeDraftStash(storage, waitingDraftScope("b", null), [draft("chat")]);
  const ids = (scope: string) => readDraftStash(storage, scope).map((item) => item.id);
  assert.deepEqual(ids("new:2"), ["old"]);
  recoverWaitingDrafts(storage);
  recoverWaitingDrafts(storage);
  assert.deepEqual([ids("new:2"), ids("new:none")], [["typed", "queued", "old"], ["chat"]]);
  assert.deepEqual(ids(waitingDraftScope("a", 2)), []);
  recoverWaitingDrafts(null);
});
