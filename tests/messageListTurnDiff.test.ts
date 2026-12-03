import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { Locale } from "../src/i18n/config.ts";
import type { TurnDiffSummary } from "../src/types.ts";

type MessageListModule = typeof import("../src/components/MessageList.tsx");
type MessageListProps = Parameters<MessageListModule["MessageList"]>[0];
type I18nModule = typeof import("../src/i18n/runtime.tsx");

let server: ViteDevServer;
let messageList: MessageListModule;
let i18n: I18nModule;

before(async () => {
  server = await createServer({
    appType: "custom",
    configLoader: "runner",
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    server: { hmr: false, middlewareMode: true, watch: null },
  });
  messageList = (await server.ssrLoadModule(
    "/src/components/MessageList.tsx",
  )) as MessageListModule;
  i18n = (await server.ssrLoadModule("/src/i18n/runtime.tsx")) as I18nModule;
});

after(async () => {
  await server?.close();
});

const createdAt = "2026-09-01T12:00:00.000Z";
const internalDiff =
  "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old code\n+new code";
const externalDiff =
  "--- a/../notes.txt\n+++ b/../notes.txt\n@@ -1 +1 @@\n-old note\n+new note";
const outsideWriteNote =
  "This turn changed files outside the project. Halv cannot undo these changes.";

function renderTurnDiff(
  summaries: Partial<TurnDiffSummary>[],
  locale: Locale = "en",
) {
  const noop = () => undefined;
  const props: MessageListProps = {
    conversationId: "conversation-1",
    compaction: null,
    messages: [
      {
        id: "turn-1",
        conversationId: "conversation-1",
        role: "user",
        content: "Update the files.",
        createdAt,
        error: false,
      },
    ],
    toolCalls: [],
    subagents: [],
    taskPlan: null,
    pendingApproval: null,
    approvalDecisionPending: false,
    turnDiffs: summaries.map((overrides) => ({
      turnId: "turn-1",
      cwd: "/tmp/project",
      createdAt,
      diff: internalDiff,
      revertible: true,
      ...overrides,
    })),
    actionsDisabled: false,
    onRevertTurnDiff: noop,
    onEditMessage: noop,
    onForkMessage: noop,
    onConnectChatGpt: noop,
    onOpenSettings: noop,
    onRegenerateMessage: noop,
    onRestartProxy: noop,
    onApprovalDecision: noop,
    onSuggestion: noop,
    onInterruptSubagent: noop,
    onInterruptAllSubagents: noop,
    onSendSubagentMessage: async () => undefined,
    chatError: null,
    connectPending: false,
    restartPending: false,
    scrollToBottomSignal: 0,
    streaming: false,
    turnStartedAt: null,
    emptyState: {
      title: "",
      description: "",
      showSuggestions: false,
      showRestart: false,
    },
  };

  // Static markup does not need the transcript's client-only layout effects.
  const reportError = console.error;
  const errorMock = mock.method(console, "error", (message: unknown, ...args: unknown[]) => {
    if (
      typeof message !== "string" ||
      !message.startsWith("Warning: useLayoutEffect does nothing on the server")
    ) {
      reportError(message, ...args);
    }
  });
  try {
    return renderToStaticMarkup(
      React.createElement(
        i18n.LocaleContext.Provider,
        { value: locale },
        React.createElement(messageList.MessageList, props),
      ),
    );
  } finally {
    errorMock.mock.restore();
  }
}

test("an external turn shows the note instead of Revert and keeps its diff", () => {
  for (const revertible of [true, false]) {
    const html = renderTurnDiff([
      { diff: externalDiff, hasOutsideWorkspaceWrites: true, revertible },
    ]);
    assert.ok(html.includes(outsideWriteNote), `Missing note with revertible=${revertible}`);
    assert.doesNotMatch(html, /Revert this turn/);
    assert.match(html, /<details class="group\/turn-diff[^>]* open=""/);
    assert.ok(html.includes(`${externalDiff}</pre>`));
  }
});

test("a mixed turn shows one note and the full diff from both summaries", () => {
  const inside = { diff: internalDiff, hasOutsideWorkspaceWrites: false };
  const outside = { diff: externalDiff, hasOutsideWorkspaceWrites: true };

  for (const summaries of [[inside, outside], [outside, inside]]) {
    const html = renderTurnDiff(summaries);
    assert.equal(html.split(outsideWriteNote).length - 1, 1);
    assert.doesNotMatch(html, /Revert this turn/);
    assert.ok(html.includes(`${internalDiff}</pre>`));
    assert.ok(html.includes(`${externalDiff}</pre>`));
  }
});

test("the external write note uses the app locale", () => {
  const html = renderTurnDiff([{ hasOutsideWorkspaceWrites: true }], "pt-BR");
  assert.ok(html.includes(
    "Este turno alterou arquivos fora do projeto. O Halv não pode desfazer essas alterações.",
  ));
  assert.ok(!html.includes(outsideWriteNote));
});

test("an internal turn still shows Revert and its diff", () => {
  for (const flags of [{}, { hasOutsideWorkspaceWrites: false }]) {
    const html = renderTurnDiff([flags]);
    assert.match(html, /<button[^>]*>Revert this turn<\/button>/);
    assert.ok(html.includes(`${internalDiff}</pre>`));
    assert.ok(!html.includes(outsideWriteNote));
  }
});

test("a nonrevertible turn without external writes still shows its original reason", () => {
  const reason = "This turn cannot be reverted for snapshot safety.";
  const html = renderTurnDiff([
    { diff: `${reason}\n${internalDiff}`, revertible: false },
  ]);
  assert.ok(html.includes(`${reason}</span>`));
  assert.doesNotMatch(html, /Revert this turn/);
  assert.ok(!html.includes(outsideWriteNote));
});
