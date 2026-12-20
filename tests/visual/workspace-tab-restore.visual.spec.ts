import { expect, test, type Page } from "@playwright/test";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc.ts";
import { activeTab, openWorkspaceTabsWithShells, strip, treeRow } from "./workspaceTabsProbe";

// After the app reopens, an agent tab has no running session: its pane
// waits on Resume. The tab is named and drawn from its saved session, not
// as "New conversation" with the terminal icon (task #2273).

type Ipc = typeof import("../../src/ipc.ts").ipc;
type Restart = NonNullable<HarnessTerminalRestartWindow["__harnessTerminalRestart"]>;
type ProbeWindow = HarnessTerminalRestartWindow & {
  __installAgents: () => Promise<void>;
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

for (const agentKind of ["gemini", "antigravity"] as const) {
  test(`a reopened ${agentKind} tab keeps its session title and agent icon`, async ({ page }, testInfo) => {
    await reopenWithAgents(page);
    await openWorkspaceTabsWithShells(page);
    await treeRow(page, "project:2").click();
    await page.locator(`[data-workspace-launcher] [data-launcher-item="agent:${agentKind}"]`).click();
    const tabKey = (await activeTab(page).getAttribute("data-workspace-tab-key")) ?? "";
    expect(tabKey).toMatch(/^conversation:/);
    const conversationId = tabKey.slice("conversation:".length);

    // The harness database resets on reload, so the spec carries the row as
    // Rust lists it after a restart: the "+" tab's conversation title, and
    // the agent and title of its newest session (storage test).
    await page.evaluate(async ({ conversationId, restartKey, ipcPath, agentKind }) => {
      const { ipc } = await import(ipcPath) as { ipc: Ipc };
      const conversation = (await ipc.storage.listConversations()).find((item) => item.id === conversationId)!;
      const title = `${agentKind === "gemini" ? "Gemini" : "Antigravity"} 1`;
      const restart: Restart = {
        conversation: { ...conversation, title: "New conversation", agentKind, agentTitle: title },
      };
      sessionStorage.setItem(restartKey, JSON.stringify(restart));
    }, { conversationId, restartKey: RESTART_KEY, ipcPath: IPC_PATH, agentKind });

    await page.reload();
    await page.locator('main[data-workspace-tabs="ready"]').waitFor();
    const tab = strip(page).locator(`[data-workspace-tab-key="${tabKey}"]`);
    await expect(tab).toBeVisible();
    await expect(tab).toHaveAttribute("data-active", "true");
    await expect(page.getByText("Saved terminal", { exact: true })).toBeVisible();
    const title = agentKind === "gemini" ? "Gemini 1" : "Antigravity 1";
    await expect(tab).toContainText(title);
    await expect(tab).not.toContainText("New conversation");
    // A shell tab is the one with the terminal icon.
    await expect(tab).toHaveAttribute("data-tab-kind", agentKind);
    await expect(tab).not.toHaveAttribute("data-shell");
    await testInfo.attach(`reopened ${agentKind} tab`, {
      body: await page.screenshot(), contentType: "image/png",
    });
  });
}
