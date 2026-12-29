import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabsWithShells, strip, tabClose, tabKeys } from "./workspaceTabsProbe";

// A new terminal tab while SQLite is locked: Rust refuses a shell for a tab
// that it did not store yet.

type OpenRequest = { shellTabId: string };
type LockedWindow = Window & {
  __harnessTerminalOpenRequests?: OpenRequest[];
  __openCalls: number;
  __endLock: () => void;
};

/** Holds each tab write until the lock ends. With `failure`, the write is
 *  then refused, as after the busy timeout of SQLite. */
async function lockTabWrites(page: Page, failure: string | null = null) {
  await page.evaluate(async (failure) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const probe = window as unknown as LockedWindow;
    const apply = ipc.workspace.tabsApply;
    const open = ipc.terminal.open;
    const ended = new Promise<void>((resolve) => {
      probe.__endLock = resolve;
    });
    probe.__openCalls = 0;
    ipc.terminal.open = (...args) => {
      probe.__openCalls += 1;
      return open(...args);
    };
    ipc.workspace.tabsApply = async (...args) => {
      await ended;
      if (failure) {
        ipc.workspace.tabsApply = apply;
        throw new Error(failure);
      }
      return apply(...args);
    };
  }, failure);
}

async function endLock(page: Page) {
  await page.evaluate(() => (window as unknown as LockedWindow).__endLock());
}

function openCalls(page: Page) {
  return page.evaluate(() => (window as unknown as LockedWindow).__openCalls);
}

function openedShellTabs(page: Page) {
  return page.evaluate(() =>
    ((window as unknown as LockedWindow).__harnessTerminalOpenRequests ?? []).map(
      (request) => `shell:${request.shellTabId}`,
    ),
  );
}

function runningShells(page: Page) {
  return page.evaluate(async () => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    return (await ipc.terminal.list())
      .filter((session) => session.shellTabId && session.status === "running")
      .map((session) => session.id);
  });
}

function activePanes(page: Page) {
  return page.locator(
    '.conversation-mode-surface[data-active="true"] .terminal-pane[data-terminal-session-id]',
  );
}

async function newTerminalTab(page: Page) {
  const before = await tabKeys(page);
  await page.keyboard.press("Meta+t");
  let key = "";
  await expect(async () => {
    key = (await activeTab(page).getAttribute("data-workspace-tab-key", { timeout: 1_000 }))!;
    expect(key).toMatch(/^shell:/);
    expect(before).not.toContain(key);
  }).toPass();
  return key;
}

async function closeActiveTab(page: Page, key: string) {
  // The close button shows on hover.
  await activeTab(page).hover();
  await tabClose(activeTab(page)).click();
  await expect.poll(() => tabKeys(page)).not.toContain(key);
}

async function openTextConversation(page: Page, text: string) {
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).click();
  await page.locator('[data-workspace-launcher] [data-launcher-item="text"]').click();
  const box = page.getByRole("textbox", { name: "Message" });
  await expect(box).toBeVisible();
  if (text) {
    await box.pressSequentially(text, { delay: 5 });
    await expect(activeTab(page)).toHaveText(text);
  }
}

for (const { name, text } of [
  { name: "an empty message field", text: "" },
  { name: "text in the message field", text: "Keep this text" },
]) {
  test(`with ${name}, a terminal opens after the lock ends`, async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    await openTextConversation(page, text);
    await lockTabWrites(page);

    const key = await newTerminalTab(page);
    await page.waitForTimeout(500);
    expect(await openCalls(page), "no shell before the tab is stored").toBe(0);

    await endLock(page);
    await expect(activePanes(page)).toHaveCount(1);
    expect(await openedShellTabs(page)).toEqual([key]);
    await expect(page.getByRole("alert")).toHaveCount(0);

    // A new conversation without text has no tab to go back to.
    if (!text) return;
    await strip(page).getByRole("tab", { name: text }).click();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(text);
  });
}

test("a terminal tab that the database refuses shows an error", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await openTextConversation(page, "");
  await lockTabWrites(page, "SQLite error: disk I/O error");

  const key = await newTerminalTab(page);
  await endLock(page);
  await expect(page.getByRole("alert")).toContainText("The terminal tab could not open.");
  expect(await tabKeys(page)).not.toContain(key);
  expect(await openCalls(page)).toBe(0);

  // The next terminal opens and takes the error away.
  await newTerminalTab(page);
  await expect(activePanes(page)).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("two terminals opened during the lock each get one shell", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await lockTabWrites(page);
  const first = await newTerminalTab(page);
  const second = await newTerminalTab(page);

  await endLock(page);
  await expect.poll(async () => (await openedShellTabs(page)).sort()).toEqual([first, second].sort());
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", second);
  await expect(activePanes(page)).toHaveCount(1);
  await strip(page).locator(`[data-workspace-tab-key="${first}"]`).click();
  await expect(activePanes(page)).toHaveCount(1);
  expect(await runningShells(page)).toHaveLength(2);
});

test("a terminal tab closed during the lock opens no shell and shows no error", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await lockTabWrites(page);
  const key = await newTerminalTab(page);
  await closeActiveTab(page, key);

  await endLock(page);
  await page.waitForTimeout(500);
  expect(await openCalls(page)).toBe(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a tab closed while its shell opens leaves no shell running", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await page.evaluate(async () => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const probe = window as unknown as LockedWindow;
    const open = ipc.terminal.open;
    const ended = new Promise<void>((resolve) => {
      probe.__endLock = resolve;
    });
    probe.__openCalls = 0;
    ipc.terminal.open = async (...args) => {
      probe.__openCalls += 1;
      const session = await open(...args);
      await ended;
      return session;
    };
  });
  const key = await newTerminalTab(page);
  await expect.poll(() => openCalls(page)).toBe(1);
  await closeActiveTab(page, key);

  await endLock(page);
  await expect.poll(() => runningShells(page)).toEqual([]);
});
