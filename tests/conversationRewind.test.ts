import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";
import { after, before, mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import {
  activeRewind,
  canRewindMessage,
  endRewind,
  rewindDiscardedCount,
  startRewind,
  type ConversationRewind,
} from "../src/conversationRewind.ts";
import type { Locale } from "../src/i18n/config.ts";
import { writeReturnedMessage } from "../src/terminalOpening.ts";

type MessageListModule = typeof import("../src/components/MessageList.tsx");
type MessageListProps = Parameters<MessageListModule["MessageList"]>[0];
type I18nModule = typeof import("../src/i18n/runtime.tsx");

const thread = [
  { id: "u1", role: "user" },
  { id: "a1", role: "assistant" },
  { id: "u2", role: "user" },
  { id: "a2", role: "assistant" },
];

function rewind(overrides: Partial<ConversationRewind> = {}): ConversationRewind {
  return {
    conversationId: "c1",
    messageId: "u2",
    restoreDraft: "half-written note",
    restoreAttachments: [],
    ...overrides,
  };
}

test("only a finished user turn can be rewound", () => {
  assert.equal(canRewindMessage({ id: "u1", role: "user" }), true);
  assert.equal(canRewindMessage({ id: "u1", role: "user", streaming: true }), false);
  assert.equal(canRewindMessage({ id: "a1", role: "assistant" }), false);
  assert.equal(canRewindMessage({ id: "s1", role: "system" }), false);
});

test("the anchor and every later message count as discarded", () => {
  assert.equal(rewindDiscardedCount(thread, "u1"), 4);
  assert.equal(rewindDiscardedCount(thread, "u2"), 2);
  assert.equal(rewindDiscardedCount(thread, "missing"), 0);
  assert.equal(rewindDiscardedCount(thread, null), 0);
});

test("a rewind is active only in its conversation while its anchor is shown", () => {
  const rewinds = startRewind(new Map(), rewind());
  assert.equal(activeRewind(rewinds, "c1", thread)?.messageId, "u2");
  assert.equal(activeRewind(rewinds, "c2", thread), null);
  assert.equal(activeRewind(rewinds, null, thread), null);
  // An Edit or a reload that removed the anchor ends the rewind's effect.
  assert.equal(activeRewind(rewinds, "c1", thread.slice(0, 2)), null);
});

test("rewinding again moves the anchor and keeps the first draft for Undo", () => {
  const first = startRewind(new Map(), rewind());
  const second = startRewind(
    first,
    rewind({ messageId: "u1", restoreDraft: "text of u2", restoreAttachments: [] }),
  );
  assert.equal(second.get("c1")?.messageId, "u1");
  assert.equal(second.get("c1")?.restoreDraft, "half-written note");
  // The earlier map is not changed.
  assert.equal(first.get("c1")?.messageId, "u2");
});

test("ending a rewind drops only that conversation", () => {
  const both = startRewind(
    startRewind(new Map(), rewind()),
    rewind({ conversationId: "c2" }),
  );
  const ended = endRewind(both, "c1");
  assert.equal(ended.has("c1"), false);
  assert.equal(ended.has("c2"), true);
  assert.equal(endRewind(ended, "c1"), ended);
});

test("restarting during rewind recovers even a draft typed just before the click", async () => {
  // Exercise the real composer and debounce handlers with an in-memory storage boundary.
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const source = [
    "setDraft", "scheduleConversationDraftSave", "flushConversationDraft",
    "handleRewindMessage", "loadTurnIntoComposer", "handleUndoRewind", "endConversationRewind",
    "forgetReturnedMessage",
  ].map((name) => {
    const start = app.search(new RegExp(String.raw`\n  (?:async )?function ${name}\(`));
    assert.notEqual(start, -1, `App defines ${name}`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 4);
  }).join("\n");
  const original = "rascunho com acentuação";
  const draftRef = { current: "" };
  const stored = { id: "c1", draft: "" };
  const noop = () => {};
  const references = { ids: ["r1"] };
  const scope = {
    activeRewind, startRewind, endRewind, canRewindMessage, messages: thread,
    currentConversationIdRef: { current: stored.id }, draftRef,
    draftsByConversationRef: { current: new Map() }, conversationRewindsRef: { current: new Map() },
    heldQueueWriter: { savingDraft: new Map() },
    draftSaveTimersRef: { current: new Map() }, draftSavePromisesRef: { current: new Map() }, unsavedDraftsRef: { current: new Set() }, uncreatedDraftsRef: { current: new Map() }, composerSendsRef: { current: new Set() }, draftClearsRef: { current: new Set() },
    conversationsRef: { current: [stored] }, window: { setTimeout, clearTimeout },
    persistConversationDraft: async (id: string, value: string) => {
      assert.equal(id, stored.id);
      stored.draft = value;
      return stored;
    },
    historyChangeIsBlocked: () => false, captureChatError: noop, setDraftState: noop,
    setConversationRewinds: noop, setDraftAttachments: noop, draftAttachments: [],
    setComposerMentionSeed: noop, setComposerFocusSignal: noop,
    showProTerminalSurface: false, writeReturnedMessage, browserStorage: () => null, terminalOpeningRef: { current: {} },
    referenceIds: references.ids,
    setReferenceIds: (ids: string[]) => { references.ids = ids; },
  };
  const handlers = compileFunction(
    `${stripTypeScriptTypes(source)}\nreturn { setDraft, handleRewindMessage, handleUndoRewind, flushConversationDraft };`,
    Object.keys(scope),
  )(...Object.values(scope));
  handlers.setDraft(original);
  handlers.handleRewindMessage({ ...thread[2], conversationId: stored.id, content: "Second prompt" });
  assert.equal(draftRef.current, "Second prompt");
  assert.deepEqual(references.ids, []);
  assert.equal(stored.draft, original);
  handlers.setDraft("Edited second prompt");
  await handlers.flushConversationDraft(stored.id);
  assert.equal(stored.draft, original, "only the stored text survives a restart");
  handlers.handleUndoRewind();
  assert.equal(draftRef.current, original);
  assert.deepEqual(references.ids, ["r1"]);
  handlers.setDraft("After Undo");
  await handlers.flushConversationDraft(stored.id);
  assert.equal(stored.draft, "After Undo");
});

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

const messages: MessageListProps["messages"] = [
  ["u1", "user", "First prompt", "2026-09-01T11:00:00.000Z"],
  ["a1", "assistant", "First reply", "2026-09-01T11:00:05.000Z"],
  ["u2", "user", "Second prompt", "2026-09-01T11:01:00.000Z"],
  ["a2", "assistant", "Second reply", "2026-09-01T11:01:05.000Z"],
].map(([id, role, content, createdAt]) => ({
  id,
  conversationId: "conversation-1",
  role: role as "user" | "assistant",
  content,
  createdAt,
  error: false,
}));

function render(overrides: Partial<MessageListProps> = {}, locale: Locale = "en") {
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
    turnDiffs: [],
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

test("each user turn offers Rewind to here when the list supports it", () => {
  const html = render({ onRewindMessage: () => undefined });
  assert.equal(html.split('data-message-action="rewind"').length - 1, 2);
  assert.match(html, /<button[^>]*data-message-action="rewind"[^>]*>Rewind to here<\/button>/);
});

test("Rewind to here is hidden where the list does not support it", () => {
  const html = render();
  assert.doesNotMatch(html, /data-message-action="rewind"/);
  assert.doesNotMatch(html, /Rewind to here/);
});

test("a rewind shows the banner and puts the anchor and later turns in an inert group", () => {
  const html = render({
    onRewindMessage: () => undefined,
    onUndoRewind: () => undefined,
    rewoundMessageId: "u2",
  });
  const banner = html.indexOf("data-rewind-banner");
  const group = html.indexOf("data-rewind-discarded");
  assert.ok(banner > 0 && group > banner);
  assert.match(html, /Sending removes 2 messages from this conversation\./);
  assert.match(html, /Project files are not changed\./);
  assert.match(html, /<button[^>]*data-rewind-undo=""[^>]*>Undo rewind<\/button>/);
  assert.match(html, /<div[^>]*data-rewind-discarded=""[^>]*inert=""/);
  const discarded = html.slice(group);
  const kept = html.slice(0, banner);
  for (const text of ["First prompt", "First reply"]) {
    assert.ok(kept.includes(text), `${text} should stay before the banner`);
  }
  for (const text of ["Second prompt", "Second reply"]) {
    assert.ok(discarded.includes(text), `${text} should be discarded`);
  }
});

test("a rewind whose anchor is gone renders the thread as usual", () => {
  const html = render({
    onRewindMessage: () => undefined,
    rewoundMessageId: "removed",
  });
  assert.doesNotMatch(html, /data-rewind-banner|data-rewind-discarded/);
});

test("the rewind banner uses the app locale", () => {
  const html = render(
    { onRewindMessage: () => undefined, onUndoRewind: () => undefined, rewoundMessageId: "a2" },
    "pt-BR",
  );
  assert.doesNotMatch(html, /Sending removes 1 message/);
  assert.doesNotMatch(html, />Undo rewind</);
});
