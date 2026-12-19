import assert from "node:assert/strict";
import test from "node:test";
import { createChatDispatch } from "../src/chatDispatch.ts";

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
