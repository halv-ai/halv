/// <reference types="node" />
// IPC test of the manual continue of a stopped agent turn (#126). It grew
// from the M0 probe (tests/m0-quota-ipc.probe.ts of t_20f02407). It drives
// the fixture transport only: no CLI, no network, no real account. The
// typed stop that Rust sends on the `error` delta is a fixture here; the
// Rust parser and bridge tests prove that Rust emits it.
import assert from "node:assert/strict";
import test from "node:test";

import type { WalletState } from "../src/accountWallet.ts";
import {
  buildHandoffMessage,
  handoffLaunch,
  handoffTargets,
  parseTurnStop,
  type TurnStop,
} from "../src/agentHandoff.ts";
import { createUxAuditHarnessMock } from "../src/harness/mock-ipc.ts";
import { readHarnessSelection } from "../src/harness/states.ts";
import type { ChatModel, ConversationSummary, StoredMessage } from "../src/types.ts";

const workspaceId = "audit-wt-login";
const first = "Fixture first user turn";
const partial = "Fixture partial response";

const MODELS: ChatModel[] = [
  {
    id: "claude-code:opus",
    label: "Opus",
    reasoningEfforts: ["high"],
    defaultEffort: "high",
    supportsFastMode: false,
    agentBackend: "claude_session",
    agentSessionModel: "opus",
  },
  {
    id: "codex:gpt-5.4",
    label: "GPT-5.4",
    reasoningEfforts: ["medium"],
    defaultEffort: "medium",
    supportsFastMode: false,
    agentBackend: "codex_session",
    agentSessionModel: "gpt-5.4",
  },
];

const WALLET: WalletState = {
  claude: {
    activeId: "fixture-claude-a",
    systemDefault: { email: null, plan: null },
    accounts: [
      {
        id: "fixture-claude-a",
        email: "a@fixture.test",
        organizationName: null,
        plan: "Max",
        folderMissing: false,
        managed: true,
        createdAt: "2026-11-01T00:00:00Z",
      },
      {
        id: "fixture-claude-b",
        email: "b@fixture.test",
        organizationName: null,
        plan: "Max",
        folderMissing: false,
        managed: true,
        createdAt: "2026-11-01T00:00:00Z",
      },
    ],
  },
  codex: {
    activeId: null,
    handoffEligible: true,
    systemDefault: { email: "codex@example.com", plan: "plus" },
    accounts: [],
  },
  recovered: false,
};

type Scenario = {
  name: string;
  deltas: string[];
  error: string;
  // The stop that Rust would send for this class.
  stop: Omit<TurnStop, "agentKind" | "laneKind" | "accountId" | "agentSessionId">;
  offers: boolean;
};

const SCENARIOS: Scenario[] = [
  {
    name: "weekly limit before any output",
    deltas: [],
    error: "Claude Code turn failed: weekly limit",
    stop: { reason: "usageLimit", window: "weekly", progress: "none" },
    offers: true,
  },
  {
    name: "ordinary error",
    deltas: [],
    error: "Claude Code turn failed: boom",
    stop: { reason: "error", progress: "none" },
    offers: false,
  },
  {
    name: "limit after partial text",
    deltas: [partial],
    error: "Claude Code turn failed: weekly limit",
    stop: { reason: "usageLimit", window: "weekly", progress: "partialText" },
    offers: true,
  },
  {
    name: "limit after a tool effect",
    deltas: ["\n\n_Write: notes.md._\n\n"],
    error: "Claude Code turn failed: weekly limit",
    stop: { reason: "usageLimit", window: "weekly", progress: "toolActivity" },
    offers: true,
  },
  {
    name: "unknown signal",
    deltas: [],
    error: "Claude Code turn failed: rate limited",
    stop: { reason: "unavailable", progress: "none" },
    offers: false,
  },
];

type HarnessWindow = {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  location: { search: string };
  __harnessChatStreamFailure: null | { deltas: string[]; error: string; turnStop?: unknown };
  __harnessChatSends?: Array<{
    conversationId: string;
    agentBackend: string | null;
    model: string;
    accountId: string | null;
    freshSession: boolean;
    text: string;
  }>;
  __harnessTerminalWrites: unknown[];
};

async function withHarness(
  run: (context: {
    win: HarnessWindow;
    invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
    bus: Array<{ kind: string; text?: string; turnStop?: unknown }>;
  }) => Promise<void>,
) {
  const win: HarnessWindow = {
    setTimeout,
    clearTimeout,
    location: { search: "" },
    __harnessChatStreamFailure: null,
    __harnessTerminalWrites: [],
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=workspace-tabs-dark"));
  const bus: Array<{ kind: string; text?: string; turnStop?: unknown }> = [];
  const unsubscribe = mock.subscribe("chat_delta", (delta) =>
    bus.push(delta as (typeof bus)[number]),
  );
  try {
    await run({ win, invoke: mock.invoke, bus });
  } finally {
    unsubscribe();
    Reflect.deleteProperty(globalThis, "window");
  }
}

for (const scenario of SCENARIOS) {
  test(`stopped agent turn: ${scenario.name}`, async () => {
    await withHarness(async ({ win, invoke, bus }) => {
      // New agent here with the flag: a chat conversation with the Claude
      // Code backend in the worktree, and no terminal.
      let conversation = await invoke<ConversationSummary>("storage_set_conversation_goal", {
        conversationId: null,
        goal: null,
        model: "claude-code:opus",
        projectId: 1,
        workspaceId,
      });
      const conversationId = conversation.id;
      await invoke("storage_set_conversation_mode", { conversationId, mode: "chat" });
      conversation = await invoke<ConversationSummary>("storage_set_conversation_agent_backend", {
        conversationId,
        agentBackend: "claude_session",
        agentSessionModel: "opus",
      });
      assert.equal(conversation.mode, "chat");
      const messages = () => invoke<StoredMessage[]>("storage_get_messages", { conversationId });
      const send = (args: Record<string, unknown>) =>
        invoke("chat_send", {
          conversationId,
          projectId: 1,
          workspaceId,
          approvalPolicy: null,
          agentMode: false,
          workflowMode: "default",
          userInitiated: true,
          effort: "high",
          ...args,
        });

      const turnStop = {
        agentKind: "claude",
        laneKind: "claudeSubscription",
        accountId: "fixture-claude-a",
        agentSessionId: "fixture-session-a",
        ...scenario.stop,
      };
      win.__harnessChatStreamFailure = {
        deltas: scenario.deltas,
        error: scenario.error,
        turnStop,
      };
      await assert.rejects(
        send({ text: first, model: "opus", agentBackend: "claude_session" }),
        (error) => error === scenario.error,
      );
      const before = await messages();
      // The partial text stays as the error row, as in the native path.
      assert.deepEqual(
        before.map((row) => [row.role, row.content, row.error]),
        [
          ["user", first, false],
          ["assistant", scenario.deltas.join("") || scenario.error, true],
        ],
      );
      const errorDelta = bus.find((delta) => delta.kind === "error");
      const stop = parseTurnStop(errorDelta?.turnStop);
      assert.ok(stop, "the error delta carries a typed stop");
      assert.equal(stop.reason, scenario.stop.reason);
      assert.equal(stop.progress, scenario.stop.progress);
      assert.deepEqual(
        bus.filter((delta) => delta.kind === "delta").map((delta) => delta.text),
        scenario.deltas,
      );

      // Nothing runs on its own: one send so far, and no terminal write.
      assert.equal(win.__harnessChatSends?.length, 1);
      assert.equal(win.__harnessTerminalWrites.length, 0);

      const targets = handoffTargets({
        stop,
        wallet: WALLET,
        models: MODELS,
        nowMs: Date.now(),
      });
      assert.equal(targets !== null, scenario.offers);
      if (!targets) return;
      assert.deepEqual(
        targets.claudeAccounts.map((target) => target.accountId),
        ["fixture-claude-b"],
      );

      // The user clicks Codex. One new message, a fresh native session, no
      // account change, and the same Halv conversation.
      const text = buildHandoffMessage(before, stop);
      assert.ok(text);
      assert.equal(text.includes("fixture-claude-a"), false);
      assert.equal(text.includes("fixture-session-a"), false);
      assert.equal(text.includes(partial), scenario.stop.progress === "partialText");
      assert.equal(text.includes("used tools"), scenario.stop.progress === "toolActivity");
      const codex = handoffLaunch(targets.codex, "opus");
      assert.deepEqual(codex, {
        agentBackend: "codex_session",
        model: "gpt-5.4",
        accountId: "system",
        freshSession: true,
      });
      // The destination fails before doing work. Its route and synthetic
      // request must not replace the original prompt used by Retry.
      win.__harnessChatStreamFailure = { deltas: [], error: "Fixture destination stopped" };
      await assert.rejects(
        send({ text, ...codex }),
        (error) => error === "Fixture destination stopped",
      );
      const after = await messages();
      assert.deepEqual(after, before);
      const sends = win.__harnessChatSends ?? [];
      assert.equal(sends.length, 2);
      assert.deepEqual(
        sends[1],
        {
          conversationId,
          agentBackend: "codex_session",
          model: "gpt-5.4",
          accountId: "system",
          freshSession: true,
          automaticContinuation: false,
          subscriptionOnly: false,
          text,
        },
      );
      const summary = (await invoke<ConversationSummary[]>("storage_list_conversations")).find(
        (row) => row.id === conversationId,
      );
      assert.equal(summary?.workspaceId, workspaceId);
      assert.equal(summary?.agentBackend, "claude_session");
      assert.equal(summary?.agentSessionModel, "opus");
      assert.equal(win.__harnessTerminalWrites.length, 0);
    });
  });
}

test("a continue on another Claude account names the account for this send only", async () => {
  await withHarness(async ({ win, invoke }) => {
    const conversation = await invoke<ConversationSummary>("storage_set_conversation_goal", {
      conversationId: null,
      goal: null,
      model: "claude-code:opus",
      projectId: 1,
      workspaceId,
    });
    const target = handoffTargets({
      stop: {
        reason: "usageLimit",
        window: "weekly",
        progress: "none",
        agentKind: "claude",
        laneKind: "claudeSubscription",
        accountId: "fixture-claude-a",
        agentSessionId: "fixture-session-a",
      },
      wallet: WALLET,
      models: MODELS,
      nowMs: Date.now(),
    })!.claudeAccounts[0];
    const launch = handoffLaunch(target, "opus")!;
    win.__harnessChatStreamFailure = { deltas: [], error: "Fixture destination stopped" };
    await assert.rejects(
      invoke("chat_send", {
        conversationId: conversation.id,
        text: "Continue",
        model: launch.model,
        effort: "high",
        projectId: 1,
        workspaceId,
        agentMode: false,
        workflowMode: "default",
        userInitiated: true,
        agentBackend: launch.agentBackend,
        accountId: launch.accountId,
        freshSession: launch.freshSession,
      }),
    );
    assert.deepEqual(
      win.__harnessChatSends?.map((send) => [send.agentBackend, send.accountId, send.freshSession]),
      [["claude_session", "fixture-claude-b", true]],
    );
    // The wallet keeps its active account.
    const state = await invoke<WalletState>("wallet_list");
    assert.notEqual(state.claude.activeId, "fixture-claude-b");
  });
});

test("a chosen account or a fresh session needs an agent session model", async () => {
  await withHarness(async ({ invoke }) => {
    await assert.rejects(
      invoke("chat_send", {
        conversationId: null,
        text: "Hello",
        model: "gpt-5.4",
        effort: "medium",
        projectId: 1,
        workspaceId,
        agentMode: false,
        workflowMode: "default",
        userInitiated: true,
        accountId: "fixture-claude-b",
      }),
      (error) => error === "A chosen account or a new session needs an agent session model.",
    );
  });
});
