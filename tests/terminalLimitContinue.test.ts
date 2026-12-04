import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import type { WalletState } from "../src/accountWallet.ts";
// @ts-expect-error Node's test runner needs the source extension.
import { UsageLimitMemory, routeKey } from "../src/agentAutoContinue.ts";
// @ts-expect-error Node's test runner needs the source extension.
import { buildHandoffMessage, HANDOFF_LIMITS } from "../src/agentHandoff.ts";
import {
  createTerminalLimitStore,
  parseTerminalUsageLimit,
  paneRestsAtLimit,
  recordAllowsAutomatic,
  screenShowsLimit,
  stopFailureAgrees,
  terminalHandoffMessage,
  terminalLimitMode,
  terminalLimitStop,
  terminalLimitTargets,
  TERMINAL_LIMIT_ADAPTERS,
  type TerminalUsageLimit,
  // @ts-expect-error Node's test runner needs the source extension.
} from "../src/terminalLimitContinue.ts";
import {
  relaunchPaneAs,
  restartPaneOnAccount,
  type AccountPaneRestartSteps,
  type PaneRelaunchSteps,
  // @ts-expect-error Node's test runner needs the source extension.
} from "../src/accountRestart.ts";

const account = (id: string, extra = {}) => ({
  id,
  email: `${id}@example.test`,
  plan: "max",
  organizationName: null,
  createdAt: "",
  managed: true,
  folderMissing: false,
  ...extra,
});

const wallet: WalletState = {
  claude: {
    activeId: "a",
    systemDefault: { email: null, plan: null },
    accounts: [account("a"), account("b"), account("waiting", { needsSignIn: true }), account("c")],
  },
  codex: {
    activeId: null,
    systemDefault: { email: "codex@example.test", plan: "plus" },
    accounts: [],
    handoffEligible: true,
  },
  recovered: false,
};

const NOW = 1_796_385_610_000;

const limit = (extra: Partial<TerminalUsageLimit> = {}): TerminalUsageLimit => ({
  sessionId: "pane-a",
  cliSessionId: "cli-a",
  accountId: "a",
  window: "weekly",
  resetsAt: 1_796_817_600_000,
  refusedAt: 1_796_385_605_000,
  promptKnown: true,
  toolActivity: false,
  failedResponseHadNoToolCall: true,
  refusalUuid: "refusal-1",
  ...extra,
});

const targets = (
  options: Partial<Parameters<typeof terminalLimitTargets>[0]> = {},
) =>
  terminalLimitTargets({
    limit: limit(),
    wallet,
    memory: new UsageLimitMemory(),
    codexInstalled: true,
    now: NOW,
    ...options,
  }).map((target: { kind: string; accountId: string }) => `${target.kind}:${target.accountId}`);

test("the event payload is read strictly and maps System default to null", () => {
  const payload = {
    sessionId: "pane-a",
    cliSessionId: "cli-a",
    accountId: "system",
    window: "session",
    resetsAt: 1,
    refusedAt: null,
    promptKnown: true,
    toolActivity: false,
    failedResponseHadNoToolCall: null,
    refusalUuid: "r",
  };
  assert.deepEqual(parseTerminalUsageLimit(payload), { ...payload, accountId: null });
  assert.equal(parseTerminalUsageLimit({ ...payload, window: "decade" })?.window, "unknown");
  for (const broken of [
    null,
    "text",
    { ...payload, sessionId: "" },
    { ...payload, refusalUuid: undefined },
    { ...payload, resetsAt: "soon" },
    { ...payload, promptKnown: "yes" },
  ]) {
    assert.equal(parseTerminalUsageLimit(broken), null);
  }
});

test("the targets are the other Claude accounts first, then Codex by subscription", () => {
  assert.deepEqual(targets(), ["claudeAccount:b", "claudeAccount:c", "agent:system"]);
  const stop = terminalLimitStop(limit());
  assert.equal(stop.agentKind, "claude");
  assert.equal(stop.laneKind, "claudeSubscription");
  assert.equal(stop.progress, "none");
});

test("one attempt per target, and accounts at their limit are skipped", () => {
  assert.deepEqual(targets({ attempted: new Set([routeKey("claude", "b")]) }), [
    "claudeAccount:c",
    "agent:system",
  ]);
  const memory = new UsageLimitMemory();
  // Another pane of account b hit its limit: no pane offers b until it resets.
  memory.record(terminalLimitStop(limit({ accountId: "b", sessionId: "pane-b" })), wallet, NOW);
  assert.deepEqual(targets({ memory }), ["claudeAccount:c", "agent:system"]);
  assert.deepEqual(targets({ memory, now: 1_796_817_600_001 }), [
    "claudeAccount:b",
    "claudeAccount:c",
    "agent:system",
  ]);
  memory.record({ ...terminalLimitStop(limit()), agentKind: "codex", laneKind: "codexChatGpt", accountId: null }, wallet, NOW);
  assert.deepEqual(targets({ memory }), ["claudeAccount:c"]);
});

test("a second pane of the limited account does not offer that account", () => {
  const memory = new UsageLimitMemory();
  memory.record(terminalLimitStop(limit()), wallet, NOW);
  // The pane on account b sees the limit of a in the memory.
  const second = terminalLimitTargets({
    limit: limit({ accountId: "b", sessionId: "pane-b", refusalUuid: "r2" }),
    wallet,
    memory,
    codexInstalled: true,
    now: NOW,
  }).map((target: { accountId: string }) => target.accountId);
  assert.deepEqual(second, ["c", "system"]);
});

test("Codex needs an installed CLI and a subscription login; a single account shows only the notice", () => {
  const noCodex = { ...wallet, codex: { ...wallet.codex, handoffEligible: false } };
  assert.deepEqual(targets({ wallet: noCodex }), ["claudeAccount:b", "claudeAccount:c"]);
  assert.deepEqual(targets({ codexInstalled: false }), ["claudeAccount:b", "claudeAccount:c"]);
  const single: WalletState = {
    ...noCodex,
    claude: { ...wallet.claude, accounts: [account("a")] },
  };
  assert.deepEqual(targets({ wallet: single }), []);
  assert.deepEqual(targets({ wallet: null }), []);
  // An adapter that cannot take a first prompt is no target.
  const adapters = TERMINAL_LIMIT_ADAPTERS.map((adapter: { agentKind: string }) =>
    adapter.agentKind === "codex" ? { ...adapter, acceptsInitialPrompt: false } : adapter,
  );
  assert.deepEqual(targets({ adapters }), ["claudeAccount:b", "claudeAccount:c"]);
});

test("the automatic rule needs the known prompt, no tool, a second source and the setting", () => {
  const on = { enabled: true, offered: true };
  const off = { enabled: false, offered: true };
  assert.equal(terminalLimitMode({ limit: limit(), prefs: on, secondSource: true }), "automatic");
  assert.equal(terminalLimitMode({ limit: limit(), prefs: off, secondSource: true }), "manual");
  assert.equal(terminalLimitMode({ limit: limit(), prefs: on, secondSource: false }), "manual");
  for (const extra of [
    { promptKnown: false },
    { toolActivity: true },
    { failedResponseHadNoToolCall: false },
  ]) {
    assert.equal(recordAllowsAutomatic(limit(extra)), false, JSON.stringify(extra));
    assert.equal(terminalLimitMode({ limit: limit(extra), prefs: on, secondSource: true }), "manual");
  }
  // An older CLI does not write the flag.
  assert.equal(recordAllowsAutomatic(limit({ failedResponseHadNoToolCall: null })), true);
});

test("a StopFailure agrees only with its type and within 10 s", () => {
  const at = limit().refusedAt!;
  assert.equal(stopFailureAgrees(limit(), { stopFailure: { error: "rate_limit", at: at + 9_000 } }), true);
  assert.equal(stopFailureAgrees(limit(), { stopFailure: { error: "rate_limit", at: at - 10_000 } }), true);
  assert.equal(stopFailureAgrees(limit(), { stopFailure: { error: "rate_limit", at: at + 10_001 } }), false);
  assert.equal(stopFailureAgrees(limit(), { stopFailure: { error: "server_error", at } }), false);
  assert.equal(stopFailureAgrees(limit(), {}), false);
  assert.equal(stopFailureAgrees(limit({ refusedAt: null }), { stopFailure: { error: "rate_limit", at } }), false);
});

test("the rendered screen shows the limit text of Claude Code", () => {
  assert.equal(screenShowsLimit(["  ⎿  You've hit your weekly limit · resets 3am (America/Sao_Paulo)"]), true);
  assert.equal(screenShowsLimit(["You’ve reached your 5-hour limit"]), true);
  assert.equal(screenShowsLimit(["Your org is out of usage credits"]), true);
  assert.equal(screenShowsLimit(["> what is a usage window?", "Done."]), false);
});

test("the limit menu counts as rest; work, approvals and questions do not", () => {
  assert.equal(paneRestsAtLimit(undefined), true);
  assert.equal(paneRestsAtLimit({ status: "failed", reason: "error" }), true);
  assert.equal(paneRestsAtLimit({ status: "needsInput", reason: "dialog" }), true);
  assert.equal(paneRestsAtLimit({ status: "needsInput", reason: "question" }), false);
  assert.equal(paneRestsAtLimit({ status: "needsApproval", reason: "permission" }), false);
  assert.equal(paneRestsAtLimit({ status: "working" }), false);
});

test("the Codex context is the handoff text of #144 with its limits", () => {
  const context = {
    messages: [
      { role: "user" as const, content: "Add a --dry-run flag to scripts/deploy.sh" },
      { role: "assistant" as const, content: "Done. The flag skips the upload." },
      { role: "user" as const, content: "Now add a test for it" },
    ],
    toolActivity: false,
  };
  const text = terminalHandoffMessage(context, limit());
  assert.equal(
    text,
    "Halv continues this task in a new session. Claude Code stopped at a usage limit.\n\n" +
      "Earlier requests in this conversation (shortened):\n- Add a --dry-run flag to scripts/deploy.sh\n\n" +
      "Continue this request:\nNow add a test for it",
  );
  const withTools = terminalHandoffMessage({ ...context, toolActivity: true }, limit());
  assert.match(withTools!, /used tools before it stopped/);
  const partial = terminalHandoffMessage(
    { ...context, messages: [...context.messages, { role: "assistant" as const, content: "Writing the test" }] },
    limit(),
  );
  assert.match(partial!, /Partial answer before the stop/);
  const long = terminalHandoffMessage(
    {
      messages: [
        ...Array.from({ length: 6 }, (_, index) => ({ role: "user" as const, content: `old ${index} ${"x".repeat(900)}` })),
        { role: "user" as const, content: "y".repeat(5000) },
      ],
      toolActivity: false,
    },
    limit(),
  )!;
  assert.ok(long.length <= HANDOFF_LIMITS.totalChars, String(long.length));
  assert.equal(long.match(/^- old/gm)?.length, HANDOFF_LIMITS.earlierRequests);
  assert.equal(terminalHandoffMessage({ messages: [], toolActivity: false }, limit()), null);
  // The same builder as the chat: the format does not change.
  assert.equal(
    text,
    buildHandoffMessage(
      context.messages.map((message, index) => ({
        id: String(index),
        conversationId: "",
        createdAt: "",
        error: false,
        ...message,
      })),
      terminalLimitStop(limit(), "none"),
    ),
  );
});

test("the store takes a refusal once and carries the attempts of a pane chain", () => {
  const store = createTerminalLimitStore();
  assert.equal(store.note(limit()), true);
  assert.equal(store.note(limit()), false);
  assert.equal(store.getSnapshot().entries["pane-a"].phase, "checking");
  store.setPhase("pane-a", "card");
  store.dismiss("pane-a");
  assert.equal(store.note(limit()), false);
  assert.equal(store.note(limit({ refusalUuid: "refusal-2" })), true);
  store.carryAttempts("pane-a", "pane-a2", [routeKey("claude", "a"), routeKey("claude", "b")]);
  store.carryAttempts("pane-a2", "pane-a3", [routeKey("claude", "c")]);
  assert.deepEqual([...store.attempted("pane-a3")].sort(), ["claude:a", "claude:b", "claude:c"]);
  store.setNote("pane-a3", "Continued on c@example.test");
  assert.equal(store.noteFor("pane-a3"), "Continued on c@example.test");
  // Only the panel that shows the pane runs a continuation.
  const runs: string[] = [];
  const stop = store.registerContinuer({
    owns: (id: string) => id === "pane-a",
    continue: async (id: string, target: { accountId: string }) => {
      runs.push(`${id}:${target.accountId}`);
    },
  });
  const target = { kind: "claudeAccount" as const, accountId: "b", email: "b@example.test", plan: null };
  assert.equal(store.requestContinue("pane-a", target), true);
  assert.equal(store.requestContinue("pane-x", target), false);
  stop();
  assert.equal(store.requestContinue("pane-a", target), false);
  assert.deepEqual(runs, ["pane-a:b"]);
});

type Row = { id: string };
type Saved = { paneId: string };

function paneSteps(calls: string[], bound: () => string) {
  return {
    find: () => ({ paneId: "p", row: { id: "pane-a" }, saved: { paneId: "p" }, cliSessionId: "cli-a" }),
    resumeBusy: () => false,
    stop: async () => {
      calls.push("stop");
    },
    waitForExit: async () => {
      calls.push("wait");
    },
    boundSessionId: bound,
    keepForRetry: () => {
      calls.push("keep");
    },
  };
}

test("a restart on a named account checks and resumes that account only", async () => {
  const calls: string[] = [];
  let bound = "pane-a";
  const steps: AccountPaneRestartSteps<Row, Saved> = {
    ...paneSteps(calls, () => bound),
    check: async (accountId: string) => {
      calls.push(`check:${accountId}`);
      return { blocker: null, fresh: false };
    },
    resume: async (_row: Row, _saved: Saved, missing: string, accountId: string) => {
      calls.push(`resume:${missing}:${accountId}`);
      bound = "pane-a2";
    },
    forgetOld: async () => {
      calls.push("forget");
    },
    messages: {
      noCliSession: "no cli",
      resumeFailed: "failed",
      resumeTranscriptMissing: "missing",
      blocked: { accountFolderMissing: "folder", signedOut: "signed out", transcriptMissing: "transcript" },
    },
  };
  assert.equal(await restartPaneOnAccount("pane-a", "b", steps), "done");
  assert.deepEqual(calls, ["check:b", "stop", "wait", "resume:fail:b", "forget"]);

  // The TranscriptMissing block keeps the pane running.
  calls.length = 0;
  bound = "pane-a";
  await assert.rejects(
    restartPaneOnAccount("pane-a", "b", {
      ...steps,
      check: async () => {
        calls.push("check");
        return { blocker: "transcriptMissing", fresh: false };
      },
    }),
    /transcript/,
  );
  assert.deepEqual(calls, ["check"]);
});

test("a relaunch as Codex stops the pane process, then starts Codex in the same pane", async () => {
  const calls: string[] = [];
  let bound = "pane-a";
  const steps: PaneRelaunchSteps<Row, Saved> = {
    ...paneSteps(calls, () => bound),
    launch: async (_row: Row, saved: Saved, target: { agentKind: string; accountId: string; initialPrompt: string }) => {
      calls.push(`launch:${saved.paneId}:${target.agentKind}:${target.accountId}`);
      bound = "pane-codex";
    },
    messages: { launchFailed: "Select Resume" },
  };
  const target = { agentKind: "codex" as const, accountId: "system", initialPrompt: "Continue this request" };
  assert.equal(await relaunchPaneAs("pane-a", target, steps), "done");
  // The old session is not forgotten: it stays resumable.
  assert.deepEqual(calls, ["stop", "wait", "launch:p:codex:system"]);

  calls.length = 0;
  bound = "pane-a";
  await assert.rejects(
    relaunchPaneAs("pane-a", target, { ...steps, launch: async () => "launch error" }),
    /Select Resume/,
  );
  assert.deepEqual(calls, ["stop", "wait", "keep"]);
  assert.equal(await relaunchPaneAs("pane-a", target, { ...steps, find: () => null }), "gone");
  assert.equal(await relaunchPaneAs("pane-a", target, { ...steps, resumeBusy: () => true }), "later");
});
