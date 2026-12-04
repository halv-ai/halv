import { expect, test, type Page } from "@playwright/test";

const URL = "/ux-audit.html?scenario=normal&flags=projectTree,workspaceTabs&sidebar=projects&ghostty=off";
const A = "Onboarding copy ideas";
const B = "Model capability notes";
const aPrompt = (page: Page) => page.locator('[data-message-id="onboarding-user-1"]');
const bPrompt = (page: Page) => page.locator('[data-message-id="api-user-1"]');
const ERROR = "Fixture A: provider returned 500";
const PARTIAL = "Fixture A: partial reply";
const SIDECAR = "Fixture: local sidecar unavailable";

const activeTab = (page: Page) => page.locator('.workspace-tab[data-active="true"]');
const banner = (page: Page) => page.locator("div.border-danger\\/40").filter({ hasText: ERROR });
const failedReply = (page: Page) => page.locator("article[data-message-id]", { hasText: PARTIAL });

async function open(page: Page, title: string) {
  await page.getByRole("searchbox", { name: "Search conversations" }).fill(title);
  await page.getByRole("complementary", { name: "Conversation navigation" })
    .getByRole("button", { name: title, exact: true }).first().click();
}

async function start(page: Page) {
  await page.goto(URL);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  const pro = page.getByRole("switch", { name: "New conversations open in Pro mode" });
  if (await pro.getAttribute("aria-checked") === "true") await pro.click();
  await expect(pro).toHaveAttribute("aria-checked", "false");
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
  await composer.fill("Fixture prompt A");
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

test("closing the failed tab leaves New task clean; Retry still targets A", async ({ page }) => {
  await start(page);
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(activeTab(page)).toHaveText("New task");
  await sendFailure(page, false);
  await expect(banner(page)).toBeVisible();
  await expect(failedReply(page)).toContainText("This response ended with an error.");
  await expect.poll(async () => (await probe(page)).sent).toBeTruthy();
  const title = await activeTab(page).innerText();
  expect(title).not.toBe("New task");
  await activeTab(page).hover();
  await page.getByRole("button", { name: `Close tab ${title}`, exact: true }).click();
  await expect(activeTab(page)).toHaveText("New task");
  await expect(page.locator("article[data-message-id]")).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);

  await open(page, title);
  await expect(failedReply(page)).toContainText("This response ended with an error.");
  await expect(banner(page)).toHaveCount(0);
  await failedReply(page).getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () => (await probe(page)).retried).toBe((await probe(page)).sent);
  await expect(page.getByText("usage footer all use the production rendering path.", { exact: false })).toBeVisible();
  await expect(failedReply(page)).toHaveCount(0);
});

test("switching to B clears the chat banner but not the global sidecar notice", async ({ page }) => {
  await page.route("**/src/harness/mock-ipc.ts", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const branch = 'case "sidecar_status":';
    expect(source).toContain(branch);
    await route.fulfill({ response, body: source.replace(branch, `${branch} return {state:"error",message:${JSON.stringify(SIDECAR)},port:8787};`) });
  });
  await start(page);
  await open(page, A);
  await expect(aPrompt(page)).toBeVisible();
  await sendFailure(page, false);
  await expect(banner(page)).toBeVisible();
  const details = page.locator("details", { has: page.getByText("Technical details", { exact: true }) });
  await expect(details).toBeVisible();
  await open(page, B);
  await expect(bPrompt(page)).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  await expect(failedReply(page)).toHaveCount(0);
  await details.getByText("Technical details", { exact: true }).click();
  await expect(details.getByText(SIDECAR, { exact: true })).toBeVisible();
});

test("a stream error that arrives with B open does not show on B or on reopening A", async ({ page }) => {
  await start(page);
  await open(page, A);
  await expect(aPrompt(page)).toBeVisible();
  await sendFailure(page, true);
  await expect.poll(async () => (await probe(page)).sent).toBeTruthy();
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
  await page.evaluate(async (error) => {
    const { ipc } = await import("/src/ipc.ts");
    const request = Object.assign(window, { releaseProjectOpen: undefined as (() => void) | undefined });
    const openProject = ipc.project.open;
    ipc.project.open = async (...args: Parameters<typeof openProject>) => {
      if (request.releaseProjectOpen) return openProject(...args);
      return new Promise<never>((_resolve, reject) => {
        request.releaseProjectOpen = () => reject(new Error(error));
      });
    };
  }, ERROR);
  await open(page, "Proxy restart investigation");
  await expect.poll(() => page.evaluate(() => Boolean(
    (window as unknown as { releaseProjectOpen?: () => void }).releaseProjectOpen,
  ))).toBe(true);
  await open(page, B);
  await expect(bPrompt(page)).toBeVisible();
  await page.evaluate(async () => {
    (window as unknown as { releaseProjectOpen: () => void }).releaseProjectOpen();
    // Let the IPC rejection and React render settle before the negative assertion.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(banner(page)).toHaveCount(0);
});
