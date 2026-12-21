import { expect, test, type Page } from "@playwright/test";
import { activeTab, openFromSearch, TABS_QUERY, treeRow } from "./workspaceTabsProbe";

// Search matches message content. The result button uses the conversation title.
const A = { title: "Onboarding copy ideas", query: "first-run checklist prioritize" };
const B = { title: "Model capability notes", query: "Which reasoning levels" };
const PROJECT_CHAT = {
  title: "Proxy restart investigation",
  query: "managed proxy stop restarting",
  projectId: 1,
};
const PROMPT = "Fixture prompt A";
const aPrompt = (page: Page) => page.locator('[data-message-id="onboarding-user-1"]');
const bPrompt = (page: Page) => page.locator('[data-message-id="api-user-1"]');
const ERROR = "Fixture A: provider returned 500";
const PARTIAL = "Fixture A: partial reply";
const SIDECAR = "managed proxy exited (exit status: 1) on port 8787";

const banner = (page: Page) => page.locator("div.border-danger\\/40").filter({ hasText: ERROR });
const failedReply = (page: Page) => page.locator("article[data-message-id]", { hasText: PARTIAL });

function open(page: Page, { query, title }: { query: string; title: string }) {
  return openFromSearch(page, query, title, {
    focusTarget: page.getByRole("textbox", { name: "Message" }),
  });
}

async function start(page: Page, scenario = "normal") {
  await page.goto(`/ux-audit.html?scenario=${scenario}&${TABS_QUERY}`);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}

const launcher = (page: Page) => page.locator("[data-workspace-launcher]");

// An empty workspace shows the launcher (#759). Its Text conversation
// choice opens the chat composer.
async function openEmptyComposer(page: Page, projectId = 2) {
  await treeRow(page, `project:${projectId}`).click();
  await launcher(page).locator('[data-launcher-item="text"]').click();
  await expect(activeTab(page)).toHaveText("Text conversation");
}

async function sendFailure(page: Page, hold: boolean) {
  await page.evaluate(async ({ error, partial, hold }) => {
    const { ipc } = await import("/src/ipc.ts");
    const fixture = Object.assign(window, {
      __harnessChatStreamFailure: { error, deltas: [partial] } as unknown,
      chatErrorProbe: {
        sent: undefined as string | null | undefined,
        retried: undefined as string | undefined,
        release: () => {},
        finished: false,
      },
    });
    const state = fixture.chatErrorProbe;
    const send = ipc.chat.send;
    const regenerate = ipc.chat.regenerate;
    ipc.chat.send = async (request: Parameters<typeof send>[0]) => {
      state.sent = request.conversationId;
      if (hold) await new Promise<void>((resolve) => { state.release = resolve; });
      try {
        return await send(request);
      } finally {
        fixture.__harnessChatStreamFailure = null;
        state.finished = true;
      }
    };
    ipc.chat.regenerate = (request: Parameters<typeof regenerate>[0]) => {
      state.retried = request.conversationId;
      return regenerate(request);
    };
  }, { error: ERROR, partial: PARTIAL, hold });
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(PROMPT);
  await page.getByRole("button", { name: "Send message", exact: true }).first().click();
  await expect(composer).toHaveValue("");
}

async function probe(page: Page) {
  return page.evaluate(() => {
    const state = (window as unknown as {
      chatErrorProbe: { sent?: string | null; retried?: string; finished: boolean };
    }).chatErrorProbe;
    return { sent: state.sent, retried: state.retried, finished: state.finished };
  });
}

test("closing the failed tab leaves the launcher clean; Retry still targets A", async ({ page }) => {
  await start(page);
  await openEmptyComposer(page);
  await sendFailure(page, false);
  await expect(banner(page)).toBeVisible();
  await expect(failedReply(page)).toContainText("This response ended with an error.");
  await expect.poll(async () => (await probe(page)).sent).toBeTruthy();
  const title = await activeTab(page).innerText();
  expect(title).not.toBe("Text conversation");
  await activeTab(page).hover();
  await page.getByRole("button", { name: `Close tab ${title}`, exact: true }).click();
  // The last tab closed: the workspace is back on its launcher (#759).
  await expect(launcher(page)).toBeVisible();
  await expect(page.locator("article[data-message-id]")).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);

  await open(page, { query: PROMPT, title });
  await expect(failedReply(page)).toContainText("This response ended with an error.");
  await expect(banner(page)).toHaveCount(0);
  await failedReply(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () => (await probe(page)).retried).toBe((await probe(page)).sent);
  await expect(page.getByText("usage footer all use the production rendering path.", { exact: false })).toBeVisible();
  await expect(failedReply(page)).toHaveCount(0);
});

test("switching to B clears only the transient chat banner", async ({ page }) => {
  await start(page);
  await open(page, A);
  await expect(aPrompt(page)).toBeVisible();
  await sendFailure(page, false);
  await expect(banner(page)).toBeVisible();
  await open(page, B);
  await expect(bPrompt(page)).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  await expect(failedReply(page)).toHaveCount(0);
});

test("the sidecar notice stays independent of the selected chat", async ({ page }) => {
  await start(page, "proxy-error");
  const details = page.locator("details", { has: page.getByText("Technical details", { exact: true }) });
  async function expectEmptyViewWithSidecarError(projectId: number) {
    await openEmptyComposer(page, projectId);
    await expect(page.locator("article[data-message-id]")).toHaveCount(0);
    await expect(banner(page)).toHaveCount(0);
    await expect(details).toHaveJSProperty("open", false);
    // Blurring the composer moves the summary between pointerdown and pointerup.
    // Enter activates the native disclosure without that layout shift.
    // The new tab asks for composer focus more than once, some frames apart.
    // A late request can take the focus between press() focusing the summary
    // and the Enter key, so press again only while the details stay closed.
    await expect(async () => {
      if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) {
        await details.locator("summary").press("Enter");
      }
      await expect(details).toHaveJSProperty("open", true, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(details.getByText(SIDECAR, { exact: true })).toBeVisible();
  }

  await expectEmptyViewWithSidecarError(2);
  await open(page, B);
  await expect(bPrompt(page)).toBeVisible();
  await expect(details).toHaveCount(0);
  await expectEmptyViewWithSidecarError(1);
});

test("removing an unsent draft discards its save error", async ({ page }) => {
  await start(page);
  await openEmptyComposer(page);
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Unsent draft");
  await expect(activeTab(page)).toHaveText("Unsent draft");
  await page.evaluate(async (error) => {
    const { ipc } = await import("/src/ipc.ts");
    const save = ipc.storage.setConversationDraft;
    ipc.storage.setConversationDraft = (request: Parameters<typeof save>[0]) =>
      request.draft ? Promise.reject(new Error(error)) : save(request);
  }, ERROR);
  await composer.fill("Edited draft");
  await expect(banner(page)).toBeVisible();
  await composer.fill("");
  // Clearing the text keeps the composer, not the launcher.
  await expect(activeTab(page)).toHaveText("Text conversation");
  await expect(composer).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test("a stream error that arrives with B open does not show on B or on reopening A", async ({ page }) => {
  await start(page);
  await open(page, A);
  await expect(aPrompt(page)).toBeVisible();
  await sendFailure(page, true);
  await expect.poll(async () => (await probe(page)).sent).toBe("audit-onboarding");
  await open(page, B);
  await expect(bPrompt(page)).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { chatErrorProbe: { release: () => void } }).chatErrorProbe.release();
  });
  await expect.poll(async () => (await probe(page)).finished).toBe(true);
  await expect(bPrompt(page)).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  await open(page, A);
  await expect(failedReply(page)).toContainText("This response ended with an error.");
  await expect(banner(page)).toHaveCount(0);
});


test("a project open error from A does not replace B's view", async ({ page }) => {
  await start(page);
  await page.evaluate(async ({ error, projectId }) => {
    const { ipc } = await import("/src/ipc.ts");
    const request = Object.assign(window, { releaseProjectOpen: undefined as (() => void) | undefined });
    const openProject = ipc.project.open;
    ipc.project.open = async (args: { id: number }) => {
      if (args.id !== projectId || request.releaseProjectOpen) return openProject(args);
      return new Promise<never>((_resolve, reject) => {
        request.releaseProjectOpen = () => reject(new Error(error));
      });
    };
  }, { error: ERROR, projectId: PROJECT_CHAT.projectId });
  await open(page, PROJECT_CHAT);
  await expect(page.locator('[data-message-id="proxy-user-1"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(
    (window as unknown as { releaseProjectOpen?: () => void }).releaseProjectOpen,
  ))).toBe(true);
  await open(page, B);
  await expect(bPrompt(page)).toBeVisible();
  await Promise.all([
    page.waitForEvent("console", (message) =>
      message.type() === "error" && message.text().includes("project_open failed on conversation load") &&
      message.text().includes(ERROR),
    ),
    page.evaluate(async () => {
      (window as unknown as { releaseProjectOpen: () => void }).releaseProjectOpen();
      // Let the IPC rejection and React render settle before the negative assertion.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }),
  ]);
  await expect(bPrompt(page)).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});
