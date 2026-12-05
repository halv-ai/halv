import { expect, test, type Page } from "@playwright/test";
import type { WalletState } from "../../src/accountWallet.ts";
import type { AgentSession } from "../../src/agentSessions.ts";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc.ts";
import { PROJECT_TREE_DOCS_CONVERSATION_ID, PROJECT_TREE_SESSION_IDS, SECOND_DOCS_PANE_ID } from "../../src/harness/project-tree.ts";
import { nativeWalletState } from "../../src/harness/wallet-fixtures.ts";
import { FIXED_VISUAL_NOW } from "../../src/harness/states.ts";
import type { TerminalUsageLimit } from "../../src/terminalLimitContinue.ts";
import type { TerminalPanelLayoutSnapshot } from "../../src/terminalLayout.ts";
import type { TerminalPaneState, TerminalPanelState } from "../../src/terminalRestore.ts";
import { openVisualState } from "./capture";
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

const STARTUP_CONVERSATION = PROJECT_TREE_DOCS_CONVERSATION_ID;
const STARTUP_SCOPE = `halv.terminal-layout.v1:conversation:${STARTUP_CONVERSATION}`;
const STARTUP_SOURCE = "startup-claude-source";
const STARTUP_REPLACEMENT = SECOND_DOCS_PANE_ID;
const STARTUP_NEIGHBOR = PROJECT_TREE_SESSION_IDS.docs;
const STARTUP_CLI = "startup-claude-cli";
const STARTUP_LAYOUT: TerminalPanelLayoutSnapshot = {
  version: 1,
  activeTabId: "startup-tab",
  activeLeafId: "startup-source-pane",
  tabs: [{
    tabId: "startup-tab",
    root: {
      type: "split", direction: "vertical", ratio: 0.37,
      first: { type: "leaf", leafId: "startup-source-pane" },
      second: { type: "leaf", leafId: "startup-neighbor-pane" },
    },
  }],
};

type StartupOrder = "terminal list first" | "agent store first";
type CommitTiming = "before restore read" | "between restore read and first list" | "after first pending list";
type StartupFrame = { panes: string[]; split: string[][] | null };
type RestoreSource = Pick<TerminalPaneState, "cwd" | "projectId" | "conversationId" | "sessionId" | "cliSessionId">;
type TerminalRows = Awaited<ReturnType<Ipc["terminal"]["list"]>>;
// Optional only so the rejected renderer can run the same fixture with its old list.
type RestoreList = (args: { scope: string; sources: RestoreSource[] }) => Promise<{
  rows: TerminalRows;
  bindings: { sourceSessionId: string; sessionId: string; cliSessionId: string }[];
  heldSourceIds: string[];
  pendingSourceIds: string[];
}>;
type StartupProbe = {
  agentListReplied: boolean;
  agentPublished: boolean;
  probeHeld: boolean;
  restoreRead: boolean;
  scopedList: boolean;
  restoreReadSource: string | null;
  firstListStarted: boolean;
  publicationAtFirstPanelList: boolean | null;
  lists: {
    sources: RestoreSource[];
    rows: { id: string; pid: number }[];
    bindings: Awaited<ReturnType<RestoreList>>["bindings"];
    heldSourceIds: string[];
    pendingSourceIds: string[];
  }[];
  source: RestoreSource;
  pid: number;
  neighborPid: number;
  attaches: { sessionId: string; pid: number }[];
  frames: StartupFrame[];
  writes: Parameters<Ipc["terminal"]["restoreWrite"]>[0][];
  unexpectedCalls: string[];
  releaseProbe: () => void;
  commit: () => void;
};
type StartupSuccessor = { scope: string; paneId: string; sourceId: string; successor: AgentSession };
type StartupWindow = Window & {
  __installStartupRecoveryProbe: () => Promise<void>;
  __startupRecovery: StartupProbe;
  __harnessCommittedTerminalSuccessor?: StartupSuccessor;
  __harnessPendingTerminalSuccessor?: StartupSuccessor;
};

async function observeStartupRecovery(page: Page, order: StartupOrder, timing: CommitTiming) {
  await page.addInitScript((fixture) => {
    const harness = window as unknown as StartupWindow;
    harness.__installStartupRecoveryProbe = async () => {
      const agentPath = "/src/agentSessions.ts";
      const { agentSessionStore } = await import(agentPath) as typeof import("../../src/agentSessions.ts");
      const { ipc } = await import(fixture.ipcPath) as { ipc: Ipc };
      const scopedTerminal = ipc.terminal as { listForRestore?: RestoreList };
      const listForRestore = scopedTerminal.listForRestore;
      const listTerminals = ipc.terminal.list;
      const rows = await listTerminals();
      const replacement = rows.find((row) => row.id === fixture.replacement && row.status === "running")!;
      const neighbor = rows.find((row) => row.id === fixture.neighbor && row.status === "running")!;
      const successor: AgentSession = {
        id: replacement.id, agentKind: "claude", mode: "terminal_embedded", laneKind: "claudeSubscription",
        pinnedAccountId: "startup-wallet-b",
        status: "running", cliSessionId: fixture.cliSessionId, pid: replacement.pid,
        cwd: replacement.cwd, projectId: replacement.projectId, conversationId: fixture.conversationId,
        createdAt: fixture.now, lastActiveAt: fixture.now,
      };
      const [first, second] = ["startup-source-pane", "startup-neighbor-pane"];
      const saved: TerminalPanelState = {
        layout: fixture.layout,
        updatedAt: fixture.now,
        panes: [replacement, neighbor].map((row, index) => ({
          paneId: index === 0 ? first : second,
          sessionId: index === 0 ? fixture.source : row.id,
          cliSessionId: index === 0 ? fixture.cliSessionId : null,
          agentKind: row.agentKind ?? null,
          laneKind: index === 0 ? "claudeSubscription" : "codexChatGpt",
          cwd: row.cwd, projectId: row.projectId ?? null, projectName: row.projectName,
          conversationId: fixture.conversationId, executionProfile: row.executionProfile,
          cols: row.cols, rows: row.rows, credentialProfileId: null, customTitle: null,
          scrollback: "", updatedAt: fixture.now,
        })),
      };
      const link = { scope: fixture.scope, paneId: first, sourceId: fixture.source, successor };
      localStorage.setItem(`ux-audit.terminal-restore:${fixture.scope}`, JSON.stringify(saved));
      localStorage.setItem(fixture.scope, JSON.stringify(fixture.layout));
      localStorage.setItem("halv.workspace.last-active-conversation.v1", fixture.conversationId);

      let releaseProbe!: () => void;
      let releaseTerminalLists!: () => void;
      let releaseCommit!: () => void;
      const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
      const publicationGate = new Promise<void>((resolve) => { releaseTerminalLists = resolve; });
      const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
      const commit = () => {
        delete harness.__harnessPendingTerminalSuccessor;
        harness.__harnessCommittedTerminalSuccessor = link;
        releaseCommit();
      };
      if (fixture.timing === "before restore read") commit();
      else harness.__harnessPendingTerminalSuccessor = link;

      const { sessionId, cwd, projectId, conversationId, cliSessionId } = saved.panes[0]!;
      const probe: StartupProbe = harness.__startupRecovery = {
        agentListReplied: false, agentPublished: false, probeHeld: false,
        restoreRead: false, scopedList: Boolean(listForRestore), restoreReadSource: null, firstListStarted: false,
        publicationAtFirstPanelList: null, lists: [], source: { sessionId, cwd, projectId, conversationId, cliSessionId },
        pid: replacement.pid, neighborPid: neighbor.pid, attaches: [], frames: [], writes: [],
        unexpectedCalls: [], releaseProbe, commit,
      };
      const unsubscribe = agentSessionStore.subscribe(() => {
        if (!agentSessionStore.getSnapshot().entries.some(({ session }) => session.id === successor.id)) return;
        probe.agentPublished = true;
        releaseTerminalLists();
        unsubscribe();
      });
      const listAgents = ipc.agent.sessionList;
      ipc.agent.sessionList = async () => {
        const agents = await listAgents();
        probe.agentListReplied = true;
        return [...agents, successor];
      };
      const sessionProbe = ipc.agent.sessionProbe;
      let probeReads = 0;
      ipc.agent.sessionProbe = async () => {
        const call = ++probeReads;
        const result = await sessionProbe();
        // The first probe belongs to the connect gate. Hold the store probe.
        if (fixture.order === "terminal list first" && call === 2) {
          probe.probeHeld = true;
          await probeGate;
        }
        return result;
      };
      const beforeScopedList = async () => {
        const firstList = !probe.firstListStarted;
        probe.firstListStarted = true;
        if (fixture.order === "agent store first") await publicationGate;
        if (firstList) probe.publicationAtFirstPanelList = probe.agentPublished;
      };
      const recordList = (sources: RestoreSource[], result: Awaited<ReturnType<RestoreList>>) => {
        probe.lists.push(structuredClone({
          ...result, sources, rows: result.rows.map(({ id, pid }) => ({ id, pid })),
        }));
      };
      if (listForRestore) {
        scopedTerminal.listForRestore = async (args) => {
          if (args.scope !== fixture.scope) return listForRestore(args);
          await beforeScopedList();
          const result = await listForRestore(args);
          recordList(args.sources, result);
          return result;
        };
      }
      ipc.terminal.list = async () => {
        // The rejected renderer has no scoped list. Model only the pending
        // row's visibility; the legacy renderer gets rows, never a binding.
        const legacyPanelList = !listForRestore && probe.restoreRead && !probe.firstListStarted;
        if (legacyPanelList) await beforeScopedList();
        if (fixture.order === "agent store first") await publicationGate;
        const pending = Boolean(harness.__harnessPendingTerminalSuccessor);
        const result = await listTerminals();
        const rows = !listForRestore && pending ? result.filter(({ id }) => id !== successor.id) : result;
        if (legacyPanelList) recordList([], { rows, bindings: [], heldSourceIds: [], pendingSourceIds: [] });
        return rows;
      };
      const restoreRead = ipc.terminal.restoreRead;
      ipc.terminal.restoreRead = async (args) => {
        const result = await restoreRead(args);
        if (args.scope === fixture.scope) {
          probe.restoreRead = true;
          probe.restoreReadSource = result?.panes.find(({ paneId }) => paneId === first)?.sessionId ?? null;
          // Snapshot the stale read, then commit before the panel can list.
          if (fixture.timing === "between restore read and first list") await commitGate;
        }
        return result;
      };
      const attach = ipc.terminal.attach;
      ipc.terminal.attach = async (args) => {
        const result = await attach(args);
        probe.attaches.push({ sessionId: result.session.id, pid: result.session.pid });
        return result;
      };
      const restoreWrite = ipc.terminal.restoreWrite;
      ipc.terminal.restoreWrite = (args) => {
        if (args.scope === fixture.scope) probe.writes.push(structuredClone(args));
        return restoreWrite(args);
      };
      const watch = <Args, Result>(name: string, fn: (args: Args) => Result) => (args: Args) => {
        probe.unexpectedCalls.push(name);
        return fn(args);
      };
      ipc.agent.terminalCreate = watch("agent_terminal_create", ipc.agent.terminalCreate);
      ipc.agent.sessionCreate = watch("agent_session_create", ipc.agent.sessionCreate);
      ipc.chat.send = watch("chat_send", ipc.chat.send);
      ipc.agent.sessionSend = watch("agent_session_send", ipc.agent.sessionSend);
      ipc.terminal.open = watch("terminal_open", ipc.terminal.open);
      ipc.terminal.openShell = watch("terminal_open_shell", ipc.terminal.openShell);
      ipc.terminal.restoreShell = watch("terminal_restore_shell", ipc.terminal.restoreShell);
      ipc.terminal.write = watch("terminal_write", ipc.terminal.write);

      const paneIds = (root: Element) => Array.from(root.querySelectorAll<HTMLElement>(".terminal-pane"),
        (pane) => pane.dataset.terminalSessionId!);
      new MutationObserver(() => {
        const body = document.querySelector(`.conversation-agent-mode-surface[data-active="true"] [data-terminal-scope="${fixture.scope}"]`);
        if (!body && probe.frames.length === 0) return;
        const panes = body ? paneIds(body) : [];
        if (panes.length === 0 && probe.frames.length === 0) return;
        const split = body?.querySelector(".terminal-split-vertical");
        const frame = {
          panes,
          split: split ? Array.from(split.querySelectorAll(":scope > .terminal-split-child"), paneIds) : null,
        };
        if (JSON.stringify(frame) !== JSON.stringify(probe.frames.at(-1))) probe.frames.push(frame);
      }).observe(document, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["class", "data-active", "data-terminal-session-id"],
      });
    };
  }, {
    order, timing, ipcPath: IPC_PATH, now: FIXED_VISUAL_NOW, scope: STARTUP_SCOPE, layout: STARTUP_LAYOUT,
    conversationId: STARTUP_CONVERSATION, cliSessionId: STARTUP_CLI,
    source: STARTUP_SOURCE, replacement: STARTUP_REPLACEMENT, neighbor: STARTUP_NEIGHBOR,
  });
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({ response, body: body.replace(install, `${install}\n  await window.__installStartupRecoveryProbe();`) });
  });
}

function startupFrame(sessionId: string): StartupFrame {
  return { panes: [sessionId, STARTUP_NEIGHBOR], split: [[sessionId], [STARTUP_NEIGHBOR]] };
}

function expectStartupWrites(writes: StartupProbe["writes"], phases: string[]) {
  const observed = writes.map(({ layout, panes }) => ({
    layout,
    bindings: panes.map(({ paneId, sessionId }) => [paneId, sessionId]).sort(),
    claudeCliId: panes.find(({ paneId }) => paneId === "startup-source-pane")?.cliSessionId,
  }));
  const expected = (sessionId: string) => ({
    layout: STARTUP_LAYOUT,
    bindings: [["startup-neighbor-pane", STARTUP_NEIGHBOR], ["startup-source-pane", sessionId]],
    claudeCliId: STARTUP_CLI,
  });
  const sourceIds = writes.map(({ panes }) => panes.find(({ paneId }) => paneId === "startup-source-pane")?.sessionId);
  expect.soft(sourceIds.filter((id, index) => index === 0 || id !== sourceIds[index - 1]),
    "first durable binding and every transition").toEqual(phases);
  expect.soft(observed, "every scoped restore write preserves split, leaves and CLI ID")
    .toEqual(sourceIds.map((id) => expected(id ?? phases[0]!)));
}

async function startupSnapshot(page: Page) {
  return page.evaluate(async () => {
    // Flush the publication's render and restore-write effect.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const { commit: _commit, releaseProbe: _releaseProbe, ...snapshot } =
      (window as unknown as StartupWindow).__startupRecovery;
    return snapshot;
  });
}

const commitTimings: CommitTiming[] = [
  "before restore read", "between restore read and first list", "after first pending list",
];
for (const order of ["terminal list first", "agent store first"] as const) {
  for (const timing of commitTimings) {
    test(`startup recovery keeps the Claude split when commit lands ${timing} (${order})`, async ({ page }) => {
      await observeStartupRecovery(page, order, timing);
      // Workspace tab hydration waits for the store. Restore the conversation directly.
      await openVisualState(page, "workspace-tabs-dark", "flags=projectTree&ghostty=off&panes=1");
      if (timing === "between restore read and first list") {
        await page.waitForFunction(() => (window as unknown as StartupWindow).__startupRecovery.restoreRead);
        await page.evaluate(() => (window as unknown as StartupWindow).__startupRecovery.commit());
      }
      await page.waitForFunction(() => {
        const probe = (window as unknown as StartupWindow).__startupRecovery;
        return probe.agentListReplied && probe.lists.length > 0 && probe.frames.length > 0 && probe.writes.length > 0;
      });
      const panel = page.locator(`[data-terminal-scope="${STARTUP_SCOPE}"]`);
      await expect(panel.locator(`[data-terminal-session-id="${STARTUP_NEIGHBOR}"]`))
        .toHaveAttribute("data-terminal-scene-complete", "true");
      const first = await startupSnapshot(page);
      expect(first.publicationAtFirstPanelList).toBe(order === "agent store first");
      expect(first.agentPublished).toBe(order === "agent store first");
      expect(first.probeHeld).toBe(order === "terminal list first");
      const pending = timing === "after first pending list";
      const firstList = first.lists[0]!;
      const binding = { sourceSessionId: STARTUP_SOURCE, sessionId: STARTUP_REPLACEMENT, cliSessionId: STARTUP_CLI };
      if (timing !== "before restore read") {
        expect(first.restoreReadSource, "restore read captured the original source").toBe(STARTUP_SOURCE);
      }
      expect(firstList.rows.filter(({ id }) => id === STARTUP_REPLACEMENT))
        .toEqual(pending ? [] : [{ id: STARTUP_REPLACEMENT, pid: first.pid }]);
      if (first.scopedList && timing !== "before restore read") {
        expect(firstList.sources).toContainEqual(first.source);
        expect(firstList.bindings).toEqual(pending ? [] : [binding]);
      }
      const successorPane = panel.locator(`[data-terminal-session-id="${STARTUP_REPLACEMENT}"]`);
      if (pending) {
        // Legacy IPC cannot report a hold; it still tests the renderer's behavior.
        if (first.scopedList) {
          expect(firstList.heldSourceIds).toEqual([STARTUP_SOURCE]);
          expect(firstList.pendingSourceIds).toEqual([STARTUP_SOURCE]);
        }
        expect.soft(first.frames, "only the source and its neighbor are rendered while pending")
          .toEqual([startupFrame(STARTUP_SOURCE)]);
        expectStartupWrites(first.writes, [STARTUP_SOURCE]);
        expect.soft(first.attaches.some(({ sessionId }) => sessionId === STARTUP_REPLACEMENT)).toBe(false);
        expect.soft(first.unexpectedCalls, "no launch or replay while pending").toEqual([]);
        await page.evaluate(() => (window as unknown as StartupWindow).__startupRecovery.commit());
      } else if (first.scopedList || timing === "before restore read") {
        // The first refresh reattaches even if the store has not published yet.
        await expect(successorPane).toHaveAttribute("data-terminal-scene-complete", "true");
      }
      await page.evaluate(() => (window as unknown as StartupWindow).__startupRecovery.releaseProbe());
      await page.waitForFunction(() => (window as unknown as StartupWindow).__startupRecovery.agentPublished);
      if (first.scopedList && pending) {
        await expect(successorPane).toHaveAttribute("data-terminal-scene-complete", "true");
        await page.waitForFunction((sessionId) => {
          const { writes } = (window as unknown as StartupWindow).__startupRecovery;
          return writes.some(({ panes }) => panes.some((pane) => pane.sessionId === sessionId));
        }, STARTUP_REPLACEMENT);
      }
      const final = await startupSnapshot(page);
      if (first.scopedList && pending) {
        const firstListWithSuccessor = final.lists.find(({ rows }) => rows.some(({ id }) => id === STARTUP_REPLACEMENT));
        expect(firstListWithSuccessor?.bindings, "first eligible list resolves the original source").toEqual([binding]);
        expect(firstListWithSuccessor?.heldSourceIds).toEqual([]);
        expect(firstListWithSuccessor?.pendingSourceIds).toEqual([]);
      }
      // Until the first scoped list arrives, the stale restore read can
      // show the source placeholder. That placeholder must never be saved
      // instead of a successor already proven by the first list.
      expect.soft(final.frames, "first non-empty DOM layout and every transition").toEqual(
        timing === "before restore read" ? [startupFrame(STARTUP_REPLACEMENT)]
          : [startupFrame(STARTUP_SOURCE), startupFrame(STARTUP_REPLACEMENT)],
      );
      expectStartupWrites(final.writes, pending ? [STARTUP_SOURCE, STARTUP_REPLACEMENT] : [STARTUP_REPLACEMENT]);
      const attachedPids = (sessionId: string) => [...new Set(final.attaches
        .filter((attach) => attach.sessionId === sessionId).map(({ pid }) => pid))];
      expect.soft(attachedPids(STARTUP_REPLACEMENT), "reattaches the seeded PTY PID").toEqual([first.pid]);
      expect.soft(attachedPids(STARTUP_NEIGHBOR), "keeps the neighbor's PTY PID").toEqual([first.neighborPid]);
      expect(final.unexpectedCalls, "no agent/terminal creation, send, write or replay during recovery").toEqual([]);
    });
  }
}
