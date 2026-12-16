import { expect, test, type Page } from "@playwright/test";
import type { TurnToolCall } from "../../src/types.ts";

// DOM assertions only (no baseline): the commands of an earlier turn stay
// with their user message. The mock IPC gives the rows that Rust saves; the
// Rust tests cover the database.

const HARNESS_URL = "/ux-audit.html?scenario=normal";
const CONVERSATION = "Onboarding copy ideas";
const OTHER_CONVERSATION = "Model capability notes";
const FIRST_PROMPT = "Run the first checks";
const SECOND_PROMPT = "Now explain the result";
// ChatComposer ignores a submit for 300 ms after a turn ends; a margin is added.
const SEND_GRACE_MS = 400;

const prompt = (page: Page, text: string) =>
  page.locator("article[data-message-id]", { hasText: text });

const history = (page: Page) => page.locator("[data-turn-tool-calls]");

async function send(page: Page, text: string) {
  await page.waitForTimeout(SEND_GRACE_MS);
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(prompt(page, text)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
}

async function reopen(page: Page) {
  const sidebar = (title: string) =>
    page.locator(".group button", { hasText: title }).first();
  await sidebar(OTHER_CONVERSATION).click();
  await expect(prompt(page, FIRST_PROMPT)).toHaveCount(0);
  await sidebar(CONVERSATION).click();
  await expect(prompt(page, FIRST_PROMPT)).toHaveCount(1);
}

// Saves the rows as Rust does, with the stored ID of the user message.
async function saveCalls(page: Page, text: string, calls: Partial<TurnToolCall>[]) {
  await page.evaluate(
    async ([title, content, rows]) => {
      const { ipc } = await import("/src/ipc.ts" as string);
      const conversations = await ipc.storage.listConversations({});
      const conversation = conversations.find(
        (item: { title: string }) => item.title === title,
      );
      const messages = await ipc.storage.getMessages({ conversationId: conversation.id });
      const user = messages.find((item: { content: string }) => item.content === content);
      const target = window as typeof window & {
        __harnessTurnToolCalls?: Record<string, unknown[]>;
      };
      target.__harnessTurnToolCalls = {
        [conversation.id]: (rows as object[]).map((row) => ({
          turnId: user.id,
          anchorMessageId: user.id,
          createdAt: user.createdAt,
          toolKind: "shell",
          cwd: "/tmp/halv",
          tail: "",
          truncatedOutput: false,
          ...row,
        })),
      };
    },
    [CONVERSATION, text, calls] as const,
  );
}

async function openWithHistory(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("halv.connectGateDismissed", "1");
  });
  await page.goto(HARNESS_URL);
  await page.locator(".group button", { hasText: CONVERSATION }).first().click();
  await send(page, FIRST_PROMPT);
  await saveCalls(page, FIRST_PROMPT, [
    { callId: "lint", command: "pnpm lint", status: "completed", exitCode: 0, wallTimeMs: 1_200 },
    { callId: "test", command: "pnpm test", status: "failed", exitCode: 1, tail: "1 test failed" },
    { callId: "build", command: "pnpm build", status: "running" },
  ]);
}

test("the commands of an earlier turn stay behind one line after the next send", async ({ page }) => {
  await openWithHistory(page);
  await reopen(page);
  // The last turn shows its cards.
  await expect(history(page)).toHaveCount(0);
  await expect(page.locator("details summary code", { hasText: "pnpm lint" })).toBeVisible();

  await send(page, SECOND_PROMPT);
  const line = history(page);
  await expect(line).toHaveCount(1);
  await expect(line.locator("summary").first()).toContainText("3 actions");
  // The command that has no result counts as failed: the turn stopped it.
  await expect(line.locator("summary").first()).toContainText("2 failed");
  await expect(line.locator("summary code")).toHaveCount(0);

  await line.locator("summary").first().click();
  await expect(line.locator("summary code")).toHaveText(["pnpm lint", "pnpm test", "pnpm build"]);
  const failed = line.locator("details", { hasText: "pnpm test" });
  await expect(failed.locator("summary")).toContainText("exit 1");
  await failed.locator("summary").click();
  await expect(failed.locator("[data-command-output]")).toContainText("1 test failed");
  // A card inside opens and closes without closing the line.
  await failed.locator("summary").click();
  await expect(line.locator("summary code")).toHaveCount(3);

  const order = await page.evaluate(([first, second]) => {
    const article = (text: string) =>
      [...document.querySelectorAll("article[data-message-id]")].find((node) =>
        node.textContent?.includes(text),
      )!;
    const group = document.querySelector("[data-turn-tool-calls]")!;
    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return follows(article(first), group) && follows(group, article(second));
  }, [FIRST_PROMPT, SECOND_PROMPT] as const);
  expect(order).toBe(true);
});

test("the keyboard opens the commands of an earlier turn", async ({ page }) => {
  await openWithHistory(page);
  await send(page, SECOND_PROMPT);
  await reopen(page);
  const summary = history(page).locator("summary").first();
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(history(page).locator("summary code")).toHaveCount(3);
});

test("the conversation opens when its command history does not load", async ({ page }) => {
  await openWithHistory(page);
  await page.evaluate(() => {
    (window as typeof window & { __harnessTurnToolCallsFail?: boolean })
      .__harnessTurnToolCallsFail = true;
  });
  await reopen(page);
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await expect(page.locator("details summary code", { hasText: "pnpm lint" })).toHaveCount(0);
});
