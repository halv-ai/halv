import { expect, test } from "@playwright/test";

// #3838: an agent without a read-only mode refuses a message in Plan mode.
const REFUSAL =
  "Kimi Code cannot run read-only in chat. Turn off Plan mode or choose another agent.";
const PROMPT = "Plan the queue refactor";

// The harness can take a minute to start on a loaded machine.
test.describe.configure({ timeout: 120_000 });

test("a refused message in Plan mode shows the reason and returns to the composer", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute(
    "data-visual-ready",
    "chat-active",
    { timeout: 90_000 },
  );
  await page.evaluate(async (refusal) => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    ipc.chat.send = () => Promise.reject(new Error(refusal));
  }, REFUSAL);
  const composer = page.locator("textarea").first();
  await composer.press("Shift+Tab");
  await expect(page.getByText("Plan · read-only").first()).toBeVisible();

  await composer.fill(PROMPT);
  await page.getByRole("button", { name: "Send message" }).click();

  await expect(page.getByText(REFUSAL).first()).toBeVisible();
  await expect(composer).toHaveValue(PROMPT);
  await expect(page.getByText("Plan · read-only").first()).toBeVisible();
});
