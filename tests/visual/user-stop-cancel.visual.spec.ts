import { expect, test, type Page } from "@playwright/test";

// A Stop by the user ends the turn without an error; a real failure still
// shows its error and Retry.
test.describe.configure({ timeout: 180_000 });

const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const retry = (page: Page) => page.getByRole("button", { name: "Retry", exact: true });

async function openChat(page: Page) {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute(
    "data-visual-ready",
    "chat-active",
    { timeout: 90_000 },
  );
}

test("a user Stop ends the turn without an error, a second message or Retry", async ({ page }) => {
  await openChat(page);
  await page.evaluate(() => Reflect.set(window, "__harnessHoldOrdinaryChat", true));
  await composer(page).fill("Stop this turn");
  await composer(page).press("Enter");
  const stop = page.getByRole("button", { name: "Stop response" }).first();
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();

  await expect(page.getByText("Chat request cancelled")).toHaveCount(0);
  await expect(page.getByText("This response ended with an error.")).toHaveCount(0);
  await expect(retry(page)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("after-user-stop.png") });
});

test("a real failure still shows the error and Retry", async ({ page }) => {
  await openChat(page);
  await page.evaluate(() =>
    Reflect.set(window, "__harnessChatStreamFailure", {
      deltas: ["Partial"],
      error: "The upstream service failed",
    }),
  );
  await composer(page).fill("Fail this turn");
  await composer(page).press("Enter");

  await expect(page.getByText("This response ended with an error.")).toBeVisible({ timeout: 30_000 });
  await expect(retry(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("failure-keeps-retry.png") });
});
