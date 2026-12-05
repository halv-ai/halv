import { expect, test, type Page } from "@playwright/test";
import type { WalletState } from "../../src/accountWallet.ts";
import type { AgentSession } from "../../src/agentSessions.ts";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc.ts";
import { nativeWalletState } from "../../src/harness/wallet-fixtures.ts";
import { activeTab, openWorkspaceTabs, openWorkspaceTabsWithShells, strip, stripTab, tabBody, treeRow } from "./workspaceTabsProbe";

type Ipc = typeof import("../../src/ipc.ts").ipc;
type CreateArgs = Parameters<Ipc["agent"]["terminalCreate"]>[0];
type Created = AgentSession & { pinnedAccountId?: string };
type Restart = NonNullable<HarnessTerminalRestartWindow["__harnessTerminalRestart"]> & { needsSignIn?: boolean };
type Attempt = { args: CreateArgs; session?: Created; error?: string };
type ProbeWindow = HarnessTerminalRestartWindow & {
  __harnessWalletState: WalletState;
  __installPaneLaunchProbe: () => Promise<void>;
  __paneLaunches: Attempt[];
};

const ACTIVE = "native-claude-work";
const PIN = "native-claude-personal";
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
      if (restart.needsSignIn) wallet.claude.accounts.find((account) => account.id === pin)!.needsSignIn = true;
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
  return page.waitForFunction(({ id, cliSessionId, conversationId }) => {
    const raw = localStorage.getItem(`ux-audit.terminal-restore:halv.terminal-layout.v1:conversation:${conversationId}`);
    return !!raw && JSON.parse(raw).panes.some((pane: { sessionId: string; cliSessionId: string }) =>
      pane.sessionId === id && pane.cliSessionId === cliSessionId);
  }, session);
}

async function openAfterReload(page: Page, tabKey: string) {
  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await strip(page).locator(`[data-workspace-tab-key="${tabKey}"]`).click();
}

test("the Claude launcher reattaches live and retries a cold pin without falling back to the active account", async ({ page }) => {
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
  await savedPane(page, source);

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

  await page.evaluate((restartKey) => {
    const restart = JSON.parse(sessionStorage.getItem(restartKey)!) as Restart;
    delete restart.live;
    restart.needsSignIn = true;
    sessionStorage.setItem(restartKey, JSON.stringify(restart));
  }, RESTART_KEY);
  await openAfterReload(page, tabKey);
  const resume = card.getByRole("button", { name: "Resume", exact: true });
  const alert = body.locator('.terminal-error[role="alert"]');
  await expect(alert).toBeVisible();
  const alertText = await alert.innerText();
  await expect(oldPane).toHaveCount(1);
  await expect(resume).toBeEnabled();
  await savedPane(page, source);
  const failed = await launches(page);
  expect(failed).not.toHaveLength(0);
  expect(failed.every((attempt) => attempt.error === "pinned_claude_account_needs_login")).toBe(true);

  // Repair the fixture account through its wallet IPC, not the renderer's
  // retry. Keep A active even though finishing a sign-in temporarily selects B.
  await page.evaluate(async ({ ipcPath, active, pin }) => {
    const { ipc } = await import(ipcPath) as { ipc: Ipc };
    const { pendingId } = await ipc.wallet.addLaunch({ provider: "claude" });
    await ipc.wallet.addFinish({ provider: "claude", pendingId, targetAccountId: pin });
    await ipc.wallet.select({ provider: "claude", accountId: active });
  }, { ipcPath: IPC_PATH, active: ACTIVE, pin: PIN });
  await resume.click();
  await expect(card).toHaveCount(0);
  await expect(oldPane).toHaveCount(0);
  const attempts = await launches(page);
  expect(attempts.length).toBeGreaterThan(failed.length);
  for (const { args } of attempts) {
    expect(args).toMatchObject({ previousSessionId: source.id, resumeCliSessionId: source.cliSessionId });
    expect(args.accountId).toBeUndefined();
  }
  const replacement = attempts.at(-1)?.session;
  expect(replacement).toMatchObject({ pinnedAccountId: PIN, cliSessionId: source.cliSessionId });
  await expect(body.locator(`.terminal-pane[data-terminal-session-id="${replacement!.id}"]`)).toBeVisible();
  await savedPane(page, replacement!);
  const activeAfterRetry = await page.evaluate(async (ipcPath) => {
    const { ipc } = await import(ipcPath) as { ipc: Ipc };
    return (await ipc.wallet.list()).claude.activeId;
  }, IPC_PATH);
  expect(activeAfterRetry).toBe(ACTIVE);
  // A subsequent cold start can resolve the replacement's saved pin with
  // no manual Resume and with A still active in the seeded wallet.
  await page.evaluate((restartKey) => {
    const restart = JSON.parse(sessionStorage.getItem(restartKey)!) as Restart;
    delete restart.needsSignIn;
    sessionStorage.setItem(restartKey, JSON.stringify(restart));
  }, RESTART_KEY);
  await openAfterReload(page, tabKey);
  await expect.poll(async () => (await launches(page))[0]?.session?.pinnedAccountId).toBe(PIN);
  const coldAttempts = await launches(page);
  expect(coldAttempts).toHaveLength(1);
  expect(coldAttempts[0]?.args).toMatchObject({
    previousSessionId: replacement!.id, resumeCliSessionId: source.cliSessionId,
  });
  expect(coldAttempts[0]?.args.accountId).toBeUndefined();
  await expect(body.locator(`.terminal-pane[data-terminal-session-id="${coldAttempts[0]!.session!.id}"]`)).toBeVisible();
  await expect(card).toHaveCount(0);

  expect(alertText).toMatch(/sign in/i);
  expect(alertText).not.toContain("pinned_claude_account_needs_login");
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
