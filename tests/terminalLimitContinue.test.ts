import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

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

import { startTerminalLimitRunner } from "../src/useTerminalLimitRunner.ts";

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
  agentKind: "claude",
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

const codexLimit = (extra: Partial<TerminalUsageLimit> = {}): TerminalUsageLimit => ({
  agentKind: "codex",
  sessionId: "pane-a",
  cliSessionId: "codex-thread-a",
  accountId: "a",
  window: "unknown",
  resetsAt: null,
  refusedAt: NOW - 5_000,
  promptKnown: true,
  toolActivity: false,
  failedResponseHadNoToolCall: null,
  refusalUuid: "codex-turn-9",
  partialOutput: true,
  turnSeq: 9,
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
  assert.deepEqual(parseTerminalUsageLimit(payload), { ...payload, agentKind: "claude", accountId: null });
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

test("a Codex refusal accepts an unknown reset, but requires a time and partial-output bit", () => {
  const refusal = codexLimit();
  assert.deepEqual(parseTerminalUsageLimit(refusal), refusal);
  const { turnSeq: _turnSeq, ...withoutSeq } = refusal;
  assert.deepEqual(parseTerminalUsageLimit({ ...withoutSeq, partialOutput: false }), {
    ...withoutSeq, partialOutput: false,
  });
  for (const broken of [
    { ...refusal, refusedAt: null },
    { ...refusal, refusedAt: Infinity },
    { ...refusal, partialOutput: undefined },
    { ...refusal, agentKind: "claude" },
    { ...refusal, agentKind: "other" },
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
  assert.deepEqual(targets({ now: limit().resetsAt! }), []);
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

test("the automatic rule needs a clean refused turn, a second source and the setting", () => {
  const on = { enabled: true, offered: true };
  const off = { enabled: false, offered: true };
  assert.equal(terminalLimitMode({ limit: limit(), prefs: on, secondSource: true }), "automatic");
  assert.equal(terminalLimitMode({ limit: limit(), prefs: off, secondSource: true }), "manual");
  assert.equal(terminalLimitMode({ limit: limit(), prefs: on, secondSource: false }), "manual");
  for (const extra of [
    { promptKnown: false },
    { toolActivity: true },
    { partialOutput: true },
    { failedResponseHadNoToolCall: false },
  ]) {
    assert.equal(recordAllowsAutomatic(limit(extra)), false, JSON.stringify(extra));
    assert.equal(terminalLimitMode({ limit: limit(extra), prefs: on, secondSource: true }), "manual");
  }
  // An older CLI does not write the flag.
  assert.equal(recordAllowsAutomatic(limit({ failedResponseHadNoToolCall: null })), true);
});

test("a Claude refusal with partial output has manual targets only", () => {
  const parsed = parseTerminalUsageLimit(limit({ partialOutput: true }));
  assert.ok(parsed);
  assert.equal(terminalLimitStop(parsed).progress, "partialText");
  assert.equal(recordAllowsAutomatic(parsed), false);
  assert.ok(targets({ limit: parsed }).length > 0);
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

test("dismissal of a Codex refusal with no reset survives reopening the ledger", () => {
  const storage = new Map<string, string>();
  const open = () => createTerminalLimitLedger(() => ({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, value); },
  }), () => NOW);
  const refusal = codexLimit();
  assert.equal(open().hide("leaf-a", refusal), true);
  const reopened = open();
  assert.equal(reopened.status("leaf-a", { ...refusal }).hidden, true);
  assert.equal(reopened.status("leaf-a", codexLimit({ refusalUuid: "next-turn" })).hidden, false);
  assert.equal(reopened.needsRecovery("leaf-a", refusal.sessionId), false);
});

test("an automatic claim is a synchronous one-shot across destinations and reloads", () => {
  let stored: string | null = null;
  const open = () => createTerminalLimitLedger(() => ({
    getItem: () => stored,
    setItem: (_key, value) => { stored = value; },
  }), () => NOW);
  const refusal = limit();
  assert.equal(open().claim("leaf-a", refusal, "b", true), true);
  assert.equal(open().claim("leaf-a", refusal, "c", true), false);
  assert.equal(open().claim("leaf-a", refusal, "c"), true);
});

test("an unavailable ledger does not authorize a stop", () => {
  const ledger = createTerminalLimitLedger(() => ({
    getItem: () => null,
    setItem: () => { throw new Error("quota exceeded"); },
  }), () => NOW);
  assert.equal(ledger.claim("leaf-a", limit(), "b"), false);
});

test("a duplicate refusal does not replace a newer card", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  assert.equal(store.note(limit()), true);
  const next = limit({ refusalUuid: "refusal-2" });
  assert.equal(store.note(next), true);
  assert.equal(store.note(limit()), false);
  assert.equal(store.getSnapshot().entries["pane-a"].limit, next);
});

const session = (refusal: TerminalUsageLimit | undefined) => ({
  id: "pane-a",
  agentKind: "claude" as const,
  mode: "terminal_embedded" as const,
  laneKind: "claudeSubscription" as const,
  status: "running" as const,
  cliSessionId: "cli-a",
  terminalLimitRefusal: refusal,
});

test("a refusal recovered from the session list remains manual after a duplicate live event", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = limit({ restartAttempted: true });
  store.beginSessionList()([session(refusal)]);
  const recovered = store.getSnapshot().entries["pane-a"];
  assert.equal(recovered?.automaticAllowed, false);
  assert.equal(recovered?.limit.restartAttempted, true);
  assert.equal(store.note(limit()), false);
  assert.equal(store.getSnapshot().entries["pane-a"], recovered);
});

test("a list in flight cannot replace or remove a newer live refusal", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const fromList = store.beginSessionList();
  const live = limit({ refusalUuid: "live" });
  store.note(live);
  fromList([session(limit())]);
  assert.equal(store.getSnapshot().entries["pane-a"].limit, live);
  assert.equal(store.note(limit()), false);
  assert.equal(store.getSnapshot().entries["pane-a"].limit, live);
  const withoutRow = store.beginSessionList();
  const later = limit({ refusalUuid: "later" });
  store.note(later);
  withoutRow([]);
  assert.equal(store.getSnapshot().entries["pane-a"].limit, later);
});

test("global invalidation drops pending work and prevents a held list from restoring it", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = limit();
  const fromList = store.beginSessionList();
  store.note(refusal);
  store.invalidate(refusal.sessionId);
  fromList([session(refusal)]);
  store.update(refusal, { phase: "card" });
  assert.equal(store.getSnapshot().entries["pane-a"], undefined);
  assert.equal(store.note(refusal), false);
});

test("a newer session list invalidates an absent refusal without allowing an older list to restore it", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  store.note(limit());
  const older = store.beginSessionList();
  store.beginSessionList()([session(undefined)]);
  older([session(limit({ refusalUuid: "stale" }))]);
  assert.equal(store.getSnapshot().entries["pane-a"], undefined);
});

test("an out-of-order list still records quota without restoring its stale card", () => {
  const memory = new UsageLimitMemory();
  const store = createTerminalLimitStore({
    now: () => NOW,
    recordQuota: (stop) => memory.record(terminalLimitStop(stop), wallet, NOW),
  });
  const older = store.beginSessionList();
  store.beginSessionList()([session(undefined)]);
  older([session(limit())]);
  assert.equal(memory.isLimited("claude", "a", null, NOW), true);
  assert.equal(store.getSnapshot().entries["pane-a"], undefined);
});

test("a native claim on the same refusal revokes automatic permission without destroying its card", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const fromList = store.beginSessionList();
  const refusal = limit();
  store.note(refusal);
  store.update(refusal, { phase: "card" });
  fromList([session(limit({ restartAttempted: true }))]);
  assert.equal(store.getSnapshot().entries["pane-a"].automaticAllowed, false);
  assert.deepEqual(store.getSnapshot().entries["pane-a"].limit, { ...refusal, restartAttempted: true });
  store.update(refusal, { phase: "continuing" });
  assert.equal(store.getSnapshot().entries["pane-a"].phase, "card");
});

test("a refusal without an owning pane records quota and removes a target from other cards", () => {
  const memory = new UsageLimitMemory();
  const store = createTerminalLimitStore({
    now: () => NOW,
    recordQuota: (stop) => memory.record(terminalLimitStop(stop), wallet, NOW),
    isTargetLimited: (target) => memory.isLimited("claude", target.accountId, target.email, NOW),
  });
  const source = limit();
  store.note(source);
  store.update(source, { phase: "card", targets: [{ accountId: "b", email: "b@example.test" }] });
  store.note(limit({ sessionId: "unowned", accountId: "b" }));
  assert.equal(memory.isLimited("claude", "b", null, NOW), true);
  assert.deepEqual(store.getSnapshot().entries["pane-a"].targets, []);
  store.update(source, { targets: [{ accountId: "b", email: "b@example.test" }] });
  assert.deepEqual(store.getSnapshot().entries["pane-a"].targets, []);
});

test("a later turn invalidates a refusal without a mounted pane and rejects a delayed refusal", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  store.noteAgentStatus({ sessionId: "pane-a", status: "needsInput", turnSeq: 1, updatedAt: NOW });
  store.note(limit());
  store.noteAgentStatus({ sessionId: "pane-a", status: "working", turnSeq: 2, updatedAt: NOW + 1 });
  assert.equal(store.getSnapshot().entries["pane-a"], undefined);
  assert.equal(store.note(limit({ refusalUuid: "delayed" })), false);
  assert.equal(store.note(limit({ refusalUuid: "next", refusedAt: NOW + 2 })), true);
});

test("an exit invalidates a detached pane and rejects late events", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  store.note(limit());
  store.endSession("pane-a");
  assert.equal(store.getSnapshot().entries["pane-a"], undefined);
  assert.equal(store.note(limit({ refusalUuid: "late" })), false);
});

const codexSession = (refusal?: TerminalUsageLimit) => ({
  ...session(refusal),
  agentKind: "codex",
  laneKind: "codexChatGpt",
  cliSessionId: "codex-thread-a",
} as const);

async function codexProofEvents(store: ReturnType<typeof createTerminalLimitStore>) {
  let dispatch!: (payload: unknown) => void;
  await store.ensureStarted(async (handler) => { dispatch = handler; return () => {}; });
  return dispatch;
}

test("watcher proof loss hides an idle notice and only newer proof restores it", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = { ...codexLimit(), proofRevision: 1 };
  const { sessionId } = refusal;
  dispatch(refusal);
  assert.equal(store.getSnapshot().entries[sessionId]?.limit.refusalUuid, refusal.refusalUuid);
  const oldList = store.beginSessionList();
  const loss = { ...refusal, proofRevision: 2, proofLost: true };
  dispatch(loss);
  assert.equal(store.getSnapshot().entries[sessionId], undefined, "live loss must hide without a list");
  oldList([codexSession(refusal)]);
  store.beginSessionList()([codexSession(refusal)]);
  dispatch(refusal);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);
  dispatch({ ...refusal, proofRevision: 3 });
  dispatch(loss);
  assert.equal(store.getSnapshot().entries[sessionId]?.limit.refusalUuid, refusal.refusalUuid);
});

for (const source of ["event", "list"] as const) {
  test(`a newer approval does not block withdrawal of the mounted Codex notice by ${source}`, async () => {
    const store = createTerminalLimitStore({ now: () => NOW });
    const dispatch = await codexProofEvents(store);
    const deliver = (proof: TerminalUsageLimit) => {
      if (source === "event") dispatch(proof);
      else store.beginSessionList()([codexSession(proof)]);
    };
    const refusal = codexLimit({ proofRevision: 1 });
    const { sessionId } = refusal;
    dispatch(refusal);
    const card = store.getSnapshot().entries[sessionId];
    assert.deepEqual(card?.limit, refusal);
    store.noteAgentStatus({ sessionId, status: "needsApproval", turnSeq: 10, updatedAt: NOW + 1 });
    assert.equal(store.getSnapshot().entries[sessionId], card);

    const loss = { ...refusal, proofRevision: 2, proofLost: true } as const;
    for (const wrongLoss of [
      { ...loss, proofRevision: 1 },
      { ...loss, accountId: "other-account" },
      { ...loss, refusalUuid: "other-turn" },
    ]) {
      deliver(wrongLoss);
      assert.equal(store.getSnapshot().entries[sessionId], card);
    }
    deliver(loss);
    assert.equal(store.getSnapshot().entries[sessionId], undefined, "the mounted notice lost its proof");
    deliver({ ...refusal, proofRevision: 3 });
    assert.equal(store.getSnapshot().entries[sessionId], undefined, "superseded proof cannot restore it");

    const newer = { ...refusal, proofRevision: 4, refusalUuid: "next", refusedAt: NOW + 2, turnSeq: 10 };
    deliver(newer);
    deliver({ ...loss, proofRevision: 5 });
    assert.deepEqual(store.getSnapshot().entries[sessionId]?.limit, newer);
  });
}

test("a list withdrawal fences a delayed watcher result even before a notice mounts", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = { ...codexLimit(), proofRevision: 1 };
  const unproved = { ...refusal, proofRevision: 2, proofLost: true } as const;
  store.beginSessionList()([codexSession(unproved)]);
  dispatch(refusal);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
  dispatch({ ...refusal, proofRevision: 3 });
  assert.equal(store.getSnapshot().entries[refusal.sessionId]?.limit.refusalUuid, refusal.refusalUuid);
});

test("a loss event before the first list blocks an older refusal", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = { ...codexLimit(), proofRevision: 1 };
  dispatch({ ...refusal, proofRevision: 2, proofLost: true });
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
  dispatch({ ...refusal, proofRevision: 3 });
  assert.equal(store.getSnapshot().entries[refusal.sessionId]?.limit.refusalUuid, refusal.refusalUuid);
});

test("a newer native withdrawal wins even from the older list request", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const first = store.beginSessionList();
  const second = store.beginSessionList();
  const refusal = codexLimit({ proofRevision: 1 });
  second([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId]?.limit.refusalUuid, refusal.refusalUuid);

  first([codexSession({ ...refusal, proofRevision: 2, proofLost: true })]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("a list can restore newer native proof after a withdrawal event during the request", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = codexLimit({ proofRevision: 1 });
  dispatch(refusal);
  const pendingList = store.beginSessionList();
  dispatch({ ...refusal, proofRevision: 2, proofLost: true });
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);

  const recovered = { ...refusal, proofRevision: 3, resetsAt: NOW + 60_000 };
  pendingList([codexSession(recovered)]);
  assert.deepEqual(store.getSnapshot().entries[refusal.sessionId]?.limit, recovered);
});

test("new proof updates the mounted Codex card in place and identical deliveries do not change it", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = codexLimit({ proofRevision: 1, resetsAt: NOW + 60_000 });
  dispatch(refusal);
  const { sessionId } = refusal;
  store.update(store.getSnapshot().entries[sessionId].limit, { paneId: "leaf-a", phase: "card" });
  const card = store.getSnapshot().entries[sessionId];
  dispatch({ ...refusal });
  assert.equal(store.getSnapshot().entries[sessionId], card);
  assert.equal(card.limit.resetsAt, NOW + 60_000);

  const revised = { ...refusal, proofRevision: 2, resetsAt: null, toolActivity: true };
  dispatch(revised);
  const updated = store.getSnapshot().entries[sessionId];
  assert.deepEqual(updated, { ...card, limit: revised });
  assert.deepEqual(Object.keys(store.getSnapshot().entries), [sessionId]);
  store.beginSessionList()([codexSession(revised)]);
  assert.equal(store.getSnapshot().entries[sessionId], updated);
});

test("dismissal applies to the same Codex refusal after its proof changes", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = codexLimit({ proofRevision: 1 });
  dispatch(refusal);
  const { sessionId } = refusal;
  const original = store.getSnapshot().entries[sessionId].limit;
  store.beginSessionList()([codexSession({ ...refusal, proofRevision: 2, resetsAt: NOW + 60_000 })]);
  assert.equal(store.getSnapshot().entries[sessionId]?.limit.resetsAt, NOW + 60_000);

  store.dismiss(original);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);
  dispatch({ ...refusal, proofRevision: 3, proofLost: true });
  store.beginSessionList()([codexSession({ ...refusal, proofRevision: 4 })]);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);

  const newer = { ...refusal, proofRevision: 5, refusalUuid: "next", refusedAt: NOW + 1, turnSeq: 10 };
  dispatch(newer);
  store.dismiss(original);
  assert.deepEqual(store.getSnapshot().entries[sessionId]?.limit, newer);
});

test("unversioned list absence only hides a Codex proof if the request is fresh", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const pendingAbsence = store.beginSessionList();
  const refusal = codexLimit({ proofRevision: 1 });
  store.beginSessionList()([codexSession(refusal)]);
  pendingAbsence([codexSession()]);
  assert.deepEqual(store.getSnapshot().entries[refusal.sessionId]?.limit, refusal);

  const pendingProof = store.beginSessionList();
  store.beginSessionList()([codexSession()]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
  pendingProof([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
  store.beginSessionList()([codexSession({ ...refusal, proofRevision: 2 })]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId]?.limit.refusalUuid, refusal.refusalUuid);
});

test("an explicit Codex proof from another rollout or account cannot replace the current notice", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = codexLimit({ proofRevision: 1 });
  dispatch(refusal);
  const card = store.getSnapshot().entries[refusal.sessionId];
  for (const other of [{ cliSessionId: "other-rollout" }, { accountId: "b" }]) {
    const foreign = { ...refusal, ...other, proofRevision: 100, refusalUuid: "other-turn", turnSeq: 10 };
    dispatch({ ...foreign, proofLost: true });
    dispatch(foreign);
    assert.equal(store.getSnapshot().entries[refusal.sessionId], card);
  }
  dispatch({ ...refusal, proofRevision: 2, proofLost: true });
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("an ended Codex pane rejects newer versions from either delivery path", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const dispatch = await codexProofEvents(store);
  const refusal = codexLimit({ proofRevision: 1 });
  dispatch(refusal);
  const pendingList = store.beginSessionList();
  store.endSession(refusal.sessionId);
  dispatch({ ...refusal, proofRevision: 2, proofLost: true });
  pendingList([codexSession({ ...refusal, proofRevision: 3 })]);
  dispatch({ ...refusal, proofRevision: 4 });
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("live proof recovery does not reopen dismissed or superseded Codex notices", async () => {
  for (const dismiss of [true, false]) {
    const store = createTerminalLimitStore({ now: () => NOW });
    const dispatch = await codexProofEvents(store);
    const refusal = { ...codexLimit(), proofRevision: 1 };
    const { sessionId } = refusal;
    dispatch(refusal);
    const original = store.getSnapshot().entries[sessionId].limit;
    if (dismiss) store.dismiss(original);
    else store.noteAgentStatus({ sessionId, status: "working", turnSeq: 10, updatedAt: NOW + 1 });
    dispatch({ ...refusal, proofRevision: 2, proofLost: true });
    dispatch({ ...refusal, proofRevision: 3 });
    assert.equal(store.getSnapshot().entries[sessionId], undefined);
    const newer = { ...refusal, proofRevision: 4, refusalUuid: "next", refusedAt: NOW + 2, turnSeq: 10 };
    dispatch(newer);
    const staleList = store.beginSessionList();
    dispatch({ ...refusal, proofRevision: 2, proofLost: true });
    staleList([codexSession(refusal)]);
    assert.equal(store.getSnapshot().entries[sessionId]?.limit.refusalUuid, "next");
  }
});

test("a completed trailing record restores the same Codex notice from the list alone", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  const { sessionId } = refusal;
  assert.equal(store.note(refusal), true);
  store.update(refusal, { phase: "card" });
  const card = store.getSnapshot().entries[sessionId];
  store.beginSessionList()([codexSession({ ...refusal })]);
  assert.equal(store.getSnapshot().entries[sessionId], card);

  // A partial trailing line omits the refusal from the running row.
  store.beginSessionList()([codexSession()]);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);

  // Completing that ordinary line returns the same proof without a new event.
  store.beginSessionList()([codexSession({ ...refusal })]);
  const recovered = store.getSnapshot().entries[sessionId];
  assert.deepEqual(recovered?.limit, refusal);
  assert.equal(recovered.automaticAllowed, false);
});

test("only a fresh list can restore a Codex notice after proof is lost", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  const { sessionId } = refusal;
  store.note(refusal);
  const olderProof = store.beginSessionList();
  store.beginSessionList()([codexSession()]);
  olderProof([codexSession(refusal)]);
  assert.equal(store.note({ ...refusal }), false);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);

  const freshProof = store.beginSessionList();
  const delayed = codexLimit({ refusalUuid: "codex-turn-8", refusedAt: NOW - 6_000, turnSeq: 8 });
  assert.equal(store.note(delayed), false, "an older event must not replace the unproven notice");
  freshProof([codexSession(refusal)]);
  assert.deepEqual(store.getSnapshot().entries[sessionId]?.limit, refusal);
});

test("a newer live refusal wins over a list in flight and retires the unproven notice", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  const { sessionId } = refusal;
  store.note(refusal);
  store.beginSessionList()([codexSession()]);

  const olderProof = store.beginSessionList();
  const olderAbsence = store.beginSessionList();
  const newer = codexLimit({ refusalUuid: "codex-turn-10", refusedAt: NOW + 1, turnSeq: 10 });
  assert.equal(store.note(newer), true);
  olderProof([codexSession(refusal)]);
  olderAbsence([codexSession()]);
  assert.equal(store.getSnapshot().entries[sessionId]?.limit, newer);

  store.beginSessionList()([codexSession()]);
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);
  store.beginSessionList()([codexSession(newer)]);
  assert.deepEqual(store.getSnapshot().entries[sessionId]?.limit, newer);
});

test("a newer Codex refusal hidden by the ledger still retires the unproven notice", () => {
  const newer = codexLimit({ refusalUuid: "codex-turn-10", refusedAt: NOW + 1, turnSeq: 10 });
  const store = createTerminalLimitStore({
    now: () => NOW,
    isHidden: (_paneId, item) => item.refusalUuid === newer.refusalUuid,
  });
  store.registerContinuer({ paneId: () => "leaf-a", continue: async () => {} });
  const refusal = codexLimit();
  store.note(refusal);
  store.beginSessionList()([codexSession()]);
  assert.equal(store.note(newer), false);
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("dismissal during a Codex proof gap prevents recovery", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  store.note(refusal);
  store.beginSessionList()([codexSession()]);
  const heldProof = store.beginSessionList();
  store.dismiss(refusal);
  heldProof([codexSession(refusal)]);
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("a later working turn prevents Codex recovery even without a refusal turn sequence", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit({ turnSeq: undefined });
  const { sessionId } = refusal;
  store.note(refusal);
  store.beginSessionList()([codexSession()]);
  const heldProof = store.beginSessionList();
  store.noteAgentStatus({ sessionId, status: "working", turnSeq: 10, updatedAt: NOW + 1 });
  heldProof([codexSession(refusal)]);
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[sessionId], undefined);
});

test("an expired Codex refusal does not recover when proof returns", () => {
  let now = NOW;
  const store = createTerminalLimitStore({ now: () => now });
  const refusal = codexLimit({ resetsAt: NOW + 1 });
  assert.equal(store.note(refusal), true);
  store.beginSessionList()([codexSession()]);
  now = NOW + 1;
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("an exited Codex session cannot recover its unproven notice", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  assert.equal(store.note(refusal), true);
  store.beginSessionList()([codexSession()]);
  store.endSession(refusal.sessionId);
  store.beginSessionList()([codexSession(refusal)]);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined);
});

test("a Codex refusal only recovers from its running embedded ChatGPT session", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  const row = codexSession(refusal);
  for (const mismatch of [
    { ...row, laneKind: "claudeSubscription" },
    { ...row, mode: "terminal_ghostty" },
    { ...row, status: "exited" },
    { ...row, cliSessionId: "another-thread" },
    { ...row, terminalLimitRefusal: limit({ cliSessionId: refusal.cliSessionId }) },
  ] as const) {
    store.beginSessionList()([mismatch]);
    assert.equal(store.getSnapshot().entries[refusal.sessionId], undefined, JSON.stringify(mismatch));
  }
  store.beginSessionList()([row]);
  const recovered = store.getSnapshot().entries[refusal.sessionId];
  assert.deepEqual(recovered?.limit, refusal);
  assert.equal(recovered.automaticAllowed, false);
  assert.equal(store.note({ ...refusal }), false);
  assert.equal(store.getSnapshot().entries[refusal.sessionId], recovered);
});

test("a newer Codex turn clears the notice and blocks a delayed refusal", () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const refusal = codexLimit();
  const { sessionId } = refusal;
  store.noteAgentStatus({ sessionId, status: "working", turnSeq: 9, updatedAt: NOW });
  assert.equal(store.note(refusal), true, "the refused turn itself does not make the notice stale");
  store.noteAgentStatus({ sessionId, status: "working", turnSeq: 10, updatedAt: NOW + 1 });
  assert.equal(store.getSnapshot().entries[sessionId], undefined);
  assert.equal(store.note(codexLimit({ refusalUuid: "delayed", refusedAt: NOW + 2 })), false);
  assert.equal(store.note(codexLimit({ refusalUuid: "current", refusedAt: NOW + 2, turnSeq: 10 })), true);
});

test("the runner offers a recovered refusal manually even with matching StopFailure", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const calls: boolean[] = [];
  const dispose = startTerminalLimitRunner(new Map([["pane-a", "leaf-a"]]), {
    store,
    ledger: createTerminalLimitLedger(() => ({ getItem: () => null, setItem: () => undefined }), () => NOW),
    memory: new UsageLimitMemory(),
    wallet: async () => wallet,
    check: async () => true,
    prefs: () => ({ enabled: true, offered: true }),
    statusFor: () => ({ status: "needsInput", reason: "dialog", stopFailure: { error: "rate_limit", at: limit().refusedAt! } }),
    restingMessage: () => "working",
    now: () => NOW,
    continueOn: async (_pane, _limit, _target, automatic) => { calls.push(automatic); return "done"; },
  });
  try {
    store.beginSessionList()([session(limit())]);
    await setImmediate();
    const entry = store.getSnapshot().entries["pane-a"];
    assert.equal(entry?.phase, "card");
    assert.deepEqual(calls, []);
    assert.equal(store.requestContinue("pane-a", entry.targets[0]), true);
    await setImmediate();
    assert.deepEqual(calls, [false]);
  } finally {
    dispose();
  }
});

test("the Codex runner shows a notice without wallet access or continuation despite Claude preferences", async (t: TestContext) => {
  const calls: string[] = [];
  const store = createTerminalLimitStore({ now: () => NOW, recordQuota: () => { calls.push("quota"); } });
  const registered = t.mock.method(store, "registerContinuer");
  let stored: string | null = null;
  const ledger = createTerminalLimitLedger(() => ({
    getItem: () => stored,
    setItem: (_key, value) => { stored = value; },
  }), () => NOW);
  const prefs = { enabled: true, offered: true };
  // A future reset keeps this from passing just because the reset is unknown.
  const refusal = codexLimit({ resetsAt: NOW + 60_000 });
  const { sessionId } = refusal;
  const target = { accountId: "b", email: "b@example.test" };
  const dispose = startTerminalLimitRunner(new Map([[sessionId, "leaf-a"]]), {
    store,
    ledger,
    memory: new UsageLimitMemory(),
    wallet: async () => { calls.push("wallet"); return wallet; },
    check: async () => { calls.push("preflight"); return true; },
    prefs: () => prefs,
    statusFor: () => ({ status: "needsInput", reason: "dialog", stopFailure: { error: "rate_limit", at: refusal.refusedAt! } }),
    restingMessage: () => "working",
    now: () => NOW,
    continueOn: async () => { calls.push("continue"); return "done"; },
  });
  try {
    assert.equal(store.note(refusal), true);
    await setImmediate();
    assert.deepEqual(calls, []);
    const entry = store.getSnapshot().entries[sessionId];
    assert.equal(entry?.phase, "card");
    assert.equal(entry.automaticAllowed, false);
    assert.deepEqual(entry.targets, []);
    assert.equal(terminalLimitMode({ limit: refusal, prefs, secondSource: true }), "manual");
    assert.equal(ledger.claim("leaf-a", refusal, target.accountId), false);
    assert.equal(stored, null);

    // Bypass the UI and hand the runner an injected eligible target. The
    // runner must refuse it independently of the store's public guard.
    store.update(refusal, { targets: [target] });
    const [registration] = registered.mock.calls;
    const [continuer] = registration.arguments;
    const accepted = store.requestContinue(sessionId, target);
    await continuer.continue(sessionId, target);
    await setImmediate();
    assert.equal(accepted, false);
    assert.deepEqual(calls, []);
    assert.equal(store.getSnapshot().entries[sessionId]?.phase, "card");
  } finally {
    dispose();
  }
});

test("a newer turn cancels an automatic restart still in preflight", async () => {
  const store = createTerminalLimitStore({ now: () => NOW });
  const calls: boolean[] = [];
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const dispose = startTerminalLimitRunner(new Map([["pane-a", "leaf-a"]]), {
    store,
    ledger: createTerminalLimitLedger(() => ({ getItem: () => null, setItem: () => undefined }), () => NOW),
    memory: new UsageLimitMemory(),
    wallet: async () => wallet,
    check: async () => true,
    prefs: () => ({ enabled: true, offered: true }),
    statusFor: () => ({ status: "needsInput", reason: "dialog", stopFailure: { error: "rate_limit", at: limit().refusedAt! } }),
    restingMessage: () => "working",
    now: () => NOW,
    continueOn: async (_pane, _limit, _target, automatic, isCurrent) => {
      entered.resolve();
      await pending.promise;
      if (!isCurrent()) return "gone";
      calls.push(automatic);
      return "done";
    },
  });
  try {
    store.noteAgentStatus({ sessionId: "pane-a", status: "needsInput", turnSeq: 1, updatedAt: NOW });
    store.note(limit());
    await entered.promise;
    store.noteAgentStatus({ sessionId: "pane-a", status: "working", turnSeq: 2, updatedAt: NOW + 1 });
    pending.resolve();
    await setImmediate();
    assert.deepEqual(calls, []);
    assert.equal(store.getSnapshot().entries["pane-a"], undefined);
  } finally {
    pending.resolve();
    dispose();
  }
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
