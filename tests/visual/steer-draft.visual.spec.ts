import { expect, test, type Page } from "@playwright/test";

// A steer takes its text out of its own conversation, also when the user opens another one before it ends.
test.describe.configure({ timeout: 180_000 });

const SENT = "Use the smaller model";
const STEERED = "Audit agent refactor";

const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });

const conversationRow = (page: Page, title: string) =>
  page.locator(".group", { has: page.locator("button", { hasText: title }) }).first();

// The sidebar shows the open conversation only with this color.
const OPEN_ROW = /(^| )bg-accent\/10( |$)/;

async function openNewConversation(page: Page) {
  await page
    .getByRole("complementary", { name: "Conversation navigation" })
    .getByRole("button", { name: /^(New chat|New task)$/ })
    .click();
  await expect(conversationRow(page, STEERED)).not.toHaveClass(OPEN_ROW);
  // With workspace tabs, the user first chooses what the new tab opens.
  const choice = page.getByRole("button", { name: /^Text conversation/ });
  await expect(composer(page).or(choice)).toBeVisible();
  if (await choice.isVisible()) await choice.click();
  await expect(composer(page)).toBeVisible();
}

async function openChat(page: Page, query = "") {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await page.goto(`/ux-audit.html?state=chat-active&theme=dark${query}`);
  await expect(page.locator("html")).toHaveAttribute(
    "data-visual-ready",
    "chat-active",
    { timeout: 90_000 },
  );
  await openConversation(page, STEERED);
}

async function openConversation(page: Page, title: string) {
  await conversationRow(page, title).getByRole("button").first().click();
  await expect(conversationRow(page, title)).toHaveClass(OPEN_ROW);
}

/** Starts a turn in the open conversation, then sends a steer that waits for `deliver` or `refuse`. */
async function sendHeldSteer(page: Page, text = SENT) {
  const turn = await page.evaluateHandle(async () => {
    const ipcPath = "/src/ipc.ts";
    const sessionsPath = "/src/agentSessions.ts";
    const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
    const { agentSessionStore } = (await import(sessionsPath)) as typeof import("../../src/agentSessions");
    const state = {
      sent: [] as { conversationId: string | null; text: string; mentions: string[] }[],
      steers: [] as { conversationId: string; text: string }[],
      deliver: () => {},
      refuse: () => {},
    };
    const answer = new Promise<void>((resolve, reject) => {
      state.deliver = resolve;
      state.refuse = () => reject(new Error("The agent did not take the message."));
    });
    const list = ipc.agent.sessionList;
    ipc.agent.sessionList = async () => {
      const now = new Date().toISOString();
      const conversationId = state.sent[0]?.conversationId;
      const sessions = await list();
      if (!conversationId) return sessions;
      return [
        ...sessions,
        {
          id: "steered", conversationId, agentKind: "claude", laneKind: "claudeSubscription", mode: "gui",
          status: "running", model: "opus", cwd: "/fixture", pid: 1, createdAt: now, lastActiveAt: now,
        },
      ];
    };
    // The turns of this page do not end.
    ipc.chat.send = async ({ conversationId, text, mentions }) => {
      state.sent.push({ conversationId: conversationId ?? null, text, mentions: mentions ?? [] });
      await agentSessionStore.refreshSessions();
      return new Promise(() => {});
    };
    ipc.chat.steer = async ({ conversationId, text }) => {
      state.steers.push({ conversationId, text });
      await answer;
    };
    return state;
  });
  await composer(page).fill("Start a long turn");
  await composer(page).press("Enter");
  await expect.poll(() => turn.evaluate((state) => state.sent.length)).toBe(1);
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill(text);
  await expect(page.getByRole("button", { name: "Steer the current response", exact: true })).toBeVisible();
  await composer(page).press("Enter");
  await expect.poll(() => turn.evaluate((state) => state.steers.length)).toBe(1);
  return turn;
}

type Turn = Awaited<ReturnType<typeof sendHeldSteer>>;

/** The composer names the pending steer in every conversation, so its end shows there. */
async function finish(page: Page, turn: Turn, result: "deliver" | "refuse") {
  const pending = page.getByRole("button", { name: "Halv is steering the current response." });
  await turn.evaluate((state, end) => state[end](), result);
  await expect(pending).toHaveCount(0);
  // Drafts and references settle in the effects of the next frames.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function expectOneSteer(turn: Turn) {
  const { sent, steers } = await turn.evaluate(({ sent, steers }) => ({ sent, steers }));
  expect(steers).toEqual([{ conversationId: sent[0].conversationId, text: SENT }]);
}

for (const [layout, query] of [["one conversation", ""], ["workspace tabs", "&flags=workspaceTabs"]]) {
  for (const destination of ["a draft", "an answered conversation", "a new conversation"]) {
    test(`a steer leaves no text behind when the user opens ${destination}, with ${layout}`, async ({ page }) => {
      await openChat(page, query);
      // It starts with the sent text, so only its conversation tells the two apart.
      const draft = `${SENT} for the summary`;
      if (destination === "a draft") {
        await openNewConversation(page);
        await composer(page).fill(draft);
        await expect(conversationRow(page, draft)).toBeVisible();
        await openConversation(page, STEERED);
      }
      const turn = await sendHeldSteer(page);
      if (destination === "a draft") await openConversation(page, draft);
      else if (destination === "a new conversation") await openNewConversation(page);
      else await openConversation(page, "Release checklist");
      const open = destination === "a draft" ? draft : "";
      await expect(composer(page)).toHaveValue(open);

      await finish(page, turn, "deliver");
      await expect(composer(page)).toHaveValue(open);
      await openConversation(page, STEERED);
      await expect(composer(page)).toHaveValue("");
      await expectOneSteer(turn);
    });
  }
}

test("a steer keeps the file and the reference of the conversation that the user opened", async ({ page }) => {
  await openChat(page);
  const turn = await sendHeldSteer(page);
  await openConversation(page, "Proxy restart investigation");
  await composer(page).pressSequentially("@Audit");
  await expect(page.getByRole("button", { name: /^@Audit agent refactor Conversation/ })).toBeVisible();
  await composer(page).press("Enter");
  const reference = page.getByRole("button", { name: /Remove .*Audit agent refactor/ });
  await expect(reference).toBeVisible();
  await composer(page).pressSequentially("Read @ARCHITECTURE");
  await expect(page.getByRole("button", { name: /ARCHITECTURE\.md/ })).toBeVisible();
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue(/Read @\{ARCHITECTURE\.md\} $/);

  await finish(page, turn, "deliver");
  await expect(reference).toBeVisible();
  await composer(page).press("Enter");
  await expect.poll(() => turn.evaluate((state) => state.sent.length)).toBe(2);
  expect(await turn.evaluate((state) => state.sent[1])).toMatchObject({
    text: expect.stringContaining("Read @{ARCHITECTURE.md}"),
    mentions: ["ARCHITECTURE.md"],
  });
  await expectOneSteer(turn);
});

test("text typed after a steer stays in its conversation", async ({ page }) => {
  await openChat(page);
  const turn = await sendHeldSteer(page);
  await composer(page).fill(`${SENT}Then run the tests`);
  await openConversation(page, "Release checklist");
  await finish(page, turn, "deliver");
  await openConversation(page, STEERED);
  await expect(composer(page)).toHaveValue("Then run the tests");
  await expectOneSteer(turn);
});

test("a refused steer keeps its text in its conversation", async ({ page }) => {
  await openChat(page);
  const turn = await sendHeldSteer(page);
  await openConversation(page, "Release checklist");
  await finish(page, turn, "refuse");
  await expect(composer(page)).toHaveValue("");
  await openConversation(page, STEERED);
  await expect(composer(page)).toHaveValue(SENT);
  await expectOneSteer(turn);
});

for (const before of ["", " and"]) {
  test(`probe: a key before React renders again, after typing "${before}"`, async ({ page }) => {
    await openChat(page);
    const turn = await sendHeldSteer(page);
    if (before) await composer(page).pressSequentially(before);
    const shown = await composer(page).evaluateHandle((element) => element as HTMLTextAreaElement);
    const seen = await page.evaluate(async ([state, field]) => {
      state.deliver();
      // Only microtasks run here, so React has no task of its own to render in.
      for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
      const atKey = field.value;
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      set.call(field, `${field.value} wait`);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return atKey;
    }, [turn, shown] as const);
    console.log(`field at the key: ${JSON.stringify(seen)}`);
    await expect(page.getByRole("button", { name: "Halv is steering the current response." })).toHaveCount(0);
    await page.waitForTimeout(500);
    await page.screenshot({ path: test.info().outputPath("typed.png") });
    await expect(composer(page)).toHaveValue(`${before} wait`);
    await expectOneSteer(turn);
  });
}
