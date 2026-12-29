import { expect, test, type Page } from "@playwright/test";
import type { WalletStaleSession } from "../../src/accountWallet.ts";
import type { AgentSession } from "../../src/agentSessions.ts";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc.ts";
import type { ConversationSummary, TerminalSession } from "../../src/types.ts";
import { openWorkspaceTabs, stripTab, tabBody } from "./workspaceTabsProbe";

// Plan mode opened this terminal read-only. After Plan mode, a browser
// annotation replaces it. The send also opens the chat view again, so the
// terminal panel mounts while the old terminal stops and the new one starts.
const CONVERSATION = "audit-live-90";
const OLD = "plan-pane-session";
const TITLE = "Plan the queue refactor";
const CLI = "plan-cli-session";
const PANE = "plan-pane";
const NOW = "2026-01-01T00:00:00.000Z";
const CWD = "/Users/auditor/Projects/halv";

type Launch = { resumeCliSessionId?: string; previousSessionId?: string; permissionMode?: string };
type ProbeWindow = HarnessTerminalRestartWindow & {
  __harnessTerminalLaunches?: Launch[];
  __harnessTerminalWriteFault?: string;
  __harnessRestartBlocker?: string;
  __harnessPinnedPermission?: string;
  __harnessTerminalWrites?: { sessionId: string; data: string }[];
  __harnessCloseTimeout?: { closeMs: number; exit: Promise<void> };
  __endCli?: () => void;
};

const AGENTS = [
  { agentKind: "claude", laneKind: "claudeSubscription", backend: "claude_session" },
  { agentKind: "codex", laneKind: "codexChatGpt", backend: "codex_session" },
] as const;

async function openPlanTerminal(
  page: Page,
  { agentKind, laneKind, backend }: (typeof AGENTS)[number],
  cliSessionId: string | null = CLI,
  stale?: WalletStaleSession,
) {
  const agent: AgentSession = {
    id: OLD, agentKind, laneKind, mode: "terminal_embedded", projectId: 1,
    conversationId: CONVERSATION, conversationTitle: TITLE, cwd: CWD, pid: 4242,
    status: "running", cliSessionId, createdAt: NOW, lastActiveAt: NOW, planReadOnly: true,
  };
  const conversation: ConversationSummary = {
    id: CONVERSATION, title: TITLE, titleSource: "manual", mode: "agent", model: "claude-opus-4-8",
    agentBackend: backend, agentMode: true, workflowMode: "default", approvalPolicyOverride: "full_access",
    projectId: 1, projectName: "Halv Desktop", projectRootPath: CWD, projectTrustLevel: "trusted",
    workspaceId: "primary-1", messageCount: 0, draft: "", draftOnly: false, pinned: false,
    createdAt: NOW, updatedAt: NOW,
  };
  const terminal = {
    id: OLD, title: "Plan terminal", projectId: 1, conversationId: CONVERSATION, projectName: "Halv Desktop",
    cwd: CWD, shell: "/bin/zsh", pid: 4242, executionProfile: "full_access", agentKind, status: "running",
    cols: 100, rows: 30, startedAt: NOW,
  } as TerminalSession;
  await page.addInitScript(({ agent, conversation, terminal, stale, paneId, now }) => {
    const layout = {
      version: 1, activeTabId: "plan-tab", activeLeafId: paneId,
      tabs: [{ tabId: "plan-tab", root: { type: "leaf", leafId: paneId } }],
    };
    const scope = `halv.terminal-layout.v1:conversation:${conversation.id}`;
    localStorage.setItem(scope, JSON.stringify(layout));
    localStorage.setItem(`ux-audit.terminal-restore:${scope}`, JSON.stringify({
      layout, updatedAt: now,
      panes: [{
        paneId, sessionId: agent.id, cliSessionId: agent.cliSessionId, conversationId: agent.conversationId,
        projectId: 1, projectName: "Halv Desktop", cwd: agent.cwd, executionProfile: "full_access",
        agentKind: agent.agentKind, laneKind: agent.laneKind, credentialProfileId: null, customTitle: null,
        cols: 100, rows: 30, scrollback: "", updatedAt: now,
      }],
    }));
    (window as unknown as ProbeWindow).__harnessTerminalRestart = { conversation, live: { agent, terminal, stale } };
  }, { agent, conversation, terminal, stale, paneId: PANE, now: NOW });
  await openWorkspaceTabs(page, "dark", "slow=1500");
  await stripTab(page, TITLE).click();
}

const launches = (page: Page) =>
  page.evaluate(() => (window as unknown as ProbeWindow).__harnessTerminalLaunches ?? []);

async function sendAnnotation(page: Page, comment: string) {
  await page.getByLabel("Workspace and application menu").click();
  await page.getByRole("button", { name: /^Browser\b/ }).click();
  const browser = page.getByRole("region", { name: "Shared browser" });
  await browser.getByRole("button", { name: "Annotate" }).click();
  await browser.getByRole("img", { name: /^Browser preview of/ }).click();
  await browser.getByPlaceholder("What should change here?").fill(comment);
  await browser.getByRole("button", { name: "Save annotation" }).click();
  await browser.getByRole("button", { name: "Send annotations to chat" }).click();
}

const writes = (page: Page) =>
  page.evaluate(() => (window as unknown as ProbeWindow).__harnessTerminalWrites ?? []);

const pane = (page: Page) => tabBody(page, CONVERSATION).locator(".terminal-pane[data-terminal-session-id]");

/** The refused annotation waits once in the held queue under the terminal. The composer stays empty. */
async function expectAnnotationInQueue(page: Page) {
  const queued = page.getByText("Queued", { exact: true }).locator("+ span");
  await expect(queued).toHaveCount(1);
  await expect(queued).toContainText("Comment: Make it blue");
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("");
}

const notice = (page: Page) => tabBody(page, CONVERSATION).locator(".conversation-terminal-handoff-notice");

test.use({ actionTimeout: 5_000 });

for (const agent of AGENTS) {
  test(`an annotation resumes the ${agent.agentKind} Plan terminal only once while its panel mounts`, async ({ page }) => {
    await openPlanTerminal(page, agent);
    await sendAnnotation(page, "Make it blue");

    await expect.poll(async () => (await writes(page)).map(({ data }) => data).join(""), { timeout: 15_000 })
      .toContain("Comment: Make it blue");
    expect(await launches(page)).toMatchObject([
      { resumeCliSessionId: CLI, previousSessionId: OLD, permissionMode: "full_access" },
    ]);
    const [{ sessionId }] = await writes(page);
    expect(sessionId).not.toBe(OLD);
    await expect(pane(page)).toHaveCount(1);
    await expect(pane(page)).toHaveAttribute("data-terminal-session-id", sessionId);
  });
}

test("a Plan terminal that cannot resume stays open, and the annotation waits in the queue", async ({ page }) => {
  await openPlanTerminal(page, AGENTS[0], null);
  await sendAnnotation(page, "Make it blue");

  await expect(notice(page)).toContainText("Halv cannot continue this read-only terminal outside Plan mode.");
  await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
  expect(await launches(page)).toEqual([]);

  await expectAnnotationInQueue(page);
});

test("a Plan terminal stays open when the active account is signed out", async ({ page }) => {
  await openPlanTerminal(page, AGENTS[0]);
  await page.evaluate(() => {
    (window as unknown as ProbeWindow).__harnessRestartBlocker = "signedOut";
  });
  await sendAnnotation(page, "Make it blue");

  await expect(notice(page)).toContainText("The account that continues this terminal is signed out.");
  await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
  expect(await launches(page)).toEqual([]);
  await expectAnnotationInQueue(page);
});

test("a Plan terminal stays open until the user answers the account switch", async ({ page }) => {
  await openPlanTerminal(page, AGENTS[0], CLI, {
    sessionId: OLD, provider: "claude", previousAccountId: "old-account", nextAccountId: null,
  });
  await page.evaluate(() => {
    (window as unknown as ProbeWindow).__harnessRestartBlocker = "transcriptMissing";
  });
  await sendAnnotation(page, "Make it blue");

  await expect(notice(page)).toContainText("Select Restart or Keep old account in its account notice, then send again.");
  await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
  await expect(pane(page).getByRole("button", { name: "Keep old account", exact: true })).toBeVisible();
  expect(await launches(page)).toEqual([]);
  await expectAnnotationInQueue(page);
});

test("a pinned Plan terminal stays open when the saved permission changed", async ({ page }) => {
  await openPlanTerminal(page, AGENTS[0]);
  await page.evaluate(() => {
    (window as unknown as ProbeWindow).__harnessPinnedPermission = "ask";
  });
  await sendAnnotation(page, "Make it blue");

  await expect(notice(page)).toContainText("The saved permission changed after this terminal got its account");
  await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
  expect(await launches(page)).toEqual([]);
  await expectAnnotationInQueue(page);
});

test("the annotation waits in the queue when the new terminal does not take it", async ({ page }) => {
  await openPlanTerminal(page, AGENTS[0]);
  await page.evaluate(() => {
    (window as unknown as ProbeWindow).__harnessTerminalWriteFault = "The terminal is closed";
  });
  await sendAnnotation(page, "Make it blue");

  await expect(notice(page)).toContainText("The terminal is closed", { timeout: 10_000 });
  await expectAnnotationInQueue(page);
});

const INIT = "Create or improve the AGENTS.md";

/** Sends the prompt of the init command, so the old terminal stays on screen. */
async function sendInit(page: Page) {
  await page.getByRole("button", { name: "Commands", exact: true }).click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox", { name: "Search commands" }).fill("init");
  await expect(palette.getByRole("option").first()).toContainText("AGENTS.md");
  await page.keyboard.press("Enter");
}

/** The palette stays open until the send ends. */
async function sendInitAndClosePalette(page: Page) {
  await sendInit(page);
  await page.getByRole("button", { name: "Close command palette" }).click();
}

const written = async (page: Page) => (await writes(page)).map(({ data }) => data).join("");

/** Records each pane, Resume button and alert that the conversation shows from now on. */
async function watchPanes(page: Page) {
  await tabBody(page, CONVERSATION).evaluate((body) => {
    const seen = { panes: 0, resume: false, notFound: false };
    const look = () => {
      seen.panes = Math.max(seen.panes, body.querySelectorAll(".terminal-pane[data-terminal-session-id]").length);
      seen.resume ||= [...body.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Resume");
      seen.notFound ||= /was not found/.test(body.textContent ?? "");
    };
    look();
    new MutationObserver(look).observe(body, { subtree: true, childList: true, characterData: true });
    Object.assign(window, { __planPanes: seen });
  });
  return () => page.evaluate(() => (window as unknown as { __planPanes: unknown }).__planPanes);
}

/** The stop fails after one second, and the CLI ends only when the test says so. */
async function holdCli(page: Page) {
  await page.evaluate(() => {
    const probe = window as unknown as ProbeWindow;
    probe.__harnessCloseTimeout = { closeMs: 1_000, exit: new Promise((resolve) => { probe.__endCli = resolve; }) };
  });
  return () => page.evaluate(() => (window as unknown as ProbeWindow).__endCli?.());
}

for (const agent of AGENTS) {
  test(`a ${agent.agentKind} Plan terminal on screen gives its pane to the new terminal`, async ({ page }) => {
    await openPlanTerminal(page, agent);
    await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
    const seen = await watchPanes(page);
    await sendInit(page);

    await expect.poll(() => written(page), { timeout: 15_000 }).toContain(INIT);
    const [{ sessionId }] = await writes(page);
    expect(sessionId).not.toBe(OLD);
    await expect(pane(page)).toHaveCount(1);
    await expect(pane(page)).toHaveAttribute("data-terminal-session-id", sessionId);
    expect(await launches(page)).toHaveLength(1);
    expect(await seen()).toEqual({ panes: 1, resume: false, notFound: false });
  });
}

test("three sends reach the new terminal when the old CLI ends after the limit of the stop", async ({ page }) => {
  test.setTimeout(60_000);
  await openPlanTerminal(page, AGENTS[0]);
  await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
  const endCli = await holdCli(page);
  const seen = await watchPanes(page);
  await sendInitAndClosePalette(page);
  await sendAnnotation(page, "Make it blue");
  await sendInitAndClosePalette(page);
  // The stop failed before this.
  await page.waitForTimeout(1_000);
  expect(await launches(page)).toEqual([]);
  await endCli();

  await expect.poll(() => written(page), { timeout: 30_000 })
    .toMatch(new RegExp(`${INIT}[^]*Make it blue[^]*${INIT}`));
  expect(await launches(page)).toHaveLength(1);
  await expect(pane(page)).toHaveCount(1);
  await expect(pane(page)).not.toHaveAttribute("data-terminal-session-id", OLD);
  expect(await seen()).toEqual({ panes: 1, resume: false, notFound: false });
});

test("a CLI that does not end shows a notice, keeps the text, and offers Resume when it ends", async ({ page }) => {
  test.setTimeout(60_000);
  await openPlanTerminal(page, AGENTS[0]);
  await expect(pane(page)).toHaveAttribute("data-terminal-session-id", OLD);
  const endCli = await holdCli(page);
  await sendInitAndClosePalette(page);

  await expect(notice(page)).toContainText("The old session did not stop in time.", { timeout: 30_000 });
  const queued = page.getByText("Queued", { exact: true }).locator("+ span");
  await expect(queued).toHaveCount(1);
  await expect(queued).toContainText(INIT);
  expect(await launches(page)).toEqual([]);
  await expect(pane(page)).toHaveCount(1);
  await endCli();
  await expect(pane(page).getByRole("button", { name: "Resume", exact: true })).toBeEnabled({ timeout: 15_000 });
});
