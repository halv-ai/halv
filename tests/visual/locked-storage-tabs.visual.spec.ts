import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabs, strip, tabKeys } from "./workspaceTabsProbe";

// A tab change while SQLite refuses writes: the screen and the composer.

type RefusedTabWrites = Window & { __refusedTabWrites: number; __endStorageFault: () => void };

function messageBox(page: Page) {
  return page.getByRole("textbox", { name: "Message" });
}

async function startTextConversation(page: Page, text: string) {
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).click();
  await page.locator('[data-workspace-launcher] [data-launcher-item="text"]').click();
  await messageBox(page).pressSequentially(text, { delay: 5 });
  await expect(activeTab(page)).toHaveText(text);
}

/** Refuses each tab write and holds each message read, as the one storage
 *  connection of Rust does while a refused write waits. */
async function startStorageFault(page: Page, failure: string) {
  await page.evaluate(async (failure) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const probe = window as unknown as RefusedTabWrites;
    const apply = ipc.workspace.tabsApply;
    const getMessages = ipc.storage.getMessages;
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    probe.__refusedTabWrites = 0;
    probe.__endStorageFault = () => {
      ipc.workspace.tabsApply = apply;
      end();
    };
    ipc.workspace.tabsApply = async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      probe.__refusedTabWrites += 1;
      throw new Error(failure);
    };
    ipc.storage.getMessages = async (args) => {
      await ended;
      return getMessages(args);
    };
  }, failure);
}

async function refusedTabWrites(page: Page) {
  return page.evaluate(() => (window as unknown as RefusedTabWrites).__refusedTabWrites);
}

async function endStorageFault(page: Page) {
  await page.evaluate(() => (window as unknown as RefusedTabWrites).__endStorageFault());
}

/** Two drafts in one strip. The title of a draft follows its text, so the
 *  tests name a tab by its key. */
async function openTwoDrafts(page: Page) {
  await openWorkspaceTabs(page);
  await startTextConversation(page, "Second");
  await startTextConversation(page, "First");
  const [second, first] = (await tabKeys(page)).slice(-2).map((key) => key ?? "");
  return { first, second };
}

function tab(page: Page, key: string) {
  return strip(page).locator(`[data-workspace-tab-key="${key}"]`);
}

async function expectActive(page: Page, key: string, text: string) {
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", key);
  await expect(messageBox(page)).toHaveValue(text);
}

test("the chosen tab stays open with its text while the database is locked", async ({ page }) => {
  const { first, second } = await openTwoDrafts(page);
  await startStorageFault(page, "SQLite error: database is locked");

  await tab(page, second).click();
  await expect(messageBox(page)).toHaveValue("Second");
  await messageBox(page).press("End");
  await messageBox(page).pressSequentially(" and more", { delay: 5 });
  await expect.poll(() => refusedTabWrites(page)).toBeGreaterThan(1);
  await expectActive(page, second, "Second and more");

  await endStorageFault(page);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        // @ts-expect-error Served by the harness dev server.
        const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
        return Object.values((await ipc.workspace.tabsSnapshot()).activeByWorkspace);
      }),
    )
    .toContain(second);
  await tab(page, first).click();
  await expectActive(page, first, "First");
  await tab(page, second).click();
  await expectActive(page, second, "Second and more");
});

test("the composer follows a tab that goes back after a failed write", async ({ page }) => {
  const { first, second } = await openTwoDrafts(page);
  await startStorageFault(page, "SQLite error: disk I/O error");

  await tab(page, second).click();
  await expect(messageBox(page)).toHaveValue("Second");
  await expect.poll(() => refusedTabWrites(page)).toBe(1);
  await expectActive(page, first, "First");

  // The late messages of the other conversation do not take the screen.
  await endStorageFault(page);
  await page.waitForTimeout(300);
  await expectActive(page, first, "First");
  await tab(page, second).click();
  await expectActive(page, second, "Second");
});
