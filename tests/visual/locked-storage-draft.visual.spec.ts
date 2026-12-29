import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabs, strip, tabClose } from "./workspaceTabsProbe";

// A new text conversation while SQLite refuses to create its row.

type SentMessage = { model: string | null; agentBackend: string | null };
type RefusedDrafts = Window & {
  __startedDrafts: number;
  __refusedDrafts: number;
  __sentMessages: SentMessage[];
  __endLock: () => void;
};

const LOCKED = "SQLite error: database is locked";

function messageBox(page: Page) {
  return page.getByRole("textbox", { name: "Message" });
}

async function newTextDraft(page: Page) {
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).click();
  await page.locator('[data-workspace-launcher] [data-launcher-item="text"]').click();
  await expect(messageBox(page)).toBeVisible();
}

async function lockDatabase(page: Page, attemptMs = 200) {
  await page.evaluate(async ({ failure, attemptMs }) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const probe = window as unknown as RefusedDrafts;
    const create = ipc.storage.createConversationDraft;
    const send = ipc.chat.send;
    probe.__startedDrafts = 0;
    probe.__refusedDrafts = 0;
    probe.__sentMessages = [];
    probe.__endLock = () => {
      ipc.storage.createConversationDraft = create;
    };
    ipc.storage.createConversationDraft = async () => {
      probe.__startedDrafts += 1;
      await new Promise((resolve) => setTimeout(resolve, attemptMs));
      probe.__refusedDrafts += 1;
      throw new Error(failure);
    };
    ipc.chat.send = (request) => {
      probe.__sentMessages.push({ model: request.model ?? null, agentBackend: request.agentBackend ?? null });
      return send(request);
    };
  }, { failure: LOCKED, attemptMs });
}

function startedDrafts(page: Page) {
  return page.evaluate(() => (window as unknown as RefusedDrafts).__startedDrafts);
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

async function chooseModel(page: Page, label: RegExp) {
  const dialog = page.getByRole("dialog", { name: "Response options" });
  await expect(async () => {
    await page.getByRole("button", { name: /^Response options/ }).first().focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  const select = dialog.locator("select").first();
  const option = select.locator("option").filter({ hasText: label }).first();
  await select.selectOption((await option.getAttribute("value")) ?? "");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

function savedRoute(page: Page, text: string) {
  return page.evaluate(async (draft) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const row = (await ipc.storage.listConversations()).find((item) => item.draft === draft);
    return row && { agentBackend: row.agentBackend, agentSessionModel: row.agentSessionModel };
  }, text);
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
  expect(await sentMessages(page)).toHaveLength(0);

  await messageBox(page).press("Enter");
  await expect.poll(() => sentMessages(page)).toHaveLength(1);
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

test("a model chosen during the first save attempt gets the message", async ({ page }) => {
  await openWorkspaceTabs(page);
  await newTextDraft(page);
  await expect(page.getByRole("button", { name: /^Response options: gpt-5\.6-sol/ })).toBeVisible();
  await lockDatabase(page, 4_000);
  await messageBox(page).pressSequentially("Use the new model", { delay: 5 });
  await expect.poll(() => startedDrafts(page)).toBe(1);
  await chooseModel(page, /^GLM 5\.2/);
  expect(await refusedDrafts(page)).toBe(0);
  await expect(page.getByText(LOCKED)).toBeVisible();

  await unlockDatabase(page);
  await expect.poll(() => savedDrafts(page, "Use the new model")).toBe(1);
  expect(await savedRoute(page, "Use the new model")).toEqual({
    agentBackend: "zai_session",
    agentSessionModel: "sonnet",
  });
  await messageBox(page).press("Enter");
  await expect.poll(() => sentMessages(page)).toEqual([{ model: "sonnet", agentBackend: "zai_session" }]);
});

test("a draft closed during the first save attempt stays in the list, without a tab", async ({ page }) => {
  await openWorkspaceTabs(page);
  await newTextDraft(page);
  await lockDatabase(page, 2_000);
  await messageBox(page).pressSequentially("Closed at once", { delay: 5 });
  await expect.poll(() => startedDrafts(page)).toBe(1);
  const draftTab = strip(page).locator('.workspace-tab[data-draft="true"]');
  await draftTab.hover();
  await tabClose(draftTab).click();
  expect(await refusedDrafts(page)).toBe(0);
  await unlockDatabase(page);
  await expect.poll(() => savedDrafts(page, "Closed at once"), { timeout: 10_000 }).toBe(1);
  await expect(strip(page).getByRole("tab", { name: "Closed at once" })).toHaveCount(0);
});

test("a model that storage refuses after the first save is not shown as chosen", async ({ page }) => {
  await openWorkspaceTabs(page);
  await newTextDraft(page);
  await expect(page.getByRole("button", { name: /^Response options: gpt-5\.6-sol/ })).toBeVisible();
  await page.evaluate(async (failure) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const create = ipc.storage.createConversationDraft;
    ipc.storage.createConversationDraft = async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return create(request);
    };
    ipc.storage.setConversationAgentBackend = () => Promise.reject(new Error(failure));
  }, LOCKED);
  await messageBox(page).pressSequentially("Refused model", { delay: 5 });
  await chooseModel(page, /^GLM 5\.2/);
  await expect(page.getByText(LOCKED)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Response options: gpt-5\.6-sol/ })).toBeVisible();
  expect(await savedRoute(page, "Refused model")).toMatchObject({ agentBackend: "codex_session" });
});
