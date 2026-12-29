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

async function chooseProject(page: Page, name: string) {
  const navigation = page.getByRole("complementary", { name: "Conversation navigation" });
  await navigation.getByRole("button", { name: / Project / }).click();
  await page
    .getByRole("dialog", { name: "Project switcher" })
    .getByRole("button", { name: new RegExp(`^${name} /`) })
    .click();
  await expect(page.getByRole("dialog", { name: "Project switcher" })).toHaveCount(0);
}

for (const project of [null, "Halv Desktop"]) {
  test(`a Stop before the first message of a typed draft is sent gives the text back and keeps no empty conversation, ${project ? "in a project" : "without a project"}`, async ({ page }) => {
    const text = "Stop before this first message goes out";
    await openChat(page);
    await page
      .getByRole("complementary", { name: "Conversation navigation" })
      .getByRole("button", { name: /^(New chat|New task)$/ })
      .click();
    if (project) await chooseProject(page, project);
    // Typing saves the draft row before Send.
    await composer(page).fill(text);
    const drafts = () => page.evaluate(async () => {
      const path = "/src/ipc.ts";
      const { ipc } = (await import(path)) as typeof import("../../src/ipc");
      return (await ipc.storage.listConversations())
        .filter((row) => row.draftOnly && row.messageCount === 0)
        .map((row) => ({ id: row.id, draft: row.draft }));
    });
    await expect.poll(drafts).toEqual([{ id: expect.any(String), draft: text }]);
    const [{ id: conversationId }] = await drafts();

    // The workspace lookup before chat_send waits, so Stop lands first.
    const turn = await page.evaluateHandle(async () => {
      const path = "/src/ipc.ts";
      const { ipc } = (await import(path)) as typeof import("../../src/ipc");
      const state = { sends: 0, release: () => {} };
      const gate = new Promise<void>((resolve) => { state.release = resolve; });
      const current = ipc.workspace.current;
      ipc.workspace.current = async (args) => {
        await gate;
        return current(args);
      };
      const send = ipc.chat.send;
      ipc.chat.send = (request) => {
        state.sends += 1;
        return send(request);
      };
      return state;
    });
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(composer(page)).toHaveValue("");
    const stop = page.getByRole("button", { name: "Stop response" }).first();
    await stop.click();

    await expect(composer(page)).toHaveValue(text);
    await turn.evaluate((state) => state.release());
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(composer(page)).toHaveValue(text);
    expect(await turn.evaluate((state) => state.sends)).toBe(0);
    // The same draft row holds the text, so a reload reopens it with the text.
    await expect.poll(drafts).toEqual([{ id: conversationId, draft: text }]);
    await expect(page.getByText("Chat request cancelled")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("stop-before-first-send.png") });
  });
}

async function newConversation(page: Page) {
  await page
    .getByRole("complementary", { name: "Conversation navigation" })
    .getByRole("button", { name: /^(New chat|New task)$/ })
    .click();
}

/** Holds the turn. With `inApp`, the workspace lookup before chat_send waits. */
function holdTurn(page: Page, inApp: boolean) {
  return page.evaluateHandle(async (hold) => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const state = { sent: [] as string[], release: () => {} };
    if (hold) {
      const gate = new Promise<void>((resolve) => { state.release = resolve; });
      const current = ipc.workspace.current;
      ipc.workspace.current = async (args) => {
        await gate;
        return current(args);
      };
    }
    Reflect.set(window, "__harnessHoldOrdinaryChat", true);
    Reflect.set(window, "__harnessStopBeforePrompt", true);
    const send = ipc.chat.send;
    ipc.chat.send = (request) => {
      state.sent.push(request.text);
      return send(request);
    };
    return state;
  }, inApp);
}

const removePicture = (page: Page) => page.getByRole("button", { name: "Remove stopped.png" });

async function attachPicture(page: Page) {
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "stopped.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  await expect(removePicture(page)).toBeVisible();
}

for (const { conversation, place } of [
  { conversation: "ongoing", place: "app" },
  { conversation: "ongoing", place: "backend" },
  { conversation: "new", place: "backend" },
] as const) {
  test(`a Stop in the ${place} before the CLI has the message gives it back, in a conversation that is ${conversation}`, async ({ page }) => {
    const text = "Stop before the CLI has this message";
    await openChat(page);
    if (conversation === "new") await newConversation(page);
    const messages = page.locator(".markdown-body-user");
    const before = await messages.count();
    await composer(page).fill(text);
    await attachPicture(page);
    const turn = await holdTurn(page, place === "app");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(composer(page)).toHaveValue("");
    if (place === "backend") await expect.poll(() => turn.evaluate((state) => state.sent)).toEqual([text]);
    await page.getByRole("button", { name: "Stop response" }).first().click();

    await expect(composer(page)).toHaveValue(text);
    await turn.evaluate((state) => state.release());
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    await page.waitForTimeout(500);
    await expect(composer(page)).toHaveValue(text);
    await expect(removePicture(page)).toHaveCount(1);
    await expect(messages).toHaveCount(before);
    expect(await turn.evaluate((state) => state.sent)).toEqual(place === "app" ? [] : [text]);
    await page.screenshot({ path: test.info().outputPath("stopped-message-in-composer.png") });

    // The next send works as before.
    await page.evaluate(() => {
      Reflect.set(window, "__harnessHoldOrdinaryChat", false);
      Reflect.set(window, "__harnessStopBeforePrompt", false);
    });
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(composer(page)).toHaveValue("");
    await expect(messages.filter({ hasText: text }).first()).toBeVisible();
    await expect.poll(() => turn.evaluate((state) => state.sent)).toEqual(place === "app" ? [text] : [text, text]);
  });
}

test("a stopped message that storage cannot give back shows the error", async ({ page }) => {
  const text = "Stop before the CLI has this message";
  await openChat(page);
  const turn = await holdTurn(page, false);
  await page.evaluate(() => Reflect.set(window, "__harnessStopBeforePrompt", "storageFails"));
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => turn.evaluate((state) => state.sent)).toEqual([text]);
  await page.getByRole("button", { name: "Stop response" }).first().click();

  const error = page.getByText(
    "The agent did not get the message. Halv could not remove it from the conversation: database is locked",
  );
  await expect(error).toBeVisible();
  await page.waitForTimeout(500);
  await expect(error).toBeVisible();
  await expect(composer(page)).toHaveValue(text);
  await expect(page.locator(".markdown-body-user").filter({ hasText: text })).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("take-back-failed.png") });
});

test("a Stop before the CLI has the message keeps the text typed after Send", async ({ page }) => {
  await openChat(page);
  const turn = await holdTurn(page, false);
  await composer(page).fill("First message");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => turn.evaluate((state) => state.sent)).toEqual(["First message"]);
  await composer(page).fill("Typed after Send");
  await composer(page).press("Escape");
  await expect(composer(page)).toHaveValue("Typed after Send");
  await expect(page.locator(".markdown-body-user").filter({ hasText: "First message" })).toHaveCount(0);
  await expect(page.getByText("First message", { exact: true })).toHaveCount(1);
  await expect(page.getByText("The queue waits until you send again.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("typed-text-stays.png") });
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
