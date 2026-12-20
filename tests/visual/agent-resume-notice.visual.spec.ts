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
