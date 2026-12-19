import assert from "node:assert/strict";
import test from "node:test";
import { createChatDispatch, recoverStoppedDraft } from "../src/chatDispatch.ts";

test("Stop during preparation releases the composer without invoking chat_send", async () => {
  const turn = createChatDispatch();
  let finish!: () => void;
  const workspace = new Promise<void>((resolve) => { finish = resolve; });
  let sends = 0;
  const result = turn.prepare(workspace).then(() => turn.dispatch(() => Promise.resolve(++sends)));
  assert.equal(turn.stop(), false);
  assert.equal(await result, undefined);
  finish();
  await workspace;
  assert.equal(sends, 0);
});

test("each Stop requests chat_cancel only while chat_send is in flight", async () => {
  const turn = createChatDispatch();
  const result = turn.dispatch(() => Promise.resolve("done"));
  assert.equal(turn.stop(), true);
  assert.equal(turn.stop(), true);
  assert.equal(await result, "done");
  assert.equal(turn.stop(), false);
});

test("a running send and repeated Stops share an id unique to that dispatch", async () => {
  const turn = createChatDispatch("reserved");
  const sent = turn.dispatch(() => Promise.resolve(turn.id));
  assert.equal(turn.conversationId, "reserved");
  assert.ok(turn.stop());
  const target = turn.id;
  assert.ok(turn.stop());
  assert.equal(await sent, target);
  assert.notEqual(createChatDispatch().id, target);
});

test("Stop releases the composer before a new draft finishes and removes only an empty draft", async () => {
  for (const retained of [null, { id: "new" }]) {
    const turn = createChatDispatch();
    let finish!: (value: { id: string }) => void;
    const draft = new Promise<{ id: string }>((resolve) => { finish = resolve; });
    const preparing = turn.prepare(draft);
    turn.stop();
    assert.equal(await preparing, undefined);
    const removed: string[] = [];
    let composer = "";
    const cleanup = recoverStoppedDraft(draft, "my prompt", {
      restore(value) { composer = value; },
      clearDraft(args) {
        assert.deepEqual(args, { conversationId: "new", draft: "" });
        return Promise.resolve(retained);
      },
      remove(id) { removed.push(id); },
    });
    assert.equal(composer, "my prompt");
    composer = "new input";
    assert.deepEqual(removed, []);
    finish({ id: "new" });
    await cleanup;
    assert.equal(composer, "new input");
    assert.deepEqual(removed, retained ? [] : ["new"]);
  }
});
