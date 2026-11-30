import assert from "node:assert/strict";
import test from "node:test";

import {
  createConversationTurnStore,
  type ConversationTurnEffects,
  type ConversationTurnStore,
} from "../src/conversationTurnStore.ts";
import { mergePersistedMessagesWithStream } from "../src/messageStream.ts";
import type {
  ChatDeltaPayload,
  StoredMessage,
  UiMessage,
} from "../src/types.ts";

// IPC contract for a stream that delivers valid deltas and then fails:
// `delta`, `delta`, then `error`. Before emitting `error` the backend stores
// exactly one assistant row with the partial text and error=true. When no
// text arrived, the stored content is the error message itself.

const conversationId = "conversation-partial-error";
const otherConversationId = "conversation-other";
const firstDelta = "Olá, ";
const secondDelta = "mundo 🧪!";
const partialText = `${firstDelta}${secondDelta}`;
const errorText =
  "invalid SSE JSON payload: EOF while parsing an object at line 1 column 1";
const question = "Diga olá";

function stored(
  id: string,
  role: StoredMessage["role"],
  content: string,
  error = false,
): StoredMessage {
  return {
    id,
    conversationId,
    role,
    content,
    createdAt: "2026-11-30T12:00:00.000Z",
    model: "gpt-5.5",
    error,
  };
}

type Harness = {
  store: ConversationTurnStore;
  push(delta: ChatDeltaPayload): void;
  messages(): UiMessage[];
  setMessages(next: UiMessage[]): void;
  chatErrors: Array<string | null>;
  runningCalls: Array<[string | null, boolean]>;
  view(conversationId: string | null): void;
};

async function createHarness(initialMessages: UiMessage[] = []) {
  let emit: ((delta: ChatDeltaPayload) => void) | null = null;
  let messages = initialMessages;
  let currentConversationId: string | null = conversationId;
  const chatErrors: Array<string | null> = [];
  const runningCalls: Array<[string | null, boolean]> = [];
  const noop = () => undefined;
  const effects: ConversationTurnEffects = {
    setMessages(updater) {
      messages = updater(messages);
    },
    openConversation: noop,
    setChatError(message) {
      chatErrors.push(message);
    },
    setBranchStatus: noop,
    setConversationRunning(id, running) {
      runningCalls.push([id, running]);
    },
    loadConversations: noop,
    refreshStatus: noop,
    refreshSavingsTotals: noop,
    loadSubagents: noop,
    loadProjects: noop,
    refreshAgentSessions: noop,
    notifyTerminal: noop,
    notifyApproval: noop,
    handleGoalSignal: noop,
    migrateConversationTurnState: noop,
    switchComposerDraft: noop,
    requestChatCancel: noop,
    requestChatCancelAndRevert: noop,
    dispatchQueuedNewThreadMessage: noop,
  };
  const store = createConversationTurnStore({
    subscribe: async (handler) => {
      emit = handler;
      return () => {
        emit = null;
      };
    },
    effects,
    context: () => ({
      currentConversationId,
      deletedConversationIds: new Set<string>(),
      navigationGeneration: 1,
      chatRequestFailedText: "Chat request failed",
      now: "2026-11-30T12:00:00.000Z",
    }),
  });
  await store.connect();
  assert.ok(emit, "the store subscribes to chat_delta");
  const harness: Harness = {
    store,
    push(delta) {
      assert.ok(emit, "the store is still subscribed");
      (emit as (delta: ChatDeltaPayload) => void)(delta);
    },
    messages: () => messages,
    setMessages(next) {
      messages = next;
    },
    chatErrors,
    runningCalls,
    view(id) {
      currentConversationId = id;
    },
  };
  return harness;
}

// Mirrors the bookkeeping App.sendMessage does before chat_send.
function beginTurn(harness: Harness, text: string) {
  harness.store.setConversationRunning(conversationId, true);
  harness.store.setStreamBuffer(conversationId, "");
  harness.setMessages([
    ...harness.messages(),
    {
      id: `local-${text}`,
      conversationId,
      role: "user",
      content: text,
      createdAt: "2026-11-30T12:00:00.000Z",
      error: false,
    },
  ]);
}

// Mirrors App.sendMessage's `finally` after chat_send settles.
function endTurn(harness: Harness) {
  harness.store.setConversationRunning(conversationId, false);
  harness.store.deleteStreamBuffer(conversationId);
}

// Mirrors App.loadMessages when a conversation is (re)opened.
function reopen(harness: Harness, rows: StoredMessage[]) {
  return mergePersistedMessagesWithStream(
    rows,
    conversationId,
    harness.store.getSnapshot().streamBuffersByConversation.get(conversationId),
  );
}

function partialErrorStream(): ChatDeltaPayload[] {
  return [
    { conversationId, kind: "delta", text: firstDelta },
    { conversationId, kind: "delta", text: secondDelta },
    { conversationId, kind: "error", text: errorText },
  ];
}

function assistants(messages: UiMessage[]) {
  return messages.filter((message) => message.role === "assistant");
}

function assertIntactUtf8(content: string) {
  assert.equal(content.includes("\uFFFD"), false, "no replacement chars");
  assert.equal(content.normalize("NFC"), content);
  assert.deepEqual(Array.from(content).slice(-2), ["🧪", "!"]);
  assert.equal(
    new TextDecoder("utf-8", { fatal: true }).decode(
      new TextEncoder().encode(content),
    ),
    content,
  );
}

test("deltas followed by an error leave one intact, finished assistant reply", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);

  harness.push(partialErrorStream()[0]);
  assert.equal(assistants(harness.messages())[0]?.content, firstDelta);
  assert.equal(assistants(harness.messages())[0]?.streaming, true);
  for (const delta of partialErrorStream().slice(1)) {
    harness.push(delta);
  }

  const messages = harness.messages();
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "assistant"],
  );
  const [assistant] = assistants(messages);
  assert.equal(assistant.content, partialText);
  assert.equal(assistant.streaming, false, "streaming is finalized");
  assertIntactUtf8(assistant.content);
  assert.deepEqual(harness.chatErrors, [errorText]);
  assert.deepEqual(harness.runningCalls, [[conversationId, false]]);
  const snapshot = harness.store.getSnapshot();
  assert.equal(snapshot.runningConversationIds.has(conversationId), false);
  assert.equal(
    snapshot.streamBuffersByConversation.get(conversationId),
    partialText,
    "the buffer holds the text in order, without duplicates",
  );
});

test("an error without text falls back to the generic failure message", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);
  harness.push({ conversationId, kind: "delta", text: partialText });
  harness.push({ conversationId, kind: "error" });

  assert.equal(assistants(harness.messages()).length, 1);
  assert.deepEqual(harness.chatErrors, ["Chat request failed"]);
});

test("reopening after the partial error shows the persisted reply exactly once", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);
  for (const delta of partialErrorStream()) {
    harness.push(delta);
  }
  const persisted = [
    stored("user-1", "user", question),
    stored("assistant-1", "assistant", partialText, true),
  ];

  // chat_send has not settled yet: the stream buffer is still populated.
  const withResidualBuffer = reopen(harness, persisted);
  endTurn(harness);
  // Normal case: chat_send rejected and the buffer was dropped.
  const withoutBuffer = reopen(harness, persisted);

  for (const merged of [withResidualBuffer, withoutBuffer]) {
    assert.deepEqual(merged, persisted);
    const replies = assistants(merged);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].content, partialText);
    assert.equal(replies[0].error, true);
    assert.equal(replies[0].streaming, undefined);
    assertIntactUtf8(replies[0].content);
  }
  assert.equal(
    harness.store.getSnapshot().streamBuffersByConversation.has(conversationId),
    false,
  );
});

test("an error that lands while another conversation is viewed reopens once", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);
  harness.push(partialErrorStream()[0]);
  harness.view(otherConversationId);
  harness.setMessages([]);
  for (const delta of partialErrorStream().slice(1)) {
    harness.push(delta);
  }

  assert.deepEqual(harness.messages(), [], "other conversation untouched");
  assert.deepEqual(harness.chatErrors, [], "no banner on another conversation");
  assert.equal(
    harness.store.getSnapshot().runningConversationIds.has(conversationId),
    false,
  );
  assert.equal(
    harness.store.getSnapshot().unviewedConversationIds.has(conversationId),
    true,
  );

  harness.view(conversationId);
  const merged = reopen(harness, [
    stored("user-1", "user", question),
    stored("assistant-1", "assistant", partialText, true),
  ]);
  assert.equal(assistants(merged).length, 1);
  assert.equal(assistants(merged)[0].content, partialText);
  assert.equal(assistants(merged)[0].error, true);
});

test("a new submission after the error streams into a separate reply", async () => {
  const persistedFirstTurn = [
    stored("user-1", "user", question),
    stored("assistant-1", "assistant", partialText, true),
  ];

  for (const startFrom of ["live", "reopened"] as const) {
    const harness = await createHarness();
    beginTurn(harness, question);
    for (const delta of partialErrorStream()) {
      harness.push(delta);
    }
    endTurn(harness);
    if (startFrom === "reopened") {
      harness.setMessages(reopen(harness, persistedFirstTurn));
    }
    const firstReply = assistants(harness.messages())[0];

    beginTurn(harness, "De novo");
    harness.push({ conversationId, kind: "delta", text: "Segunda " });
    harness.push({ conversationId, kind: "delta", text: "resposta ✅" });

    const midStream = harness.messages();
    assert.deepEqual(
      midStream.map((message) => message.role),
      ["user", "assistant", "user", "assistant"],
      startFrom,
    );
    assert.equal(midStream[1], firstReply, "the failed reply is untouched");
    assert.equal(midStream[1].content, partialText);
    assert.equal(midStream[3].content, "Segunda resposta ✅");
    assert.equal(midStream[3].streaming, true);
    assert.equal(midStream[3].error, false);

    harness.push({ conversationId, kind: "done" });
    const finished = harness.messages();
    assert.equal(assistants(finished).length, 2, startFrom);
    assert.equal(finished[1].content, partialText);
    assert.equal(finished[3].content, "Segunda resposta ✅");
    assert.equal(finished[3].streaming, false);
    assert.deepEqual(harness.chatErrors, [errorText], "no new error");

    const persistedSecondTurn = [
      ...persistedFirstTurn,
      stored("user-2", "user", "De novo"),
      stored("assistant-2", "assistant", "Segunda resposta ✅"),
    ];
    // chat_send resolved: App reloads while the buffer still exists.
    const reloaded = reopen(harness, persistedSecondTurn);
    assert.deepEqual(reloaded, persistedSecondTurn);
    assert.deepEqual(
      assistants(reloaded).map((message) => [message.content, message.error]),
      [
        [partialText, true],
        ["Segunda resposta ✅", false],
      ],
    );
  }
});

test("a second failure after the partial error does not touch the first reply", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);
  for (const delta of partialErrorStream()) {
    harness.push(delta);
  }
  endTurn(harness);
  const firstReply = assistants(harness.messages())[0];

  beginTurn(harness, "De novo");
  harness.push({ conversationId, kind: "error", text: errorText });

  const messages = harness.messages();
  assert.deepEqual(
    messages.map((message) => message.role),
    ["user", "assistant", "user"],
  );
  assert.equal(messages[1], firstReply);
  assert.equal(messages[1].content, partialText);
  assert.deepEqual(harness.chatErrors, [errorText, errorText]);
});

test("control: the same deltas ending in done produce one finished reply", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);
  const usage = {
    inputTokens: 12,
    outputTokens: 4,
    totalTokens: 16,
    cachedTokens: 0,
    reasoningTokens: 0,
  };
  harness.push({ conversationId, kind: "delta", text: firstDelta });
  harness.push({ conversationId, kind: "delta", text: secondDelta });
  harness.push({ conversationId, kind: "done", usage });

  const replies = assistants(harness.messages());
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, partialText);
  assert.equal(replies[0].streaming, false);
  assert.equal(replies[0].error, false);
  assert.deepEqual(replies[0].usage, usage);
  assertIntactUtf8(replies[0].content);
  assert.deepEqual(harness.chatErrors, []);
  assert.deepEqual(harness.runningCalls, [[conversationId, false]]);

  const persisted = [
    stored("user-1", "user", question),
    stored("assistant-1", "assistant", partialText),
  ];
  const merged = reopen(harness, persisted);
  assert.deepEqual(merged, persisted);
  assert.equal(assistants(merged).length, 1);
});

test("control: an error before any delta shows the error and reopens as one row", async () => {
  const harness = await createHarness();
  beginTurn(harness, question);
  harness.push({ conversationId, kind: "error", text: errorText });

  assert.deepEqual(
    harness.messages().map((message) => message.role),
    ["user"],
    "no empty assistant bubble is invented",
  );
  assert.deepEqual(harness.chatErrors, [errorText]);
  assert.deepEqual(harness.runningCalls, [[conversationId, false]]);
  assert.equal(
    harness.store.getSnapshot().streamBuffersByConversation.get(conversationId),
    "",
  );

  const persisted = [
    stored("user-1", "user", question),
    stored("assistant-1", "assistant", errorText, true),
  ];
  const withEmptyBuffer = reopen(harness, persisted);
  endTurn(harness);
  const withoutBuffer = reopen(harness, persisted);
  for (const merged of [withEmptyBuffer, withoutBuffer]) {
    assert.deepEqual(merged, persisted);
    const replies = assistants(merged);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].content, errorText);
    assert.equal(replies[0].error, true);
  }
});
