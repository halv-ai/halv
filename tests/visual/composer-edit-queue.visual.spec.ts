import { expect, test, type Page } from "@playwright/test";

// A message that waits for the current response can go back to the composer.
test.describe.configure({ timeout: 180_000 });

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const edit = (page: Page) =>
  page.getByRole("button", { name: "Edit queued message", exact: true });
const userMessage = (page: Page, text: string) =>
  page.locator(".markdown-body-user").filter({ hasText: text });

/** Opens the chat and starts a turn that runs until `release`. */
async function openRunningTurn(page: Page) {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute(
    "data-visual-ready",
    "chat-active",
    { timeout: 90_000 },
  );
  const turn = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const send = ipc.chat.send;
    const state = { texts: [] as string[], release: () => {} };
    const gate = new Promise<void>((resolve) => {
      state.release = resolve;
    });
    ipc.chat.send = async (request) => {
      state.texts.push(request.text);
      await gate;
      return send(request);
    };
    return state;
  });
  await composer(page).fill("Start a long turn");
  await composer(page).press("Enter");
  await expect(page.getByRole("button", { name: "Stop response" }).first()).toBeVisible();
  return turn;
}

async function queue(page: Page, text: string) {
  await composer(page).fill(text);
  await composer(page).press("Alt+Enter");
  await expect(composer(page)).toHaveValue("");
}

test("Edit moves a queued message to the composer and sends only the new text", async ({
  page,
}) => {
  const turn = await openRunningTurn(page);
  await queue(page, "First queued");
  await queue(page, "Second queued");
  await expect(edit(page)).toHaveCount(2);

  await edit(page).first().click();
  await expect(composer(page)).toHaveValue("First queued");
  await expect(composer(page)).toBeFocused();
  await expect(edit(page)).toHaveCount(1);

  // A draft is never overwritten, so the next item waits for it.
  await expect(edit(page)).toBeDisabled();
  await expect(edit(page)).toHaveAttribute(
    "title",
    "Send or clear your draft before you edit a queued message.",
  );
  await composer(page).pressSequentially(", corrected");
  await composer(page).press("Alt+Enter");
  await expect(edit(page)).toHaveCount(2);
  await expect(edit(page).first()).toBeEnabled();

  // The two queued turns stream one after the other.
  await turn.evaluate((state) => state.release());
  await expect(userMessage(page, "First queued, corrected")).toBeVisible({ timeout: 30_000 });
  await expect(edit(page)).toHaveCount(0);
  expect(await turn.evaluate((state) => state.texts)).toEqual([
    "Start a long turn",
    "Second queued",
    "First queued, corrected",
  ]);
});

test("Holding Enter on Edit keeps the message in the composer until a new press", async ({
  page,
}) => {
  const turn = await openRunningTurn(page);
  await queue(page, "First queued");
  await queue(page, "Second queued");

  // The first keydown activates Edit, which moves the focus to the composer.
  // The next ones are the repeats of the same press.
  await edit(page).first().focus();
  await page.keyboard.down("Enter");
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue("First queued");
  for (let repeat = 0; repeat < 3; repeat += 1) {
    await page.keyboard.down("Enter");
  }
  await expect(composer(page)).toHaveValue("First queued");
  await expect(edit(page)).toHaveCount(1);
  await page.keyboard.up("Enter");

  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
  await expect(edit(page)).toHaveCount(2);
  expect(await turn.evaluate((state) => state.texts)).toEqual(["Start a long turn"]);
});

test("Edit brings back the images of a queued message", async ({ page }) => {
  await openRunningTurn(page);
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "layout.png",
    mimeType: "image/png",
    buffer: Buffer.from(PNG, "base64"),
  });
  await expect(page.getByRole("button", { name: "Remove layout.png" })).toBeVisible();
  await queue(page, "Look at this");
  await expect(page.getByRole("button", { name: "Remove layout.png" })).toHaveCount(0);

  await edit(page).click();
  await expect(composer(page)).toHaveValue("Look at this");
  await expect(page.getByRole("button", { name: "Remove layout.png" })).toBeVisible();
  await expect(edit(page)).toHaveCount(0);
});

// The composer empties when storage has the queued message. An event that comes
// before React paints that must not see the text of the queued message again.
for (const late of ["text and Enter", "Enter"] as const) {
  test(`Two messages queued quickly stay apart when the ${late} of the second one follows the save`, async ({
    page,
  }) => {
    const turn = await openRunningTurn(page);
    const save = await page.evaluateHandle(async () => {
      const path = "/src/ipc.ts";
      const { ipc } = (await import(path)) as typeof import("../../src/ipc");
      const write = ipc.storage.setHeldQueue;
      const state = { started: false, release: () => {} };
      const gate = new Promise<void>((resolve) => {
        state.release = resolve;
      });
      ipc.storage.setHeldQueue = async (change) => {
        await write(change);
        state.started = true;
        await gate;
      };
      return state;
    });
    await composer(page).fill("First queued");
    await composer(page).press("Enter");
    await expect.poll(() => save.evaluate((state) => state.started)).toBe(true);
    if (late === "Enter") await composer(page).pressSequentially("Second queued");

    await composer(page).evaluate(async (field: HTMLTextAreaElement, { state, types }) => {
      state.release();
      // Microtasks only: the save ends, and React has no task to render in.
      for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
      if (types) {
        field.setRangeText("Second queued", field.selectionStart, field.selectionEnd, "end");
        field.dispatchEvent(new InputEvent("input", { bubbles: true, data: "Second queued", inputType: "insertText" }));
      }
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }, { state: save, types: late === "text and Enter" });

    await expect(edit(page)).toHaveCount(2);
    await expect(composer(page)).toHaveValue("");
    await turn.evaluate((state) => state.release());
    await expect(edit(page)).toHaveCount(0, { timeout: 30_000 });
    expect(await turn.evaluate((state) => state.texts)).toEqual([
      "Start a long turn",
      "First queued",
      "Second queued",
    ]);
  });
}
