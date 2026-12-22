import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabs, strip, treeRow } from "./workspaceTabsProbe";

const BUSY = "workspace is busy in another conversation";
const PROMPT = "Fixture prompt for a new worktree";
const REFUSAL = "Fixture: storage did not accept the message";
const REPLY_ERROR = "Fixture: no credential for this model";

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
