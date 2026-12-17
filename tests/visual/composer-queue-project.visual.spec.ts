import { expect, test, type Page } from "@playwright/test";

// A message that waits for a new conversation belongs to the project on screen
// when the user queued it, not to the project on screen when it goes out.
test.describe.configure({ timeout: 180_000 });

const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });

const mentionOption = (page: Page) =>
  page.getByRole("button", { name: /^@Audit agent refactor Conversation/ });

type Sent = {
  text: string;
  conversationId: string | null;
  projectId: number | null;
  workspaceId: string | null;
  context: string | null;
};

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function attachImage(page: Page, name: string) {
  await page.locator('input[type="file"]').first().setInputFiles({
    name,
    mimeType: "image/png",
    buffer: Buffer.from(PNG, "base64"),
  });
  await expect(page.getByRole("button", { name: `Remove ${name}` })).toBeVisible();
}

async function chooseProject(page: Page, name: string) {
  const navigation = page.getByRole("complementary", { name: "Conversation navigation" });
  await navigation.getByRole("button", { name: / Project / }).click();
  await page
    .getByRole("dialog", { name: "Project switcher" })
    .getByRole("button", { name: new RegExp(`^${name} /`) })
    .click();
  await expect(page.getByRole("dialog", { name: "Project switcher" })).toHaveCount(0);
}

/**
 * Starts a turn in a new conversation of Halv Desktop, with an image and no
 * text. Text would save a draft first, and the draft already has a project.
 * The turn has no conversation id until `release`.
 */
async function openRunningNewConversation(page: Page) {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute(
    "data-visual-ready",
    "chat-active",
    { timeout: 90_000 },
  );
  await page
    .getByRole("complementary", { name: "Conversation navigation" })
    .getByRole("button", { name: /^(New chat|New task)$/ })
    .click();
  await chooseProject(page, "Halv Desktop");
  const turn = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const send = ipc.chat.send;
    const state = { sent: [] as Sent[], release: () => {} };
    const gate = new Promise<void>((resolve) => {
      state.release = resolve;
    });
    ipc.chat.send = async (request) => {
      state.sent.push({
        text: request.text,
        conversationId: request.conversationId ?? null,
        projectId: request.projectId ?? null,
        workspaceId: request.workspaceId ?? null,
        context: request.conversationContext ?? null,
      });
      await gate;
      return send(request);
    };
    return state;
  });
  await attachImage(page, "first.png");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("button", { name: "Stop response" }).first()).toBeVisible();
  return turn;
}

for (const reference of [true, false]) {
  test(`a queued message for a new conversation goes to its own project after a project switch, ${reference ? "with" : "without"} a reference`, async ({ page }) => {
    const turn = await openRunningNewConversation(page);
    await attachImage(page, "second.png");
    if (reference) {
      await composer(page).fill("@Audit");
      await expect(mentionOption(page)).toBeVisible();
      await composer(page).press("Enter");
      await expect(page.getByRole("button", { name: /Remove .*Audit agent refactor/ })).toBeVisible();
    }
    await page
      .getByRole("button", { name: "Queue message after the current response" })
      .click();
    await expect(page.getByRole("button", { name: "Remove second.png" })).toHaveCount(0);

    await chooseProject(page, "Design System");
    await turn.evaluate((state) => state.release());

    await expect.poll(() => turn.evaluate((state) => state.sent.length)).toBe(2);
    const queued = await turn.evaluate((state) => state.sent[1]);
    expect(queued).toMatchObject({ projectId: 1, workspaceId: "primary-1" });
    if (reference) expect(queued.context).toContain("Audit agent refactor");
    else expect(queued.context).toBeNull();
    await expect(page.getByText("Conversation is no longer available.")).toHaveCount(0);
  });
}

test("Enter sends a message that ends with a mention and a space", async ({ page }) => {
  const turn = await openRunningNewConversation(page);
  await turn.evaluate((state) => state.release());
  await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0, { timeout: 30_000 });

  await composer(page).pressSequentially("ask @audit");
  await expect(mentionOption(page)).toBeVisible();
  // The next word of the title continues the search.
  await composer(page).pressSequentially(" agent");
  await expect(mentionOption(page)).toBeVisible();
  await composer(page).pressSequentially(" ");
  await expect(mentionOption(page)).toHaveCount(0);
  await composer(page).press("Enter");

  await expect.poll(() => turn.evaluate((state) => state.sent.at(-1)?.text)).toBe("ask @audit agent");
});
