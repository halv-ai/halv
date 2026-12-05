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
const STARTUP_CHAIN = "startup-claude-chain";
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
type SourceVisibility = "running" | "exited" | "omitted";
type RestoreSource = Pick<TerminalPaneState, "cwd" | "projectId" | "conversationId" | "sessionId" | "cliSessionId">;
type TerminalRows = Awaited<ReturnType<Ipc["terminal"]["list"]>>;
// Optional only so the rejected renderer can run the same fixture with its old list.
type RestoreList = (args: { scope: string; sources: RestoreSource[] }) => Promise<{
  rows: TerminalRows;
  bindings: { sourceSessionId: string; sessionId: string; cliSessionId: string }[];
  heldSourceIds: string[];
  pendingSourceIds: string[];
}>;
type StartupListObservation = Omit<Awaited<ReturnType<RestoreList>>, "rows"> & {
  sources: RestoreSource[];
  rows: Pick<TerminalRows[number], "id" | "pid" | "status">[];
  delivered: boolean;
};
type LiveSourceProbe = {
  publishAgents: () => Promise<void>;
  claim: (sourceId: string) => void;
  stop: (visibility: Exclude<SourceVisibility, "running">) => Promise<void>;
  refreshPanel: (sourceId: string) => Promise<void>;
  commitChainFrom: (sourceId: string) => void;
  holdNextList: () => void;
  releaseList: () => void;
};
type StartupProbe = {
  agentListReplied: boolean;
  agentPublished: boolean;
  probeHeld: boolean;
  restoreRead: boolean;
  scopedList: boolean;
  restoreReadSource: string | null;
  firstListStarted: boolean;
  publicationAtFirstPanelList: boolean | null;
  lists: StartupListObservation[];
  bareReads: number;
  publishedAgents: string[];
  sourcePid: number;
  chainPid: number;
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
  __liveSource: LiveSourceProbe;
  __harnessCommittedTerminalSuccessor?: StartupSuccessor;
  __harnessPendingTerminalSuccessor?: StartupSuccessor;
};

async function observeStartupRecovery(
  page: Page, order: StartupOrder, timing: CommitTiming, liveSource?: "pending" | "later claim",
) {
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
      const sourcePty = { ...replacement, id: fixture.source, pid: replacement.pid + 900 };
      const chainPty = { ...replacement, id: fixture.chain, pid: replacement.pid + 901 };
      const sourceAgent: AgentSession = { ...successor, id: sourcePty.id, pid: sourcePty.pid, pinnedAccountId: undefined };
      let sourceVisibility: SourceVisibility = "running";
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
      let link = { scope: fixture.scope, paneId: first, sourceId: fixture.source, successor };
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
        sourceVisibility = "omitted";
        delete harness.__harnessPendingTerminalSuccessor;
        harness.__harnessCommittedTerminalSuccessor = link;
        releaseCommit();
      };
      if (fixture.timing === "before restore read") commit();
      else if (fixture.liveSource !== "later claim") harness.__harnessPendingTerminalSuccessor = link;

      const { sessionId, cwd, projectId, conversationId, cliSessionId } = saved.panes[0]!;
      const probe: StartupProbe = harness.__startupRecovery = {
        agentListReplied: false, agentPublished: false, probeHeld: false,
        restoreRead: false, scopedList: Boolean(listForRestore), restoreReadSource: null, firstListStarted: false,
        publicationAtFirstPanelList: null, lists: [], source: { sessionId, cwd, projectId, conversationId, cliSessionId },
        pid: replacement.pid, neighborPid: neighbor.pid, sourcePid: sourcePty.pid, chainPid: chainPty.pid,
        bareReads: 0, publishedAgents: [], attaches: [], frames: [], writes: [],
        unexpectedCalls: [], releaseProbe, commit,
      };
      const initialAgent = fixture.liveSource ? sourceAgent : successor;
      const unsubscribe = agentSessionStore.subscribe(() => {
        if (!agentSessionStore.getSnapshot().entries.some(({ session }) => session.id === initialAgent.id)) return;
        probe.agentPublished = true;
        releaseTerminalLists();
        unsubscribe();
      });
      const listAgents = ipc.agent.sessionList;
      ipc.agent.sessionList = async () => {
        const agents = await listAgents();
        probe.agentListReplied = true;
        const committed = harness.__harnessCommittedTerminalSuccessor;
        const agent = !fixture.liveSource ? successor
          : committed ? committed.successor
          : sourceVisibility === "running" ? sourceAgent : { ...sourceAgent, status: "exited" as const };
        return [...agents.filter(({ id }) => !fixture.liveSource || id !== replacement.id), agent];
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
      let watchBareReads = false;
      let nextListGate: Promise<void> | undefined;
      let releaseList: (() => void) | undefined;
      const mockPath = "/src/harness/mock-ipc.ts";
      const emit = async (event: string, payload: unknown) => {
        const { emitHarnessEvent } = await import(mockPath) as typeof import("../../src/harness/mock-ipc.ts");
        await emitHarnessEvent(event, payload);
      };
      harness.__liveSource = {
        publishAgents: async () => {
          await agentSessionStore.refreshSessions();
          probe.publishedAgents = agentSessionStore.getSnapshot().entries.map(({ session }) => session.id);
          watchBareReads = true;
        },
        claim: (sourceId) => {
          delete harness.__harnessCommittedTerminalSuccessor;
          link = sourceId === sourcePty.id ? { ...link, sourceId, successor } : {
            ...link, sourceId, successor: { ...successor, id: chainPty.id, pid: chainPty.pid },
          };
          harness.__harnessPendingTerminalSuccessor = link;
        },
        stop: async (visibility) => {
          sourceVisibility = visibility;
          await emit("terminal_event", { sessionId: sourcePty.id, sequence: 1, kind: "exit", exitCode: 0 });
        },
        // Exercise a renderer refresh listener when no pending poll is armed.
        // This event is a trigger, not evidence of a Claude binding.
        refreshPanel: (sourceId) => emit("terminal_continued", { fromSessionId: sourceId, session: neighbor }),
        commitChainFrom: (sourceId) => {
          link = { ...link, sourceId, successor: { ...successor, id: chainPty.id, pid: chainPty.pid } };
          commit();
        },
        holdNextList: () => {
          nextListGate = new Promise<void>((resolve) => { releaseList = resolve; });
        },
        releaseList: () => releaseList!(),
      };
      const withLiveRows = (rows: TerminalRows): TerminalRows => {
        if (!fixture.liveSource) return rows;
        const committed = harness.__harnessCommittedTerminalSuccessor;
        const pending = harness.__harnessPendingTerminalSuccessor;
        const visible = rows.filter(({ id }) => id !== replacement.id ||
          (committed ? committed.successor.id === id : pending?.sourceId === id));
        if (sourceVisibility !== "omitted") {
          visible.push(sourceVisibility === "running" ? sourcePty : { ...sourcePty, status: "exited", exitCode: 0 });
        }
        if (committed?.successor.id === chainPty.id) visible.push(chainPty);
        return visible;
      };
      const recordList = (sources: RestoreSource[], result: Awaited<ReturnType<RestoreList>>) => {
        const read = structuredClone({
          ...result, sources, rows: result.rows.map(({ id, pid, status }) => ({ id, pid, status })),
          delivered: false,
        });
        probe.lists.push(read);
        return read;
      };
      if (listForRestore) {
        scopedTerminal.listForRestore = async (args) => {
          if (args.scope !== fixture.scope) return listForRestore(args);
          const gate = nextListGate;
          nextListGate = undefined;
          await beforeScopedList();
          const snapshot = await listForRestore(args);
          const result = { ...snapshot, rows: withLiveRows(snapshot.rows) };
          const read = recordList(args.sources, result);
          // Delay delivery, not capture, so the reply can be stale on purpose.
          await gate;
          read.delivered = true;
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
        if (fixture.liveSource && probe.firstListStarted) probe.bareReads += 1;
        if (watchBareReads) {
          // Let the rejected renderer's bare recovery read see the commit,
          // so it reaches the layout assertions instead of timing out.
          await commitGate;
        }
        const result = withLiveRows(await listTerminals());
        const rows = !listForRestore && pending ? result.filter(({ id }) => id !== successor.id) : result;
        if (legacyPanelList) {
          recordList([], { rows, bindings: [], heldSourceIds: [], pendingSourceIds: [] }).delivered = true;
        }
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
      const syntheticPty = (id: string) => !fixture.liveSource ? undefined
        : id === sourcePty.id ? sourcePty : id === chainPty.id ? chainPty : undefined;
      const resize = ipc.terminal.resize;
      ipc.terminal.resize = async (args) => {
        if (!syntheticPty(args.sessionId)) await resize(args);
      };
      const attach = ipc.terminal.attach;
      ipc.terminal.attach = async (args) => {
        const pty = syntheticPty(args.sessionId);
        const result = pty ? { session: pty, sequence: 0, scrollback: "$ startup fixture\r\n" } : await attach(args);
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
    order, timing, liveSource, ipcPath: IPC_PATH, now: FIXED_VISUAL_NOW, scope: STARTUP_SCOPE, layout: STARTUP_LAYOUT,
    conversationId: STARTUP_CONVERSATION, cliSessionId: STARTUP_CLI,
    source: STARTUP_SOURCE, replacement: STARTUP_REPLACEMENT, chain: STARTUP_CHAIN, neighbor: STARTUP_NEIGHBOR,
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
        .toEqual(pending ? [] : [{ id: STARTUP_REPLACEMENT, pid: first.pid, status: "running" }]);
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

function startupPane(page: Page, sessionId: string) {
  return page.locator(`[data-terminal-scope="${STARTUP_SCOPE}"] .terminal-pane[data-terminal-session-id="${sessionId}"]`);
}

async function expectStartupAttach(page: Page, sessionId: string) {
  await expect(startupPane(page, sessionId)).toHaveAttribute("data-terminal-scene-complete", "true");
}

async function openLiveStartup(page: Page, initial: "pending" | "later claim" = "pending") {
  await observeStartupRecovery(page, "agent store first", "after first pending list", initial);
  await openVisualState(page, "workspace-tabs-dark", "flags=projectTree&ghostty=off&panes=1");
  await expectStartupAttach(page, STARTUP_SOURCE);
  await expectStartupAttach(page, STARTUP_NEIGHBOR);
  const first = await startupSnapshot(page);
  expect(first.publicationAtFirstPanelList).toBe(true);
  expectPendingSource(first.lists[0], first.source, "running", first.sourcePid, initial === "pending");
  expect(first.frames).toEqual([startupFrame(STARTUP_SOURCE)]);
  expectStartupWrites(first.writes, [STARTUP_SOURCE]);
  expect(first.unexpectedCalls).toEqual([]);
  return first;
}

function expectPendingSource(
  read: StartupListObservation | undefined, source: RestoreSource, visibility: SourceVisibility, pid: number, pending = true,
) {
  expect(read, "scoped source snapshot").toMatchObject({
    delivered: true,
    sources: [source],
    bindings: [],
    heldSourceIds: pending ? [source.sessionId] : [],
    pendingSourceIds: pending ? [source.sessionId] : [],
  });
  expect(read!.rows.filter(({ id }) => id === source.sessionId)).toEqual(
    visibility === "omitted" ? [] : [{ id: source.sessionId, pid, status: visibility }],
  );
  const successor = source.sessionId === STARTUP_REPLACEMENT ? STARTUP_CHAIN : STARTUP_REPLACEMENT;
  expect(read!.rows.some(({ id }) => id === successor), "uncommitted successor is hidden").toBe(false);
}

function expectStartupBinding(
  read: StartupListObservation | undefined, source: RestoreSource, sessionId: string, pid: number, delivered = true,
) {
  expect.soft(read, `scoped binding from ${source.sessionId} to ${sessionId}`).toMatchObject({
    delivered,
    sources: [source],
    rows: expect.arrayContaining([{ id: sessionId, pid, status: "running" }]),
    bindings: [{ sourceSessionId: source.sessionId, sessionId, cliSessionId: STARTUP_CLI }],
    heldSourceIds: [],
    pendingSourceIds: [],
  });
  expect.soft(read?.rows.some(({ id }) => id === source.sessionId), "committed source is suppressed").toBe(false);
}

async function commitStartupBinding(page: Page, sessionId = STARTUP_REPLACEMENT) {
  await page.evaluate(() => (window as unknown as StartupWindow).__startupRecovery.commit());
  await expectStartupAttach(page, sessionId);
  return startupSnapshot(page);
}

function expectLiveStartupRecovery(final: Awaited<ReturnType<typeof startupSnapshot>>, phases: string[]) {
  expect.soft(final.frames, "every nonempty layout keeps the same two leaves in order").toEqual(phases.map(startupFrame));
  expectStartupWrites(final.writes, phases);
  const livePids = new Map([
    [STARTUP_SOURCE, final.sourcePid], [STARTUP_REPLACEMENT, final.pid],
    [STARTUP_CHAIN, final.chainPid], [STARTUP_NEIGHBOR, final.neighborPid],
  ]);
  const expected = [...phases, STARTUP_NEIGHBOR].map((sessionId) => ({ sessionId, pid: livePids.get(sessionId) }));
  expect.soft(final.attaches, "each pane attaches to its original simulated PTY").toEqual(expect.arrayContaining(expected));
  expect.soft(final.attaches.every((row) => expected.some(({ sessionId, pid }) =>
    row.sessionId === sessionId && row.pid === pid)), "no foreign session or PID is attached").toBe(true);
  expect(final.unexpectedCalls, "no Open, Resume or replay").toEqual([]);
}

for (const publishAgents of [false, true]) {
  test(`a live Claude source rebinds in place ${publishAgents ? "after an agent-store refresh" : "without an agent-store refresh"}`, async ({ page }) => {
    const first = await openLiveStartup(page);
    if (publishAgents) {
      await page.evaluate(() => (window as unknown as StartupWindow).__liveSource.publishAgents());
      const published = await startupSnapshot(page);
      expect(published.publishedAgents).toContain(STARTUP_SOURCE);
      expect(published.publishedAgents).not.toContain(STARTUP_REPLACEMENT);
      // Wait for a read after publication, not a timer delay. A bare read is
      // allowed to reach the assertions, but cannot prove a committed binding.
      await page.waitForFunction(({ reads, bare }) => {
        const probe = (window as unknown as StartupWindow).__startupRecovery;
        return probe.lists.slice(reads).some(({ delivered }) => delivered) || probe.bareReads > bare;
      }, { reads: published.lists.length, bare: first.bareReads });
    }
    const final = await commitStartupBinding(page);
    expectStartupBinding(final.lists.find(({ bindings }) => bindings.length > 0), first.source, STARTUP_REPLACEMENT, first.pid);
    expectLiveStartupRecovery(final, [STARTUP_SOURCE, STARTUP_REPLACEMENT]);
  });
}

async function stopPendingStartupSource(page: Page, visibility: "exited" | "omitted") {
  const index = await page.evaluate(async (visibility) => {
    const { __startupRecovery, __liveSource } = window as unknown as StartupWindow;
    const index = __startupRecovery.lists.length;
    await __liveSource.stop(visibility);
    return index;
  }, visibility);
  await page.waitForFunction(({ index, visibility }) => {
    const probe = (window as unknown as StartupWindow).__startupRecovery;
    return probe.lists.slice(index).some((read) => {
      const row = read.rows.find(({ id }) => id === probe.source.sessionId);
      return read.delivered && (visibility === "omitted" ? !row : row?.status === "exited");
    });
  }, { index, visibility });
  const stopped = await startupSnapshot(page);
  const read = stopped.lists.slice(index).find(({ rows }) => visibility === "omitted"
    ? !rows.some(({ id }) => id === STARTUP_SOURCE)
    : rows.some(({ id, status }) => id === STARTUP_SOURCE && status === "exited"));
  expectPendingSource(read, stopped.source, visibility, stopped.sourcePid);
  expectLiveStartupRecovery(stopped, [STARTUP_SOURCE]);
}

for (const visibility of ["exited", "omitted"] as const) {
  test(`a stopped Claude source stays in its split while it is ${visibility === "exited" ? "listed as exited" : "omitted from IPC"}`, async ({ page }) => {
    const first = await openLiveStartup(page);
    await stopPendingStartupSource(page, visibility);
    const final = await commitStartupBinding(page);
    expectStartupBinding(final.lists.find(({ bindings }) => bindings.length > 0), first.source, STARTUP_REPLACEMENT, first.pid);
    expectLiveStartupRecovery(final, [STARTUP_SOURCE, STARTUP_REPLACEMENT]);
  });
}

async function admitStartupClaim(page: Page, source: RestoreSource, pid: number) {
  const marker = await page.evaluate(async (sourceId) => {
    const { __startupRecovery, __liveSource } = window as unknown as StartupWindow;
    const marker = { index: __startupRecovery.lists.length, bare: __startupRecovery.bareReads };
    __liveSource.claim(sourceId);
    await __liveSource.refreshPanel(sourceId);
    return marker;
  }, source.sessionId);
  await page.waitForFunction(({ index, bare }) => {
    const probe = (window as unknown as StartupWindow).__startupRecovery;
    return probe.lists.slice(index).some(({ delivered }) => delivered) || probe.bareReads > bare;
  }, marker);
  const claimed = await startupSnapshot(page);
  expectPendingSource(claimed.lists[marker.index], source, "running", pid);
  return claimed;
}

test("an earlier no-hold read does not lose a later Claude claim on the live source", async ({ page }) => {
  const first = await openLiveStartup(page, "later claim");
  const claimed = await admitStartupClaim(page, first.source, first.sourcePid);
  expectLiveStartupRecovery(claimed, [STARTUP_SOURCE]);
  const final = await commitStartupBinding(page);
  expectStartupBinding(final.lists.find(({ bindings }) => bindings.length > 0), first.source, STARTUP_REPLACEMENT, first.pid);
  expectLiveStartupRecovery(final, [STARTUP_SOURCE, STARTUP_REPLACEMENT]);
});

test("a recovered Claude successor can itself be replaced in the original leaf", async ({ page }) => {
  const first = await openLiveStartup(page);
  const recovered = await commitStartupBinding(page);
  expectStartupBinding(recovered.lists.find(({ bindings }) => bindings.length > 0), first.source, STARTUP_REPLACEMENT, first.pid);
  expectLiveStartupRecovery(recovered, [STARTUP_SOURCE, STARTUP_REPLACEMENT]);
  await page.evaluate(() => (window as unknown as StartupWindow).__liveSource.publishAgents());
  const published = await startupSnapshot(page);
  expect(published.publishedAgents).toContain(STARTUP_REPLACEMENT);
  const source = { ...first.source, sessionId: STARTUP_REPLACEMENT };
  await admitStartupClaim(page, source, first.pid);
  const final = await commitStartupBinding(page, STARTUP_CHAIN);
  expectStartupBinding(final.lists.find(({ bindings }) => bindings.some(({ sessionId }) => sessionId === STARTUP_CHAIN)),
    source, STARTUP_CHAIN, first.chainPid);
  expectLiveStartupRecovery(final, [STARTUP_SOURCE, STARTUP_REPLACEMENT, STARTUP_CHAIN]);
});

test("a stale scoped Claude binding does not recreate a pane closed before delivery", async ({ page }) => {
  const first = await openLiveStartup(page);
  await stopPendingStartupSource(page, "exited");
  await page.evaluate(() => {
    const { __startupRecovery, __liveSource } = window as unknown as StartupWindow;
    __liveSource.holdNextList();
    __startupRecovery.commit();
  });
  await page.waitForFunction(() => (window as unknown as StartupWindow).__startupRecovery.lists.some(({ delivered }) => !delivered));
  const captured = await startupSnapshot(page);
  expectStartupBinding(captured.lists.find(({ delivered }) => !delivered), first.source, STARTUP_REPLACEMENT, first.pid, false);
  await startupPane(page, STARTUP_SOURCE).locator(".terminal-exit-card").getByRole("button", { name: "Close pane", exact: true }).click();
  await expect(startupPane(page, STARTUP_SOURCE)).toHaveCount(0);
  const closed = await startupSnapshot(page);
  expect(closed.frames).toEqual([startupFrame(STARTUP_SOURCE), { panes: [STARTUP_NEIGHBOR], split: null }]);
  const closeWrite = closed.writes.findIndex(({ panes }) => panes.length === 1);
  expect(closeWrite).toBeGreaterThan(0);
  expectStartupWrites(closed.writes.slice(0, closeWrite), [STARTUP_SOURCE]);
  for (const { layout, panes } of closed.writes.slice(closeWrite)) {
    expect(layout).toEqual({
      ...STARTUP_LAYOUT, activeLeafId: "startup-neighbor-pane",
      tabs: [{ tabId: "startup-tab", root: { type: "leaf", leafId: "startup-neighbor-pane" } }],
    });
    expect(panes).toMatchObject([{ paneId: "startup-neighbor-pane", sessionId: STARTUP_NEIGHBOR }]);
  }
  await page.evaluate(() => (window as unknown as StartupWindow).__liveSource.releaseList());
  const final = await startupSnapshot(page);
  expectStartupBinding(final.lists.find(({ bindings }) => bindings.length > 0), first.source, STARTUP_REPLACEMENT, first.pid);
  expect(final.frames).toEqual(closed.frames);
  expect(final.writes).toEqual(closed.writes);
  expect(final.attaches).toEqual(closed.attaches);
  expect(final.unexpectedCalls, "no Open, Resume or replay after close").toEqual([]);
});

test("a newer Claude rebind wins over an older scoped reply", async ({ page }) => {
  const first = await openLiveStartup(page);
  await page.evaluate(() => {
    const { __startupRecovery, __liveSource } = window as unknown as StartupWindow;
    __liveSource.holdNextList();
    __startupRecovery.commit();
  });
  await page.waitForFunction(() => (window as unknown as StartupWindow).__startupRecovery.lists.some(({ delivered }) => !delivered));
  const captured = await startupSnapshot(page);
  expectStartupBinding(captured.lists.find(({ delivered }) => !delivered), first.source, STARTUP_REPLACEMENT, first.pid, false);
  await page.evaluate(async () => {
    const { __startupRecovery, __liveSource } = window as unknown as StartupWindow;
    __liveSource.commitChainFrom(__startupRecovery.source.sessionId);
    await __liveSource.refreshPanel(__startupRecovery.source.sessionId);
  });
  await expectStartupAttach(page, STARTUP_CHAIN);
  await page.evaluate(() => (window as unknown as StartupWindow).__liveSource.releaseList());
  const final = await startupSnapshot(page);
  expectStartupBinding(final.lists.find(({ bindings }) => bindings.some(({ sessionId }) => sessionId === STARTUP_CHAIN)),
    first.source, STARTUP_CHAIN, first.chainPid);
  expectLiveStartupRecovery(final, [STARTUP_SOURCE, STARTUP_CHAIN]);
});

test("a scoped Claude reply cannot publish after leaving its panel", async ({ page }) => {
  const first = await openLiveStartup(page);
  await page.evaluate(() => {
    const { __startupRecovery, __liveSource } = window as unknown as StartupWindow;
    __liveSource.holdNextList();
    __startupRecovery.commit();
  });
  await page.waitForFunction(() => (window as unknown as StartupWindow).__startupRecovery.lists.some(({ delivered }) => !delivered));
  const captured = await startupSnapshot(page);
  expectStartupBinding(captured.lists.find(({ delivered }) => !delivered), first.source, STARTUP_REPLACEMENT, first.pid, false);
  // Switching chats retains terminal panels. The browser surface actually
  // unmounts them, so the old scope must not publish when its read returns.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill("browser");
  await page.locator('[id="halv-command-option-workspace.browser"]').click();
  await expect(page.locator(`[data-terminal-scope="${STARTUP_SCOPE}"]`)).toHaveCount(0);
  const left = await startupSnapshot(page);
  await page.evaluate(() => (window as unknown as StartupWindow).__liveSource.releaseList());
  const final = await startupSnapshot(page);
  expect(final.writes).toEqual(left.writes);
  expect(final.frames).toEqual(left.frames);
  expect(final.attaches.filter(({ sessionId }) => sessionId === STARTUP_REPLACEMENT)).toEqual([]);
  expect(final.unexpectedCalls).toEqual([]);
});
