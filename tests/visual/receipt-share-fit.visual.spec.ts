import { expect, test, type Locator, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

async function expectInViewport(page: Page, target: Locator) {
  const box = await target.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
}

async function openReceipt(page: Page, stallPublish = false) {
  await openVisualState(page, "chat-active");
  if (stallPublish) {
    await page.evaluate(async () => {
      const { ipc } = (await import(
        // @ts-expect-error The dev server serves the source module.
        "/src/ipc.ts"
      )) as typeof import("../../src/ipc.ts");
      ipc.account.publishReceipt = () => new Promise(() => {});
    });
  }
  await page.getByRole("region", { name: "Status bar", exact: true }).getByRole("button", { name: /saved/ }).click();
  await page.locator("#savings-drawer").getByRole("button", { name: "Share", exact: true }).click();
  return page.getByRole("dialog", { name: "Share savings" });
}

for (const size of [
  { width: 1200, height: 800 },
  { width: 900, height: 640 },
]) {
  test(`the savings receipt fits a ${size.width}x${size.height} window`, async ({ page }) => {
    await page.setViewportSize(size);
    const dialog = await openReceipt(page);
    const preview = dialog.getByRole("img", { name: "Savings receipt preview" });
    await expect(preview).toBeVisible();
    await expectInViewport(page, dialog.getByRole("heading", { name: "Share savings" }));
    await expectInViewport(page, dialog.getByRole("button", { name: "Close", exact: true }).first());
    await expectInViewport(page, preview);
    for (const name of [/Save image/, /Copy link|Sign in to get a link/]) {
      await expectInViewport(page, dialog.getByRole("button", { name }));
    }
    await expectInViewport(page, dialog.getByRole("button", { name: "Close", exact: true }).last());
    const box = await preview.boundingBox();
    expect(Math.abs((box?.width ?? 0) - (box?.height ?? 1))).toBeLessThanOrEqual(1);
  });
}

test("the footer Close focused while publishing stays on screen at 900x640", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 });
  const dialog = await openReceipt(page, true);
  const copy = dialog.getByRole("button", { name: "Copy link" });
  await copy.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: /Publishing/ })).toBeDisabled();
  const close = dialog.getByRole("button", { name: "Close", exact: true }).last();
  await expect(close).toBeFocused();
  await expectInViewport(page, close);
});

test("the receipt summary fits two lines in every language", async ({ page }) => {
  // Only the dev server's modules and a canvas are needed, not a harness state.
  await page.goto("ux-audit.html");
  const layouts = await page.evaluate(async () => {
    const receipt = (await import(
      // @ts-expect-error The dev server serves the source module.
      "/src/receiptCard.ts"
    )) as typeof import("../../src/receiptCard.ts");
    const { localeDefinitions } = (await import(
      // @ts-expect-error The dev server serves the source module.
      "/src/i18n/config.ts"
    )) as typeof import("../../src/i18n/config.ts");
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("no 2d canvas");
    const week = {
      periodStart: "2026-08-25",
      periodEnd: "2026-08-31",
      tokensSaved: 1_234_000,
      savingsUsd: 13.6,
      percentSaved: 96,
      daily: [0, 0, 0, 0, 0, 0, 1_234_000],
      dailyUsd: [0, 0, 0, 0, 0, 0, 13.6],
      agents: [
        { label: "Codex", tokensSaved: 740_400, percent: 60 },
        { label: "Claude Code", tokensSaved: 493_600, percent: 40 },
      ],
      receiptId: null,
      inviteCode: null,
    };
    const { summaryWidth } = receipt.getReceiptCardLayout().headline;
    return localeDefinitions.flatMap(({ code }) =>
      [week, { ...week, savingsUsd: null }].map((data) => {
        const layout = receipt.layoutReceiptSummary(
          receipt.formatReceiptSummary(data, code),
          summaryWidth,
          (text, fontSize) => {
            context.font = receipt.receiptSummaryFont(fontSize);
            return context.measureText(text).width;
          },
        );
        return { code, dollars: data.savingsUsd !== null, ...layout };
      }),
    );
  });
  expect(layouts.length).toBeGreaterThanOrEqual(22);
  for (const layout of layouts) {
    const label = `${layout.code} ${layout.dollars ? "dollar" : "tokens"} week`;
    expect(layout.truncated, label).toBe(false);
    expect(layout.lines.length, label).toBeLessThanOrEqual(2);
    expect(layout.lines.join(" "), label).toContain("Claude Code");
  }
  expect(layouts.find((layout) => layout.code === "en" && layout.dollars)?.fontSize).toBe(31);
});
