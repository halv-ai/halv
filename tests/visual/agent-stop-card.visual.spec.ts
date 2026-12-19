import { expect, test, type Page } from "@playwright/test";
import type { WalletState } from "../../src/accountWallet";
import type { AgentSession } from "../../src/agentSessions";
import type { ConversationSummary, StoredMessage } from "../../src/types";
import { stripTab } from "./workspaceTabsProbe";

// #126: New agent here opens a Halv chat under the agentChat Labs flag, and
// a GUI agent turn that stops shows a typed stop card with a manual
// continue. The fixture transport plays the typed stop that Rust adds to
// the `error` delta; no CLI, network or real account is involved.

const WORKSPACE_ID = "audit-wt-login";
const PROMPT = "Review the fixture README";
const PARTIAL = "I read the README and started the summary";
const LIMIT_ERROR = "Claude Code turn failed: You've hit your weekly limit";
// Monday, 7 December 2026, 15:00 UTC (the harness time zone).
const RESETS_AT = Date.UTC(2026, 11, 7, 15, 0);

const WALLET: WalletState = {
  claude: {
    activeId: "claude-work",
    systemDefault: { email: "auditor@example.com", plan: null },
    accounts: [
      {
        id: "claude-work",
        email: "dev@acme.example",
        organizationName: "Acme Inc.",
        plan: "max",
        folderMissing: false,
        managed: true,
        createdAt: new Date(0).toISOString(),
      },
      {
        id: "claude-personal",
        email: "auditor.personal@example.com",
        organizationName: null,
        plan: "pro",
        folderMissing: false,
        managed: true,
        createdAt: new Date(0).toISOString(),
      },
      // A legacy entry with a linked home: Rust lists it with `needsSignIn`
      // until the user signs in again through Halv. It is not a target.
      {
        id: "claude-legacy",
        email: "legacy@example.com",
        organizationName: null,
        plan: "max",
        folderMissing: false,
        managed: false,
        needsSignIn: true,
        createdAt: new Date(0).toISOString(),
      },
    ],
  },
  codex: {
    activeId: null,
    systemDefault: { email: "auditor@example.com", plan: "pro" },
    handoffEligible: true,
    accounts: [],
  },
  recovered: false,
};

type Theme = "dark" | "light";

function stop(progress: "none" | "partialText" | "toolActivity", reason = "usageLimit") {
  return {
    reason,
    ...(reason === "usageLimit" ? { window: "weekly", resetsAt: RESETS_AT } : {}),
    progress,
    agentKind: "claude",
    laneKind: "claudeSubscription",
    accountId: "claude-work",
    agentSessionId: "fixture-gui-session",
  };
}

async function openHarness(page: Page, theme: Theme, agentChat: boolean, wallet = WALLET) {
  await page.addInitScript((seed) => {
    (window as typeof window & { __harnessWalletState?: unknown }).__harnessWalletState = seed;
    // Keep the #130 fixtures on the standalone manual card.
    localStorage.setItem("halv.agent-auto-continue.v1", JSON.stringify({ enabled: false, offered: true }));
  }, wallet);
  const flags = ["projectTree", "workspaceTabs", "shellTabs", ...(agentChat ? ["agentChat"] : [])];
  await page.goto(
    `/ux-audit.html?state=workspace-tabs-${theme}&flags=${flags.join(",")}&sidebar=projects&ghostty=off`,
  );
  await page.locator('main[data-workspace-tabs="ready"]').waitFor({ timeout: 30_000 });
}

function invoke<T>(page: Page, command: string, args: Record<string, unknown> = {}) {
  return page.evaluate(
    ({ command, args }) =>
      (
        window as typeof window & {
          __TAURI_INTERNALS__: { invoke: (command: string, args: unknown) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__.invoke(command, args),
    { command, args },
  ) as Promise<T>;
}

function chatSends(page: Page) {
  return page.evaluate(
    () =>
      (
        window as typeof window & {
          __harnessChatSends?: Array<{
            conversationId: string;
            agentBackend: string | null;
            model: string;
            accountId: string | null;
            freshSession: boolean;
            text: string;
          }>;
        }
      ).__harnessChatSends ?? [],
  );
}

function chatRegenerates(page: Page) {
  return page.evaluate(
    () =>
      (
        window as typeof window & {
          __harnessChatRegenerates?: Array<{
            conversationId: string;
            agentBackend: string | null;
            model: string;
            accountId: string | null;
            text: string | null;
          }>;
        }
      ).__harnessChatRegenerates ?? [],
  );
}

async function storedConversation(page: Page, conversationId: string) {
  return (await invoke<ConversationSummary[]>(page, "storage_list_conversations")).find(
    (row) => row.id === conversationId,
  );
}

async function storedUserTexts(page: Page, conversationId: string) {
  return (await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId }))
    .filter((row) => row.role === "user")
    .map((row) => row.content);
}

async function newAgentHere(page: Page) {
  await page
    .locator(`[data-tree-key="workspace:${WORKSPACE_ID}"] > .project-tree-row`)
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "New agent here", exact: true }).click();
}

// The harness starts on a GPT model, so New agent here would start Codex.
// The viewer signs in to Claude Code and picks a Claude Code model in a
// first chat; the default agent is then Claude Code.
async function chooseClaudeAsDefaultAgent(page: Page) {
  await invoke(page, "agent_login_launch", { agentKind: "claude" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await newAgentHere(page);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await pickModel(page, "opus");
}

async function pickModel(page: Page, model: string) {
  const options = page.getByRole("button", { name: /^Response options/ }).first();
  const dialog = page.getByRole("dialog", { name: "Response options" });
  // A mouse click does not open the menu: a hint line appears on
  // pointerdown. The keyboard opens it once the new chat has mounted.
  await expect(async () => {
    await options.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await dialog.locator("select").first().selectOption(model);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function openAgentChat(page: Page) {
  await chooseClaudeAsDefaultAgent(page);
  const before = new Set(
    (await invoke<ConversationSummary[]>(page, "storage_list_conversations")).map((row) => row.id),
  );
  const sessionsBefore = (await invoke<AgentSession[]>(page, "agent_session_list")).length;
  await newAgentHere(page);
  const created = await expect
    .poll(async () =>
      (await invoke<ConversationSummary[]>(page, "storage_list_conversations")).find(
        (row) => !before.has(row.id),
      ),
    )
    .toBeTruthy()
    .then(async () =>
      (await invoke<ConversationSummary[]>(page, "storage_list_conversations")).find(
        (row) => !before.has(row.id),
      )!,
    );
  expect(created).toMatchObject({
    mode: "chat",
    agentBackend: "claude_session",
    projectId: 1,
    workspaceId: WORKSPACE_ID,
  });
  // No terminal and no agent process opened for the chat.
  expect((await invoke<AgentSession[]>(page, "agent_session_list")).length).toBe(sessionsBefore);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  return created.id;
}

async function stopNextTurn(
  page: Page,
  deltas: string[],
  error: string,
  turnStop: unknown,
  turnDiff?: string,
) {
  await page.evaluate(
    (failure) => {
      (
        window as typeof window & { __harnessChatStreamFailure?: unknown }
      ).__harnessChatStreamFailure = failure;
    },
    { deltas, error, turnStop, turnDiff },
  );
}

async function allowNextTurn(page: Page) {
  await page.evaluate(() => {
    (window as typeof window & { __harnessChatStreamFailure?: unknown }).__harnessChatStreamFailure =
      null;
  });
}

async function sendPrompt(page: Page, text = PROMPT) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  await page.getByRole("button", { name: "Send message" }).first().click();
}

const card = (page: Page) => page.locator("[data-agent-stop-card]");

const TITLE_GAP_PX = 8;

// The transcript is the nearest ancestor of the card that scrolls, found by
// its computed overflow, as the app lays it out, not by a class name.
function readTranscript(page: Page) {
  return card(page).evaluate((node) => {
    let scroller = node.parentElement;
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") {
      scroller = scroller.parentElement;
    }
    if (!scroller) return null;
    const view = scroller.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return {
      // Whole pixels outward, as a locator screenshot of the transcript takes.
      clip: {
        x: Math.floor(view.left),
        y: Math.floor(view.top),
        width: Math.ceil(view.right) - Math.floor(view.left),
        height: Math.ceil(view.bottom) - Math.floor(view.top),
      },
      fromEnd: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      cardFromTop: Math.round(box.top - view.top),
      cardFits: box.height <= scroller.clientHeight,
    };
  });
}

test.beforeEach(async ({ context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
});

test("with the flag off, New agent here still opens the official terminal", async ({ page }) => {
  await openHarness(page, "dark", false);
  const existing = new Set(
    (await invoke<AgentSession[]>(page, "agent_session_list")).map((session) => session.id),
  );
  await newAgentHere(page);
  await expect
    .poll(async () =>
      (await invoke<AgentSession[]>(page, "agent_session_list")).find(
        (session) => !existing.has(session.id),
      )?.mode,
    )
    .toBe("terminal_embedded");
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator("[data-agent-auto-continue-offer]")).toHaveCount(0);
});

test("with the flag on, New agent here opens a Halv chat in the worktree", async ({ page }) => {
  await openHarness(page, "dark", true);
  const conversationId = await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText("Stopped: weekly limit");
  await expect(card(page)).toContainText("dev@acme.example");
  await expect(card(page)).toContainText("Claude subscription");
  await expect(card(page)).toContainText("Resets Mon 3:00 PM");
  // The stop sends nothing on its own.
  expect((await chatSends(page)).map((send) => send.conversationId)).toEqual([conversationId]);
});

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [
    [1200, 800],
    [900, 640],
  ] as const) {
    test(`stop card after a weekly limit, ${theme}, ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme });
      await openHarness(page, theme, true);
      await openAgentChat(page);
      await stopNextTurn(page, [PARTIAL], LIMIT_ERROR, stop("partialText"));
      await sendPrompt(page);
      await expect(card(page)).toBeVisible();
      // The context preview starts closed; the Codex test reads its text.
      await expect(card(page).locator("details")).not.toHaveAttribute("open", "");
      // The transcript follows the turn with a smooth scroll. At 640 px the
      // card is taller than the transcript, so a scroll from the test would
      // stop that motion halfway and crop the card at a random row.
      await expect.poll(async () => (await readTranscript(page))?.fromEnd).toBe(0);
      const end = (await readTranscript(page))!;
      if (end.cardFits) {
        await expect(card(page)).toHaveScreenshot(`agent-stop-card-${theme}-${width}x${height}.png`);
        return;
      }
      // A locator screenshot first scrolls its element into view. A card
      // taller than the transcript is never fully in view, so that scroll
      // moves the transcript up, and the follow either takes it back to the
      // end or keeps it, by how long ago the page last changed. A page
      // screenshot clipped to the transcript moves nothing.
      await expect(page).toHaveScreenshot(`agent-stop-card-${theme}-${width}x${height}.png`, {
        clip: end.clip,
      });
      // The title, the line a narrow window wraps first, is above the view at
      // the end. A wheel is a reader move, so it ends the follow and nothing
      // takes the transcript back.
      await page.mouse.move(end.clip.x + 2, end.clip.y + 2);
      await page.mouse.wheel(0, end.cardFromTop - TITLE_GAP_PX);
      await expect.poll(async () => (await readTranscript(page))?.cardFromTop).toBe(TITLE_GAP_PX);
      await expect(page).toHaveScreenshot(`agent-stop-card-${theme}-${width}x${height}-title.png`, {
        clip: end.clip,
      });
    });
  }
}

test("installed Codex without a login shows the subscription reason on the stop card", async ({ page }) => {
  // Keep the installed CLI probe, but remove the fixture's Codex login so
  // the real composer catalog drops the Codex models, as in native QA.
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({
      response,
      body: body.replace(install, `
        installUxAuditHarness({ ...selection, definition: {
          ...selection.definition, fixture: { ...selection.definition.fixture, credentials: "none" },
        } });
      `),
    });
  });
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openHarness(page, "dark", true, {
    ...WALLET,
    codex: { activeId: null, systemDefault: { email: null, plan: null }, accounts: [], handoffEligible: false },
  });
  await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  const target = card(page).locator('[data-agent-stop-target="codex"]');
  await expect(target).toBeDisabled();
  await expect(target.getByText("Continue with Codex", { exact: true })).toBeVisible();
  await expect(target).toContainText("ChatGPT subscription required");
  expect(await chatSends(page)).toHaveLength(1);
});

test("a cached Codex model does not enable Continue without a subscription", async ({ page }) => {
  await openHarness(page, "dark", true, {
    ...WALLET,
    codex: { activeId: null, systemDefault: { email: null, plan: null }, accounts: [] },
  });
  await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  const target = card(page).locator('[data-agent-stop-target="codex"]');
  await expect(target).toContainText("Continue with Codex:");
  await expect(target).toContainText("ChatGPT subscription required");
  await expect(target).toBeDisabled();
  expect(await chatSends(page)).toHaveLength(1);
});

test("after a no-progress Codex handoff, reopening and Retry use the original Claude route", async ({
  page,
}) => {
  await openHarness(page, "dark", true);
  const conversationId = await openAgentChat(page);
  const regenerate = page.getByRole("button", { name: "Regenerate", exact: true });
  // Pin a Claude account other than the wallet default, so a fallback to
  // the active account cannot accidentally satisfy the Retry assertion.
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page, "Set up the fixture");
  await expect(card(page)).toBeVisible();
  await allowNextTurn(page);
  await card(page).locator('[data-agent-stop-target="claude:claude-personal"]').click();
  await expect(regenerate.last()).toBeEnabled();
  await page.waitForTimeout(500); // Stop-click guard.
  await stopNextTurn(page, [], LIMIT_ERROR, {
    ...stop("none"),
    accountId: "claude-personal",
    agentSessionId: "fixture-pinned-claude-session",
  });
  await sendPrompt(page);
  await expect(card(page)).toContainText("auditor.personal@example.com");
  const originalUserTexts = await storedUserTexts(page, conversationId);
  expect(originalUserTexts.at(-1)).toBe(PROMPT);
  const originalRoute = {
    agentBackend: "claude_session",
    agentSessionModel: "opus",
    model: "opus",
  };
  expect(await storedConversation(page, conversationId)).toMatchObject(originalRoute);
  const context = await card(page).locator("[data-agent-stop-context]").textContent();
  expect(context).toContain(PROMPT);

  const destinationError = "Fixture Codex subscription unavailable at launch";
  await stopNextTurn(page, [], destinationError, null);
  const codexContinue = card(page).locator('[data-agent-stop-target="codex"]');
  await codexContinue.click();
  await expect(card(page)).toContainText(destinationError);
  await expect(codexContinue).toBeEnabled();
  expect(await chatSends(page)).toHaveLength(4);
  expect((await chatSends(page))[3]).toMatchObject({
    conversationId,
    agentBackend: "codex_session",
    accountId: "system",
    freshSession: true,
    text: context,
  });

  // Switch conversations in the same page. A hard reload would reseed the
  // in-memory fixture storage and discard the conversation being tested.
  await stripTab(page, /Proxy restart investigation/).click();
  const originalPrompt = page.locator("article[data-message-id]").getByText(PROMPT, { exact: true });
  await expect(originalPrompt).not.toBeVisible();
  await page.locator(`[data-workspace-tab-key="conversation:${conversationId}"]`).click();
  await expect(originalPrompt).toBeVisible();
  await expect(page.getByRole("button", { name: /^Response options:.*Opus/ })).toBeVisible();
  expect(await storedConversation(page, conversationId)).toMatchObject(originalRoute);
  expect(await storedUserTexts(page, conversationId)).toEqual(originalUserTexts);
  expect(await chatRegenerates(page)).toEqual([]);

  await allowNextTurn(page);
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeEnabled();
  await retry.press("Enter");
  await expect.poll(() => chatRegenerates(page)).toEqual([
    {
      conversationId,
      agentBackend: "claude_session",
      model: "opus",
      accountId: "claude-personal",
      subscriptionOnly: false,
      text: PROMPT,
    },
  ]);
  await expect(regenerate.last()).toBeEnabled({ timeout: 15_000 });
  expect(await chatSends(page)).toHaveLength(4);
  expect(await storedUserTexts(page, conversationId)).toEqual(originalUserTexts);
});

const CODEX_PARTIAL = "Codex started to check the README";
const CODEX_DIFF = "diff --git a/notes.md b/notes.md\n--- a/notes.md\n+++ b/notes.md\n@@ -1 +1 @@\n-before\n+after";

for (const progress of ["partialText", "toolActivity"] as const) {
  test(`a failed Codex handoff with ${progress} keeps the new route and context`, async ({ page }) => {
    await openHarness(page, "dark", true);
    const conversationId = await openAgentChat(page);
    await stopNextTurn(page, [PARTIAL], LIMIT_ERROR, stop("partialText"));
    await sendPrompt(page);
    await expect(card(page)).toBeVisible();
    const context = await card(page).locator("[data-agent-stop-context]").textContent();
    expect(context).toContain(PROMPT);
    expect(context).toContain(PARTIAL);
    expect(context).not.toContain("dev@acme.example");

    const destinationError = "Fixture destination stopped after work";
    await stopNextTurn(
      page,
      progress === "partialText" ? [CODEX_PARTIAL] : [],
      destinationError,
      {
        ...stop(progress, "error"),
        agentKind: "codex",
        laneKind: "codexChatGpt",
        accountId: null,
        agentSessionId: "fixture-codex-session",
      },
      progress === "toolActivity" ? CODEX_DIFF : undefined,
    );
    await card(page).locator('[data-agent-stop-target="codex"]').click();
    await expect(card(page)).toContainText(destinationError);
    const sends = await chatSends(page);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({
      conversationId,
      agentBackend: "codex_session",
      accountId: "system",
      freshSession: true,
      text: context,
    });
    expect(await storedConversation(page, conversationId)).toMatchObject({
      agentBackend: "codex_session",
      agentSessionModel: sends[1].model,
      model: sends[1].model,
      workspaceId: WORKSPACE_ID,
    });
    expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT, context]);
    const articles = page.locator("article[data-message-id]");
    await expect(articles.filter({ hasText: "Continue this request" })).toHaveCount(1);
    await expect(articles.filter({ hasText: PARTIAL })).toHaveCount(2);
    if (progress === "partialText") {
      await expect(articles.filter({ hasText: CODEX_PARTIAL })).toHaveCount(1);
    } else {
      await expect(page.locator("details[data-turn-diff-id]", { hasText: "notes.md" })).toHaveCount(1);
    }
  });
}

test("after Continue with Codex, Codex turns keep its account and Claude turns do not get it", async ({
  page,
}) => {
  await openHarness(page, "dark", true, {
    ...WALLET,
    codex: {
      activeId: "codex-1",
      systemDefault: { email: null, plan: null },
      handoffEligible: true,
      accounts: [
        {
          id: "codex-1",
          email: "codex@acme.example",
          organizationName: null,
          plan: "plus",
          folderMissing: false,
          managed: true,
          createdAt: new Date(0).toISOString(),
        },
      ],
    },
  });
  const conversationId = await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  // The continue runs to the end on Codex.
  const context = await card(page).locator("[data-agent-stop-context]").textContent();
  await allowNextTurn(page);
  await card(page).locator('[data-agent-stop-target="codex"]').click();
  await expect(card(page)).toHaveCount(0);
  const handoff = (await chatSends(page))[1];
  expect(handoff).toMatchObject({
    conversationId,
    agentBackend: "codex_session",
    accountId: "codex-1",
    freshSession: true,
    text: context,
  });
  // A Codex follow-up carries the account of the continue, so Rust reuses
  // the session that the continue pinned instead of a new one.
  const regenerate = page.getByRole("button", { name: "Regenerate" }).last();
  await expect(regenerate).toBeEnabled();
  expect(await storedConversation(page, conversationId)).toMatchObject({
    agentBackend: "codex_session",
    agentSessionModel: handoff.model,
    model: handoff.model,
  });
  expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT, context]);
  const headerMenu = page.locator("summary[aria-label='Workspace and application menu']");
  await headerMenu.press("Enter");
  await expect(page.locator('[data-conversation-account="codex"]')).toHaveText("Codex · codex@acme.example");
  await expect(page.locator('[data-conversation-account="claude"]')).toHaveCount(0);
  await headerMenu.press("Escape");
  await page.waitForTimeout(500);
  await sendPrompt(page);
  await expect.poll(async () => (await chatSends(page)).length).toBe(3);
  expect((await chatSends(page))[2]).toMatchObject({
    conversationId,
    agentBackend: "codex_session",
    accountId: "codex-1",
    freshSession: false,
  });
  await expect(regenerate).toBeEnabled();
  await regenerate.click();
  await expect.poll(async () => (await chatRegenerates(page)).length).toBe(1);
  expect((await chatRegenerates(page))[0]).toMatchObject({
    conversationId,
    agentBackend: "codex_session",
    model: handoff.model,
    accountId: "codex-1",
    text: PROMPT,
  });
  // Back on Claude, the conversation uses the active Claude account. The
  // Codex account id never reaches a Claude launch.
  await expect(regenerate).toBeEnabled();
  await pickModel(page, "opus");
  await page.waitForTimeout(500);
  await sendPrompt(page);
  await expect.poll(async () => (await chatSends(page)).length).toBe(4);
  expect((await chatSends(page))[3]).toMatchObject({
    conversationId,
    agentBackend: "claude_session",
    accountId: null,
    freshSession: false,
  });
  expect((await invoke<WalletState>(page, "wallet_list")).codex.activeId).toBe("codex-1");
});

test("Continue with another Claude account keeps the active account", async ({ page }) => {
  await openHarness(page, "dark", true);
  const conversationId = await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  // An account that needs a sign-in again is not offered.
  await expect(card(page).locator('[data-agent-stop-target^="claude:"]')).toHaveCount(1);
  await expect(card(page).locator('[data-agent-stop-target="claude:claude-legacy"]')).toHaveCount(0);
  await stopNextTurn(page, [], "Fixture destination stopped", null);
  await card(page).locator('[data-agent-stop-target="claude:claude-personal"]').click();
  await expect.poll(async () => (await chatSends(page)).length).toBe(2);
  expect((await chatSends(page))[1]).toMatchObject({
    conversationId,
    agentBackend: "claude_session",
    accountId: "claude-personal",
    freshSession: true,
  });
  expect((await invoke<WalletState>(page, "wallet_list")).claude.activeId).toBe("claude-work");
  // The continue did no work on the chosen account, so the conversation
  // goes back to its earlier account: a later send has no chosen account.
  await expect(card(page)).toContainText("Fixture destination stopped");
  await stopNextTurn(page, [], "Fixture next turn stopped", null);
  // The composer ignores a submit for 300 ms after a turn ends.
  await page.waitForTimeout(500);
  await sendPrompt(page);
  await expect.poll(async () => (await chatSends(page)).length).toBe(3);
  expect((await chatSends(page))[2]).toMatchObject({
    conversationId,
    agentBackend: "claude_session",
    accountId: null,
    freshSession: false,
  });
});

test("after a continue on another account, later turns and Regenerate keep it", async ({
  page,
}) => {
  await openHarness(page, "dark", true);
  const conversationId = await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  // The continue runs to the end on the chosen account.
  await allowNextTurn(page);
  await card(page).locator('[data-agent-stop-target="claude:claude-personal"]').click();
  await expect(card(page)).toHaveCount(0);
  const regenerate = page.getByRole("button", { name: "Regenerate" }).last();
  await expect(regenerate).toBeEnabled();
  await page.waitForTimeout(500);
  await sendPrompt(page);
  await expect.poll(async () => (await chatSends(page)).length).toBe(3);
  expect((await chatSends(page))[2]).toMatchObject({
    conversationId,
    agentBackend: "claude_session",
    accountId: "claude-personal",
    freshSession: false,
  });
  // Regenerate a later user prompt, not the synthetic handoff context.
  await expect(regenerate).toBeEnabled();
  await regenerate.click();
  await expect.poll(async () => (await chatRegenerates(page)).length).toBe(1);
  expect((await chatRegenerates(page))[0]).toMatchObject({
    conversationId,
    agentBackend: "claude_session",
    model: "opus",
    accountId: "claude-personal",
    text: PROMPT,
  });
  expect((await invoke<WalletState>(page, "wallet_list")).claude.activeId).toBe("claude-work");
});

test("an account that stopped earlier in the conversation is not offered again", async ({
  page,
}) => {
  await openHarness(page, "dark", true);
  await openAgentChat(page);
  await stopNextTurn(page, [], LIMIT_ERROR, stop("none"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  // The chosen account hits its limit too.
  await stopNextTurn(page, [], LIMIT_ERROR, {
    ...stop("none"),
    accountId: "claude-personal",
    agentSessionId: "fixture-gui-session-2",
  });
  await card(page).locator('[data-agent-stop-target="claude:claude-personal"]').click();
  await expect.poll(async () => (await chatSends(page)).length).toBe(2);
  await expect(card(page)).toContainText("auditor.personal@example.com");
  // Neither the first account nor the second one is offered; Codex is.
  await expect(card(page).locator('[data-agent-stop-target^="claude:claude-"]')).toHaveCount(0);
  await expect(card(page).locator('[data-agent-stop-target="claude:none"]')).toContainText(
    "Add one in Settings > AI connections",
  );
  await expect(card(page).locator('[data-agent-stop-target="codex"]')).toBeEnabled();
});

test("a stop after tool activity warns and waits for a choice", async ({ page }) => {
  await openHarness(page, "dark", true);
  await openAgentChat(page);
  await stopNextTurn(page, ["\n\n_Write: notes.md._\n\n"], LIMIT_ERROR, stop("toolActivity"));
  await sendPrompt(page);
  await expect(card(page).locator('[data-agent-stop-progress="toolActivity"]')).toBeVisible();
  await page.waitForTimeout(500);
  expect((await chatSends(page)).length).toBe(1);
});

test("an unknown signal says the reason is unavailable and offers no continue", async ({
  page,
}) => {
  await openHarness(page, "dark", true);
  await openAgentChat(page);
  await stopNextTurn(page, [], "Claude Code turn failed: rate limited", stop("none", "unavailable"));
  await sendPrompt(page);
  await expect(card(page)).toContainText("Stopped: reason unavailable");
  await expect(card(page).locator("[data-agent-stop-target]")).toHaveCount(0);
});
