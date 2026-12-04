import assert from "node:assert/strict";
import test from "node:test";

import type { WalletState } from "../src/accountWallet.ts";
import {
  HANDOFF_LIMITS,
  buildHandoffMessage,
  conversationAccountOverride,
  handoffLaunch,
  handoffTargets,
  parseTurnStop,
  setConversationAccountOverride,
  stoppedAccountEmail,
  type ConversationAccountOverrides,
  type TurnStop,
} from "../src/agentHandoff.ts";
import type { ChatModel, StoredMessage } from "../src/types.ts";

const NOW = Date.UTC(2026, 11, 3, 12);

function weeklyStop(overrides: Partial<TurnStop> = {}): TurnStop {
  return {
    reason: "usageLimit",
    window: "weekly",
    progress: "none",
    agentKind: "claude",
    laneKind: "claudeSubscription",
    accountId: "claude-a",
    agentSessionId: "session-a",
    ...overrides,
  };
}

function wallet(overrides: Partial<WalletState> = {}): WalletState {
  const account = (id: string, email: string, extra = {}) => ({
    id,
    email,
    organizationName: null,
    plan: "Max",
    folderMissing: false,
    managed: true,
    createdAt: "2026-11-01T00:00:00Z",
    ...extra,
  });
  return {
    claude: {
      activeId: "claude-a",
      systemDefault: { email: "system@example.com", plan: "Pro" },
      accounts: [
        account("claude-a", "a@example.com"),
        account("claude-b", "b@example.com"),
        account("claude-c", "c@example.com"),
        account("claude-gone", "gone@example.com", { folderMissing: true }),
        account("claude-login", "login@example.com", { needsSignIn: true }),
        account("claude-a-copy", "A@Example.com"),
      ],
    },
    codex: {
      activeId: "codex-1",
      handoffEligible: true,
      systemDefault: { email: null, plan: null },
      accounts: [account("codex-1", "codex@example.com", { plan: "Plus" })],
    },
    recovered: false,
    ...overrides,
  };
}

test("a cached Codex model cannot authorize a handoff without an eligible wallet login", () => {
  for (const state of [null, wallet({ codex: {
    activeId: null, systemDefault: { email: null, plan: null }, accounts: [],
  } }), wallet({ codex: {
    ...wallet().codex, handoffEligible: false,
  } })]) {
    const targets = handoffTargets({ stop: weeklyStop(), wallet: state, models: MODELS });
    assert.equal(targets?.codex.blocker, "codexSubscriptionRequired");
    assert.equal(handoffLaunch(targets!.codex, "opus"), null);
  }
});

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

function message(role: "user" | "assistant", content: string, index: number): StoredMessage {
  return {
    id: `m-${index}`,
    conversationId: "conversation-1",
    role,
    content,
    createdAt: new Date(NOW + index * 1000).toISOString(),
    model: "opus",
    inputTokens: null,
    outputTokens: null,
    error: false,
    mentions: null,
    tokensSaved: null,
    savingsUsd: null,
  } as StoredMessage;
}

test("a typed stop parses, and a malformed one gives null", () => {
  const stop = parseTurnStop({
    reason: "usageLimit",
    window: "weekly",
    resetsAt: NOW + 3_600_000,
    progress: "partialText",
    agentKind: "claude",
    laneKind: "claudeSubscription",
    accountId: "claude-a",
    agentSessionId: "session-a",
    turnId: "turn-1",
  });
  assert.deepEqual(stop, {
    reason: "usageLimit",
    window: "weekly",
    resetsAt: NOW + 3_600_000,
    progress: "partialText",
    agentKind: "claude",
    laneKind: "claudeSubscription",
    accountId: "claude-a",
    agentSessionId: "session-a",
    turnId: "turn-1",
  });
  for (const value of [
    null,
    "usageLimit",
    { reason: "quota", progress: "none", agentKind: "claude", agentSessionId: "s" },
    { reason: "usageLimit", progress: "maybe", agentKind: "claude", agentSessionId: "s" },
    { reason: "usageLimit", progress: "none", agentKind: "claude" },
  ]) {
    assert.equal(parseTurnStop(value), null, JSON.stringify(value));
  }
});

test("only a usage limit keeps a window and a reset time", () => {
  const error = parseTurnStop({
    reason: "error",
    window: "weekly",
    resetsAt: NOW,
    progress: "none",
    agentKind: "claude",
    agentSessionId: "s",
  });
  assert.equal(error?.window, undefined);
  assert.equal(error?.resetsAt, undefined);
  const unknown = parseTurnStop({
    reason: "usageLimit",
    window: "monthly",
    progress: "none",
    agentKind: "codex",
    agentSessionId: "s",
  });
  assert.equal(unknown?.window, "unknown");
  assert.equal(unknown?.accountId, null);
});

test("the card offers other Claude accounts of the Halv wallet and Codex", () => {
  const targets = handoffTargets({
    stop: weeklyStop(),
    wallet: wallet(),
    models: MODELS,
  });
  assert.ok(targets);
  // Not the stopped account, not the same login under another id, not a
  // missing folder, not an account that needs a sign-in (also a legacy
  // entry with a linked home, until the user signs in again through Halv).
  assert.deepEqual(
    targets.claudeAccounts.map((target) => target.accountId),
    ["claude-b", "claude-c"],
  );
  assert.equal(targets.claudeBlocker, null);
  assert.deepEqual(targets.codex, {
    kind: "codex",
    model: "gpt-5.4",
    label: "GPT-5.4",
    accountId: "codex-1",
    email: "codex@example.com",
    plan: "Plus",
    blocker: null,
  });
});

test("without another eligible Claude account the option says why", () => {
  const onlyActive = wallet();
  onlyActive.claude.accounts = onlyActive.claude.accounts.slice(0, 1);
  assert.equal(
    handoffTargets({ stop: weeklyStop(), wallet: onlyActive, models: MODELS })
      ?.claudeBlocker,
    "noOtherAccount",
  );
});

const MODELS_WITHOUT_CODEX = MODELS.filter((model) => model.agentBackend !== "codex_session");
const CODEX_WITHOUT_SUBSCRIPTION = {
  activeId: null,
  systemDefault: { email: null, plan: null },
  accounts: [],
  handoffEligible: false,
};

test("an installed but signed-out Codex needs a subscription, not an install", () => {
  const targets = handoffTargets({
    stop: weeklyStop(),
    wallet: wallet({ codex: CODEX_WITHOUT_SUBSCRIPTION }),
    models: MODELS_WITHOUT_CODEX,
    codexInstalled: true,
  });
  assert.ok(targets);
  assert.equal(targets.codex.blocker, "codexSubscriptionRequired");
  assert.equal(handoffLaunch(targets.codex, "opus"), null);
});

test("a Codex CLI that the probe did not find shows the install reason", () => {
  const targets = handoffTargets({
    stop: weeklyStop(),
    wallet: wallet({ codex: CODEX_WITHOUT_SUBSCRIPTION }),
    models: MODELS_WITHOUT_CODEX,
    codexInstalled: false,
  });
  assert.ok(targets);
  assert.equal(targets.codex.blocker, "codexMissing");
  assert.equal(handoffLaunch(targets.codex, "opus"), null);
});

test("an API-key-only Codex login cannot continue even with a model", () => {
  // The wallet reports no subscription identity for an API-key login.
  const targets = handoffTargets({
    stop: weeklyStop(),
    wallet: wallet({ codex: CODEX_WITHOUT_SUBSCRIPTION }),
    models: MODELS,
    codexInstalled: true,
  });
  assert.ok(targets);
  assert.equal(targets.codex.blocker, "codexSubscriptionRequired");
  assert.equal(handoffLaunch(targets.codex, "opus"), null);
});

test("an eligible Codex subscription without a model shows the model reason", () => {
  for (const codexInstalled of [true, undefined]) {
    const targets = handoffTargets({
      stop: weeklyStop(),
      wallet: wallet(),
      models: MODELS_WITHOUT_CODEX,
      codexInstalled,
    });
    assert.ok(targets);
    assert.equal(targets.codex.blocker, "codexModelUnavailable");
    assert.equal(handoffLaunch(targets.codex, "opus"), null);
  }
});

test("a System default stop excludes the wallet account of the same login", () => {
  const state = wallet();
  state.claude.accounts.push({
    id: "claude-system-copy",
    email: "system@example.com",
    organizationName: null,
    plan: "Pro",
    folderMissing: false,
    managed: true,
    createdAt: "2026-11-01T00:00:00Z",
  });
  // Rust sends null for System default. An older build (and the snapshot
  // of an unpinned launch) holds the wallet id "system"; both must read as
  // System default.
  const fromRust = parseTurnStop({
    reason: "usageLimit",
    window: "weekly",
    progress: "none",
    agentKind: "claude",
    laneKind: "claudeSubscription",
    accountId: null,
    agentSessionId: "session-system",
  })!;
  const fromSnapshotId = parseTurnStop({ ...fromRust, accountId: "system" })!;
  assert.equal(fromSnapshotId.accountId, null);
  for (const stop of [fromRust, fromSnapshotId, weeklyStop({ accountId: "system" })]) {
    assert.equal(stoppedAccountEmail(stop, state), "system@example.com");
    const ids = handoffTargets({ stop, wallet: state, models: MODELS })
      ?.claudeAccounts.map((target) => target.accountId);
    assert.deepEqual(ids, ["claude-a", "claude-b", "claude-c"], JSON.stringify(stop));
  }
});

test("an account that stopped earlier in the conversation is not offered again", () => {
  // A stopped, the user continued on B, and B stopped too.
  const first = weeklyStop({ accountId: "claude-a", agentSessionId: "session-a" });
  const second = weeklyStop({ accountId: "claude-b", agentSessionId: "session-b" });
  const ids = handoffTargets({
    stop: second,
    wallet: wallet(),
    models: MODELS,
    earlierStops: [first, second],
  })?.claudeAccounts.map((target) => target.accountId);
  // Not A, and not the copy of A under another id.
  assert.deepEqual(ids, ["claude-c"]);
  // An ordinary error does not mark an account as stopped.
  const afterError = handoffTargets({
    stop: second,
    wallet: wallet(),
    models: MODELS,
    earlierStops: [weeklyStop({ reason: "error", window: undefined })],
  })?.claudeAccounts.map((target) => target.accountId);
  assert.deepEqual(afterError, ["claude-a", "claude-c", "claude-a-copy"]);
  // System default that stopped earlier excludes its login too.
  const state = wallet();
  state.claude.systemDefault.email = "c@example.com";
  const afterSystem = handoffTargets({
    stop: second,
    wallet: state,
    models: MODELS,
    earlierStops: [weeklyStop({ accountId: null })],
  });
  assert.equal(afterSystem?.claudeBlocker, null);
  assert.deepEqual(
    afterSystem?.claudeAccounts.map((target) => target.accountId),
    ["claude-a", "claude-a-copy"],
  );
});

test("only a usage limit of Claude Code offers targets", () => {
  for (const stop of [
    weeklyStop({ reason: "error", window: undefined }),
    weeklyStop({ reason: "unavailable", window: undefined }),
    weeklyStop({ agentKind: "codex", laneKind: "codexChatGpt" }),
  ]) {
    assert.equal(
      handoffTargets({ stop, wallet: wallet(), models: MODELS }),
      null,
      JSON.stringify(stop),
    );
  }
  // A session (5-hour) limit and an unknown window are usage limits too.
  for (const window of ["session", "unknown"] as const) {
    assert.ok(
      handoffTargets({
        stop: weeklyStop({ window }),
        wallet: wallet(),
        models: MODELS,
      }),
    );
  }
});

test("each launch starts a fresh session pinned to the chosen account", () => {
  const targets = handoffTargets({
    stop: weeklyStop(),
    wallet: wallet(),
    models: MODELS,
  })!;
  assert.deepEqual(handoffLaunch(targets.claudeAccounts[0], "opus"), {
    agentBackend: "claude_session",
    model: "opus",
    accountId: "claude-b",
    freshSession: true,
  });
  assert.deepEqual(handoffLaunch(targets.codex, "opus"), {
    agentBackend: "codex_session",
    model: "gpt-5.4",
    accountId: "codex-1",
    freshSession: true,
  });
});

test("a continue keeps its account for its own backend only", () => {
  const overrides: ConversationAccountOverrides = new Map();
  setConversationAccountOverride(overrides, "c1", "claude_session", "claude-b");
  // Continue with Codex on the active Codex account.
  setConversationAccountOverride(overrides, "c1", "codex_session", "codex-1");
  // A Codex follow-up reaches the session that the continue pinned.
  assert.equal(conversationAccountOverride(overrides, "c1", "codex_session"), "codex-1");
  // A Claude send never gets the Codex account id.
  assert.equal(conversationAccountOverride(overrides, "c1", "claude_session"), "claude-b");
  assert.equal(conversationAccountOverride(overrides, "c1", "kimi_session"), undefined);
  assert.equal(conversationAccountOverride(overrides, "c2", "codex_session"), undefined);
  assert.equal(conversationAccountOverride(overrides, null, "codex_session"), undefined);
  assert.equal(conversationAccountOverride(overrides, "c1", null), undefined);
  // A failed continue gives back the earlier choice of its backend only.
  setConversationAccountOverride(overrides, "c1", "codex_session", undefined);
  assert.equal(conversationAccountOverride(overrides, "c1", "codex_session"), undefined);
  assert.equal(conversationAccountOverride(overrides, "c1", "claude_session"), "claude-b");
  setConversationAccountOverride(overrides, "c1", "claude_session", undefined);
  assert.equal(overrides.size, 0);
});

test("the context is short, explicit and free of account and session ids", () => {
  const transcript = [
    message("user", "First request", 0),
    message("assistant", "First answer", 1),
    message("user", "Second request", 2),
    message("assistant", "Second answer", 3),
    message("user", "Third request", 4),
    message("user", "Fourth request", 5),
    message("user", "Fix the failing test in src/app.ts", 6),
  ];
  const clean = buildHandoffMessage(transcript, weeklyStop());
  assert.ok(clean);
  assert.match(clean, /Claude Code stopped at a usage limit/);
  assert.match(clean, /Continue this request:\nFix the failing test in src\/app.ts$/);
  // The last three earlier requests only.
  assert.ok(!clean.includes("First request"));
  for (const request of ["Second request", "Third request", "Fourth request"]) {
    assert.ok(clean.includes(`- ${request}`), request);
  }
  // No answer text when nothing streamed, and no tool note.
  assert.ok(!clean.includes("Partial answer"));
  assert.ok(!clean.includes("used tools"));
  for (const secret of ["claude-a", "a@example.com", "session-a"]) {
    assert.ok(!clean.includes(secret), secret);
  }
});

test("partial text and tool activity add their own sections", () => {
  const transcript = [
    message("user", "Write the notes", 0),
    message("assistant", "I started the notes\n\n_Write: notes.md._", 1),
  ];
  const partial = buildHandoffMessage(transcript, weeklyStop({ progress: "partialText" }));
  assert.match(partial!, /Partial answer before the stop \(shortened\):\n"""\nI started the notes/);
  assert.ok(!partial!.includes("used tools"));
  const tool = buildHandoffMessage(transcript, weeklyStop({ progress: "toolActivity" }));
  assert.match(tool!, /used tools before it stopped/);
  assert.match(tool!, /git status/);
});

test("the context stays under its limit and keeps the stopped request", () => {
  const long = "x".repeat(10_000);
  const transcript = [
    message("user", long, 0),
    message("user", long, 1),
    message("user", long, 2),
    message("user", `Final ${long}`, 3),
    message("assistant", long, 4),
  ];
  const text = buildHandoffMessage(transcript, weeklyStop({ progress: "toolActivity" }));
  assert.ok(text);
  assert.ok(text.length <= HANDOFF_LIMITS.totalChars, String(text.length));
  assert.match(text, /Continue this request:\nFinal x+…$/);
  assert.equal(buildHandoffMessage([message("assistant", "only", 0)], weeklyStop()), null);
});

test("a chained continue does not nest the context", () => {
  const first = buildHandoffMessage(
    [
      message("user", "Earlier request", 0),
      message("assistant", "Earlier answer", 1),
      message("user", "Fix the failing test", 2),
    ],
    weeklyStop(),
  )!;
  const second = buildHandoffMessage(
    [
      message("user", "Earlier request", 0),
      message("assistant", "Earlier answer", 1),
      message("user", "Fix the failing test", 2),
      message("user", first, 3),
    ],
    weeklyStop({ accountId: "claude-b", agentSessionId: "session-b" }),
  )!;
  assert.equal(second.split("Halv continues this task").length, 2, second);
  assert.equal(second.split("Continue this request:").length, 2, second);
  assert.match(second, /Continue this request:\nFix the failing test$/);
  assert.ok(second.includes("- Earlier request"));
  assert.ok(!second.includes("- Fix the failing test"));
});
