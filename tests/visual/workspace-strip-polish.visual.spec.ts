import { expect, test, type Page } from "@playwright/test";
import {
  activeTab,
  openWorkspaceTabsWithShells,
  strip,
  stripTab,
  tabClose,
  tabKeys,
  tabTitles,
  terminalWrites,
} from "./workspaceTabsProbe";
import { useWebKitGtkShiftTab } from "./webkitGtkKeys";

// Stage S7 of ADR 0010 (parity polish of the strip, copied from Orca): drag
// reorder with an insertion bar, the "› N more" overflow menu (issue #128),
// the tab context menu, reopen of a closed tab, the Ctrl+Tab switcher, the
// workspace chords, the hover card and the compact agent header.

/** Opens `count` shell tabs with Cmd+T. */
async function openShells(page: Page, count: number) {
  for (let index = 0; index < count; index += 1) {
    const before = (await tabKeys(page)).length;
    await page.keyboard.press("Meta+t");
    await expect.poll(async () => (await tabKeys(page)).length).toBe(before + 1);
  }
}

async function centerOf(page: Page, title: string | RegExp) {
  const box = (await stripTab(page, title).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

async function startDrag(page: Page, title: string | RegExp) {
  const from = await centerOf(page, title);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 20, from.y, { steps: 4 });
  return from;
}

/** Moves the pointer from where it is to the close button of the tab. */
async function moveToClose(page: Page, title: string) {
  const box = (await tabClose(stripTab(page, title)).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
}

async function dragFromClose(page: Page, title: string, to: { x: number; y: number }) {
  await moveToClose(page, title);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();
}

async function clickClose(page: Page, title: string) {
  await moveToClose(page, title);
  await page.mouse.down();
  await page.mouse.up();
}

test.describe("drag reorder", () => {
  test("a drag shows the insertion bar, the drop moves the tab, and the order survives a reload", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    expect(await tabTitles(page)).toEqual(["Audit agent refactor", "Terminal 1", "Terminal 2"]);
    const active = await activeTab(page).getAttribute("data-workspace-tab-key");

    await startDrag(page, "Terminal 2");
    await expect(strip(page)).toHaveAttribute("data-tab-dragging", "true");
    await expect(page.locator(".workspace-tab-drag-ghost")).toHaveCount(1);
    const target = await centerOf(page, "Audit agent refactor");
    await page.mouse.move(target.box.x + 8, target.y, { steps: 6 });
    // The bar shows on the left edge of the first tab. The tabs stay put.
    await expect(stripTab(page, "Audit agent refactor")).toHaveAttribute("data-drop-indicator", "left");
    expect(await tabTitles(page)).toEqual(["Audit agent refactor", "Terminal 1", "Terminal 2"]);
    await page.mouse.up();

    await expect(strip(page)).not.toHaveAttribute("data-tab-dragging", "true");
    await expect(page.locator(".workspace-tab-drag-ghost")).toHaveCount(0);
    expect(await tabTitles(page)).toEqual(["Terminal 2", "Audit agent refactor", "Terminal 1"]);
    // A drag never switches tabs.
    expect(await activeTab(page).getAttribute("data-workspace-tab-key")).toBe(active);

    await page.reload();
    await page.locator('main[data-workspace-tabs="ready"]').waitFor();
    await expect.poll(() => tabTitles(page)).toEqual(["Terminal 2", "Audit agent refactor", "Terminal 1"]);
  });

  test("after a drag from a close button, the close button of the tab under the pointer works", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    const order = ["Audit agent refactor", "Terminal 1", "Terminal 2"];
    const last = await centerOf(page, "Terminal 2");
    const middle = await centerOf(page, "Terminal 1");
    const first = await centerOf(page, "Audit agent refactor");

    await page.mouse.move(last.x, last.y);
    await dragFromClose(page, "Terminal 2", middle);
    await expect(tabClose(stripTab(page, "Terminal 1"))).toHaveCSS("opacity", "1");

    // The next press on the close button does not move its tab.
    await dragFromClose(page, "Terminal 1", first);
    expect(await tabTitles(page)).toEqual(order);

    await page.mouse.move(last.x, last.y, { steps: 4 });
    await dragFromClose(page, "Terminal 2", middle);
    await clickClose(page, "Terminal 1");
    await expect.poll(() => tabTitles(page)).toEqual(["Audit agent refactor", "Terminal 2"]);
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 2");
  });

  // The WebKit of these tests moves :hover at the release, but the one of macOS does not. An event that has no
  // pointer move gives the same state: :hover is on Terminal 2, and the pointer events are on Terminal 1.
  test("the close button shows on the tab that has the pointer events, not on the tab that has :hover", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    const { x, y } = await centerOf(page, "Terminal 2");
    await page.mouse.move(x, y);
    await expect(tabClose(stripTab(page, "Terminal 2"))).toHaveCSS("pointer-events", "auto");

    await stripTab(page, "Terminal 1").dispatchEvent("pointerover");
    await expect(tabClose(stripTab(page, "Terminal 1"))).toHaveCSS("pointer-events", "auto");
    await expect(tabClose(stripTab(page, "Terminal 1"))).toHaveCSS("opacity", "1");
    await expect(tabClose(stripTab(page, "Terminal 2"))).toHaveCSS("opacity", "0");
  });

  test("after a drag moves a tab, the close button of the tab under the pointer works", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 3);
    // The drop is on the right half of Terminal 1, so that tab stays under the pointer.
    const { box, y } = await centerOf(page, "Terminal 1");
    await startDrag(page, "Terminal 3");
    await page.mouse.move(box.x + box.width * 0.6, y, { steps: 6 });
    await page.mouse.up();
    await expect
      .poll(() => tabTitles(page))
      .toEqual(["Audit agent refactor", "Terminal 1", "Terminal 3", "Terminal 2"]);
    await expect(tabClose(stripTab(page, "Terminal 1"))).toHaveCSS("opacity", "1");
    await expect(tabClose(stripTab(page, "Terminal 2"))).toHaveCSS("opacity", "0");

    await clickClose(page, "Terminal 1");
    await expect.poll(() => tabTitles(page)).toEqual(["Audit agent refactor", "Terminal 3", "Terminal 2"]);
  });

  test("a short press activates; Escape cancels a drag; a drop far from the strip changes nothing", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 1);
    // A press that moves less than 12 px is a click.
    const audit = await centerOf(page, "Audit agent refactor");
    await page.mouse.move(audit.x, audit.y);
    await page.mouse.down();
    await page.mouse.move(audit.x + 6, audit.y + 2, { steps: 3 });
    await page.mouse.up();
    await expect(activeTab(page)).toHaveText("Audit agent refactor");

    const order = await tabTitles(page);
    await startDrag(page, "Terminal 1");
    await page.mouse.move(audit.box.x + 4, audit.y, { steps: 4 });
    await expect(stripTab(page, "Audit agent refactor")).toHaveAttribute("data-drop-indicator", "left");
    await page.keyboard.press("Escape");
    await expect(page.locator(".workspace-tab-drag-ghost")).toHaveCount(0);
    await page.mouse.up();
    expect(await tabTitles(page)).toEqual(order);

    await startDrag(page, "Terminal 1");
    await page.mouse.move(audit.box.x + 4, audit.y + 300, { steps: 6 });
    await expect(strip(page).locator("[data-drop-indicator]")).toHaveCount(0);
    await page.mouse.up();
    expect(await tabTitles(page)).toEqual(order);
    await expect(activeTab(page)).toHaveText("Audit agent refactor");
  });

  for (const theme of ["dark", "light"] as const) {
    test(`the insertion bar in the ${theme} theme`, async ({ page }) => {
      await openWorkspaceTabsWithShells(page, theme);
      await openShells(page, 2);
      await startDrag(page, "Terminal 2");
      const target = await centerOf(page, "Terminal 1");
      await page.mouse.move(target.box.x + 10, target.y + 6, { steps: 6 });
      await expect(stripTab(page, "Terminal 1")).toHaveAttribute("data-drop-indicator", "left");
      // Pointer capture can leave :hover on the source or the target.
      // Pin the status slot for this screenshot of the insertion bar.
      await page.addStyleTag({ content: `
        .workspace-tab-close { visibility: hidden !important; }
        .workspace-tab .workspace-tab-status { visibility: visible !important; }
      ` });
      const header = (await page.locator("[data-app-header]").boundingBox())!;
      await expect(page).toHaveScreenshot(`workspace-strip-drag-${theme}.png`, {
        clip: { x: header.x, y: header.y, width: 900, height: header.height + 12 },
      });
      await page.mouse.up();
    });
  }
});

test.describe("overflow", () => {
  // Issue #128, direction A: each desktop tab keeps at least 132 px. The tabs that do not fit go into the "› N more" menu,
  // and the active tab always shows.
  test.use({ viewport: { width: 1000, height: 760 } });

  test("tabs that do not fit go into the more menu; the active tab always shows", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    const more = strip(page).locator("[data-workspace-tab-more]");
    await expect(more).toBeHidden();
    await openShells(page, 7);
    await expect(more).toBeVisible();
    // The new tab is active and shows.
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 7");
    await expect(activeTab(page)).toBeVisible();
    await expect(activeTab(page)).not.toHaveAttribute("data-overflow", /.*/);

    const hidden = strip(page).locator(".workspace-tab[data-overflow]");
    const hiddenCount = await hidden.count();
    expect(hiddenCount).toBeGreaterThan(0);
    await expect(more).toHaveAccessibleName(`${hiddenCount} more tabs`);
    await expect(more).toContainText(`${hiddenCount} more`);
    // No shown tab is under its floor, and the more button is a 24 px target.
    const widths = await strip(page).getByRole("tab").evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().width),
    );
    for (const width of widths) expect(width).toBeGreaterThanOrEqual(132);
    const moreBox = (await more.boundingBox())!;
    expect(moreBox.height).toBeGreaterThanOrEqual(24);

    // The menu lists the hidden tabs. A pick shows its tab.
    await more.click();
    const menu = page.getByRole("menu", { name: `${hiddenCount} more tabs` });
    await expect(menu.getByRole("menuitem")).toHaveCount(hiddenCount);
    const picked = (await menu.locator(".workspace-tab-more-title").first().innerText()).trim();
    await menu.getByRole("menuitem").first().click();
    await expect(menu).toHaveCount(0);
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText(picked);
    await expect(activeTab(page)).not.toHaveAttribute("data-overflow", /.*/);

    // Cmd+1 shows the first tab; Cmd+9 shows the last one, which comes
    // back from the menu.
    await page.keyboard.press("Meta+1");
    await expect(activeTab(page)).toHaveText("Audit agent refactor");
    await page.keyboard.press("Meta+9");
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 7");
    await expect(activeTab(page)).not.toHaveAttribute("data-overflow", /.*/);
  });

  test("the arrow keys move between the shown tabs only", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 7);
    // Mounting xterm can focus it before the app handles the last tab
    // activation in requestAnimationFrame. Let that frame run first.
    await expect(activeBodyPanes(page).first().locator(".xterm-helper-textarea")).toBeFocused();
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await activeTab(page).focus();
    const shownKeys = await strip(page)
      .locator(".workspace-tab:not([data-overflow])")
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-workspace-tab-key")));
    for (let step = 0; step < shownKeys.length; step += 1) {
      await page.keyboard.press("ArrowRight");
      const key = await page.evaluate(() =>
        document.activeElement?.getAttribute("data-workspace-tab-key"),
      );
      expect(shownKeys).toContain(key);
    }
  });

  for (const theme of ["dark", "light"] as const) {
    test(`the overflowing strip in the ${theme} theme`, async ({ page }) => {
      await openWorkspaceTabsWithShells(page, theme);
      await openShells(page, 7);
      await page.mouse.move(640, 600);
      await page.waitForTimeout(200);
      await expect(strip(page)).toHaveScreenshot(`workspace-strip-overflow-${theme}.png`);
    });
  }
});

const PARKED_SCOPE = "halv.terminal-layout.v1:conversation:audit-parked";
const PRIMARY_ROOT = "/Users/auditor/Projects/halv";

/** A saved panel for the parked conversation: one Claude pane that can
 *  resume (the same fixture as workspace-tabs.visual.spec.ts). */
async function plantParkedPanel(page: Page) {
  await page.addInitScript(
    ({ scope, root }) => {
      const layout = {
        version: 1,
        activeTabId: "parked-tab",
        activeLeafId: "pane-parked",
        tabs: [{ tabId: "parked-tab", root: { type: "leaf", leafId: "pane-parked" } }],
      };
      const now = new Date().toISOString();
      window.localStorage.setItem(scope, JSON.stringify(layout));
      window.localStorage.setItem(
        `ux-audit.terminal-restore:${scope}`,
        JSON.stringify({
          layout,
          updatedAt: now,
          panes: [
            {
              paneId: "pane-parked",
              sessionId: "parked-session",
              projectId: 1,
              conversationId: "audit-parked",
              projectName: "Halv Desktop",
              cwd: root,
              executionProfile: "full_access",
              agentKind: "claude",
              laneKind: "claudeSubscription",
              credentialProfileId: null,
              customTitle: null,
              cliSessionId: "cli-parked",
              cols: 100,
              rows: 30,
              scrollback: "$ parked\r\n",
              updatedAt: now,
            },
          ],
        }),
      );
    },
    { scope: PARKED_SCOPE, root: PRIMARY_ROOT },
  );
}

async function createRequests(page: Page) {
  return page.evaluate(
    () =>
      (window as typeof window & { __harnessTerminalCreateRequests?: Array<string | null> })
        .__harnessTerminalCreateRequests ?? [],
  );
}

function activeBodyPanes(page: Page) {
  return page.locator(
    '.conversation-mode-surface[data-active="true"] .terminal-pane[data-terminal-session-id]',
  );
}

function tabMenu(page: Page) {
  return page.getByRole("menu", { name: /^Actions for / });
}

async function openTabMenu(page: Page, title: string | RegExp) {
  await stripTab(page, title).click({ button: "right" });
  await expect(tabMenu(page)).toBeVisible();
}

test.describe("tab menu", () => {
  test("the menu lists Orca's actions in Orca's order", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    await openTabMenu(page, "Terminal 1");
    await expect(tabMenu(page).getByRole("menuitem")).toHaveText([
      /^Split terminal right/,
      /^Split terminal down/,
      "Copy path",
      /^Close tab/,
      "Close other tabs",
      "Close tabs to the right",
      "Close tabs to the left",
      /^Rename/,
    ]);
    // The first item has the focus; Escape gives it back to the tab.
    await expect(tabMenu(page).getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(tabMenu(page)).toHaveCount(0);
    await expect(stripTab(page, "Terminal 1")).toBeFocused();
    // The last tab has nothing to its right; a chat tab cannot split.
    await openTabMenu(page, "Terminal 2");
    await expect(tabMenu(page).getByRole("menuitem", { name: "Close tabs to the right" })).toBeDisabled();
    await page.mouse.click(640, 600);
    await expect(tabMenu(page)).toHaveCount(0);
  });

  for (const theme of ["dark", "light"] as const) {
    test(`the tab menu in the ${theme} theme`, async ({ page }) => {
      await openWorkspaceTabsWithShells(page, theme);
      await openShells(page, 2);
      const tab = (await stripTab(page, "Terminal 1").boundingBox())!;
      await page.mouse.click(tab.x + 40, tab.y + tab.height / 2, { button: "right" });
      await expect(tabMenu(page)).toBeVisible();
      const header = (await page.locator("[data-app-header]").boundingBox())!;
      await expect(page).toHaveScreenshot(`workspace-tab-menu-${theme}.png`, {
        clip: { x: header.x, y: header.y, width: 900, height: 420 },
      });
    });
  }

  test("Close other tabs asks once for the whole set, only because a command runs", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    const busy = (await activeBodyPanes(page).first().getAttribute("data-terminal-session-id"))!;
    await page.evaluate((sessionId) => {
      (window as typeof window & { __harnessShellBusy?: Record<string, string> }).__harnessShellBusy = {
        [sessionId]: "busy",
      };
    }, busy);
    await openTabMenu(page, "Terminal 1");
    await tabMenu(page).getByRole("menuitem", { name: "Close other tabs" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCount(1);
    await expect(dialog).toContainText("Close 2 tabs?");
    await expect(dialog).toContainText("A command is running.");
    await dialog.getByRole("button", { name: "Close tabs", exact: true }).click();
    await expect.poll(() => tabTitles(page)).toEqual(["Terminal 1"]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 1");
  });

  test("the side closes need no prompt when nothing is busy", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 3);
    await openTabMenu(page, "Terminal 2");
    await tabMenu(page).getByRole("menuitem", { name: "Close tabs to the right" }).click();
    await expect.poll(() => tabTitles(page)).toEqual(["Audit agent refactor", "Terminal 1", "Terminal 2"]);
    await openTabMenu(page, "Terminal 2");
    await tabMenu(page).getByRole("menuitem", { name: "Close tabs to the left" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(() => tabTitles(page)).toEqual(["Terminal 2"]);
  });

  test("Rename from the menu renames the conversation; Cmd+R renames the visible shell tab", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 1);
    await openTabMenu(page, "Audit agent refactor");
    await tabMenu(page).getByRole("menuitem", { name: /^Rename/ }).click();
    const input = strip(page).locator('[data-tab-rename-input="true"]');
    await expect(input).toBeFocused();
    await input.fill("Refactor the agent store");
    await page.keyboard.press("Enter");
    await expect(stripTab(page, "Refactor the agent store")).toHaveCount(1);
    // The conversation got the title, so the sidebar shows it too.
    await expect(page.locator('[role="treeitem"][data-tree-key="conversation:audit-agent-refactor"]')).toContainText(
      "Refactor the agent store",
    );

    await stripTab(page, "Terminal 1").click();
    await activeBodyPanes(page).first().locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Meta+r");
    await expect(input).toBeFocused();
    await input.fill("dev server");
    await page.keyboard.press("Enter");
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("dev server");
    // The chord never reached the shell.
    const writes = await page.evaluate(
      () =>
        ((window as typeof window & { __harnessTerminalWrites?: Array<{ data: string }> })
          .__harnessTerminalWrites ?? []).map((write) => write.data).join(""),
    );
    expect(writes).not.toContain("r");
  });

  test("Split terminal right splits the pane of the tab; Copy path copies the workspace root", async ({ page }) => {
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as typeof window & { __copied?: string[] }).__copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => void copied.push(text) },
      });
    });
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 1);
    await expect(activeBodyPanes(page)).toHaveCount(1);
    await openTabMenu(page, "Terminal 1");
    await tabMenu(page).getByRole("menuitem", { name: /^Split terminal right/ }).click();
    await expect(activeBodyPanes(page)).toHaveCount(2);

    await openTabMenu(page, "Audit agent refactor");
    await tabMenu(page).getByRole("menuitem", { name: "Copy path" }).click();
    await expect
      .poll(() => page.evaluate(() => (window as typeof window & { __copied?: string[] }).__copied))
      .toEqual([PRIMARY_ROOT]);
  });
});

test.describe("reopen closed tab", () => {
  test("Shift+Cmd+T reopens a shell tab at its place with its title", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    await strip(page).getByRole("button", { name: "New tab" }).click();
    await expect(page.getByRole("menuitem", { name: /Reopen closed tab/ })).toBeDisabled();
    await page.keyboard.press("Escape");

    await stripTab(page, "Terminal 1").dblclick();
    const input = strip(page).locator('[data-tab-rename-input="true"]');
    await input.fill("dev server");
    await page.keyboard.press("Enter");
    const closedKey = await stripTab(page, "dev server").getAttribute("data-workspace-tab-key");
    await tabClose(stripTab(page, "dev server")).click();
    await expect.poll(() => tabTitles(page)).toEqual(["Audit agent refactor", "Terminal 2"]);

    await strip(page).getByRole("button", { name: "New tab" }).click();
    await expect(page.getByRole("menuitem", { name: /Reopen closed tab/ })).toBeEnabled();
    await page.keyboard.press("Escape");

    await page.keyboard.press("Meta+Shift+T");
    await expect.poll(() => tabTitles(page)).toEqual(["Audit agent refactor", "dev server", "Terminal 2"]);
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("dev server");
    // A new shell tab with a new shell.
    expect(await activeTab(page).getAttribute("data-workspace-tab-key")).not.toBe(closedKey);
    await expect(activeBodyPanes(page)).toHaveCount(1);
    // The stack is empty now.
    await page.keyboard.press("Meta+Shift+T");
    await expect.poll(() => tabTitles(page)).toEqual(["Audit agent refactor", "dev server", "Terminal 2"]);
  });

  test("a reopened conversation tab resumes its parked agent once", async ({ page }) => {
    await plantParkedPanel(page);
    await openWorkspaceTabsWithShells(page);
    await stripTab(page, "Parked login spike").click();
    await expect.poll(async () => (await createRequests(page)).filter((id) => id === "cli-parked").length).toBe(1);
    const order = await tabTitles(page);
    await tabClose(activeTab(page)).click();
    await expect(stripTab(page, "Parked login spike")).toHaveCount(0);

    await page.keyboard.press("Meta+Shift+T");
    await expect.poll(() => tabTitles(page)).toEqual(order);
    await expect(activeTab(page)).toHaveText("Parked login spike");
    await expect.poll(async () => (await createRequests(page)).filter((id) => id === "cli-parked").length).toBe(2);
  });
});

test.describe("Ctrl+Tab and the workspace chords", () => {
  function switcher(page: Page) {
    return page.getByRole("listbox", { name: "Switch tabs" });
  }

  test("Shift+Tab moves the switcher up with the WebKitGTK key name", async ({ page }) => {
    await useWebKitGtkShiftTab(page);
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await expect(switcher(page).getByRole("option", { selected: true })).toHaveText(/Terminal 1$/);
    await page.keyboard.press("Shift+Tab");
    await expect(switcher(page).getByRole("option", { selected: true })).toHaveText(/Terminal 2$/);
    await page.keyboard.up("Control");
    await expect(switcher(page)).toHaveCount(0);
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 2");
  });

  test("a Shift+Tab shortcut that an older Linux version saved works and shows Tab", async ({ page }) => {
    await useWebKitGtkShiftTab(page);
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "platform", { get: () => "Linux x86_64" });
    });
    const saved = JSON.stringify({
      "workspace.previous_terminal_tab": "mod+shift+unidentified",
      "application.toggle_sidebar": "mod+unidentified",
    });
    await openWorkspaceTabsWithShells(page, "dark", `shortcuts=${encodeURIComponent(saved)}`);
    for (const title of ["Terminal 1", "Terminal 2"]) {
      await page.keyboard.press("Control+Shift+T");
      await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText(title);
    }

    // An open switcher still uses Shift+Tab to move up.
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(switcher(page).getByRole("option", { selected: true })).toHaveText(/Terminal 2$/);
    await page.keyboard.up("Control");
    await expect(switcher(page)).toHaveCount(0);

    // The switcher would select the oldest tab here, not the one to the left.
    await page.keyboard.press("Control+Shift+Tab");
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 1");
    await page.keyboard.press("Control+Shift+Tab");
    await expect(activeTab(page)).toHaveText("Audit agent refactor");

    await page.getByRole("searchbox", { name: "Search conversations" }).press("Control+Shift+Slash");
    const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
    await expect(
      dialog.locator('[data-shortcut-recorder="workspace.previous_terminal_tab"]'),
    ).toHaveText("Ctrl+Shift+Tab");
    await expect(
      dialog.locator('[data-shortcut-recorder="application.toggle_sidebar"]'),
    ).toHaveText("Ctrl+UNIDENTIFIED");
  });

  for (const engine of ["Chromium", "WebKitGTK"]) {
    test(`an app action on Ctrl+Shift+Tab stays out of the terminal and the composer (${engine} key name)`, async ({ page }) => {
      if (engine === "WebKitGTK") await useWebKitGtkShiftTab(page);
      const saved = JSON.stringify({ "application.settings": "ctrl+shift+tab" });
      await openWorkspaceTabsWithShells(page, "dark", `shortcuts=${encodeURIComponent(saved)}`);

      await openShells(page, 1);
      // The terminal drops the input that it gets during the replay.
      const pane = activeBodyPanes(page).first();
      await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
      await pane.locator(".xterm-helper-textarea").focus();
      await page.keyboard.press("Control+Shift+Tab");
      await page.keyboard.type("hi");
      await expect.poll(() => terminalWrites(page)).toBe("hi");
      await page.keyboard.press("Shift+Tab");
      await expect.poll(() => terminalWrites(page)).toBe("hi\u001b[Z");

      await page.getByRole("button", { name: /^(New chat|New task)$/ }).click();
      await page.locator('[data-workspace-launcher] [data-launcher-item="text"]').click();
      const composer = page.getByRole("textbox", { name: "Message" });
      const settings = page.getByRole("dialog", { name: "Settings", exact: true });
      const plan = page.getByText("Plan · read-only").first();
      for (const planOn of [false, true]) {
        if (planOn) await composer.press("Shift+Tab");
        await expect(plan).toBeVisible({ visible: planOn });
        await composer.press("Control+Shift+Tab");
        await expect(settings).toBeVisible();
        await expect(plan).toBeVisible({ visible: planOn });
        await settings.getByRole("button", { name: "Close", exact: true }).click();
        await expect(settings).toHaveCount(0);
        await expect(plan).toBeVisible({ visible: planOn });
      }
      await composer.press("Shift+Tab");
      await expect(plan).toBeHidden();
    });
  }

  test("Ctrl+Tab lists recent tabs while Ctrl is down; the release shows the selection", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 2);
    await activeBodyPanes(page).first().locator(".xterm-helper-textarea").focus();
    await page.evaluate(() => {
      (window as typeof window & { __harnessTerminalWrites?: unknown[] }).__harnessTerminalWrites = [];
    });
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await expect(switcher(page)).toBeVisible();
    await expect(switcher(page).getByRole("option")).toHaveText([/Terminal 2$/, /Terminal 1$/, "Audit agent refactor"]);
    await expect(switcher(page).getByRole("option", { selected: true })).toHaveText(/Terminal 1$/);
    await page.keyboard.press("Tab");
    await expect(switcher(page).getByRole("option", { selected: true })).toHaveText("Audit agent refactor");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(switcher(page).getByRole("option", { selected: true })).toHaveText(/Terminal 2$/);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Control");
    await expect(switcher(page)).toHaveCount(0);
    await expect(activeTab(page)).toHaveText("Audit agent refactor");
    // A quick press and release toggles back to the previous tab.
    await page.keyboard.press("Control+Tab");
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 2");
    // Escape cancels.
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await expect(switcher(page)).toHaveCount(0);
    await page.keyboard.up("Control");
    await expect(activeTab(page).locator(".workspace-tab-title")).toHaveText("Terminal 2");
    // No key reached the shell.
    const writes = await page.evaluate(
      () =>
        ((window as typeof window & { __harnessTerminalWrites?: Array<{ data: string }> })
          .__harnessTerminalWrites ?? []).map((write) => write.data).join(""),
    );
    expect(writes).toBe("");
  });

  for (const theme of ["dark", "light"] as const) {
    test(`the switcher in the ${theme} theme`, async ({ page }) => {
      await openWorkspaceTabsWithShells(page, theme);
      await openShells(page, 2);
      await page.keyboard.down("Control");
      await page.keyboard.press("Tab");
      await expect(switcher(page)).toBeVisible();
      await expect(page).toHaveScreenshot(`workspace-tab-switcher-${theme}.png`, {
        clip: { x: 340, y: 60, width: 600, height: 240 },
      });
      await page.keyboard.up("Control");
    });
  }

  test("Option+Cmd+Down and Up move through the workspaces of the tree, with a wrap", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    const tablist = strip(page).getByRole("tablist");
    const current = page.locator('[role="treeitem"][aria-current="page"][data-tree-key^="workspace:"]');
    await expect(tablist).toHaveAttribute("aria-label", "Tabs in main");
    await page.keyboard.press("Meta+Alt+ArrowDown");
    await expect(tablist).toHaveAttribute("aria-label", "Tabs in halv/login-flow");
    await page.keyboard.press("Meta+Alt+ArrowDown");
    await expect(tablist).toHaveAttribute("aria-label", "Tabs in halv/docs-refresh");
    await page.keyboard.press("Meta+Alt+ArrowUp");
    await page.keyboard.press("Meta+Alt+ArrowUp");
    await expect(current).toHaveAttribute("data-tree-key", "workspace:primary-1");
    // Up from the first workspace wraps to the last one.
    await page.keyboard.press("Meta+Alt+ArrowUp");
    await expect(current).toHaveAttribute("data-tree-key", "workspace:primary-2");
    await page.keyboard.press("Meta+Alt+ArrowDown");
    await expect(current).toHaveAttribute("data-tree-key", "workspace:primary-1");
  });
});

test.describe("hover card", () => {
  function card(page: Page) {
    return page.locator("[data-workspace-tab-hover-card]");
  }

  test("a resting pointer opens the card after 500 ms; the next tab shows at once; a press hides it", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openShells(page, 1);
    const audit = await centerOf(page, "Audit agent refactor");
    await page.mouse.move(audit.x, audit.y);
    await page.waitForTimeout(200);
    await expect(card(page)).toHaveCount(0);
    await expect(card(page)).toHaveCount(1);
    await expect(card(page).locator("[data-tab-hover-card-title]")).toHaveText("Audit agent refactor");
    await expect(card(page).locator("[data-tab-hover-card-program]")).toHaveText("Claude Code");
    await expect(card(page).locator("[data-tab-hover-card-state]")).toHaveText("Done");
    await expect(card(page).locator("[data-tab-hover-card-panes]")).toHaveText("1 pane");
    // Below the tab, aligned to its left edge.
    const box = (await card(page).boundingBox())!;
    expect(Math.abs(box.x - audit.box.x)).toBeLessThan(1);
    expect(Math.abs(box.y - (audit.box.y + audit.box.height))).toBeLessThan(1);

    // The strip is warm: the next tab shows its card at once.
    const shell = await centerOf(page, "Terminal 1");
    await page.mouse.move(shell.x, shell.y, { steps: 3 });
    await expect(card(page).locator("[data-tab-hover-card-title]")).toHaveText("Terminal 1");
    await expect(card(page).locator("[data-tab-hover-card-program]")).toHaveText(/zsh$/);

    // A press hides the card until the pointer leaves the tab.
    await page.mouse.down();
    await page.mouse.up();
    await expect(card(page)).toHaveCount(0);
    await page.waitForTimeout(700);
    await expect(card(page)).toHaveCount(0);
    await page.mouse.move(640, 600);
    await expect(card(page)).toHaveCount(0);
  });

  for (const theme of ["dark", "light"] as const) {
    test(`the hover card in the ${theme} theme`, async ({ page }) => {
      await openWorkspaceTabsWithShells(page, theme);
      const audit = await centerOf(page, "Audit agent refactor");
      await page.mouse.move(audit.x, audit.y);
      await expect(card(page)).toHaveCount(1);
      const header = (await page.locator("[data-app-header]").boundingBox())!;
      await expect(page).toHaveScreenshot(`workspace-tab-hover-${theme}.png`, {
        clip: { x: header.x, y: header.y, width: 640, height: 220 },
      });
    });
  }
});

test.describe("compact agent header", () => {
  test("a tab body has one header: the pane title bar, with no panel header above it", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    const body = page.locator('.conversation-mode-surface[data-active="true"]');
    await expect(body.locator(".terminal-pane-title")).toHaveCount(1);
    await expect(body.locator(".terminal-header")).toHaveCount(0);
    await expect(body.locator(".terminal-identity")).toHaveCount(0);
    // The pane fills the body, flush under the strip.
    const header = (await page.locator("[data-app-header]").boundingBox())!;
    const pane = (await body.locator(".terminal-pane").first().boundingBox())!;
    expect(Math.abs(pane.y - (header.y + header.height))).toBeLessThan(2);
    // A shell tab body has no panel header either.
    await openShells(page, 1);
    await expect(body.locator(".terminal-header")).toHaveCount(0);
  });

  test("the savings meter of the visible agent tab moves to the app header", async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await strip(page).getByRole("button", { name: "New tab" }).click();
    await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
    const meter = page.locator(".workspace-header-meter").getByRole("region", { name: "Session savings meter" });
    await expect(meter).toHaveCount(1);
    const height = (await page.locator("[data-app-header]").boundingBox())!.height;
    // "Details" opens as a popover: the header keeps its height.
    await page.locator(".workspace-header-meter summary").click();
    await expect(page.locator(".workspace-header-meter .agent-session-savings-explanation")).toBeVisible();
    expect((await page.locator("[data-app-header]").boundingBox())!.height).toBe(height);
    // A shell tab has no meter.
    await openShells(page, 1);
    await expect(meter).toHaveCount(0);
  });

  test("two saved panes that cannot resume by themselves show one Resume all banner", async ({ page }) => {
    await page.addInitScript(
      ({ scope, root }) => {
        const layout = {
          version: 1,
          activeTabId: "parked-tab",
          activeLeafId: "pane-a",
          tabs: [
            {
              tabId: "parked-tab",
              root: {
                type: "split",
                direction: "vertical",
                ratio: 0.5,
                first: { type: "leaf", leafId: "pane-a" },
                second: { type: "leaf", leafId: "pane-b" },
              },
            },
          ],
        };
        const now = new Date().toISOString();
        const pane = (paneId: string) => ({
          paneId,
          sessionId: `${paneId}-session`,
          projectId: 1,
          conversationId: "audit-parked",
          projectName: "Halv Desktop",
          cwd: root,
          executionProfile: "full_access",
          agentKind: "claude",
          laneKind: "claudeSubscription",
          credentialProfileId: null,
          customTitle: null,
          // No CLI session id: the panes wait for a manual resume.
          cliSessionId: null,
          cols: 100,
          rows: 30,
          scrollback: "$ parked\r\n",
          updatedAt: now,
        });
        window.localStorage.setItem(scope, JSON.stringify(layout));
        window.localStorage.setItem(
          `ux-audit.terminal-restore:${scope}`,
          JSON.stringify({ layout, updatedAt: now, panes: [pane("pane-a"), pane("pane-b")] }),
        );
      },
      { scope: PARKED_SCOPE, root: PRIMARY_ROOT },
    );
    await openWorkspaceTabsWithShells(page);
    await stripTab(page, "Parked login spike").click();
    const banner = page.locator('.conversation-mode-surface[data-active="true"] .terminal-resume-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("2 saved panes can resume.");
    await expect(banner.getByRole("button", { name: "Resume all" })).toBeEnabled();
  });

  for (const theme of ["dark", "light"] as const) {
    test(`the agent tab body in the ${theme} theme`, async ({ page }) => {
      await openWorkspaceTabsWithShells(page, theme);
      await page.mouse.move(640, 700);
      await expect(page).toHaveScreenshot(`workspace-tab-body-${theme}.png`, {
        clip: { x: 0, y: 0, width: 1280, height: 260 },
      });
    });
  }
});

test("a tab is named by its title alone, not by its close button", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await openShells(page, 1);
  const tab = activeTab(page);
  await expect(tab.locator(".workspace-tab-title")).toHaveText("Terminal 1");
  // The hover shows the close button, which then counts for a name taken
  // from the tab's content ("Terminal 1 Close tab Terminal 1").
  await tab.hover();
  await expect(tabClose(tab)).toBeVisible();
  await expect(tab).toHaveAccessibleName("Terminal 1");
  await expect(tabClose(tab)).toHaveAttribute("aria-label", "Close tab Terminal 1");
});

// WebKit answers AXPress on a tab with a click on the first native control
// inside the tab. With the close button inside, the press closed the tab.
test("a press from assistive technology opens a tab and does not close it", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await openShells(page, 2);
  const titles = await tabTitles(page);
  // The control that AXPress clicks: see actionElement() in WebKit's
  // AccessibilityNodeObject.cpp. The rule ignores visibility.
  const press = (title: string) =>
    stripTab(page, title).evaluate((tab) => {
      const control = tab.querySelector<HTMLElement>("button, select, input, [contenteditable]");
      (control ?? (tab as HTMLElement)).click();
    });
  for (const title of ["Audit agent refactor", "Terminal 1"]) {
    await expect(stripTab(page, title)).toHaveAttribute("aria-selected", "false");
    await press(title);
    await expect(stripTab(page, title)).toHaveAttribute("aria-selected", "true");
    expect(await tabTitles(page)).toEqual(titles);
  }
  // The close button keeps its own name and its own press.
  const close = strip(page).getByRole("button", { name: "Close tab Terminal 1", exact: true });
  await close.evaluate((button) => (button as HTMLElement).click());
  await expect.poll(() => tabTitles(page)).toEqual(titles.filter((title) => title !== "Terminal 1"));
});
