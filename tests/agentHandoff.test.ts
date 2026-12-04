import assert from "node:assert/strict";
import test from "node:test";

import type { WalletState } from "../src/accountWallet.ts";
import {
  HANDOFF_LIMITS,
  buildHandoffMessage,
  handoffLaunch,
  handoffTargets,
  parseTurnStop,
  stoppedAccountEmail,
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
      systemDefault: { email: null, plan: null },
      accounts: [account("codex-1", "codex@example.com", { plan: "Plus" })],
    },
    recovered: false,
    ...overrides,
  };
}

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
    email: "codex@example.com",
    plan: "Plus",
    blocker: null,
  });
});

test("without an eligible target the option says why", () => {
  const onlyActive = wallet();
  onlyActive.claude.accounts = onlyActive.claude.accounts.slice(0, 1);
  assert.equal(
    handoffTargets({ stop: weeklyStop(), wallet: onlyActive, models: MODELS })
      ?.claudeBlocker,
    "noOtherAccount",
  );
  const noCodex = handoffTargets({
    stop: weeklyStop(),
    wallet: wallet(),
    models: MODELS.filter((model) => model.agentBackend !== "codex_session"),
  });
  assert.equal(noCodex?.codex.blocker, "codexMissing");
  assert.equal(handoffLaunch(noCodex!.codex, "opus"), null);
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
  const stop = weeklyStop({ accountId: null });
  assert.equal(stoppedAccountEmail(stop, state), "system@example.com");
  const ids = handoffTargets({ stop, wallet: state, models: MODELS })
    ?.claudeAccounts.map((target) => target.accountId);
  assert.ok(!ids?.includes("claude-system-copy"));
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

test("each launch starts a fresh native session; only Claude picks an account", () => {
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
    freshSession: true,
  });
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
