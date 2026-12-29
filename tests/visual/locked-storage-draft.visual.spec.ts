import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabs, strip, tabClose } from "./workspaceTabsProbe";

// A new text conversation while SQLite refuses to create its row.

type RefusedDrafts = Window & { __refusedDrafts: number; __sentMessages: number; __endLock: () => void };

const LOCKED = "SQLite error: database is locked";

function messageBox(page: Page) {
  return page.getByRole("textbox", { name: "Message" });
}

async function newTextDraft(page: Page) {
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).click();
  await page.locator('[data-workspace-launcher] [data-launcher-item="text"]').click();
  await expect(messageBox(page)).toBeVisible();
}

async function lockDatabase(page: Page) {
  await page.evaluate(async (failure) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const probe = window as unknown as RefusedDrafts;
    const create = ipc.storage.createConversationDraft;
    const send = ipc.chat.send;
    probe.__refusedDrafts = 0;
    probe.__sentMessages = 0;
    probe.__endLock = () => {
      ipc.storage.createConversationDraft = create;
    };
    ipc.storage.createConversationDraft = async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      probe.__refusedDrafts += 1;
      throw new Error(failure);
    };
    ipc.chat.send = (request) => {
      probe.__sentMessages += 1;
      return send(request);
    };
  }, LOCKED);
}

function refusedDrafts(page: Page) {
  return page.evaluate(() => (window as unknown as RefusedDrafts).__refusedDrafts);
}

function sentMessages(page: Page) {
  return page.evaluate(() => (window as unknown as RefusedDrafts).__sentMessages);
}

async function unlockDatabase(page: Page) {
  await page.evaluate(() => (window as unknown as RefusedDrafts).__endLock());
}

function conversationDrafts(page: Page) {
  return page.evaluate(async () => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    return (await ipc.storage.listConversations()).map((row) => row.draft);
  });
}

/** The conversations that storage has with this draft. */
async function savedDrafts(page: Page, text: string) {
  return (await conversationDrafts(page)).filter((draft) => draft === text).length;
}

test("the text of a refused Send in a new conversation is saved when the lock ends", async ({ page }) => {
  await openWorkspaceTabs(page);
  await newTextDraft(page);
  await lockDatabase(page);
  await messageBox(page).pressSequentially("Keep this text", { delay: 5 });
  await messageBox(page).press("Enter");
  await expect(page.getByText(LOCKED)).toBeVisible();
  await expect(messageBox(page)).toHaveValue("Keep this text");
  await messageBox(page).press("Enter");
  await expect.poll(() => refusedDrafts(page)).toBeGreaterThan(2);
  await expect(messageBox(page)).toHaveValue("Keep this text");

  // Nobody types or clicks after this point.
  await unlockDatabase(page);
  await expect.poll(() => savedDrafts(page, "Keep this text")).toBe(1);
  await expect(activeTab(page)).toHaveText("Keep this text");
  await expect(messageBox(page)).toHaveValue("Keep this text");
  expect(await sentMessages(page)).toBe(0);

  await messageBox(page).press("Enter");
  await expect.poll(() => sentMessages(page)).toBe(1);
  await expect(messageBox(page)).toHaveValue("");
});

test("a new draft keeps its text when the user opens another tab during the lock", async ({ page }) => {
  await openWorkspaceTabs(page);
  await newTextDraft(page);
  await messageBox(page).pressSequentially("Other", { delay: 5 });
  await expect(activeTab(page)).toHaveText("Other");
  const other = strip(page).getByRole("tab", { name: "Other" });
  await newTextDraft(page);
  await lockDatabase(page);
  await messageBox(page).pressSequentially("Left alone", { delay: 5 });
  await expect(page.getByText(LOCKED)).toBeVisible();
  await other.click();
  await expect(messageBox(page)).toHaveValue("Other");

  await unlockDatabase(page);
  await expect.poll(() => savedDrafts(page, "Left alone")).toBe(1);
  // The chosen tab stays on screen, with its own text.
  await expect(activeTab(page)).toHaveText("Other");
  await expect(messageBox(page)).toHaveValue("Other");
  await strip(page).getByRole("tab", { name: "Left alone" }).click();
  await expect(messageBox(page)).toHaveValue("Left alone");
});

test("a draft closed during the lock stays in the list, without a tab", async ({ page }) => {
  await openWorkspaceTabs(page);
  await newTextDraft(page);
  await lockDatabase(page);
  await messageBox(page).pressSequentially("Closed early", { delay: 5 });
  await expect(page.getByText(LOCKED)).toBeVisible();
  const draftTab = strip(page).locator('.workspace-tab[data-draft="true"]');
  await draftTab.hover();
  await tabClose(draftTab).click();
  await unlockDatabase(page);
  await expect.poll(() => savedDrafts(page, "Closed early")).toBe(1);
  await expect(strip(page).getByRole("tab", { name: "Closed early" })).toHaveCount(0);
});

test("a new draft cleared during the lock is not created", async ({ page }) => {
  await openWorkspaceTabs(page);
  const before = await conversationDrafts(page);
  await newTextDraft(page);
  await lockDatabase(page);
  await messageBox(page).pressSequentially("Cleared", { delay: 5 });
  await expect(page.getByText(LOCKED)).toBeVisible();
  await messageBox(page).fill("");
  await unlockDatabase(page);
  await page.waitForTimeout(2500);
  expect(await conversationDrafts(page)).toEqual(before);
  await expect(messageBox(page)).toHaveValue("");
});
