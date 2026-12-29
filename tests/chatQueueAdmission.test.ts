import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile, writeFile, rm } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { compileFunction } from "node:vm";
import { referencedText, textWithoutReferences } from "../src/conversationMentions.ts";
import { conversationSendRoute } from "../src/conversationTurnRouting.ts";
import { createChatDispatch } from "../src/chatDispatch.ts";
import {
  createHeldQueueWriter, emptyHeldQueueState, markFailedHead, parseHeldQueue, queuedAdmission as createQueuedAdmission,
  queuedMessageIsSaved, restoredQueueAppends,
  restoreHeldQueues as restoreHeldQueuesFromStorage, setConversationHeld, syncHeldQueues,
  withFailedFirst, withMessageAfterFailedFirst, type HeldQueueWrite,
} from "../src/heldQueue.ts";
import {
  mentionPathsInText, movedReferences, readDraftStash, recoverWaitingDrafts, referenceScope, waitingDraftScope, writeDraftStash,
} from "../src/draftStash.ts";
import { holdForSend, takeBackFailure } from "../src/sendReceipt.ts";
import { requestProjectIdForInput } from "../src/shell.ts";
import {
  IDLE_TERMINAL_OPENING, readReturnedMessage, reduceTerminalOpening, terminalAnswered, terminalTookMessage, TerminalAttachTimeout, writeReturnedMessage,
  type TerminalOpeningEvent, type TerminalOpeningMap,
} from "../src/terminalOpening.ts";
import { NEW_THREAD, type QueuedMessage } from "../src/types.ts";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function queueItem(conversationId: string | null, id = `item:${conversationId ?? "null"}`): QueuedMessage {
  return {
    id, conversationId, text: `  Fixture text for ${id}  `, origin: "goal",
    mentions: ["fixture.ts"],
    attachments: [{ id: "fixture-image", name: "fixture.png", mediaType: "image/png", sizeBytes: 1, data: "AA==" }],
    pinnedProjectId: null, pinnedWorkspaceId: "fixture-workspace",
  };
}

// Disk tests execute all of sendMessage with fake IPC. Other tests stop after preflight.
type ChatResult = { conversationId: string; promptNotDelivered?: boolean };

function queueFixture(items: QueuedMessage[], liveProjectId = 1, profile?: string, database?: ReturnType<typeof sqliteProfile>) {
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
  const workspaceErrors: string[] = [];
  const worktrees: string[] = [];
  const referenceProjects: (number | null)[] = [];
  const held = new Set<string | null>();
  const heldQueueStateRef = { current: { ...emptyHeldQueueState, held: new Set<string>() } };

  const calls: Array<{ unsentDraft?: string; heldQueueId?: string; heldQueueConversationId?: string; workspaceId?: string | null; text: string; conversationId: string | null; result: ReturnType<typeof deferred<ChatResult>> }> = [];
  const dispatches = new Map<string, ReturnType<typeof createChatDispatch>>();
  const cancelled = new Set<string>();
  const remoteStops: string[] = [];
  const explicitRouteWrites = { current: new Map<string, Promise<void>>() };
  const transcripts = new Map<string, { role: string; content: string; createdAt: string }[]>();
  const storage = {
    listConversations: (): Promise<object[]> => Promise.resolve(scope.conversationsRef.current),
    getMessages: ({ conversationId }: { conversationId: string }) => Promise.resolve(transcripts.get(conversationId) ?? []),
    setConversationAgentBackend: (route: { conversationId: string; agentBackend: string | null; agentSessionModel: string | null }) =>
      Promise.resolve({ ...route, id: route.conversationId }),
    setConversationDraft: ({ draft }: { conversationId: string; draft: string }): Promise<object | null> => {
      return Promise.resolve(database?.({ draft }) ?? null);
    },
    createConversationDraft({ conversationId, draft }: { conversationId: string; draft: string }) {
      database?.({ reserve: { conversationId, draft } });
      return Promise.resolve({ id: conversationId, draft });
    },
    listHeldQueues() {
      if (database) return Promise.resolve(database().rows);
      if (!profile) return Promise.resolve([]);
      const path = `${profile}/a`;
      return Promise.resolve(existsSync(path) ? [{ conversationId: "a", queue: readFileSync(path, "utf8") }] : []);
    },
    setHeldQueue: async (change: HeldQueueWrite) => {
      if (database) {
        database({ change });
        return;
      }
      const { conversationId, queue } = change;
      if (!profile) return;
      const path = [profile, conversationId].join("/");
      if (queue === null) await rm(path, { force: true });
      else await writeFile(path, queue);
    },
  };
  const heldQueueWriter = createHeldQueueWriter((change) => storage.setHeldQueue(change), () => storage.listHeldQueues());
  const running = new Set<string>();
  const replaying = { current: new Set<string>() };
  const reattachedHandoffs = { current: new Set<string>() };
  const liveHandoffs = new Set<string | null>();
  const reverting = new Set<string | null>();
  const flushes: string[] = [];
  const gates = new Map<string, Promise<unknown>>();
  const flush = (id: string) => {
    const gate = deferred<void>();
    gates.set(id, gate.promise);
    return gate;
  };
  const noOp = () => {};
  const flags = { agentChat: false };
  const composerDrafts = new Map<string, string>([["a", "Typed text"]]);
  const clearedComposers: (string | null)[] = [];
  let queuedIds = 0;
  const workspace = { result: Promise.resolve(null) };
  const scope = {
    window: { setTimeout, clearTimeout, crypto }, draftRef: { current: "" },
    draftSaveTimersRef: { current: new Map() }, draftSavePromisesRef: { current: new Map() }, unsavedDraftsRef: { current: new Set() }, returnedDraftsRef: { current: new Map() }, composerSendsRef: { current: new Set() }, draftClearsRef: { current: new Set() },
    chatRoutePublications: { current: new Map() }, captureChatError: () => noOp,
    applyDraftSaveResult: (_id: string, summary: object) => Object.assign(scope.conversationsRef.current[0], summary),
    activeRewind: () => false, conversationRewindsRef: { current: new Map() },
    references: [], referenceIds: [], referenceScope, referencedText, textWithoutReferences, recordAnalyticsEvent: noOp,
    messages: [], setDraftState: (_text: string) => {}, setDraftAttachmentsState: noOp,
    flushSync: (update: () => void) => update(), renderedDraft: () => scope.draftRef.current,
    draftAttachmentsByConversationRef: { current: new Map() }, draftAttachmentsRef: { current: [] },
    composerDraftOwnerRef: { current: null }, composerTurnRef: { current: null }, newTurnInputsRef: { current: new Set() }, migrateConversationTurnState: noOp,
    createConversationDraft: (_text: string): void => assert.fail("the text must not start a conversation"),
    browserDraftStashStorage: () => null, readDraftStash, waitingDraftScope, writeDraftStash, mentionPathsInText, composingWorkspaceId: () => null,
    NEW_THREAD, GOAL_KICKOFF_TEXT: "Start working toward the goal.", queuedRef, sendMessageRef, held, replaying, reattachedHandoffs,
    draftsByConversationRef: { current: composerDrafts },
    clearComposerDraftLocally: (id: string | null) => { clearedComposers.push(id); },
    restoreComposerDraftLocally: (_id: string, _text: string) => {}, scheduleConversationDraftSave: noOp,
    setReferenceIds: noOp as (change: string[] | ((current: string[]) => string[])) => void,
    persistConversationDraft: (_id: string, _text: string) => Promise.resolve(null), setComposerFocusSignal: noOp,
    queuedMessageId: () => database ? crypto.randomUUID() : `queued-${++queuedIds}`,
    createQueuedAdmission, holdForSend, takeBackFailure, heldQueueWriter, sendingHeldRef: { current: new Set<string>() },
    markFailedHead, parseHeldQueue, queuedMessageIsSaved, restoredQueueAppends, setDraftSaveFailed: noOp, syncHeldQueues, restoreHeldQueuesFromStorage, setConversationHeld,
    setHeldQueueConversationIds: noOp, createChatDispatch,
    ipc: { storage, chat: { send({ conversationId, text, unsentDraft, heldQueueId, heldQueueConversationId, workspaceId }: Omit<typeof calls[number], "result">) {
      const result = deferred<ChatResult>();
      calls.push({ conversationId, text, unsentDraft, heldQueueId, heldQueueConversationId, workspaceId, result });
      return result.promise;
    } }, workspace: { bindConversation: () => Promise.resolve() } },
    workspaceBusy: false, setWorkspaceBusy: noOp, removeDraftConversation: noOp as (id: string) => void,
    setWorkspaceError: (message: string | null) => { if (message) workspaceErrors.push(message); }, setWorkspaceNotice: noOp,
    selectedWorktreeBaseRef: "main", setSelectedWorkspaceId: noOp, loadWorkspaces: () => Promise.resolve([]),
    createWorktreeWithSetup: () => { worktrees.push("worktree"); return Promise.resolve({ id: "worktree" }); },
    openConversation: () => Promise.resolve(null), resolvePendingNewTurnConversation: noOp, switchComposerDraft: noOp, moveReferences: noOp,
    startNewConversationForProject: () => { scope.currentConversationIdRef.current = null; },
    upsertConversationSummary: noOp,
    setChatError: (message: string | null) => { if (message) notices.push(message); },
    selectedProjectIdRef: { current: 1 }, selectedWorkspaceIdRef: { current: null },
    isSessionBackend: () => false, navigationIsCurrent: () => false,
    conversationRequestSettingsRef: { current: new Map() },
    firstSendsInFlightRef: { current: new Map() },
    deletedConversationIdsRef: { current: new Set<string>() },
    setConversationRunning(id: string, active: boolean) {
      if (active) running.add(id);
      else running.delete(id);
    },
    setReasoningByConversation: noOp, setToolCallsByConversation: noOp, setTaskPlansByConversation: noOp,
    setPendingApprovals: noOp, setMessages: noOp, setTranscriptScrollSignal: noOp,
    workspaceIdForConversation: () => workspace.result,
    applyFastResponseMetadata: noOp, appendSkippedMentionNotices: noOp,
    loadConversations: (): Promise<object[]> => Promise.resolve([]), refreshStatus: () => Promise.resolve(),
    refreshSavingsTotals: () => Promise.resolve(), clearConversationTurnState: noOp,
    WORKSPACE_BUSY_ERROR_TEXT: "busy", errorMessage: String,
    queuedAdmissionsRef: { current: new Map() }, lentAdmissionsRef: { current: new Map() },
    heldQueueStateRef, withFailedFirst, withMessageAfterFailedFirst, heldQueuesToAppendRef: { current: new Set<string>() },
    missedDrainsRef: { current: new Set<string>() }, waitingDraftSavesRef: { current: new Map<string, () => void>() },
    explicitRouteWrites, firstSubscriptionAttempts: { current: new Map() }, settledSubscriptionRoutes: { current: new Map() }, conversationReadClock: { current: 0 },
    models: [], setSelectedModel: noOp, setSelectedEffort: noOp, browserStorage: () => null,
    writeChatRouteHold: (_storage: null, id: string, hold: boolean) => hold ? held.add(id) : held.delete(id),
    readChatRouteHold: (_storage: null, id: string) => held.has(id),
    publishSavedChatRoute: noOp, persistConversationDefaults: () => Promise.resolve(),
    loadMessages: () => Promise.resolve(), workspaceBusyRetryRef: { current: null as object | null },
    queuedReviewResults,
    setQueuedMessages: (_items: QueuedMessage[]) => {},
    loadTurnIntoComposer: (message: unknown) => { composer.push(message); },
    projectIdForQueuedTarget: () => liveProjectId,
    loadReferenceContext: (_ids: string[], projectId: number | null) => {
      if (_ids.includes("missing")) return Promise.reject(new Error("missing reference"));
      referenceProjects.push(projectId);
      return Promise.resolve("Fixture context");
    },
    conversationTurnKey: (id: string | null) => id ?? NEW_THREAD,
    conversationTurnStore: {
      setConversationTurnState(id: string, turn: { chatDispatch: ReturnType<typeof createChatDispatch> }) {
        dispatches.set(id, turn.chatDispatch);
      },
      setStreamBuffer: noOp, deleteStreamBuffer: noOp, getSnapshot: () => ({ runningConversationIds: running }) },
    conversationTurnState: (id: string | null) => ({
      cancelAndRevertPending: reverting.has(id), cancelRequested: id !== null && cancelled.has(id),
      chatDispatch: id === null ? undefined : dispatches.get(id),
    }),
    guidedTaskPhase: "idle",
    runningTurnKeyForView: (id: string) => running.has(id) ? id : null,
    updateConversationTurnState: (id: string, update: { cancelRequested?: boolean }) => {
      if (update.cancelRequested) cancelled.add(id);
    },
    requestChatCancel: (id: string) => { remoteStops.push(id); return Promise.resolve(); },
    liveHandoffStopFor: (id: string | null) => liveHandoffs.has(id), conversationSendRoute,
    chatRouteIsHeld: (id: string | null) => held.has(id) || (id !== null && explicitRouteWrites.current.has(id)),
    conversationTargetForNewInput: () => "a", currentChatVisit: () => 0,
    publishChatError: (_visit: number, message: string) => { notices.push(message); },
    flushConversationDraft: async (id: string) => { flushes.push(id); await gates.get(id); return null; },
    enqueueMessage: () => assert.fail("a queued item must not be enqueued again"),
    clearTurnStop: noOp, turnStopsRef: { current: new Map() }, navigationGenerationRef: { current: 0 },
    conversationsRef: { current: ["a", "b", "c"].map((id) => ({ id, projectId: 1, messageCount: 0, workflowMode: "build" })) },
    currentConversationIdRef: { current: "a" as string | null }, selectedProjectId: liveProjectId,
    requestProjectIdForInput,
    requestSettingsForConversation: () => ({ model: "fixture", agentBackend: "claude_session" }),
    selectedModelRef: { current: "fixture" }, selectedEffortRef: { current: "low" },
    conversationDefaultsRef: { current: { model: "fixture", effort: "low" } },
    modelsRef: { current: [] }, requestModelForChatModel: () => "fixture",
    modeForConversationSelection: () => "chat", modeForComposerDraft: () => "chat", draftAgentMode: false,
    textDraftRef: { current: "" }, agentBackendForModel: () => null,
    conversationAccountOverride: () => null, conversationAccountOverridesRef: { current: new Map() },
    draftCredentialProfileId: null, draftFastMode: false, draftWorkflowMode: "build", draftApprovalPolicy: null,
    resolveInputRoute: () => ({ kind: "chat" }),
    featureFlagStore: { getSnapshot: () => flags }, autoContinueSetting: { getSnapshot: () => ({ enabled: true }) },
    walletStore: { getSnapshot: () => ({ state: null }) }, usageLimitMemory: { isLimited: () => true },
    automaticTargets: (): object[] => [], handoffLaunch: (): object | null => null, SYSTEM_ACCOUNT_ID: "system",
    t: (text: string, params: Record<string, string> = {}) => text.replace(/\{(\w+)\}/g, (slot, name: string) => params[name] ?? slot),
    agentTerminalMode: () => "terminal_embedded", agentTerminalAppStore: { getSnapshot: () => "built-in" },
    probeForGhostty: () => null, connectGateProbe: null, effectivePolicy: () => "read_only",
    composerProject: { id: 1 }, projects: [{ id: 1 }],
    agentKindForBackend: () => "claude", agentSupportsInitialPrompt: () => true, agentLaunchCwd: () => "/fixture",
    resolveTerminalSplitAgentLane: () => Promise.resolve({}), updateTerminalOpening: noOp, agentSessionStore: {},
    terminalOpeningWatchesRef: { current: new Map() }, terminalOpeningRef: { current: { a: { phase: "opening" } } },
    terminalAnswered, terminalTookMessage, TerminalAttachTimeout, readReturnedMessage, writeReturnedMessage, showProTerminalSurface: false,
    setTerminalFocusSessionId: noOp, guidedTerminalTrackingArmedRef: { current: false },
    signalTerminalPromptSubmitted: noOp, handleTerminalActivityChange: noOp, sanitizeTerminalPaste: (text: string) => text,
    submit: (...args: unknown[]) => {
      started.push(args);
      return delivery.result;
    },
  };
  const buildHandlers = compileFunction(`${stripTypeScriptTypes([
    "draftWithReturnedMessage", "releaseReturnedDraft",
    ...(database ? ["trackDraftSave", "persistConversationDraft", "scheduleConversationDraftSave",
      "flushConversationDraft", "clearComposerDraftLocally", "restoreComposerDraftLocally", "switchComposerDraft",
      "resolvePendingNewTurnConversation",
      "setDraft", "setDraftAttachments", "removeSubmittedInput", "applyModelChoice", "handleQueueMessage", "makeQueuedMessage"] : []),
    "newTurnKeepsInput", "leaveNewTurnComposer", "parkNewTurnInput", "giveNewTurnInput", "moveNewTurnQueue",
    "copyNewTurnInputs", "newStashedDraft", "stashNewTurnText", "keepNewTurnDraft", "newDraftSettings", "rememberDraftSettings",
    "saveDraftAfterMessage", "transferComposerDraft", "handleCancel", "applyHeldQueueStep", "restoreHeldQueues", "saveHeldQueues", "setQueueHeld",
    "replaceQueuedMessages", "handleRemoveQueued", "handleEditQueued", "queuedMessageTarget", "chatSendIsHandoffBlocked", "chatSendIsPending", "queueIsReleasing",
    "acceptStoredMessage", "keepRefusedRetry", "handleRunInNewWorktree",
    "sendIntoConversationTerminal", "watchTerminalOpening", "followTerminalOpening", "terminalAttachWithin", "deliverTextToTerminal",
    "keepReturnedMessage", "forgetReturnedMessage", "restoreReturnedMessages",
    "findQueuedMessage", "dispatchQueuedMessage", "dispatchQueuedNewThreadMessage", "dispatchNextQueuedMessage",
  ].map(source).concat(profile ? send : `${send.slice(0, execution)}    const delivered = await submit(startingConversationId, trimmedText, options);
    if (queuedAdmission?.durable && delivered !== false) queuedAdmission.accept();
    return delivered;\n  }`).join("\n"))}
    ${database ? `function submitComposer() {
      const draft = renderedDraft();
      ${stripTypeScriptTypes(source("handleSend"))}
      handleSend();
    }` : ""}
    sendMessageRef.current = sendMessage;
    return { saveDraftAfterMessage, handleRunInNewWorktree, ${database ? "submitComposer, handleQueueMessage, setDraft, setDraftAttachments, applyModelChoice, flushConversationDraft, switchComposerDraft," : ""} handleCancel, restoreHeldQueues, restoreReturnedMessages, setQueueHeld, sendMessage, dispatchNextQueuedMessage, dispatchQueuedNewThreadMessage, handleRemoveQueued, handleEditQueued };
  `, Object.keys(scope)) as (...args: unknown[]) => {
    submitComposer: () => void;
    saveDraftAfterMessage: (id: string) => void;
    handleQueueMessage: (text: string, mentions: string[], attachments: [], id: string | null, waitForDelivery: boolean) => Promise<unknown>;
    setDraft: (draft: string) => void;
    setDraftAttachments: (attachments: QueuedMessage["attachments"]) => void;
    applyModelChoice: (model: string) => void;
    switchComposerDraft: (id: string | null) => void;
    flushConversationDraft: (id: string) => Promise<unknown>;
    handleCancel: () => Promise<void>;
    handleRunInNewWorktree: () => Promise<void>;
    restoreHeldQueues: (rows: { conversationId: string; queue: string }[], ids: Set<string>) => void;
    restoreReturnedMessages: (rows: { id: string; draft: string }[]) => void;
    setQueueHeld: (id: string, held: boolean) => void;
    sendMessage: (text: string, id: string | null, options?: object) => Promise<unknown>;
    dispatchNextQueuedMessage: (id: string | null) => boolean;
    dispatchQueuedNewThreadMessage: () => boolean;
    handleRemoveQueued: (id: string) => void;
    handleEditQueued: (id: string) => void;
  };
  const rebuild = () => buildHandlers(...Object.values(scope));
  return {
    ...rebuild(), rebuild, scope, transcripts, workspace, calls, storage, remoteStops, heldQueueWriter,
    worktrees, workspaceErrors, clearedComposers, queuedRef, queuedReviewResults, composer, delivery, started, notices, referenceProjects,
    held, get heldQueues() { return heldQueueStateRef.current.held; },
    running, replaying, reattachedHandoffs, liveHandoffs, reverting, flush, flushes, flags,
  };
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
      case "flush failure": break;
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

test("an ordinary message refused after the draft wait keeps its place, and its queue is not held", async () => {
  const items: QueuedMessage[] = [{ ...queueItem("a"), origin: "user" }];
  const queue = queueFixture(items);
  const draft = queue.flush("a");
  assert.equal(queue.dispatchNextQueuedMessage("a"), true);
  await setImmediate();
  assert.deepEqual(queue.flushes, ["a"]);
  queue.held.add("a");
  draft.resolve();
  await setImmediate();
  assert.deepEqual(queue.started, []);
  assert.deepEqual(queue.queuedRef.current, items);
  assert.equal(queue.heldQueues.has("a"), false);
});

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
  await setImmediate();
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
    const gate = deferred<boolean>();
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function retryProfile(t: test.TestContext) {
  const profile = mkdtempSync(".held-20261221-");
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const items = ["1", "2"].map((text) => ({
    id: text, text, conversationId: "a", failedFirstSend: text === "1",
  }));
  const app = queueFixture(items, 1, profile);
  app.setQueueHeld("a", true);
  const flush = async () => {
    await setImmediate();
    await app.heldQueueWriter.flush("a");
    await setImmediate();
    await app.heldQueueWriter.flush("a");
  };
  const reopen = async () => {
    const fresh = queueFixture([], 1, profile);
    fresh.restoreHeldQueues([{ conversationId: "a", queue: await readFile(`${profile}/a`, "utf8") }], new Set(["a"]));
    assert.equal(fresh.dispatchNextQueuedMessage("a"), false);
    assert.equal(fresh.calls.length, 0);
    return fresh.queuedRef.current.map((item) => item.text);
  };
  return { app, flush, reopen, profile };
}

test("seed 20261221: crash with Retry blocked at chat.send restores the complete queue", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await flush();
  await app.sendMessage("3", "a", { clearComposerDraft: true });
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["1"]);
  assert.deepEqual(await reopen(), ["1", "3", "2"]);
});

test("ack drains the next item, then a partial failure holds the suffix exactly once", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await app.sendMessage("3", "a");
  await flush();
  app.calls[0].result.resolve({ conversationId: "a" });
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["1", "3"]);
  assert.deepEqual(await reopen(), ["3", "2"]);
  app.calls[1].result.reject(new Error("refused"));
  await flush();
  assert.equal(app.heldQueues.has("a"), true);
  assert.equal(app.dispatchNextQueuedMessage("a"), false);
  assert.deepEqual(app.queuedRef.current.map((item) => [item.text, !!item.failedFirstSend]), [["3", true], ["2", false]]);
  assert.deepEqual(await reopen(), ["3", "2"]);
  assert.equal(app.calls.length, 2);
});

test("Stop during preparation keeps the failed draft in the queue only", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  Object.assign(app.scope.conversationsRef.current[0], { draftOnly: true });
  const workspace = deferred<null>();
  app.workspace.result = workspace.promise;
  await app.sendMessage("3", "a");
  await flush();
  await app.handleCancel();
  assert.deepEqual(app.remoteStops, []);
  await flush();
  assert.equal(app.calls.length, 0);
  assert.equal(app.dispatchNextQueuedMessage("a"), false);
  assert.deepEqual(await reopen(), ["1", "3", "2"]);
});

test("Stop at chat.send holds a cancelled retry even when finally requests another drain", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  Object.assign(app.scope.conversationsRef.current[0], { draftOnly: true });
  await app.sendMessage("3", "a", { clearComposerDraft: true });
  await flush();
  await app.handleCancel();
  assert.deepEqual(app.remoteStops, ["a"]);
  app.calls[0].result.reject(new Error("cancelled"));
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["1"]);
  assert.equal(app.dispatchNextQueuedMessage("a"), false);
  assert.deepEqual(await reopen(), ["1", "3", "2"]);
});

test("a committed user message survives a lost ACK without a second delivery", async (t) => {
  const { app, flush, reopen, profile } = retryProfile(t);
  await app.sendMessage("3", "a");
  await flush();
  const first = app.calls[0];
  assert.equal(first.heldQueueId, "1");
  const row = JSON.parse(await readFile(`${profile}/a`, "utf8")) as QueuedMessage[];
  assert.equal(row[0].id, first.heldQueueId);
  // The native transaction stores FIRST and removes its queue ID before IPC returns.
  await writeFile(`${profile}/transcript`, first.text);
  await writeFile(`${profile}/a`, JSON.stringify(row.slice(1)));
  assert.deepEqual(await reopen(), ["3", "2"]);
  first.result.reject(new Error("ACK lost"));
  await flush();
  assert.deepEqual(app.queuedRef.current.map((item) => item.text), ["3", "2"]);
  assert.equal(app.dispatchNextQueuedMessage("a"), false);
  assert.deepEqual(await reopen(), ["3", "2"]);
  assert.equal(await readFile(`${profile}/transcript`, "utf8"), "1");
  assert.equal(app.calls.length, 1);
});

test("a failed save keeps the composer draft and prevents dispatch", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await flush();
  app.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
  await app.sendMessage("Typed text", "a", { clearComposerDraft: true });
  await flush();
  assert.deepEqual(app.clearedComposers, []);
  assert.deepEqual(app.calls, []);
  assert.deepEqual(await reopen(), ["1", "2"]);
  assert.deepEqual(app.queuedRef.current.map((item) => item.text), ["1", "2"]);
});

test("a failed reference lookup holds the same retry ahead of the tail", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await app.sendMessage("3", "a", { referenceIds: ["missing"] });
  await flush();
  app.calls[0].result.resolve({ conversationId: "a" });
  await flush();
  assert.equal(app.calls.length, 1);
  assert.equal(app.heldQueues.has("a"), true);
  assert.equal(app.queuedRef.current[0].id, "queued-1");
  assert.deepEqual(await reopen(), ["3", "2"]);
});

test("a blocked save in a does not block b or permit early delivery in a", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await flush();
  const gate = deferred<void>();
  const write = app.storage.setHeldQueue;
  app.storage.setHeldQueue = async (change) => {
    if (change.conversationId === "a") await gate.promise;
    await write(change);
  };
  await app.sendMessage("3", "a");
  app.queuedRef.current.push({ id: "b1", text: "b1", conversationId: "b", failedFirstSend: true });
  app.setQueueHeld("b", true);
  await app.sendMessage("b2", "b");
  await app.heldQueueWriter.flush("b");
  await setImmediate();
  assert.deepEqual(app.calls.map((call) => call.text), ["b1"]);
  assert.deepEqual(await reopen(), ["1", "2"]);
  gate.resolve();
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["b1", "1"]);
  assert.deepEqual(await reopen(), ["1", "3", "2"]);
});

test("failed writes block transport and retry the same snapshot on the next sync", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await flush();
  const write = app.storage.setHeldQueue;
  app.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
  await app.sendMessage("3", "a");
  await flush();
  assert.equal(app.heldQueues.has("a"), true);
  assert.equal(app.calls.length, 0);
  assert.deepEqual(await reopen(), ["1", "2"]);
  app.storage.setHeldQueue = write;
  app.handleRemoveQueued("absent");
  await flush();
  assert.deepEqual(await reopen(), ["1", "3", "2"]);
});

test("a transient failed delete retries and the final ack removes the row", async (t) => {
  const { app, flush, profile } = retryProfile(t);
  const write = app.storage.setHeldQueue;
  let deletes = 0;
  app.storage.setHeldQueue = async (change) => {
    if (change.queue === null && ++deletes === 1) throw new Error("busy");
    await write(change);
  };
  await app.sendMessage("3", "a");
  for (const index of [0, 1, 2]) {
    await flush();
    app.calls[index].result.resolve({ conversationId: "a" });
  }
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["1", "3", "2"]);
  assert.equal(deletes, 2);
  assert.deepEqual(app.queuedRef.current, []);
  await assert.rejects(readFile(`${profile}/a`), { code: "ENOENT" });
});

test("a failed ack write holds the suffix and never dispatches against a stale row", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await app.sendMessage("3", "a");
  await flush();
  const write = app.storage.setHeldQueue;
  const suffix = app.queuedRef.current.slice(1);
  await write({ conversationId: "a", queue: JSON.stringify(suffix) });
  app.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
  app.calls[0].result.resolve({ conversationId: "a" });
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["1"]);
  assert.deepEqual(app.queuedRef.current.map((item) => item.text), ["3", "2"]);
  assert.equal(app.heldQueues.has("a"), true);
  assert.deepEqual(await reopen(), ["3", "2"]);
  app.storage.setHeldQueue = write;
  app.handleRemoveQueued("absent");
  await flush();
  assert.deepEqual(await reopen(), ["3", "2"]);
  assert.equal(app.calls.length, 1);
});

test("a pending Retry save cannot clear a newer draft or enqueue twice", async (t) => {
  const { app, flush, reopen } = retryProfile(t);
  await flush();
  const gate = deferred<void>();
  const write = app.storage.setHeldQueue;
  app.storage.setHeldQueue = async (change) => {
    await gate.promise;
    await write(change);
  };
  const retry = app.sendMessage("Typed text", "a", { clearComposerDraft: true });
  await app.sendMessage("Typed text", "a", { clearComposerDraft: true });
  app.scope.draftsByConversationRef.current.set("a", "A newer draft");
  assert.equal(app.calls.length, 0);
  gate.resolve();
  await retry;
  await flush();
  assert.deepEqual(app.clearedComposers, []);
  assert.deepEqual(await reopen(), ["1", "Typed text", "2"]);
  assert.equal(app.calls.length, 1);
});

/** Conversation "a" has a message that the busy workspace refused. */
function busyWorkspace(t: test.TestContext, messageCount: number, items: QueuedMessage[], database?: ReturnType<typeof sqliteProfile>) {
  const profile = mkdtempSync(".held-queue-");
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const app = queueFixture(items, 1, profile, database);
  const { scope } = app;
  const rows = scope.conversationsRef.current;
  Object.assign(rows[0], { messageCount, draftOnly: messageCount === 0 });
  scope.loadConversations = () => Promise.resolve(rows);
  scope.navigationIsCurrent = () => true;
  scope.conversationTargetForNewInput = () => scope.currentConversationIdRef.current as string;
  const handlers = app.rebuild();
  const flush = async () => {
    for (let turn = 0; turn < 3; turn += 1) {
      await setImmediate();
      await app.heldQueueWriter.flush("a");
    }
    assert.deepEqual(app.notices.filter((notice) => notice?.includes("is not defined")), []);
  };
  const saved = async () => {
    const rowsInStorage = await app.storage.listHeldQueues().catch(() => []);
    const row = rowsInStorage.find((entry) => entry.conversationId === "a");
    return row ? parseHeldQueue("a", row.queue).map((item) => item.text) : [];
  };
  const queued = () => app.queuedRef.current.map((item) => item.text);
  /** Storage inserts the message and removes the queue head in one transaction. */
  const commit = async (index: number) => {
    const call = app.calls[index];
    if (database) { database({ commit: call }); return; }
    const [head, ...rest] = JSON.parse(await readFile(`${profile}/a`, "utf8")) as QueuedMessage[];
    assert.equal(head.id, call.heldQueueId);
    if (rest.length > 0) await writeFile(`${profile}/a`, JSON.stringify(rest));
    else await rm(`${profile}/a`);
  };
  return { app, handlers, flush, saved, queued, commit, rows };
}

/** Send while the draft save waits for a locked database. `saved.draft` is the draft that storage has. */
async function sendDuringDraftSave(t: test.TestContext, messageCount: number) {
  const saved = { draft: "", keptConversation: false };
  let rows: StorageState["rows"] = [];
  const database: ReturnType<typeof sqliteProfile> = ({ change }: { change?: HeldQueueWrite } = {}) => {
    if (change) rows = change.queue === null ? [] : [{ conversationId: change.conversationId, queue: change.queue }];
    return { draft: saved.draft, draftRevision: 0, drafts: {}, rows };
  };
  const { app: opened, handlers, saved: savedQueue } = busyWorkspace(t, messageCount, [], database);
  const app = { ...opened, ...handlers };
  const lock = { over: deferred<void>() };
  app.storage.setConversationDraft = async ({ draft, keepConversation }: { draft: string; keepConversation?: boolean }) => {
    await lock.over.promise;
    saved.draft = draft;
    if (keepConversation) saved.keptConversation = true;
    return { draft };
  };
  app.setDraft("FIRST");
  await delay(320);
  app.submitComposer();
  await setImmediate();
  assert.equal(app.calls.length, 0, "Send waits for the draft save");
  const settle = async (end: () => void) => {
    end();
    for (let turn = 0; turn < 3; turn += 1) await setImmediate();
  };
  return {
    app, saved, savedQueue, lock,
    sent: () => app.calls.map((call) => call.text),
    unlock: () => settle(() => lock.over.resolve()),
    refuse: () => settle(() => {
      const refused = lock.over;
      lock.over = deferred<void>();
      refused.reject(new Error("database is locked"));
    }),
    /** Storage clears the saved draft in the transaction that inserts the message. */
    store: () => { saved.draft = ""; },
    finish: () => settle(() => app.calls[0].result.resolve({ conversationId: "a" })),
    /** Storage refuses the message before it has it. */
    fail: () => settle(() => app.calls[0].result.reject(new Error("database is locked"))),
  };
}

for (const [conversation, messageCount] of [["a new", 0], ["an ongoing", 2]] as const) {
  for (const refused of [false, true]) {
    test(`text typed in ${conversation} conversation while Send waits for a draft save that is ${refused ? "refused" : "stored"} stays`, async (t) => {
      const { app, saved, lock, sent, unlock, refuse, store, finish } = await sendDuringDraftSave(t, messageCount);
      app.setDraft("FIRST MORE");
      if (refused) await refuse();
      else await unlock();
      assert.deepEqual(sent(), ["FIRST"]);
      assert.equal(app.scope.draftRef.current, "MORE");
      if (refused) lock.over.resolve();
      await delay(320);
      assert.equal(saved.draft, "MORE");
      store();
      app.saveDraftAfterMessage("a");
      await delay(320);
      assert.equal(saved.draft, "MORE", "the text is saved again before the turn ends");
      await finish();
      assert.deepEqual(sent(), ["FIRST"]);
      assert.equal(app.scope.draftRef.current, "MORE");
    });
  }

  test(`a second Send in ${conversation} conversation while the first waits for the draft save does nothing`, async (t) => {
    const { app, sent, unlock, finish } = await sendDuringDraftSave(t, messageCount);
    app.submitComposer();
    await unlock();
    assert.deepEqual(sent(), ["FIRST"]);
    assert.equal(app.scope.draftRef.current, "");
    assert.equal(app.running.has("a"), true);
    assert.deepEqual(app.notices.filter(Boolean), []);
    assert.deepEqual(app.queuedRef.current, []);
    await finish();
    assert.deepEqual(sent(), ["FIRST"]);
    assert.equal(app.running.has("a"), false);
  });

  test(`text typed and erased in ${conversation} conversation during the wait does not bring the message back as a draft`, async (t) => {
    const { app, saved, sent, unlock, store, finish } = await sendDuringDraftSave(t, messageCount);
    app.setDraft("FIRST MORE");
    app.setDraft("FIRST");
    await unlock();
    store();
    await finish();
    await delay(320);
    assert.deepEqual(sent(), ["FIRST"]);
    assert.deepEqual([app.scope.draftRef.current, saved.draft], ["", ""]);
  });

  test(`text typed and erased in ${conversation} conversation during the wait stays saved when storage refuses the message`, async (t) => {
    const { app, saved, sent, unlock, fail } = await sendDuringDraftSave(t, messageCount);
    app.setDraft("FIRST MORE");
    app.setDraft("FIRST");
    await unlock();
    await fail();
    await delay(320);
    assert.deepEqual(sent(), ["FIRST"]);
    assert.deepEqual([app.scope.draftRef.current, saved.draft], ["FIRST", "FIRST"]);
    assert.deepEqual(app.queuedRef.current, []);
  });

  test(`a message returned to ${conversation} conversation stays saved when the save of the empty composer is already waiting`, async (t) => {
    const { app, saved, sent, unlock, refuse, fail } = await sendDuringDraftSave(t, messageCount);
    saved.draft = "FIRST";
    app.scope.conversationsRef.current = app.scope.conversationsRef.current.map((row) => ({ ...row, draft: "FIRST" }));
    app.setDraft("FIRST MORE");
    app.setDraft("FIRST");
    await refuse();
    await delay(320);
    await fail();
    assert.equal(app.scope.draftRef.current, "FIRST");
    await unlock();
    await delay(320);
    assert.deepEqual(sent(), ["FIRST"]);
    assert.deepEqual([app.scope.draftRef.current, saved.draft], ["FIRST", "FIRST"]);
    assert.deepEqual(app.queuedRef.current, []);
  });

  test(`a message refused in ${conversation} conversation after the wait is saved in the queue, and later text stays a draft`, async (t) => {
    const { app, saved, savedQueue, sent, unlock, fail } = await sendDuringDraftSave(t, messageCount);
    app.setDraft("FIRST MORE");
    await unlock();
    await fail();
    await delay(320);
    assert.deepEqual(sent(), ["FIRST"]);
    assert.deepEqual(app.queuedRef.current.map((item) => item.text), ["FIRST"]);
    assert.equal(app.scope.heldQueueStateRef.current.held.has("a"), true);
    assert.deepEqual(await savedQueue(), ["FIRST"]);
    assert.deepEqual([app.scope.draftRef.current, saved.draft], ["MORE", "MORE"]);
  });
}

test("a composer cleared during the wait keeps the new conversation for its message", async (t) => {
  const { app, saved, sent, unlock } = await sendDuringDraftSave(t, 0);
  app.setDraft("");
  await delay(320);
  await unlock();
  assert.deepEqual(sent(), ["FIRST"]);
  assert.equal(saved.keptConversation, true);
});

test("Send stops when storage could not create the conversation of the draft", async (t) => {
  const { app, sent, refuse } = await sendDuringDraftSave(t, 0);
  app.scope.draftsByConversationRef.current.delete("a");
  await refuse();
  assert.deepEqual(sent(), []);
  assert.equal(app.running.has("a"), false);
});

test("a message stays in the composer when another turn starts during the wait", async (t) => {
  const { app, sent, unlock } = await sendDuringDraftSave(t, 2);
  app.running.add("a");
  await unlock();
  assert.deepEqual(sent(), []);
  assert.equal(app.scope.draftRef.current, "FIRST");
});

test("the retry of a refused draft saves the message that came back, not the older text", async (t) => {
  const { app, saved, lock, unlock, refuse } = await sendDuringDraftSave(t, 2);
  await unlock();
  lock.over = deferred<void>();
  app.setDraft("NEXT");
  app.setDraft("");
  await delay(320);
  await refuse();
  app.calls[0].result.reject(new Error("database is locked"));
  await setImmediate();
  assert.equal(app.scope.draftRef.current, "FIRST");
  lock.over.resolve();
  await app.flushConversationDraft("a");
  assert.equal(saved.draft, "FIRST");
});

const ordinary = (...texts: string[]): QueuedMessage[] =>
  texts.map((text) => ({ id: text, text, conversationId: "a", origin: "user", editableText: text }));

/** A queued NEXT that the busy workspace refused, with TAIL behind it. */
async function refusedNext(t: test.TestContext, messageCount: number, database?: ReturnType<typeof sqliteProfile>) {
  const busy = busyWorkspace(t, messageCount, ordinary("NEXT", "TAIL"), database);
  busy.handlers.setQueueHeld("a", true);
  busy.handlers.setQueueHeld("a", false);
  busy.handlers.dispatchNextQueuedMessage("a");
  await busy.flush();
  busy.app.calls[0].result.reject(new Error("workspace is busy"));
  await busy.flush();
  assert.deepEqual(busy.queued(), ["NEXT", "TAIL"]);
  assert.ok(busy.app.scope.workspaceBusyRetryRef.current);
  return busy;
}

test("a new worktree that accepts a queued message removes it from the first conversation", async (t) => {
  const { app, handlers, flush, saved, queued, commit } = await refusedNext(t, 2);
  void handlers.handleRunInNewWorktree();
  await flush();
  assert.equal(app.calls.length, 2);
  const { text, conversationId, heldQueueId, heldQueueConversationId, workspaceId } = app.calls[1];
  assert.deepEqual({ text, conversationId, heldQueueId, heldQueueConversationId, workspaceId }, {
    text: "NEXT", conversationId: null, heldQueueId: "NEXT", heldQueueConversationId: "a", workspaceId: "worktree",
  });
  assert.deepEqual(await saved(), ["NEXT", "TAIL"], "the queue keeps the message until storage accepts it");
  await commit(1);
  app.calls[1].result.resolve({ conversationId: "w" });
  await flush();
  assert.deepEqual(queued(), ["TAIL"]);
  assert.deepEqual(await saved(), ["TAIL"]);
  await handlers.sendMessage("LATER", "a");
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["NEXT", "NEXT", "LATER"]);
});

test("a new worktree that refuses a queued message leaves it first in the first conversation", async (t) => {
  const { app, handlers, flush, saved, queued } = await refusedNext(t, 2);
  void handlers.handleRunInNewWorktree();
  await flush();
  app.calls[1].result.reject(new Error("no credential"));
  await flush();
  assert.deepEqual(queued(), ["NEXT", "TAIL"]);
  assert.deepEqual(await saved(), ["NEXT", "TAIL"]);
  assert.equal(app.heldQueues.has("a"), true);
  assert.equal(app.queuedRef.current[0].failedFirstSend, true);
  assert.equal(app.calls.length, 2);
});

test("a second busy refusal keeps the message in its first queue for the next try", async (t) => {
  const { app, handlers, flush, saved, queued, commit, rows } = await refusedNext(t, 2);
  void handlers.handleRunInNewWorktree();
  await flush();
  rows.push({ id: "w", projectId: 1, messageCount: 0, workflowMode: "build" });
  app.calls[1].result.reject(new Error("workspace is busy"));
  await flush();
  assert.deepEqual(queued(), ["NEXT", "TAIL"]);
  app.scope.currentConversationIdRef.current = "w";
  void handlers.handleRunInNewWorktree();
  await flush();
  assert.equal(app.calls[2].conversationId, "w");
  assert.equal(app.calls[2].heldQueueConversationId, "a");
  await commit(2);
  app.calls[2].result.resolve({ conversationId: "w" });
  await flush();
  assert.deepEqual(queued(), ["TAIL"]);
  assert.deepEqual(await saved(), ["TAIL"]);
});

test("a provider error after the worktree accepts the message does not bring it back", async (t) => {
  const { app, handlers, flush, saved, queued, commit } = await refusedNext(t, 2);
  void handlers.handleRunInNewWorktree();
  await flush();
  await commit(1);
  app.calls[1].result.reject(new Error("provider failed"));
  await flush();
  assert.deepEqual(queued(), ["TAIL"]);
  assert.deepEqual(await saved(), ["TAIL"]);
});

for (const [name, change] of Object.entries({
  "opens with the text that the composer has": { typed: "TYPED", shown: "TYPED" },
  "opens with its own draft when the composer is empty": { own: "OWN", shown: "OWN" },
  "stays off the screen after the user leaves": { leave: true },
  "stays closed when storage did not get the message": { messageCount: 0 },
}) as [string, { typed?: string; own?: string; shown?: string; leave?: boolean; messageCount?: number }][]) {
  test(`a new conversation whose first reply fails on another subscription ${name}`, async (t) => {
    const { app, rows, flush } = busyWorkspace(t, 2, [], () => ({ draft: "", draftRevision: 0, drafts: {}, rows: [] }));
    const { scope } = app;
    const opened: string[] = [];
    const loaded: string[] = [];
    const reads = { lists: 0 };
    Object.assign(scope, {
      agentBackendForModel: () => "claude_session",
      automaticTargets: () => [{}],
      handoffLaunch: () => ({ agentBackend: "claude_session", model: "fixture", accountId: "other" }),
      modelsRef: { current: [{ id: "fixture", agentBackend: "claude_session", defaultEffort: "low", reasoningEfforts: [] }] },
      loadConversations: () => { reads.lists += 1; return Promise.resolve(rows); },
      openConversation: (id: string) => {
        opened.push(id);
        scope.currentConversationIdRef.current = id;
        return Promise.resolve(null);
      },
      loadMessages: (id: string) => { loaded.push(id); return Promise.resolve(); },
      resolvePendingNewTurnConversation: (turn: { conversationId: string | null }, id: string) => { turn.conversationId = id; },
    });
    scope.currentConversationIdRef.current = null;
    app.flags.agentChat = true;
    void app.rebuild().sendMessage("FIRST", null);
    await flush();
    const id = app.calls[0].conversationId;
    assert.ok(id);
    rows.push({ id, projectId: 1, messageCount: change.messageCount ?? 2, workflowMode: "build", draft: change.own ?? "" } as typeof rows[number]);
    scope.draftRef.current = change.typed ?? "";
    if (change.leave) {
      scope.currentConversationIdRef.current = "b";
      scope.draftRef.current = "OTHER";
    }
    reads.lists = 0;
    app.calls[0].result.reject(new Error("provider failed"));
    await flush();
    assert.equal(reads.lists, 1);
    assert.deepEqual(opened, change.shown ? [id] : []);
    assert.deepEqual(loaded, opened);
    assert.equal(scope.currentConversationIdRef.current, change.leave ? "b" : change.shown ? id : null);
    assert.equal(scope.draftRef.current, change.leave ? "OTHER" : change.shown ?? "");
    assert.equal(app.held.has(id), true, "the route still needs its proof");
  });
}

type NewTurnRoute = "another subscription" | "the default account";

/** The first message of a new conversation is out, and its reply is pending in the empty composer. */
async function pendingNewConversation(t: test.TestContext, route: NewTurnRoute, references: string[] = []) {
  const { app, rows, flush } = busyWorkspace(t, 2, [], () => ({ draft: "", draftRevision: 0, drafts: {}, rows: [] }));
  const { scope } = app;
  const view = { left: false };
  const opened: string[] = [];
  const created: string[] = [];
  const saves: [string, string][] = [];
  const stash = new Map<string, string>();
  let scopes = new Map([[referenceScope(null, 1), references]]);
  const another = route === "another subscription";
  Object.assign(scope, {
    agentBackendForModel: () => "claude_session",
    usageLimitMemory: { isLimited: () => another }, automaticTargets: () => [{}],
    handoffLaunch: () => ({ agentBackend: "claude_session", model: "fixture", accountId: "other" }),
    modelsRef: { current: [{ id: "fixture", agentBackend: "claude_session", defaultEffort: "low", reasoningEfforts: [] }] },
    navigationIsCurrent: () => !view.left,
    openConversation: (id: string) => {
      opened.push(id);
      scope.currentConversationIdRef.current = id;
      return Promise.resolve(null);
    },
    createConversationDraft: (text: string) => {
      created.push(text);
      scope.currentConversationIdRef.current = "typed";
    },
    moveReferences: (from: string, to: string) => { scopes = movedReferences(scopes, from, to); },
    conversationTargetForNewInput: () => scope.currentConversationIdRef.current,
    browserDraftStashStorage: () => ({
      getItem: (key: string) => stash.get(key) ?? null,
      setItem: (key: string, value: string) => { stash.set(key, value); },
    }),
  });
  app.storage.setConversationDraft = ({ conversationId, draft }) => {
    saves.push([conversationId, draft]);
    return Promise.resolve(null);
  };
  scope.currentConversationIdRef.current = null;
  app.flags.agentChat = true;
  const handlers = app.rebuild();
  void handlers.sendMessage("FIRST", null);
  await flush();
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].conversationId !== null, another);
  const id = app.calls[0].conversationId ?? "new";
  return {
    app, scope, handlers, id, opened, created, saves, flush,
    text: () => scope.draftRef.current,
    referencesOf: (conversationId: string | null) => scopes.get(referenceScope(conversationId, 1)) ?? [],
    addReference: (reference: string) => { scopes = new Map(scopes).set(referenceScope(null, 1), [reference]); },
    stashed: () => readDraftStash(scope.browserDraftStashStorage(), referenceScope(null, 1)).map((item) => item.text),
    /** What the saved drafts of the project have if Halv closes now and opens again. */
    reopened() {
      const copy = new Map(stash);
      const storage = {
        getItem: (key: string) => copy.get(key) ?? null,
        setItem: (key: string, value: string) => { copy.set(key, value); },
      };
      recoverWaitingDrafts(storage);
      return readDraftStash(storage, referenceScope(null, 1)).map((item) => item.text);
    },
    /** What each way out of the empty composer does. */
    open(conversationId: string | null) {
      handlers.switchComposerDraft(conversationId);
      scope.currentConversationIdRef.current = conversationId;
      view.left = true;
    },
    async end(reply: "succeeds" | "fails" | "is refused") {
      if (reply !== "is refused") {
        rows.push({ id, projectId: 1, messageCount: 2, workflowMode: "build", draft: "" } as typeof rows[number]);
        app.transcripts.set(id, [{ role: "user", content: "FIRST", createdAt: new Date(Date.now() + 1000).toISOString() }]);
      }
      if (reply === "succeeds") app.calls[0].result.resolve({ conversationId: id });
      else app.calls[0].result.reject(new Error("provider failed"));
      await flush();
    },
  };
}

for (const route of ["another subscription", "the default account"] as const) {
  for (const reply of ["succeeds", "fails"] as const) {
    test(`a new conversation opens with the text typed before its first reply on ${route} ${reply}`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      turn.handlers.setDraft("N");
      turn.handlers.setDraft("NEXT");
      await turn.end(reply);
      assert.deepEqual(turn.created, []);
      assert.deepEqual(turn.opened, [turn.id]);
      assert.equal(turn.text(), "NEXT");
      await delay(320);
      assert.deepEqual(turn.saves, [[turn.id, "NEXT"]]);
      assert.deepEqual(turn.app.calls.map((call) => call.text), ["FIRST"]);
      assert.equal(turn.app.held.has(turn.id), route === "another subscription", "the route still needs its proof");
    });

    test(`a new conversation opens after its first reply on ${route} ${reply} although the user deleted the typed text`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      turn.handlers.setDraft("typo");
      turn.handlers.setDraft("");
      await turn.end(reply);
      assert.deepEqual([turn.created, turn.opened, turn.text()], [[], [turn.id], ""]);
    });

    test(`a reference picked before the first reply on ${route} ${reply} goes to the new conversation`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      turn.handlers.setDraft("@Aud");
      turn.addReference("audit");
      turn.handlers.setDraft("");
      await turn.end(reply);
      assert.deepEqual([turn.created, turn.opened], [[], [turn.id]]);
      assert.deepEqual([turn.referencesOf(turn.id), turn.referencesOf(null)], [["audit"], []]);
    });

    test(`text typed before the user opens another conversation waits in the new one when its reply on ${route} ${reply}`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      turn.handlers.setDraft("NEXT");
      turn.addReference("audit");
      turn.open("b");
      turn.handlers.setDraft("OTHER");
      await turn.end(reply);
      assert.deepEqual([turn.created, turn.opened], [[], []]);
      assert.equal(turn.scope.currentConversationIdRef.current, "b");
      assert.equal(turn.text(), "OTHER");
      assert.equal(turn.scope.draftsByConversationRef.current.get(turn.id), "NEXT");
      assert.deepEqual([turn.referencesOf(turn.id), turn.referencesOf(null)], [["audit"], []]);
      await delay(320);
      assert.deepEqual(turn.saves.sort(), [["b", "OTHER"], [turn.id, "NEXT"]].sort());
    });
  }

  test(`a reference chosen before a first message on ${route} fails goes to its conversation`, async (t) => {
    const turn = await pendingNewConversation(t, route, ["audit"]);
    await turn.end("fails");
    assert.deepEqual(turn.opened, [turn.id]);
    assert.deepEqual([turn.referencesOf(turn.id), turn.referencesOf(null)], [["audit"], []]);
  });

  test(`text typed after New chat does not go to the conversation that waits for ${route}`, async (t) => {
    const turn = await pendingNewConversation(t, route);
    turn.handlers.setDraft("NEXT");
    turn.open(null);
    assert.equal(turn.text(), "");
    turn.handlers.setDraft("OTHER");
    assert.deepEqual(turn.created, ["OTHER"]);
    await turn.end("succeeds");
    assert.deepEqual(turn.opened, []);
    assert.equal(turn.scope.draftsByConversationRef.current.get(turn.id), "NEXT");
  });

  for (const leaves of ["before", "after"] as const) {
    test(`text typed during a first message that ${route} refuses stays in the project when the user leaves ${leaves} the end`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      turn.handlers.setDraft("NEXT");
      if (leaves === "before") turn.open("b");
      await turn.end("is refused");
      if (leaves === "after") {
        assert.equal(turn.text(), "NEXT");
        turn.open("b");
      }
      assert.deepEqual([turn.created, turn.opened], [[], []]);
      assert.deepEqual(turn.stashed(), ["NEXT"]);
    });
  }

  for (const view of ["the same view", "another view"] as const) {
    test(`text typed during a first message on ${route} is there after a restart from ${view}`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      turn.handlers.setDraft("N");
      turn.handlers.setDraft("NEXT");
      if (view === "another view") turn.open("b");
      assert.deepEqual(turn.reopened(), ["NEXT"]);
      assert.deepEqual(turn.stashed(), [], "the project does not show the copy during the wait");
      await turn.end("succeeds");
      assert.deepEqual(turn.reopened(), ["NEXT"], "storage does not have the text yet");
      await delay(320);
      assert.deepEqual(turn.saves, [[turn.id, "NEXT"]]);
      assert.deepEqual([turn.reopened(), turn.created], [[], []]);
    });
  }

  test(`the copy of text typed during a first message on ${route} goes away with the text`, async (t) => {
    const turn = await pendingNewConversation(t, route);
    turn.handlers.setDraft("typo");
    assert.deepEqual(turn.reopened(), ["typo"]);
    turn.handlers.setDraft("");
    assert.deepEqual(turn.reopened(), []);
  });

  test(`the copy of text typed during a first message on ${route} stays until a save succeeds`, async (t) => {
    const turn = await pendingNewConversation(t, route);
    const save = turn.app.storage.setConversationDraft;
    turn.app.storage.setConversationDraft = () => Promise.reject(new Error("the disk is full"));
    turn.handlers.setDraft("NEXT");
    await turn.end("succeeds");
    await delay(320);
    assert.deepEqual(turn.reopened(), ["NEXT"]);
    turn.app.storage.setConversationDraft = save;
    turn.handlers.setDraft("NEXT TEXT");
    await delay(320);
    assert.deepEqual([turn.saves, turn.reopened()], [[[turn.id, "NEXT TEXT"]], []]);
  });

  test(`no copy stays when the user sends the text as soon as the conversation on ${route} opens`, async (t) => {
    const turn = await pendingNewConversation(t, route);
    turn.handlers.setDraft("NEXT");
    await turn.end("succeeds");
    turn.app.held.clear();
    turn.handlers.submitComposer();
    await turn.flush();
    await delay(320);
    assert.equal(turn.text(), "");
    assert.deepEqual(turn.reopened(), []);
  });

  test(`a message queued during a first message on ${route} is there after a restart`, async (t) => {
    const turn = await pendingNewConversation(t, route);
    turn.handlers.setDraft("NEXT");
    await turn.handlers.handleQueueMessage("NEXT", [], [], null, false);
    assert.deepEqual(turn.reopened(), ["NEXT"]);
    await turn.end("fails");
    assert.deepEqual(turn.reopened(), [], "the queue of the conversation has the message");
  });

  for (const stored of [true, false]) {
    test(`text with an image is not lost when ${route} refuses the first message in another view and storage ${stored ? "accepts" : "refuses"} a draft`, async (t) => {
      const turn = await pendingNewConversation(t, route);
      const drafts: { conversationId: string; draft: string }[] = [];
      turn.app.storage.createConversationDraft = (row) => {
        drafts.push(row);
        return stored ? Promise.resolve({ id: row.conversationId, draft: row.draft }) : Promise.reject(new Error("the disk is full"));
      };
      const images = queueItem(null).attachments;
      turn.handlers.setDraft("NEXT");
      turn.handlers.setDraftAttachments(images);
      turn.open("b");
      await turn.end("is refused");
      assert.deepEqual(drafts.map((row) => row.draft), ["NEXT"]);
      const [{ conversationId }] = drafts;
      assert.equal(turn.scope.currentConversationIdRef.current, "b");
      if (stored) assert.deepEqual(turn.scope.draftAttachmentsByConversationRef.current.get(conversationId), images);
      assert.deepEqual([turn.stashed(), turn.reopened()], stored ? [[], []] : [["NEXT"], ["NEXT"]]);
    });
  }

  test(`a message queued before the first reply on ${route} fails stays with the new conversation`, async (t) => {
    const turn = await pendingNewConversation(t, route);
    turn.handlers.setDraft("NEXT");
    await turn.handlers.handleQueueMessage("NEXT", [], [], null, false);
    assert.equal(turn.text(), "");
    await turn.end("fails");
    assert.deepEqual(turn.app.queuedRef.current.map((item) => [item.text, item.conversationId]), [["NEXT", turn.id]]);
    assert.equal(turn.app.heldQueues.has(turn.id), true);
    assert.deepEqual(turn.app.calls.map((call) => call.text), ["FIRST"]);
  });
}

for (const accepted of [true, false]) {
  test(`the first conversation can send while the worktree works (${accepted ? "after" : "before"} storage accepts)`, async (t) => {
    const { app, handlers, flush, saved, queued, commit } = await refusedNext(t, 2);
    void handlers.handleRunInNewWorktree();
    await flush();
    if (accepted) await commit(1);
    await handlers.sendMessage("LATER", "a");
    await flush();
    assert.deepEqual(app.calls.slice(2).map((call) => call.text), accepted ? ["LATER"] : []);
    if (accepted) {
      app.calls[2].result.resolve({ conversationId: "a" });
      await flush();
    } else {
      await commit(1);
      app.calls[1].result.resolve({ conversationId: "w" });
      await flush();
    }
    assert.deepEqual(app.calls.slice(2).map((call) => call.text), accepted ? ["LATER", "TAIL"] : ["LATER"]);
    assert.equal(queued().includes("NEXT"), false);
    assert.equal((await saved()).includes("NEXT"), false);
  });
}

test("a new worktree for the same empty conversation sends the queued message once", async (t) => {
  const { app, handlers, flush, saved, queued, commit } = await refusedNext(t, 0);
  void handlers.handleRunInNewWorktree();
  await flush();
  assert.deepEqual(queued(), ["NEXT", "TAIL"], "no copy joins the queue");
  assert.deepEqual([app.calls[1].conversationId, app.calls[1].heldQueueId], ["a", "NEXT"]);
  await commit(1);
  app.calls[1].result.resolve({ conversationId: "a" });
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["NEXT", "NEXT", "TAIL"]);
  assert.deepEqual(await saved(), ["TAIL"]);
});

test("a failed first send that joined the queue goes to the new worktree once", async (t) => {
  const { app, handlers, flush, queued } = busyWorkspace(t, 0, []);
  void handlers.sendMessage("FIRST", "a", { clearComposerDraft: true });
  await flush();
  app.scope.draftsByConversationRef.current.set("a", "Newer text");
  app.calls[0].result.reject(new Error("workspace is busy"));
  await flush();
  assert.deepEqual(queued(), ["FIRST"]);
  void handlers.handleRunInNewWorktree();
  await flush();
  assert.deepEqual(queued(), ["FIRST"]);
  assert.deepEqual(app.calls.map((call) => call.text), ["FIRST", "FIRST"]);
  app.calls[1].result.resolve({ conversationId: "a" });
  await flush();
  assert.deepEqual(queued(), []);
  assert.equal(app.calls.length, 2);
});

for (const newerText of [undefined, "Newer text"]) {
  const place = newerText ? "queue" : "composer";
  test(`a first message whose turn fails goes back to the ${place} only when storage does not have it`, async (t) => {
    for (const stored of [true, false]) {
      const { app, flush, queued, rows } = busyWorkspace(t, 0, []);
      const drafts = app.scope.draftsByConversationRef.current;
      drafts.set("a", "FIRST");
      Object.assign(app.scope, {
        clearComposerDraftLocally: (id: string) => { drafts.delete(id); },
        restoreComposerDraftLocally: (id: string, text: string) => { drafts.set(id, text); },
      });
      const handlers = app.rebuild();
      void handlers.sendMessage("FIRST", "a", { clearComposerDraft: true });
      await flush();
      app.calls[0].result.reject(new Error("workspace is busy"));
      await flush();
      assert.equal(drafts.get("a"), "FIRST");
      void handlers.handleRunInNewWorktree();
      await flush();
      assert.deepEqual(app.calls.map((call) => [call.text, call.conversationId]), [["FIRST", "a"], ["FIRST", "a"]]);
      assert.equal(drafts.get("a"), undefined);
      if (newerText) drafts.set("a", newerText);
      if (stored) {
        app.transcripts.set("a", [{ role: "user", content: "FIRST", createdAt: new Date().toISOString() }]);
        app.scope.conversationsRef.current = rows.map((row) => row.id === "a" ? { ...row, draftOnly: false, messageCount: 1 } : row);
      }
      app.calls[1].result.reject(new Error("provider failed"));
      await flush();
      assert.deepEqual({ draft: drafts.get("a"), queue: queued() }, {
        draft: newerText ?? (stored ? undefined : "FIRST"), queue: !stored && newerText ? ["FIRST"] : [],
      });
      if (!stored) continue;
      void handlers.sendMessage("LATER", "a");
      await flush();
      assert.deepEqual(app.calls.slice(2).map((call) => call.text), ["LATER"]);
    }
  });
}

for (const text of ["SECOND", "FIRST"]) {
  test(`an older stored message does not hide the refused text ${text}`, async (t) => {
    const { app, flush } = busyWorkspace(t, 0, []);
    const drafts = app.scope.draftsByConversationRef.current;
    Object.assign(app.scope, {
      clearComposerDraftLocally: (id: string) => { drafts.delete(id); },
      restoreComposerDraftLocally: (id: string, draft: string) => { drafts.set(id, draft); },
      loadConversations: () => Promise.reject(new Error("the list is not available")),
    });
    const handlers = app.rebuild();
    drafts.set("a", "FIRST");
    void handlers.sendMessage("FIRST", "a", { clearComposerDraft: true });
    await flush();
    app.transcripts.set("a", [{ role: "user", content: "FIRST", createdAt: new Date().toISOString() }]);
    app.calls[0].result.reject(new Error("provider failed"));
    await flush();
    assert.equal(drafts.get("a"), undefined);
    await delay(5);
    drafts.set("a", text);
    void handlers.sendMessage(text, "a", { clearComposerDraft: true });
    await flush();
    app.calls[1].result.reject(new Error("storage refused the message"));
    await flush();
    assert.deepEqual(app.calls.map((call) => call.text), ["FIRST", text]);
    assert.equal(drafts.get("a"), text);
  });
}

for (const messageCount of [0, 2]) {
  const target = messageCount ? null : "a";
  test(`a worktree retry stays in the background after the user leaves a conversation with ${messageCount} messages`, async (t) => {
    const { app, flush, rows } = busyWorkspace(t, messageCount, []);
    const { scope } = app;
    const screen: unknown[] = [];
    const references: unknown[] = [];
    let visit = 0;
    Object.assign(scope, {
      currentChatVisit: () => visit,
      openConversation: (id: string, options: { activate?: boolean }) => {
        if (options.activate !== false) screen.push(id);
        return Promise.resolve(null);
      },
      startNewConversationForProject: () => { screen.push("new"); },
      setSelectedWorkspaceId: (id: string) => { screen.push(id); },
      loadWorkspaces: () => { screen.push("workspaces"); return Promise.resolve([]); },
      setReferenceIds: (ids: string[]) => { references.push(ids); },
    });
    const handlers = app.rebuild();
    void handlers.sendMessage("FIRST", "a", { clearComposerDraft: true, referenceIds: ["b"] });
    await flush();
    app.calls[0].result.reject(new Error("workspace is busy"));
    await flush();
    app.clearedComposers.length = 0;
    references.length = 0;
    const list = deferred<object[]>();
    scope.loadConversations = () => list.promise;
    scope.createWorktreeWithSetup = () => {
      visit = 1;
      scope.currentConversationIdRef.current = "b";
      return Promise.resolve({ id: "worktree" });
    };
    void app.rebuild().handleRunInNewWorktree();
    await flush();
    const otherRetry = { conversationId: "b" };
    scope.workspaceBusyRetryRef.current = otherRetry;
    list.resolve(rows);
    await flush();
    assert.deepEqual(app.calls.slice(1).map((call) => [call.text, call.conversationId]), [["FIRST", target]]);
    if (messageCount) assert.equal(app.calls[1].workspaceId, "worktree");
    assert.deepEqual(screen, []);
    assert.deepEqual(references, []);
    assert.deepEqual(app.clearedComposers, []);
    assert.strictEqual(scope.workspaceBusyRetryRef.current, otherRetry);
  });
}

const RETRY_REFUSED = "The message did not run in a new worktree. It is still in its first conversation.";
const PICTURE = { id: "picture", name: "picture.png", mediaType: "image/png", sizeBytes: 1, data: "" } as const;

/** FIRST fails in a busy workspace. The user leaves "a" while its new worktree starts. */
async function leftRetry(t: test.TestContext, { typed, attachments = [], items = [], messageCount = 2 }: {
  messageCount?: number; typed?: string; attachments?: QueuedMessage["attachments"]; items?: QueuedMessage[];
}) {
  const busy = busyWorkspace(t, messageCount, items);
  const { app, flush } = busy;
  const { scope } = app;
  let visit = 0;
  const drafts = scope.draftsByConversationRef.current;
  const draftAttachments = scope.draftAttachmentsByConversationRef.current;
  Object.assign(scope, {
    currentChatVisit: () => visit,
    clearComposerDraftLocally: (id: string) => { drafts.set(id, ""); draftAttachments.set(id, []); },
    restoreComposerDraftLocally: (id: string, text: string, files: unknown[]) => {
      drafts.set(id, text);
      draftAttachments.set(id, files);
    },
    createWorktreeWithSetup: () => {
      visit = 1;
      scope.currentConversationIdRef.current = "b";
      return Promise.resolve({ id: "worktree" });
    },
  });
  const handlers = app.rebuild();
  drafts.set("a", "FIRST");
  void handlers.sendMessage("FIRST", "a", { clearComposerDraft: true, attachments });
  await flush();
  app.calls[0].result.reject(new Error("workspace is busy"));
  await flush();
  if (typed) drafts.set("a", typed);
  const retry = async () => {
    void app.rebuild().handleRunInNewWorktree();
    await flush();
  };
  return { ...busy, handlers, drafts, draftAttachments, retry };
}

test("a background retry that storage refuses waits before newer text in its first conversation", async (t) => {
  const { app, handlers, flush, drafts, queued, saved, retry } = await leftRetry(t, {
    typed: "NEWER", attachments: [PICTURE], items: ordinary("TAIL"),
  });
  await retry();
  assert.equal(app.calls[1].conversationId, null);
  assert.deepEqual(app.workspaceErrors, []);
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.equal(drafts.get("a"), "NEWER");
  assert.deepEqual(queued(), ["FIRST", "TAIL"]);
  assert.deepEqual(await saved(), ["FIRST", "TAIL"]);
  assert.deepEqual(app.queuedRef.current[0].attachments, [PICTURE]);
  assert.equal(app.heldQueues.has("a"), true);
  assert.deepEqual(app.workspaceErrors, [`${RETRY_REFUSED} Error: storage refused the message`]);
  void handlers.sendMessage("NEWER", "a");
  await flush();
  assert.equal(app.calls[2].text, "FIRST");
});

test("a background retry that storage refuses is not queued when the draft has it", async (t) => {
  const { app, flush, drafts, queued, retry } = await leftRetry(t, { attachments: [PICTURE] });
  await retry();
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.equal(drafts.get("a"), "FIRST");
  assert.deepEqual(queued(), []);
  assert.deepEqual(app.workspaceErrors, [`${RETRY_REFUSED} Error: storage refused the message`]);
});

test("a background retry that Stop ends before the CLI has it goes back to its first conversation", async (t) => {
  const { app, flush, drafts, queued, saved, retry } = await leftRetry(t, { typed: "NEWER" });
  const cleared: string[] = [];
  app.storage.setConversationDraft = ({ conversationId }) => { cleared.push(conversationId); return Promise.resolve(null); };
  await retry();
  assert.equal(app.calls[1].unsentDraft, "FIRST");
  const rows = app.scope.conversationsRef.current;
  app.storage.listConversations = () => Promise.resolve([
    ...rows, { id: "w", workspaceId: "worktree", draftOnly: true, draft: app.calls[1].unsentDraft },
  ]);
  app.calls[1].result.resolve({ conversationId: "w", promptNotDelivered: true });
  await flush();
  assert.equal(drafts.get("a"), "NEWER");
  assert.deepEqual(queued(), ["FIRST"]);
  assert.deepEqual(await saved(), ["FIRST"]);
  assert.deepEqual(cleared, ["w"], "the message is not also a draft in the worktree");
  assert.deepEqual(app.workspaceErrors, [RETRY_REFUSED]);
});

for (const change of ["text", "picture"] as const) {
  test(`a background retry that storage refuses is queued after the user removes the ${change} from the draft`, async (t) => {
    const { app, flush, drafts, draftAttachments, queued, retry } = await leftRetry(t, { attachments: [PICTURE] });
    await retry();
    if (change === "text") drafts.set("a", "FIRST but different");
    else draftAttachments.set("a", []);
    app.calls[1].result.reject(new Error("storage refused the message"));
    await flush();
    assert.deepEqual(queued(), ["FIRST"]);
    assert.deepEqual(app.queuedRef.current[0].attachments, [PICTURE]);
  });
}

for (const stayed of [false, true]) {
  test(`a worktree retry that cannot start because another new conversation starts is not lost after the user ${stayed ? "stays" : "leaves"}`, async (t) => {
    const { app, queued, retry } = await leftRetry(t, { typed: "NEWER" });
    const opened: unknown[] = [];
    app.scope.startNewConversationForProject = () => { opened.push("new"); };
    if (stayed) app.scope.createWorktreeWithSetup = () => Promise.resolve({ id: "worktree" });
    // The fixture fails if the message also goes to the queue of new conversations.
    const { options } = app.scope.workspaceBusyRetryRef.current as { options: { queueIfPending?: boolean } };
    options.queueIfPending = true;
    app.scope.conversationSendRoute = (id) => id === null ? "queue" : "send";
    await retry();
    assert.equal(app.calls.length, 1);
    assert.deepEqual(queued(), ["FIRST"]);
    assert.deepEqual(app.workspaceErrors, [RETRY_REFUSED]);
    assert.deepEqual(opened, []);
  });
}

test("a retry that storage refuses in an empty conversation stays in its queue after the user leaves", async (t) => {
  const { app, flush, drafts, queued, saved, retry } = await leftRetry(t, { typed: "NEWER", messageCount: 0 });
  await retry();
  assert.deepEqual(app.calls.slice(1).map((call) => [call.text, call.conversationId]), [["FIRST", "a"]]);
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.equal(drafts.get("a"), "NEWER");
  assert.deepEqual(queued(), ["FIRST"]);
  assert.deepEqual(await saved(), ["FIRST"]);
  assert.equal(app.heldQueues.has("a"), true);
});

for (const place of ["w", "a"]) {
  test(`a background retry is not queued when conversation "${place}" has the message`, async (t) => {
    const { app, flush, rows, queued, retry } = await leftRetry(t, { typed: "NEWER" });
    await retry();
    app.storage.listConversations = () => Promise.resolve([...rows, { id: "w", workspaceId: "worktree", messageCount: 1 }]);
    app.transcripts.set(place, [{ role: "user", content: "FIRST", createdAt: new Date(Date.now() + 1000).toISOString() }]);
    app.calls[1].result.reject(new Error("no credential"));
    await flush();
    assert.deepEqual(queued(), []);
    assert.deepEqual(app.workspaceErrors, []);
  });
}

test("a background retry that storage refuses leaves no copy in the reserved draft", async (t) => {
  const { app, flush, rows, queued, retry } = await leftRetry(t, { typed: "NEWER" });
  const removed: string[] = [];
  app.scope.removeDraftConversation = (id) => { removed.push(id); };
  await retry();
  app.storage.listConversations = () => Promise.resolve([
    ...rows, { id: "w", workspaceId: "worktree", messageCount: 0, draftOnly: true, draft: "FIRST" },
  ]);
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.deepEqual(queued(), ["FIRST"]);
  assert.deepEqual(removed, ["w"]);
});

test("a background retry that storage refuses stays behind a message in flight", async (t) => {
  const { app, handlers, flush, queued, saved, retry } = await leftRetry(t, { typed: "NEWER" });
  await retry();
  app.queuedRef.current = ordinary("ACTIVE", "TAIL");
  handlers.setQueueHeld("a", true);
  handlers.setQueueHeld("a", false);
  handlers.dispatchNextQueuedMessage("a");
  await flush();
  assert.equal(app.calls[2].heldQueueId, "ACTIVE");
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.deepEqual(queued(), ["ACTIVE", "FIRST", "TAIL"]);
  assert.deepEqual(await saved(), ["ACTIVE", "FIRST", "TAIL"]);
});

test("a queued message that a background worktree refuses shows the error", async (t) => {
  const { app, flush, queued } = await refusedNext(t, 2);
  let visit = 0;
  Object.assign(app.scope, {
    currentChatVisit: () => visit,
    createWorktreeWithSetup: () => {
      visit = 1;
      app.scope.currentConversationIdRef.current = "b";
      return Promise.resolve({ id: "worktree" });
    },
  });
  void app.rebuild().handleRunInNewWorktree();
  await flush();
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.deepEqual(queued(), ["NEXT", "TAIL"]);
  assert.deepEqual(app.workspaceErrors, [`${RETRY_REFUSED} Error: storage refused the message`]);
});

test("a queued message that the user removed does not go to a new worktree", async (t) => {
  const { app, handlers, flush } = await refusedNext(t, 2);
  handlers.handleRemoveQueued("NEXT");
  void handlers.handleRunInNewWorktree();
  await flush();
  assert.equal(app.calls.length, 1);
  assert.deepEqual(app.worktrees, []);
  assert.deepEqual(app.notices.slice(-1), ["Error: The failed message is no longer available to retry."]);
});

test("a queued message that the user removes while the worktree starts is not sent", async (t) => {
  const { app, handlers, flush, queued } = await refusedNext(t, 0);
  const bound: unknown[] = [];
  app.scope.ipc.workspace.bindConversation = (...args: unknown[]) => { bound.push(args); return Promise.resolve(); };
  app.scope.createWorktreeWithSetup = () => {
    handlers.handleRemoveQueued("NEXT");
    return Promise.resolve({ id: "worktree" });
  };
  void app.rebuild().handleRunInNewWorktree();
  await flush();
  assert.equal(app.calls.length, 1);
  assert.deepEqual(bound, []);
  assert.deepEqual(queued(), ["TAIL"]);
  assert.equal(app.heldQueues.has("a"), true);
  assert.equal(app.scope.workspaceBusyRetryRef.current, null);
  assert.deepEqual(app.notices.slice(-1), ["Error: The failed message is no longer available to retry."]);
});

test("a message in transfer stays out of the queue on screen when the user sends another one", async (t) => {
  const { app, flush, saved, queued, commit } = await refusedNext(t, 2);
  let shown: string[] = [];
  app.scope.setQueuedMessages = (items) => { shown = items.map((item) => item.text); };
  const handlers = app.rebuild();
  void handlers.handleRunInNewWorktree();
  await flush();
  assert.deepEqual(shown, ["TAIL"]);
  await handlers.sendMessage("LATER", "a");
  await flush();
  assert.deepEqual(shown, ["LATER", "TAIL"]);
  handlers.handleEditQueued("NEXT");
  assert.deepEqual(app.composer, []);
  assert.deepEqual(queued(), ["NEXT", "LATER", "TAIL"]);
  await commit(1);
  app.calls[1].result.resolve({ conversationId: "w" });
  await flush();
  assert.deepEqual(app.calls.map((call) => call.text), ["NEXT", "NEXT", "LATER"]);
  assert.deepEqual(await saved(), ["LATER", "TAIL"]);
});

/** A composer that keeps its text, its attachments and its references. */
function stoppedChat(t: test.TestContext, messageCount: number, items: QueuedMessage[] = []) {
  const busy = busyWorkspace(t, messageCount, items);
  const { scope } = busy.app;
  const drafts = scope.draftsByConversationRef.current;
  const files = scope.draftAttachmentsByConversationRef.current;
  const savedDrafts: string[] = [];
  let references = ["reference"];
  Object.assign(scope, {
    clearComposerDraftLocally: (id: string) => { drafts.set(id, ""); files.set(id, []); },
    restoreComposerDraftLocally: (id: string, text: string, attachments: unknown[]) => {
      drafts.set(id, text);
      files.set(id, attachments);
    },
    setReferenceIds: (change: string[] | ((current: string[]) => string[])) => {
      references = typeof change === "function" ? change(references) : change;
    },
    persistConversationDraft: (id: string, text: string) => {
      savedDrafts.push(text);
      return Promise.resolve(null);
    },
  });
  const handlers = busy.app.rebuild();
  const send = async (text: string, options: object = {}) => {
    drafts.set("a", text);
    const sent = handlers.sendMessage(text, "a", {
      clearComposerDraft: true, attachments: [PICTURE], referenceIds: ["reference"], ...options,
    });
    await busy.flush();
    return sent;
  };
  /** Stop finds the message in the app, or in the backend before the CLI has it. */
  const stop = async (place: StopPlace) => {
    await handlers.handleCancel();
    if (place === "backend") {
      busy.app.calls.at(-1)?.result.resolve({ conversationId: "a", promptNotDelivered: true });
    }
    await busy.flush();
  };
  const composer = () => ({ text: drafts.get("a"), attachments: files.get("a") as unknown, references });
  return { ...busy, handlers, drafts, savedDrafts, send, stop, composer };
}
type StopPlace = "app" | "backend";

for (const place of ["app", "backend"] as const) {
  for (const messageCount of [0, 2]) {
    const where = `${messageCount ? "an ongoing" : "a new"} conversation, Stop in the ${place}`;
    const holdInApp = (app: ReturnType<typeof stoppedChat>["app"]) => {
      if (place === "app") app.workspace.result = deferred<null>().promise;
    };

    test(`a message that did not reach the CLI returns to the composer: ${where}`, async (t) => {
      const { app, send, stop, composer, savedDrafts, queued } = stoppedChat(t, messageCount);
      holdInApp(app);
      const sent = send("FIRST");
      await setImmediate();
      assert.deepEqual(composer(), { text: "", attachments: [], references: [] });
      await stop(place);
      assert.notEqual(await sent, true, "the message is not reported as sent");
      assert.deepEqual(composer(), { text: "FIRST", attachments: [PICTURE], references: ["reference"] });
      assert.deepEqual(savedDrafts, ["FIRST"]);
      assert.deepEqual(queued(), []);
      assert.equal(app.calls.length, place === "app" ? 0 : 1);
    });

    test(`text typed after Send stays, and the stopped message waits once: ${where}`, async (t) => {
      const { app, handlers, drafts, send, stop, composer, queued, saved, flush } = stoppedChat(t, messageCount);
      holdInApp(app);
      void send("FIRST");
      await setImmediate();
      drafts.set("a", "TYPED");
      await stop(place);
      assert.equal(composer().text, "TYPED");
      assert.deepEqual(queued(), ["FIRST"]);
      assert.deepEqual(await saved(), ["FIRST"]);
      const [waiting] = app.queuedRef.current;
      assert.deepEqual([waiting.attachments, waiting.referenceIds, waiting.editableText], [[PICTURE], ["reference"], "FIRST"]);
      assert.equal(app.heldQueues.has("a"), true);
      assert.equal(handlers.dispatchNextQueuedMessage("a"), false);

      const before = app.calls.length;
      app.workspace.result = Promise.resolve(null);
      void handlers.sendMessage("TYPED", "a", { clearComposerDraft: true });
      // The send saves the queue first. `flush` does not wait for that write.
      const deadline = Date.now() + 5_000;
      while (app.calls.length === before && Date.now() < deadline) await setImmediate();
      assert.ok(app.calls.length > before, "the next send did not send the stopped message within 5 seconds");
      await flush();
      assert.deepEqual(app.calls.slice(before).map((call) => call.text), ["FIRST"]);
      assert.deepEqual(queued(), ["FIRST", "TYPED"]);
    });

    test(`messages queued behind a stopped message wait: ${where}`, async (t) => {
      const { app, handlers, send, stop, composer, queued, saved } = stoppedChat(t, messageCount, ordinary("TAIL"));
      holdInApp(app);
      void send("FIRST");
      await setImmediate();
      await stop(place);
      assert.equal(composer().text, "FIRST");
      assert.deepEqual(queued(), ["TAIL"]);
      assert.deepEqual(await saved(), ["TAIL"]);
      assert.equal(app.heldQueues.has("a"), true);
      assert.equal(handlers.dispatchNextQueuedMessage("a"), false);
    });
  }

  test(`a queued message that did not reach the CLI stays once in its queue: Stop in the ${place}`, async (t) => {
    const { app, handlers, drafts, stop, composer, queued, saved, flush } = stoppedChat(t, 2, ordinary("NEXT", "TAIL"));
    drafts.set("a", "");
    if (place === "app") app.workspace.result = deferred<null>().promise;
    handlers.dispatchNextQueuedMessage("a");
    await flush();
    await stop(place);
    assert.equal(composer().text, "");
    assert.deepEqual(queued(), ["NEXT", "TAIL"]);
    assert.deepEqual(await saved(), ["NEXT", "TAIL"]);
    assert.equal(app.heldQueues.has("a"), true);
    assert.equal(app.calls.length, place === "app" ? 0 : 1);
  });
}

test("a stopped message returns to its conversation after the user leaves", async (t) => {
  const { app, drafts, send, stop, composer } = stoppedChat(t, 2);
  void send("FIRST", { referenceIds: [] });
  await setImmediate();
  const { currentConversationIdRef } = app.scope;
  currentConversationIdRef.current = "a";
  await app.handleCancel();
  currentConversationIdRef.current = "b";
  app.calls[0].result.resolve({ conversationId: "a", promptNotDelivered: true });
  await stop("app");
  assert.equal(composer().text, "FIRST");
  assert.equal(drafts.get("b") ?? "", "");
});

for (const place of ["a", "b"]) {
  for (const stopped of [true, false]) {
    test(`messages queued behind a refused message wait: "${place}" on screen, ${stopped ? "after" : "without"} Stop`, async (t) => {
      const { app, handlers, send, composer, queued, saved, flush } = stoppedChat(t, 2, ordinary("TAIL"));
      void send("FIRST");
      await setImmediate();
      app.scope.currentConversationIdRef.current = place;
      if (stopped) await handlers.handleCancel();
      app.calls[0].result.reject(new Error("storage refused the message"));
      await flush();
      assert.deepEqual(app.calls.map((call) => call.text), ["FIRST"]);
      assert.equal(composer().text, place === "a" ? "FIRST" : "");
      const waiting = place === "a" ? ["TAIL"] : ["FIRST", "TAIL"];
      assert.deepEqual(queued(), waiting);
      assert.deepEqual(await saved(), waiting);
      assert.equal(app.heldQueues.has("a"), true);
      assert.equal(handlers.dispatchNextQueuedMessage("a"), false);
    });
  }
}

test("Stop and revert before the CLI has the message returns it to the composer", async (t) => {
  const { app, send, stop, composer, queued } = stoppedChat(t, 2);
  const turnState = app.scope.conversationTurnState;
  app.scope.conversationTurnState = (id) => ({ ...turnState(id), cancelAndRevertTurn: true });
  app.rebuild();
  void send("FIRST");
  await setImmediate();
  await stop("backend");
  assert.equal(composer().text, "FIRST");
  assert.deepEqual(queued(), []);
});

test("Stop after the CLI has the message leaves the composer empty and sends the queue", async (t) => {
  const { app, handlers, send, composer, flush } = stoppedChat(t, 2, ordinary("TAIL"));
  void send("FIRST");
  await setImmediate();
  await handlers.handleCancel();
  app.calls[0].result.resolve({ conversationId: "a" });
  await flush();
  assert.equal(composer().text, "");
  assert.deepEqual(app.calls.map((call) => call.text), ["FIRST", "TAIL"]);
});

const TAKE_BACK_FAILED = "The agent did not get the message. Halv could not remove it from the conversation: database is locked";
const takeBackFailed = { code: "takeBackFailed", message: "database is locked" };

for (const messageCount of [0, 2]) {
  test(`a stopped message that storage cannot give back shows why: ${messageCount ? "an ongoing" : "a new"} conversation`, async (t) => {
    const { app, handlers, send, composer, queued, flush } = stoppedChat(t, messageCount, ordinary("TAIL"));
    void send("FIRST");
    await setImmediate();
    app.transcripts.set("a", [{ role: "user", content: "FIRST", createdAt: new Date().toISOString() }]);
    await handlers.handleCancel();
    app.calls[0].result.reject(takeBackFailed);
    await flush();
    assert.deepEqual(app.notices.filter(Boolean), [TAKE_BACK_FAILED]);
    assert.equal(composer().text, messageCount ? "FIRST" : "", "the text is in the history of a new conversation");
    // TAIL would go out before the message that the user stopped, and hide the error.
    assert.deepEqual(app.calls.map((call) => call.text), ["FIRST"]);
    assert.deepEqual(queued(), ["TAIL"]);
    assert.equal(app.heldQueues.has("a"), true);
  });
}

test("a stopped queued message that storage cannot give back shows why and stays only in the history", async (t) => {
  const { app, handlers, drafts, queued, commit, flush } = stoppedChat(t, 2, ordinary("NEXT", "TAIL"));
  drafts.set("a", "");
  handlers.setQueueHeld("a", true);
  handlers.setQueueHeld("a", false);
  handlers.dispatchNextQueuedMessage("a");
  await flush();
  await commit(0);
  await handlers.handleCancel();
  app.calls[0].result.reject(takeBackFailed);
  await flush();
  assert.deepEqual(app.notices.filter(Boolean), [TAKE_BACK_FAILED]);
  assert.deepEqual(app.calls.map((call) => call.text), ["NEXT"]);
  assert.deepEqual(queued(), ["TAIL"]);
});

test("an ordinary failure after Stop stays silent", async (t) => {
  const { app, handlers, send, flush } = stoppedChat(t, 2);
  void send("FIRST");
  await setImmediate();
  await handlers.handleCancel();
  app.calls[0].result.reject("Chat request cancelled");
  await flush();
  assert.deepEqual(app.notices.filter(Boolean), []);
});

test("a send gives storage the draft to save, unless another place keeps the message", async (t) => {
  const { app, handlers, drafts, send, flush } = stoppedChat(t, 2, ordinary("NEXT"));
  void send("  FIRST  ");
  await setImmediate();
  app.calls[0].result.resolve({ conversationId: "a" });
  await flush();
  app.calls[1].result.resolve({ conversationId: "a" });
  await flush();
  // A message of references alone has no text in the composer.
  drafts.set("a", "");
  void handlers.sendMessage("QUOTE", "a", { clearComposerDraft: true, referenceIds: ["reference"] });
  await flush();
  app.calls[2].result.resolve({ conversationId: "a" });
  await flush();
  for (const [index, options] of [{ origin: "goal" }, { waitForDelivery: true }].entries()) {
    void handlers.sendMessage("OWN COPY", "a", options);
    await flush();
    app.calls[3 + index].result.resolve({ conversationId: "a" });
    await flush();
  }
  assert.deepEqual(app.calls.map((call) => [call.text, call.unsentDraft]), [
    ["FIRST", "  FIRST  "], ["NEXT", undefined], ["QUOTE", "QUOTE"], ["OWN COPY", undefined], ["OWN COPY", undefined],
  ]);
});

test("the queue gets a stopped message at once, and then the draft keeps only the newer text", async (t) => {
  const { app, drafts, saved, flush } = stoppedChat(t, 2);
  const scheduled: string[] = [];
  Object.assign(app.scope, {
    isSessionBackend: () => true,
    agentTerminalMode: () => "gui",
    // The session list does not answer during the test.
    agentSessionStore: { refreshSessions: () => deferred<void>().promise },
    scheduleConversationDraftSave: (_id: string, text: string) => { scheduled.push(text); },
  });
  const handlers = app.rebuild();
  drafts.set("a", "FIRST");
  void handlers.sendMessage("FIRST", "a", { clearComposerDraft: true });
  await flush();
  drafts.set("a", "TYPED");
  await handlers.handleCancel();
  app.calls[0].result.resolve({ conversationId: "a", promptNotDelivered: true });
  await flush();
  assert.deepEqual(await saved(), ["FIRST"]);
  assert.deepEqual(scheduled, ["TYPED"]);
});

/** Stop while the CLI does not have FIRST yet, and the user already typed TYPED. Storage is a model of the SQLite rows. */
async function stoppedWithNewerText(t: test.TestContext) {
  const stored = { draft: "", draftRevision: 0, rows: [] as StorageState["rows"] };
  const write = (draft: string) => Object.assign(stored, { draft, draftRevision: stored.draftRevision + 1 });
  const database: ReturnType<typeof sqliteProfile> = ({ change, draft }: { change?: HeldQueueWrite; draft?: string } = {}) => {
    if (draft !== undefined) write(draft);
    if (change) {
      stored.rows = change.queue === null ? [] : [{ conversationId: change.conversationId, queue: change.queue }];
      if (change.draftRevision === stored.draftRevision) write("");
    }
    return { ...stored, drafts: {} };
  };
  const { app: opened, handlers, saved: savedQueue, rows } = busyWorkspace(t, 2, [], database);
  const app = { ...opened, ...handlers };
  app.scope.loadConversations = () => {
    Object.assign(rows[0], { draft: stored.draft, draftRevision: stored.draftRevision });
    return Promise.resolve(rows);
  };
  Object.assign(app, app.rebuild());
  const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await setImmediate(); };
  app.setDraft("FIRST");
  await app.flushConversationDraft("a");
  app.submitComposer();
  await settle();
  assert.deepEqual(app.calls.map((call) => call.text), ["FIRST"]);
  write("");
  app.setDraft("TYPED");
  await app.flushConversationDraft("a");
  await app.handleCancel();
  return {
    app, stored, savedQueue, settle,
    composer: () => app.scope.draftRef.current,
    /** Storage puts FIRST before the text of the draft, and then the app gets the answer. */
    answer: async () => {
      write([app.calls[0].unsentDraft, stored.draft].filter(Boolean).join("\n\n"));
      app.calls[0].result.resolve({ conversationId: "a", promptNotDelivered: true });
      await settle();
    },
  };
}

for (const wait of ["a short", "a long"]) {
  for (const refused of [false, true]) {
    test(`Enter during Stop keeps each message once when ${refused ? "storage refuses" : "storage takes"} it after ${wait} wait`, async (t) => {
      const { app, stored, savedQueue, settle, composer, answer } = await stoppedWithNewerText(t);
      const transfer = deferred<void>();
      const { setHeldQueue } = app.storage;
      app.storage.setHeldQueue = async (change) => {
        app.storage.setHeldQueue = setHeldQueue;
        await transfer.promise;
        await setHeldQueue(change);
      };
      app.submitComposer();
      await settle();
      await answer();
      if (wait === "a long") await delay(320);
      assert.equal(stored.draft, "FIRST\n\nTYPED", "the draft has the only saved copy of FIRST");
      if (refused) transfer.reject(new Error("database is locked"));
      else transfer.resolve();
      await settle();
      await delay(320);
      assert.deepEqual(await savedQueue(), refused ? ["FIRST"] : ["FIRST", "TYPED"]);
      assert.equal(composer(), refused ? "TYPED" : "");
      assert.equal(stored.draft, composer(), "the draft has only the text of the composer");
    });
  }
}

for (const edit of ["", " MORE"]) {
  test(`a stopped message that the queue could not save stays in the draft until the next Send${edit && ", also after an edit"}`, async (t) => {
    const { app, stored, savedQueue, settle, composer, answer } = await stoppedWithNewerText(t);
    const { setHeldQueue } = app.storage;
    let refusals = 0;
    app.storage.setHeldQueue = () => {
      refusals += 1;
      return Promise.reject(new Error("database is locked"));
    };
    await answer();
    assert.equal(refusals, 2);
    if (edit) app.setDraft(`TYPED${edit}`);
    await delay(320);
    assert.deepEqual(await savedQueue(), []);
    assert.equal(stored.draft, `FIRST\n\nTYPED${edit}`);
    assert.equal(composer(), `TYPED${edit}`);

    const draftsAfterWrite: string[] = [];
    app.storage.setHeldQueue = async (change) => {
      await setHeldQueue(change);
      draftsAfterWrite.push(stored.draft);
    };
    app.submitComposer();
    await settle();
    assert.equal(draftsAfterWrite[0], "", "one write adds the newer text to the queue and clears the draft");
    await delay(320);
    assert.deepEqual(app.calls.map((call) => call.text), ["FIRST", "FIRST"]);
    assert.deepEqual(await savedQueue(), ["FIRST", `TYPED${edit}`]);
    assert.equal(composer(), "");
    assert.equal(stored.draft, "");
  });
}

test("Enter while the queue saves the stopped message keeps each message once", async (t) => {
  const { app, stored, savedQueue, settle, composer, answer } = await stoppedWithNewerText(t);
  const { setHeldQueue } = app.storage;
  const writes: ReturnType<typeof deferred<void>>[] = [];
  app.storage.setHeldQueue = async (change) => {
    const write = deferred<void>();
    writes.push(write);
    await write.promise;
    await setHeldQueue(change);
  };
  await answer();
  app.submitComposer();
  await settle();
  assert.equal(writes.length, 1, "the transfer waits for the first write");
  writes[0].resolve();
  await settle();
  assert.equal(writes.length, 2);
  await delay(320);
  writes[1].resolve();
  await settle();
  await delay(320);
  assert.deepEqual(await savedQueue(), ["FIRST", "TYPED"]);
  assert.equal(composer(), "");
  assert.equal(stored.draft, "");
});

test("the answer to Stop can arrive at any step of the end of a transfer", async (t) => {
  await Promise.all(Array.from({ length: 48 }, async (_, index) => {
    // At zero and below, the answer comes first.
    const steps = index - 24;
    const { app, stored, savedQueue, settle, answer } = await stoppedWithNewerText(t);
    const transfer = deferred<void>();
    const { setHeldQueue } = app.storage;
    app.storage.setHeldQueue = async (change) => {
      app.storage.setHeldQueue = () => Promise.reject(new Error("database is locked"));
      await transfer.promise;
      await setHeldQueue(change);
    };
    app.submitComposer();
    await settle();
    const answered = steps <= 0 ? answer() : undefined;
    for (let step = 0; step < Math.abs(steps); step += 1) {
      if (step === 0 && steps > 0) transfer.resolve();
      await Promise.resolve();
    }
    transfer.resolve();
    await (answered ?? answer());
    await settle();
    await delay(320);
    const saved = await savedQueue();
    assert.ok(saved.includes("FIRST") || stored.draft.includes("FIRST"), `FIRST is lost after ${steps} steps`);
  }));
});

/** Stop while TYPED goes from the composer to the queue. The test ends that write. */
async function stoppedDuringTransfer(t: test.TestContext) {
  const stopped = await stoppedWithNewerText(t);
  const { app, settle } = stopped;
  const transfer = deferred<void>();
  const { setHeldQueue } = app.storage;
  app.storage.setHeldQueue = async (change) => {
    app.storage.setHeldQueue = setHeldQueue;
    await transfer.promise;
    await setHeldQueue(change);
  };
  app.submitComposer();
  await settle();
  assert.deepEqual(app.queuedRef.current, []);
  return {
    ...stopped, transfer,
    sent: () => app.calls.map((call) => call.text),
    queued: () => app.queuedRef.current.map((item) => item.text),
    /** Storage keeps FIRST in the history, because it could not take it back. */
    refuseTakeBack: () => {
      app.transcripts.set("a", [{ role: "user", content: "FIRST", createdAt: new Date().toISOString() }]);
      app.calls[0].result.reject(takeBackFailed);
    },
    finish: async (index: number) => {
      app.calls[index].result.resolve({ conversationId: "a" });
      await settle();
    },
  };
}

for (const end of ["before", "after"]) {
  test(`a message whose save ends ${end} the failed turn waits behind the message that storage kept`, async (t) => {
    const { app, savedQueue, settle, composer, transfer, sent, queued, refuseTakeBack, finish } = await stoppedDuringTransfer(t);
    refuseTakeBack();
    if (end === "after") {
      await settle();
      assert.equal(app.running.has("a"), false, "the turn ended before the save");
    }
    transfer.resolve();
    await settle();
    assert.deepEqual(sent(), ["FIRST"], "TYPED does not go to the CLI");
    assert.equal(app.notices.at(-1), TAKE_BACK_FAILED, "the error stays on screen");
    assert.deepEqual(queued(), ["TYPED"]);
    assert.deepEqual(await savedQueue(), ["TYPED"]);
    assert.equal(app.scope.heldQueueStateRef.current.held.has("a"), true);

    app.setDraft("NEXT");
    app.submitComposer();
    await settle();
    assert.deepEqual(sent(), ["FIRST", "NEXT"]);
    await finish(1);
    assert.deepEqual(sent(), ["FIRST", "NEXT", "TYPED"]);
    await finish(2);
    assert.deepEqual(sent(), ["FIRST", "NEXT", "TYPED"]);
    assert.deepEqual(queued(), []);
    assert.equal(composer(), "");
  });

  test(`a message whose save fails ${end} the failed turn stays in the composer, and the conversation takes new messages`, async (t) => {
    const { app, savedQueue, settle, composer, transfer, sent, queued, refuseTakeBack, finish } = await stoppedDuringTransfer(t);
    refuseTakeBack();
    if (end === "after") await settle();
    transfer.reject(new Error("database is locked"));
    await settle();
    assert.deepEqual(sent(), ["FIRST"]);
    assert.equal(app.notices.at(-1), TAKE_BACK_FAILED);
    assert.equal(composer(), "TYPED");
    assert.deepEqual(queued(), []);
    assert.deepEqual(await savedQueue(), []);

    app.submitComposer();
    await settle();
    assert.deepEqual(sent(), ["FIRST", "TYPED"]);
    assert.equal(composer(), "");
    app.setDraft("NEXT");
    app.submitComposer();
    await settle();
    assert.deepEqual(queued(), ["NEXT"]);
    await finish(1);
    assert.deepEqual(sent(), ["FIRST", "TYPED", "NEXT"]);
  });
}

for (const outcome of ["Stop returned", "storage refused"]) {
  test(`a message that is still being saved waits behind the message that ${outcome} to an empty composer`, async (t) => {
    const { app, settle, composer, answer, transfer, sent, queued } = await stoppedDuringTransfer(t);
    app.scope.navigationIsCurrent = () => true;
    Object.assign(app, app.rebuild());
    app.setDraft("");
    if (outcome === "Stop returned") await answer();
    else app.calls[0].result.reject(new Error("database is locked"));
    await settle();
    assert.equal(composer(), "FIRST");
    transfer.resolve();
    await settle();
    assert.equal(composer(), "FIRST");
    assert.deepEqual(queued(), ["TYPED"]);
    // The end of a turn in another conversation looks for any message that can go out.
    app.dispatchNextQueuedMessage("b");
    await settle();
    assert.deepEqual(sent(), ["FIRST"]);
    app.submitComposer();
    await settle();
    assert.deepEqual(sent(), ["FIRST", "FIRST"]);
    assert.deepEqual(queued(), ["FIRST", "TYPED"]);
  });
}

test("a stopped message that the user removes from the queue leaves the draft", async (t) => {
  const { app, stored, savedQueue, composer, answer } = await stoppedWithNewerText(t);
  const { setHeldQueue } = app.storage;
  app.storage.setHeldQueue = () => Promise.reject(new Error("database is locked"));
  await answer();
  app.storage.setHeldQueue = setHeldQueue;
  app.handleRemoveQueued(app.queuedRef.current[0].id);
  await delay(320);
  assert.deepEqual(await savedQueue(), []);
  assert.equal(composer(), "TYPED");
  assert.equal(stored.draft, "TYPED");
});

for (const options of [{ origin: "goal" }, { waitForDelivery: true }]) {
  test(`Stop before the CLI has a message with its own copy does not send the queue: ${Object.keys(options)[0]}`, async (t) => {
    const { app, handlers, stop, queued, flush } = stoppedChat(t, 2, ordinary("TAIL"));
    void handlers.sendMessage("OWN COPY", "a", options);
    await flush();
    await stop("backend");
    assert.deepEqual(app.calls.map((call) => call.text), ["OWN COPY"]);
    assert.deepEqual(queued(), ["TAIL"]);
  });
}

test("a queued goal message that did not reach the CLI stays in its queue", async (t) => {
  const { app, handlers, drafts, stop, queued, saved, flush } = stoppedChat(t, 2, [
    { ...ordinary("NEXT")[0], origin: "goal" }, ...ordinary("TAIL"),
  ]);
  drafts.set("a", "");
  handlers.setQueueHeld("a", true);
  handlers.setQueueHeld("a", false);
  handlers.dispatchNextQueuedMessage("a");
  await flush();
  await stop("backend");
  assert.deepEqual(app.calls.map((call) => call.heldQueueId), ["NEXT"]);
  assert.deepEqual(queued(), ["NEXT", "TAIL"]);
  assert.deepEqual(await saved(), ["NEXT", "TAIL"]);
});

type StorageState = { draft: string; draftRevision: number; drafts: Record<string, string>; rows: { conversationId: string; queue: string }[] };
function sqliteProfile(t: test.TestContext) {
  const profile = mkdtempSync(".held-sqlite-");
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const binary = process.env.HALV_QUEUE_STORAGE_TEST;
  assert.ok(binary);
  return (request: object = {}): StorageState => {
    const output = execFileSync(binary, ["--ignored", "--nocapture", "held_queue_app_storage"], {
      input: JSON.stringify({ path: `${profile}/chat.sqlite`, ...request }), encoding: "utf8",
    });
    return JSON.parse(output.split("APP_STATE=")[1].split("\n")[0]) as StorageState;
  };
}

async function restartQueue(database: ReturnType<typeof sqliteProfile>) {
  const fresh = queueFixture([], 1, "sqlite", database);
  const state = database();
  Object.assign(fresh.scope.conversationsRef.current[0], { draft: state.draft, draftRevision: state.draftRevision });
  fresh.scope.draftsByConversationRef.current.clear();
  fresh.scope.currentConversationIdRef.current = "b";
  fresh.switchComposerDraft("a");
  fresh.scope.currentConversationIdRef.current = "a";
  fresh.restoreHeldQueues(state.rows, new Set(["a"]));
  assert.equal(fresh.dispatchNextQueuedMessage("a"), false);
  await setImmediate();
  assert.equal(fresh.calls.length, 0);
  return fresh;
}

// The Rust suite supplies its test binary. The frontend job has no Tauri dependencies.
if (process.env.HALV_QUEUE_STORAGE_TEST) {
  for (const committed of [false, true]) {
    test(`SQLite keeps one NEXT when the app restarts ${committed ? "after" : "before"} FIRST commits`, async (t) => {
      const database = sqliteProfile(t);
      const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
      Object.assign(live.scope.conversationsRef.current[0], { draftOnly: true });
      live.setQueueHeld("a", true);
      await live.heldQueueWriter.flush("a");
      live.setDraft("RETRY");
      await live.sendMessage("RETRY", "a", { clearComposerDraft: true });
      await setImmediate();
      assert.deepEqual(live.calls.map((call) => call.text), ["FIRST"]);
      assert.ok(live.scope.firstSendsInFlightRef.current.has("a"));
      if (committed) database({ commit: live.calls[0] });
      live.setDraft("NEXT");
      await live.flushConversationDraft("a");
      assert.equal(database().draft, "NEXT");
      live.submitComposer();
      await setImmediate();
      await live.heldQueueWriter.flush("a");
      await delay(320);
      assert.equal(live.calls.length, 1);
      const fresh = await restartQueue(database);
      const ids = live.queuedRef.current.map((item) => item.id);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text),
        committed ? ["RETRY", "NEXT"] : ["FIRST", "RETRY", "NEXT"]);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.id), committed ? ids.slice(1) : ids);
      fresh.submitComposer();
      await setImmediate();
      assert.deepEqual(fresh.queuedRef.current.filter((item) => item.text === "NEXT").map((item) => item.id), [ids[2]]);
      assert.equal(fresh.scope.draftRef.current, "");
      assert.deepEqual(fresh.calls, []);
      fresh.setDraft("LATER");
      fresh.submitComposer();
      await setImmediate();
      const stored = parseHeldQueue("a", database().rows[0].queue ?? "");
      assert.deepEqual(stored.filter((item) => item.text === "NEXT").map((item) => item.id), [ids[2]]);
      assert.equal(fresh.calls.length, 1);
    });
  }

  for (const committed of [false, true]) {
    test(`SQLite restart ${committed ? "after" : "before"} FIRST commits during Retry`, async (t) => {
      const database = sqliteProfile(t);
      const items = ["FIRST", "TAIL"].map((text) => ({
        id: text, text, conversationId: "a", failedFirstSend: text === "FIRST",
      }));
      const live = queueFixture(items, 1, "sqlite", database);
      live.setQueueHeld("a", true);
      live.setDraft("RETRY");
      await live.flushConversationDraft("a");
      assert.equal(database().draft, "RETRY");
      const gate = deferred<void>();
      const write = live.storage.setHeldQueue;
      await live.heldQueueWriter.flush("a");
      live.storage.setHeldQueue = async (change) => {
        await gate.promise;
        await write(change);
      };
      const retry = live.sendMessage("RETRY", "a", { clearComposerDraft: true });
      await setImmediate();
      assert.equal(live.calls.length, 0);
      if (committed) {
        live.setDraft("NEW DRAFT");
        await live.flushConversationDraft("a");
        assert.equal(database().draft, "NEW DRAFT");
      }
      gate.resolve();
      await retry;
      await setImmediate();
      assert.deepEqual(live.calls.map((call) => call.text), ["FIRST"]);
      if (committed) database({ commit: live.calls[0] });

      const fresh = await restartQueue(database);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text),
        committed ? ["RETRY", "TAIL"] : ["FIRST", "RETRY", "TAIL"]);
      const ids = live.queuedRef.current.map((item) => item.id);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.id), committed ? ids.slice(1) : ids);
      assert.equal(fresh.scope.draftRef.current, committed ? "NEW DRAFT" : "");
      if (!committed) {
        await fresh.sendMessage(fresh.scope.draftRef.current, "a", { clearComposerDraft: true });
        assert.equal(fresh.calls.length, 0);
        fresh.setDraft("NEXT");
        await fresh.sendMessage(fresh.scope.draftRef.current, "a", { clearComposerDraft: true });
        await setImmediate();
        assert.deepEqual(fresh.calls.map((call) => call.heldQueueId), ["FIRST"]);
        const saved = parseHeldQueue("a", database().rows[0].queue ?? "");
        assert.deepEqual(saved.filter((item) => item.text === "RETRY").map((item) => item.id), [ids[1]]);
        assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), ["FIRST", "RETRY", "TAIL", "NEXT"]);
      }
    });
  }

  test("an earlier empty draft does not keep NEXT out of the queue while FIRST waits", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
    Object.assign(live.scope.conversationsRef.current[0], { draftOnly: true });
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    live.setDraft("RETRY");
    await live.sendMessage("RETRY", "a", { clearComposerDraft: true });
    await setImmediate();
    live.setDraft("typo");
    live.setDraft("");
    await delay(320);
    live.setDraft("NEXT");
    live.submitComposer();
    await setImmediate();
    assert.deepEqual(live.calls.map((call) => call.text), ["FIRST"]);
    assert.equal(live.scope.draftRef.current, "");
    assert.equal(database().draft, "");
    const fresh = await restartQueue(database);
    assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), ["FIRST", "RETRY", "NEXT"]);
    assert.equal(fresh.scope.draftRef.current, "");
  });

  test("Send joins a releasing queue before FIRST starts", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([{
      id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true, referenceIds: ["b"],
    }], 1, "sqlite", database);
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    const reference = deferred<string>();
    live.scope.loadReferenceContext = () => reference.promise;
    const app = live.rebuild();
    app.setDraft("RETRY");
    await app.sendMessage("RETRY", "a", { clearComposerDraft: true });
    await setImmediate();
    assert.equal(live.running.has("a"), false);
    app.setDraft("NEXT");
    app.submitComposer();
    await setImmediate();
    assert.equal(live.calls.length, 0);
    assert.equal(database().draft, "");
    reference.resolve("Fixture context");
    await setImmediate();
    assert.deepEqual(live.calls.map((call) => call.text), ["FIRST"]);
    assert.deepEqual(parseHeldQueue("a", database().rows[0].queue).map((item) => item.text), ["FIRST", "RETRY", "NEXT"]);
  });

  test("a conversation deleted during a transfer gets no queue back", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    const gate = deferred<void>();
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = async (change) => {
      await write(change);
      await gate.promise;
    };
    live.setDraft("RETRY");
    live.submitComposer();
    await setImmediate();
    live.handleRemoveQueued("first");
    live.scope.deletedConversationIdsRef.current.add("a");
    gate.resolve();
    await setImmediate();
    assert.deepEqual(live.queuedRef.current, []);
    assert.deepEqual(live.calls, []);
  });

  for (const placement of ["retry", "append"] as const) {
    test(`a lost ${placement} transfer ACK cannot erase the submitted ID when TAIL leaves`, async (t) => {
      const database = sqliteProfile(t);
      const items = ["FIRST", "TAIL"].map((text) => ({
        id: text, text, conversationId: "a", failedFirstSend: text === "FIRST",
      }));
      const live = queueFixture(items, 1, "sqlite", database);
      live.setQueueHeld("a", true);
      await live.heldQueueWriter.flush("a");
      if (placement === "append") {
        live.setDraft("RETRY");
        await live.sendMessage("RETRY", "a", { clearComposerDraft: true });
        await setImmediate();
        database({ commit: live.calls[0] });
      }
      const text = placement === "retry" ? "RETRY" : "NEXT";
      const write = live.storage.setHeldQueue;
      live.storage.setHeldQueue = async (change) => {
        await write(change);
        throw new Error("lost transfer ACK");
      };
      live.setDraft(text);
      live.submitComposer();
      await setImmediate();
      live.storage.setHeldQueue = write;
      const state = database();
      assert.equal(state.draft, "");
      const before = parseHeldQueue("a", state.rows[0].queue ?? "");
      assert.deepEqual(before.map((item) => item.text),
        placement === "retry" ? ["FIRST", "RETRY", "TAIL"] : ["RETRY", "TAIL", "NEXT"]);
      const expected = before.filter((item) => item.id !== "TAIL").map((item) => item.id);
      live.setDraft("NEW DRAFT");
      await live.flushConversationDraft("a");
      live.handleRemoveQueued("TAIL");
      await live.heldQueueWriter.flush("a");
      const fresh = await restartQueue(database);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.id), expected);
      assert.equal(fresh.scope.draftRef.current, "NEW DRAFT");
      assert.deepEqual(live.queuedRef.current.filter((item) => item.text === text).map((item) => item.id), expected.slice(-1));
    });
  }

  test("a failed confirmation read blocks stale writes until the next queue change", async (t) => {
    const database = sqliteProfile(t);
    const items = ["FIRST", "TAIL"].map((text) => ({
      id: text, text, conversationId: "a", failedFirstSend: text === "FIRST",
    }));
    const live = queueFixture(items, 1, "sqlite", database);
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    const write = live.storage.setHeldQueue;
    const read = () => Promise.resolve(database().rows);
    live.storage.setHeldQueue = async (change) => {
      await write(change);
      throw new Error("lost transfer ACK");
    };
    live.storage.listHeldQueues = () => Promise.reject(new Error("read unavailable"));
    live.setDraft("RETRY");
    live.submitComposer();
    await setImmediate();
    live.storage.setHeldQueue = write;
    assert.equal(live.calls.length, 0);
    assert.equal(live.scope.draftRef.current, "RETRY");
    live.setDraft("NEW DRAFT");
    await live.flushConversationDraft("a");
    live.storage.listHeldQueues = read;
    live.handleRemoveQueued("TAIL");
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    const fresh = await restartQueue(database);
    assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), ["FIRST", "RETRY"]);
    assert.equal(fresh.scope.draftRef.current, "NEW DRAFT");
  });

  for (const failed of [false, true]) {
    test(`FIRST finishes during a delayed NEXT transfer that ${failed ? "fails" : "commits"}`, async (t) => {
      const database = sqliteProfile(t);
      const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
      live.setQueueHeld("a", true);
      await live.heldQueueWriter.flush("a");
      live.setDraft("RETRY");
      await live.sendMessage("RETRY", "a", { clearComposerDraft: true });
      await setImmediate();
      const gate = deferred<void>();
      const write = live.storage.setHeldQueue;
      live.storage.setHeldQueue = async (change) => {
        await gate.promise;
        return write(change);
      };
      live.setDraft("NEXT");
      live.submitComposer();
      live.submitComposer();
      await setImmediate();
      database({ commit: live.calls[0] });
      live.calls[0].result.resolve({ conversationId: "a" });
      await setImmediate();
      assert.equal(live.calls.length, 1);
      live.storage.setHeldQueue = write;
      if (failed) gate.reject(new Error("transfer failed"));
      else {
        live.setDraft("NEW DRAFT");
        await live.flushConversationDraft("a");
        gate.resolve();
      }
      await setImmediate();
      await live.heldQueueWriter.flush("a");
      const fresh = await restartQueue(database);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), failed ? ["RETRY"] : ["RETRY", "NEXT"]);
      assert.equal(fresh.scope.draftRef.current, failed ? "NEXT" : "NEW DRAFT");
      assert.equal(live.scope.draftRef.current, fresh.scope.draftRef.current);
      assert.deepEqual(live.calls.map((call) => call.text), failed ? ["FIRST"] : ["FIRST", "RETRY"]);
      if (failed) assert.equal(live.heldQueues.has("a"), true);
    });
  }

  test("Retry waits for an in-flight save and preserves identical retyping during the transfer", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    const draftGate = deferred<void>();
    const transferGate = deferred<void>();
    const save = live.storage.setConversationDraft;
    const write = live.storage.setHeldQueue;
    live.storage.setConversationDraft = async (change) => {
      await draftGate.promise;
      return save(change);
    };
    let transfers = 0;
    live.storage.setHeldQueue = async (change) => {
      transfers++;
      await transferGate.promise;
      await write(change);
    };
    live.setDraft("RETRY");
    const pending = live.flushConversationDraft("a");
    const retry = live.sendMessage("RETRY", "a", { clearComposerDraft: true });
    await setImmediate();
    assert.equal(transfers, 0);
    draftGate.resolve();
    await pending;
    await setImmediate();
    assert.equal(transfers, 1);
    live.setDraft("another edit");
    live.setDraft("RETRY");
    await live.flushConversationDraft("a");
    const newer = database();
    transferGate.resolve();
    await retry;
    await setImmediate();
    assert.equal(live.scope.draftRef.current, "RETRY");
    assert.equal(database().draft, "RETRY");
    assert.equal(database().draftRevision, newer.draftRevision);
    assert.deepEqual(live.calls.map((call) => call.text), ["FIRST"]);
  });

  test("a failed timer flush or transfer keeps the held queue and never replays the failed transfer", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    const save = live.storage.setConversationDraft;
    live.storage.setConversationDraft = () => Promise.reject(new Error("draft failed"));
    live.setDraft("RETRY");
    await live.sendMessage("RETRY", "a", { clearComposerDraft: true });
    await setImmediate();
    assert.equal(live.scope.draftSaveTimersRef.current.size, 0);
    assert.equal(live.scope.draftRef.current, "RETRY");
    assert.deepEqual(live.calls, []);
    live.storage.setConversationDraft = save;
    live.setDraft("RETRY");
    const write = live.storage.setHeldQueue;
    const gate = deferred<void>();
    live.storage.setHeldQueue = () => gate.promise;
    const retry = live.sendMessage("RETRY", "a", { clearComposerDraft: true });
    await setImmediate();
    assert.equal(database().draft, "RETRY");
    live.setDraft("NEW DRAFT");
    await live.flushConversationDraft("a");
    gate.reject(new Error("queue failed"));
    await retry;
    live.storage.setHeldQueue = write;
    live.handleRemoveQueued("absent");
    await live.heldQueueWriter.flush("a");
    assert.equal(live.heldQueues.has("a"), true);
    assert.equal(live.scope.draftRef.current, "NEW DRAFT");
    assert.equal(database().draft, "NEW DRAFT");
    assert.deepEqual(live.calls, []);
    assert.deepEqual(live.queuedRef.current.map((item) => item.text), ["FIRST"]);
    assert.deepEqual(parseHeldQueue("a", database().rows[0].queue ?? "").map((item) => item.text), ["FIRST"]);
  });

  /** Sends from the composer, and finishes a call as the app and SQLite do. */
  function queueSteps(database: ReturnType<typeof sqliteProfile>, live: ReturnType<typeof queueFixture>) {
    const finish = async (index: number) => {
      if (live.calls[index].heldQueueId) database({ commit: live.calls[index] });
      live.calls[index].result.resolve({ conversationId: "a" });
      await setImmediate();
      await live.heldQueueWriter.flush("a");
      await setImmediate();
    };
    const send = async (text: string) => {
      live.setDraft(text);
      live.submitComposer();
      await setImmediate();
      await live.heldQueueWriter.flush("a");
    };
    return { database, live, finish, send, sent: () => live.calls.map((call) => call.text) };
  }

  /** FIRST failed before. The user sent RETRY, and FIRST is on its way again. */
  async function releasedQueue(t: test.TestContext) {
    const database = sqliteProfile(t);
    const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
    live.setQueueHeld("a", true);
    await live.heldQueueWriter.flush("a");
    live.setDraft("RETRY");
    await live.sendMessage("RETRY", "a", { clearComposerDraft: true });
    await setImmediate();
    return queueSteps(database, live);
  }

  /** FIRST runs, and the user queued the other messages. Nothing failed. */
  async function ordinaryQueue(t: test.TestContext, texts = ["NEXT", "LATER"]) {
    const database = sqliteProfile(t);
    const steps = queueSteps(database, queueFixture([], 1, "sqlite", database));
    for (const text of ["FIRST", ...texts]) await steps.send(text);
    assert.deepEqual(steps.sent(), ["FIRST"]);
    return steps;
  }
  /** The first message of a new conversation waits for its answer. */
  async function firstMessageWaits(t: test.TestContext) {
    const database = sqliteProfile(t);
    const live = queueFixture([], 1, "sqlite", database);
    Object.assign(live.scope.conversationsRef.current[0], { draftOnly: true });
    const steps = queueSteps(database, live);
    await steps.send("FIRST");
    assert.ok(live.scope.firstSendsInFlightRef.current.has("a"));
    return steps;
  }
  const savedTexts = (database: ReturnType<typeof sqliteProfile>) =>
    database().rows.flatMap((row) => parseHeldQueue("a", row.queue).map((item) => item.text));
  const image = (id: string) => ({ id, name: id, mediaType: "image/png", sizeBytes: 1, data: "AA==" });
  const storeFirst = (live: ReturnType<typeof queueFixture>) =>
    live.transcripts.set("a", [{ role: "user", content: "FIRST", createdAt: new Date(Date.now() + 1000).toISOString() }]);

  test("messages queued during FIRST come back held after a restart, and the next send releases them in order", async (t) => {
    const { database, live } = await ordinaryQueue(t);
    assert.equal(live.heldQueues.has("a"), false);
    assert.deepEqual(savedTexts(database), ["NEXT", "LATER"]);
    assert.equal(database().draft, "");
    const { finish, send, sent, live: fresh } = queueSteps(database, await restartQueue(database));
    assert.equal(fresh.heldQueues.has("a"), true);
    assert.equal(fresh.scope.draftRef.current, "");
    assert.deepEqual(fresh.queuedRef.current.map((item) => item.id), live.queuedRef.current.map((item) => item.id));
    await send("AFTER");
    for (const index of [0, 1, 2]) await finish(index);
    assert.deepEqual(sent(), ["NEXT", "LATER", "AFTER"]);
    assert.deepEqual(database().rows, []);
  });

  /** Another program holds the database until storage refuses FIRST. The user types NEXT while FIRST waits. */
  async function refusedByLock(t: test.TestContext, messageCount: number) {
    const database = sqliteProfile(t);
    const { app: live, flush } = busyWorkspace(t, messageCount, [], database);
    const lock = { draft: true, endsWithQueueSave: false, queue: deferred<void>() };
    const draftSaves: string[] = [];
    const { setConversationDraft, setHeldQueue } = live.storage;
    live.setDraft("FIRST");
    await live.flushConversationDraft("a");
    assert.equal(database().draft, "FIRST");
    live.storage.setConversationDraft = (change) => {
      draftSaves.push(change.draft);
      return lock.draft ? Promise.reject(new Error("database is locked")) : setConversationDraft(change);
    };
    live.storage.setHeldQueue = async (change) => {
      await lock.queue.promise;
      await setHeldQueue(change);
      if (lock.endsWithQueueSave) lock.draft = false;
    };
    live.submitComposer();
    await setImmediate();
    live.setDraft("NEXT");
    /** The typing timer saves the text. */
    const typed = () => delay(320);
    const refuse = async () => {
      live.calls[0].result.reject(new Error("database is locked"));
      await setImmediate();
    };
    const release = async () => {
      lock.queue.resolve();
      await flush();
    };
    const sendAll = async () => {
      live.submitComposer();
      await flush();
      for (const index of [1, 2]) {
        assert.equal(live.calls.length, index + 1);
        database({ commit: live.calls[index] });
        live.calls[index].result.resolve({ conversationId: "a" });
        await flush();
      }
      assert.deepEqual(live.calls.map((call) => call.text), ["FIRST", "FIRST", "NEXT"], "each message goes out once, in order");
      assert.deepEqual(database().rows, []);
      assert.equal(database().draft, "");
      const fresh = await restartQueue(database);
      assert.equal(fresh.scope.draftRef.current, "");
      assert.deepEqual(fresh.queuedRef.current, []);
    };
    return { database, live, lock, draftSaves, typed, refuse, release, sendAll };
  }

  for (const [conversation, messageCount] of [["a new", 0], ["an ongoing", 2]] as const) {
    for (const { end, saves } of [
      { end: "before", saves: ["NEXT", "NEXT", "NEXT"] },
      { end: "during", saves: ["NEXT", "NEXT", "NEXT", ""] },
    ]) {
      test(`a lock that ends ${end} the next Send does not bring a delivered message back in ${conversation} conversation`, async (t) => {
        const { database, lock, draftSaves, typed, refuse, release, sendAll } = await refusedByLock(t, messageCount);
        await typed();
        await refuse();
        assert.equal(database().draft, "FIRST");
        await release();
        assert.deepEqual(savedTexts(database), ["FIRST"]);
        if (end === "before") lock.draft = false;
        else lock.endsWithQueueSave = true;
        await sendAll();
        assert.deepEqual(draftSaves, saves, "typing, the refusal and Send each save once");
      });
    }

    test(`the text typed in ${conversation} conversation while the database is locked is there after a restart`, async (t) => {
      const { database, live, lock, typed, refuse, release, sendAll } = await refusedByLock(t, messageCount);
      await typed();
      await refuse();
      lock.draft = false;
      await release();
      const fresh = await restartQueue(database);
      assert.equal(fresh.scope.draftRef.current, "NEXT");
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), ["FIRST"]);
      assert.equal(live.scope.draftRef.current, "NEXT");
      await sendAll();
    });

    test(`the next Send in ${conversation} conversation does not save again the text that typing saved`, async (t) => {
      const { lock, draftSaves, typed, refuse, release, sendAll } = await refusedByLock(t, messageCount);
      lock.draft = false;
      await typed();
      await refuse();
      await release();
      await sendAll();
      assert.deepEqual(draftSaves, ["NEXT"]);
    });
  }

  for (const committed of [false, true]) {
    test(`SQLite keeps an ordinary NEXT ${committed ? "out of" : "in"} the queue when the app restarts ${committed ? "after" : "before"} it commits`, async (t) => {
      const { database, live, finish, sent } = await ordinaryQueue(t);
      await finish(0);
      assert.deepEqual(sent(), ["FIRST", "NEXT"]);
      if (committed) database({ commit: live.calls[1] });
      const fresh = await restartQueue(database);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), committed ? ["LATER"] : ["NEXT", "LATER"]);
    });
  }

  test("remove and edit take an ordinary message out of the saved queue", async (t) => {
    const { database, live } = await ordinaryQueue(t);
    const [next, later] = live.queuedRef.current;
    live.handleRemoveQueued(next.id);
    await live.heldQueueWriter.flush("a");
    assert.deepEqual(savedTexts(database), ["LATER"]);
    live.handleEditQueued(later.id);
    await live.heldQueueWriter.flush("a");
    assert.deepEqual(database().rows, []);
  });

  test("Stop sends each ordinary message once and leaves nothing saved", async (t) => {
    const { database, live, finish, sent } = await ordinaryQueue(t);
    for (const index of [0, 1]) {
      await live.handleCancel();
      await finish(index);
    }
    assert.deepEqual(sent(), ["FIRST", "NEXT", "LATER"]);
    assert.deepEqual(savedTexts(database), ["LATER"]);
    await finish(2);
    assert.deepEqual(database().rows, []);
    assert.equal(live.heldQueues.has("a"), false);
  });

  test("an ordinary message that fails before it commits waits at the head of the held queue", async (t) => {
    const { database, live, finish, sent } = await ordinaryQueue(t);
    await finish(0);
    live.queuedRef.current = [...live.queuedRef.current, { ...queueItem("b"), origin: "user" }];
    live.calls[1].result.reject(new Error("connection dropped"));
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    assert.deepEqual(sent(), ["FIRST", "NEXT"]);
    assert.equal(live.heldQueues.has("a"), true);
    assert.deepEqual(savedTexts(database), ["NEXT", "LATER"]);
  });

  for (const failed of [false, true]) {
    test(`FIRST finishes while LATER is saved after NEXT, and NEXT goes out when that save ${failed ? "fails" : "ends"}`, async (t) => {
      const { live, finish, sent } = await ordinaryQueue(t, ["NEXT"]);
      const gate = deferred<void>();
      const write = live.storage.setHeldQueue;
      live.storage.setHeldQueue = async (change) => {
        await gate.promise;
        return write(change);
      };
      live.setDraft("LATER");
      live.submitComposer();
      await setImmediate();
      live.calls[0].result.resolve({ conversationId: "a" });
      await setImmediate();
      assert.deepEqual(sent(), ["FIRST"]);
      live.storage.setHeldQueue = write;
      if (failed) gate.reject(new Error("disk full"));
      else gate.resolve();
      await setImmediate();
      await live.heldQueueWriter.flush("a");
      await setImmediate();
      assert.deepEqual(sent(), ["FIRST", "NEXT"]);
      assert.equal(live.scope.draftRef.current, failed ? "LATER" : "");
      await finish(1);
      assert.deepEqual(sent(), failed ? ["FIRST", "NEXT"] : ["FIRST", "NEXT", "LATER"]);
    });
  }

  for (const stored of [true, false]) {
    test(`FIRST fails ${stored ? "after" : "before"} storage has it while LATER is saved after NEXT, and nothing goes out when that save ends`, async (t) => {
      const { database, live, sent } = await ordinaryQueue(t, ["NEXT"]);
      const gate = deferred<void>();
      const write = live.storage.setHeldQueue;
      live.storage.setHeldQueue = async (change) => {
        await gate.promise;
        return write(change);
      };
      live.setDraft("LATER");
      live.submitComposer();
      await setImmediate();
      if (stored) storeFirst(live);
      live.calls[0].result.reject(new Error("connection dropped"));
      await setImmediate();
      gate.resolve();
      await live.heldQueueWriter.flush("a");
      await setImmediate();
      assert.deepEqual(sent(), ["FIRST"]);
      assert.deepEqual(savedTexts(database), stored ? ["NEXT", "LATER"] : ["FIRST", "NEXT", "LATER"]);
      assert.equal(live.heldQueues.has("a"), !stored);
    });
  }

  test("a message that storage refuses to confirm holds its queue, and the next send releases it in order", async (t) => {
    const { live, finish, send, sent } = await ordinaryQueue(t);
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
    live.handleRemoveQueued(live.queuedRef.current[1].id);
    await finish(0);
    assert.deepEqual(sent(), ["FIRST"]);
    assert.equal(live.heldQueues.has("a"), true);
    live.storage.setHeldQueue = write;
    await send("AFTER");
    for (const index of [1, 2]) await finish(index);
    assert.deepEqual(sent(), ["FIRST", "NEXT", "AFTER"]);
  });

  test("Stop with a rejected send after NEXT commits sends LATER and holds nothing", async (t) => {
    const { database, live, finish, sent } = await ordinaryQueue(t);
    await finish(0);
    database({ commit: live.calls[1] });
    await live.handleCancel();
    live.calls[1].result.reject(new Error("cancelled"));
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    await setImmediate();
    assert.deepEqual(sent(), ["FIRST", "NEXT", "LATER"]);
    assert.equal(live.heldQueues.has("a"), false);
  });

  test("text that the user types and clears during a first message is not a draft after a restart", async (t) => {
    const { database, live } = await firstMessageWaits(t);
    await live.handleQueueMessage("NEXT", [], [], "a", false);
    live.setDraft("typo");
    await live.flushConversationDraft("a");
    assert.equal(database().draft, "typo");
    live.setDraft("");
    await delay(320);
    assert.equal(live.calls.length, 1);
    assert.equal(database().draft, "");
  });

  test("text typed after an empty draft is saved while a first message is sent", async (t) => {
    const { database, live } = await firstMessageWaits(t);
    live.setDraft("typo");
    live.setDraft("");
    await delay(320);
    live.setDraft("NEXT");
    await delay(320);
    assert.equal(live.calls.length, 1);
    assert.equal(database().draft, "NEXT");
  });

  test("an image queued while a first message is sent does not wait for that message", async (t) => {
    const { database, live } = await firstMessageWaits(t);
    live.setDraft("typo");
    live.setDraft("");
    await delay(320);
    live.setDraftAttachments([image("only")]);
    void live.handleQueueMessage("", [], [image("only")] as never, "a", false);
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    assert.deepEqual(live.queuedRef.current.map((item) => item.attachments), [[image("only")]]);
    assert.equal(database().rows.length, 1);
    assert.deepEqual(live.scope.draftAttachmentsRef.current, []);
  });

  test("images that go with NEXT leave the composer, and an image added during the save stays", async (t) => {
    const { live } = await ordinaryQueue(t, []);
    const gate = deferred<void>();
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = async (change) => {
      await gate.promise;
      return write(change);
    };
    live.setDraft("NEXT");
    live.setDraftAttachments([image("sent")]);
    void live.handleQueueMessage("NEXT", [], [image("sent")] as never, "a", false);
    await setImmediate();
    live.setDraftAttachments([image("sent"), image("new")]);
    gate.resolve();
    await setImmediate();
    assert.deepEqual(live.scope.draftAttachmentsRef.current, [image("new")]);
    assert.deepEqual(live.queuedRef.current.map((item) => item.attachments), [[image("sent")]]);
    assert.equal(live.scope.draftRef.current, "");
  });

  test("a review queued during FIRST is not saved, because the review keeps its own draft", async (t) => {
    const { database, live, finish, send, sent } = await ordinaryQueue(t, ["NEXT"]);
    const write = live.storage.setHeldQueue;
    const writes: string[] = [];
    live.storage.setHeldQueue = (change) => {
      writes.push(change.queue ?? "");
      return write(change);
    };
    const delivered = live.handleQueueMessage("REVIEW", [], [], "a", true);
    await setImmediate();
    await send("LATER");
    assert.deepEqual(savedTexts(database), ["NEXT", "LATER"]);
    for (const index of [0, 1, 2, 3]) await finish(index);
    assert.equal(await delivered, true);
    assert.deepEqual(sent(), ["FIRST", "NEXT", "REVIEW", "LATER"]);
    assert.ok(writes.length > 0);
    assert.ok(writes.every((queue) => !queue.includes("REVIEW")));
  });

  test("an ordinary queue that waits only for the route goes out when the user chooses a model", async (t) => {
    const { live, finish, sent } = await ordinaryQueue(t);
    live.held.add("a");
    await finish(0);
    assert.deepEqual(sent(), ["FIRST"]);
    live.applyModelChoice("fixture");
    await setImmediate();
    await setImmediate();
    assert.deepEqual(sent(), ["FIRST", "NEXT"]);
    await finish(1);
    assert.deepEqual(sent(), ["FIRST", "NEXT", "LATER"]);
  });

  test("an ordinary message refused because the user chooses a model goes out when the choice is saved", async (t) => {
    const { live, sent } = await ordinaryQueue(t, ["NEXT"]);
    const route = deferred<void>();
    const saveRoute = live.storage.setConversationAgentBackend;
    live.storage.setConversationAgentBackend = async (change) => {
      await route.promise;
      return saveRoute(change);
    };
    const draft = deferred<void>();
    const saveDraft = live.storage.setConversationDraft;
    live.storage.setConversationDraft = async (change) => {
      await draft.promise;
      return saveDraft(change);
    };
    live.setDraft("LATER");
    live.calls[0].result.resolve({ conversationId: "a" });
    await setImmediate();
    live.applyModelChoice("fixture");
    draft.resolve();
    await setImmediate();
    assert.deepEqual(sent(), ["FIRST"]);
    route.resolve();
    await setImmediate();
    await setImmediate();
    assert.deepEqual(sent(), ["FIRST", "NEXT"]);
    assert.equal(live.scope.draftRef.current, "LATER");
  });

  for (const stored of [true, false]) {
    test(`an ordinary queue behind a turn that failed ${stored ? "after" : "before"} storage had its message does not go out when the user chooses a model`, async (t) => {
      const { live, sent } = await ordinaryQueue(t);
      if (stored) storeFirst(live);
      live.calls[0].result.reject(new Error("connection dropped"));
      await setImmediate();
      live.applyModelChoice("fixture");
      await setImmediate();
      await setImmediate();
      assert.deepEqual(sent(), ["FIRST"]);
      assert.deepEqual(live.queuedRef.current.map((item) => item.text), stored ? ["NEXT", "LATER"] : ["FIRST", "NEXT", "LATER"]);
    });
  }

  test("a turn that fails after the route was free keeps its queue when the user chooses a model", async (t) => {
    const { live, finish, send, sent } = await ordinaryQueue(t, []);
    live.held.add("a");
    await finish(0);
    live.held.delete("a");
    await send("SECOND");
    await send("NEXT");
    live.calls[1].result.reject(new Error("connection dropped"));
    await setImmediate();
    live.applyModelChoice("fixture");
    await setImmediate();
    await setImmediate();
    assert.deepEqual(sent(), ["FIRST", "SECOND"]);
  });

  test("a message queued during a first subscription turn goes out when the user chooses a model", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([], 1, "sqlite", database);
    const model = { id: "fixture", agentBackend: "claude_session", defaultEffort: "low", reasoningEfforts: [] };
    Object.assign(live.scope, {
      agentBackendForModel: () => "claude_session",
      automaticTargets: () => [{}], handoffLaunch: () => ({ agentBackend: "claude_session", model: "fixture", accountId: "other" }),
      modelsRef: { current: [model] },
    });
    Object.assign(live, live.rebuild());
    live.flags.agentChat = true;
    const steps = queueSteps(database, live);
    await steps.send("FIRST");
    assert.equal(live.held.has("a"), true);
    await steps.send("NEXT");
    await steps.finish(0);
    live.scope.conversationsRef.current[0].messageCount = 2;
    assert.deepEqual(steps.sent(), ["FIRST"]);
    live.applyModelChoice("fixture");
    await setImmediate();
    await setImmediate();
    assert.deepEqual(steps.sent(), ["FIRST", "NEXT"]);
  });

  test("a held queue does not go out when the user chooses a model", async (t) => {
    const { database } = await ordinaryQueue(t);
    const fresh = await restartQueue(database);
    fresh.applyModelChoice("fixture");
    await setImmediate();
    await setImmediate();
    assert.deepEqual(fresh.calls, []);
    assert.equal(fresh.heldQueues.has("a"), true);
  });

  test("NEXT sent again after a failed save and a restart goes behind the older messages", async (t) => {
    const { database, live, send } = await releasedQueue(t);
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
    await send("NEXT");
    live.storage.setHeldQueue = write;
    const restarted = queueSteps(database, await restartQueue(database));
    assert.equal(restarted.live.scope.draftRef.current, "NEXT");
    restarted.live.submitComposer();
    await setImmediate();
    for (const index of [0, 1, 2]) await restarted.finish(index);
    assert.deepEqual(restarted.sent(), ["FIRST", "RETRY", "NEXT"]);
    assert.deepEqual(database().rows, []);
  });

  test("the last message in flight finishes while NEXT is saved, and NEXT still goes out from the saved queue", async (t) => {
    const { database, live, finish, send, sent } = await releasedQueue(t);
    await finish(0);
    assert.deepEqual(sent(), ["FIRST", "RETRY"]);
    const gate = deferred<void>();
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = async (change) => {
      await gate.promise;
      return write(change);
    };
    await send("NEXT");
    database({ commit: live.calls[1] });
    live.calls[1].result.resolve({ conversationId: "a" });
    await setImmediate();
    assert.deepEqual(live.queuedRef.current, []);
    live.storage.setHeldQueue = write;
    gate.resolve();
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    assert.deepEqual(sent(), ["FIRST", "RETRY", "NEXT"]);
    assert.equal(live.calls[2].heldQueueId, live.queuedRef.current[0].id);
    assert.deepEqual((await restartQueue(database)).queuedRef.current.map((item) => item.text), ["NEXT"]);
    await finish(2);
    assert.deepEqual(database().rows, []);
  });

  for (const finished of [false, true]) {
    test(`NEXT sent again after a failed save keeps its place when FIRST ${finished ? "finished" : "still runs"}`, async (t) => {
      const { live, finish, send, sent } = await releasedQueue(t);
      const write = live.storage.setHeldQueue;
      live.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
      await send("NEXT");
      assert.equal(live.scope.draftRef.current, "NEXT");
      assert.equal(live.heldQueues.has("a"), true);
      live.storage.setHeldQueue = write;
      if (finished) await finish(0);
      assert.deepEqual(sent(), ["FIRST"]);
      live.submitComposer();
      await setImmediate();
      assert.equal(live.scope.draftRef.current, "");
      assert.equal(live.heldQueues.has("a"), false);
      if (!finished) await finish(0);
      await send("LATER");
      assert.deepEqual(live.queuedRef.current.map((item) => item.text), ["RETRY", "NEXT", "LATER"]);
      for (const index of [1, 2, 3]) await finish(index);
      assert.deepEqual(sent(), ["FIRST", "RETRY", "NEXT", "LATER"]);
    });
  }

  test("a queue that FIRST holds again stays held after a failed save of NEXT", async (t) => {
    const { live, send, sent } = await releasedQueue(t);
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = () => Promise.reject(new Error("disk full"));
    await send("NEXT");
    live.storage.setHeldQueue = write;
    live.calls[0].result.reject(new Error("connection dropped"));
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    assert.equal(live.heldQueues.has("a"), true);
    live.submitComposer();
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    assert.deepEqual(sent(), ["FIRST", "FIRST"]);
    assert.deepEqual(live.queuedRef.current.map((item) => item.text), ["FIRST", "NEXT", "RETRY"]);
  });

  test("text typed while NEXT is saved stays in the composer without NEXT", async (t) => {
    const { database, live, send } = await releasedQueue(t);
    const gate = deferred<void>();
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = async (change) => {
      await gate.promise;
      return write(change);
    };
    await send("NEXT");
    live.setDraft("NEXT and");
    live.setDraft("NEXT and more");
    live.setDraftAttachments([image("new")]);
    await live.flushConversationDraft("a");
    assert.equal(database().draft, "NEXT and more");
    gate.resolve();
    await setImmediate();
    await live.flushConversationDraft("a");
    assert.equal(live.scope.draftRef.current, "and more");
    assert.deepEqual(live.scope.draftAttachmentsRef.current, [image("new")]);
    const fresh = await restartQueue(database);
    assert.equal(fresh.scope.draftRef.current, "and more");
    assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), ["FIRST", "RETRY", "NEXT"]);
  });

  test("a message sent before React renders again does not include the message that was just queued", async (t) => {
    const { database, live } = await ordinaryQueue(t, []);
    // React renders a state change in a later task, unless flushSync asks for it now.
    let state = "";
    let rendered = "";
    const render = () => { rendered = state; };
    live.scope.setDraftState = (text) => { state = text; };
    live.scope.flushSync = (update) => { update(); render(); };
    live.scope.renderedDraft = () => rendered;
    const app = live.rebuild();
    const gate = deferred<void>();
    const write = live.storage.setHeldQueue;
    live.storage.setHeldQueue = async (change) => {
      await gate.promise;
      return write(change);
    };
    app.setDraft("NEXT");
    render();
    app.submitComposer();
    await setImmediate();
    app.setDraft("NEXTLATER");
    render();
    app.submitComposer();
    assert.equal(live.scope.draftRef.current, "NEXTLATER", "Enter during the save keeps the text in the composer");
    gate.resolve();
    await setImmediate();
    app.submitComposer();
    await setImmediate();
    assert.deepEqual(live.queuedRef.current.map((item) => item.text), ["NEXT", "LATER"]);
    assert.deepEqual(savedTexts(database), ["NEXT", "LATER"]);
    assert.equal(live.scope.draftRef.current, "");
  });

  for (const { name, next, left } of [
    { name: "the user stays", next: "NEXT", left: false },
    { name: "both messages have the same text", next: "FIRST", left: false },
    { name: "the user left", next: "NEXT", left: true },
  ]) {
    test(`a failed ordinary first send never leaves NEXT in the draft and in the saved queue (${name})`, async (t) => {
      const database = sqliteProfile(t);
      const live = queueFixture([], 1, "sqlite", database);
      Object.assign(live.scope.conversationsRef.current[0], { draftOnly: true });
      live.scope.navigationIsCurrent = () => !left;
      const app = live.rebuild();
      const draftsAtQueueWrite: string[] = [];
      const write = live.storage.setHeldQueue;
      live.storage.setHeldQueue = async (change) => {
        await write(change);
        draftsAtQueueWrite.push(database().draft);
      };
      app.setDraft("FIRST");
      app.submitComposer();
      await setImmediate();
      assert.deepEqual(live.calls.map((call) => call.text), ["FIRST"]);
      app.setDraft(next);
      await app.flushConversationDraft("a");
      app.submitComposer();
      assert.equal(database().draft, next);
      live.calls[0].result.reject(new Error("connection dropped"));
      await setImmediate();
      await live.heldQueueWriter.flush("a");
      assert.deepEqual(draftsAtQueueWrite, left ? ["", ""] : [""]);
      await delay(320);
      await app.flushConversationDraft("a");
      const fresh = await restartQueue(database);
      assert.equal(fresh.scope.draftRef.current, left ? "" : "FIRST");
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), left ? ["FIRST", next] : [next]);
    });
  }

  for (const accepted of [true, false]) {
    test(`SQLite restart ${accepted ? "after" : "before"} the new worktree accepts NEXT`, async (t) => {
      const database = sqliteProfile(t);
      const { app, handlers, flush, commit } = await refusedNext(t, 2, database);
      void handlers.handleRunInNewWorktree();
      await flush();
      assert.equal(app.calls[1].conversationId, null);
      if (accepted) await commit(1);
      const fresh = await restartQueue(database);
      assert.deepEqual(fresh.queuedRef.current.map((item) => item.text), accepted ? ["TAIL"] : ["NEXT", "TAIL"]);
    });
  }

  for (const accepted of [true, false]) {
    test(`a new worktree on another subscription ${accepted ? "does not keep the sent NEXT" : "keeps the refused NEXT"} as its draft`, async (t) => {
      const database = sqliteProfile(t);
      const { app, flush, commit } = await refusedNext(t, 2, database);
      Object.assign(app.scope, {
        agentBackendForModel: () => "claude_session",
        automaticTargets: () => [{}],
        handoffLaunch: () => ({ agentBackend: "claude_session", model: "fixture", accountId: "other" }),
        modelsRef: { current: [{ id: "fixture", agentBackend: "claude_session", defaultEffort: "low", reasoningEfforts: [] }] },
      });
      app.flags.agentChat = true;
      void app.rebuild().handleRunInNewWorktree();
      await flush();
      const id = app.calls[1].conversationId;
      assert.ok(id && id !== "a");
      assert.equal(database().drafts[id], "NEXT");
      if (accepted) await commit(1);
      const state = database();
      assert.equal(state.drafts[id], accepted ? "" : "NEXT");
      assert.deepEqual(state.rows.map((row) => parseHeldQueue("a", row.queue).map((item) => item.text)),
        [accepted ? ["TAIL"] : ["NEXT", "TAIL"]]);
    });
  }

  test("Send with an unconfirmed route says why and keeps the text and the held queue", async (t) => {
    const database = sqliteProfile(t);
    const live = queueFixture([{ id: "first", text: "FIRST", conversationId: "a", failedFirstSend: true }], 1, "sqlite", database);
    live.setQueueHeld("a", true);
    live.held.add("a");
    live.setDraft("RETRY");
    live.submitComposer();
    await setImmediate();
    assert.deepEqual(live.notices, ["The subscription route was not confirmed. Choose a model before sending again."]);
    assert.equal(live.scope.draftRef.current, "RETRY");
    assert.equal(live.heldQueues.has("a"), true);
    assert.deepEqual(live.queuedRef.current.map((item) => item.text), ["FIRST"]);
  });

  test("a released queue goes on when the user chooses a model that confirms the route", async (t) => {
    const { live, finish, sent } = await releasedQueue(t);
    live.held.add("a");
    await finish(0);
    assert.deepEqual(sent(), ["FIRST"]);
    live.applyModelChoice("fixture");
    await setImmediate();
    await live.heldQueueWriter.flush("a");
    await setImmediate();
    assert.deepEqual(sent(), ["FIRST", "RETRY"]);
  });
}

type RefusalMoment = "before" | "during" | "after";
type SendPoint = {
  name: string;
  messageCount: number;
  current?: string | null;
  items?: (referenceIds?: string[]) => QueuedMessage[];
  terminal?: "new" | "live";
  /** Text and references of the message are in the composer at the start. */
  typed?: boolean;
  /** Storage keeps the queue entry until it has the message. */
  durable?: boolean;
  /** Where a refused message waits when the composer is empty. */
  returnsTo: "composer" | "queue";
  start: (table: ReturnType<typeof sendTable>) => void | Promise<void>;
};

const queuedMessage = (conversationId: string, extra: Partial<QueuedMessage> = {}) => (referenceIds?: string[]): QueuedMessage[] =>
  [{ id: "MESSAGE", text: "MESSAGE", conversationId, origin: "user", editableText: "MESSAGE", referenceIds, ...extra }];

/** One composer, its queue and a terminal, with a record of each drop of the saved draft. */
function sendTable(t: test.TestContext, point: SendPoint, moment: RefusalMoment | "none") {
  const refused = moment === "before" ? ["missing"] : undefined;
  const { messageCount, current = "a", terminal } = point;
  const busy = busyWorkspace(t, messageCount, point.items?.(refused) ?? []);
  const { app, flush, rows } = busy;
  const { scope } = app;
  const drafts = scope.draftsByConversationRef.current;
  const draftRef = scope.draftRef;
  const draftDrops: string[] = [];
  const draftSaves: string[] = [];
  const written: string[] = [];
  const spawn = deferred<{ id: string }>();
  const attach = deferred<object>();
  const consume = deferred<object>();
  let spawns = 0;
  drafts.clear();
  scope.currentConversationIdRef.current = current;
  const noteDraft = (_id: string, text: string) => {
    draftSaves.push(text);
    if (!text) draftDrops.push(text);
  };
  Object.assign(scope, {
    clearComposerDraftLocally: (id: string | null) => { if (id) drafts.set(id, ""); else draftRef.current = ""; },
    restoreComposerDraftLocally: (id: string | null, text: string) => { if (id) drafts.set(id, text); else draftRef.current = text; },
    scheduleConversationDraftSave: noteDraft,
    persistConversationDraft: (id: string, text: string) => { noteDraft(id, text); return Promise.resolve(null); },
  });
  if (terminal) {
    const entry = { session: { id: "session", conversationId: "a", mode: "terminal_embedded", status: "running" } };
    Object.assign(scope, {
      isSessionBackend: () => true, modeForConversationSelection: () => "agent",
      agentSessionStore: {
        getSnapshot: () => ({ entries: terminal === "live" ? [entry] : [], laneOptions: [] }),
        create: () => { spawns += 1; return spawn.promise; },
      },
    });
    Object.assign(scope.ipc, { terminal: {
      attach: () => attach.promise,
      write: ({ data }: { data: string }) => { written.push(data); return Promise.resolve(); },
    } });
    Object.assign(scope.ipc.storage, {
      consumeConversationDraft: () => { draftDrops.push("consumed"); return consume.promise; },
    });
  }
  const handlers = app.rebuild();
  /** The places where the user can still find the message. */
  const copies = () => [
    ...[...drafts.values(), draftRef.current].map((text) => ["composer", text]),
    ...app.queuedRef.current.map((item) => ["queue", item.text]),
  ].filter(([, text]) => text === "MESSAGE").map(([where]) => where);
  const errors = () => app.notices.filter(Boolean);
  /** The delivery to a terminal waits on real timers. */
  const settle = async (done: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!done() && Date.now() < deadline) await flush();
    await flush();
  };
  const attached = { session: { status: "running" }, sequence: 1, scrollback: "" };
  return {
    ...busy, app, rows, handlers, drafts, draftRef, draftDrops, draftSaves, written, copies, errors, settle, spawn, attach, consume, attached, refused,
    get spawns() { return spawns; },
  };
}

const compose = (id: string | null): SendPoint["start"] => ({ handlers, drafts, draftRef, refused }) => {
  if (id) drafts.set(id, "MESSAGE");
  else draftRef.current = "MESSAGE";
  void handlers.sendMessage("MESSAGE", id, { clearComposerDraft: true, referenceIds: refused });
};

const SEND_POINTS: SendPoint[] = [
  { name: "the first message of a saved draft", messageCount: 0, typed: true, returnsTo: "composer", start: compose("a") },
  { name: "a message in an ongoing conversation", messageCount: 2, typed: true, returnsTo: "composer", start: compose("a") },
  { name: "the first message of a new conversation", messageCount: 2, current: null, typed: true, returnsTo: "composer", start: compose(null) },
  {
    name: "a message in the queue of a conversation", messageCount: 2, durable: true, returnsTo: "queue",
    items: (referenceIds) => [...queuedMessage("a")(referenceIds), ...ordinary("REMOVED")],
    start: async ({ handlers, flush }) => {
      // A change of the queue saves it.
      handlers.handleRemoveQueued("REMOVED");
      await flush();
      handlers.dispatchNextQueuedMessage("a");
    },
  },
  {
    name: "a queued message for a new conversation", messageCount: 2, current: null, returnsTo: "composer",
    items: queuedMessage(NEW_THREAD, { pinnedProjectId: 1 }),
    start: ({ handlers }) => { handlers.dispatchQueuedNewThreadMessage(); },
  },
  {
    name: "a retry of a held queue", messageCount: 2, durable: true, returnsTo: "queue",
    items: queuedMessage("a", { failedFirstSend: true }),
    start: async ({ handlers, flush }) => {
      handlers.setQueueHeld("a", true);
      await flush();
      handlers.setQueueHeld("a", false);
      handlers.dispatchNextQueuedMessage("a");
    },
  },
  { name: "a message that opens a terminal", messageCount: 2, terminal: "new", typed: true, returnsTo: "composer", start: compose("a") },
  { name: "a message to an open terminal", messageCount: 2, terminal: "live", typed: true, returnsTo: "composer", start: compose("a") },
];

for (const point of SEND_POINTS) {
  /** Starts the send and checks that nothing dropped the message before storage or the terminal had it. */
  const startSend = async (table: ReturnType<typeof sendTable>) => {
    await point.start(table);
    await table.flush();
    assert.deepEqual(table.draftDrops, [], "the saved draft stays until the message is stored");
    if (point.durable) assert.deepEqual(await table.saved(), ["MESSAGE"], "the saved queue has the message until storage does");
  };

  test(`${point.name}: a refusal before the send leaves the message in its place`, async (t) => {
    const table = sendTable(t, point, "before");
    await startSend(table);
    assert.equal(table.app.calls.length + table.spawns + table.written.length, 0);
    assert.deepEqual(table.copies(), [point.typed ? "composer" : "queue"]);
    assert.notDeepEqual(table.errors(), [], "the user sees an error");
  });

  test(`${point.name}: a refusal during the send gives the message back once`, async (t) => {
    const table = sendTable(t, point, "during");
    await startSend(table);
    if (point.typed) assert.deepEqual(table.copies(), [], "the field empties at send time");
    if (point.terminal === "new") table.spawn.reject(new Error("no terminal"));
    else if (point.terminal) table.attach.resolve({ ...table.attached, session: { status: "exited" } });
    else table.app.calls[0].result.reject(new Error("storage refused the message"));
    await table.settle(() => table.copies().length > 0);
    assert.deepEqual(table.copies(), [point.returnsTo]);
    assert.deepEqual(table.draftDrops, []);
    assert.notDeepEqual(table.errors(), [], "the user sees an error");
  });

  if (point.typed) {
    test(`${point.name}: a refused message waits in the queue when the composer has newer text`, async (t) => {
      const table = sendTable(t, point, "during");
      await startSend(table);
      const id = point.current === null ? null : "a";
      if (id) table.drafts.set(id, "NEWER");
      else table.draftRef.current = "NEWER";
      if (point.terminal === "new") table.spawn.reject(new Error("no terminal"));
      else if (point.terminal) table.attach.resolve({ ...table.attached, session: { status: "exited" } });
      else table.app.calls[0].result.reject(new Error("storage refused the message"));
      await table.settle(() => table.copies().length > 0);
      assert.deepEqual(table.copies(), ["queue"]);
      assert.equal(id ? table.drafts.get(id) : table.draftRef.current, "NEWER");
      assert.deepEqual(table.draftSaves, [], "typing already saved the newer text");
      assert.equal(table.handlers.dispatchNextQueuedMessage(id), false, "the message waits for the user");
      assert.equal(table.handlers.dispatchQueuedNewThreadMessage(), false);
    });
  }

  test(`${point.name}: an error after storage has the message does not queue it again`, async (t) => {
    const table = sendTable(t, point, "after");
    const { app } = table;
    await startSend(table);
    if (point.terminal) {
      table.spawn.resolve({ id: "session" });
      table.attach.resolve(table.attached);
      await table.settle(() => table.draftDrops.length > 0);
      table.consume.reject(new Error("the draft is locked"));
      await table.settle(() => table.errors().length > 0);
      assert.deepEqual(table.copies(), []);
      return;
    }
    const stored = [{ role: "user", content: "MESSAGE", createdAt: new Date(Date.now() + 1000).toISOString() }];
    if (point.current === null) {
      const rows = [...table.rows, { id: "n", projectId: 1, messageCount: 1, workflowMode: "build" }];
      app.storage.listConversations = () => Promise.resolve(rows);
      app.transcripts.set("n", stored);
    } else {
      app.transcripts.set("a", stored);
      if (point.durable) await table.commit(0);
    }
    app.calls[0].result.reject(new Error("the provider failed"));
    await table.flush();
    // The composer offers the failed message of an ongoing conversation again. The queue would send it twice.
    assert.deepEqual(table.copies(), point.typed && point.current !== null && point.messageCount > 0 ? ["composer"] : []);
    assert.deepEqual(table.queued(), []);
  });

  test(`${point.name}: a normal send goes out once and leaves a clean field`, async (t) => {
    const table = sendTable(t, point, "none");
    const { app } = table;
    await startSend(table);
    if (point.terminal) {
      table.spawn.resolve({ id: "session" });
      table.attach.resolve(table.attached);
      await table.settle(() => table.draftDrops.length > 0);
      assert.deepEqual(table.draftDrops, ["consumed"]);
      assert.equal(table.spawns, point.terminal === "new" ? 1 : 0);
      assert.deepEqual(table.written, point.terminal === "new" ? [] : ["MESSAGE", "\r"]);
      assert.equal(app.calls.length, 0);
    } else {
      if (point.durable) await table.commit(0);
      app.calls[0].result.resolve({ conversationId: point.current === null ? "n" : "a" });
      await table.flush();
      assert.deepEqual(app.calls.map((call) => call.text), ["MESSAGE"]);
    }
    assert.deepEqual(table.copies(), []);
    assert.deepEqual(table.errors(), []);
  });
}

/** A message that opens a terminal. By default, its pane attaches while the agent is still silent. */
async function silentTerminal(t: test.TestContext, paneAttached = true, promptAtSpawn = true) {
  const table = sendTable(t, { name: "", messageCount: 2, terminal: "new", start: compose("a") }, "during");
  const { scope } = table.app;
  const opening: { current: TerminalOpeningMap } = { current: {} };
  const silent = { session: { status: "running" }, sequence: 0, scrollback: "" };
  let references = ["b"];
  const terminal = { read: () => Promise.resolve<object>(silent) };
  const storage = memoryStorage();
  Object.assign(scope, {
    agentSupportsInitialPrompt: () => promptAtSpawn,
    browserStorage: () => storage,
    terminalOpeningRef: opening,
    updateTerminalOpening: (id: string, event: TerminalOpeningEvent) => {
      opening.current[id] = reduceTerminalOpening(opening.current[id] ?? IDLE_TERMINAL_OPENING, event);
    },
    setReferenceIds: (change: string[] | ((current: string[]) => string[])) => {
      references = typeof change === "function" ? change(references) : change;
    },
  });
  Object.assign(scope.ipc.terminal, { attach: () => terminal.read() });
  table.drafts.set("a", "MESSAGE");
  void table.app.rebuild().sendMessage("MESSAGE", "a", { clearComposerDraft: true, referenceIds: ["b"] });
  await table.flush();
  table.spawn.resolve({ id: "session" });
  await table.flush();
  if (paneAttached) scope.updateTerminalOpening("a", { type: "attach" });
  assert.equal(opening.current.a.phase, paneAttached ? "attached" : "opening");
  assert.deepEqual(table.copies(), []);
  assert.deepEqual(references, []);
  return { table, opening, terminal, silent, references: () => references };
}

const CONPTY_SILENT_EXIT = "\x1b[6n\x1b[?9001h\x1b[?1004h\x1b[m\x1b]0;D:\\a\\halv\\halv\\silent.exe\x07\x1b[?25h\x1b[?9001l\x1b[?1004l";

// The exit event raises the sequence of a terminal that wrote nothing.
const failedStarts: [string, () => Promise<object>][] = [
  ["exits with an error and no output", () => Promise.resolve({ session: { status: "exited", exitCode: 1 }, sequence: 1, scrollback: "" })],
  ["exits cleanly and with no output", () => Promise.resolve({ session: { status: "exited", exitCode: 0 }, sequence: 1, scrollback: "" })],
  // ConPTY writes these sequences by itself on Windows.
  ["exits cleanly after only control sequences", () => Promise.resolve({ session: { status: "exited", exitCode: 0 }, sequence: 5, scrollback: CONPTY_SILENT_EXIT })],
  ["prints a start error and exits", () => Promise.resolve({ session: { status: "exited", exitCode: 1 }, sequence: 2, scrollback: "Not logged in" })],
  ["is closed while silent", () => Promise.reject(new Error("terminal session `session` was not found"))],
];
for (const [end, read] of failedStarts) {
  test(`an agent that ${end} before its pane attaches gives the message back once`, async (t) => {
    const { table, opening, terminal, references } = await silentTerminal(t, false);
    terminal.read = read;
    await table.settle(() => table.copies().length > 0);
    assert.deepEqual(table.copies(), ["composer"]);
    assert.deepEqual(references(), ["b"]);
    assert.deepEqual(table.draftDrops, []);
    assert.equal(opening.current.a.phase, "error");
    assert.notDeepEqual(table.errors(), []);
  });

  test(`an agent that ${end} after its pane attached gives the message back once`, async (t) => {
    const { table, opening, terminal, references } = await silentTerminal(t);
    terminal.read = read;
    await table.settle(() => table.copies().length > 0);
    assert.deepEqual(table.copies(), ["composer"]);
    assert.deepEqual(references(), ["b"]);
    assert.deepEqual(table.draftDrops, []);
    assert.equal(opening.current.a.phase, "error", "the terminal surface shows the error");
    assert.notDeepEqual(table.errors(), []);
  });

  test(`an agent that ${end} while another conversation is open leaves the message in its own queue`, async (t) => {
    const { table, opening, terminal, references } = await silentTerminal(t);
    table.app.scope.currentConversationIdRef.current = "b";
    table.drafts.set("b", "OTHER");
    terminal.read = read;
    await table.settle(() => table.copies().length > 0);
    assert.deepEqual(table.app.queuedRef.current.map((item) => [item.conversationId, item.text, item.referenceIds]), [["a", "MESSAGE", ["b"]]]);
    assert.deepEqual(table.copies(), ["queue"]);
    assert.equal(table.drafts.get("b"), "OTHER");
    assert.deepEqual(references(), [], "the open conversation gets no reference");
    assert.equal(table.handlers.dispatchNextQueuedMessage("a"), false, "the message waits for the user");
    assert.deepEqual(await table.saved(), ["MESSAGE"], "a restart keeps the message");
    assert.equal(opening.current.a.phase, "error");
  });
}

test("control sequences alone neither deliver a message nor stop its return", async (t) => {
  const { table, terminal, references } = await silentTerminal(t);
  let reads = 0;
  terminal.read = () => {
    reads += 1;
    return Promise.resolve({ session: { status: "running" }, sequence: 1, scrollback: "\x1b[6n" });
  };
  await table.settle(() => reads > 1);
  assert.deepEqual(table.draftDrops, [], "the agent has not started yet");
  terminal.read = failedStarts[2][1];
  await table.settle(() => table.copies().length > 0);
  assert.deepEqual(table.copies(), ["composer"]);
  assert.deepEqual(references(), ["b"]);
});

test("a message typed into a new terminal waits for text, not for control sequences", async (t) => {
  const { table, terminal } = await silentTerminal(t, true, false);
  let reads = 0;
  terminal.read = () => {
    reads += 1;
    return Promise.resolve({ session: { status: "running" }, sequence: 1, scrollback: "\x1b[6n" });
  };
  // The app types 400 ms after the read that finds the agent ready.
  await table.settle(() => reads > 3);
  assert.deepEqual(table.written, []);
  terminal.read = () => Promise.resolve({ session: { status: "running" }, sequence: 2, scrollback: "\x1b[6nReady" });
  await table.settle(() => table.written.length > 1);
  assert.deepEqual(table.written, ["MESSAGE\n\nFixture context", "\r"]);
});

test("a message comes back when the exit of its agent failed the opening before the last read", async (t) => {
  const { table, opening, terminal } = await silentTerminal(t);
  opening.current.a = { phase: "error", message: "The agent terminal exited while opening." };
  terminal.read = () => Promise.resolve({ session: { status: "exited", exitCode: 0 }, sequence: 2, scrollback: "Run /login" });
  await table.settle(() => table.copies().length > 0);
  assert.deepEqual(table.copies(), ["composer"]);
  assert.deepEqual(table.draftDrops, []);
  assert.equal(opening.current.a.phase, "error");
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  } as unknown as Storage;
}

/** A silent agent that exits with an error, in an app that can restart. */
async function returnedMessage(t: test.TestContext) {
  const sent = await silentTerminal(t);
  sent.terminal.read = failedStarts[0][1];
  await sent.table.settle(() => sent.table.copies().length > 0);
  /** The next launch knows only the saved draft and the browser storage. */
  const restart = (draft: string) => {
    delete sent.opening.current.a;
    sent.table.app.rebuild().restoreReturnedMessages([{ id: "a", draft }, { id: "b", draft: "ORDINARY" }]);
    return sent.opening.current;
  };
  return { ...sent, restart };
}

test("a restart knows which saved draft a terminal gave back", async (t) => {
  const { restart } = await returnedMessage(t);
  assert.deepEqual(restart("MESSAGE"), { a: { phase: "returned" } });
  assert.deepEqual(restart("MESSAGE"), { a: { phase: "returned" } }, "until the message goes out");
  assert.deepEqual(restart(""), {}, "the user deleted the text");
  assert.deepEqual(restart("ORDINARY"), {});
});

for (const end of ["answers", "fails again"] as const) {
  test(`a returned message sent after a restart to an agent that ${end}`, async (t) => {
    const { table, terminal, silent, opening, restart } = await returnedMessage(t);
    restart("MESSAGE");
    terminal.read = () => Promise.resolve(silent);
    void table.app.rebuild().sendMessage("MESSAGE", "a", { clearComposerDraft: true });
    await table.flush();
    assert.equal(opening.current.a.phase, "opening");
    assert.deepEqual(restart("MESSAGE"), { a: { phase: "returned" } }, "the app quits before the agent answers");
    opening.current.a = { phase: "opening" };
    terminal.read = end === "answers" ? deliveries[0][1] : failedStarts[0][1];
    await table.settle(() => end === "answers" ? table.draftDrops.length > 0 : table.copies().length > 0);
    assert.deepEqual(table.copies(), end === "answers" ? [] : ["composer"]);
    assert.equal(table.spawns, 2);
    assert.deepEqual(restart("MESSAGE"), end === "answers" ? {} : { a: { phase: "returned" } });
  });
}

test("a returned message edited from the queue under its terminal survives a restart", async (t) => {
  const { table, restart } = await returnedMessage(t);
  restart("");
  const { scope } = table.app;
  table.app.queuedRef.current = ordinary("MESSAGE");
  scope.showProTerminalSurface = true;
  table.app.rebuild().handleEditQueued("MESSAGE");
  assert.deepEqual(restart("MESSAGE"), { a: { phase: "returned" } });
});

const deliveries: [string, () => Promise<object>][] = [
  ["answers", () => Promise.resolve({ session: { status: "running" }, sequence: 1, scrollback: "" })],
  ["answers with text between control sequences", () => Promise.resolve({ session: { status: "running" }, sequence: 5, scrollback: `${CONPTY_SILENT_EXIT}visible\r\n` })],
  ["answers and exits cleanly between two reads", () => Promise.resolve({ session: { status: "exited", exitCode: 0 }, sequence: 2, scrollback: "Done" })],
  ["is alive but slow to read", () => Promise.reject(new TerminalAttachTimeout("no answer in time"))],
];
for (const [end, read] of deliveries) {
  test(`an agent that ${end} after its pane attached keeps the message`, async (t) => {
    const { table, opening, terminal, references } = await silentTerminal(t);
    terminal.read = read;
    await table.settle(() => table.draftDrops.length > 0);
    assert.deepEqual(table.draftDrops, ["consumed"]);
    assert.deepEqual(table.copies(), []);
    assert.equal(table.spawns, 1);
    assert.deepEqual(references(), []);
    assert.equal(opening.current.a.phase, "attached");
    assert.deepEqual(table.errors(), []);
  });
}

test("a refused message in the queue of a conversation the user left is no longer its saved draft", async (t) => {
  const table = sendTable(t, { name: "", messageCount: 2, start: compose("a") }, "during");
  void table.handlers.sendMessage("MESSAGE", "a", { clearComposerDraft: true });
  await table.flush();
  table.app.scope.currentConversationIdRef.current = "b";
  table.app.calls[0].result.reject(new Error("storage refused the message"));
  await table.settle(() => table.draftSaves.length > 0);
  assert.deepEqual(table.copies(), ["queue"]);
  assert.deepEqual(table.draftSaves, [""]);
});

test("a refused retry in a new worktree gives back its own text, not the text typed after the failure", async (t) => {
  const { app, flush } = busyWorkspace(t, 2, []);
  const { scope } = app;
  const drafts = scope.draftsByConversationRef.current;
  const restored: [string | null, string][] = [];
  Object.assign(scope, {
    clearComposerDraftLocally: (id: string | null) => { if (id) drafts.set(id, ""); else scope.draftRef.current = ""; },
    restoreComposerDraftLocally: (id: string | null, text: string) => {
      restored.push([id, text]);
      if (id) drafts.set(id, text);
      scope.draftRef.current = text;
    },
  });
  drafts.set("a", "FIRST");
  void app.rebuild().sendMessage("FIRST", "a", { clearComposerDraft: true });
  await flush();
  app.calls[0].result.reject(new Error("workspace is busy"));
  await flush();
  // React has not rendered the empty composer yet, so its ref still has the text of conversation "a".
  drafts.set("a", "NEWER");
  scope.draftRef.current = "NEWER";
  void app.rebuild().handleRunInNewWorktree();
  await flush();
  assert.deepEqual([app.calls[1].text, app.calls[1].conversationId], ["FIRST", null]);
  app.calls[1].result.reject(new Error("storage refused the message"));
  await flush();
  assert.deepEqual(restored, [["a", "FIRST"], [null, "FIRST"]]);
  assert.equal(drafts.get("a"), "NEWER");
});
