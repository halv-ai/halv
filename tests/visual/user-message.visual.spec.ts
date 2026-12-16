import { expect, test, type Page } from "@playwright/test";

// DOM assertions only (no baseline): the fold of a long user message, its
// line breaks, and the enlarged view of an attached image.

const HARNESS_URL = "/ux-audit.html?scenario=normal";
const CONVERSATION = "Onboarding copy ideas";
// ChatComposer ignores a submit for 300 ms after a turn ends; a margin is added.
const SEND_GRACE_MS = 400;
const LONG_TEXT = [
  "The build log",
  ...Array.from({ length: 40 }, (_, index) => `step ${index + 1} is complete`),
  "[the last line](https://example.com/log)",
].join("\n");

async function openConversation(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("halv.connectGateDismissed", "1");
  });
  await page.goto(HARNESS_URL);
  await page.locator(".group button", { hasText: CONVERSATION }).first().click();
  await page.waitForTimeout(SEND_GRACE_MS);
}

async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send message" }).first().click();
}

const message = (page: Page, text: string) =>
  page.locator("article[data-message-id]", { hasText: text });

const height = async (page: Page) =>
  (await page.locator("[data-message-fold]").boundingBox())!.height;

test("a long user message folds, and its button opens and closes it", async ({ page }) => {
  await openConversation(page);
  await send(page, LONG_TEXT);
  const row = message(page, "The build log");
  const fold = row.locator("[data-message-fold]");
  await expect(fold).toHaveAttribute("data-message-fold", "closed");
  expect(await height(page)).toBeLessThanOrEqual(240);

  const button = row.getByRole("button", { name: "Show full message" });
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.click();
  // Each of the 42 lines has its own row.
  expect(await height(page)).toBeGreaterThan(42 * 18);
  await row.getByRole("button", { name: "Show less" }).click();
  expect(await height(page)).toBeLessThanOrEqual(240);
});

test("the keyboard opens the fold when it reaches a link in it", async ({ page }) => {
  await openConversation(page);
  await send(page, LONG_TEXT);
  await page.getByRole("link", { name: "the last line" }).focus();
  await expect(page.locator("[data-message-fold]")).toHaveAttribute("data-message-fold", "open");
  await expect(page.getByRole("link", { name: "the last line" })).toBeInViewport();
});

test("the find bar shows its match in a folded message", async ({ page }) => {
  await openConversation(page);
  await send(page, LONG_TEXT);
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in task" }).fill("step 38");
  await expect(message(page, "The build log")).toHaveAttribute("data-task-find-current", "true");
  expect(await height(page)).toBeGreaterThan(42 * 18);
  await page.keyboard.press("Escape");
  await expect.poll(() => height(page)).toBeLessThanOrEqual(240);
});

test("a short user message keeps its line breaks and has no fold", async ({ page }) => {
  await openConversation(page);
  await send(page, "First short line\nSecond short line\nThird short line");
  const text = message(page, "First short line").locator(".markdown-body-user p");
  await expect(text).toHaveCount(1);
  expect((await text.boundingBox())!.height).toBeGreaterThan(3 * 18);
  await expect(page.locator("[data-message-fold]")).toHaveCount(0);
});

test("an attached image opens in a large view and gives the focus back", async ({ page }) => {
  await openConversation(page);
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 2_400;
    canvas.height = 1_800;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#3b82f6";
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await page.locator("input[type=file]").first().setInputFiles({
    name: "screen.png",
    mimeType: "image/png",
    buffer: Buffer.from(image, "base64"),
  });
  await send(page, "Look at this screen");
  const open = page.getByRole("button", { name: "Enlarge screen.png" });
  const small = (await open.boundingBox())!;
  await open.click();

  const dialog = page.getByRole("dialog", { name: "screen.png" });
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  const large = (await dialog.locator("[data-enlarged-image]").boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(large.height).toBeGreaterThan(small.height * 1.5);
  expect(large.y + large.height).toBeLessThanOrEqual(viewport.height);
  expect(large.x + large.width).toBeLessThanOrEqual(viewport.width);
  expect(large.width / large.height).toBeCloseTo(4 / 3, 1);
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();

  // Escape closes only the view: the app does not get the key.
  await page.evaluate(() => {
    window.addEventListener("keydown", () => {
      document.body.dataset.leakedKey = "true";
    });
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(page.locator("body[data-leaked-key]")).toHaveCount(0);

  await open.click();
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
});
