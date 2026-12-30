import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { compileFunction } from "node:vm";
import { referencedText } from "../src/conversationMentions.ts";
import { referenceScope } from "../src/draftStash.ts";
import { holdForSend } from "../src/sendReceipt.ts";

// A steer ends after the user opens another conversation. These tests run the App handlers without a WebView.
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const SENT = "Use the smaller model";

function source(name: string) {
  const start = app.search(new RegExp(`\\n  (?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, `App defines ${name}`);
  return app.slice(start, app.indexOf("\n  }\n", start) + 4);
}

function steerSource() {
  const from = "          onSteer={";
  const start = app.indexOf(from);
  assert.notEqual(start, -1, "App gives the composer its steer handler");
  return app.slice(start + from.length, app.indexOf("\n          }}", start) + 12);
}

type Handlers = {
  steer: (text: string, paths: string[], draft: string) => Promise<void>;
  setDraft: (text: string) => void;
  switchComposerDraft: (id: string | null) => void;
};

/** Conversation "a" is open and answers. Its steer waits for `deliver` or `refuse`. */
function openConversationA({ tabs = false } = {}) {
  let deliver = () => {};
  let refuse = (_error: Error) => {};
  const answer = new Promise<void>((resolve, reject) => { deliver = resolve; refuse = reject; });
  const steers: { conversationId: string; text: string }[] = [];
  const saves: [id: string, text: string][] = [];
  const references = new Map<string, string[]>([
    [referenceScope("a", null), ["old"]],
    [referenceScope("b", null), ["old", "kept"]],
  ]);
  // React shows a state change in a later task, unless flushSync asks for it now.
  const field = { text: "", shown: "" };
  const render = () => { field.shown = field.text; };
  const noOp = () => {};
  const scope = {
    holdForSend, referencedText, referenceScope,
    currentConversationId: "a", currentConversationIdRef: { current: "a" as string | null },
    composerDraftOwnerRef: { current: "a" as string | null },
    featureFlagStore: { getSnapshot: () => ({ workspaceTabs: tabs }) },
    draftRef: { current: "" }, draftAttachmentsRef: { current: [] },
    draftsByConversationRef: { current: new Map<string, string>([["b", ""]]) },
    draftAttachmentsByConversationRef: { current: new Map() },
    deletedConversationIdsRef: { current: new Set<string>() },
    conversationsRef: { current: [] }, conversationRewindsRef: { current: new Map() }, activeRewind: () => null, messages: [],
    heldQueueWriter: { savingDraft: new Map<string, { edited: boolean; submitted: string }>() },
    showProTerminalSurface: false, forgetReturnedMessage: noOp, setDraftSaveFailed: noOp, setDraftAttachmentsState: noOp,
    setDraftState: (text: string) => { field.text = text; },
    flushSync: (update: () => void) => { update(); render(); },
    scheduleConversationDraftSave: (id: string, text: string) => { saves.push([id, text]); },
    references: [], referenceIds: ["old"],
    setReferenceIds: (change: (current: string[]) => string[], key: string) => {
      references.set(key, change(references.get(key) ?? []));
    },
    captureChatError: () => noOp, errorMessage: String, t: (text: string) => text,
    conversationTargetForNewInput: () => scope.currentConversationIdRef.current,
    loadReferenceContext: () => Promise.resolve("context"), projectIdForQueuedTarget: () => null,
    ipc: { chat: { steer: (request: { conversationId: string; text: string }) => { steers.push(request); return answer; } } },
    setMessages: noOp, setTranscriptScrollSignal: noOp,
  };
  const names = ["setDraft", "keepDraftText", "removeSentText", "switchComposerDraft", "handleSteerMessage"];
  const body = stripTypeScriptTypes(`${names.map(source).join("\n")}\nconst steer = ${steerSource()};`);
  const build = compileFunction(`${body}\nreturn { steer, setDraft, switchComposerDraft };`, Object.keys(scope)) as
    (...args: unknown[]) => Handlers;
  const handlers = build(...Object.values(scope));
  const show = (id: string | null) => {
    handlers.switchComposerDraft(id);
    scope.currentConversationIdRef.current = id;
    render();
  };
  /** A key adds to the text that the field shows. */
  const type = (keys: string) => {
    handlers.setDraft(field.shown + keys);
    render();
  };
  type(SENT);
  const done = handlers.steer(SENT, [], SENT).then(() => null, (error: Error) => error);
  return {
    ...handlers, scope, steers, saves, references, field, show, type, done, refuse,
    deliver: async () => { await setImmediate(); deliver(); return done; },
  };
}

for (const tabs of [false, true]) {
  const layout = tabs ? "with workspace tabs" : "without workspace tabs";
  // The second draft starts with the sent text, so only its conversation tells the two apart.
  for (const other of ["", "Another draft", `${SENT}, also here`]) {
    test(`a steer that ends in another conversation empties only its own draft (${layout}, ${other || "empty"})`, async () => {
      const chat = openConversationA({ tabs });
      chat.show("b");
      if (other) chat.setDraft(other);
      assert.equal(await chat.deliver(), null);
      assert.equal(chat.field.text, other);
      assert.equal(chat.scope.draftsByConversationRef.current.get("b") ?? "", other);
      assert.deepEqual(chat.saves.at(-1), ["a", ""], "the saved draft is empty too");
      assert.deepEqual(chat.references.get(referenceScope("a", null)), []);
      assert.deepEqual(chat.references.get(referenceScope("b", null)), ["old", "kept"]);
      chat.show("a");
      assert.equal(chat.field.text, "");
      assert.deepEqual(chat.steers.map(({ conversationId, text }) => [conversationId, text]), [["a", SENT]]);
    });
  }

  test(`a steer that ends in a new conversation empties its own draft (${layout})`, async () => {
    const chat = openConversationA({ tabs });
    chat.show(null);
    assert.equal(await chat.deliver(), null);
    assert.equal(chat.field.text, "");
    chat.show("a");
    assert.equal(chat.field.text, "");
  });

  for (const leaves of [false, true]) {
    test(`text typed after a steer stays when the user ${leaves ? "opens another conversation" : "stays"} (${layout})`, async () => {
      const chat = openConversationA({ tabs });
      chat.setDraft(`${SENT} and wait`);
      if (leaves) chat.show("b");
      assert.equal(await chat.deliver(), null);
      if (leaves) chat.show("a");
      assert.equal(chat.field.text, " and wait");
      assert.deepEqual(chat.saves.at(-1), ["a", " and wait"]);
    });
  }

  test(`a refused steer keeps its text after a change of conversation (${layout})`, async () => {
    const chat = openConversationA({ tabs });
    chat.show("b");
    await setImmediate();
    chat.refuse(new Error("database is locked"));
    assert.match(String(await chat.done), /database is locked/);
    assert.deepEqual(chat.saves, [["a", SENT]]);
    assert.deepEqual(chat.references.get(referenceScope("a", null)), ["old"]);
    chat.show("a");
    assert.equal(chat.field.text, SENT);
  });
}

for (const before of ["", " and"]) {
  test(`a key typed before React renders again does not bring the sent text back (${before ? "typing" : "idle"} during the steer)`, async () => {
    const chat = openConversationA();
    if (before) chat.type(before);
    assert.equal(await chat.deliver(), null);
    chat.type(" wait");
    assert.equal(chat.field.text, `${before} wait`);
    assert.deepEqual(chat.saves.at(-1), ["a", `${before} wait`]);
  });
}

test("a steer that ends before the composer follows the new tab does not bring its text back", async () => {
  const chat = openConversationA({ tabs: true });
  chat.scope.currentConversationIdRef.current = "b";
  assert.equal(await chat.deliver(), null);
  chat.switchComposerDraft("b");
  chat.show("a");
  assert.equal(chat.field.text, "");
});

test("a steer keeps a text that the user replaced and a reference that the user added", async () => {
  const chat = openConversationA();
  chat.setDraft("Something else");
  chat.references.set(referenceScope("a", null), ["old", "new"]);
  assert.equal(await chat.deliver(), null);
  assert.equal(chat.field.text, "Something else");
  assert.deepEqual(chat.references.get(referenceScope("a", null)), ["new"]);
});

test("a steer of a deleted conversation saves no draft", async () => {
  const chat = openConversationA();
  chat.show("b");
  chat.scope.deletedConversationIdsRef.current.add("a");
  const saved = chat.saves.length;
  assert.equal(await chat.deliver(), null);
  assert.equal(chat.saves.length, saved);
});
