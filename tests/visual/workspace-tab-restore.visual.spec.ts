import { expect, test, type Page } from "@playwright/test";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc.ts";
import { activeTab, openWorkspaceTabsWithShells, strip, tabTitles, treeRow } from "./workspaceTabsProbe";

// After the app reopens, an agent tab is named and drawn from its saved
// session, not as "New conversation" with the terminal icon (task #2273).
// Gemini and Antigravity panes resume that session on their own (#355), so
// the tab keeps the title through the resume too.

type Ipc = typeof import("../../src/ipc.ts").ipc;
type Restart = NonNullable<HarnessTerminalRestartWindow["__harnessTerminalRestart"]>;
type ProbeWindow = HarnessTerminalRestartWindow & {
  __installAgents: () => Promise<void>;
  __harnessTerminalCreateRequests?: Array<string | null>;
};
type SavedTerminalPanel = {
  panes?: { conversationId?: string | null; cliSessionId?: string | null; defaultTitle?: string | null }[];
};

const RESTART_KEY = "tab-restore-test:restart";
const IPC_PATH = "/src/ipc.ts";

async function reopenWithAgents(page: Page) {
  await page.addInitScript(({ restartKey, ipcPath }) => {
    const probe = window as unknown as ProbeWindow;
    const saved = sessionStorage.getItem(restartKey);
    if (saved) probe.__harnessTerminalRestart = JSON.parse(saved) as Restart;
    probe.__installAgents = async () => {
      const { ipc } = await import(ipcPath) as { ipc: Ipc };
      // The fixture Mac has no Gemini or Antigravity CLI. These two have no
      // chat backend, so only the saved session can name their tab.
      const sessionProbe = ipc.agent.sessionProbe;
      ipc.agent.sessionProbe = async () => ({
        ...(await sessionProbe()),
        gemini: { found: true, version: "0.20.0" },
        antigravity: { found: true, version: "1.0.0" },
      });
      const laneOptions = ipc.agent.sessionLaneOptions;
      ipc.agent.sessionLaneOptions = async () => [
        ...(await laneOptions()),
        ...(["gemini", "antigravity"] as const).map((agentKind) => ({
          agentKind,
          lanes: [{ kind: "custom" as const, loggedIn: true, credentialProfiles: [] }],
        })),
      ];
    };
  }, { restartKey: RESTART_KEY, ipcPath: IPC_PATH });
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({ response, body: body.replace(install, `${install}\n  await window.__installAgents();`) });
  });
}

async function restartAgentTab(
  page: Page,
  conversationId: string,
  agentKind: "antigravity" | "gemini",
  withoutId: boolean,
) {
  // The harness database resets on reload, so the spec carries the row as
  // Rust lists it after a restart: the "+" tab's conversation title, and
  // the agent and title of its newest session (storage test).
  const title = agentKind === "gemini" ? "Gemini 1" : "Antigravity 1";
  await page.waitForFunction((conversationId) => Object.keys(localStorage).some((key) => {
    if (!key.startsWith("ux-audit.terminal-restore:")) return false;
    const panel = JSON.parse(localStorage.getItem(key) ?? "null") as SavedTerminalPanel | null;
    return panel?.panes?.some((pane) => pane.conversationId === conversationId && pane.cliSessionId);
  }), conversationId);
  const cliSessionId = await page.evaluate(async ({ conversationId, restartKey, ipcPath, agentKind, title, withoutId }) => {
    const { ipc } = await import(ipcPath) as { ipc: Ipc };
    const conversation = (await ipc.storage.listConversations()).find((item) => item.id === conversationId)!;
    const restart: Restart = {
      conversation: {
        ...conversation,
        title: conversation.titleSource === "manual" ? conversation.title : "New conversation",
        agentKind,
        agentTitle: title,
      },
    };
    sessionStorage.setItem(restartKey, JSON.stringify(restart));
    let resumed: string | null = null;
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("ux-audit.terminal-restore:")) continue;
      const panel = JSON.parse(localStorage.getItem(key) ?? "null") as SavedTerminalPanel | null;
      const pane = panel?.panes?.find((item) => item.conversationId === conversationId);
      if (!pane) continue;
      pane.defaultTitle = title;
      resumed = pane.cliSessionId ?? null;
      if (withoutId) pane.cliSessionId = null;
      localStorage.setItem(key, JSON.stringify(panel));
    }
    return resumed;
  }, { conversationId, restartKey: RESTART_KEY, ipcPath: IPC_PATH, agentKind, title, withoutId });
  expect(cliSessionId).toBeTruthy();

  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  return { title, cliSessionId };
}

// Antigravity saves the conversation id when its CLI supports the session
// title command (#363). An older CLI, or Windows, saves none, and the pane
// then keeps the manual choice instead of starting a new conversation (#358).
const CASES = [
  { agentKind: "gemini", withoutId: false },
  { agentKind: "antigravity", withoutId: false },
  { agentKind: "antigravity", withoutId: true },
] as const;

for (const { agentKind, withoutId } of CASES) {
  const name = withoutId
    ? `a reopened ${agentKind} tab saved without a conversation id keeps its title and icon, and waits on Start fresh`
    : `a reopened ${agentKind} tab keeps its session title and agent icon`;
  test(name, async ({ page }, testInfo) => {
    await reopenWithAgents(page);
    await openWorkspaceTabsWithShells(page);
    await treeRow(page, "project:2").click();
    await page.locator(`[data-workspace-launcher] [data-launcher-item="agent:${agentKind}"]`).click();
    const tabKey = (await activeTab(page).getAttribute("data-workspace-tab-key")) ?? "";
    expect(tabKey).toMatch(/^conversation:/);
    const conversationId = tabKey.slice("conversation:".length);

    const { title, cliSessionId } = await restartAgentTab(page, conversationId, agentKind, withoutId);
    const tab = strip(page).locator(`[data-workspace-tab-key="${tabKey}"]`);
    await expect(tab).toBeVisible();
    await expect(tab).toHaveAttribute("data-active", "true");
    if (withoutId) {
      // Without an id the pane cannot resume, so it shows the saved terminal
      // card and launches nothing.
      await expect(page.getByText("Saved terminal", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Resume", exact: true }).click();
      await expect(
        page.getByText(/cannot tell which Antigravity conversation this terminal had/).first(),
      ).toBeVisible();
      expect(
        await page.evaluate(() => (window as unknown as ProbeWindow).__harnessTerminalCreateRequests ?? []),
      ).not.toContain(cliSessionId);
      await expect(page.getByRole("button", { name: "Start fresh", exact: true })).toBeVisible();
    } else {
      // The pane resumes the saved CLI session instead of waiting on Resume.
      await page.waitForFunction(
        (id) => (window as unknown as ProbeWindow).__harnessTerminalCreateRequests?.includes(id) ?? false,
        cliSessionId,
      );
      await expect(page.getByText("Saved terminal", { exact: true })).toHaveCount(0);
    }
    await expect(tab).toContainText(title);
    await expect(tab).not.toContainText("New conversation");
    // A shell tab is the one with the terminal icon.
    await expect(tab).toHaveAttribute("data-tab-kind", agentKind);
    await expect(tab).not.toHaveAttribute("data-shell");
    await testInfo.attach(`reopened ${agentKind} tab${withoutId ? " without id" : ""}`, {
      body: await page.screenshot(), contentType: "image/png",
    });
  });
}

for (const restart of [false, true]) {
  test(`a renamed Antigravity tab reserves its visible title ${restart ? "after restart without a CLI id" : "while running"}`, async ({ page }, testInfo) => {
    await reopenWithAgents(page);
    await openWorkspaceTabsWithShells(page);
    await treeRow(page, "project:2").click();
    await page.locator('[data-workspace-launcher] [data-launcher-item="agent:antigravity"]').click();
    await expect(activeTab(page)).toContainText("Antigravity 1");
    const key = (await activeTab(page).getAttribute("data-workspace-tab-key")) ?? "";
    expect(key).toMatch(/^conversation:/);
    await activeTab(page).locator(".workspace-tab-title").dblclick();
    const input = strip(page).locator("[data-tab-rename-input]");
    await input.fill("Antigravity 2");
    await input.press("Enter");
    await expect(activeTab(page)).toContainText("Antigravity 2");

    if (restart) {
      await restartAgentTab(page, key.slice("conversation:".length), "antigravity", true);
      await expect(page.getByText("Saved terminal", { exact: true })).toBeVisible();
      await expect(activeTab(page)).toContainText("Antigravity 2");
    }

    await strip(page).getByRole("button", { name: "New tab" }).click();
    await page.getByRole("menuitem", { name: /Antigravity/ }).first().click();
    await expect.poll(() => tabTitles(page)).toEqual(["Antigravity 2", "Antigravity 3"]);
    await testInfo.attach("renamed Antigravity tab", { body: await page.screenshot(), contentType: "image/png" });
  });
}
