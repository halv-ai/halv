import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";

test.beforeEach(async ({ context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
});

test("an agy launch that drops an invalid conversation id tells the user and can be dismissed", async ({ page }) => {
  await openVisualState(page, "agent-status-dark");
  const notice = page.getByRole("status").filter({ hasText: "Antigravity could not resume" });
  await expect(notice).toHaveCount(0);

  await page.evaluate(async () => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath) as typeof import("../../src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-resume-id-ignored", { sessionId: "pane-1" });
  });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("A new conversation was opened.");

  const dismiss = notice.getByRole("button", { name: "Dismiss" });
  // WCAG 2.2 target size: at least 24×24 CSS px.
  const box = await dismiss.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(24);
  expect(box?.height).toBeGreaterThanOrEqual(24);

  await dismiss.click();
  await expect(notice).toHaveCount(0);
});

test("an agy launch without --settings warns that the tab may not resume and can be dismissed", async ({ page }, testInfo) => {
  await openVisualState(page, "agent-status-dark");
  const notice = page.getByRole("status").filter({ hasText: "Antigravity opened without saving its conversation" });
  await expect(notice).toHaveCount(0);

  await page.evaluate(async () => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath) as typeof import("../../src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-resume-uncaptured", { sessionId: "pane-1" });
  });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("may not resume after you reopen Halv");
  await notice.screenshot({ path: testInfo.outputPath("agy-uncaptured-notice-en.png") });

  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  const translated = page.getByRole("status").filter({ hasText: "O Antigravity abriu sem salvar a conversa" });
  await expect(translated).toBeVisible();
  await translated.screenshot({ path: testInfo.outputPath("agy-uncaptured-notice-pt-BR.png") });

  const dismiss = translated.getByRole("button", { name: /Dispensar|Fechar|Dismiss/ });
  const box = await dismiss.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(24);
  expect(box?.height).toBeGreaterThanOrEqual(24);
  await dismiss.click();
  await expect(translated).toHaveCount(0);
});
