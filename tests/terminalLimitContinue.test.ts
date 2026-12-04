import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import type { WalletState } from "../src/accountWallet.ts";
// @ts-expect-error Node's test runner needs the source extension.
import { UsageLimitMemory } from "../src/agentAutoContinue.ts";
import {
  createTerminalLimitStore,
  createTerminalLimitLedger,
  confirmTerminalLimitTarget,
  parseTerminalUsageLimit,
  paneRestsAtLimit,
  recordAllowsAutomatic,
  stopFailureAgrees,
  terminalLimitMode,
  terminalLimitStop,
  terminalLimitTargets,
  type TerminalUsageLimit,
  // @ts-expect-error Node's test runner needs the source extension.
} from "../src/terminalLimitContinue.ts";
import {
  restartPaneOnAccount,
  type AccountPaneRestartSteps,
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
    now: NOW,
    ...options,
  }).map((target) => target.accountId);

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

test("the wallet supplies only other Claude candidates", () => {
  assert.deepEqual(targets(), ["b", "c"]);
  assert.deepEqual(targets({ attempted: new Set(["b"]) }), ["c"]);
  const memory = new UsageLimitMemory();
  memory.record(terminalLimitStop(limit({ accountId: "b", sessionId: "pane-b" })), wallet, NOW);
  assert.deepEqual(targets({ memory }), ["c"]);
  assert.deepEqual(targets({ now: limit().resetsAt }), []);
  assert.deepEqual(targets({ wallet: null }), []);
  assert.deepEqual(targets({ wallet: { ...wallet, claude: { ...wallet.claude, accounts: [account("a")] } } }), []);
});

test("only an explicit successful preflight confirms a resumable Claude destination", async () => {
  const check = (reply: unknown) => confirmTerminalLimitTarget(async () => reply as never);
  assert.equal(await check({ blocker: null, fresh: false, terminalLimitEligible: true }), true);
  for (const reply of [
    null, {}, { blocker: null }, { blocker: null, fresh: false },
    { blocker: null, fresh: false, terminalLimitEligible: false },
    { blocker: null, fresh: true, terminalLimitEligible: true },
    { blocker: "signedOut", fresh: false, terminalLimitEligible: true },
  ]) {
    assert.equal(await check(reply), false);
  }
  assert.equal(await confirmTerminalLimitTarget(async () => { throw new Error("offline"); }), false);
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

test("the limit menu counts as rest; work, approvals and questions do not", () => {
  assert.equal(paneRestsAtLimit(undefined), true);
  assert.equal(paneRestsAtLimit({ status: "failed", reason: "error" }), true);
  assert.equal(paneRestsAtLimit({ status: "needsInput", reason: "dialog" }), true);
  assert.equal(paneRestsAtLimit({ status: "needsInput", reason: "question" }), false);
  assert.equal(paneRestsAtLimit({ status: "needsApproval", reason: "permission" }), false);
  assert.equal(paneRestsAtLimit({ status: "working" }), false);
});

test("the ledger deduplicates a destination by pane and refusal after reload", () => {
  const data = new Map<string, string>();
  const open = () => createTerminalLimitLedger(() => ({
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  }), () => NOW);
  const stop = limit();
  assert.equal(open().claim("leaf-a", stop, "b"), true);
  const reloaded = open();
  assert.equal(reloaded.claim("leaf-a", { ...stop, sessionId: "replacement" }, "b"), false);
  assert.equal(reloaded.needsRecovery("leaf-a", stop.sessionId), true);
  assert.equal(reloaded.needsRecovery("leaf-a", "replacement"), false);
  assert.equal(reloaded.claim("leaf-a", stop, "c"), true);
  assert.equal(reloaded.claim("leaf-b", stop, "b"), true);
  assert.equal(reloaded.claim("leaf-a", limit({ refusalUuid: "new" }), "b"), true);
  assert.equal(reloaded.hide("leaf-a", stop), true);
  assert.equal(open().status("leaf-a", stop).hidden, true);
  assert.equal(open().claim("leaf-a", stop, "d"), false);
});

test("an unavailable ledger does not authorize a stop", () => {
  const ledger = createTerminalLimitLedger(() => ({
    getItem: () => null,
    setItem: () => { throw new Error("quota exceeded"); },
  }), () => NOW);
  assert.equal(ledger.claim("leaf-a", limit(), "b"), false);
});

test("a duplicate refusal does not replace a newer card", () => {
  const store = createTerminalLimitStore();
  assert.equal(store.note(limit()), true);
  const next = limit({ refusalUuid: "refusal-2" });
  assert.equal(store.note(next), true);
  assert.equal(store.note(limit()), false);
  assert.equal(store.getSnapshot().entries["pane-a"].limit, next);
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
