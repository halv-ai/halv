import { expect, test, type Locator, type Page } from "@playwright/test";

// DOM assertions only (no baseline): Send writes a file and then fails,
// Retry writes the same file and succeeds. Each attempt keeps its own Turn
// Diff card with the user message after the stream and after a reopen, and
// Revert goes from the newest turn to the oldest. The mock IPC mirrors the
// Rust turn IDs and the overlap guard of chat_revert_turn; the Rust tests
// cover the database and a restart.

const HARNESS_URL = "/ux-audit.html?scenario=normal";
const CONVERSATION = "Onboarding copy ideas";
const OTHER_CONVERSATION = "Model capability notes";
const REPLY_TAIL = "usage footer all use the production rendering path.";
const PROVIDER_ERROR = "QA provider failed after the patch";
const CONTROL_PROMPT = "QA_CONTROL change control.ts";
const RETRY_PROMPT = "QA_RETRY change retry.ts";
const OVERLAP_ERROR =
  "Cannot revert this turn because a later turn also touched src/retry.ts. Revert the later turn first.";
// ChatComposer ignores a submit for 300 ms after a turn ends; a margin is added.
const STOP_CLICK_GRACE_MS = 400;

function fileDiff(path: string, before: string, after: string) {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    `-export const value = "${before}";`,
    `+export const value = "${after}";`,
  ].join("\n");
}

const CONTROL_DIFF = fileDiff("src/control.ts", "CONTROL_BASE", "CONTROL_DONE");
const SEND_DIFF = fileDiff("src/retry.ts", "RETRY_BASE", "RETRY_FAILED");
const RETRY_DIFF = fileDiff("src/retry.ts", "RETRY_FAILED", "RETRY_DONE");

function sidebarConversation(page: Page, title: string) {
  return page.locator(".group button", { hasText: title }).first();
}

function turnDiffCards(page: Page, path: string) {
  return page.locator("details[data-turn-diff-id]", { hasText: path });
}

async function reopen(page: Page) {
  const prompt = page.locator("article[data-message-id]", {
    hasText: RETRY_PROMPT,
  });
  await sidebarConversation(page, OTHER_CONVERSATION).click();
  await expect(prompt).toHaveCount(0);
  await sidebarConversation(page, CONVERSATION).click();
  await expect(prompt).toHaveCount(1);
}

async function setHarness(
  page: Page,
  values: { failure?: unknown; streamTurnDiff?: string | null },
) {
  await page.evaluate((next) => {
    const target = window as typeof window & {
      __harnessChatStreamFailure?: unknown;
      __harnessStreamTurnDiff?: string | null;
    };
    if ("failure" in next) target.__harnessChatStreamFailure = next.failure;
    if ("streamTurnDiff" in next) {
      target.__harnessStreamTurnDiff = next.streamTurnDiff;
    }
  }, values);
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(composer).toHaveValue("");
}

async function idOf(locator: Locator) {
  const id = await locator.getAttribute("data-turn-diff-id");
  expect(id).toBeTruthy();
  return id!;
}

async function expectRetryCardsWithTheirMessages(page: Page) {
  const user = page.locator("article[data-message-id]", { hasText: RETRY_PROMPT });
  const reply = page
    .locator("article[data-message-id]", { hasText: REPLY_TAIL })
    .last();
  const cards = turnDiffCards(page, "src/retry.ts");
  await expect(cards).toHaveCount(2);
  await expect(turnDiffCards(page, "src/control.ts")).toHaveCount(1);
  await expect(cards.nth(0)).toContainText("RETRY_FAILED");
  await expect(cards.nth(1)).toContainText("RETRY_DONE");
  // The original attempt keeps the user message ID; the retry has the ID of
  // the reply that the transcript shows.
  expect(await idOf(cards.nth(0))).toBe(await user.getAttribute("data-message-id"));
  expect(await idOf(cards.nth(1))).toBe(await reply.getAttribute("data-message-id"));
  // Both cards are between the user message and its reply.
  const order = await page.evaluate(
    ([userId, originalId, retryId, replyId]) => {
      const nodes = [
        document.querySelector(`article[data-message-id="${userId}"]`),
        document.querySelector(`details[data-turn-diff-id="${originalId}"]`),
        document.querySelector(`details[data-turn-diff-id="${retryId}"]`),
        document.querySelector(`article[data-message-id="${replyId}"]`),
      ];
      return nodes.slice(1).every(
        (node, index) =>
          node !== null &&
          nodes[index] !== null &&
          Boolean(
            nodes[index]!.compareDocumentPosition(node) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          ),
      );
    },
    [
      await user.getAttribute("data-message-id"),
      await idOf(cards.nth(0)),
      await idOf(cards.nth(1)),
      await reply.getAttribute("data-message-id"),
    ],
  );
  expect(order).toBe(true);
}

test("Retry after a failed patch keeps both diffs and reverts newest first", async ({
  page,
}, testInfo) => {
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, CONVERSATION).waitFor({ timeout: 30_000 });
  await sidebarConversation(page, CONVERSATION).click();

  // Control turn on another file.
  await setHarness(page, { streamTurnDiff: CONTROL_DIFF });
  await send(page, CONTROL_PROMPT);
  await expect(
    page.locator("article[data-message-id]", { hasText: REPLY_TAIL }),
  ).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  await expect(turnDiffCards(page, "src/control.ts")).toHaveCount(1);

  // Send: the patch writes retry.ts, then the provider fails.
  await page.waitForTimeout(STOP_CLICK_GRACE_MS);
  await setHarness(page, {
    failure: { deltas: [], error: PROVIDER_ERROR, turnDiff: SEND_DIFF },
    streamTurnDiff: RETRY_DIFF,
  });
  await send(page, RETRY_PROMPT);
  await expect(page.getByText(PROVIDER_ERROR).first()).toBeVisible();
  await expect(turnDiffCards(page, "src/retry.ts")).toHaveCount(1);
  await setHarness(page, { failure: null });

  // Retry from the stored error reply.
  await reopen(page);
  await expect(turnDiffCards(page, "src/retry.ts")).toHaveCount(1);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(turnDiffCards(page, "src/retry.ts")).toHaveCount(2, {
    timeout: 15_000,
  });
  await expect(
    page.locator("article[data-message-id]", { hasText: REPLY_TAIL }),
  ).toHaveCount(2, { timeout: 15_000 });
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  await expectRetryCardsWithTheirMessages(page);
  await page.screenshot({ path: testInfo.outputPath("1-after-retry.png") });

  await reopen(page);
  await expectRetryCardsWithTheirMessages(page);

  // The original attempt cannot go first: the retry wrote the same file.
  const retryCards = turnDiffCards(page, "src/retry.ts");
  const originalId = await idOf(retryCards.nth(0));
  const retryId = await idOf(retryCards.nth(1));
  await retryCards
    .nth(0)
    .getByRole("button", { name: "Revert this turn" })
    .click();
  await expect(page.getByText(OVERLAP_ERROR)).toBeVisible();
  await expect(retryCards).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("2-wrong-order.png") });

  // Revert of another turn removes only its own card.
  await turnDiffCards(page, "src/control.ts")
    .getByRole("button", { name: "Revert this turn" })
    .click();
  await expect(turnDiffCards(page, "src/control.ts")).toHaveCount(0);
  await expect(retryCards).toHaveCount(2);

  // Newest first: the retry, then the original attempt.
  await page
    .locator(`details[data-turn-diff-id="${retryId}"]`)
    .getByRole("button", { name: "Revert this turn" })
    .click();
  await expect(retryCards).toHaveCount(1);
  expect(await idOf(retryCards.first())).toBe(originalId);
  await page
    .locator(`details[data-turn-diff-id="${originalId}"]`)
    .getByRole("button", { name: "Revert this turn" })
    .click();
  await expect(retryCards).toHaveCount(0);
  await expect(page.getByText(OVERLAP_ERROR)).toHaveCount(0);

  const stored = await page.evaluate(async (title) => {
    const { ipc } = await import("/src/ipc.ts");
    const conversation = (await ipc.storage.listConversations()).find(
      (item) => item.title === title,
    );
    if (!conversation) throw new Error("conversation missing");
    return ipc.chat.listTurnDiffs({ conversationId: conversation.id });
  }, CONVERSATION);
  expect(stored).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("3-all-reverted.png") });
});

test("GUI turn review drafts survive navigation and reload and send as one message", async ({ page }) => {
  const title = "Audit agent refactor";
  const card = turnDiffCards(page, "ux-audit.html");
  const firstLine = () => card.getByRole("button", { name: /<!doctype html>/ });
  const secondLine = () => card.getByRole("button", { name: /<div id="root">/ });
  const open = async () => {
    await sidebarConversation(page, title).click();
    await expect(card).toBeVisible();
  };
  await page.addInitScript((diff) => {
    Object.assign(window, {
      __harnessTurnDiffs: {
        "audit-agent-refactor": [{
          turnId: "audit-turn-entry",
          anchorMessageId: "agent-user-1",
          cwd: "/Users/auditor/Projects/halv",
          createdAt: new Date().toISOString(),
          revertible: true,
          diff,
        }],
      },
    });
  }, [
    "diff --git a/ux-audit.html b/ux-audit.html",
    "--- /dev/null",
    "+++ b/ux-audit.html",
    "@@ -0,0 +1,2 @@",
    "+<!doctype html>",
    '+<div id="root"></div>',
  ].join("\n"));
  await page.goto(HARNESS_URL);
  await open();
  // Lines become buttons only once the turn is opened for review.
  await expect(card.locator("pre")).toHaveCount(1);
  await expect(firstLine()).toHaveCount(0);
  await card.getByRole("button", { name: "Comment on lines" }).click();
  await firstLine().focus();
  await firstLine().press("Enter");
  await card.getByRole("textbox", { name: "Review comment for line 1" }).fill("Check the doctype");
  await secondLine().click();
  await card.getByRole("textbox", { name: "Review comment for line 2" }).fill("Check the mount point");
  await expect(card.getByRole("button", { name: "Send review (2)" })).toBeEnabled();

  await sidebarConversation(page, OTHER_CONVERSATION).click();
  await expect(card).toHaveCount(0);
  await open();
  await expect(card.getByRole("button", { name: "Send review (2)" })).toBeEnabled();
  await page.reload();
  await open();
  await expect(card.getByRole("button", { name: "Send review (2)" })).toBeEnabled();

  await firstLine().click();
  const firstComment = card.getByRole("textbox", { name: "Review comment for line 1" });
  await expect(firstComment).toHaveValue("Check the doctype");
  await firstComment.fill("Keep the HTML5 doctype");
  await secondLine().click();
  await expect(card.getByRole("textbox", { name: "Review comment for line 2" })).toHaveValue("Check the mount point");
  await card.getByRole("button", { name: "Delete comment" }).click();
  await card.getByRole("button", { name: "Send review (1)" }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as Window & {
      __harnessChatSends?: { conversationId: string; text: string }[];
    }).__harnessChatSends?.map(({ conversationId, text }) => ({ conversationId, text })),
  )).toEqual([{
    conversationId: "audit-agent-refactor",
    text: "Address this code review feedback for turn audit-turn-entry:\n\n- ux-audit.html:1 (new): Keep the HTML5 doctype",
  }]);
  await expect(card.getByRole("button", { name: "Send review (0)" })).toBeDisabled();
});

test("GUI turn review sends feedback in line order, not the order it was written", async ({ page }) => {
  const title = "Audit agent refactor";
  const card = turnDiffCards(page, "ux-audit.html");
  await page.addInitScript((diff) => {
    Object.assign(window, {
      __harnessTurnDiffs: {
        "audit-agent-refactor": [{
          turnId: "audit-turn-order",
          anchorMessageId: "agent-user-1",
          cwd: "/Users/auditor/Projects/halv",
          createdAt: new Date().toISOString(),
          revertible: true,
          diff,
        }],
      },
    });
  }, [
    "diff --git a/ux-audit.html b/ux-audit.html",
    "--- /dev/null",
    "+++ b/ux-audit.html",
    "@@ -0,0 +1,3 @@",
    "+<!doctype html>",
    '+<div id="root"></div>',
    '+<script src="main.js"></script>',
  ].join("\n"));
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, title).click();
  await card.getByRole("button", { name: "Comment on lines" }).click();
  const comment = async (lineText: RegExp, line: number, text: string) => {
    await card.getByRole("button", { name: lineText }).click();
    await card.getByRole("textbox", { name: `Review comment for line ${line}` }).fill(text);
  };
  await comment(/<script src="main.js">/, 3, "Third line");
  await comment(/<!doctype html>/, 1, "First line");
  await comment(/<script src="main.js">/, 3, "Third line, edited");
  await card.getByRole("button", { name: "Send review (2)" }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as Window & {
      __harnessChatSends?: { text: string }[];
    }).__harnessChatSends?.map(({ text }) => text),
  )).toEqual([
    "Address this code review feedback for turn audit-turn-order:\n\n" +
      "- ux-audit.html:1 (new): First line\n" +
      "- ux-audit.html:3 (new): Third line, edited",
  ]);
});

test("GUI turn review that reached the agent before its turn failed is not shown as failed", async ({ page }) => {
  const title = "Audit agent refactor";
  const card = turnDiffCards(page, "ux-audit.html");
  await page.addInitScript((diff) => {
    Object.assign(window, {
      __harnessTurnDiffs: {
        "audit-agent-refactor": [{
          turnId: "audit-turn-delivered",
          anchorMessageId: "agent-user-1",
          cwd: "/Users/auditor/Projects/halv",
          createdAt: new Date().toISOString(),
          revertible: true,
          diff,
        }],
      },
      // The agent gets the review, then its turn fails.
      __harnessChatStreamFailures: [{ deltas: ["Looking"], error: "The agent stopped." }],
    });
  }, [
    "diff --git a/ux-audit.html b/ux-audit.html",
    "--- /dev/null",
    "+++ b/ux-audit.html",
    "@@ -0,0 +1,1 @@",
    "+<!doctype html>",
  ].join("\n"));
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, title).click();
  await card.getByRole("button", { name: "Comment on lines" }).click();
  await card.getByRole("button", { name: /<!doctype html>/ }).click();
  await card.getByRole("textbox", { name: "Review comment for line 1" }).fill("Keep the doctype");
  await card.getByRole("button", { name: "Send review (1)" }).click();
  await expect(card.getByRole("button", { name: "Send review (0)" })).toBeDisabled();
  await expect(card.getByText("Could not send review feedback.")).toHaveCount(0);
  // Reopening right after the send does not bring the sent draft back.
  await page.reload();
  await sidebarConversation(page, title).click();
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: /Send review/ })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Comment on lines" })).toBeVisible();
  const sends = await page.evaluate(() =>
    (window as Window & { __harnessChatSends?: { text: string }[] }).__harnessChatSends?.length ?? 0);
  expect(sends).toBe(0);
});

test("GUI turn review warns when no new draft fits instead of dropping the oldest", async ({ page }) => {
  const title = "Audit agent refactor";
  const card = turnDiffCards(page, "ux-audit.html");
  await page.addInitScript((diff) => {
    Object.assign(window, {
      __harnessTurnDiffs: {
        "audit-agent-refactor": [{
          turnId: "audit-turn-full",
          anchorMessageId: "agent-user-1",
          cwd: "/Users/auditor/Projects/halv",
          createdAt: new Date().toISOString(),
          revertible: true,
          diff,
        }],
      },
    });
    if (!localStorage.getItem("halv.review-comments.v1")) {
      localStorage.setItem("halv.review-comments.v1", JSON.stringify(Object.fromEntries(
        Array.from({ length: 200 }, (_, n) => [`/elsewhere\0line-${n}`, `Draft ${n}`]),
      )));
    }
  }, [
    "diff --git a/ux-audit.html b/ux-audit.html",
    "--- /dev/null",
    "+++ b/ux-audit.html",
    "@@ -0,0 +1,1 @@",
    "+<!doctype html>",
  ].join("\n"));
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, title).click();
  await card.getByRole("button", { name: "Comment on lines" }).click();
  await card.getByRole("button", { name: /<!doctype html>/ }).click();
  const comment = card.getByRole("textbox", { name: "Review comment for line 1" });
  await expect(card.getByRole("status")).toHaveText(
    "You have 200 draft comments, the most Halv keeps. Send or delete some to add another.",
  );
  await comment.fill("One more");
  await expect(comment).toHaveValue("");
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("halv.review-comments.v1") ?? "{}"));
  expect(Object.keys(stored)).toHaveLength(200);
  expect(stored["/elsewhere\0line-0"]).toBe("Draft 0");
});

test("GUI turn opened for comments with no drafts goes back to plain text when closed", async ({ page }) => {
  const title = "Audit agent refactor";
  const card = turnDiffCards(page, "ux-audit.html");
  await page.addInitScript((diff) => {
    Object.assign(window, {
      __harnessTurnDiffs: {
        "audit-agent-refactor": [{
          turnId: "audit-turn-close",
          anchorMessageId: "agent-user-1",
          cwd: "/Users/auditor/Projects/halv",
          createdAt: new Date().toISOString(),
          revertible: true,
          diff,
        }],
      },
    });
  }, [
    "diff --git a/ux-audit.html b/ux-audit.html",
    "--- /dev/null",
    "+++ b/ux-audit.html",
    "@@ -0,0 +1,1 @@",
    "+<!doctype html>",
  ].join("\n"));
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, title).click();
  const turn = page.locator('details[data-turn-diff-id="audit-turn-close"]');
  const line = turn.getByRole("button", { name: /<!doctype html>/ });
  const toggle = turn.locator(":scope > summary > span").first();
  await turn.getByRole("button", { name: "Comment on lines" }).click();
  await expect(line).toHaveCount(1);
  await toggle.click();
  await expect(turn).not.toHaveAttribute("open", "");
  await toggle.click();
  await expect(turn.locator("pre")).toHaveCount(1);
  await expect(line).toHaveCount(0);
  await expect(turn.getByRole("button", { name: "Comment on lines" })).toBeVisible();

  // A turn with a draft keeps its lines when closed.
  await turn.getByRole("button", { name: "Comment on lines" }).click();
  await line.click();
  await turn.getByRole("textbox", { name: "Review comment for line 1" }).fill("Keep it");
  await toggle.click();
  await toggle.click();
  await expect(line).toHaveCount(1);
  await expect(turn.getByRole("button", { name: "Send review (1)" })).toBeEnabled();
});

test("GUI turn review of a long file keeps only nearby lines in the page and still reviews every line", async ({ page }) => {
  test.slow();
  const title = "Audit agent refactor";
  const lineCount = 2_000;
  const card = turnDiffCards(page, "src/long.ts");
  await page.addInitScript((diff) => {
    Object.assign(window, {
      __harnessTurnDiffs: {
        "audit-agent-refactor": [{
          turnId: "audit-turn-long",
          anchorMessageId: "agent-user-1",
          cwd: "/Users/auditor/Projects/halv",
          createdAt: new Date().toISOString(),
          revertible: true,
          diff,
        }],
      },
    });
  }, [
    "diff --git a/src/long.ts b/src/long.ts",
    "--- /dev/null",
    "+++ b/src/long.ts",
    `@@ -0,0 +1,${lineCount} @@`,
    ...Array.from({ length: lineCount }, (_, n) => `+export const LONG_LINE_${n + 1} = ${n + 1};`),
  ].join("\n"));
  await page.goto(HARNESS_URL);
  await sidebarConversation(page, title).click();
  await card.getByRole("button", { name: "Comment on lines" }).click();
  const box = card.locator("[data-review-lines]");
  const rows = box.locator(".diff-line");
  const line = (n: number) => card.getByRole("button", { name: new RegExp(`LONG_LINE_${n} = ${n};`) });

  // Only the lines in and near the 320 px box are in the page.
  await expect(line(1)).toBeVisible();
  expect(await rows.count()).toBeLessThan(80);
  await expect(line(lineCount)).toHaveCount(0);
  // Short lines still fill the box: tints, hover and the hunk header reach its edge.
  const widths = await box.evaluate((el) => ({
    box: el.clientWidth,
    hunk: el.querySelector<HTMLElement>(".diff-hunk-header")!.offsetWidth,
    row: el.querySelector<HTMLElement>(".diff-line")!.offsetWidth,
    scroll: el.scrollWidth,
  }));
  expect(widths).toEqual({ box: widths.box, hunk: widths.box, row: widths.box, scroll: widths.box });
  // The spacers keep the full scroll height: 2,000 lines of 24 px and the hunk header.
  expect(await box.evaluate((el) => el.scrollHeight)).toBeGreaterThanOrEqual(lineCount * 24);

  // Scrolling to the end brings the last lines in and takes the first ones out.
  await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(line(lineCount)).toBeVisible();
  await expect(line(1)).toHaveCount(0);
  expect(await rows.count()).toBeLessThan(80);
  await line(lineCount).click();
  const lastComment = card.getByRole("textbox", { name: `Review comment for line ${lineCount}` });
  await expect(lastComment).toBeFocused();
  await lastComment.fill("Last line");

  // Back at the top, the first line takes a comment too.
  await box.evaluate((el) => { el.scrollTop = 0; });
  await expect(lastComment).toHaveCount(0);
  await line(1).click();
  await card.getByRole("textbox", { name: "Review comment for line 1" }).fill("First line");

  // A selected line scrolling back into view shows its editor without taking the focus.
  const firstComment = card.getByRole("textbox", { name: "Review comment for line 1" });
  await expect(firstComment).toBeFocused();
  await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(line(lineCount)).toBeVisible();
  await expect(card.getByRole("textbox", { name: `Review comment for line ${lineCount}` })).toHaveCount(0);
  await line(lineCount).click();
  await expect(lastComment).toHaveValue("Last line");
  // Wait for each scroll to render, or both land in one scroll event and the
  // editor never leaves the page.
  await box.evaluate((el) => { el.scrollTop = 0; });
  await expect(line(1)).toBeVisible();
  await expect(lastComment).toHaveCount(0);
  await box.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(lastComment).toBeVisible();
  await expect(lastComment).not.toBeFocused();

  // Drafts on lines outside the window are still sent, in line order.
  await card.getByRole("button", { name: "Send review (2)" }).click();
  await expect.poll(() => page.evaluate(() =>
    (window as Window & {
      __harnessChatSends?: { text: string }[];
    }).__harnessChatSends?.map(({ text }) => text),
  )).toEqual([
    "Address this code review feedback for turn audit-turn-long:\n\n" +
      "- src/long.ts:1 (new): First line\n" +
      `- src/long.ts:${lineCount} (new): Last line`,
  ]);
});
