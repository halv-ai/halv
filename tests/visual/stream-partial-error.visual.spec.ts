import { expect, test, type Page } from "@playwright/test";

// DOM assertions only (no screenshot): a chat stream that delivers valid
// deltas and then fails must render one intact reply marked as an error,
// also after reopening the conversation and after a new submission.

const HARNESS_URL = "/ux-audit.html?scenario=normal";
const CONVERSATION = "Onboarding copy ideas";
const OTHER_CONVERSATION = "Model capability notes";
const PARTIAL_TEXT = "Olá, mundo 🧪!";
const ERROR_TEXT =
  "invalid SSE JSON payload: EOF while parsing an object at line 1 column 1";
const ERROR_NOTICE = "This response ended with an error.";
const NEXT_REPLY_TAIL =
  "usage footer all use the production rendering path.";
// ChatComposer ignores a submit for 300 ms after a turn ends; a margin is added.
const STOP_CLICK_GRACE_MS = 400;

function sidebarConversation(page: Page, title: string) {
  return page.locator(".group button", { hasText: title }).first();
}

function messagesWith(page: Page, text: string) {
  return page.locator("article[data-message-id]", { hasText: text });
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message" }).first().click();
  // The sent message shows that the submit went through. The composer is
  // empty only until a failed send gives the draft back, which can come
  // before the first check.
  await expect(messagesWith(page, text)).toHaveCount(1);
}

async function failNextStreams(page: Page, failure: unknown) {
  await page.evaluate((value) => {
    (
      window as typeof window & { __harnessChatStreamFailure?: unknown }
    ).__harnessChatStreamFailure = value;
  }, failure);
}

async function assertSingleFailedReply(page: Page) {
  const replies = messagesWith(page, PARTIAL_TEXT);
  await expect(replies).toHaveCount(1);
  await expect(replies.first()).toContainText(ERROR_NOTICE);
  // The partial text is shown once, in order, and not doubled.
  const text = (await replies.first().innerText()).split(PARTIAL_TEXT);
  expect(text.length - 1).toBe(1);
}

test("a stream that fails after deltas keeps one intact reply marked as error", async ({
  page,
}) => {
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, CONVERSATION).waitFor({ timeout: 30_000 });
  await sidebarConversation(page, CONVERSATION).click();
  await failNextStreams(page, {
    deltas: ["Olá, ", "mundo 🧪!"],
    error: ERROR_TEXT,
  });

  await send(page, "Diga olá");

  // Live turn: one reply with the full streamed text plus the error banner.
  const liveReplies = messagesWith(page, PARTIAL_TEXT);
  await expect(liveReplies).toHaveCount(1);
  await expect(page.getByText(ERROR_TEXT).first()).toBeVisible();
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();

  // Reopen: storage is authoritative and still yields exactly one reply.
  await sidebarConversation(page, OTHER_CONVERSATION).click();
  await expect(messagesWith(page, PARTIAL_TEXT)).toHaveCount(0);
  await sidebarConversation(page, CONVERSATION).click();
  await assertSingleFailedReply(page);
  await expect(messagesWith(page, "Diga olá")).toHaveCount(1);

  // A new submission streams into a separate reply. For 300 ms after a
  // turn ends, the composer ignores a submit: it takes it for a click aimed
  // at Stop (ChatComposer handleSubmit). The steps above can take less, so
  // wait out that window first.
  await failNextStreams(page, null);
  await page.waitForTimeout(STOP_CLICK_GRACE_MS);
  await send(page, "De novo");
  const nextReply = messagesWith(page, NEXT_REPLY_TAIL);
  await expect(nextReply).toHaveCount(1, { timeout: 15_000 });
  await expect(nextReply).not.toContainText(PARTIAL_TEXT);
  await expect(nextReply).not.toContainText(ERROR_NOTICE);
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  await assertSingleFailedReply(page);

  // Order: failed reply, then the new question, then the new reply.
  const order = await page
    .locator("article[data-message-id]")
    .evaluateAll((nodes, markers) =>
      nodes
        .map((node) => node.textContent ?? "")
        .map((text) => markers.findIndex((marker) => text.includes(marker)))
        .filter((index) => index >= 0),
    [PARTIAL_TEXT, "De novo", NEXT_REPLY_TAIL]);
  expect(order).toEqual([0, 1, 2]);

  // Reopen again after the successful turn: still one of each.
  await sidebarConversation(page, OTHER_CONVERSATION).click();
  await sidebarConversation(page, CONVERSATION).click();
  await assertSingleFailedReply(page);
  await expect(messagesWith(page, NEXT_REPLY_TAIL)).toHaveCount(1);
});

test("an error before any delta shows the error and reopens as one reply", async ({
  page,
}) => {
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, CONVERSATION).waitFor({ timeout: 30_000 });
  await sidebarConversation(page, CONVERSATION).click();
  await failNextStreams(page, { deltas: [], error: ERROR_TEXT });

  // With no delta the stream fails at once, and the failed send gives its
  // text back to the composer. On a loaded runner that can happen before an
  // empty composer is ever seen, so check the end state instead.
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Diga olá");
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(page.getByText(ERROR_TEXT).first()).toBeVisible();
  await expect(messagesWith(page, "Diga olá")).toHaveCount(1);
  await expect(composer).toHaveValue("Diga olá");
  // The failed message comes back to the composer.
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Diga olá");

  await sidebarConversation(page, OTHER_CONVERSATION).click();
  await sidebarConversation(page, CONVERSATION).click();
  const replies = messagesWith(page, ERROR_TEXT);
  await expect(replies).toHaveCount(1);
  await expect(replies.first()).toContainText(ERROR_NOTICE);
});
