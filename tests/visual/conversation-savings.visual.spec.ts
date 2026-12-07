import { expect, test, type Locator, type Page } from "@playwright/test";
import type { ipc as Ipc } from "../../src/ipc";
import type { StoredMessage } from "../../src/types";
import { openVisualState } from "./capture";

const CHAT = "audit-markdown";
const REPLY = "markdown-assistant-1";
const RECEIPT = ".chat-turn-receipt";
const TOTAL = "[data-conversation-savings]";
const MEASURED = ".chat-turn-measured";
const snapshot = {
  tokensSaved: 2_870,
  savingsUsd: 0.08,
  pricingSource: "model_table",
  cruxTokensSaved: 0,
  cruxIncludedInTotal: true,
  cachedTokens: null,
  savingsSource: null,
  usdMethod: "effective_rate",
} satisfies Partial<StoredMessage>;

type ReceiptWindow = Window & { __installReceiptRows?: () => Promise<void> };

async function installReceiptRows(
  page: Page,
  replyId: string,
  conversationId: string,
  row: Partial<StoredMessage>,
  live = false,
) {
  await page.addInitScript(({ replyId, conversationId, row, live }) => {
    localStorage.setItem("halv.connectGateDismissed", "1");
    (window as ReceiptWindow).__installReceiptRows = async () => {
      const path = new URL("/src/ipc.ts", location.href).href;
      const { ipc }: { ipc: typeof Ipc } = await import(path);
      const read = ipc.storage.getMessages;
      ipc.storage.getMessages = async (args) => (await read(args)).map((message) => {
        if (message.id === replyId) return { ...message, ...row };
        if (!live || message.role !== "assistant" || message.error || args.conversationId !== conversationId) {
          return message;
        }
        const retry = message.id.startsWith("audit-assistant-retry-");
        return {
          ...message,
          ...row,
          usdMethod: retry ? "input_once" : "mixed",
          savingsUsd: retry ? 0.03 : 0.12,
          tokensSaved: retry ? 910 : 3_400,
        };
      });
    };
  }, { replyId, conversationId, row, live });
  // Install the storage reply override after the fixture transport and before React mounts.
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({ response, body: body.replace(install, `${install}\n  await window.__installReceiptRows();`) });
  });
}

async function openChat(page: Page, overrides: Partial<StoredMessage> = {}, live = false) {
  await installReceiptRows(page, REPLY, CHAT, { ...snapshot, ...overrides }, live);
  await openVisualState(page, "chat-active");
}

const cases: Array<[string, Partial<StoredMessage>, boolean]> = [
  ["Headroom + RTK without a usage row", { usdMethod: "mixed" }, true],
  ["Headroom + RTK with measured usage", { usdMethod: "mixed", savingsSource: "measured", cachedTokens: 80 }, true],
  ["RTK alone without a usage row", { usdMethod: "input_once" }, true],
  ["RTK alone with measured usage", { usdMethod: "input_once", savingsSource: "measured", cachedTokens: 80 }, true],
  ["effective prompt rate", {}, true],
  ["default prompt mix", { usdMethod: "default_mix" }, true],
  ["legacy Headroom", { pricingSource: "headroom", usdMethod: null }, true],
  ["legacy row without measurement evidence", { pricingSource: "model_table", usdMethod: null }, false],
  ["zero dollars", { usdMethod: "mixed", savingsUsd: 0, tokensSaved: 0 }, false],
  ["Headroom with estimated Crux", { usdMethod: "mixed", cruxTokensSaved: 420 }, false],
  ["Crux priced once, even with a measured usage row", { usdMethod: "input_once", cruxTokensSaved: 2_870, savingsSource: "measured" }, false],
  ["usage is not measurement", { usdMethod: "input_once", savingsSource: "usage", cachedTokens: 80 }, false],
];

for (const [name, overrides, measured] of cases) {
  test(`Dense receipt and total: ${name}`, async ({ page }) => {
    await openChat(page, overrides);
    const reply = page.locator(`article[data-message-id="${REPLY}"]`);
    await expect(reply).toBeVisible();
    const receipt = reply.locator(RECEIPT);
    const total = page.locator(TOTAL);
    if (measured) {
      await expect(receipt).toBeVisible();
      await expect(receipt).toContainText("↓ $0.08 saved · 2.9K tokens kept out");
      await expect(receipt.locator(MEASURED)).toHaveText("measured");
      await expect(total).toBeVisible();
      await expect(total.locator(".chat-console-savings-full")).toHaveText("≈ $0.08 saved in this conversation");
      await expect(total.locator(MEASURED)).toHaveText("measured");
    } else {
      await expect(receipt).toHaveCount(0);
      await expect(total).toHaveCount(0);
    }
    await expect(page.locator(RECEIPT)).toHaveCount(measured ? 1 : 0);
  });
}

test("Dense savings follow committed Send and Retry replies in the active conversation", async ({ page }) => {
  await openChat(page, {}, true);
  const total = page.locator(`${TOTAL} .chat-console-savings-full`);
  const receipts = page.locator(RECEIPT);
  const articles = page.locator("article[data-message-id]");
  const original = page.locator(`article[data-message-id="${REPLY}"] ${RECEIPT}`);
  const liveReply = articles.filter({ has: page.locator(".streaming-caret") });
  const sendReply = page.locator('article[data-message-id^="audit-assistant-"]:not([data-message-id^="audit-assistant-retry-"])').filter({ hasText: "Browser audit response" });
  const retryReply = page.locator('article[data-message-id^="audit-assistant-retry-"]');
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const expectTotal = (amount: string) => expect(total).toHaveText(`≈ ${amount} saved in this conversation`);
  const expectStreaming = async (amount: string, count: number) => {
    await expect(liveReply).toContainText("Browser audit response");
    await expect(liveReply.locator(RECEIPT)).toHaveCount(0);
    await expect(receipts).toHaveCount(count);
    await expectTotal(amount);
  };
  const send = async (text: string) => {
    await composer.fill(text);
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
  };

  await expect(original).toContainText("$0.08");
  await send("Check the saved Send receipt");
  await expectStreaming("$0.08", 1);
  await expect(sendReply.locator(RECEIPT)).toContainText("↓ $0.12 saved · 3.4K tokens kept out");
  await expectTotal("$0.20");

  // Advance past the composer's Stop-click guard and give the next turn its own ID.
  await page.clock.setFixedTime(new Date(await page.evaluate(() => Date.now() + 1_000)));
  await page.evaluate(() => Reflect.set(window, "__harnessChatStreamFailure", {
    deltas: [], error: "Fixture failure before savings are stored",
  }));
  await send("Retry this turn");
  const failure = articles.filter({ hasText: "Fixture failure before savings are stored" });
  const retry = failure.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(failure.locator(RECEIPT)).toHaveCount(0);
  await expectTotal("$0.20");
  await retry.click();
  await expectStreaming("$0.20", 2);
  await expect(retryReply.locator(RECEIPT)).toContainText("↓ $0.03 saved · 910 tokens kept out");
  await expect(failure).toHaveCount(0);
  await expect(receipts).toHaveCount(3);
  await expectTotal("$0.23");

  const conversation = (title: string) => page.locator(".group button", { hasText: title }).first();
  await conversation("Release checklist").click();
  await expect(articles.filter({ hasText: "Build the frontend" })).toBeVisible();
  await expect(receipts).toHaveCount(0);
  await expect(page.locator(TOTAL)).toHaveCount(0);

  await conversation("Streaming markdown polish").click();
  await expect(original).toContainText("$0.08");
  await expect(sendReply.locator(RECEIPT)).toContainText("$0.12");
  await expect(retryReply.locator(RECEIPT)).toContainText("$0.03");
  await expect(receipts).toHaveCount(3);
  await expectTotal("$0.23");
});

async function expectClearOfDiffAndStatus(target: Locator, label: string) {
  const layout = await target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const rail = document.querySelector(".diff-rail-open")!.getBoundingClientRect();
    const status = document.querySelector('[aria-label="Status bar"]')!.getBoundingClientRect();
    const top = document.querySelector("[data-app-header]")!.getBoundingClientRect().bottom;
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    const points = [[x, y], [x, box.top + 2], [x, box.bottom - 2], [box.left + 2, y], [box.right - 2, y]];
    return {
      box: box.toJSON(),
      top,
      bottom: status.top,
      width: document.documentElement.clientWidth,
      overlap: {
        x: Math.min(box.right, rail.right) - Math.max(box.left, rail.left),
        y: Math.min(box.bottom, rail.bottom) - Math.max(box.top, rail.top),
      },
      hits: points.map(([px, py]) => element.contains(document.elementFromPoint(px, py))),
    };
  });
  const { box, top, bottom, width, overlap, hits } = layout;
  expect.soft(box.top, `${label} below the header`).toBeGreaterThanOrEqual(top);
  expect.soft(box.bottom, `${label} above the status bar`).toBeLessThanOrEqual(bottom);
  expect.soft(box.left, `${label} inside the left edge`).toBeGreaterThanOrEqual(0);
  expect.soft(box.right, `${label} inside the right edge`).toBeLessThanOrEqual(width);
  expect.soft(Math.min(overlap.x, overlap.y), `${label} does not intersect Diff`).toBeLessThanOrEqual(0);
  expect.soft(hits, `${label} wins the hit test at the center and all four edges`).toEqual(Array(5).fill(true));
}

// DOM visibility alone passes for text clipped by a scrollport. Check each painted line.
async function expectInsideDock(target: Locator, label: string, text = false) {
  const hits = await target.evaluate((element, text) => {
    const region = element.closest(".diff-rail-open, .terminal-frame")!.getBoundingClientRect();
    const status = document.querySelector('[aria-label="Status bar"]')!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const boxes = text ? Array.from(range.getClientRects()) : [element.getBoundingClientRect()];
    return boxes.map((box) => {
      const x = (box.left + box.right) / 2;
      const y = (box.top + box.bottom) / 2;
      const points = [[x, y], [x, box.top + 2], [x, box.bottom - 2], [box.left + 2, y], [box.right - 2, y]];
      return {
        inside: box.top >= region.top && box.bottom <= Math.min(region.bottom, status.top)
          && box.left >= region.left && box.right <= region.right,
        hits: points.map(([px, py]) => element.contains(document.elementFromPoint(px, py))),
      };
    });
  }, text);
  expect.soft(hits.length, `${label} has a rectangle`).toBeGreaterThan(0);
  for (const line of hits) {
    expect.soft(line.inside, `${label} fits inside the dock and above the status bar`).toBe(true);
    expect.soft(line.hits, `${label} wins the hit test at the center and all four edges`).toEqual(Array(5).fill(true));
  }
}

async function expectInitialEmptyDock(page: Page, draft: string) {
  const rail = page.locator(".diff-rail-open");
  const emptyTitle = rail.getByText("No terminal panes", { exact: true });
  const emptyHelp = rail.getByText("Open a terminal pane to review its changes.", { exact: true });
  const launcherTitle = page.locator(".terminal-empty-state strong", { hasText: "Open agent terminal" });
  await expectInsideDock(emptyTitle, `Diff empty title (${draft})`, true);
  await expectInsideDock(emptyHelp, `Diff empty instructions (${draft})`, true);
  await expectInsideDock(launcherTitle, `Terminal launcher title (${draft})`, true);
}

async function exerciseDockControls(page: Page, browserName: string) {
  // Option+Tab includes buttons with the default WebKit keyboard settings.
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const rail = page.locator(".diff-rail-open");
  const close = rail.getByRole("button", { name: "Close diff rail" });
  await expectInsideDock(close, "Close Diff before scrolling");
  await page.keyboard.press(tab);
  await expect(rail.getByRole("button", { name: /^(Expand|Collapse) all$/ })).toBeFocused();
  await page.keyboard.press(tab);
  await expect(close).toBeFocused();
  await page.keyboard.press(tab);
  await expect(rail.getByRole("button", { name: "Unified" })).toBeFocused();
  const split = rail.getByRole("button", { name: "Split", exact: true });
  await page.keyboard.press(tab);
  await expect(split).toBeFocused();
  await expectInsideDock(split, "Split after tabbing through Diff");
  await split.click();
  await expect(split).toHaveAttribute("aria-pressed", "true");
  const scope = rail.getByRole("combobox", { name: "Diff scope" });
  await scope.selectOption("branch");
  const reference = rail.getByRole("textbox", { name: "branch reference" });
  await reference.fill("main");
  await expectInsideDock(reference, "Diff reference after scrolling");
  await expect(rail.getByRole("button", { name: "Load", exact: true })).toBeEnabled();
  await scope.selectOption("working_tree");
  await close.click();
  await expect(rail).toHaveCount(0);
  await page.getByRole("button", { name: "Review changes", exact: true }).press("Enter");
  await expect(rail).toBeFocused();
  await expectInitialEmptyDock(page, "reopened Diff");

  const terminal = page.locator(".terminal-empty-state");
  const terminalHelp = terminal.getByText("Choose Claude, Codex, Kimi, GLM, or Grok for this project.", { exact: true });
  await terminalHelp.scrollIntoViewIfNeeded();
  await expectInsideDock(terminalHelp, "Terminal launcher instructions after scrolling", true);
  const openAgent = terminal.getByRole("button", { name: "Open agent terminal", exact: true });
  await openAgent.scrollIntoViewIfNeeded();
  await expectInsideDock(openAgent, "Open agent terminal action after scrolling");
  await openAgent.click();
  const dialog = page.getByRole("dialog", { name: "Agent sessions" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close agent sessions" }).click();
  const openShell = terminal.getByRole("button", { name: /^Open shell in / });
  await openShell.scrollIntoViewIfNeeded();
  await expectInsideDock(openShell, "Open shell action after scrolling");
  await openShell.click();
  await expect(page.locator(".terminal-pane")).toBeVisible();
}

for (const theme of ["light", "dark"]) {
  for (const font of [14, 20]) {
    for (const [width, height] of [[900, 640], [1200, 800]]) {
      test(`project chat fits above the status bar with Diff at ${width}×${height}, ${font}px, ${theme}`, async ({ page, browserName }) => {
        await page.setViewportSize({ width, height });
        await page.addInitScript((size) => {
          localStorage.setItem("halv.uiFontSize", String(size));
          localStorage.setItem("halv.mobile-hint.v1", "dismissed");
        }, font);
        await installReceiptRows(page, "release-assistant-1", "audit-release", { ...snapshot, usdMethod: "mixed" });
        await openVisualState(page, "chat-chatgpt-only", `flags=defaults&theme=${theme}`);
        await expect(page.locator("html")).toHaveCSS("font-size", `${font}px`);
        const projects = page.getByRole("tree", { name: "Projects" });
        const history = projects.locator('[data-tree-key="workspace:primary-2"] > .project-tree-row');
        await history.hover();
        await history.getByTitle(/^Show history/).click();
        await projects.getByRole("treeitem", { name: /Release checklist/ }).click();
        const receipt = page.locator(`article[data-message-id="release-assistant-1"] ${RECEIPT}`);
        await expect(receipt).toContainText("↓ $0.08 saved · 2.9K tokens kept out");
        const total = page.locator(`[data-chat-workspace-header] ${TOTAL}`);
        await expect(total).toBeVisible();
        await expect(total).toContainText("$0.08");
        await expect(total.locator(MEASURED)).toHaveText("measured");

        const review = page.getByRole("button", { name: "Review changes", exact: true });
        if (theme === "light") await review.click();
        else {
          await review.focus();
          await page.keyboard.press("Enter");
        }
        const rail = page.locator(".diff-rail-open");
        await expect(rail).toBeFocused();
        const composer = page.getByRole("textbox", { name: "Message", exact: true });
        const send = page.getByRole("button", { name: "Send message", exact: true });
        const narrow = width === 900 && font === 20;
        const checkDraft = async (draft: string) => {
          await expect(page.locator(`${TOTAL}:visible`)).toHaveCount(1);
          await expect(total.locator(".chat-console-savings-short")).toHaveText("≈ $0.08 saved");
          await expect(total.locator(".chat-console-savings-full")).toBeHidden();
          await expectClearOfDiffAndStatus(total, `Measured total (${draft})`);
          await expectClearOfDiffAndStatus(send, `Send (${draft})`);
          await expectInitialEmptyDock(page, draft);
          await page.screenshot({ path: test.info().outputPath(`${draft}.png`) });
        };
        if (narrow) {
          await expect(composer).toHaveValue("");
          await expect(send).toBeDisabled();
          await checkDraft("empty");
        }
        await composer.fill("q");
        if (narrow) await checkDraft("short");
        await expect(send).toBeEnabled();
        await expectClearOfDiffAndStatus(total, "Measured total");
        await expectClearOfDiffAndStatus(composer, "Message input");
        await expectClearOfDiffAndStatus(send, "Send");

        if (narrow) {
          await composer.press("End");
          await composer.press("Shift+Enter");
          await expect(composer).toHaveValue("q\n");
          await expect(composer).toBeFocused();
          await checkDraft("multiline");
        }

        // Hold the send so Stop remains available for the geometry check.
        await page.evaluate(async () => {
          const path = new URL("/src/ipc.ts", location.href).href;
          const { ipc }: { ipc: typeof Ipc } = await import(path);
          const send = ipc.chat.send;
          const gate = new Promise<void>((resolve) => window.addEventListener("release-fit-send", () => resolve(), { once: true }));
          ipc.chat.send = async (args: Parameters<typeof send>[0]) => {
            await gate;
            return send(args);
          };
        });
        await composer.press("Enter");
        const stop = page.getByRole("button", { name: "Stop response", exact: true });
        await expect(stop).toBeEnabled();
        await expectClearOfDiffAndStatus(total, "Measured total during Send");
        await expectClearOfDiffAndStatus(stop, "Stop");
        if (narrow) {
          await expect(page.locator(`${TOTAL}:visible`)).toHaveCount(1);
          await expectInitialEmptyDock(page, "pending Send");
          await page.screenshot({ path: test.info().outputPath("stop.png") });
        }
        await page.evaluate(() => window.dispatchEvent(new Event("release-fit-send")));
        await expect(stop).toHaveCount(0);
        if (narrow) {
          // Restore Diff focus without scrolling either column.
          await rail.evaluate((element) => element.focus({ preventScroll: true }));
          await exerciseDockControls(page, browserName);
          expect(await page.evaluate(() => localStorage.getItem("halv.uiFontSize"))).toBe("20");
        }
      });
    }
  }
}
