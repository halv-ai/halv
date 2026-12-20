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

// The reply grows below the message and the chat follows it. A test that
// measures or scrolls the message waits for the end of the turn.
async function sendAndWait(page: Page, text: string) {
  await send(page, text);
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
}

const message = (page: Page, text: string) =>
  page.locator("article[data-message-id]", { hasText: text });

const height = async (page: Page) =>
  (await page.locator("[data-message-fold]").boundingBox())!.height;

test("a long user message folds, and its button opens and closes it", async ({ page }) => {
  await openConversation(page);
  await sendAndWait(page, LONG_TEXT);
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
  await sendAndWait(page, LONG_TEXT);
  await page.getByRole("link", { name: "the last line" }).focus();
  await expect(page.locator("[data-message-fold]")).toHaveAttribute("data-message-fold", "open");
  await expect(page.getByRole("link", { name: "the last line" })).toBeInViewport();
});

test("the find bar shows its match in a folded message", async ({ page }) => {
  await openConversation(page);
  await sendAndWait(page, LONG_TEXT);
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

async function attachImage(page: Page) {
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
}

test("lines in a list and hard breaks show with no empty rows", async ({ page }) => {
  await openConversation(page);
  await send(page, "First line  \nSecond line");
  const text = message(page, "First line").locator(".markdown-body-user p");
  expect((await text.boundingBox())!.height).toBeLessThan(3 * 18);
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await page.waitForTimeout(SEND_GRACE_MS);
  await send(page, "- one\nsecond row");
  const item = message(page, "second row").locator(".markdown-body-user li");
  expect((await item.boundingBox())!.height).toBeGreaterThan(2 * 18);
});

test("an attached image opens in a large view and gives the focus back", async ({ page }) => {
  await openConversation(page);
  await attachImage(page);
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
  await expect(open).toBeFocused();
});

test("a held Enter opens the large image and keeps it open", async ({ page }) => {
  await openConversation(page);
  await attachImage(page);
  await send(page, "Look at this screen");
  const open = page.getByRole("button", { name: "Enlarge screen.png" });
  const dialog = page.getByRole("dialog", { name: "screen.png" });
  const close = dialog.getByRole("button", { name: "Close" });

  await open.focus();
  await page.keyboard.down("Enter");
  await expect(close).toBeFocused();
  for (let repeat = 0; repeat < 20; repeat += 1) {
    await page.keyboard.down("Enter");
    await expect(close).toBeFocused();
  }
  await page.keyboard.up("Enter");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
});

// A turn is running and a force push awaits approval. The message has an
// attached image.
async function awaitApprovalWithImage(page: Page) {
  await page.addInitScript(() => {
    (window as typeof window & { __harnessHoldOrdinaryChat?: boolean })
      .__harnessHoldOrdinaryChat = true;
  });
  await openConversation(page);
  await attachImage(page);
  await send(page, "Look at this screen");
  await page.evaluate(async () => {
    const [send] = (window as typeof window & {
      __harnessChatSends?: { conversationId: string }[];
    }).__harnessChatSends!;
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath);
    await emitHarnessEvent("chat_delta", {
      conversationId: send.conversationId,
      kind: "tool_call",
      callId: "push",
      toolKind: "shell",
      command: "git push --force",
      cwd: "/tmp/halv",
      status: "awaiting_approval",
    });
  });
  const approve = page.locator(
    "[data-approval-card='current'] [data-approval-action='approve']",
  );
  await expect(approve).toBeInViewport();
  return approve;
}

test("a key after a click on the large image does not decide the command behind it", async ({ page }) => {
  const approve = await awaitApprovalWithImage(page);
  const stop = page.getByRole("button", { name: "Stop" }).first();
  const dialog = page.getByRole("dialog", { name: "screen.png" });
  const open = page.getByRole("button", { name: "Enlarge screen.png" });
  await page.evaluate(() => {
    // WebKit goes back in the history on Backspace. The app gets the key
    // before this listener, which only keeps the page.
    window.addEventListener("keydown", (event) => {
      if (event.key === "Backspace") event.preventDefault();
    });
    document.addEventListener("click", (event) => {
      const button = (event.target as Element).closest("[data-approval-action]");
      if (button) document.body.dataset.decided = "true";
    }, true);
  });

  for (const key of ["Backspace", "Enter", "Escape"]) {
    await open.click();
    await dialog.locator("[data-enlarged-image]").click();
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press(key);
    // Enter presses Close, and Escape closes the view. Backspace does nothing.
    await expect(dialog).toHaveCount(key === "Backspace" ? 1 : 0);

    // The app ignores the key also when the dialog loses the focus.
    if (key !== "Backspace") await open.click();
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.press(key);
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
  }
  await expect(page.locator("body[data-decided]")).toHaveCount(0);
  await expect(approve).toBeEnabled();
  await expect(stop).toBeVisible();
});

const toolDecisions = (page: Page) =>
  page.evaluate(() =>
    (window as typeof window & {
      __harnessToolDecisions?: { callId: string; decision: string }[];
    }).__harnessToolDecisions ?? [],
  );

test("a held key after the large image closes does not decide the command behind it", async ({ page }) => {
  const approve = await awaitApprovalWithImage(page);
  const dialog = page.getByRole("dialog", { name: "screen.png" });
  const close = dialog.getByRole("button", { name: "Close" });
  const open = page.getByRole("button", { name: "Enlarge screen.png" });
  await page.evaluate(() => {
    // WebKit goes back in the history on Backspace.
    window.addEventListener("keydown", (event) => {
      if (event.key === "Backspace") event.preventDefault();
    });
  });

  for (const key of ["Enter", "Backspace"]) {
    await open.click();
    await expect(close).toBeFocused();
    await page.keyboard.down(key);
    if (key === "Enter") {
      // Enter presses Close, and the focus goes back to the image at once.
      await expect(dialog).toHaveCount(0);
      await expect(open).toBeFocused();
    } else {
      await close.click();
      await expect(dialog).toHaveCount(0);
    }
    // The key is held and repeats. Each repeat finds no dialog and no
    // focused control, as in a frame after the view closes.
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    for (let repeat = 0; repeat < 10; repeat += 1) {
      await page.keyboard.down(key);
    }
    await page.keyboard.up(key);
  }
  expect(await toolDecisions(page)).toEqual([]);
  await expect(approve).toBeEnabled();

  // One press with no dialog still approves.
  await page.keyboard.press("Enter");
  await expect.poll(() => toolDecisions(page)).toEqual([
    { callId: "push", decision: "approved" },
  ]);
});

test("a held Escape after the large image closes does not stop the turn", async ({ page }) => {
  const approve = await awaitApprovalWithImage(page);
  const stop = page.getByRole("button", { name: "Stop" }).first();
  const dialog = page.getByRole("dialog", { name: "screen.png" });
  const open = page.getByRole("button", { name: "Enlarge screen.png" });
  await page.evaluate(() => {
    const cancels = { count: 0 };
    (window as typeof window & { __cancels?: typeof cancels }).__cancels = cancels;
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && event.defaultPrevented) cancels.count += 1;
    });
  });
  const handledEscapes = () =>
    page.evaluate(() =>
      (window as typeof window & { __cancels?: { count: number } }).__cancels!.count,
    );

  for (const blur of [false, true]) {
    await open.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.down("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    // The repeats reach the image button, or nothing when the focus is lost.
    if (blur) await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    for (let repeat = 0; repeat < 10; repeat += 1) {
      await page.keyboard.down("Escape");
    }
    await page.keyboard.up("Escape");
    await expect(stop).toBeVisible();
    await expect(approve).toBeEnabled();
  }
  expect(await handledEscapes()).toBe(0);
  expect(await toolDecisions(page)).toEqual([]);

  // One new press still stops the turn.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
});

test("after the large image closes, Backspace denies and Escape stops the turn", async ({ page }) => {
  await awaitApprovalWithImage(page);
  const dialog = page.getByRole("dialog", { name: "screen.png" });
  const open = page.getByRole("button", { name: "Enlarge screen.png" });
  await page.evaluate(() => {
    // WebKit goes back in the history on Backspace.
    window.addEventListener("keydown", (event) => {
      if (event.key === "Backspace") event.preventDefault();
    });
  });
  await open.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());

  await page.keyboard.press("Backspace");
  await expect.poll(() => toolDecisions(page)).toEqual([
    { callId: "push", decision: "denied" },
  ]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
});

test("a click outside the large image gives the focus back, so Enter does not decide the command", async ({ page }) => {
  const approve = await awaitApprovalWithImage(page);
  const dialog = page.getByRole("dialog", { name: "screen.png" });
  const open = page.getByRole("button", { name: "Enlarge screen.png" });

  for (const clickImageFirst of [false, true]) {
    await open.click();
    if (clickImageFirst) await dialog.locator("[data-enlarged-image]").click();
    // The dark backdrop, outside the image.
    await page.mouse.click(4, 4);
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();

    // Enter presses the focused image and opens the view again.
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
  }
  expect(await toolDecisions(page)).toEqual([]);
  await expect(approve).toBeEnabled();
});

// The message header kept "You" and "7h ago" in every language (QA of #369).
// This reply names its model; a reply without one gets "Assistant", whose
// catalog value the unit tests check.
for (const expected of [
  { locale: "pt-BR", intl: "pt-BR", you: "Você" },
  { locale: "es", intl: "es-ES", you: "Tú" },
  { locale: "de", intl: "de-DE", you: "Du" },
  { locale: "ja", intl: "ja-JP", you: "あなた" },
] as const) {
  test(`the message header reads in the app locale (${expected.locale})`, async ({ page }, testInfo) => {
    await openConversation(page);
    const question = message(page, "What should a first-run checklist prioritize?");
    const reply = message(page, "Prioritize live prerequisites in order");
    await expect(question).toContainText("You");
    for (const article of [question, reply]) {
      await expect(article.locator("time").first()).toHaveText(/^\d+(m|h|d|w|mo|y) ago$/);
    }
    const createdAt = (await reply.locator("time").first().getAttribute("datetime"))!;
    await page.evaluate(async (locale) => {
      const path = "/src/i18n/runtime.tsx";
      const { setActiveLocale } = (await import(path)) as typeof import("../../src/i18n/runtime");
      setActiveLocale(locale);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, expected.locale);
    const shown = await page.evaluate(async ({ createdAt, intl }) => {
      const path = "/src/format.ts";
      const { formatRelativeTimeIn } = (await import(path)) as typeof import("../../src/format");
      return formatRelativeTimeIn(createdAt, intl);
    }, { createdAt, intl: expected.intl });
    await expect(question.locator(".chat-turn-identity")).toHaveText(expected.you);
    await expect(reply.locator("time").first()).toHaveText(shown!);
    for (const article of [question, reply]) {
      await expect(article.locator("time").first()).not.toHaveText(/\bago\b|just now/);
    }
    const path = testInfo.outputPath(`message-header-${expected.locale}.png`);
    await question.locator("..").screenshot({ path, animations: "disabled" });
    await testInfo.attach(`message header (${expected.locale})`, { path, contentType: "image/png" });
  });
}
