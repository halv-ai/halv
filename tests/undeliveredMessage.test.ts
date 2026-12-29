import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { compileFunction } from "node:vm";
import { terminalLeftMessage } from "../src/terminalOpening.ts";
import type { TerminalOpeningState } from "../src/terminalOpening.ts";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const start = app.indexOf("\n  function hasUndeliveredMessage(");
assert.notEqual(start, -1, "App defines hasUndeliveredMessage");
const source = stripTypeScriptTypes(app.slice(start, app.indexOf("\n  }\n", start) + 4));

type Left = { text?: string; images?: number; queuedFor?: string };

function hasUndeliveredMessage(opening: TerminalOpeningState | undefined, { text, images = 0, queuedFor }: Left) {
  const scope = {
    terminalLeftMessage,
    terminalOpeningRef: { current: { a: opening } },
    draftsByConversationRef: { current: new Map([["a", text]]) },
    draftAttachmentsByConversationRef: { current: new Map([["a", Array.from({ length: images })]]) },
    queuedRef: { current: queuedFor ? [{ conversationId: queuedFor }] : [] },
  };
  const build = compileFunction(`${source}\nreturn hasUndeliveredMessage;`, Object.keys(scope)) as
    (...values: unknown[]) => (conversationId: string) => boolean;
  return build(...Object.values(scope))("a");
}

const FAILED: TerminalOpeningState = { phase: "error", message: "The agent terminal exited while opening." };
const LEFT: Record<string, Left> = {
  text: { text: "Check the release notes" },
  "an image": { images: 1 },
  "a queued message": { queuedFor: "a" },
};

for (const [name, left] of Object.entries(LEFT)) {
  test(`${name} waits only when the terminal did not take the message`, () => {
    assert.equal(hasUndeliveredMessage(FAILED, left), true);
    assert.equal(hasUndeliveredMessage({ phase: "returned" }, left), true);
    assert.equal(hasUndeliveredMessage({ phase: "attached" }, left), false);
    assert.equal(hasUndeliveredMessage(undefined, left), false);
  });
}

test("a failed terminal with nothing left has no message that waits", () => {
  assert.equal(hasUndeliveredMessage(FAILED, {}), false);
  assert.equal(hasUndeliveredMessage(FAILED, { text: " \n" }), false);
  assert.equal(hasUndeliveredMessage(FAILED, { queuedFor: "b" }), false);
});
