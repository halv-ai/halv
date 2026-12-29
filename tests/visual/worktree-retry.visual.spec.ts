import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabs, strip, treeRow } from "./workspaceTabsProbe";

const BUSY = "workspace is busy in another conversation";
const PROMPT = "Fixture prompt for a new worktree";
const REFUSAL = "Fixture: storage did not accept the message";
const OTHER_DRAFT = "Fixture draft in another conversation";
const NEWER = "Fixture newer text in the first conversation";
const REPLY_ERROR = "Fixture: no credential for this model";
const SENT_REFERENCE = "Alpha";
const ADDED_REFERENCE = "Beta";

const composer = (page: Page) => page.getByRole("textbox", { name: "Message" });
const launcher = (page: Page) => page.locator("[data-workspace-launcher]");
const prompt = (page: Page) =>
  page.locator("article[data-message-id]").getByText(PROMPT, { exact: true });

const conversationKey = (id: string | null) => `conversation:${String(id)}`;

type RetryProbe = { sent: Array<string | null>; release: () => void };

/** The first send finds a busy workspace. The next send waits for release. */
async function refuseFirstSend(page: Page, replyError: string | null, refusal: string | null = null) {
  await page.evaluate(async ({ busy, replyError, refusal }) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
    const probe: RetryProbe = { sent: [], release: () => {} };
    Object.assign(window, { worktreeRetryProbe: probe });
    const send = ipc.chat.send;
    ipc.chat.send = async (request) => {
      probe.sent.push(request.conversationId);
      if (probe.sent.length === 1) throw new Error(busy);
      await new Promise<void>((resolve) => { probe.release = resolve; });
      if (refusal) throw new Error(refusal);
      if (replyError) {
        Object.assign(window, { __harnessChatStreamFailures: [{ error: replyError, deltas: [] }] });
      }
      return send(request);
    };
  }, { busy: BUSY, replyError, refusal });
}

/** The next reply waits for release. */
async function holdNextReply(page: Page) {
  await page.evaluate(async () => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
    const probe: RetryProbe = { sent: [], release: () => {} };
    Object.assign(window, { worktreeRetryProbe: probe });
    const send = ipc.chat.send;
    ipc.chat.send = async (request) => {
      probe.sent.push(request.conversationId);
      await new Promise<void>((resolve) => { probe.release = resolve; });
      return send(request);
    };
  });
}

const sent = (page: Page) =>
  page.evaluate(() => (window as unknown as { worktreeRetryProbe: RetryProbe }).worktreeRetryProbe.sent);

const release = (page: Page) =>
  page.evaluate(() => (window as unknown as { worktreeRetryProbe: RetryProbe }).worktreeRetryProbe.release());

async function sendAndRunInNewWorktree(page: Page) {
  await composer(page).fill(PROMPT);
  await composer(page).press("Enter");
  await page.locator('[data-message-action="run-in-new-worktree"]').click();
  await expect.poll(async () => (await sent(page)).length).toBe(2);
}

/** The workspace of each stored message that has the text of the retry. */
async function promptWorkspaces(page: Page) {
  return page.evaluate(async (text) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
    const found: Array<string | null | undefined> = [];
    for (const { id, workspaceId } of await ipc.storage.listConversations()) {
      const messages = await ipc.storage.getMessages({ conversationId: id });
      for (const message of messages) if (message.content === text) found.push(workspaceId);
    }
    return found;
  }, PROMPT);
}

type SlowRead = "overview" | "list";
type SlowReadProbe = { waiting: number; release: () => void };

/** Each call of this read waits for finishSlowRead. */
async function slowDownRead(page: Page, read: SlowRead) {
  await page.evaluate(async (read) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
    const probe: SlowReadProbe = { waiting: 0, release: () => {} };
    Object.assign(window, { slowReadProbe: probe });
    const gate = new Promise<void>((resolve) => { probe.release = resolve; });
    const hold = async () => {
      probe.waiting += 1;
      await gate;
    };
    const { overview, list } = ipc.workspace;
    if (read === "overview") ipc.workspace.overview = () => hold().then(() => overview());
    else ipc.workspace.list = (request) => hold().then(() => list(request));
  }, read);
}

const waitingReads = (page: Page) =>
  page.evaluate(() => (window as unknown as { slowReadProbe: SlowReadProbe }).slowReadProbe.waiting);

const finishSlowRead = (page: Page) =>
  page.evaluate(() => (window as unknown as { slowReadProbe: SlowReadProbe }).slowReadProbe.release());

async function expectWorktreeStrip(page: Page) {
  await expect(strip(page).getByRole("tablist", { name: /^Tabs in Worktree / })).toBeVisible();
}

async function openTextConversation(page: Page) {
  await openWorkspaceTabs(page);
  await treeRow(page, "project:2").click();
  await launcher(page).locator('[data-launcher-item="text"]').click();
  await expect(activeTab(page)).toHaveText("Text conversation");
}

for (const replyError of [null, REPLY_ERROR]) {
  const outcome = replyError ? "fails" : "ends";

  test(`a retry from a conversation with messages shows the new conversation when the reply ${outcome}`, async ({ page }) => {
    await openTextConversation(page);
    await composer(page).fill("Fixture first message");
    await composer(page).press("Enter");
    await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
    await refuseFirstSend(page, replyError);
    await sendAndRunInNewWorktree(page);
    expect((await sent(page))[1]).toBeNull();

    await expect(prompt(page)).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
    await expectWorktreeStrip(page);

    await release(page);
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
    await expectWorktreeStrip(page);
    await expect(prompt(page)).toHaveCount(1);
    await expect(composer(page)).toHaveValue("");
    if (replyError) await expect(page.getByText(replyError).first()).toBeVisible();
  });

  test(`a retry from an empty conversation shows that conversation when the reply ${outcome}`, async ({ page }) => {
    await openTextConversation(page);
    await refuseFirstSend(page, replyError);
    await sendAndRunInNewWorktree(page);
    const [first, second] = await sent(page);
    expect(second).toBe(first);

    await expect(prompt(page)).toBeVisible();
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", conversationKey(first));
    await expectWorktreeStrip(page);

    await release(page);
    await expect(page.getByRole("button", { name: "Send message", exact: true }).first()).toBeVisible();
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", conversationKey(first));
    await expect(prompt(page)).toHaveCount(1);
    await expect(composer(page)).toHaveValue("");
    if (replyError) await expect(page.getByText(replyError).first()).toBeVisible();
  });
}

test("a retry that storage refuses keeps the text in the first conversation", async ({ page }) => {
  await openTextConversation(page);
  await composer(page).fill("Fixture first message");
  await composer(page).press("Enter");
  await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
  await refuseFirstSend(page, null, REFUSAL);
  await sendAndRunInNewWorktree(page);
  const [first] = await sent(page);
  await release(page);
  await expect(page.getByText(REFUSAL).first()).toBeVisible();
  await treeRow(page, conversationKey(first)).click();
  await expect(composer(page)).toHaveValue(PROMPT);
});

test("a retry that storage refuses puts the text back in the empty conversation", async ({ page }) => {
  await openTextConversation(page);
  await refuseFirstSend(page, null, REFUSAL);
  await sendAndRunInNewWorktree(page);
  await release(page);
  await expect(page.getByText(REFUSAL).first()).toBeVisible();
  await expect(composer(page)).toHaveValue(PROMPT);
  await expectWorktreeStrip(page);
});

for (const source of ["with messages", "without messages"] as const) {
  for (const read of ["overview", "list"] as const) {
    test(`a retry from a conversation ${source} leaves another conversation on screen after a slow workspace ${read}`, async ({ page }) => {
      const tab = (key: string) => strip(page).locator(`.workspace-tab[data-workspace-tab-key="${key}"]`);
      await openTextConversation(page);
      await composer(page).fill(OTHER_DRAFT);
      await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
      const other = String(await activeTab(page).getAttribute("data-workspace-tab-key"));
      await page.getByRole("button", { name: "New tab" }).click();
      await page.getByRole("menuitem", { name: "Text conversation" }).click();
      await expect(activeTab(page)).not.toHaveAttribute("data-workspace-tab-key", other);
      await expect(composer(page)).toHaveValue("");
      if (source === "with messages") {
        await composer(page).fill("Fixture first message");
        await composer(page).press("Enter");
        await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
      }

      await refuseFirstSend(page, null);
      await composer(page).fill(PROMPT);
      await composer(page).press("Enter");
      const retry = page.locator('[data-message-action="run-in-new-worktree"]');
      await expect(retry).toBeVisible();
      await slowDownRead(page, read);
      await retry.click();
      await expect.poll(() => waitingReads(page)).toBeGreaterThan(0);

      await tab(other).click();
      await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", other);
      await expect(composer(page)).toHaveValue(OTHER_DRAFT);
      await finishSlowRead(page);
      await expect.poll(async () => (await sent(page)).length).toBe(2);
      const [first, second] = await sent(page);
      expect(second).toBe(source === "with messages" ? null : first);

      const expectOtherConversation = async () => {
        await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", other);
        await expect(composer(page)).toHaveValue(OTHER_DRAFT);
        await expect(prompt(page)).toHaveCount(0);
      };
      await expectOtherConversation();
      await release(page);
      await expect.poll(() => promptWorkspaces(page)).toEqual([
        expect.stringMatching(/^audit-wt-[0-9a-f]{8}$/),
      ]);
      await expectOtherConversation();
      expect(await sent(page)).toHaveLength(2);
    });
  }
}

for (const typed of [NEWER, null]) {
  test(`a background retry that storage refuses stays in the first conversation with ${typed ? "newer text" : "the restored draft"}`, async ({ page }) => {
    const tab = (key: string) => strip(page).locator(`.workspace-tab[data-workspace-tab-key="${key}"]`);
    await openTextConversation(page);
    await composer(page).fill(OTHER_DRAFT);
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
    const other = String(await activeTab(page).getAttribute("data-workspace-tab-key"));
    await page.getByRole("button", { name: "New tab" }).click();
    await page.getByRole("menuitem", { name: "Text conversation" }).click();
    await expect(activeTab(page)).not.toHaveAttribute("data-workspace-tab-key", other);
    await composer(page).fill("Fixture first message");
    await composer(page).press("Enter");
    await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();

    await refuseFirstSend(page, null, REFUSAL);
    await composer(page).fill(PROMPT);
    await composer(page).press("Enter");
    const retry = page.locator('[data-message-action="run-in-new-worktree"]');
    await expect(retry).toBeVisible();
    await expect(composer(page)).toHaveValue(PROMPT);
    if (typed) await composer(page).fill(typed);
    await slowDownRead(page, "overview");
    await retry.click();
    await expect.poll(() => waitingReads(page)).toBeGreaterThan(0);
    await tab(other).click();
    await expect(composer(page)).toHaveValue(OTHER_DRAFT);
    await finishSlowRead(page);
    await expect.poll(async () => (await sent(page)).length).toBe(2);
    const [first, second] = await sent(page);
    expect(second).toBeNull();
    await release(page);

    const notice = page.getByRole("alert").filter({ hasText: REFUSAL });
    await expect(notice).toHaveText(new RegExp(`^The message did not run in a new worktree\\. .*${REFUSAL}`));
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", other);
    await expect(composer(page)).toHaveValue(OTHER_DRAFT);
    await page.screenshot({ path: test.info().outputPath("refused-other-conversation.png") });

    await tab(conversationKey(first)).click();
    await expect(composer(page)).toHaveValue(typed ?? PROMPT);
    await expect(page.locator("form.chat-composer").getByTitle(PROMPT, { exact: true })).toHaveCount(typed ? 1 : 0);
    expect(await promptWorkspaces(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("refused-first-conversation.png") });
  });
}

const reference = (page: Page, title: string) =>
  page.locator("form.chat-composer").getByRole("button", { name: `Remove ${title}`, exact: true });

/** Adds a conversation to the message with its @ mention. */
async function addReference(page: Page, title: string) {
  const text = await composer(page).inputValue();
  // The composer moves the caret after a failed send, and that closes the list.
  await expect(async () => {
    await composer(page).fill(`${text} @${title}`);
    await page.getByRole("button", { name: `@${title} Conversation` }).click({ timeout: 1_000 });
  }).toPass();
  await expect(reference(page, title)).toBeVisible();
}

for (const added of [true, false]) {
  test(`a retry from an empty conversation ${added ? "keeps a reference added after the failure" : "empties the composer"}`, async ({ page }) => {
    await openTextConversation(page);
    for (const title of [SENT_REFERENCE, ADDED_REFERENCE]) {
      await composer(page).fill(title);
      await composer(page).press("Enter");
      await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "New tab" }).click();
      await page.getByRole("menuitem", { name: "Text conversation" }).click();
      await expect(page.locator("article[data-message-id]")).toHaveCount(0);
      await expect(composer(page)).toHaveValue("");
    }
    await refuseFirstSend(page, null);
    await composer(page).fill(PROMPT);
    await addReference(page, SENT_REFERENCE);
    await composer(page).press("Enter");
    const retry = page.locator('[data-message-action="run-in-new-worktree"]');
    await expect(retry).toBeVisible();
    await expect(reference(page, SENT_REFERENCE)).toBeVisible();
    if (added) await addReference(page, ADDED_REFERENCE);
    await page.screenshot({ path: test.info().outputPath("before-retry.png") });
    await retry.click();
    await expect.poll(async () => (await sent(page)).length).toBe(2);
    await page.screenshot({ path: test.info().outputPath("while-sending.png") });
    await expect(composer(page)).toHaveValue("");
    await expect(reference(page, SENT_REFERENCE)).toHaveCount(0);
    await expect(reference(page, ADDED_REFERENCE)).toHaveCount(added ? 1 : 0);
    await release(page);
    await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
    await page.screenshot({ path: test.info().outputPath("after-reply.png") });
    const message = page.locator("article[data-message-id]").filter({ hasText: PROMPT }).first();
    await expect(message).toContainText(`@${SENT_REFERENCE}`);
    await expect(message).not.toContainText(`@${ADDED_REFERENCE}`);
    await expect(composer(page)).toHaveValue("");
    await expect(reference(page, SENT_REFERENCE)).toHaveCount(0);
    await expect(reference(page, ADDED_REFERENCE)).toHaveCount(added ? 1 : 0);
    await page.getByRole("button", { name: "New tab" }).click();
    await page.getByRole("menuitem", { name: "Text conversation" }).click();
    await expect(page.locator("article[data-message-id]")).toHaveCount(0);
    await expect(reference(page, ADDED_REFERENCE)).toHaveCount(0);
  });
}

for (const open of ["first", "second"] as const) {
  test(`a draft keeps its reference when the first reply of another conversation ends with the ${open} one open`, async ({ page }) => {
    const tab = (key: string) => strip(page).locator(`.workspace-tab[data-workspace-tab-key="${key}"]`);
    const newTextTab = async () => {
      await page.getByRole("button", { name: "New tab" }).click();
      await page.getByRole("menuitem", { name: "Text conversation" }).click();
      await expect(page.locator("article[data-message-id]")).toHaveCount(0);
      await expect(composer(page)).toHaveValue("");
    };
    await openTextConversation(page);
    await composer(page).fill(ADDED_REFERENCE);
    await composer(page).press("Enter");
    await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
    await newTextTab();
    await holdNextReply(page);
    await composer(page).fill(PROMPT);
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
    const first = String(await activeTab(page).getAttribute("data-workspace-tab-key"));
    await composer(page).press("Enter");
    await expect.poll(async () => (await sent(page)).length).toBe(1);

    await newTextTab();
    await composer(page).fill(OTHER_DRAFT);
    await addReference(page, ADDED_REFERENCE);
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
    const second = String(await activeTab(page).getAttribute("data-workspace-tab-key"));
    expect(second).not.toBe(first);
    await tab(first).click();
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", first);
    await expect(composer(page)).not.toHaveValue(new RegExp(OTHER_DRAFT));
    await expect(reference(page, ADDED_REFERENCE)).toHaveCount(0);
    if (open === "second") {
      await tab(second).click();
      await expect(reference(page, ADDED_REFERENCE)).toBeVisible();
    }
    await release(page);
    await expect.poll(() => promptWorkspaces(page)).toHaveLength(1);
    await tab(first).click();
    await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
    await expect(composer(page)).toHaveValue("");
    await expect(reference(page, ADDED_REFERENCE)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("first-conversation.png") });
    await tab(second).click();
    await expect(composer(page)).toHaveValue(new RegExp(`^${OTHER_DRAFT}`));
    await expect(reference(page, ADDED_REFERENCE)).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("second-draft.png") });
  });
}

test("a draft that loses its text keeps its reference in the composer", async ({ page }) => {
  await openTextConversation(page);
  await composer(page).fill(ADDED_REFERENCE);
  await composer(page).press("Enter");
  await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "New tab" }).click();
  await page.getByRole("menuitem", { name: "Text conversation" }).click();
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill(OTHER_DRAFT);
  await addReference(page, ADDED_REFERENCE);
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
  await composer(page).fill("");
  await expect(activeTab(page)).not.toHaveAttribute("data-workspace-tab-key", /^conversation:/);
  await expect(reference(page, ADDED_REFERENCE)).toBeVisible();
  await composer(page).fill(NEWER);
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
  await expect(reference(page, ADDED_REFERENCE)).toBeVisible();
});
