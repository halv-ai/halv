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

const defaultMessages: MessageListProps["messages"] = [
  {
    id: "turn-1",
    conversationId: "conversation-1",
    role: "user",
    content: "Update the files.",
    createdAt,
    error: false,
  },
];

function renderTurnDiff(
  summaries: Partial<TurnDiffSummary>[],
  locale: Locale = "en",
  messages: MessageListProps["messages"] = defaultMessages,
  overrides: Partial<MessageListProps> = {},
) {
  const noop = () => undefined;
  const props: MessageListProps = {
    conversationId: "conversation-1",
    compaction: null,
    messages,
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
    onSendTurnReview: async () => true,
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
    ...overrides,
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
    assert.match(html.replace(/<[^>]+>/g, ""), /old note.*new note/s);
  }
});

test("a mixed turn shows one note and the full diff from both summaries", () => {
  const inside = { diff: internalDiff, hasOutsideWorkspaceWrites: false };
  const outside = { diff: externalDiff, hasOutsideWorkspaceWrites: true };

  for (const summaries of [[inside, outside], [outside, inside]]) {
    const html = renderTurnDiff(summaries);
    assert.equal(html.split(outsideWriteNote).length - 1, 1);
    assert.doesNotMatch(html, /Revert this turn/);
    assert.match(html.replace(/<[^>]+>/g, ""), /old code.*new code/s);
    assert.match(html.replace(/<[^>]+>/g, ""), /old note.*new note/s);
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
    assert.match(html.replace(/<[^>]+>/g, ""), /old code.*new code/s);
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

test("a retry shows its own diff with the user message after the stream", () => {
  // Send wrote retry.ts and failed; Retry kept the user message and its diff
  // has the ID of the reply. Both cards stay, in order, before the reply.
  const messages: MessageListProps["messages"] = [
    {
      id: "control",
      conversationId: "conversation-1",
      role: "user",
      content: "QA_CONTROL change control.ts",
      createdAt: "2026-09-01T11:00:00.000Z",
      error: false,
    },
    {
      id: "control-reply",
      conversationId: "conversation-1",
      role: "assistant",
      content: "Control done.",
      createdAt: "2026-09-01T11:00:05.000Z",
      error: false,
    },
    {
      id: "retry-user",
      conversationId: "conversation-1",
      role: "user",
      content: "QA_RETRY change retry.ts",
      createdAt,
      error: false,
    },
    {
      id: "retry-reply",
      conversationId: "conversation-1",
      role: "assistant",
      content: "QA finished retry successfully.",
      createdAt: "2026-09-01T12:01:00.000Z",
      error: false,
    },
  ];
  const html = renderTurnDiff(
    [
      {
        turnId: "control",
        anchorMessageId: "control",
        createdAt: "2026-09-01T11:00:01.000Z",
        diff: "--- a/src/control.ts\n+++ b/src/control.ts\n@@ -1 +1 @@\n-CONTROL_BASE\n+CONTROL_DONE",
      },
      {
        turnId: "retry-user",
        anchorMessageId: "retry-user",
        createdAt: "2026-09-01T12:00:01.000Z",
        diff: "--- a/src/retry.ts\n+++ b/src/retry.ts\n@@ -1 +1 @@\n-RETRY_BASE\n+RETRY_FAILED",
      },
      {
        turnId: "retry-reply",
        anchorMessageId: "retry-user",
        createdAt: "2026-09-01T12:00:30.000Z",
        diff: "--- a/src/retry.ts\n+++ b/src/retry.ts\n@@ -1 +1 @@\n-RETRY_FAILED\n+RETRY_DONE",
      },
    ],
    "en",
    messages,
  );
  const position = (marker: string) => {
    const index = html.indexOf(marker);
    assert.ok(index >= 0, `Missing ${marker}`);
    return index;
  };
  assert.equal(html.match(/<button[^>]*>Revert this turn<\/button>/g)?.length, 3);
  assert.ok(position('data-turn-diff-id="control"') < position("Control done."));
  assert.ok(position("Control done.") < position("QA_RETRY change retry.ts"));
  assert.ok(
    position("QA_RETRY change retry.ts") < position('data-turn-diff-id="retry-user"'),
  );
  assert.ok(
    position('data-turn-diff-id="retry-user"') <
      position('data-turn-diff-id="retry-reply"'),
  );
  assert.ok(
    position('data-turn-diff-id="retry-reply"') <
      position("QA finished retry successfully."),
  );
  assert.ok(html.includes("RETRY_DONE"));
});

const reply: MessageListProps["messages"][number] = {
  ...defaultMessages[0],
  id: "reply-1",
  role: "assistant",
  model: "gpt-5.6-terra",
  content: "Updated the files.",
};

function renderChatTurns(
  messages: MessageListProps["messages"],
  overrides: Partial<MessageListProps> = {},
) {
  return renderTurnDiff([], "en", messages, { showTurnGutter: true, ...overrides });
}

test("only opt-in transcripts show a turn gutter with per-message metadata", () => {
  const messages = [...defaultMessages, reply];
  const html = renderChatTurns(messages, { effortByMessageId: new Map([[reply.id, "medium"]]) });
  assert.match(html, /class="chat-turn-gutter"[^>]*>.*?>You</);
  assert.match(html, /<time dateTime="2026-09-01T12:00:00.000Z"/);
  assert.match(html, /data-agent-kind="codex"/);
  assert.match(html, /<code[^>]*>gpt-5.6-terra<\/code>/);
  assert.ok(html.includes("medium · "));
  assert.doesNotMatch(renderTurnDiff([], "en", messages), /chat-turn-gutter/);
});

test("the gutter shows the existing receipt text for a measured reply", () => {
  const html = renderChatTurns([{
    ...reply,
    tokensSaved: 1250,
    savingsUsd: 0.02,
    savingsSource: "measured",
    pricingSource: "model_table",
    usdMethod: "effective_rate",
  }]);
  assert.ok(html.includes("↓ $0.02 saved · 1.3K tokens kept out"));
  assert.match(html, /class="chat-turn-receipt"[^>]*>.*?>measured</);
});

test("the gutter preserves measured Headroom receipts without an agent usage row", () => {
  const html = renderChatTurns([{
    ...reply,
    inputTokens: 800,
    tokensSaved: 200,
    savingsUsd: 0.02,
    pricingSource: "model_table",
    usdMethod: "effective_rate",
  }]);
  assert.ok(html.includes("↓ $0.02 saved · 200 tokens kept out"));
  assert.match(html, /class="chat-turn-receipt"[^>]*>.*?>measured</);
});

test("the gutter does not turn usage, estimates, or streaming data into a receipt", () => {
  for (const message of [
    { ...reply, savingsSource: "usage" as const, inputTokens: 120, outputTokens: 30 },
    {
      ...reply,
      tokensSaved: 50,
      cruxTokensSaved: 50,
      cruxIncludedInTotal: true,
      savingsUsd: 0.01,
      pricingSource: "model_table" as const,
      usdMethod: "input_once",
    },
    { ...reply, savingsSource: "measured" as const, tokensSaved: 30, streaming: true },
  ]) {
    const html = renderChatTurns([message], { sessionBacked: true });
    assert.doesNotMatch(html, /chat-turn-receipt|↓/);
  }
});

test("closed turn menus add one keyboard stop per turn without hiding message links", () => {
  const html = renderChatTurns([
    ...defaultMessages,
    { ...reply, content: "See [docs](https://example.com)." },
  ]);
  assert.equal(html.match(/<button[^>]*aria-haspopup="menu"[^>]*>/g)?.length, 2);
  assert.equal(html.match(/<button\b/g)?.length, 2);
  assert.doesNotMatch(html, /tabindex="-1"/i);
  assert.match(html, /<a href="https:\/\/example.com"[^>]*>docs<\/a>/);
});

test("a turn without review drafts keeps each file as one pre until review starts", () => {
  // A long conversation can hold tens of thousands of diff lines; one
  // element per line made typing in the composer slow.
  const html = renderTurnDiff([{}]);
  // One element per run of changed lines, with the whole text in order.
  const pre = /<pre class="diff-runs[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? "";
  const runs = [...pre.matchAll(/<span class="diff-run-([a-z]+)">([^<]*)<\/span>/g)];
  assert.equal(runs.map((run) => run[2]).join("\n"), internalDiff);
  assert.ok(runs.length < internalDiff.split("\n").length);
  assert.doesNotMatch(html, /class="diff-line /);
  assert.match(html, /<button[^>]*>Comment on lines<\/button>/);
  assert.doesNotMatch(html, /Send review/);
});

test("a turn has a total only when Halv knows the changed lines of all its files", () => {
  const changed =
    "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n same\n-old\n+new\n";
  const omitted =
    "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\nHalv omitted a binary or oversized file diff.\n";
  const labels = (diff: string) => renderTurnDiff([{ diff }]).match(/data-diff-counts/g)?.length ?? 0;

  assert.equal(labels(changed), 2, "the turn and its file");
  assert.equal(labels(changed + omitted), 1, "only the known file");
  assert.equal(labels(internalDiff), 0, "a turn of an earlier version");
});
