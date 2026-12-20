import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import { commandNames, type PendingHandoff } from "../src/ipc.ts";
import { createUxAuditHarnessMock, fixtureCommandHandlers } from "../src/harness/mock-ipc.ts";
import { readHarnessSelection } from "../src/harness/states.ts";
import type { WalletState } from "../src/accountWallet.ts";
import type { Project, PullRequestStatus, ShipStep, ShipStepResult } from "../src/types.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, "src");

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const resolved = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return resolved === path.join(sourceRoot, "harness")
          ? []
          : sourceFiles(resolved);
      }
      return /\.tsx?$/.test(entry.name) && resolved !== path.join(sourceRoot, "ipc.ts")
        ? [resolved]
        : [];
    }),
  );
  return files.flat();
}

test("production source does not import raw Tauri invoke", async () => {
  const offenders: string[] = [];
  for (const file of await sourceFiles(sourceRoot)) {
    const source = await readFile(file, "utf8");
    if (
      /import\s*\{[^}]*\binvoke\b[^}]*\}\s*from\s*["']@tauri-apps\/api(?:\/[^"']+)?["']/.test(
        source,
      )
    ) {
      offenders.push(path.relative(root, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("the frontend IPC omits retired wallet commands", () => {
  for (const name of ["wallet_orca_import", "preferences_set_accounts_owner", "wallet_usage"]) {
    assert.ok(!(commandNames as readonly string[]).includes(name), name);
    assert.ok(!Object.hasOwn(fixtureCommandHandlers, name), name);
  }
});

test("fixture transport handles every contract command", () => {
  assert.deepEqual(
    Object.keys(fixtureCommandHandlers).sort(),
    [...commandNames].sort(),
  );
});

test("fixture handoff Stop requires the exact claim and never falls through to ordinary Stop", async (t) => {
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=workspace-tabs-dark"));
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { search: "" }, setTimeout, clearTimeout,
    __harnessHoldLiveHandoff: true, __harnessHoldOrdinaryChat: true,
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const conversationId = "audit-api";
  const route = { conversationId, model: "opus", effort: "medium", agentBackend: "claude_session" };
  const requestId = crypto.randomUUID();
  const cancel = (id: string, attemptId?: string) =>
    mock.invoke("chat_cancel", { conversationId: id, handoffAttemptId: attemptId });
  const pending = () => mock.invoke<PendingHandoff | null>(
    "agent_session_pending_handoff", { conversationId },
  );
  await assert.rejects(mock.invoke("chat_send", { ...route, text: "Ordinary send", handoffRequestId: requestId }),
    /requires a fresh session/);
  const handoff = mock.invoke("chat_send", { ...route, text: "Handoff", freshSession: true, handoffRequestId: requestId });
  const stoppedHandoff = assert.rejects(handoff, /continuation was stopped/);
  const claim = await pending();
  assert.ok(claim);
  assert.equal(claim.requestId, requestId);
  assert.notEqual(claim.attemptId, requestId);
  assert.equal(claim.text, "Handoff");
  await cancel(conversationId);
  await cancel(conversationId, requestId);
  await cancel("audit-other", claim.attemptId);
  assert.deepEqual(await pending(), claim);
  await cancel(conversationId, claim.attemptId);
  await stoppedHandoff;
  assert.equal(await pending(), null);

  const ordinary = mock.invoke("chat_send", { ...route, text: "Ordinary response" });
  const stoppedOrdinary = assert.rejects(ordinary, /Chat request cancelled/);
  await cancel(conversationId, claim.attemptId);
  await cancel(conversationId, claim.attemptId);
  await assert.rejects(mock.invoke("chat_send", { ...route, text: "Still running" }), /already running/);
  await cancel(conversationId);
  await stoppedOrdinary;
});

test("fixture blocks cross-provider terminal continuation before stopping or launching", async (t) => {
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=workspace-tabs-dark"));
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { search: "" }, __harnessLimitRestartFault: "launch",
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const launch = {
    claude: { agentKind: "claude", lane: { kind: "claudeSubscription" }, accountId: "claude-fixture" },
    codex: { agentKind: "codex", lane: { kind: "codexChatGpt", proxied: false }, accountId: "codex-fixture" },
  };
  const conversationTag = { conversationId: "audit-api", conversationTitle: "API", model: "gpt-5.5" };
  for (const [from, to, reason] of [
    ["claude", "codex", /subscription-only usage/],
    ["codex", "claude", /subscription account used for the refused turn/],
  ] as const) {
    // An explicit Claude account is pinned to the pane and must exist in the
    // wallet. This fixture has no accounts, so the source pane uses the
    // active account. The continuation still names the destination account.
    const source = from === "claude" ? { ...launch.claude, accountId: undefined } : launch[from];
    const pane = await mock.invoke<{ id: string; cliSessionId: string; status: string }>(
      "agent_terminal_create", { ...source, cwd: "/fixture/repo", ...conversationTag },
    );
    assert.equal(pane.status, "running");
    const sessions = await mock.invoke("agent_session_list");
    const terminals = await mock.invoke("terminal_list");
    const continuePane = () => mock.invoke("agent_terminal_create", {
      ...launch[to],
      cwd: "/fixture/repo",
      ...conversationTag,
      previousSessionId: pane.id,
      resumeCliSessionId: pane.cliSessionId,
      limitContinuation: "resumeAndContinue",
      limitRefusalUuid: "late-refusal",
      automatic: true,
    });
    await assert.rejects(continuePane(), reason);
    await assert.rejects(continuePane(), reason);
    assert.deepEqual(await mock.invoke("agent_session_list"), sessions);
    assert.deepEqual(await mock.invoke("terminal_list"), terminals);
  }
});

test("fixture signs in to a retained external account without changing its id or list position", async () => {
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=wallet-legacy"));
  const before = await mock.invoke<WalletState>("wallet_list");
  const placeholder = before.claude.accounts.find((account) => account.needsSignIn);
  assert.ok(placeholder);
  assert.equal(placeholder.managed, false);
  await assert.rejects(mock.invoke("wallet_select", { provider: "claude", accountId: placeholder.id }), /Sign in/);
  const events: WalletState[] = [];
  mock.subscribe("wallet-changed", (changed) => events.push(changed as WalletState));
  const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
  const { state, added } = await mock.invoke<{ state: WalletState; added: boolean }>("wallet_add_finish", { provider: "claude", pendingId, targetAccountId: placeholder.id });
  assert.equal(added, true);
  assert.deepEqual(events, [state]);
  // As in Rust, the account keeps its id and its place in the list.
  assert.notEqual(pendingId, placeholder.id);
  assert.equal(state.claude.activeId, placeholder.id);
  assert.equal(state.claude.accounts.length, 3);
  assert.deepEqual(
    state.claude.accounts.map((account) => account.id),
    before.claude.accounts.map((account) => account.id),
  );
  const account = state.claude.accounts.find((account) => account.id === placeholder.id);
  assert.equal(account?.email, placeholder.email);
  assert.ok(!account?.needsSignIn);
  assert.equal(account?.managed, true);
});

test("fixture resumes an explicit Claude pane by its previous terminal ID, not the active account", async (t: TestContext) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { search: "" } } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const mock = createUxAuditHarnessMock(readHarnessSelection("?scenario=normal"));
  async function addClaudeAccount() {
    const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
    await mock.invoke("wallet_add_finish", { provider: "claude", pendingId });
    return pendingId;
  }
  const pinnedId = await addClaudeAccount();
  const activeId = await addClaudeAccount();
  const create = (args: Record<string, unknown> = {}) => mock.invoke<{
    id: string; cliSessionId: string; accountId?: string; pinnedAccountId?: string;
  }>("agent_terminal_create", {
    agentKind: "claude", lane: { kind: "claudeSubscription" }, cwd: "/tmp/project", ...args,
  });
  const original = await create({ accountId: pinnedId });
  assert.equal(original.pinnedAccountId, pinnedId);
  const resumed = await create({ previousSessionId: original.id, resumeCliSessionId: original.cliSessionId });
  assert.equal(resumed.pinnedAccountId, pinnedId);
  assert.equal(resumed.cliSessionId, original.cliSessionId);

  const system = await create({ accountId: "system" });
  assert.equal(system.pinnedAccountId, "system");
  const continued = await create({
    previousSessionId: original.id,
    resumeCliSessionId: original.cliSessionId,
    accountId: activeId,
    limitContinuation: "resume",
    limitRefusalUuid: "fixture-refusal-uuid",
  });
  assert.equal(continued.pinnedAccountId, activeId);

  const implicit = await create();
  assert.equal(implicit.accountId, activeId);
  assert.equal(implicit.pinnedAccountId, undefined);
  const checkRestart = (sessionId: string, accountId?: string) =>
    mock.invoke<{ blocker: string | null }>("wallet_restart_check", { sessionId, accountId });
  await assert.rejects(checkRestart(original.id), { message: "claude_pane_has_pinned_account" });
  assert.equal((await checkRestart(implicit.id)).blocker, null);
  assert.equal((await checkRestart(original.id, activeId)).blocker, null);
  const older = await create({ previousSessionId: "legacy-id", resumeCliSessionId: "legacy-cli-id" });
  assert.equal(older.accountId, activeId);
  assert.equal(older.pinnedAccountId, undefined);

  const removePinned = () => mock.invoke("wallet_remove", { provider: "claude", accountId: pinnedId });
  await assert.rejects(removePinned(), { message: "claude_account_has_saved_panes" });
  await mock.invoke("terminal_close", { sessionId: original.id });
  await mock.invoke("terminal_forget", { sessionId: original.id });
  await mock.invoke("terminal_close", { sessionId: resumed.id });
  await mock.invoke("terminal_forget", { sessionId: resumed.id });
  await removePinned();
  await assert.rejects(create({ previousSessionId: resumed.id, resumeCliSessionId: resumed.cliSessionId }),
    { message: "pinned_claude_account_unavailable" });
  const wallet = await mock.invoke<WalletState>("wallet_list");
  assert.equal(wallet.claude.activeId, activeId);
});

test("fixture Add account signs the CLI lane in, as Rust does", async () => {
  // A profile with ChatGPT only: no Claude login before the first account.
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=chat-chatgpt-only"));
  type Lanes = { agentKind: string; lanes: { kind: string; loggedIn: boolean | null }[] }[];
  const claudeLogin = async () =>
    (await mock.invoke<Lanes>("agent_session_lane_options"))
      .find((agent) => agent.agentKind === "claude")
      ?.lanes.find((lane) => lane.kind === "claudeSubscription")?.loggedIn;
  assert.equal(await claudeLogin(), false);
  const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
  const { state } = await mock.invoke<{ state: WalletState }>("wallet_add_finish", { provider: "claude", pendingId });
  assert.equal(state.claude.activeId, pendingId);
  assert.equal(await claudeLogin(), true);
});

test("fixture Ship refuses the default branch, then opens one pull request and reuses it", async (t) => {
  const harness: Record<string, unknown> = { location: { search: "" } };
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: harness });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const mock = createUxAuditHarnessMock(readHarnessSelection("?scenario=normal"));
  const [project] = await mock.invoke<Project[]>("project_list");
  assert.ok(project);
  const target = { id: project.id, workspaceId: null, expectedRoot: project.rootPath };
  const step = (name: ShipStep, message?: string) =>
    mock.invoke<ShipStepResult>("project_ship_step", { ...target, step: name, message });
  const status = () => mock.invoke<PullRequestStatus | null>("project_pull_request_status", target);

  // The fixture branch is main, the default branch.
  for (const name of ["commit", "push", "pull_request"] as const) {
    await assert.rejects(step(name, "Release"), { message: "ship_requires_branch" });
  }
  assert.equal(await status(), null);
  await assert.rejects(
    mock.invoke("project_ship_step", { ...target, expectedRoot: `${project.rootPath}/nested`, step: "push" }),
    /does not match the registered project/,
  );

  harness.__harnessShipBranch = "feature/ship";
  assert.equal((await step("commit", "Release")).skipped, true, "nothing staged");
  assert.equal((await step("push")).branch, "feature/ship");
  const opened = await step("pull_request");
  assert.equal(opened.reused, false);
  assert.equal(opened.pullRequest?.number, 42);
  assert.equal(opened.pullRequest?.state, "draft");
  assert.deepEqual(opened.pullRequest?.checks, { passed: 2, failed: 0, pending: 1 });
  const reused = await step("pull_request");
  assert.equal(reused.reused, true);
  assert.deepEqual(reused.pullRequest, opened.pullRequest);
  assert.deepEqual(await status(), opened.pullRequest);

  harness.__harnessShipFault = "github_cli";
  const fresh = createUxAuditHarnessMock(readHarnessSelection("?scenario=normal"));
  const signedOut = await fresh.invoke<ShipStepResult>("project_ship_step", { ...target, step: "pull_request" });
  assert.equal(signedOut.needsGithubCli, true);
  assert.equal(signedOut.pullRequest, null);
});

test("Rust registers every contract command", async () => {
  const source = await readFile(path.join(root, "src-tauri/src/lib.rs"), "utf8");
  const handler = source.match(/generate_handler!\s*\[([\s\S]*?)\]\s*\)/);
  assert.ok(handler, "src-tauri/src/lib.rs must contain generate_handler![...]");
  const registered = new Set(
    handler[1]
      .split(",")
      .map((entry) => entry.replace(/\/\/.*$/gm, "").trim())
      .filter(Boolean)
      .map((entry) => entry.split("::").at(-1)),
  );
  const missing = commandNames.filter((name) => !registered.has(name));
  assert.deepEqual(missing, []);
});
