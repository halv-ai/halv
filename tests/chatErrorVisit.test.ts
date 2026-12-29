import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers";
import test from "node:test";
import { compileFunction } from "node:vm";
import { withFailedFirst, withMessageAfterFailedFirst } from "../src/heldQueue.ts";
import { holdForSend, takeBackFailure } from "../src/sendReceipt.ts";
import { writeReturnedMessage } from "../src/terminalOpening.ts";
import type { QueuedMessage } from "../src/types.ts";
import { legacyNavigation, navigationConversationId } from "../src/appNavigation.ts";
import { restartLaneForAgentSession } from "../src/agentSessions.ts";
import { conversationTerminalForSend, restartPlanTerminal } from "../src/planTerminal.ts";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replaceAll("\r\n", "\n");

// Run the App handlers without a WebView. Stub IPC and unrelated composer
// settings, but keep the send, draft wait, terminal and banner logic intact.
const makeHandlers = (scope: Record<string, unknown>) => {
  const source = [
    "chatViewKey", "resetChatVisit", "updateChatVisit", "currentChatVisit",
    "publishChatError", "captureChatError", "flushConversationDraft", "sendMessage",
    "chatSendIsHandoffBlocked", "chatSendIsPending",
    "sendIntoConversationTerminal", "handleCancel", "liveHandoffStopFor", "stopReattachedHandoff",
    "forgetReturnedMessage", "keepReturnedMessage",
  ].map((name) => {
    const start = app.search(new RegExp(`\\n  (?:async )?function ${name}\\(`));
    assert.notEqual(start, -1, `App defines ${name}`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 4);
  }).join("\n");
  return compileFunction(
    `${stripTypeScriptTypes(source)}\nreturn { currentChatVisit, sendMessage, handleCancel, stopReattachedHandoff };`,
    Object.keys(scope),
  )(...Object.values(scope));
};

const geminiPlanSplit = { session: {
  id: "gemini-split", conversationId: "a", agentKind: "gemini", mode: "terminal_embedded",
  status: "running", laneKind: "custom", cliSessionId: "gemini-1", planReadOnly: true,
} };

const planWithoutCliSession = { session: {
  id: "plan-pane", conversationId: "a", agentKind: "claude", mode: "terminal_embedded",
  status: "running", laneKind: "claudeSubscription", cliSessionId: null, planReadOnly: true,
} };

for (const [name, reopen, entries, refused, sentFrom] of [
  ["a delayed Pro send still shows its error in the original visit", false, [], false, "elsewhere"],
  ["a delayed Pro send cannot show its error after A → B → A", true, [], false, "elsewhere"],
  ["a send leaves a read-only split of another agent open and starts its own terminal", false, [geminiPlanSplit], false, "elsewhere"],
  ["a refused command waits in the queue, and the terminal and the typed text and images stay", false, [planWithoutCliSession], true, "elsewhere"],
  ["a refused composer send puts its text back once", false, [planWithoutCliSession], true, "composer"],
] as const) {
  test(name, async () => {
    const killed: string[] = [];
    const a = { id: "a", projectId: 1, workflowMode: "build", draftOnly: true, messageCount: 0, draft: "Saved text" };
    const draft = Promise.withResolvers<typeof a>();
    const launchedFor: string[] = [];
    const queuedRef = { current: [] as QueuedMessage[] };
    const failure = refused ? "cannot continue this read-only terminal" : "Fixture terminal failure";
    const drafts = new Map([[a.id, "Typed text"]]);
    const fromComposer = sentFrom === "composer";
    const images = new Map<string, string[]>([[a.id, fromComposer ? [] : ["image"]]]);
    let restores = 0;
    let banner = { visit: 0, message: null as string | null };
    const navigationRef = { current: legacyNavigation(a.id) };
    const currentConversationIdRef = { current: a.id };
    const noOp = () => {};
    const handlers = makeHandlers({
      navigationRef, currentConversationIdRef, navigationConversationId, conversationTerminalForSend,
      restartPlanTerminal, restartLaneForAgentSession, agentSessionTitle: () => "Fixture",
      unfinishedPlanRestartsRef: { current: new Map() },
      draftsByConversationRef: { current: drafts },
      draftAttachmentsByConversationRef: { current: images },
      restoreComposerDraftLocally: (id: string, value: string, attachments: string[]) => {
        restores += 1;
        drafts.set(id, value);
        images.set(id, attachments);
      },
      clearComposerDraftLocally: (id: string) => drafts.set(id, ""),
      scheduleConversationDraftSave: noOp, writeReturnedMessage, browserStorage: () => null,
      workspaceTabsStore: { getSnapshot: () => undefined },
      chatVisitRef: { current: { key: "chat:a", visit: 0 } },
      workspaceBusyRetryRef: { current: null }, lentAdmissionsRef: { current: new Map() },
      setChatBanner: (next: typeof banner | ((previous: typeof banner) => typeof banner)) => {
        banner = typeof next === "function" ? next(banner) : next;
      },
      conversationTargetForNewInput: () => currentConversationIdRef.current,
      reattachedHandoffs: { current: new Map() },
      chatRouteIsHeld: () => false,
      liveHandoffStops: { current: new Map() },
      replaying: { current: new Set<string>() },
      conversationTurnKey: (id: string) => id,
      conversationTurnState: () => null,
      conversationSendRoute: () => "send",
      conversationTurnStore: { getSnapshot: () => ({ runningConversationIds: [] }) },
      runningTurnKeyForView: () => null,
      NEW_THREAD: "new",
      draftSaveTimersRef: { current: new Map() },
      draftSavePromisesRef: { current: new Map([[a.id, draft.promise]]) },
      unsavedDraftsRef: { current: new Set() }, composerSendsRef: { current: new Set() }, draftClearsRef: { current: new Set() },
      conversationsRef: { current: [a] },
      clearTurnStop: noOp,
      turnStopsRef: { current: new Map() },
      navigationGenerationRef: { current: 0 },
      missedDrainsRef: { current: new Set() }, heldQueueStateRef: { current: { held: new Set(), saved: new Map() } }, withMessageAfterFailedFirst, holdForSend, takeBackFailure, setQueueHeld: noOp,
      heldQueueWriter: { savingDraft: new Map() },
      deletedConversationIdsRef: { current: new Set() }, queuedRef, withFailedFirst, queuedMessageId: () => "returned",
      replaceQueuedMessages: (next: QueuedMessage[]) => { queuedRef.current = next; },
      projectIdForQueuedTarget: () => 1,
      selectedProjectIdRef: { current: 1 }, selectedWorkspaceIdRef: { current: null },
      requestProjectIdForInput: (_existing: boolean, projectId: number) => projectId,
      requestSettingsForConversation: () => ({ model: "claude", agentBackend: "claude_session" }),
      modelsRef: { current: [] },
      draftCredentialProfileId: null, draftApprovalPolicy: null, draftWorkflowMode: "default",
      featureFlagStore: { getSnapshot: () => ({ agentChat: false }) },
      requestModelForChatModel: () => "claude",
      modeForConversationSelection: () => "agent",
      conversationAccountOverride: () => null,
      conversationAccountOverridesRef: { current: {} },
      draftFastMode: false,
      resolveInputRoute: () => ({ kind: "chat" }),
      agentTerminalMode: () => "terminal_embedded",
      agentTerminalAppStore: { getSnapshot: () => "built-in" },
      probeForGhostty: () => null,
      connectGateProbe: null,
      isSessionBackend: () => true,
      effectivePolicy: () => "read_only",
      conversationDefaultsRef: { current: { approvalPolicy: "read_only" } },
      composerProject: null,
      agentKindForBackend: () => "claude",
      agentSessionStore: {
        getSnapshot: () => ({ entries, laneOptions: [] }),
        kill: (id: string) => Promise.resolve(killed.push(id)),
        create: ({ agentKind, conversationId }: { agentKind: string; conversationId: string }) => {
          assert.equal(agentKind, "claude");
          launchedFor.push(conversationId);
          return Promise.reject(new Error(failure));
        },
      },
      projects: [{ id: a.projectId }],
      resolveTerminalSplitAgentLane: async () => ({}),
      updateTerminalOpening: noOp,
      agentSupportsInitialPrompt: () => true,
      agentLaunchCwd: () => "/fixture",
      t: (message: string) => message,
      errorMessage: (error: Error) => error.message,
    });

    const { sendMessage } = handlers as {
      sendMessage: (text: string, id: string, options?: { queueIfPending: boolean; clearComposerDraft: boolean }) => Promise<unknown>;
    };
    const send = sendMessage("Fixture prompt", a.id, refused
      ? { queueIfPending: true, clearComposerDraft: fromComposer }
      : undefined);
    assert.deepEqual(launchedFor, [], "the send waits for the draft save");
    if (reopen) {
      for (const id of ["b", a.id]) {
        navigationRef.current = legacyNavigation(id);
        currentConversationIdRef.current = id;
        handlers.currentChatVisit();
      }
    }
    draft.resolve(a);
    await send;

    assert.deepEqual(launchedFor, refused ? [] : [a.id], "the terminal launch still targets A");
    assert.deepEqual(killed, []);
    if (refused) assert.match(banner.message ?? "", new RegExp(failure));
    else assert.equal(banner.message, reopen ? null : failure);
    assert.equal(drafts.get(a.id), "Typed text");
    assert.deepEqual(images.get(a.id), fromComposer ? [] : ["image"]);
    assert.equal(restores, fromComposer ? 1 : 0);
    assert.deepEqual(queuedRef.current.map((item) => [item.conversationId, item.text]), fromComposer ? [] : [[a.id, "Fixture prompt"]],
      "the refused message goes back to one place, the composer or the queue of A");
  });
}

for (const stopBeforeSend of [true, false]) {
  test(stopBeforeSend ? "Stop during the workspace lookup never submits the handoff"
    : "Stop during IPC delivery cancels only the accepted handoff claim", async () => {
    const a = { id: "a", projectId: 1, workflowMode: "build" };
    const workspace = Promise.withResolvers<string>();
    const lookupStarted = Promise.withResolvers<void>();
    const delivery = Promise.withResolvers<{ conversationId: string }>();
    const sendStarted = Promise.withResolvers<void>();
    const timers: (() => void)[] = [];
    const sends: { handoffRequestId?: string }[] = [];
    const cancels: object[] = [];
    const outcome = { sent: false, failed: false, cancelled: false };
    let messages: { content: string }[] = [{ content: "Source prompt" }];
    let turn: object | null = null;
    let running = false;
    let drained = false;
    let reads = 0;
    const noOp = () => {};
    const { createHandoffStop } = await import("../src/handoffRelease.ts");
    const handlers = makeHandlers({
      createHandoffStop,
      liveHandoffStops: { current: new Map() },
      window: { crypto, setTimeout: (callback: () => void) => { timers.push(callback); } },
      navigationRef: { current: legacyNavigation(a.id) }, navigationConversationId,
      workspaceTabsStore: { getSnapshot: () => undefined },
      chatVisitRef: { current: { key: "chat:a", visit: 0 } },
      workspaceBusyRetryRef: { current: null }, lentAdmissionsRef: { current: new Map() }, setChatBanner: noOp,
      conversationTargetForNewInput: () => a.id, currentConversationIdRef: { current: a.id },
      reattachedHandoffs: { current: new Map() },
      chatRouteIsHeld: () => false,
      replaying: { current: new Set() },
      conversationTurnKey: (id: string) => id, conversationTurnState: () => turn,
      conversationSendRoute: () => "send",
      conversationTurnStore: {
        getSnapshot: () => ({ runningConversationIds: new Set(running ? [a.id] : []) }),
        setConversationTurnState: (_id: string, state: object) => { turn = state; },
        setStreamBuffer: noOp, deleteStreamBuffer: noOp,
      },
      NEW_THREAD: "new", draftSaveTimersRef: { current: new Map() },
      deletedConversationIdsRef: { current: new Set() }, draftSavePromisesRef: { current: new Map() }, unsavedDraftsRef: { current: new Set() }, composerSendsRef: { current: new Set() }, draftClearsRef: { current: new Set() }, saveDraftAfterMessage: noOp, conversationsRef: { current: [a] },
      turnStopsRef: { current: new Map() }, navigationGenerationRef: { current: 0 },
      missedDrainsRef: { current: new Set() }, heldQueueStateRef: { current: { held: new Set(), saved: new Map() } }, withMessageAfterFailedFirst, holdForSend, takeBackFailure, setQueueHeld: noOp,
      projectIdForQueuedTarget: () => 1,
      selectedProjectIdRef: { current: 1 }, selectedWorkspaceIdRef: { current: null },
      requestProjectIdForInput: () => 1,
      requestSettingsForConversation: () => ({ model: "claude", agentBackend: "claude_session" }),
      modelsRef: { current: [] }, draftCredentialProfileId: null,
      draftApprovalPolicy: null, draftWorkflowMode: "default",
      conversationAccountOverride: () => null, conversationAccountOverridesRef: { current: new Map() },
      modeForConversationSelection: () => "agent", draftFastMode: false,
      resolveInputRoute: () => ({ kind: "chat" }), isSessionBackend: () => true,
      conversationRequestSettingsRef: { current: new Map() },
      navigationIsCurrent: () => true, setConversationRunning: (_id: string, next: boolean) => { running = next; },
      setReasoningByConversation: noOp, setToolCallsByConversation: noOp, setTaskPlansByConversation: noOp,
      setPendingApprovals: noOp, setTranscriptScrollSignal: noOp,
      setMessages: (update: (previous: typeof messages) => typeof messages) => { messages = update(messages); },
      workspaceIdForConversation: () => { lookupStarted.resolve(); return workspace.promise; },
      runningTurnKeyForView: () => running ? a.id : null,
      guidedTaskPhase: null,
      updateConversationTurnState: (_id: string, patch: object) => { turn = { ...turn, ...patch }; },
      requestChatCancel: async (id: string) => { cancels.push({ conversationId: id }); },
      ipc: {
        agent: { sessionPendingHandoff: async () => {
          reads += 1;
          if (reads === 1) return null;
          return {
            attemptId: reads === 2 ? "older-native-id" : "accepted-native-id",
            requestId: reads === 2 ? "other-request" : sends[0].handoffRequestId,
            text: "Same handoff text",
          };
        } },
        chat: {
          send: (request: typeof sends[number]) => { sends.push(request); sendStarted.resolve(); return delivery.promise; },
          cancel: async (args: object) => { cancels.push(args); },
        },
      },
      agentSessionStore: { refreshSessions: async () => {} },
      applyFastResponseMetadata: noOp, appendSkippedMentionNotices: noOp,
      switchComposerDraft: noOp, openConversation: noOp, loadMessages: async () => [],
      loadConversations: noOp, refreshStatus: noOp, refreshSavingsTotals: noOp,
      clearConversationTurnState: () => { turn = null; },
      writeReturnedMessage, browserStorage: () => null, terminalOpeningRef: { current: {} },
      draftsByConversationRef: { current: new Map() }, draftAttachmentsByConversationRef: { current: new Map() },
      dispatchNextQueuedMessage: () => { drained = true; },
    });
    const send = handlers.sendMessage("Same handoff text", a.id, {
      handoff: { agentBackend: "codex_session", model: "gpt", modelId: "gpt", effort: "low", outcome },
    });
    await lookupStarted.promise;
    if (!stopBeforeSend) {
      workspace.resolve("fixture-workspace");
      await sendStarted.promise;
    }
    await handlers.handleCancel();
    assert.deepEqual(cancels, [], "Stop must not cancel by conversation ID alone");
    if (stopBeforeSend) {
      workspace.resolve("fixture-workspace");
      delivery.resolve({ conversationId: a.id });
      await send;
      assert.deepEqual(sends, []);
      assert.deepEqual(messages.map(({ content }) => content), ["Source prompt"]);
      assert.equal(outcome.sent, false);
      assert.equal(drained, false);
    } else {
      assert.match(sends[0].handoffRequestId!, /^[0-9a-f-]{36}$/);
      for (let i = 0; i < 2; i += 1) {
        assert.deepEqual(cancels, []);
        assert.equal(timers.length, 1);
        timers.shift()!();
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(cancels, [{ conversationId: a.id, handoffAttemptId: "accepted-native-id" }]);
      delivery.resolve({ conversationId: a.id });
      await send;
    }
    assert.equal(outcome.cancelled, true);
    assert.equal(running, false);
    assert.equal(turn, null);
    assert.equal(timers.length, 0);
  });
}

for (const failure of [false, true]) {
  test(`a ${failure ? "failed" : "successful"} reattached Stop cannot change a replacement attempt`, async () => {
    const conversationId = "a";
    const original = { attemptId: crypto.randomUUID(), requestId: null, text: "Same text" };
    const replacement = { ...original, attemptId: crypto.randomUUID() };
    const marker = (pending: typeof original) => ({ pending, stopRequested: null, refreshing: false });
    const reattached = new Map([[conversationId, marker(original)]]);
    const cancel = Promise.withResolvers<void>();
    const calls: object[] = [];
    const banner: unknown[] = [];
    const handlers = makeHandlers({
      navigationRef: { current: legacyNavigation(conversationId) }, navigationConversationId,
      workspaceTabsStore: { getSnapshot: () => undefined }, chatVisitRef: { current: { key: "chat:a", visit: 0 } },
      setChatBanner: (value: unknown) => { banner.push(value); },
      errorMessage: (error: Error) => error.message,
      reattachedHandoffs: { current: reattached },
      setReattachedHandoff: (id: string, next: ReturnType<typeof marker>) => { reattached.set(id, next); },
      ipc: { chat: { cancel: (args: object) => { calls.push(args); return cancel.promise; } } },
    });
    const stopped = handlers.stopReattachedHandoff(conversationId);
    assert.deepEqual(calls, [{ conversationId, handoffAttemptId: original.attemptId }]);
    assert.equal(reattached.get(conversationId)?.stopRequested, "pending");
    const next = marker(replacement);
    reattached.set(conversationId, next);
    if (failure) cancel.reject(new Error("Old Stop failed"));
    else cancel.resolve();
    await stopped;
    assert.equal(reattached.get(conversationId), next);
    assert.deepEqual(banner, []);
  });
}
