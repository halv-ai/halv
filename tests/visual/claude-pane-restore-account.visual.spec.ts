import { expect, test, type Page } from "@playwright/test";
import type { WalletState } from "../../src/accountWallet.ts";
import type { AgentSession } from "../../src/agentSessions.ts";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc.ts";
import { nativeWalletState } from "../../src/harness/wallet-fixtures.ts";
import { FIXED_VISUAL_NOW } from "../../src/harness/states.ts";
import type { TerminalUsageLimit } from "../../src/terminalLimitContinue.ts";
import { activeTab, openWorkspaceTabs, openWorkspaceTabsWithShells, strip, stripTab, tabBody, treeRow } from "./workspaceTabsProbe";

test.beforeEach(async ({ context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
});

type Ipc = typeof import("../../src/ipc.ts").ipc;
type CreateArgs = Parameters<Ipc["agent"]["terminalCreate"]>[0];
type Created = AgentSession & { pinnedAccountId?: string };
type Restart = NonNullable<HarnessTerminalRestartWindow["__harnessTerminalRestart"]> & { lostClaudeCredentials?: string };
type Attempt = { args: CreateArgs; session?: Created; error?: string };
type ProbeWindow = HarnessTerminalRestartWindow & {
  __harnessWalletState: WalletState;
  __harnessClaudeAccountsWithoutCredentials?: string[];
  __installPaneLaunchProbe: () => Promise<void>;
  __paneLaunches: Attempt[];
};

const ACTIVE = "native-claude-work";
const PIN = "native-claude-personal";
const PIN_EMAIL = "auditor.personal@example.com";
const NEEDS_LOGIN = "pinned_claude_account_needs_login";
const RECONNECT_MESSAGE = "Sign in again to the same Claude account in Connections, then select Resume.";
const PARKED_CONVERSATION = "audit-parked";
const PARKED_SESSION = "parked-session";
const PARKED_CLI = "cli-parked";
const RESTART_KEY = "claude-restore-test:restart";
const IPC_PATH = "/src/ipc.ts";

async function observeLaunches(page: Page, explicit = false) {
  await page.addInitScript(({ wallet, explicit, pin, restartKey, ipcPath }) => {
    const probe = window as unknown as ProbeWindow;
    const saved = sessionStorage.getItem(restartKey);
    if (saved) {
      const restart = JSON.parse(saved) as Restart;
      probe.__harnessTerminalRestart = restart;
      if (restart.lostClaudeCredentials) {
        probe.__harnessClaudeAccountsWithoutCredentials = [restart.lostClaudeCredentials];
      }
    }
    probe.__harnessWalletState = wallet;
    probe.__paneLaunches = [];
    probe.__installPaneLaunchProbe = async () => {
      const { ipc } = await import(ipcPath) as { ipc: Ipc };
      const create = ipc.agent.terminalCreate;
      ipc.agent.terminalCreate = async (args) => {
        if (args.agentKind !== "claude") return create(args);
        const attempt: Attempt = { args };
        probe.__paneLaunches.push(attempt);
        // The workspace launcher has no account picker. Supply its one
        // explicit choice at IPC; do not alter any restore/retry request.
        const initialChoice = explicit && !saved && probe.__paneLaunches.length === 1 && !args.previousSessionId;
        try {
          return attempt.session = await create(initialChoice ? { ...args, accountId: pin } : args);
        } catch (cause) {
          attempt.error = cause instanceof Error ? cause.message : String(cause);
          throw cause;
        }
      };
    };
  }, { wallet: nativeWalletState(), explicit, pin: PIN, restartKey: RESTART_KEY, ipcPath: IPC_PATH });
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({ response, body: body.replace(install, `${install}\n  await window.__installPaneLaunchProbe();`) });
  });
}

function launches(page: Page) {
  return page.evaluate(() => (window as unknown as ProbeWindow).__paneLaunches);
}

async function savedPane(page: Page, session: Created) {
  const saved = await page.waitForFunction(({ id, cliSessionId, conversationId }) => {
    const raw = localStorage.getItem(`ux-audit.terminal-restore:halv.terminal-layout.v1:conversation:${conversationId}`);
    if (!raw) return null;
    const panes = JSON.parse(raw).panes as { paneId: string; sessionId: string; cliSessionId: string }[];
    return panes.find((pane) => pane.sessionId === id && pane.cliSessionId === cliSessionId)?.paneId ?? null;
  }, session);
  return saved.jsonValue();
}

function expectResumeOnly(args: CreateArgs, previousSessionId: string, cliSessionId: string | null | undefined) {
  expect(args).toMatchObject({ previousSessionId, resumeCliSessionId: cliSessionId });
  expect(args.accountId).toBeUndefined();
  expect(args.initialPrompt).toBeUndefined();
  expect(args.limitContinuation).toBeUndefined();
  expect(args.limitRefusalUuid).toBeUndefined();
  expect(args.automatic).toBeUndefined();
}

async function openAfterReload(page: Page, tabKey: string) {
  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await strip(page).locator(`[data-workspace-tab-key="${tabKey}"]`).click();
}

test("a cold Claude pane resumes on its pin after reconnecting that account in Connections", async ({ page }) => {
  await observeLaunches(page, true);
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await page.locator('[data-workspace-launcher] [data-launcher-item="agent:claude"]').click();
  await expect.poll(async () => (await launches(page))[0]?.session?.pinnedAccountId).toBe(PIN);
  const source = (await launches(page))[0]!.session!;
  const conversationId = source.conversationId!;
  const tabKey = `conversation:${conversationId}`;
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", tabKey);
  const body = tabBody(page, conversationId);
  const oldPane = body.locator(`.terminal-pane[data-terminal-session-id="${source.id}"]`);
  const card = body.locator(".terminal-exit-card");
  await expect(oldPane).toBeVisible();
  const paneId = await savedPane(page, source);
  const panes = body.locator(".terminal-pane");

  await page.evaluate(async ({ source, restartKey, ipcPath }) => {
    const { ipc } = await import(ipcPath) as { ipc: Ipc };
    const conversation = (await ipc.storage.listConversations()).find((item) => item.id === source.conversationId)!;
    const terminal = (await ipc.terminal.list()).find((item) => item.id === source.id)!;
    const restart: Restart = { conversation, live: { agent: source, terminal } };
    sessionStorage.setItem(restartKey, JSON.stringify(restart));
  }, { source, restartKey: RESTART_KEY, ipcPath: IPC_PATH });

  await openAfterReload(page, tabKey);
  await expect(oldPane).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(await launches(page)).toEqual([]);

  await page.evaluate(({ restartKey, pin }) => {
    const restart = JSON.parse(sessionStorage.getItem(restartKey)!) as Restart;
    delete restart.live;
    // The managed account and its saved identity remain; only its local
    // credentials are gone when the fixture starts the next renderer.
    restart.lostClaudeCredentials = pin;
    sessionStorage.setItem(restartKey, JSON.stringify(restart));
  }, { restartKey: RESTART_KEY, pin: PIN });
  await openAfterReload(page, tabKey);
  const resume = card.getByRole("button", { name: "Resume", exact: true });
  await expect(card).toContainText(RECONNECT_MESSAGE);
  await expect(oldPane).toHaveCount(1);
  await expect(resume).toBeEnabled();
  expect(await savedPane(page, source)).toBe(paneId);
  const automatic = await launches(page);
  expect(automatic).toHaveLength(1);
  expect(automatic[0]?.error).toBe(NEEDS_LOGIN);
  expect(automatic[0]?.args.backgroundRestore).toBe(true);

  // Manual Resume also fails closed until B signs in. A remains usable.
  await resume.click();
  await expect.poll(async () => (await launches(page))[1]?.error).toBe(NEEDS_LOGIN);
  await expect(resume).toBeEnabled();
  const failed = await launches(page);
  expect(failed).toHaveLength(2);
  expect(failed[1]?.args.backgroundRestore).toBeUndefined();

  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^AI connections/ }).click();
  const accounts = settings.getByRole("group", { name: "Claude accounts", exact: true });
  const active = accounts.getByRole("radio", { name: /^dev@acme\.example/ });
  const pinned = accounts.getByRole("radio", { name: PIN_EMAIL });
  const signInButton = accounts.getByRole("button", { name: `Sign in as ${PIN_EMAIL}`, exact: true });
  await expect(active).toBeChecked();
  await expect(pinned).toBeDisabled();
  await signInButton.click();
  const signIn = settings.getByRole("region", { name: "Add Claude account", exact: true });
  await expect(signIn).toContainText(`In the terminal, sign in to Claude as ${PIN_EMAIL}.`);
  await expect(signIn.locator(".terminal-pane")).toBeVisible();
  // The click and Save handler are real renderer paths; the terminal login
  // and successful credential write are simulated by the harness.
  await signIn.getByRole("button", { name: "Save account", exact: true }).click();
  await expect(signIn).toHaveCount(0);
  await expect(signInButton).toHaveCount(0);
  await expect(pinned).toHaveCount(1);
  await expect(pinned).toBeEnabled();
  // Select A again if reconnect made B active, so Resume cannot pass just
  // by using the active account.
  await active.check();
  await expect(active).toBeChecked();
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(resume).toBeEnabled();
  expect(await launches(page)).toEqual(failed);
  await resume.click();
  await expect(card).toHaveCount(0);
  await expect(oldPane).toHaveCount(0);
  const attempts = await launches(page);
  expect(attempts).toHaveLength(failed.length + 1);
  for (const { args } of attempts) {
    expectResumeOnly(args, source.id, source.cliSessionId);
  }
  const replacement = attempts.at(-1)?.session;
  expect(replacement).toMatchObject({ accountId: PIN, pinnedAccountId: PIN, cliSessionId: source.cliSessionId });
  await expect(body.locator(`.terminal-pane[data-terminal-session-id="${replacement!.id}"]`)).toBeVisible();
  expect(await savedPane(page, replacement!)).toBe(paneId);
  await expect(panes).toHaveCount(1);
  const walletAfterRetry = await page.evaluate(async (ipcPath) => {
    const { ipc } = await import(ipcPath) as { ipc: Ipc };
    return (await ipc.wallet.list()).claude;
  }, IPC_PATH);
  expect(walletAfterRetry.activeId).toBe(ACTIVE);
  expect(walletAfterRetry.accounts.map(({ id }) => id)).toEqual(
    nativeWalletState().claude.accounts.map(({ id }) => id),
  );
  // Subsequent reloads reset the mock Wallet. Carry the healthy fixture
  // forward and check that the renderer persisted the replacement binding.
  await page.evaluate((restartKey) => {
    const restart = JSON.parse(sessionStorage.getItem(restartKey)!) as Restart;
    delete restart.lostClaudeCredentials;
    sessionStorage.setItem(restartKey, JSON.stringify(restart));
  }, RESTART_KEY);
  await openAfterReload(page, tabKey);
  await expect.poll(async () => (await launches(page))[0]?.session?.pinnedAccountId).toBe(PIN);
  const coldAttempts = await launches(page);
  expect(coldAttempts).toHaveLength(1);
  const [cold] = coldAttempts;
  expectResumeOnly(cold!.args, replacement!.id, source.cliSessionId);
  expect(cold!.session?.accountId).toBe(PIN);
  await expect(body.locator(`.terminal-pane[data-terminal-session-id="${cold!.session!.id}"]`)).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(await savedPane(page, cold!.session!)).toBe(paneId);
  await expect(panes).toHaveCount(1);
});

test("a same-pane limit continuation changes the native pin used by a later cold Resume", async ({ page }) => {
  await observeLaunches(page, true);
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await page.locator('[data-workspace-launcher] [data-launcher-item="agent:claude"]').click();
  await expect.poll(async () => (await launches(page))[0]?.session?.pinnedAccountId).toBe(PIN);
  const source = (await launches(page))[0]!.session!;
  const conversationId = source.conversationId!;
  const body = tabBody(page, conversationId);
  const sourcePane = body.locator(`.terminal-pane[data-terminal-session-id="${source.id}"]`);
  await expect(sourcePane).toBeVisible();
  const paneId = await savedPane(page, source);
  const now = Date.parse(FIXED_VISUAL_NOW);
  const limit: TerminalUsageLimit = {
    sessionId: source.id, cliSessionId: source.cliSessionId!, accountId: PIN,
    window: "weekly", resetsAt: now + 60_000, refusedAt: now,
    promptKnown: true, toolActivity: false, failedResponseHadNoToolCall: true,
    refusalUuid: "pinned-pane-refusal",
  };
  await page.evaluate(async (limit) => {
    const path = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(path);
    await emitHarnessEvent("terminal-usage-limit", limit);
  }, limit);
  const destination = "native-claude-research";
  await sourcePane.getByRole("button", { name: "Continue on research@lab.example" }).click();
  await expect(sourcePane).toHaveCount(0);
  const [, continuation] = await launches(page);
  expect(continuation?.args).toMatchObject({
    previousSessionId: source.id, resumeCliSessionId: source.cliSessionId,
    accountId: destination, limitContinuation: "resume", limitRefusalUuid: "pinned-pane-refusal",
  });
  expect(continuation?.args.initialPrompt).toBeUndefined();
  const replacement = continuation!.session!;
  expect(replacement).toMatchObject({ accountId: destination, pinnedAccountId: destination, cliSessionId: source.cliSessionId });
  expect(await savedPane(page, replacement)).toBe(paneId);
  const active = await page.evaluate(async ({ conversationId, restartKey, ipcPath }) => {
    const { ipc } = await import(ipcPath) as { ipc: Ipc };
    const conversation = (await ipc.storage.listConversations()).find((item) => item.id === conversationId)!;
    sessionStorage.setItem(restartKey, JSON.stringify({ conversation } satisfies Restart));
    return (await ipc.wallet.list()).claude.activeId;
  }, { conversationId, restartKey: RESTART_KEY, ipcPath: IPC_PATH });
  expect(active).toBe(ACTIVE);

  await openAfterReload(page, `conversation:${conversationId}`);
  await expect.poll(async () => (await launches(page))[0]?.session?.pinnedAccountId).toBe(destination);
  const [cold] = await launches(page);
  expectResumeOnly(cold!.args, replacement.id, source.cliSessionId);
  expect(cold?.session?.accountId).toBe(destination);
  expect(await savedPane(page, cold!.session!)).toBe(paneId);
});

test("a v1 Claude layout with no native pin still resumes using the active account", async ({ page }) => {
  await observeLaunches(page);
  await page.addInitScript(({ conversationId, sessionId, cliSessionId }) => {
    const scope = `halv.terminal-layout.v1:conversation:${conversationId}`;
    const layout = {
      version: 1,
      activeTabId: "parked-tab",
      activeLeafId: "parked-pane",
      tabs: [{ tabId: "parked-tab", root: { type: "leaf", leafId: "parked-pane" } }],
    };
    const updatedAt = "2026-01-01T00:00:00.000Z";
    localStorage.setItem(scope, JSON.stringify(layout));
    localStorage.setItem(`ux-audit.terminal-restore:${scope}`, JSON.stringify({
      layout,
      updatedAt,
      panes: [{
        paneId: "parked-pane", sessionId, cliSessionId, conversationId,
        projectId: 1, projectName: "Halv Desktop", cwd: "/Users/auditor/Projects/halv",
        executionProfile: "full_access", agentKind: "claude", laneKind: "claudeSubscription",
        credentialProfileId: null, customTitle: null, cols: 100, rows: 30,
        scrollback: "$ parked\r\n", updatedAt,
      }],
    }));
  }, { conversationId: PARKED_CONVERSATION, sessionId: PARKED_SESSION, cliSessionId: PARKED_CLI });
  await openWorkspaceTabs(page);
  await stripTab(page, "Parked login spike").click();
  await expect.poll(async () => (await launches(page))[0]?.session?.cliSessionId).toBe(PARKED_CLI);
  const [{ args, session }] = await launches(page);
  expect(args).toMatchObject({ previousSessionId: PARKED_SESSION, resumeCliSessionId: PARKED_CLI });
  expect(args.accountId).toBeUndefined();
  expect(session?.accountId).toBe(ACTIVE);
  expect(session?.pinnedAccountId).toBeUndefined();
  await expect(tabBody(page, PARKED_CONVERSATION).locator(`.terminal-pane[data-terminal-session-id="${session!.id}"]`)).toBeVisible();
});
