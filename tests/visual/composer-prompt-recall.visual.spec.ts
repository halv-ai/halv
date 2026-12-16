import { expect, test, type Page } from "@playwright/test";

// The arrow keys bring back the messages of this conversation, as a shell does.
test.describe.configure({ timeout: 180_000 });

const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });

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

async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(
    page.locator(".markdown-body-user").filter({ hasText: text }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await expect(composer(page)).toHaveValue("");
  // ChatComposer ignores a submit for 300 ms after a turn ends; a margin is added.
  await page.waitForTimeout(400);
}

test("the arrow keys bring back earlier messages and return to an empty draft", async ({
  page,
}) => {
  await openChat(page);
  await send(page, "First recalled message");
  await send(page, "Second recalled message\nwith two lines");

  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveValue("Second recalled message\nwith two lines");
  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveValue("First recalled message");
  await composer(page).press("ArrowDown");
  await expect(composer(page)).toHaveValue("Second recalled message\nwith two lines");
  await composer(page).press("ArrowDown");
  await expect(composer(page)).toHaveValue("");

  // A recalled message is a normal draft: it can change and it can go out.
  await composer(page).press("ArrowUp");
  await composer(page).press("ArrowUp");
  await composer(page).pressSequentially(", again");
  await expect(composer(page)).toHaveValue("First recalled message, again");
  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveValue("First recalled message, again");
  await composer(page).press("Enter");
  await expect(
    page.locator(".markdown-body-user").filter({ hasText: "First recalled message, again" }),
  ).toBeVisible();
});

test("an arrow key keeps the text that the user wrote", async ({ page }) => {
  await openChat(page);
  await send(page, "A message to recall");

  await composer(page).fill("My own draft");
  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveValue("My own draft");

  // Inside a recalled text the arrows move the caret.
  await composer(page).fill("");
  await composer(page).press("ArrowUp");
  await composer(page).press("ArrowLeft");
  await composer(page).press("ArrowDown");
  await expect(composer(page)).toHaveValue("A message to recall");
});

test("a key in the same frame as a recall keeps the caret it moved", async ({ page }) => {
  await openChat(page);
  await send(page, "A message to recall");

  const caret = await composer(page).evaluate(async (element) => {
    const textarea = element as HTMLTextAreaElement;
    textarea.focus();
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
    );
    const recalled = textarea.value;
    textarea.setSelectionRange(3, 3);
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    return { recalled, position: textarea.selectionStart };
  });
  expect(caret).toEqual({ recalled: "A message to recall", position: 3 });
});

test("a recalled message that ends with a mention opens no menu", async ({ page }) => {
  await openChat(page);
  await send(page, "An older message");
  // Enter belongs to the mention menu here, so the button sends the message.
  await composer(page).fill("Ask @someone");
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(
    page.locator(".markdown-body-user").filter({ hasText: "Ask @someone" }),
  ).toBeVisible();
  await expect(composer(page)).toHaveValue("");

  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveValue("Ask @someone");
  await composer(page).press("ArrowUp");
  await expect(composer(page)).toHaveValue("An older message");
});
