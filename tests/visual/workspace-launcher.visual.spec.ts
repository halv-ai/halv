import { expect, test, type Page } from "@playwright/test";
import { setTerminalDefault } from "./agentTerminalsSwitch";
import {
  activeTab,
  openWorkspaceTabs,
  openWorkspaceTabsWithShells,
  strip,
  tabKeys,
  treeRow,
} from "./workspaceTabsProbe";

// The launcher of an empty workspace (ADR 0020, #759): one click on a
// project opens its primary workspace, and an empty strip asks for an
// agent, a terminal or a text conversation. Each choice opens one tab.

function launcher(page: Page) {
  return page.locator("[data-workspace-launcher]");
}

function launcherItem(page: Page, key: string) {
  return launcher(page).locator(`[data-launcher-item="${key}"]`);
}

function treeItem(page: Page, key: string) {
  return page.locator(`[role="treeitem"][data-tree-key="${key}"]`);
}

for (const theme of ["dark", "light"] as const) {
  test(`a project click opens the launcher of its primary workspace in the ${theme} theme`, async ({ page }) => {
    await openWorkspaceTabsWithShells(page, theme);
    await treeRow(page, "project:2").click();
    await expect(treeItem(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
    await expect(treeItem(page, "project:2")).toHaveAttribute("aria-expanded", "true");
    await expect(launcher(page)).toBeVisible();
    await expect(strip(page).locator(".workspace-tab")).toHaveCount(0);
    // No composer and no draft tab: the launcher is the whole body.
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);

    const keys = await launcher(page)
      .locator("[data-launcher-item]")
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-launcher-item")));
    expect(keys.slice(-2)).toEqual(["terminal", "text"]);
    expect(keys[0]).toMatch(/^agent:/);
    await expect(launcherItem(page, "terminal")).toContainText("Terminal");
    await expect(launcherItem(page, "terminal").locator("kbd")).toHaveText("⌘T");
    await expect(launcherItem(page, keys[0]!).locator("kbd")).toHaveText("⌥⌘T");
    await expect(launcherItem(page, "text")).toContainText("Text conversation");
    // The project click moves the focus to the first choice.
    await expect(launcherItem(page, keys[0]!)).toBeFocused();
    // The project's colored initial heads the launcher.
    const avatar = launcher(page).locator(".workspace-launcher-avatar");
    await expect(avatar).toHaveCSS("width", "40px");
    await expect(avatar).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(launcher(page)).toHaveScreenshot(`workspace-launcher-${theme}.png`);
  });
}

test("the keyboard moves through the launcher, and Enter on Terminal opens a shell tab", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await expect(launcher(page)).toBeVisible();
  // The launcher takes the focus in an effect after the click. Without this
  // wait, End can reach the project tree first.
  await expect(launcher(page).locator("[data-launcher-item^='agent:']").first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(launcherItem(page, "text")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(launcherItem(page, "terminal")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(launcher(page)).toHaveCount(0);
  expect(await tabKeys(page)).toEqual([expect.stringMatching(/^shell:/)]);
  await expect(activeTab(page)).toHaveAttribute("data-active", "true");
});

test("an agent choice opens an agent tab in the workspace", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  const first = launcher(page).locator("[data-launcher-item^='agent:']").first();
  await first.click();
  await expect(launcher(page)).toHaveCount(0);
  expect(await tabKeys(page)).toEqual([expect.stringMatching(/^conversation:/)]);
  await expect(
    page.locator('.conversation-mode-surface[data-active="true"] .terminal-pane[data-terminal-session-id]'),
  ).toHaveCount(1);
});

test("Text conversation starts a chat conversation, also in Pro mode", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await launcherItem(page, "text").click();
  const draftTab = strip(page).locator('.workspace-tab[data-draft="true"]');
  await expect(draftTab).toHaveText("Text conversation");
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeFocused();
  await composer.pressSequentially("Explain the token scale", { delay: 5 });
  await expect(draftTab).toHaveCount(0);
  await expect(activeTab(page)).toHaveText("Explain the token scale");
  await expect(activeTab(page)).toHaveAttribute("data-tab-kind", "chat");
  // The close of an empty draft goes back to the launcher.
  await treeRow(page, "workspace:audit-wt-login").click();
  await page.getByRole("button", { name: "New tab" }).click();
  await page.getByRole("menuitem", { name: "Text conversation" }).click();
  await expect(strip(page).locator('.workspace-tab[data-draft="true"]')).toHaveText("Text conversation");
});

test("closing an empty text draft goes back to the launcher", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await launcherItem(page, "text").click();
  const draftTab = strip(page).locator('.workspace-tab[data-draft="true"]');
  await expect(draftTab).toBeVisible();
  // The close button shows on hover or focus (issue #128).
  await draftTab.hover();
  await draftTab.locator(".workspace-tab-close").click();
  await expect(launcher(page)).toBeVisible();
  await expect(draftTab).toHaveCount(0);
});

test("with Pro mode off, closing an empty text draft goes back to the launcher (#759)", async ({ page }) => {
  await openWorkspaceTabs(page);
  await setTerminalDefault(page, false);
  await treeRow(page, "project:2").click();
  await expect(launcher(page)).toBeVisible();
  await launcherItem(page, "text").click();
  const draftTab = strip(page).locator('.workspace-tab[data-draft="true"]');
  await expect(draftTab).toHaveText("Text conversation");
  await draftTab.hover();
  await draftTab.locator(".workspace-tab-close").click();
  await expect(launcher(page)).toBeVisible();
  await expect(draftTab).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
});

// Records the mode of each draft row the renderer creates. `failFirst`
// rejects the first creation, like a failed save.
async function recordDraftModes(page: Page, failFirst = false) {
  await page.evaluate(async (failFirst) => {
    const { ipc } = await import("/src/ipc.ts");
    const create = ipc.storage.createConversationDraft;
    const modes: string[] = [];
    (window as unknown as { __draftModes: string[] }).__draftModes = modes;
    ipc.storage.createConversationDraft = (request: Parameters<typeof create>[0]) => {
      modes.push(String(request.mode));
      if (failFirst && modes.length === 1) {
        return Promise.reject(new Error("draft save failed"));
      }
      return create(request);
    };
  }, failFirst);
}

function draftModes(page: Page) {
  return page.evaluate(() => (window as unknown as { __draftModes: string[] }).__draftModes);
}

// A strip with a terminal tab, then New task: the launcher, not the chat
// composer (#855).
async function openNewTaskInTabbedStrip(page: Page) {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await launcherItem(page, "terminal").click();
  await expect(launcher(page)).toHaveCount(0);
  await page.getByRole("button", { name: /^New task/ }).first().click();
  await expect(launcher(page)).toBeVisible();
}

// A command prefill from that launcher: an agent draft in the composer.
async function prefillModelCommand(page: Page) {
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill("model");
  await page.locator("#halv-command-option-agent\\.model").click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText("/model");
  return composer;
}

for (const how of ["button", "Cmd+N"] as const) {
  test(`New task (${how}) in a strip with tabs opens the launcher, not the chat (#855)`, async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await treeRow(page, "project:2").click();
    await launcherItem(page, "terminal").click();
    await expect(launcher(page)).toHaveCount(0);
    const tabs = await tabKeys(page);
    if (how === "button") {
      await page.getByRole("button", { name: /^New task/ }).first().click();
    } else {
      await page.keyboard.press("Meta+n");
    }
    await expect(launcher(page)).toBeVisible();
    await expect(launcher(page)).toContainText("Design System");
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
    await expect(strip(page).locator('.workspace-tab[data-draft="true"]')).toHaveCount(0);
    // The tabs of the strip stay, none of them shows.
    expect(await tabKeys(page)).toEqual(tabs);
    await expect(launcher(page).locator("[data-launcher-item^='agent:']").first()).toBeFocused();
    await expect(launcherItem(page, "terminal")).toBeVisible();
    await expect(launcherItem(page, "text")).toBeVisible();
  });
}

test("Text conversation from New task in a strip with tabs opens the chat composer (#855)", async ({ page }) => {
  await openNewTaskInTabbedStrip(page);
  await launcherItem(page, "text").click();
  await expect(launcher(page)).toHaveCount(0);
  await expect(strip(page).locator('.workspace-tab[data-draft="true"]')).toHaveText(
    "Text conversation",
  );
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
});

test("the terminal switch changes only the visible tab (#1076)", async ({ page }) => {
  const terminals = page.getByRole("switch", { name: "Agent terminals" });
  const readDefault = () =>
    page.evaluate(async () => {
      const { agentSessionProModeStore } = await import("/src/agentSessions.ts");
      return agentSessionProModeStore.getSnapshot();
    });
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  // The launcher is the choice, so the header has no switch.
  await expect(launcher(page)).toBeVisible();
  await expect(terminals).toHaveCount(0);

  // A text conversation is a chat. Its draft goes to a terminal and back.
  await recordDraftModes(page);
  await launcherItem(page, "text").click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(terminals).toHaveAttribute("aria-checked", "false");
  await terminals.click();
  await expect(terminals).toHaveAttribute("aria-checked", "true");
  await terminals.click();
  await expect(terminals).toHaveAttribute("aria-checked", "false");
  await composer.fill("First tab");
  await expect(activeTab(page)).toHaveText("First tab");
  await expect.poll(() => draftModes(page)).toEqual(["chat"]);

  // The second tab goes to a terminal. The first tab and the default stay.
  await page.getByRole("button", { name: "New tab" }).click();
  await page.getByRole("menuitem", { name: "Text conversation" }).click();
  await expect(terminals).toHaveAttribute("aria-checked", "false");
  await terminals.click();
  await composer.fill("Second tab");
  await expect(activeTab(page)).toHaveText("Second tab");
  await expect.poll(() => draftModes(page)).toEqual(["chat", "agent"]);
  await expect(terminals).toHaveAttribute("aria-checked", "true");

  const tab = (title: string) => strip(page).getByRole("tab", { name: title });
  await tab("First tab").click();
  await expect(terminals).toHaveAttribute("aria-checked", "false");
  await tab("Second tab").click();
  await expect(terminals).toHaveAttribute("aria-checked", "true");
  expect(await readDefault()).toBe(true);

  // A stored draft goes back to chat too.
  await terminals.click();
  await expect(terminals).toHaveAttribute("aria-checked", "false");
  await tab("First tab").click();
  await tab("Second tab").click();
  await expect(terminals).toHaveAttribute("aria-checked", "false");
});

test("an agent draft from the New task launcher keeps the agent mode (#759, #855)", async ({ page }) => {
  await openNewTaskInTabbedStrip(page);
  await recordDraftModes(page);
  const composer = await prefillModelCommand(page);
  await composer.fill("first");
  await expect(activeTab(page)).toHaveText("first");
  // Clearing an agent draft goes back to the launcher, as on an empty strip.
  await composer.fill("");
  await expect(launcher(page)).toBeVisible();
  const again = await prefillModelCommand(page);
  await again.fill("second");
  await expect(activeTab(page)).toHaveText("second");
  expect(await draftModes(page)).toEqual(["agent", "agent"]);
});

test("a failed save of a New task draft keeps the composer, the error and the agent mode (#759, #855)", async ({ page }) => {
  await openNewTaskInTabbedStrip(page);
  await recordDraftModes(page, true);
  // The prefill's row is the creation that fails.
  const composer = await prefillModelCommand(page);
  // The row failed to save: the composer stays with the text that failed
  // and the error, instead of going back to the launcher.
  await expect(page.getByText("draft save failed")).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText("/model");
  // The next edit saves the draft again, still as an agent draft.
  await composer.fill("first");
  await expect(activeTab(page)).toHaveText("first");
  expect(await draftModes(page)).toEqual(["agent", "agent"]);
});

for (const via of ["button", "shortcut"] as const) {
  test(`New task by ${via} after a failed draft save opens the launcher (#855)`, async ({ page }) => {
    await openNewTaskInTabbedStrip(page);
    await recordDraftModes(page, true);
    await prefillModelCommand(page);
    await expect(page.getByText("draft save failed")).toBeVisible();
    if (via === "button") {
      await page.getByRole("button", { name: /^New task/ }).first().click();
    } else {
      await page.keyboard.press("Meta+n");
    }
    await expect(launcher(page)).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
  });
}

test("clearing the text kept after a failed draft save goes back to the launcher (#855)", async ({ page }) => {
  await openNewTaskInTabbedStrip(page);
  await recordDraftModes(page, true);
  const composer = await prefillModelCommand(page);
  await expect(page.getByText("draft save failed")).toBeVisible();
  await expect(composer).toHaveText("/model");
  await composer.fill("");
  await expect(launcher(page)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
});

test("New task without a project asks for the project, never the chat (#855)", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  // Quick chat leaves the project: a chat without a project.
  await page.keyboard.press("Meta+Alt+n");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await page.keyboard.press("Meta+n");
  const choice = page.locator("[data-project-launcher]");
  await expect(choice).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
  await expect(choice.locator("[data-launcher-item^='project:']").first()).toBeFocused();
  await expect(choice.locator('[data-launcher-item="new-project"]')).toBeVisible();
  await expect(choice.locator('[data-launcher-item="text"]')).toBeVisible();
  await expect(choice).toHaveScreenshot("project-launcher-dark.png");
  // A project row opens the launcher of that project.
  await choice.locator('[data-launcher-item="project:2"]').click();
  await expect(choice).toHaveCount(0);
  await expect(launcher(page)).toBeVisible();
  await expect(launcher(page).locator("[data-launcher-item^='agent:']").first()).toBeVisible();
});

test("Text conversation from the project choice opens a chat without a project (#855)", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await page.keyboard.press("Meta+Alt+n");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  // The sidebar button of a chat without a project reads "New chat".
  await page.getByRole("button", { name: /^New (task|chat)/ }).first().click();
  const choice = page.locator("[data-project-launcher]");
  await expect(choice).toBeVisible();
  await choice.locator('[data-launcher-item="text"]').click();
  await expect(choice).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
});

test("a command prefill on the launcher opens the composer with the command", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await expect(launcher(page)).toBeVisible();
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill("model");
  await page.locator("#halv-command-option-agent\\.model").click();
  await expect(launcher(page)).toHaveCount(0);
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText("/model");
  // The draft holds text, so its tab reads like a typed draft.
  await expect(activeTab(page)).toHaveText("/model");
});

test("with Pro mode off an empty workspace shows the launcher too (#759)", async ({ page }) => {
  await openWorkspaceTabs(page);
  await setTerminalDefault(page, false);
  await treeRow(page, "project:2").click();
  await expect(launcher(page)).toBeVisible();
  await expect(strip(page).locator('.workspace-tab[data-draft="true"]')).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
  // Only Text conversation opens the chat composer.
  await launcherItem(page, "text").click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
});

test("New task on an empty strip shows the launcher, not an empty chat (#759)", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await expect(launcher(page)).toBeVisible();
  await page.getByRole("button", { name: /^New task/ }).first().click();
  await expect(launcher(page)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
});

test("closing the last tab goes back to the launcher (#759)", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await treeRow(page, "project:2").click();
  await launcherItem(page, "terminal").click();
  await expect(launcher(page)).toHaveCount(0);
  expect(await tabKeys(page)).toEqual([expect.stringMatching(/^shell:/)]);
  await activeTab(page).hover();
  await activeTab(page).locator(".workspace-tab-close").click();
  await expect(strip(page).locator(".workspace-tab")).toHaveCount(0);
  await expect(launcher(page)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
});

test("New project at the top of the sidebar opens the launcher of the new project (#759)", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  const sidebar = page.getByRole("complementary", { name: "Conversation navigation" });
  const newProject = sidebar.getByRole("button", { name: "New project", exact: true });
  await expect(newProject).toBeVisible();
  // It sits in the head of the sidebar, above the search field.
  const buttonBox = await newProject.boundingBox();
  const searchBox = await sidebar.getByRole("searchbox").or(sidebar.locator(".sidebar-search")).first().boundingBox();
  expect(buttonBox && searchBox && buttonBox.y < searchBox.y).toBe(true);
  await newProject.click();
  await expect(launcher(page)).toBeVisible();
  await expect(launcher(page)).toContainText("canned-project");
  await expect(strip(page).locator(".workspace-tab")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
});

test("the chevron collapses a project without opening it", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await expect(treeItem(page, "workspace:primary-1")).toHaveAttribute("aria-current", "page");
  await treeItem(page, "project:2").locator(":scope > .project-tree-row .project-tree-project-chevron").click();
  await expect(treeItem(page, "project:2")).toHaveAttribute("aria-expanded", "false");
  await expect(treeItem(page, "workspace:primary-1")).toHaveAttribute("aria-current", "page");
  await expect(launcher(page)).toHaveCount(0);
  // A click on the collapsed row opens it and shows its workspace.
  await treeRow(page, "project:2").click();
  await expect(treeItem(page, "project:2")).toHaveAttribute("aria-expanded", "true");
  await expect(treeItem(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
});
