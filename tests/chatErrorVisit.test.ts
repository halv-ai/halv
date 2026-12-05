import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { compileFunction } from "node:vm";
import { legacyNavigation, navigationConversationId } from "../src/appNavigation.ts";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8").replaceAll("\r\n", "\n");

// Run the App handlers without a WebView. Stub IPC and unrelated composer
// settings, but keep the send, draft wait, terminal and banner logic intact.
const makeHandlers = (scope: Record<string, unknown>) => {
  const source = [
    "chatViewKey", "resetChatVisit", "updateChatVisit", "currentChatVisit",
    "publishChatError", "captureChatError", "flushConversationDraft", "sendMessage",
    "sendIntoConversationTerminal",
  ].map((name) => {
    const start = app.search(new RegExp(`\\n  (?:async )?function ${name}\\(`));
    assert.notEqual(start, -1, `App defines ${name}`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 4);
  }).join("\n");
  return compileFunction(
    `${stripTypeScriptTypes(source)}\nreturn { currentChatVisit, sendMessage };`,
    Object.keys(scope),
  )(...Object.values(scope));
};

for (const reopen of [false, true]) {
  test(reopen ? "a delayed Pro send cannot show its error after A → B → A"
    : "a delayed Pro send still shows its error in the original visit", async () => {
    const a = { id: "a", projectId: 1, workflowMode: "build", draftOnly: true, messageCount: 0 };
    const draft = Promise.withResolvers<typeof a>();
    const launchedFor: string[] = [];
    const failure = "Fixture terminal failure";
    let banner = { visit: 0, message: null as string | null };
    const navigationRef = { current: legacyNavigation(a.id) };
    const currentConversationIdRef = { current: a.id };
    const noOp = () => {};
    const handlers = makeHandlers({
      navigationRef, currentConversationIdRef, navigationConversationId,
      workspaceTabsStore: { getSnapshot: () => undefined },
      chatVisitRef: { current: { key: "chat:a", visit: 0 } },
      workspaceBusyRetryRef: { current: null },
      setChatBanner: (next: typeof banner | ((previous: typeof banner) => typeof banner)) => {
        banner = typeof next === "function" ? next(banner) : next;
      },
      conversationTargetForNewInput: () => currentConversationIdRef.current,
      reattachedHandoffs: { current: new Map() },
      replaying: { current: new Set<string>() },
      conversationTurnKey: (id: string) => id,
      conversationTurnState: () => null,
      conversationSendRoute: () => "send",
      conversationTurnStore: { getSnapshot: () => ({ runningConversationIds: [] }) },
      NEW_THREAD: "new",
      draftSaveTimersRef: { current: new Map() },
      draftSavePromisesRef: { current: new Map([[a.id, draft.promise]]) },
      conversationsRef: { current: [a] },
      clearTurnStop: noOp,
      turnStopsRef: { current: new Map() },
      navigationGenerationRef: { current: 0 },
      requestProjectIdForInput: (_existing: boolean, projectId: number) => projectId,
      requestSettingsForConversation: () => ({ model: "claude", agentBackend: "claude_session" }),
      modelsRef: { current: [] },
      draftCredentialProfileId: null,
      featureFlagStore: { getSnapshot: () => ({ agentChat: false }) },
      requestModelForChatModel: () => "claude",
      modeForConversationSelection: () => "agent",
      conversationAccountOverride: () => null,
      conversationAccountOverridesRef: { current: {} },
      draftFastMode: false,
      resolveInputRoute: () => ({ kind: "chat" }),
      agentSessionModeForProMode: () => "terminal_embedded",
      probeForGhostty: () => null,
      connectGateProbe: null,
      isSessionBackend: () => true,
      effectivePolicy: () => "read_only",
      conversationDefaultsRef: { current: { approvalPolicy: "read_only" } },
      composerProject: null,
      agentKindForBackend: () => "claude",
      agentSessionStore: {
        getSnapshot: () => ({ entries: [], laneOptions: [] }),
        create: async ({ conversationId }: { conversationId: string }) => {
          launchedFor.push(conversationId);
          throw new Error(failure);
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

    const send = handlers.sendMessage("Fixture prompt");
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

    assert.deepEqual(launchedFor, [a.id], "the terminal launch still targets A");
    assert.equal(banner.message, reopen ? null : failure);
  });
}
