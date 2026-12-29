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
  approvalPolicy: string | null;
  workflowMode: string | null;
};

const HELD_QUEUE_NOTE = "The first message did not send. The queue waits until you send again.";
const REOPENED_QUEUE_NOTE = "The queue waits until you send again.";
const ROUTE_NOTE = "The subscription route was not confirmed. Choose a model before sending again.";
const RUNNING_QUEUE_NOTE = /^Sends after the current response/;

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
async function openRunningNewConversation(
  page: Page,
  prepare: (page: Page) => Promise<void> = async () => {},
) {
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
  await prepare(page);
  const turn = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const send = ipc.chat.send;
    const state = { sent: [] as Sent[], release: () => {}, refuse: () => {} };
    const gate = new Promise<void>((resolve, reject) => {
      state.release = resolve;
      state.refuse = () => reject(new Error("Fixture: the first message was refused"));
    });
    ipc.chat.send = async (request) => {
      state.sent.push({
        text: request.text,
        conversationId: request.conversationId ?? null,
        projectId: request.projectId ?? null,
        workspaceId: request.workspaceId ?? null,
        context: request.conversationContext ?? null,
        approvalPolicy: request.approvalPolicy ?? null,
        workflowMode: request.workflowMode ?? null,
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

for (const input of ["typed text", "deleted text", "a reference"] as const) {
  test(`a new conversation opens with ${input} after its first reply`, async ({ page }) => {
    const turn = await openRunningNewConversation(page);
    const reference = page.getByRole("button", { name: /Remove .*Audit agent refactor/ });
    if (input === "a reference") {
      await composer(page).pressSequentially("@Audit");
      await expect(mentionOption(page)).toBeVisible();
      await composer(page).press("Enter");
      await expect(reference).toBeVisible();
    } else {
      await composer(page).pressSequentially("Next message");
      if (input === "deleted text") await composer(page).fill("");
    }
    await turn.evaluate((state) => state.release());

    await expect(page.getByRole("heading", { name: "Browser audit response", exact: true })).toBeVisible();
    await expect(composer(page)).toHaveValue(input === "typed text" ? "Next message" : "");
    await expect(reference).toHaveCount(input === "a reference" ? 1 : 0);
    expect(await turn.evaluate((state) => state.sent.length)).toBe(1);
  });
}

const navigation = (page: Page) => page.getByRole("complementary", { name: "Conversation navigation" });

function openOtherConversation(page: Page) {
  return navigation(page).getByRole("button", { name: /Proxy restart investigation/ }).first().click();
}

function savedDrafts(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    return (await ipc.storage.listConversations()).filter((row) => row.draft)
      .map((row) => ({ draft: row.draft, projectId: row.projectId, messageCount: row.messageCount }));
  });
}

/** The texts in the draft stash, with the copies for a restart. */
function stashedTexts(page: Page) {
  return page.evaluate(() => {
    const stash = JSON.parse(localStorage.getItem("halv.composer.draftStash.v1") ?? "{}") as Record<string, { text: string }[]>;
    return Object.values(stash).flat().map((item) => item.text);
  });
}

for (const view of ["the same view", "another conversation"] as const) {
  test(`text typed during a first reply is in the saved drafts after a restart from ${view}`, async ({ page }) => {
    await openRunningNewConversation(page);
    await composer(page).pressSequentially("Next message");
    if (view === "another conversation") {
      await openOtherConversation(page);
      await expect(composer(page)).toHaveValue("");
    }
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "chat-active", { timeout: 90_000 });
    await navigation(page).getByRole("button", { name: /^(New chat|New task)$/ }).click();
    await chooseProject(page, "Halv Desktop");
    await page.getByRole("button", { name: "Stashed drafts: 1", exact: true }).click();
    await page.screenshot({ path: test.info().outputPath("after-restart.png") });
    await page.getByRole("button", { name: "Restore stashed draft: Next message" }).click();
    await expect(composer(page)).toHaveValue("Next message");
    expect(await stashedTexts(page)).toEqual([]);
  });
}

test("text typed during a first reply stays with its conversation after a project switch", async ({ page }) => {
  const turn = await openRunningNewConversation(page);
  await composer(page).pressSequentially("Next message");
  await attachImage(page, "second.png");
  await chooseProject(page, "Design System");
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByRole("button", { name: "Remove second.png" })).toHaveCount(0);
  await composer(page).pressSequentially("Other project");
  await turn.evaluate((state) => state.release());

  await expect.poll(async () => (await savedDrafts(page)).sort((a, b) => a.draft.localeCompare(b.draft))).toMatchObject([
    { draft: "Next message", projectId: 1, messageCount: 2 },
    { draft: "Other project", projectId: 2 },
  ]);
  await expect(composer(page)).toHaveValue("Other project");
  await expect.poll(() => stashedTexts(page)).toEqual([]);
  expect(await turn.evaluate((state) => state.sent.length)).toBe(1);
});

test("text with an image becomes a draft when the first message is refused in another view", async ({ page }) => {
  const turn = await openRunningNewConversation(page);
  await composer(page).pressSequentially("Next message");
  await attachImage(page, "second.png");
  await openOtherConversation(page);
  await expect(composer(page)).toHaveValue("");
  await turn.evaluate((state) => state.refuse());

  await expect.poll(() => savedDrafts(page)).toMatchObject([{ draft: "Next message", projectId: 1, messageCount: 0 }]);
  await expect(composer(page)).toHaveValue("");
  await expect.poll(() => stashedTexts(page)).toEqual([]);
  await navigation(page).getByText("Next message", { exact: true }).first().click();
  await expect(composer(page)).toHaveValue("Next message");
  await expect(page.getByRole("button", { name: "Remove second.png" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("refused-with-image.png") });
});

async function chooseAccess(page: Page, label: string) {
  const agent = page.getByRole("radio", { name: "Agent", exact: true });
  if ((await agent.getAttribute("aria-checked")) !== "true") await agent.click();
  await page.getByRole("button", { name: /^Agent access: / }).click();
  await page
    .getByRole("listbox", { name: "Agent access" })
    .getByRole("option", { name: new RegExp(`^${label}\\b`) })
    .click();
  await expect(page.getByRole("button", { name: /^Agent access: / })).toHaveAccessibleName(
    `Agent access: ${label}`,
  );
}

async function queueSecondImage(page: Page) {
  await attachImage(page, "second.png");
  await page
    .getByRole("button", { name: "Queue message after the current response" })
    .click();
  await expect(page.getByRole("button", { name: "Remove second.png" })).toHaveCount(0);
}

async function queuedRequest(turn: Awaited<ReturnType<typeof openRunningNewConversation>>) {
  await turn.evaluate((state) => state.release());
  await expect.poll(() => turn.evaluate((state) => state.sent.length)).toBe(2);
  return turn.evaluate((state) => state.sent);
}

test("a queued message keeps the access mode chosen for it after a project switch", async ({ page }) => {
  const turn = await openRunningNewConversation(page, (page) => chooseAccess(page, "Ask first"));
  await queueSecondImage(page);
  await chooseProject(page, "Design System");

  const [first, queued] = await queuedRequest(turn);
  expect(first.approvalPolicy).toBe("ask");
  expect(queued).toMatchObject({ projectId: 1, approvalPolicy: "ask" });
});

test("a queued message without a chosen access mode goes out without one after a project switch", async ({ page }) => {
  const turn = await openRunningNewConversation(page);
  await queueSecondImage(page);
  await chooseProject(page, "Design System");
  // The access of a new conversation cannot change while its turn starts, so
  // the message keeps "no choice" and its own project decides.
  await expect(page.getByRole("radio", { name: "Agent", exact: true })).toBeDisabled();

  const [first, queued] = await queuedRequest(turn);
  expect(queued).toMatchObject({ projectId: 1, approvalPolicy: first.approvalPolicy });
});

test("a queued message in Plan stays in Plan after New task", async ({ page }) => {
  const turn = await openRunningNewConversation(page, async (page) => {
    await composer(page).press("Shift+Tab");
    await expect(page.getByText("Plan · read-only").first()).toBeVisible();
  });
  await queueSecondImage(page);
  await page
    .getByRole("complementary", { name: "Conversation navigation" })
    .getByRole("button", { name: /^(New chat|New task)$/ })
    .click();

  const [first, queued] = await queuedRequest(turn);
  expect(first.workflowMode).toBe("plan");
  expect(queued.workflowMode).toBe("plan");
});

test("a first message keeps its conversation and access mode when a project opens before it is sent", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto(
    "/ux-audit.html?state=workspace-tabs-dark&flags=projectTree,workspaceTabs,shellTabs,agentChat&sidebar=projects&ghostty=off",
  );
  await page.locator('main[data-workspace-tabs="ready"]').waitFor({ timeout: 90_000 });
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).first().click();
  await page.locator('[data-launcher-item="text"]').first().click();
  await chooseAccess(page, "On failure");
  const turn = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const send = ipc.chat.send;
    const state = {
      sent: [] as Array<{ text: string; conversationId: string | null }>,
      release: () => {},
    };
    const gate = new Promise<void>((resolve) => {
      state.release = resolve;
    });
    ipc.chat.send = async (request) => {
      state.sent.push({ text: request.text, conversationId: request.conversationId ?? null });
      await gate;
      return send(request);
    };
    return state;
  });
  await composer(page).pressSequentially("first task");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => turn.evaluate((state) => state.sent.length)).toBe(1);
  await composer(page).fill("second task");
  await page
    .getByRole("button", { name: "Queue message after the current response" })
    .click();

  await page.locator('[role="treeitem"][data-tree-key="project:2"]').first().click();
  await turn.evaluate((state) => state.release());

  const { conversationId } = await turn.evaluate((state) => state.sent[0]);
  expect(conversationId).not.toBeNull();
  const stored = () =>
    page.evaluate(async (id) => {
      const path = "/src/ipc.ts";
      const { ipc } = (await import(path)) as typeof import("../../src/ipc");
      const conversations = await ipc.storage.listConversations();
      const row = conversations.find((conversation) => conversation.id === id);
      return row
        ? { projectId: row.projectId, approvalPolicyOverride: row.approvalPolicyOverride }
        : null;
    }, conversationId);
  // Emptying the composer for the queued message saved an empty draft, which
  // deleted the draft row and the access mode chosen for it before it was sent.
  await expect.poll(stored).toEqual({ projectId: 1, approvalPolicyOverride: "on_failure" });
  await expect.poll(() => turn.evaluate((state) => state.sent.map((sent) => sent.text))).toEqual([
    "first task",
    "second task",
  ]);
  expect(await turn.evaluate((state) => state.sent[1].conversationId)).toBe(conversationId);
  await expect(page.getByText("Conversation was not found")).toHaveCount(0);
});

/**
 * Sends "first task" in a new "On failure" conversation, queues "second task"
 * while that send is held, then fails the send. `beforeFailure` runs just
 * before the failure. Later sends go through.
 */
async function failFirstSendWithQueue(
  page: Page,
  beforeFailure: (page: Page) => Promise<void> = async () => {},
) {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto(
    "/ux-audit.html?state=workspace-tabs-dark&flags=projectTree,workspaceTabs,shellTabs,agentChat&sidebar=projects&ghostty=off",
  );
  await page.locator('main[data-workspace-tabs="ready"]').waitFor({ timeout: 90_000 });
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).first().click();
  await page.locator('[data-launcher-item="text"]').first().click();
  await chooseAccess(page, "On failure");
  const turn = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const send = ipc.chat.send;
    const state = {
      sent: [] as Array<{ text: string; conversationId: string | null }>,
      fail: () => {},
    };
    const gate = new Promise<void>((_resolve, reject) => {
      state.fail = () => reject(new Error("The connection dropped."));
    });
    let first = true;
    ipc.chat.send = async (request) => {
      state.sent.push({ text: request.text, conversationId: request.conversationId ?? null });
      if (first) {
        first = false;
        await gate;
      }
      return send(request);
    };
    return state;
  });
  await composer(page).pressSequentially("first task");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => turn.evaluate((state) => state.sent.length)).toBe(1);
  await composer(page).fill("second task");
  // Let the typed text be saved as the draft before it is queued.
  await page.waitForTimeout(600);
  await page
    .getByRole("button", { name: "Queue message after the current response" })
    .click();
  await beforeFailure(page);
  await page.waitForTimeout(600);
  await turn.evaluate((state) => state.fail());
  // The failed send holds the queue when it settles. Send then ignores clicks
  // for 300 ms, meant for a click aimed at Stop.
  await expect(page.getByText(HELD_QUEUE_NOTE)).toBeVisible();
  await page.waitForTimeout(500);

  const { conversationId } = await turn.evaluate((state) => state.sent[0]);
  const stored = () =>
    page.evaluate(async (id) => {
      const path = "/src/ipc.ts";
      const { ipc } = (await import(path)) as typeof import("../../src/ipc");
      const conversations = await ipc.storage.listConversations();
      const row = conversations.find((conversation) => conversation.id === id);
      return row
        ? { draft: row.draft, title: row.title, approvalPolicyOverride: row.approvalPolicyOverride }
        : null;
    }, conversationId);
  const sentTexts = () => turn.evaluate((state) => state.sent.map((sent) => sent.text));
  return { stored, sentTexts };
}

test("a failed first message comes back to the composer, and the queued message stays queued once", async ({ page }) => {
  const { stored, sentTexts } = await failFirstSendWithQueue(page);
  await expect(composer(page)).toHaveValue("first task");
  await expect.poll(stored).toEqual({
    draft: "first task",
    title: "first task",
    approvalPolicyOverride: "on_failure",
  });
  await expect(page.getByText("second task", { exact: true })).toHaveCount(1);
  await expect(page.getByText(HELD_QUEUE_NOTE)).toBeVisible();
  await expect(page.getByText(RUNNING_QUEUE_NOTE)).toHaveCount(0);

  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByText(HELD_QUEUE_NOTE)).toHaveCount(0);
  // The queued message goes out after the reply to the resent first message.
  await expect
    .poll(sentTexts, { timeout: 20_000 })
    .toEqual(["first task", "first task", "second task"]);
});

test("the queue of a failed first message waits for it when another conversation finishes a turn", async ({ page }) => {
  const { stored, sentTexts } = await failFirstSendWithQueue(page);
  await expect(composer(page)).toHaveValue("first task");
  await expect.poll(stored).toMatchObject({ draft: "first task" });

  // A turn that ends drains the queues it may. It must not take this one.
  await page.getByRole("button", { name: /^(New chat|New task)$/ }).first().click();
  await page.locator('[data-launcher-item="text"]').first().click();
  await composer(page).pressSequentially("other task");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(sentTexts).toEqual(["first task", "other task"]);
  await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0, { timeout: 20_000 });
  await page.waitForTimeout(2_000);
  expect(await sentTexts()).toEqual(["first task", "other task"]);
  await expect.poll(stored).toMatchObject({ draft: "first task" });
});

test("Enter appends NEXT and clears its saved draft while Retry waits for a reply", async ({ page }) => {
  const { stored } = await failFirstSendWithQueue(page, async (page) => {
    await page.waitForTimeout(600);
    await composer(page).fill("RETRY");
  });
  await expect(composer(page)).toHaveValue("RETRY");
  const pending = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const state = { sent: [] as string[], release: () => {} };
    const gate = new Promise<void>((resolve) => { state.release = resolve; });
    const send = ipc.chat.send;
    ipc.chat.send = async (request) => {
      state.sent.push(request.text);
      await gate;
      return send(request);
    };
    return state;
  });
  await composer(page).press("Enter");
  await expect.poll(() => pending.evaluate((state) => state.sent)).toEqual(["first task"]);
  await composer(page).fill("NEXT");
  await expect.poll(stored).toMatchObject({ draft: "NEXT" });
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
  await expect.poll(stored).toMatchObject({ draft: "" });
  await expect(page.getByText("Queued", { exact: true }).locator("+ span"))
    .toHaveText(["RETRY", "second task", "NEXT"]);
  expect(await pending.evaluate((state) => state.sent)).toEqual(["first task"]);
  await pending.evaluate((state) => state.release());
  await expect.poll(() => pending.evaluate((state) => state.sent), { timeout: 30_000 })
    .toEqual(["first task", "RETRY", "second task", "NEXT"]);
});

test("text typed after queuing stays in the composer when the first message fails, and nothing is sent twice", async ({ page }) => {
  const { stored, sentTexts } = await failFirstSendWithQueue(page, async (page) => {
    // The transfer that queued the message has cleared the saved draft by now.
    await page.waitForTimeout(600);
    await composer(page).pressSequentially("still typing");
  });
  await expect(composer(page)).toHaveValue("still typing");
  await expect.poll(stored).toMatchObject({ draft: "still typing" });
  // The first message waits at the head of the queue instead of being lost.
  await expect(page.getByText("first task", { exact: true })).toHaveCount(1);
  await expect(page.getByText("second task", { exact: true })).toHaveCount(1);
  await expect(page.getByText(HELD_QUEUE_NOTE)).toBeVisible();

  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(composer(page)).toHaveValue("");
  await expect
    .poll(sentTexts, { timeout: 30_000 })
    .toEqual(["first task", "first task", "still typing", "second task"]);
  await expect(page.getByText(HELD_QUEUE_NOTE)).toHaveCount(0);
});

for (const clear of ["delete", "stash"] as const) {
  test(`clearing the newer text by ${clear === "delete" ? "deleting it" : "stashing it"} keeps the held queue, and Edit sends the first message before it`, async ({ page }) => {
    const { stored, sentTexts } = await failFirstSendWithQueue(page, async (page) => {
      await page.waitForTimeout(600);
      await composer(page).pressSequentially("still typing");
    });
    await expect(page.getByText(HELD_QUEUE_NOTE)).toBeVisible();
    const editQueued = page.getByRole("button", { name: "Edit queued message", exact: true });
    await expect(editQueued.first()).toBeDisabled();

    if (clear === "delete") {
      await composer(page).click();
      await composer(page).press("ControlOrMeta+a");
      await composer(page).press("Backspace");
    } else {
      await page.getByRole("button", { name: "Stash draft" }).click();
    }
    await expect(composer(page)).toHaveValue("");
    // The empty draft is saved after 300 ms. It must not take the
    // conversation, and its queue, with it.
    await expect.poll(stored).toMatchObject({ draft: "", approvalPolicyOverride: "on_failure" });
    await page.waitForTimeout(1_000);
    expect(await stored()).toMatchObject({ draft: "" });
    await expect(page.getByText("first task", { exact: true })).toHaveCount(1);
    await expect(page.getByText("second task", { exact: true })).toHaveCount(1);
    await expect(page.getByText(HELD_QUEUE_NOTE)).toBeVisible();
    expect(await sentTexts()).toEqual(["first task"]);

    await expect(editQueued.first()).toBeEnabled();
    await editQueued.first().click();
    await expect(composer(page)).toHaveValue("first task");
    await expect(editQueued).toHaveCount(1);
    // Send ignores clicks for 300 ms after the composer changes.
    await page.waitForTimeout(500);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect
      .poll(sentTexts, { timeout: 30_000 })
      .toEqual(["first task", "first task", "second task"]);
    await expect(page.getByRole("button", { name: "Stop response" })).toHaveCount(0, { timeout: 20_000 });
    await page.waitForTimeout(1_000);
    expect(await sentTexts()).toEqual(["first task", "first task", "second task"]);
    await expect(page.getByText(HELD_QUEUE_NOTE)).toHaveCount(0);
  });
}

test("a held queue tells the user that its subscription route is not confirmed", async ({ page }) => {
  const { stored, sentTexts } = await failFirstSendWithQueue(page);
  await expect(page.getByText(HELD_QUEUE_NOTE)).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const row = (await ipc.storage.listConversations()).find((item) => item.draft === "first task");
    localStorage.setItem(`halv.chatSubscriptionRouteHold.v1:${row?.id ?? ""}`, "1");
  });

  await page.getByRole("button", { name: "Send message", exact: true }).click();
  // One notice is the chat error. The other one is under the queue.
  await expect(page.getByText(ROUTE_NOTE)).toHaveCount(2);
  await expect(page.getByText(HELD_QUEUE_NOTE)).toHaveCount(0);
  await expect(composer(page)).toHaveValue("first task");
  await expect.poll(stored).toMatchObject({ draft: "first task" });
  await expect(page.getByText("second task", { exact: true })).toHaveCount(1);
  expect(await sentTexts()).toEqual(["first task"]);
});

test("a reopened queue does not say that the first message failed when it is in the history", async ({ page }) => {
  // The harness database resets on reload, so the spec supplies the saved row.
  await page.route(/\/src\/harness\/mock-ipc\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const empty = /heldQueues = .*new Map\(\)/;
    expect(empty.test(body)).toBe(true);
    const queue = JSON.stringify([{ id: "next", conversationId: "audit-markdown", text: "NEXT" }]);
    await route.fulfill({
      response,
      body: body.replace(empty, `heldQueues = new Map([["audit-markdown", ${JSON.stringify(queue)}]])`),
    });
  });
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "chat-active", { timeout: 90_000 });

  await expect(page.getByText("NEXT", { exact: true })).toHaveCount(1);
  await expect(page.getByText(REOPENED_QUEUE_NOTE, { exact: true })).toBeVisible();
  await expect(page.getByText(HELD_QUEUE_NOTE)).toHaveCount(0);
});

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
