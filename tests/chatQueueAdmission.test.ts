import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { compileFunction } from "node:vm";
import { conversationSendRoute } from "../src/conversationTurnRouting.ts";
import { withMessageAfterFailedFirst } from "../src/heldQueue.ts";
import { requestProjectIdForInput } from "../src/shell.ts";
import type { QueuedMessage } from "../src/types.ts";

const NEW_THREAD = "new-thread";
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replaceAll("\r\n", "\n");

function queueItem(conversationId: string | null, id = `item:${conversationId}`): QueuedMessage {
  return {
    id, conversationId, text: `  Fixture text for ${id}  `, origin: "goal",
    mentions: ["fixture.ts"],
    attachments: [{ id: "fixture-image", name: "fixture.png", mediaType: "image/png", sizeBytes: 1, data: "AA==" }],
    pinnedProjectId: null, pinnedWorkspaceId: "fixture-workspace",
  };
}

// Exercise the App's drain and send preflight together. The synthetic sink
// replaces all turn execution (including terminal creation and chat IPC).
function queueFixture(items: QueuedMessage[], liveProjectId = 1) {
  const source = (name: string) => {
    const start = app.search(new RegExp(`\\n  (?:async )?function ${name}\\(`));
    assert.notEqual(start, -1, `App defines ${name}`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 4);
  };
  const send = source("sendMessage");
  const execution = send.indexOf("    const requestSessionMode = ");
  assert.notEqual(execution, -1, "App has a turn execution boundary");
  const queuedRef = { current: items };
  const sendMessageRef = { current: (..._args: unknown[]): Promise<void> => { throw new Error("No send handler"); } };
  const started: unknown[][] = [];
  const queuedReviewResults = { current: new Map<string, (sent: boolean) => void>() };
  const composer: unknown[] = [];
  const delivery = { result: undefined as Promise<boolean> | undefined };
  const notices: string[] = [];
  const referenceProjects: (number | null)[] = [];
  const held = new Set<string | null>();
  const heldQueueStateRef = { current: { held: new Set<string>(), saved: new Map<string, string>() } };
  const running = new Set<string>();
  const replaying = { current: new Set<string>() };
  const reattachedHandoffs = { current: new Set<string>() };
  const liveHandoffs = new Set<string | null>();
  const reverting = new Set<string | null>();
  const flushes: string[] = [];
  const gates = new Map<string, Promise<unknown>>();
  const flush = (id: string) => {
    const gate = Promise.withResolvers<void>();
    gates.set(id, gate.promise);
    return gate;
  };
  const noOp = () => {};
  const flags = { agentChat: false };
  const composerDrafts = new Map<string, string>([["a", "Typed text"]]);
  const clearedComposers: (string | null)[] = [];
  let queuedIds = 0;
  const scope = {
    NEW_THREAD, queuedRef, sendMessageRef, held, replaying, reattachedHandoffs,
    draftsByConversationRef: { current: composerDrafts },
    clearComposerDraftLocally: (id: string | null) => { clearedComposers.push(id); },
    setReferenceIds: noOp,
    queuedMessageId: () => `queued-${++queuedIds}`,
    setQueueHeld: (id: string, next: boolean) => {
      if (next) heldQueueStateRef.current.held.add(id);
      else heldQueueStateRef.current.held.delete(id);
    },
    queuedAdmissionsRef: { current: new Map() },
    heldQueueStateRef, withMessageAfterFailedFirst,
    queuedReviewResults,
    setQueuedMessages: noOp,
    saveHeldQueues: noOp,
    loadTurnIntoComposer: (message: unknown) => { composer.push(message); },
    projectIdForQueuedTarget: () => liveProjectId,
    loadReferenceContext: (_ids: string[], projectId: number | null) => {
      referenceProjects.push(projectId);
      return Promise.resolve("Fixture context");
    },
    conversationTurnKey: (id: string | null) => id ?? NEW_THREAD,
    conversationTurnStore: { getSnapshot: () => ({ runningConversationIds: running }) },
    conversationTurnState: (id: string | null) => ({ cancelAndRevertPending: reverting.has(id) }),
    liveHandoffStopFor: (id: string | null) => liveHandoffs.has(id), conversationSendRoute,
    chatRouteIsHeld: (id: string | null) => held.has(id),
    conversationTargetForNewInput: () => "a", currentChatVisit: () => 0,
    publishChatError: (_visit: number, message: string) => { notices.push(message); },
    flushConversationDraft: async (id: string) => { flushes.push(id); await gates.get(id); return null; },
    enqueueMessage: () => assert.fail("a queued item must not be enqueued again"),
    clearTurnStop: noOp, turnStopsRef: { current: new Map() }, navigationGenerationRef: { current: 0 },
    conversationsRef: { current: ["a", "b", "c"].map((id) => ({ id, projectId: 1, messageCount: 0, workflowMode: "build" })) },
    currentConversationIdRef: { current: "a" }, selectedProjectId: liveProjectId,
    requestProjectIdForInput,
    requestSettingsForConversation: () => ({ model: "fixture", agentBackend: "claude_session" }),
    selectedModelRef: { current: "fixture" }, selectedEffortRef: { current: "low" },
    modelsRef: { current: [] }, requestModelForChatModel: () => "fixture",
    modeForConversationSelection: () => "chat", modeForComposerDraft: () => "chat", draftAgentMode: false,
    textDraftRef: { current: "" }, agentBackendForModel: () => null,
    conversationAccountOverride: () => null, conversationAccountOverridesRef: { current: new Map() },
    draftCredentialProfileId: null, draftFastMode: false, draftWorkflowMode: "build", draftApprovalPolicy: null,
    resolveInputRoute: () => ({ kind: "chat" }),
    featureFlagStore: { getSnapshot: () => flags }, autoContinueSetting: { getSnapshot: () => ({ enabled: true }) },
    walletStore: { getSnapshot: () => ({ state: null }) }, usageLimitMemory: { isLimited: () => true },
    automaticTargets: () => [],
    t: (text: string) => text,
    submit: (...args: unknown[]) => {
      started.push(args);
      return delivery.result;
    },
  };
  const handlers = compileFunction(`${stripTypeScriptTypes([
    "replaceQueuedMessages", "handleRemoveQueued", "handleEditQueued", "queuedMessageTarget", "chatSendIsHandoffBlocked", "chatSendIsPending",
    "findQueuedMessage", "dispatchQueuedMessage", "dispatchQueuedNewThreadMessage", "dispatchNextQueuedMessage",
  ].map(source).concat(`${send.slice(0, execution)}    return submit(startingConversationId, trimmedText, options);\n  }`).join("\n"))}
    sendMessageRef.current = sendMessage;
    return { sendMessage, dispatchNextQueuedMessage, dispatchQueuedNewThreadMessage, handleRemoveQueued, handleEditQueued };
  `, Object.keys(scope))(...Object.values(scope)) as {
    sendMessage: (text: string, id: string | null, options?: object) => Promise<unknown>;
    dispatchNextQueuedMessage: (id: string | null) => boolean;
    dispatchQueuedNewThreadMessage: () => boolean;
    handleRemoveQueued: (id: string) => void;
    handleEditQueued: (id: string) => void;
  };
  return { ...handlers, clearedComposers, queuedRef, queuedReviewResults, composer, delivery, started, notices, referenceProjects, held, heldQueues: heldQueueStateRef.current.held, running, replaying, reattachedHandoffs, liveHandoffs, reverting, flush, flushes, flags };
}

for (const refusal of ["route hold", "flush failure", "running turn", "replay", "live handoff", "reattached handoff", "stop and revert"] as const) {
  test(`a queued send refused after the draft wait (${refusal}) keeps its item and considers another conversation`, async () => {
    const a = queueItem(null);
    const nextA = queueItem("a");
    const b = queueItem("b");
    const items = [b, a, nextA];
    const queue = queueFixture(items);
    const draft = queue.flush("a");
    assert.equal(queue.dispatchNextQueuedMessage("a"), true);
    assert.strictEqual(queue.queuedRef.current, items, "selection does not detach the item");
    assert.deepEqual(queue.flushes, ["a"], "same-conversation input keeps priority");
    switch (refusal) {
      case "route hold": queue.held.add("a"); break;
      case "running turn": queue.running.add("a"); break;
      case "replay": queue.replaying.current.add("a"); break;
      case "live handoff": queue.liveHandoffs.add("a"); break;
      case "reattached handoff": queue.reattachedHandoffs.current.add("a"); break;
      case "stop and revert": queue.reverting.add("a"); break;
    }
    if (refusal === "flush failure") draft.reject(new Error("Synthetic draft save refusal"));
    else draft.resolve();
    await setImmediate();
    assert.deepEqual(queue.flushes, ["a", "b"]);
    assert.deepEqual(queue.started, [["b", b.text.trim(), {
      origin: b.origin, mentions: b.mentions, attachments: b.attachments,
      pinnedProjectId: b.pinnedProjectId, pinnedWorkspaceId: b.pinnedWorkspaceId,
    }]]);
    assert.deepEqual(queue.queuedRef.current, [a, nextA]);
    assert.strictEqual(queue.queuedRef.current[0], a, "the original id, binding and payload stay in place");
  });
}

test("an overlapping drain skips both the reserved item and its target", async () => {
  const a = queueItem(null);
  const nextA = queueItem("a");
  const b = queueItem("b");
  const queue = queueFixture([a, nextA, b]);
  const draft = queue.flush("a");
  assert.equal(queue.dispatchNextQueuedMessage("a"), true);
  assert.equal(queue.dispatchNextQueuedMessage("c"), true);
  await setImmediate();
  assert.deepEqual(queue.flushes, ["a", "b"]);
  assert.deepEqual(queue.queuedRef.current, [a, nextA]);
  draft.resolve();
  await setImmediate();
  assert.deepEqual(queue.queuedRef.current, [nextA]);
  assert.deepEqual(queue.started.map(([id]) => id), ["b", "a"]);
});

test("removing a reserved item while its draft is flushing prevents submission", async () => {
  const a = queueItem("a");
  const queue = queueFixture([a]);
  const draft = queue.flush("a");
  assert.equal(queue.dispatchNextQueuedMessage("a"), true);
  queue.handleRemoveQueued(a.id);
  draft.resolve();
  await setImmediate();
  assert.deepEqual(queue.queuedRef.current, []);
  assert.deepEqual(queue.started, []);
});

test("editing a reserved item moves it to the composer and prevents submission", async () => {
  const a: QueuedMessage = { ...queueItem("a"), origin: "user", referenceIds: ["b"], editableText: "Typed text" };
  const queue = queueFixture([a]);
  const draft = queue.flush("a");
  assert.equal(queue.dispatchNextQueuedMessage("a"), true);
  queue.handleEditQueued(a.id);
  draft.resolve();
  await setImmediate();
  assert.deepEqual(queue.queuedRef.current, []);
  assert.deepEqual(queue.started, []);
  assert.deepEqual(queue.composer, [{ ...a, content: "Typed text" }]);
});

test("a queued item that the user did not write in the composer stays in the queue on edit", () => {
  const a = queueItem("a");
  const queue = queueFixture([a]);
  queue.handleEditQueued(a.id);
  queue.handleEditQueued("sent-already");
  assert.deepEqual(queue.queuedRef.current, [a]);
  assert.deepEqual(queue.composer, []);
});

test("one drain never repeats refused targets, even when they remain eligible", async () => {
  const items = [queueItem("a"), queueItem("a", "next-a"), queueItem("b"), queueItem("b", "next-b"), queueItem("c")];
  const queue = queueFixture(items);
  const a = queue.flush("a");
  const b = queue.flush("b");
  assert.equal(queue.dispatchNextQueuedMessage("a"), true);
  a.reject(new Error("Synthetic draft save refusal A"));
  await setImmediate();
  assert.deepEqual(queue.flushes, ["a", "b"]);
  b.reject(new Error("Synthetic draft save refusal B"));
  await setImmediate();
  assert.deepEqual(queue.flushes, ["a", "b", "c"]);
  assert.deepEqual(queue.started.map(([id]) => id), ["c"]);
  assert.deepEqual(queue.queuedRef.current, items.slice(0, 4));
});

test("another conversation's drain skips the queue of a failed first message", async () => {
  const items = [queueItem("a"), queueItem("b")];
  const queue = queueFixture(items);
  queue.heldQueues.add("a");
  assert.equal(queue.dispatchNextQueuedMessage("c"), true);
  await setImmediate();
  assert.deepEqual(queue.started.map(([id]) => id), ["b"]);
  assert.deepEqual(queue.queuedRef.current, items.slice(0, 1));
  assert.equal(queue.dispatchNextQueuedMessage("a"), false);
  assert.deepEqual(queue.queuedRef.current, items.slice(0, 1));
});

test("a send after a failed first message sends that message first, then the composer text, then the queue", async () => {
  const failed: QueuedMessage = { ...queueItem("a", "failed-first"), origin: "user", failedFirstSend: true, editableText: "First" };
  const later = queueItem("a", "later");
  const other = queueItem("b");
  const queue = queueFixture([failed, later, other]);
  queue.heldQueues.add("a");
  await queue.sendMessage("  Typed text  ", "a", { clearComposerDraft: true, mentions: ["typed.ts"] });
  await setImmediate();
  assert.deepEqual(queue.clearedComposers, ["a"]);
  assert.equal(queue.heldQueues.has("a"), false);
  assert.deepEqual(queue.started.map(([id, text]) => [id, text]), [["a", failed.text.trim()]]);
  assert.equal((queue.started[0][2] as { editableText?: string }).editableText, "First");
  assert.deepEqual(queue.queuedRef.current, [{
    id: "queued-1", text: "Typed text", conversationId: "a", origin: "user",
    referenceIds: undefined, mentions: ["typed.ts"], attachments: undefined, editableText: "Typed text",
  }, later, other]);
});

test("a send to a held conversation without a failed first message goes out directly", async () => {
  const later = queueItem("a", "later");
  const queue = queueFixture([later]);
  queue.heldQueues.add("a");
  await queue.sendMessage("Typed text", "a", { clearComposerDraft: true });
  assert.deepEqual(queue.started.map(([id, text]) => [id, text]), [["a", "Typed text"]]);
  assert.deepEqual(queue.queuedRef.current, [later]);
});

test("a new-thread drain ignores a busy draft and later admits only the new-thread item", async () => {
  const a = queueItem("a");
  const fresh = queueItem(NEW_THREAD);
  const queue = queueFixture([a, fresh]);
  queue.running.add(NEW_THREAD);
  assert.equal(queue.dispatchQueuedNewThreadMessage(), false);
  assert.deepEqual(queue.queuedRef.current, [a, fresh]);
  queue.running.delete(NEW_THREAD);
  assert.equal(queue.dispatchQueuedNewThreadMessage(), true);
  await setImmediate();
  assert.deepEqual(queue.started.map(([id]) => id), [null]);
  assert.deepEqual(queue.queuedRef.current, [a]);
});

test("a queued new-thread message reads its references from the project it was queued in", async () => {
  const fresh = { ...queueItem(NEW_THREAD), pinnedProjectId: 1, referenceIds: ["b"] };
  const queue = queueFixture([fresh], 2);
  assert.equal(queue.dispatchQueuedNewThreadMessage(), true);
  await setImmediate();
  assert.deepEqual(queue.referenceProjects, [1]);
  assert.deepEqual(queue.notices, []);
  assert.deepEqual(queue.started.map(([id]) => id), [null]);
  assert.deepEqual(queue.queuedRef.current, []);
});

test("no eligible subscription still removes the rejected queued input and reports the existing notice", async () => {
  const a = queueItem("a");
  const queue = queueFixture([a]);
  queue.flags.agentChat = true;
  assert.equal(queue.dispatchNextQueuedMessage("a"), true);
  await setImmediate();
  assert.deepEqual(queue.queuedRef.current, []);
  assert.deepEqual(queue.started, []);
  assert.deepEqual(queue.notices, ["No connected subscription is available. Check the usage limits in AI connections."]);
});

test("a queued review settles only after delivery, including when delivery fails", async () => {
  for (const delivered of [true, false]) {
    const item = queueItem("a");
    const queue = queueFixture([item]);
    const settlement: boolean[] = [];
    const gate = Promise.withResolvers<boolean>();
    queue.delivery.result = gate.promise;
    queue.queuedReviewResults.current.set(item.id, (sent) => settlement.push(sent));
    queue.running.add("a");
    assert.equal(queue.dispatchNextQueuedMessage("a"), false);
    assert.deepEqual(settlement, []);

    queue.running.delete("a");
    assert.equal(queue.dispatchNextQueuedMessage("a"), true);
    await setImmediate();
    assert.equal(queue.started.length, 1);
    assert.deepEqual(queue.queuedRef.current, []);
    assert.deepEqual(settlement, []);
    gate.resolve(delivered);
    await setImmediate();
    assert.deepEqual(settlement, [delivered]);
  }
});
