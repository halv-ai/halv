import { expect, test, type Page } from "@playwright/test";
import type { WalletState } from "../../src/accountWallet";
import type { TurnStop } from "../../src/agentHandoff";
import type { HarnessPendingHandoff } from "../../src/harness/mock-ipc";
import type { PendingHandoff } from "../../src/ipc";
import type { ConversationSummary, StoredMessage, WorkspaceStatus } from "../../src/types";
import { activeTab, openFromSearch, stripTab, treeRow } from "./workspaceTabsProbe";

const SETTING = "halv.agent-auto-continue.v1";
const ENABLED = { enabled: true, offered: true };
const REFUSED = { enabled: false, offered: true };
const WORKSPACE_ID = "audit-wt-login";
const PROMPT = "Review the fixture README";
const PARTIAL = "I checked the setup instructions but have not written the summary.";
const FOLLOW_UP = "Check the examples as well";
const RESETS_AT = Date.UTC(2026, 11, 7, 15, 0);
const CLAUDE_WORK = "claude-work";
const CLAUDE_PERSONAL = "claude-personal";
const CODEX = "codex-work";

const account = (id: string, email: string, plan: string) => ({
  id,
  email,
  plan,
  createdAt: new Date(0).toISOString(),
  organizationName: null,
  folderMissing: false,
  managed: true,
});

const WALLET: WalletState = {
  claude: {
    activeId: CLAUDE_WORK,
    systemDefault: { email: "dev@acme.example", plan: "max" },
    accounts: [
      account(CLAUDE_WORK, "dev@acme.example", "max"),
      account(CLAUDE_PERSONAL, "auditor.personal@example.com", "pro"),
      { ...account("claude-legacy", "legacy@example.com", "max"), needsSignIn: true },
    ],
  },
  codex: {
    activeId: CODEX,
    systemDefault: { email: null, plan: null },
    handoffEligible: true,
    accounts: [account(CODEX, "codex@acme.example", "plus")],
  },
  recovered: false,
};

type Provider = "claude" | "codex";
type Theme = "dark" | "light";
type Setting = typeof ENABLED;
type Send = {
  conversationId: string;
  agentBackend: string | null;
  model: string;
  accountId: string | null;
  freshSession: boolean;
  automaticContinuation: boolean;
  subscriptionOnly: boolean;
  text: string;
};

const offer = (page: Page) => page.locator("[data-agent-auto-continue-offer]");
const notice = (page: Page) => page.locator("[data-agent-auto-continue-notice]");
const exhausted = (page: Page) => page.locator("[data-agent-auto-continue-exhausted]");
const card = (page: Page) => page.locator("[data-agent-stop-card]");
const setting = (page: Page) => page.locator("#agent-auto-continue-setting");

function limit(provider: Provider, accountId: string, turn: string, partial?: string) {
  const turnStop: TurnStop = {
    reason: "usageLimit",
    window: "weekly",
    resetsAt: RESETS_AT,
    progress: partial ? "partialText" : "none",
    agentKind: provider,
    laneKind: provider === "claude" ? "claudeSubscription" : "codexChatGpt",
    accountId,
    agentSessionId: `fixture-${provider}-${accountId}`,
    turnId: `fixture-turn-${turn}`,
  };
  return {
    deltas: partial ? [partial] : [],
    error: `${provider === "claude" ? "Claude Code" : "Codex"} turn failed: You've hit your weekly limit`,
    turnStop,
  };
}

type Failure = ReturnType<typeof limit>;
type Rejection = { error: string; deltas: string[]; preSubmitRejected?: true; turnStop?: TurnStop };

function invoke<T>(page: Page, command: string, args: Record<string, unknown> = {}) {
  return page.evaluate(
    ({ command, args }) =>
      (window as typeof window & {
        __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<T> };
      }).__TAURI_INTERNALS__.invoke(command, args),
    { command, args },
  );
}

function sends(page: Page) {
  return page.evaluate(() => (window as typeof window & { __harnessChatSends?: Send[] })
    .__harnessChatSends ?? []);
}

function scriptTurns(page: Page, ...failures: Array<Rejection | null>) {
  return page.evaluate((queue) => {
    (window as typeof window & { __harnessChatStreamFailures?: typeof queue })
      .__harnessChatStreamFailures = queue;
  }, failures);
}

/** The texts of the queue under the composer, from the first to the last. */
function queuedTexts(page: Page) {
  return page.getByText("Queued", { exact: true }).locator("+ span");
}

function storedSetting(page: Page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), SETTING);
}

async function storedUserTexts(page: Page, conversationId: string) {
  return (await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId }))
    .filter((message) => message.role === "user")
    .map((message) => message.content);
}

async function openHarness(page: Page, theme: Theme, seed: Setting | null = null, wallet = WALLET) {
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript(({ wallet, key, seed }) => {
    (window as typeof window & { __harnessWalletState?: WalletState }).__harnessWalletState = wallet;
    if (seed) localStorage.setItem(key, JSON.stringify(seed));
  }, { wallet, key: SETTING, seed });
  await page.goto(
    `/ux-audit.html?state=workspace-tabs-${theme}&flags=projectTree,workspaceTabs,shellTabs,agentChat&sidebar=projects&ghostty=off`,
  );
  await page.locator('main[data-workspace-tabs="ready"]').waitFor({ timeout: 30_000 });
  await invoke(page, "agent_login_launch", { agentKind: "claude" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

async function newAgentHere(page: Page) {
  await page.locator(`[data-tree-key="workspace:${WORKSPACE_ID}"] > .project-tree-row`)
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "New agent here", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
}

async function openClaudeChat(page: Page) {
  await newAgentHere(page);
  const options = page.getByRole("button", { name: /^Response options/ }).first();
  const dialog = page.getByRole("dialog", { name: "Response options" });
  // The hint line can move the button on pointerdown. Open it by keyboard.
  await expect(async () => {
    await options.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await dialog.locator("select").first().selectOption("opus");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await newAgentHere(page);
  await expect(page.getByRole("button", { name: /^Response options:.*Opus/ })).toBeVisible();
}

async function sendPrompt(page: Page, text = PROMPT) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
}

async function waitForReply(page: Page, count = 1) {
  const replies = page.getByRole("heading", { name: "Browser audit response", exact: true });
  await expect(replies).toHaveCount(count);
  await expect(replies.last()).toBeVisible();
  const regenerate = page.getByRole("button", { name: "Regenerate", exact: true }).last();
  await expect(regenerate).toBeEnabled();
}

function automaticRoute(conversationId: string, provider: Provider, accountId: string) {
  return {
    conversationId,
    agentBackend: `${provider}_session`,
    accountId,
    freshSession: true,
    automaticContinuation: true,
  };
}

async function openSettings(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  await expect(setting(page)).toBeVisible();
  return dialog;
}

async function replayStop(page: Page, conversationId: string, failure: Failure) {
  await page.evaluate(async (payload) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath);
    await emitHarnessEvent("chat_delta", payload);
  }, { conversationId, kind: "error", text: failure.error, turnStop: failure.turnStop });
}

test.beforeEach(async ({ context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
});

test("automatic continuation stops once all eligible Claude and Codex routes were tried", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  const originalStop = limit("claude", CLAUDE_WORK, "first");
  const codexStop = limit("codex", CODEX, "third");
  await scriptTurns(page, originalStop, limit("claude", CLAUDE_PERSONAL, "second"), codexStop);
  await sendPrompt(page);
  await expect(exhausted(page)).toBeVisible();

  const [original, ...automatic] = await sends(page);
  expect(original).toMatchObject({ agentBackend: "claude_session", freshSession: false,
    automaticContinuation: false, text: PROMPT });
  expect(automatic).toMatchObject([
    automaticRoute(original.conversationId, "claude", CLAUDE_PERSONAL),
    automaticRoute(original.conversationId, "codex", CODEX),
  ]);
  await expect(offer(page)).toHaveCount(0);
  expect(await storedUserTexts(page, original.conversationId)).toEqual([PROMPT]);
  const wallet = await invoke<WalletState>(page, "wallet_list");
  expect(wallet.claude.activeId).toBe(CLAUDE_WORK);
  expect(wallet.codex.activeId).toBe(CODEX);

  // A late copy of an old event and a remount of the conversation must not
  // restart the chain. The queue is empty, so a stray send would succeed.
  await replayStop(page, original.conversationId, originalStop);
  await replayStop(page, original.conversationId, codexStop);
  await stripTab(page, /Proxy restart investigation/).click();
  await page.locator(`[data-workspace-tab-key="conversation:${original.conversationId}"]`).click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  // A negative assertion needs time for the render effects and queued IPC.
  await page.waitForTimeout(400);
  expect(await sends(page)).toEqual([original, ...automatic]);
});

test.describe("candidate rejection", () => {
  const refusal = { error: "The selected subscription could not be verified", deltas: [] };

  test("tries the next route after a proven pre-submit rejection", async ({ page }) => {
    await openHarness(page, "dark", ENABLED);
    await openClaudeChat(page);
    await scriptTurns(page, limit("claude", CLAUDE_WORK, "rejection-source", PARTIAL),
      { ...refusal, preSubmitRejected: true }, null);
    await sendPrompt(page);
    await expect(notice(page)).toBeVisible();
    await waitForReply(page);
    const [original, ...automatic] = await sends(page);
    expect(automatic).toMatchObject([
      automaticRoute(original.conversationId, "claude", CLAUDE_PERSONAL),
      automaticRoute(original.conversationId, "codex", CODEX),
    ]);
    expect(automatic[1].text).toBe(automatic[0].text);
    expect(automatic[1].text).toContain(PARTIAL);
  });

  for (const condition of ["untyped", "unavailable", "tool activity"] as const) {
    test(`does not try another route after ${condition}`, async ({ page }) => {
      await openHarness(page, "dark", ENABLED);
      await openClaudeChat(page);
      const candidate = limit("claude", CLAUDE_PERSONAL, "candidate");
      const failure = condition === "untyped" ? refusal : {
        ...refusal,
        turnStop: condition === "unavailable"
          ? { ...candidate.turnStop, reason: "unavailable" as const }
          : { ...candidate.turnStop, progress: "toolActivity" as const },
      };
      await scriptTurns(page, limit("claude", CLAUDE_WORK, "uncertain-source"), failure, null);
      await sendPrompt(page);
      await expect(page.getByText(refusal.error, { exact: false }).first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
      await expect(notice(page)).toHaveCount(condition === "tool activity" ? 1 : 0);
      expect(await sends(page)).toHaveLength(2);
    });
  }
});

test("a Codex stop can automatically continue with Claude", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await newAgentHere(page);
  await scriptTurns(page, limit("codex", CODEX, "codex-first"), null);
  await sendPrompt(page);
  await expect(notice(page)).toBeVisible();
  await waitForReply(page);
  const [original, ...automatic] = await sends(page);
  expect(original).toMatchObject({ agentBackend: "codex_session", freshSession: false,
    automaticContinuation: false, text: PROMPT });
  expect(automatic).toMatchObject([automaticRoute(original.conversationId, "claude", CLAUDE_WORK)]);
  await expect(exhausted(page)).toHaveCount(0);
});

test("automatic continuation carries partial text without duplicating the user prompt", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  const failure = limit("claude", CLAUDE_WORK, "partial", PARTIAL);
  await scriptTurns(page, failure, null);
  await sendPrompt(page);
  await expect(notice(page)).toBeVisible();
  await waitForReply(page);
  const [original, ...automatic] = await sends(page);
  expect(automatic).toMatchObject([automaticRoute(original.conversationId, "claude", CLAUDE_PERSONAL)]);
  expect(automatic[0].text).toContain(PROMPT);
  expect(automatic[0].text).toContain(PARTIAL);
  expect(automatic[0].text).not.toContain("dev@acme.example");
  const articles = page.locator("article[data-message-id]");
  await expect(articles.getByText(PARTIAL, { exact: true })).toBeVisible();
  const prompts = await storedUserTexts(page, original.conversationId);
  expect(prompts.filter((text) => text === PROMPT)).toEqual([PROMPT]);

  await replayStop(page, original.conversationId, failure);
  await expect(card(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(1);
  expect(await sends(page)).toEqual([original, ...automatic]);
});

test("a typed stop after tool activity still requires a manual choice", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  const failure = limit("claude", CLAUDE_WORK, "tool-activity");
  await scriptTurns(page, {
    ...failure,
    turnStop: { ...failure.turnStop, progress: "toolActivity" },
  });
  await sendPrompt(page);
  await expect(card(page).locator('[data-agent-stop-progress="toolActivity"]')).toBeVisible();
  await expect(card(page).locator('[data-agent-stop-target="codex"]')).toBeEnabled();
  await expect(offer(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(await sends(page)).toHaveLength(1);
});

test("Not now is offered once and leaves the standalone manual Continue action unchanged", async ({ page }) => {
  await openHarness(page, "dark");
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "refused"));
  await sendPrompt(page);
  await expect(offer(page)).toBeVisible();
  expect(await sends(page)).toHaveLength(1);
  await offer(page).getByRole("button", { name: "Not now", exact: true }).click();
  await expect(offer(page)).toHaveCount(0);
  expect(await storedSetting(page)).toEqual(REFUSED);

  await newAgentHere(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "later"), null);
  await sendPrompt(page, FOLLOW_UP);
  await expect(card(page)).toBeVisible();
  await expect(offer(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(await sends(page)).toHaveLength(2);
  const manualContext = await card(page).locator("[data-agent-stop-context]").textContent();
  expect(manualContext).toContain(FOLLOW_UP);
  await card(page).locator('[data-agent-stop-target="codex"]').click();
  await waitForReply(page);
  const [, stopped, ...manual] = await sends(page);
  expect(manual).toMatchObject([{
    ...automaticRoute(stopped.conversationId, "codex", CODEX), automaticContinuation: false,
    text: manualContext,
  }]);
  expect(await storedUserTexts(page, stopped.conversationId)).toEqual([FOLLOW_UP, manualContext]);
  await expect(notice(page)).toHaveCount(0);
  await openSettings(page);
  await expect(setting(page)).not.toBeChecked();
});

test("an explicit return to Claude sends intervening context in a fresh session", async ({ page }) => {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  await openHarness(page, "dark", REFUSED);
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "before-return"), null, null);
  await sendPrompt(page);
  await card(page).locator('[data-agent-stop-target="codex"]').click();
  await waitForReply(page);
  const returnButton = page.getByRole("button", { name: `Return to ${WALLET.claude.accounts[0].email}` });
  await expect(returnButton).toBeDisabled();
  expect(await sends(page)).toHaveLength(2);
  await page.clock.setFixedTime(RESETS_AT + 1);
  // A different composer model is only a selection. It does not transfer
  // anything to the new provider until the user takes a send action.
  const options = page.getByRole("button", { name: /^Response options/ }).first();
  const dialog = page.getByRole("dialog", { name: "Response options" });
  await expect(async () => {
    await options.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await dialog.locator("select").first().selectOption("opus");
  await page.keyboard.press("Escape");
  expect(await sends(page)).toHaveLength(2);
  await returnButton.click();
  await expect.poll(async () => (await sends(page)).length).toBe(3);
  const [original, , back] = await sends(page);
  expect(back).toMatchObject({ ...automaticRoute(original.conversationId, "claude", CLAUDE_WORK), automaticContinuation: false });
  expect(back.text).toContain("Browser audit response");
  expect(back.text).toContain("Do not do work, run tools, or repeat any earlier action.");
  expect(back.text).not.toContain(PROMPT);
});

test("a new agent chat skips a limited default account before its first send", async ({ page }) => {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "first-chat"), null, null);
  await sendPrompt(page);
  await expect(notice(page)).toBeVisible();
  await waitForReply(page);
  await page.clock.setFixedTime(RESETS_AT - 59_000);
  await newAgentHere(page);
  await sendPrompt(page, FOLLOW_UP);
  await expect.poll(async () => (await sends(page)).length).toBe(3);
  const [original, , newChat] = await sends(page);
  expect(newChat.conversationId).not.toBe(original.conversationId);
  expect(newChat).toMatchObject({ agentBackend: "claude_session", accountId: CLAUDE_PERSONAL,
    subscriptionOnly: true, freshSession: false, automaticContinuation: false, text: FOLLOW_UP });
  await waitForReply(page);
  const rows = await invoke<ConversationSummary[]>(page, "storage_list_conversations");
  expect(rows.find((row) => row.id === newChat.conversationId)).toMatchObject({
    agentBackend: "claude_session", agentSessionModel: newChat.model, subscriptionAccountId: CLAUDE_PERSONAL,
  });
  await page.clock.setFixedTime(RESETS_AT - 58_000);
  const nextPrompt = "Check the saved notes";
  await sendPrompt(page, nextPrompt);
  await expect.poll(async () => (await sends(page)).slice(3)).toMatchObject([
    { conversationId: newChat.conversationId, model: newChat.model, agentBackend: "claude_session",
      accountId: CLAUDE_PERSONAL, subscriptionOnly: true, freshSession: false, text: nextPrompt },
  ]);
});

for (const navigate of [true, false]) {
  test(`a blocked queued send ${navigate ? "leaves B clean and waits in reopened A" : "waits and shows the subscription notice in A"}`, async ({ page }) => {
    await page.clock.setFixedTime(RESETS_AT - 60_000);
    const wallet = {
      ...WALLET,
      claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] },
      codex: { ...WALLET.codex, handoffEligible: false },
    };
    await openHarness(page, "dark", ENABLED, wallet);
    await openClaudeChat(page);
    const turn = await page.evaluateHandle(async () => {
      const ipcPath = "/src/ipc.ts";
      const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
      const state = {
        sends: [] as Array<Parameters<typeof ipc.chat.send>[0]>,
        cancels: [] as Array<Parameters<typeof ipc.chat.cancel>[0]>,
        release: () => {},
        checkedLimit: false,
      };
      // Hold the first send before the harness persists any messages.
      ipc.chat.send = (request) => {
        state.sends.push(request);
        return new Promise((_resolve, reject) => {
          state.release = () => reject(new Error("Fixture: cancelled before submission"));
        });
      };
      ipc.chat.cancel = async (request) => { state.cancels.push(request); };
      return state;
    });

    await sendPrompt(page);
    await expect.poll(() => turn.evaluate((state) => state.sends)).toMatchObject([
      { agentBackend: "claude_session", text: PROMPT },
    ]);
    const conversationId = (await turn.evaluate((state) => state.sends[0].conversationId))!;
    const aTab = page.locator(`[data-workspace-tab-key="conversation:${conversationId}"]`);
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", `conversation:${conversationId}`);

    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill(FOLLOW_UP);
    await composer.press("Alt+Enter");
    await expect(queuedTexts(page)).toHaveText([FOLLOW_UP]);
    await page.getByRole("button", { name: "Stop response", exact: true }).first().click();
    await expect.poll(() => turn.evaluate((state) => state.cancels)).toMatchObject([{ conversationId }]);

    await turn.evaluate(async (state, { stop, wallet }) => {
      const limitsPath = "/src/agentAutoContinue.ts";
      const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
      usageLimitMemory.record(stop, wallet);
      const isLimited = usageLimitMemory.isLimited.bind(usageLimitMemory);
      usageLimitMemory.isLimited = (...args) => {
        const limited = isLimited(...args);
        // Wait for a send to check the limit and for React to render.
        if (limited && args[0] === "claude" && args[1] === stop.accountId) {
          requestAnimationFrame(() => requestAnimationFrame(() => { state.checkedLimit = true; }));
        }
        return limited;
      };
    }, { stop: limit("claude", CLAUDE_WORK, "queued-first-send").turnStop, wallet });

    const banner = page.locator("div.border-danger\\/40").filter({
      hasText: "No connected subscription is available. Check the usage limits in AI connections.",
    });
    const bPrompt = page.locator('[data-message-id="api-user-1"]');
    if (navigate) {
      await openFromSearch(page, "Which reasoning levels", "Model capability notes", { focusTarget: composer });
      await expect(bPrompt).toBeVisible();
    }
    await expect(banner).toHaveCount(0);
    await turn.evaluate((state) => state.release());
    // The refused first message waits for the user, so the queue behind it does not go out.
    const waiting = navigate ? [PROMPT, FOLLOW_UP] : [FOLLOW_UP];
    await expect.poll(async () => {
      const queues = await invoke<Array<{ conversationId: string; queue: string }>>(page, "storage_list_held_queues");
      return queues.map((row) => [row.conversationId, (JSON.parse(row.queue) as Array<{ text: string }>).map((item) => item.text)]);
    }).toEqual([[conversationId, waiting]]);
    if (navigate) {
      await expect(bPrompt).toBeVisible();
      await expect(banner).toHaveCount(0);
      await expect(queuedTexts(page)).toHaveCount(0);
      await expect(composer).toHaveValue("");
      await treeRow(page, `workspace:${WORKSPACE_ID}`).click();
      await aTab.click();
      await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", `conversation:${conversationId}`);
    }
    await expect(queuedTexts(page)).toHaveText(waiting);
    await expect(page.getByText("The first message did not send. The queue waits until you send again.")).toBeVisible();
    await expect(composer).toHaveValue(navigate ? "" : PROMPT);
    await expect(banner).toHaveCount(0);
    expect(await turn.evaluate((state) => state.checkedLimit)).toBe(false);

    // The next Send tries the first message again and meets the limit. It shows the notice and
    // keeps each message once, with the new text behind the first message.
    await page.clock.setFixedTime(RESETS_AT - 59_000);
    if (navigate) await composer.fill(NEXT_PROMPT);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => turn.evaluate((state) => state.checkedLimit)).toBe(true);
    await expect(banner).toBeVisible();
    await expect(queuedTexts(page)).toHaveText(navigate ? [PROMPT, NEXT_PROMPT, FOLLOW_UP] : [PROMPT, FOLLOW_UP]);
    await expect(composer).toHaveValue("");
    expect(await turn.evaluate((state) => state.sends.map((request) => request.text))).toEqual([PROMPT]);
    expect(await storedUserTexts(page, conversationId)).toEqual([]);
  });
}

// The mock database is in memory. Restore only its rows on reload, not
// renderer state, wallet selection, stream state or the send log.
async function reopenSavedChat(
  page: Page,
  conversationId: string,
  visibleText: string | null = FOLLOW_UP,
  pendingHandoff?: Omit<HarnessPendingHandoff, "attemptId" | "requestId">,
) {
  if (pendingHandoff) {
    // The native handoff claim survives a webview reload.
    await page.addInitScript(({ conversationId, pendingHandoff }) => {
      (window as typeof window & { __harnessPendingHandoffs?: Record<string, HarnessPendingHandoff> })
        .__harnessPendingHandoffs = {
          [conversationId]: { ...pendingHandoff, attemptId: crypto.randomUUID(), requestId: null },
        };
    }, { conversationId, pendingHandoff });
  }
  const rows = await invoke<ConversationSummary[]>(page, "storage_list_conversations");
  const summary = rows.find((row) => row.id === conversationId)!;
  expect(summary).toBeDefined();
  const messages = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
  const worktree = await invoke<WorkspaceStatus | null>(page, "workspace_current", { conversationId });
  await page.route("**/src/harness/mock-ipc.ts*", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = "const state = createFixtureState(selection.definition.fixture);";
    expect(source).toContain(marker);
    await route.fulfill({ response, body: source.replace(marker, `${marker}
      state.conversations.push(${JSON.stringify(summary)});
      state.messages[${JSON.stringify(conversationId)}] = ${JSON.stringify(messages)};
      const worktree = ${JSON.stringify(worktree)};
      if (worktree && !state.worktrees.some((item) => item.id === worktree.id)) state.worktrees.push(worktree);
    `) });
  });
  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await invoke(page, "agent_login_launch", { agentKind: "claude" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  if (visibleText !== null) await expect(page.getByText(visibleText, { exact: true }).first()).toBeVisible();
  expect(await sends(page)).toHaveLength(0);
}

for (const action of ["Send", "Retry", "provider change"] as const) {
  test(`reopened automatic destination: ${action}`, async ({ page }) => {
    await openHarness(page, "dark", ENABLED);
    await openClaudeChat(page);
    await scriptTurns(page, limit("claude", CLAUDE_WORK, "before-reopen"), null);
    await sendPrompt(page);
    await waitForReply(page);
    const [{ conversationId }] = await sends(page);
    await scriptTurns(page, { deltas: [], error: "Fixture request failed without tool effects" });
    await page.waitForTimeout(350);
    await sendPrompt(page, FOLLOW_UP);
    await expect(page.getByText("Fixture request failed without tool effects").first()).toBeVisible();
    await reopenSavedChat(page, conversationId);
    const wallet = await invoke<WalletState>(page, "wallet_list");
    expect(wallet.claude.activeId).toBe(CLAUDE_WORK);
    if (action === "Retry") {
      await page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last().click();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, "__harnessChatRegenerates") ?? [])).toMatchObject([
        { conversationId, agentBackend: "claude_session", accountId: CLAUDE_PERSONAL, subscriptionOnly: true, text: FOLLOW_UP },
      ]);
    } else {
      if (action === "provider change") {
        const options = page.getByRole("button", { name: /^Response options/ }).first();
        const dialog = page.getByRole("dialog", { name: "Response options" });
        await expect(async () => {
          await options.focus();
          await page.keyboard.press("Enter");
          await expect(dialog).toBeVisible({ timeout: 1_000 });
        }).toPass({ timeout: 10_000 });
        const select = dialog.locator("select").first();
        const codex = select.locator("option").filter({ hasText: /^gpt-5\.5 · via Codex CLI$/ });
        await select.selectOption(await codex.getAttribute("value") ?? "");
        await page.keyboard.press("Escape");
      }
      await sendPrompt(page, "Check the fixture notes");
      await expect.poll(() => sends(page)).toMatchObject([action === "Send"
        ? { conversationId, agentBackend: "claude_session", accountId: CLAUDE_PERSONAL, subscriptionOnly: true }
        : { conversationId, agentBackend: "codex_session", accountId: null, subscriptionOnly: false }]);
    }
  });
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function pendingHandoff(page: Page, conversationId: string) {
  return invoke<PendingHandoff | null>(page, "agent_session_pending_handoff", { conversationId });
}

const HANDOFF_TEXT = "Continue the fixture README review";
const HANDOFF_REPLY = "Destination fixture reply";
const HANDOFF_IN_PROGRESS =
  "This conversation is still continuing in another session. Wait for its reply, then send or retry.";

function regenerates(page: Page) {
  return page.evaluate(() => Reflect.get(window, "__harnessChatRegenerates") ?? []);
}

function releaseHandoff(page: Page, conversationId: string, holdMs: number) {
  return page.evaluate(async ({ conversationId, reply, holdMs }) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { releaseHarnessHandoff } = await import(modulePath);
    // Do not wait for the claim release, so the spec can probe the hold.
    void releaseHarnessHandoff(conversationId, reply, holdMs);
  }, { conversationId, reply: HANDOFF_REPLY, holdMs });
}

test("a reload during a handoff holds Send, Retry and Edit until the native reply commits", async ({ page }) => {
  await openHarness(page, "dark", REFUSED);
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "before-reload"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  const [{ conversationId }] = await sends(page);
  const failure = limit("claude", CLAUDE_WORK, "before-reload").error;
  // The destination waits for its first output while the webview reloads.
  await reopenSavedChat(page, conversationId, PROMPT, {
    prompt: HANDOFF_TEXT,
    agentBackend: "claude_session",
    model: "opus",
    accountId: CLAUDE_PERSONAL,
  });
  const reattached = page.locator("[data-agent-reattached-handoff]");
  await expect(reattached).toContainText(HANDOFF_TEXT);
  const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
  expect(before.map((row) => [row.role, row.content.includes(failure) ? "error" : row.content]))
    .toEqual([["user", PROMPT], ["assistant", "error"]]);
  const retry = page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last();
  await expect(retry).toBeDisabled();
  await expect(page.locator('[data-message-action="edit"]')).toBeDisabled();

  // The composer shows the real state: Stop, no Send, and a draft that
  // Enter neither sends nor queues.
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeEnabled();
  for (const [label, draft] of [
    ["Message", "/theme light"],
    ["Direct shell command", "!"],
    ["Direct shell command", "!printf fixture"],
    ["Message", "Check the fixture notes"],
  ]) {
    await page.locator("textarea").filter({ visible: true }).fill(draft);
    const input = page.getByRole("textbox", { name: label, exact: true });
    await input.press("Enter");
    await expect(input).toHaveValue(draft);
    await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeEnabled();
  }
  await expect(composer).toHaveValue("Check the fixture notes");
  await expect(page.getByRole("button", { name: /^Queue/ })).toHaveCount(0);
  // Every history change through native IPC.
  for (const [command, args] of [
    ["chat_regenerate", { conversationId, model: "opus", effort: "medium" }],
    ["chat_send", { conversationId, text: "Check the fixture notes", model: "opus", effort: "medium" }],
    ["storage_truncate_from", { conversationId, messageId: before[0].id }],
  ] as const) {
    const error = await page.evaluate(({ command, args }) =>
      (window as typeof window & {
        __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<unknown> };
      }).__TAURI_INTERNALS__.invoke(command, args).then(
        () => "resolved",
        (reason: unknown) => typeof reason === "string" ? reason
          : reason instanceof Error ? reason.message : JSON.stringify(reason),
      ), { command, args });
    expect(error, command).toContain(HANDOFF_IN_PROGRESS);
  }
  await page.waitForTimeout(400);
  expect(await sends(page)).toEqual([]);
  expect(await regenerates(page)).toEqual([]);
  expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
  await expect(reattached).toBeVisible();

  const refresh = await page.evaluateHandle(async (id) => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath) as typeof import("../../src/ipc");
    const state = { routeReads: 0, messageReads: 0, allowRoute: () => {}, allowMessages: () => {} };
    const routeGate = new Promise<void>((resolve) => { state.allowRoute = resolve; });
    const messageGate = new Promise<void>((resolve) => { state.allowMessages = resolve; });
    const list = ipc.storage.listConversations;
    const get = ipc.storage.getMessages;
    const pending = ipc.agent.sessionPendingHandoff;
    ipc.storage.listConversations = async () => {
      if (await pending({ conversationId: id }) === null) {
        state.routeReads += 1;
        await routeGate;
      }
      return list();
    };
    ipc.storage.getMessages = async (args) => {
      if (args.conversationId === id) {
        state.messageReads += 1;
        await messageGate;
      }
      return get(args);
    };
    return state;
  }, conversationId);
  // `done` arrives before the claim ends. The next route and message reads
  // are held separately after release.
  await releaseHandoff(page, conversationId, 1_500);
  await page.waitForTimeout(600);
  await expect(reattached).toBeVisible();
  await expect(retry).toBeDisabled();
  expect(await sends(page)).toEqual([]);

  const assertHeld = async () => {
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toHaveCount(0);
    await expect(retry).toBeDisabled();
    await expect(page.locator('[data-message-action="edit"]')).toBeDisabled();
    await composer.press("Enter");
    await expect(composer).toHaveValue("Check the fixture notes");
  };
  await expect.poll(() => refresh.evaluate((state) => state.routeReads)).toBeGreaterThan(0);
  await assertHeld();
  await refresh.evaluate((state) => state.allowRoute());
  await expect.poll(() => refresh.evaluate((state) => state.messageReads)).toBeGreaterThan(0);
  await assertHeld();
  await refresh.evaluate((state) => state.allowMessages());
  await expect(reattached).toHaveCount(0, { timeout: 5_000 });
  await expect(page.getByText(HANDOFF_REPLY, { exact: true })).toBeVisible();
  expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT, HANDOFF_TEXT]);
  const after = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
  expect(after.filter((row) => row.content === HANDOFF_REPLY)).toHaveLength(1);

  // After the commit, Retry follows the pinned destination route.
  await expect(retry).toBeEnabled();
  await page.waitForTimeout(350);
  await retry.click();
  await expect.poll(() => regenerates(page)).toMatchObject([
    { conversationId, agentBackend: "claude_session", accountId: CLAUDE_PERSONAL, subscriptionOnly: true, text: HANDOFF_TEXT },
  ]);
  expect(await sends(page)).toEqual([]);
});

const HANDOFF_CANCELLED =
  "The continuation was stopped before its reply was saved. Retry sends the last message again.";
const OTHER_CONVERSATION = "audit-api";

test("a reload reattaches a claim even when its prompt is already in storage", async ({ page }) => {
  await openHarness(page, "dark", REFUSED);
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "stored-handoff-prompt"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  const [{ conversationId }] = await sends(page);
  await reopenSavedChat(page, conversationId, PROMPT, {
    prompt: PROMPT,
    agentBackend: "claude_session",
    model: "opus",
    accountId: CLAUDE_PERSONAL,
  });
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last()).toBeDisabled();
  await expect(page.locator('[data-message-action="edit"]')).toBeDisabled();
});

test("a Stop after a reload ends the reattached handoff and keeps the source for Retry", async ({ page }) => {
  await openHarness(page, "dark", REFUSED);
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "stop-after-reload"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  const [{ conversationId }] = await sends(page);
  await reopenSavedChat(page, conversationId, PROMPT, {
    prompt: HANDOFF_TEXT,
    agentBackend: "claude_session",
    model: "opus",
    accountId: CLAUDE_PERSONAL,
  });
  await page.evaluate(({ other }) => {
    const handoffs = (window as typeof window & {
      __harnessPendingHandoffs: Record<string, HarnessPendingHandoff>;
    }).__harnessPendingHandoffs;
    handoffs[other] = {
      attemptId: crypto.randomUUID(), requestId: null,
      prompt: "Other handoff", agentBackend: "codex_session", model: "gpt-5.6-sol", accountId: null,
    };
  }, { other: OTHER_CONVERSATION });
  const reattached = page.locator("[data-agent-reattached-handoff]");
  await expect(reattached).toContainText(HANDOFF_TEXT);
  const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Draft kept across the Stop");
  const stop = page.getByRole("button", { name: "Stop response", exact: true });
  await expect(stop).toBeEnabled();
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toHaveCount(0);

  const claim = await pendingHandoff(page, conversationId);
  expect(claim).toEqual({ attemptId: expect.stringMatching(UUID), requestId: null, text: HANDOFF_TEXT });
  const cancel = await page.evaluateHandle(async (id) => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath) as typeof import("../../src/ipc");
    const state = { calls: [] as Array<Parameters<typeof ipc.chat.cancel>[0]>, release: () => {} };
    const gate = new Promise<void>((resolve) => { state.release = resolve; });
    const requestCancel = ipc.chat.cancel;
    ipc.chat.cancel = async (args) => {
      if (args.conversationId === id) {
        state.calls.push(args);
        await gate;
      }
      return requestCancel(args);
    };
    return state;
  }, conversationId);
  await stop.click();
  const expectedCancel = [{ conversationId, handoffAttemptId: claim?.attemptId }];
  await expect.poll(() => cancel.evaluate((state) => state.calls)).toEqual(expectedCancel);
  // Stopping: the claim still holds, and nothing can be sent or retried.
  await expect(stop).toBeDisabled();
  await expect(composer).toHaveValue("Draft kept across the Stop");
  await expect(reattached).toBeVisible();
  const retry = page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last();
  await expect(retry).toBeDisabled();
  expect(await pendingHandoff(page, conversationId)).toEqual(claim);

  await openFromSearch(page, "Which reasoning levels", "Model capability notes", { focusTarget: composer });
  await expect(reattached).toContainText("Other handoff");
  await expect(stop).toBeEnabled();
  expect(await pendingHandoff(page, OTHER_CONVERSATION)).toMatchObject({ text: "Other handoff" });
  await releaseHandoff(page, OTHER_CONVERSATION, 0);
  await expect(page.getByText(HANDOFF_REPLY, { exact: true })).toBeVisible();
  await expect(reattached).toHaveCount(0);
  await treeRow(page, `workspace:${WORKSPACE_ID}`).click();
  await page.locator(`[data-workspace-tab-key="conversation:${conversationId}"]`).click();
  await expect(reattached).toContainText(HANDOFF_TEXT);
  await expect(stop).toBeDisabled();
  await expect(composer).toHaveValue("Draft kept across the Stop");
  expect(await cancel.evaluate((state) => state.calls)).toEqual(expectedCancel);
  await cancel.evaluate((state) => state.release());

  await expect(reattached).toHaveCount(0, { timeout: 5_000 });
  await expect(composer).toHaveValue("Draft kept across the Stop");
  await expect(page.getByText(HANDOFF_CANCELLED).first()).toBeVisible();
  expect(await pendingHandoff(page, conversationId)).toBeNull();
  // Stop wrote nothing to the source. B finished on its own.
  expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
  expect(await pendingHandoff(page, OTHER_CONVERSATION)).toBeNull();
  await expect(composer).toHaveValue("Draft kept across the Stop");
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  expect(await sends(page)).toEqual([]);

  // Manual Retry follows the stored source route; nothing replays by itself.
  await page.waitForTimeout(350);
  await retry.click();
  await expect.poll(() => regenerates(page)).toMatchObject([
    { conversationId, agentBackend: "claude_session", subscriptionOnly: false, text: PROMPT },
  ]);
  expect(await sends(page)).toEqual([]);
});

test("a Stop of a live automatic continuation writes nothing and does not try the next route", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  // The source hits its limit. The destination holds its claim until Stop.
  await page.evaluate(() => Reflect.set(window, "__harnessHoldLiveHandoff", true));
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "live-stop"), null);
  await sendPrompt(page);
  await expect.poll(async () => (await sends(page)).length).toBe(2);
  const [original, automatic] = await sends(page);
  expect(automatic).toMatchObject(automaticRoute(original.conversationId, "claude", CLAUDE_PERSONAL));
  await page.evaluate(async (id) => {
    const ipcPath = "/src/ipc.ts";
    const sessionsPath = "/src/agentSessions.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const { agentSessionStore } = await import(sessionsPath) as typeof import("../../src/agentSessions");
    const list = ipc.agent.sessionList;
    // A running GUI session normally makes Steer available.
    ipc.agent.sessionList = async () => [
      ...await list(),
      {
        id: "fixture-live-handoff", conversationId: id, agentKind: "claude",
        laneKind: "claudeSubscription", mode: "gui", status: "running", model: "opus",
        cwd: "/fixture", pid: 1, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(),
      },
    ];
    await agentSessionStore.refreshSessions();
  }, original.conversationId);
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(FOLLOW_UP);
  await expect(page.getByRole("button", { name: "Queue message after the current response", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Steer the current response", exact: true })).toHaveCount(0);
  const claim = await pendingHandoff(page, original.conversationId);
  expect(claim).toEqual({ attemptId: expect.stringMatching(UUID), requestId: expect.stringMatching(UUID), text: automatic.text });
  const cancel = await page.evaluateHandle(async () => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const calls: Array<Parameters<typeof ipc.chat.cancel>[0]> = [];
    const requestCancel = ipc.chat.cancel;
    ipc.chat.cancel = (args) => {
      calls.push(args);
      return requestCancel(args);
    };
    return calls;
  });
  await page.getByRole("button", { name: "Stop response", exact: true }).click();
  await expect(composer).toHaveValue(FOLLOW_UP);
  await expect(page.getByText(HANDOFF_CANCELLED).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
  // A negative assertion needs time for the render effects and queued IPC.
  await page.waitForTimeout(2_000);
  expect(await sends(page)).toEqual([original, automatic]);
  expect(await storedUserTexts(page, original.conversationId)).toEqual([PROMPT]);
  expect(await cancel.jsonValue()).toEqual([{ conversationId: original.conversationId, handoffAttemptId: claim?.attemptId }]);
  expect(await pendingHandoff(page, original.conversationId)).toBeNull();
  await expect(page.getByRole("heading", { name: "Browser audit response", exact: true })).toHaveCount(0);
});

test("Stop during the workspace read prevents the automatic handoff from dispatching", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  await sendPrompt(page, "Open an existing agent chat");
  await waitForReply(page);
  const [{ conversationId }] = await sends(page);
  const launch = await page.evaluateHandle(async (id) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const state = { workspaceReads: 0, handoffSends: 0, cancels: 0, release: () => {} };
    const gate = new Promise<void>((resolve) => { state.release = resolve; });
    let armWorkspaceGate = false;
    const readWorkspace = ipc.workspace.current;
    const send = ipc.chat.send;
    const cancel = ipc.chat.cancel;
    ipc.workspace.current = async (args) => {
      if (armWorkspaceGate && args.conversationId === id) {
        state.workspaceReads += 1;
        await gate;
      }
      return readWorkspace(args);
    };
    ipc.chat.send = (args) => {
      if (args.conversationId === id) {
        if (args.freshSession) state.handoffSends += 1;
        else armWorkspaceGate = true;
      }
      return send(args);
    };
    ipc.chat.cancel = (args) => {
      if (args.conversationId === id) state.cancels += 1;
      return cancel(args);
    };
    return state;
  }, conversationId);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "stop-during-workspace"), null);
  // Wait out the composer's submit guard after the setup turn.
  await page.waitForTimeout(350);
  await sendPrompt(page);
  await expect.poll(() => launch.evaluate((state) => state.workspaceReads)).toBeGreaterThan(0);
  const composer = page.getByRole("textbox", { name: "Message" });
  const stop = page.getByRole("button", { name: "Stop response", exact: true });
  await composer.fill(FOLLOW_UP);
  await expect(stop).toBeEnabled();
  await stop.click();
  await launch.evaluate((state) => state.release());

  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  expect(await launch.evaluate(({ handoffSends, cancels }) => ({ handoffSends, cancels })))
    .toEqual({ handoffSends: 0, cancels: 0 });
  await expect(composer).toHaveValue(FOLLOW_UP);
  await expect(notice(page)).toHaveCount(0);
  expect(await storedUserTexts(page, conversationId)).toEqual(["Open an existing agent chat", PROMPT]);
  const retry = page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last();
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => regenerates(page)).toMatchObject([{ conversationId, text: PROMPT }]);
  expect(await sends(page)).toHaveLength(2);
});

test("Stop after dispatch waits for the handoff claim with the matching request ID", async ({ page }) => {
  await openHarness(page, "dark", ENABLED);
  await openClaudeChat(page);
  await page.evaluate(() => Reflect.set(window, "__harnessHoldLiveHandoff", true));
  const launch = await page.evaluateHandle(async () => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const state = {
      request: null as Parameters<typeof ipc.chat.send>[0] | null,
      claim: null as PendingHandoff | null,
      decoyReads: 0,
      cancels: [] as Array<Parameters<typeof ipc.chat.cancel>[0]>,
      release: () => {},
    };
    const gate = new Promise<void>((resolve) => { state.release = resolve; });
    const decoy = { attemptId: crypto.randomUUID(), requestId: crypto.randomUUID() };
    const send = ipc.chat.send;
    const pending = ipc.agent.sessionPendingHandoff;
    const cancel = ipc.chat.cancel;
    ipc.chat.send = async (args) => {
      if (!args.freshSession || !args.conversationId) return send(args);
      state.request = args;
      await gate;
      const inFlight = send(args);
      // Keep the original send pending while Stop resolves the registered claim.
      await pending({ conversationId: args.conversationId }).then((claim) => { state.claim = claim; });
      return inFlight;
    };
    ipc.agent.sessionPendingHandoff = async (args) => {
      const claim = await pending(args);
      if (!claim && !state.claim && state.request?.conversationId === args.conversationId) {
        state.decoyReads += 1;
        return { ...decoy, text: state.request.text };
      }
      return claim;
    };
    ipc.chat.cancel = (args) => {
      state.cancels.push(args);
      return cancel(args);
    };
    return state;
  });
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "stop-before-claim"), null);
  await sendPrompt(page);
  await expect.poll(() => launch.evaluate((state) => state.request)).toMatchObject({
    freshSession: true, handoffRequestId: expect.stringMatching(UUID),
  });
  const [{ conversationId }] = await sends(page);
  expect(await pendingHandoff(page, conversationId)).toBeNull();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(FOLLOW_UP);
  const stop = page.getByRole("button", { name: "Stop response", exact: true });
  await stop.click();
  await expect(stop).toBeDisabled();
  await expect.poll(() => launch.evaluate((state) => state.decoyReads)).toBeGreaterThan(0);
  expect(await launch.evaluate((state) => state.cancels)).toEqual([]);
  expect(await pendingHandoff(page, conversationId)).toBeNull();

  await launch.evaluate((state) => state.release());
  await expect(page.getByText(HANDOFF_CANCELLED).first()).toBeVisible();
  const { request, claim, cancels } = await launch.evaluate(({ request, claim, cancels }) => ({ request, claim, cancels }));
  expect(claim).toEqual({ attemptId: expect.stringMatching(UUID), requestId: request?.handoffRequestId, text: request?.text });
  expect(claim?.attemptId).not.toBe(request?.handoffRequestId);
  expect(cancels).toEqual([{ conversationId, handoffAttemptId: claim?.attemptId }]);
  expect(await pendingHandoff(page, conversationId)).toBeNull();
  await expect(composer).toHaveValue(FOLLOW_UP);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  expect(await sends(page)).toMatchObject([
    { conversationId, freshSession: false, text: PROMPT },
    automaticRoute(conversationId, "claude", CLAUDE_PERSONAL),
  ]);
  expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT]);
});

for (const nextTurn of ["handoff", "ordinary response"] as const) {
  test(`a delayed Stop after reload cannot stop the next ${nextTurn} in the same conversation`, async ({ page }) => {
    await openHarness(page, "dark", REFUSED);
    await openClaudeChat(page);
    await scriptTurns(page, limit("claude", CLAUDE_WORK, "before-stale-stop"));
    await sendPrompt(page);
    await expect(card(page)).toBeVisible();
    const [{ conversationId }] = await sends(page);
    await reopenSavedChat(page, conversationId, PROMPT, {
      prompt: HANDOFF_TEXT,
      agentBackend: "claude_session",
      model: "opus",
      accountId: CLAUDE_PERSONAL,
    });
    const reattached = page.locator("[data-agent-reattached-handoff]");
    const stop = page.getByRole("button", { name: "Stop response", exact: true });
    await expect(reattached).toContainText(HANDOFF_TEXT);
    const firstClaim = await pendingHandoff(page, conversationId);
    expect(firstClaim).toEqual({ attemptId: expect.stringMatching(UUID), requestId: null, text: HANDOFF_TEXT });
    const delayedCancel = await page.evaluateHandle(async () => {
      const ipcPath = "/src/ipc.ts";
      const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
      const calls: Array<Parameters<typeof ipc.chat.cancel>[0]> = [];
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let delivered: Promise<void> | undefined;
      const cancel = ipc.chat.cancel;
      ipc.chat.cancel = (args) => {
        calls.push(args);
        if (calls.length !== 1) return cancel(args);
        delivered = gate.then(async () => {
          await cancel(args);
          await cancel(args);
        });
        return delivered;
      };
      return { calls, deliver: () => { release(); return delivered; } };
    });
    await stop.click();
    const staleStop = { conversationId, handoffAttemptId: firstClaim?.attemptId };
    await expect.poll(() => delayedCancel.evaluate((state) => state.calls)).toEqual([staleStop]);
    await expect(stop).toBeDisabled();

    // A commits before its Stop reaches native; the same chat can run B now.
    await releaseHandoff(page, conversationId, 0);
    await expect(reattached).toHaveCount(0);
    const reply = page.getByText(HANDOFF_REPLY, { exact: true });
    await expect(reply).toHaveCount(1);
    expect(await pendingHandoff(page, conversationId)).toBeNull();
    if (nextTurn === "handoff") {
      await scriptTurns(page, limit("claude", CLAUDE_PERSONAL, "after-stale-stop"), null);
      await page.evaluate(() => Reflect.set(window, "__harnessHoldLiveHandoff", true));
    } else {
      await page.evaluate(() => Reflect.set(window, "__harnessHoldOrdinaryChat", true));
    }
    // The composer suppresses a submit immediately after a reply ends.
    await page.waitForTimeout(350);
    await sendPrompt(page, FOLLOW_UP);
    if (nextTurn === "handoff") {
      await card(page).locator('[data-agent-stop-target="codex"]').click();
      await expect.poll(() => pendingHandoff(page, conversationId)).not.toBeNull();
    } else {
      await expect.poll(() => sends(page)).toMatchObject([{ conversationId, freshSession: false, text: FOLLOW_UP }]);
    }
    const nextClaim = await pendingHandoff(page, conversationId);
    if (nextTurn === "handoff") expect(nextClaim?.attemptId).not.toBe(firstClaim?.attemptId);
    else expect(nextClaim).toBeNull();
    await expect(stop).toBeEnabled();
    const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
    expect(before.filter((row) => row.content === HANDOFF_REPLY)).toHaveLength(1);

    await delayedCancel.evaluate((state) => state.deliver());
    await expect(stop).toBeEnabled();
    await expect(reply).toHaveCount(1);
    expect(await pendingHandoff(page, conversationId)).toEqual(nextClaim);
    expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
    await expect(page.getByText(HANDOFF_CANCELLED, { exact: false })).toHaveCount(0);
    // B's own Stop is still available and uses B's scope, not A's.
    // The earlier limit failure keeps its banner; B's Stop must not add another.
    const failedReplies = page.getByText("This response ended with an error.");
    const failedBefore = await failedReplies.count();
    await stop.click();
    await expect.poll(() => delayedCancel.evaluate((state) => state.calls)).toEqual([
      staleStop,
      nextClaim
        ? { conversationId, handoffAttemptId: nextClaim.attemptId }
        : { conversationId, dispatchId: expect.stringMatching(UUID) },
    ]);
    if (nextTurn === "ordinary response") {
      // Stop gives B's message back to the composer. It must not send it again.
      await expect(page.getByText("Chat request cancelled", { exact: true })).toHaveCount(0);
      await expect(failedReplies).toHaveCount(failedBefore);
      await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(FOLLOW_UP);
      expect(await sends(page)).toMatchObject([{ conversationId, freshSession: false, text: FOLLOW_UP }]);
    }
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
    expect(await pendingHandoff(page, conversationId)).toBeNull();
  });
}

// A second Codex account becomes the global choice after the handoff. The
// conversation must stay on the account that the handoff pinned.
const CODEX_OTHER = "codex-personal";
const TWO_CODEX_WALLET: WalletState = {
  ...WALLET,
  codex: {
    ...WALLET.codex,
    accounts: [...WALLET.codex.accounts, account(CODEX_OTHER, "codex.personal@example.com", "pro")],
  },
};
// The first Codex session model of the fixture catalog.
const CODEX_MODEL = /gpt-5\.6-sol$/;
const CODEX_COMPOSER = /^Response options:.*gpt-5\.6-sol/;
const NEXT_PROMPT = "Check the fixture notes";

async function chooseComposerModel(page: Page, label: RegExp) {
  const options = page.getByRole("button", { name: /^Response options/ }).first();
  const dialog = page.getByRole("dialog", { name: "Response options" });
  await expect(async () => {
    await options.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  const select = dialog.locator("select").first();
  const option = select.locator("option").filter({ hasText: label });
  await select.selectOption(await option.getAttribute("value") ?? "");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

test("unconfirmed first subscription route holds Send until an explicit model choice is saved", async ({ page }) => {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  await openHarness(page, "dark", ENABLED, {
    ...WALLET,
    claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] },
  });
  await openClaudeChat(page);
  const fixture = await page.evaluateHandle(async ({ stop, wallet }) => {
    const limitsPath = "/src/agentAutoContinue.ts";
    const ipcPath = "/src/ipc.ts";
    const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    usageLimitMemory.record(stop, wallet);
    const requests: Array<Parameters<typeof ipc.chat.send>[0]> = [];
    const send = ipc.chat.send;
    // Return before the harness transport or a route write. This exercises
    // reconciliation only; the fixture never submits an unconfirmed turn.
    ipc.chat.send = async (request) => {
      requests.push(request);
      throw new Error("Fixture: subscription route was not confirmed");
    };
    return { requests, restoreSend: () => { ipc.chat.send = send; } };
  }, { stop: limit("claude", CLAUDE_WORK, "unconfirmed-first-route").turnStop, wallet: WALLET });
  await sendPrompt(page);
  await expect(page.getByText("Fixture: subscription route was not confirmed").first()).toBeVisible();
  const requests = await fixture.evaluate((state) => state.requests);
  expect(requests).toMatchObject([{ agentBackend: "codex_session", accountId: CODEX, subscriptionOnly: true }]);
  const conversationId = requests[0].conversationId!;
  const rows = await invoke<ConversationSummary[]>(page, "storage_list_conversations");
  const saved = rows.find((row) => row.id === conversationId);
  expect(saved?.agentBackend).toBe("claude_session");
  expect(saved?.subscriptionAccountId ?? null).toBeNull();
  expect(await storedUserTexts(page, conversationId)).toEqual([]);
  await expect(page.getByRole("button", { name: /^Response options:.*Opus/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toHaveCount(0);
  // The composer debounces a submit just after a turn ends.
  await page.clock.setFixedTime(RESETS_AT - 59_000);

  await sendPrompt(page, FOLLOW_UP);
  await expect(page.getByText("The subscription route was not confirmed. Choose a model before sending again.").first()).toBeVisible();
  expect(await fixture.evaluate((state) => state.requests)).toHaveLength(1);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(FOLLOW_UP);

  await chooseComposerModel(page, /^gpt-5\.6-sol · via Codex CLI$/);
  await expect.poll(async () => (await invoke<ConversationSummary[]>(page, "storage_list_conversations"))
    .find((row) => row.id === conversationId)?.agentBackend).toBe("codex_session");
  await fixture.evaluate((state) => state.restoreSend());
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await waitForReply(page);
  expect(await sends(page)).toMatchObject([
    { conversationId, agentBackend: "codex_session", subscriptionOnly: false, text: FOLLOW_UP },
  ]);
  expect(await storedUserTexts(page, conversationId)).toEqual([FOLLOW_UP]);
});

const ROUTE_HOLD = "The subscription route was not confirmed. Choose a model before sending again.";
const FIRST_ROUTE_ERROR = "Fixture: first subscription turn ended with an error";
const FIRST_ROUTE_MODEL = "gpt-5.6-sol";
const OTHER_ROUTE_MODEL = "gpt-5.5";

function savedConversation(page: Page, conversationId: string) {
  return invoke<ConversationSummary[]>(page, "storage_list_conversations")
    .then((rows) => rows.find((row) => row.id === conversationId));
}

async function firstSubscriptionTurn(page: Page, outcome: "success" | "error", savedModel: string | null) {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  const wallet = { ...WALLET, claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] } };
  await openHarness(page, "dark", ENABLED, wallet);
  await openClaudeChat(page);
  await page.evaluate(async ({ stop, wallet, savedModel, prompt }) => {
    const ipcPath = "/src/ipc.ts";
    const limitsPath = "/src/agentAutoContinue.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
    usageLimitMemory.record(stop, wallet);
    const send = ipc.chat.send;
    const writeRoute = ipc.storage.setConversationAgentBackend;
    ipc.chat.send = async (request) => {
      try {
        return await send(request);
      } finally {
        // Change only the test database's model, before the renderer reconciles
        // the result. Keep the conversation, backend, and account identical.
        if (request.conversationId && request.subscriptionOnly && request.agentBackend && request.text === prompt) {
          await writeRoute({
            conversationId: request.conversationId,
            agentBackend: request.agentBackend,
            agentSessionModel: savedModel,
          });
        }
      }
    };
  }, { stop: limit("claude", CLAUDE_WORK, "exact-first-route").turnStop, wallet, savedModel, prompt: PROMPT });
  await scriptTurns(page, outcome === "error" ? { error: FIRST_ROUTE_ERROR, deltas: [] } : null);
  await sendPrompt(page);
  if (outcome === "error") {
    await expect(page.getByText(FIRST_ROUTE_ERROR, { exact: false }).first()).toBeVisible();
  } else {
    await waitForReply(page);
  }
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toHaveCount(0);
  const log = await sends(page);
  expect(log).toMatchObject([{
    agentBackend: "codex_session", model: FIRST_ROUTE_MODEL, accountId: CODEX, subscriptionOnly: true, text: PROMPT,
  }]);
  const { conversationId } = log[0];
  expect(await savedConversation(page, conversationId)).toMatchObject({
    id: conversationId, agentBackend: "codex_session", subscriptionAccountId: CODEX, agentSessionModel: savedModel,
  });
  // Advance past the composer's submit guard after the fixture turn ends.
  await page.clock.setFixedTime(RESETS_AT - 59_000);
  return conversationId;
}

async function watchGuardedTurns(page: Page, conversationId: string) {
  return page.evaluateHandle(async (id) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const calls: string[] = [];
    const send = ipc.chat.send;
    const retry = ipc.chat.regenerate;
    ipc.chat.send = async (request) => {
      if (request.conversationId !== id) return send(request);
      calls.push("Send");
      throw new Error("Fixture: unexpected Send while held");
    };
    ipc.chat.regenerate = async (request) => {
      if (request.conversationId !== id) return retry(request);
      calls.push("Retry");
      throw new Error("Fixture: unexpected Retry while held");
    };
    return { calls, restore: () => { ipc.chat.send = send; ipc.chat.regenerate = retry; } };
  }, conversationId);
}

async function expectHeldSend(page: Page) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(FOLLOW_UP);
  const button = page.getByRole("button", { name: "Send message", exact: true });
  await expect(button).toBeVisible();
  if (await button.isEnabled()) {
    await button.click();
    await expect(page.getByText(ROUTE_HOLD, { exact: true }).first()).toBeVisible();
  } else {
    await composer.press("Enter");
  }
  await expect(composer).toHaveValue(FOLLOW_UP);
  await expect(page.locator("article[data-message-id]").getByText(FOLLOW_UP, { exact: true })).toHaveCount(0);
}

async function expectHeldRetry(page: Page) {
  const retry = page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last();
  await expect(retry).toBeVisible();
  if (await retry.isEnabled()) {
    await retry.click();
    await expect(page.getByText(ROUTE_HOLD, { exact: true }).first()).toBeVisible();
  }
}

for (const outcome of ["success", "error"] as const) {
  test(`first subscription route: a different saved model holds Send and Retry after ${outcome}`, async ({ page }) => {
    const conversationId = await firstSubscriptionTurn(page, outcome, OTHER_ROUTE_MODEL);
    const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
    const turns = await watchGuardedTurns(page, conversationId);
    await expectHeldRetry(page);
    await expectHeldSend(page);
    expect(await turns.evaluate((state) => state.calls)).toEqual([]);
    expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
  });

  test(`first subscription route: an exact saved model allows a follow-up after ${outcome}`, async ({ page }) => {
    const conversationId = await firstSubscriptionTurn(page, outcome, FIRST_ROUTE_MODEL);
    await sendPrompt(page, FOLLOW_UP);
    await expect.poll(() => sends(page)).toMatchObject([
      { conversationId, text: PROMPT },
      { conversationId, agentBackend: "codex_session", model: FIRST_ROUTE_MODEL, accountId: CODEX,
        subscriptionOnly: true, freshSession: false, text: FOLLOW_UP },
    ]);
    await waitForReply(page, outcome === "success" ? 2 : 1);
    expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT, FOLLOW_UP]);
  });
}

/** A busy workspace refuses a message, and its retry in a new worktree goes
 *  to the second subscription. The retry waits for the returned function. */
async function retryInWorktreeOnSecondSubscription(page: Page, reply: "fails" | "succeeds" = "fails") {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  const wallet = { ...WALLET, claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] } };
  await openHarness(page, "dark", ENABLED, wallet);
  await openClaudeChat(page);
  await sendPrompt(page, FOLLOW_UP);
  await waitForReply(page);
  await page.clock.setFixedTime(RESETS_AT - 59_000);
  const gate = await page.evaluateHandle(async ({ stop, wallet, prompt }) => {
    const ipcPath = "/src/ipc.ts";
    const limitsPath = "/src/agentAutoContinue.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
    usageLimitMemory.record(stop, wallet);
    const state = { requests: [] as Array<string | null>, release: () => {} };
    const send = ipc.chat.send;
    ipc.chat.send = async (request) => {
      if (request.text !== prompt) return send(request);
      state.requests.push(request.conversationId);
      if (state.requests.length === 1) throw new Error("workspace is busy in another conversation");
      await new Promise<void>((resolve) => { state.release = resolve; });
      return send(request);
    };
    return state;
  }, { stop: limit("claude", CLAUDE_WORK, "worktree-first-route").turnStop, wallet, prompt: PROMPT });
  await scriptTurns(page, reply === "fails" ? { error: FIRST_ROUTE_ERROR, deltas: [] } : null);
  await sendPrompt(page);
  await page.locator('[data-message-action="run-in-new-worktree"]').click();
  await expect.poll(() => gate.evaluate((state) => state.requests.length)).toBe(2);
  const [source, conversationId] = await gate.evaluate((state) => state.requests);
  expect(conversationId).toEqual(expect.any(String));
  expect(conversationId).not.toBe(source);
  return {
    source: String(source), conversationId: conversationId!,
    release: () => gate.evaluate((state) => state.release()),
    sendCount: () => gate.evaluate((state) => state.requests.length),
  };
}

async function expectFailedTurnInTab(page: Page, conversationId: string) {
  const workspaceId = await expectTurnInTab(page, conversationId);
  await expect(page.getByText(FIRST_ROUTE_ERROR, { exact: false }).first()).toBeVisible();
  return workspaceId;
}

async function expectTurnInTab(page: Page, conversationId: string) {
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", `conversation:${conversationId}`);
  await expect(activeTab(page)).not.toHaveAttribute("data-draft", "true");
  await expect(activeTab(page)).toHaveText(PROMPT);
  await expect(page.locator("article[data-message-id]").getByText(PROMPT, { exact: true })).toHaveCount(1);
  const workspaceId = String((await savedConversation(page, conversationId))?.workspaceId);
  await expect(page.locator(`[data-tree-key="workspace:${workspaceId}"]`)
    .locator(`[data-tree-key="conversation:${conversationId}"]`)).toBeVisible();
  return workspaceId;
}

for (const start of ["in a new worktree", "in an open workspace"] as const) {
  test(`first subscription route: a failed first reply ${start} keeps its tab and its draft after a restart`, async ({ page }) => {
    let conversationId: string;
    if (start === "in a new worktree") {
      const retry = await retryInWorktreeOnSecondSubscription(page);
      conversationId = retry.conversationId;
      await retry.release();
    } else {
      conversationId = await firstSubscriptionTurn(page, "error", FIRST_ROUTE_MODEL);
    }
    const workspaceId = await expectFailedTurnInTab(page, conversationId);
    const composer = page.getByRole("textbox", { name: "Message" });
    if (start === "in a new worktree") {
      expect(workspaceId).toMatch(/^audit-wt-[0-9a-f]{8}$/);
      await expect(composer).toHaveValue("");
    } else {
      expect(workspaceId).toBe(WORKSPACE_ID);
      // A saved chat offers the text of its failed message again.
      await expect(composer).toHaveValue(PROMPT);
    }
    await composer.fill(FOLLOW_UP);
    await expect.poll(async () => (await savedConversation(page, conversationId))?.draft).toBe(FOLLOW_UP);
    await page.screenshot({ path: test.info().outputPath("failed-first-reply.png") });

    await reopenSavedChat(page, conversationId, PROMPT);
    expect(await expectFailedTurnInTab(page, conversationId)).toBe(workspaceId);
    await expect(composer).toHaveValue(FOLLOW_UP);
    await page.screenshot({ path: test.info().outputPath("failed-first-reply-reopened.png") });
  });
}

for (const reply of ["fails", "succeeds"] as const) {
  for (const input of ["typed text", "deleted text", "a reference"] as const) {
    test(`first subscription route: a new conversation opens with ${input} when its first reply ${reply}`, async ({ page }) => {
      const { conversationId, release, sendCount } = await retryInWorktreeOnSecondSubscription(page, reply);
      const conversationIds = async () => (await invoke<ConversationSummary[]>(page, "storage_list_conversations"))
        .map((row) => row.id).sort();
      const before = await conversationIds();
      const composer = page.getByRole("textbox", { name: "Message" });
      const reference = page.getByRole("button", { name: /Remove .*Audit agent refactor/ });
      if (input === "a reference") {
        await composer.pressSequentially("@Audit");
        await page.getByRole("button", { name: /^@Audit agent refactor Conversation/ }).click();
        await expect(reference).toBeVisible();
      } else {
        await composer.pressSequentially(FOLLOW_UP);
        if (input === "deleted text") await composer.fill("");
      }
      const text = input === "typed text" ? FOLLOW_UP : "";
      await expect(composer).toHaveValue(text);

      await release();
      await expect.poll(async () => (await savedConversation(page, conversationId))?.messageCount).toBe(2);
      await page.screenshot({ path: test.info().outputPath("first-reply-ended.png") });
      await (reply === "fails" ? expectFailedTurnInTab : expectTurnInTab)(page, conversationId);
      await expect(composer).toHaveValue(text);
      await expect(reference).toHaveCount(input === "a reference" ? 1 : 0);
      expect(await conversationIds()).toEqual(before);
      expect(await sendCount()).toBe(2);
      expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT]);
      if (text) await expect.poll(async () => (await savedConversation(page, conversationId))?.draft).toBe(text);
    });
  }
}

test("first subscription route: text typed before the first reply is in the saved drafts after a restart", async ({ page }) => {
  const { source } = await retryInWorktreeOnSecondSubscription(page);
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.pressSequentially(FOLLOW_UP);
  await treeRow(page, `conversation:${source}`).click();
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", `conversation:${source}`);
  await page.reload();
  await expect.poll(() => page.evaluate(() => {
    const stash = JSON.parse(localStorage.getItem("halv.composer.draftStash.v1") ?? "{}") as Record<string, { text: string }[]>;
    return Object.entries(stash).map(([scope, drafts]) => [scope, drafts.map((draft) => draft.text)]);
  }), { timeout: 90_000 }).toEqual([[expect.stringMatching(/^new:\d+$/), [FOLLOW_UP]]]);
});

test("first subscription route: a failed first reply in a new worktree leaves another conversation on screen", async ({ page }) => {
  const { source, conversationId, release } = await retryInWorktreeOnSecondSubscription(page);
  const composer = page.getByRole("textbox", { name: "Message" });
  const expectSource = async () => {
    await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", `conversation:${source}`);
    await expect(composer).toHaveValue("Draft of the other conversation");
    const messages = page.locator("article[data-message-id]");
    await expect(messages.getByText(FOLLOW_UP, { exact: true })).toHaveCount(1);
    await expect(messages.getByText(PROMPT, { exact: true })).toHaveCount(0);
  };
  await treeRow(page, `conversation:${source}`).click();
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", `conversation:${source}`);
  await composer.fill("Draft of the other conversation");
  await expectSource();

  await release();
  await expect.poll(async () => (await savedConversation(page, conversationId))?.messageCount).toBe(2);
  const attention = page.locator('[data-attention-list="dock"]').getByText(PROMPT, { exact: true });
  await expect(attention).toBeVisible();
  await expectSource();
  await page.screenshot({ path: test.info().outputPath("other-conversation.png") });

  await attention.click();
  await expectFailedTurnInTab(page, conversationId);
});

const SYNTHETIC_ROUTE_ERROR = "Fixture: first subscription attempt ended before transport";
const RESTRICTED_ROUTE = {
  agentBackend: "codex_session",
  agentSessionModel: FIRST_ROUTE_MODEL,
  subscriptionAccountId: CODEX,
} as const;

async function routeHold(page: Page, conversationId: string) {
  return page.evaluate(async (id) => {
    const modulePath = "/src/chatSubscriptionRoute.ts";
    const { readChatRouteHold } = await import(modulePath) as typeof import("../../src/chatSubscriptionRoute");
    return readChatRouteHold(localStorage, id);
  }, conversationId);
}

async function startPendingRestrictedAttempt(page: Page) {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  const wallet = { ...WALLET, claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] } };
  await openHarness(page, "dark", ENABLED, wallet);
  await treeRow(page, "conversation:audit-proxy").click();
  await expect(activeTab(page)).toHaveText("Proxy restart investigation");
  // New agent here creates a saved chat. Start a text draft so the empty
  // draft path can really delete this row before the first turn commits.
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: "Text conversation", exact: true }).click();
  await expect(activeTab(page)).toHaveAttribute("data-draft", "true");
  await chooseComposerModel(page, /^Opus/);
  const fixture = await page.evaluateHandle(async ({ stop, wallet, error }) => {
    const ipcPath = "/src/ipc.ts";
    const limitsPath = "/src/agentAutoContinue.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
    usageLimitMemory.record(stop, wallet);
    const create = ipc.storage.createConversationDraft;
    const drafts: Array<Parameters<typeof create>[0]> = [];
    const requests: Array<Parameters<typeof ipc.chat.send>[0]> = [];
    const state = { drafts, requests, rejectFirst: () => {}, recreate: (id: string) => {
      const draft = drafts.find((request) => request.conversationId === id);
      if (!draft) throw new Error("Fixture: original draft request was not captured");
      return create(draft);
    } };
    ipc.storage.createConversationDraft = (request) => {
      drafts.push(request);
      return create(request);
    };
    // Capture both the restricted turn and any follow-up before transport.
    ipc.chat.send = async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        return new Promise<never>((_resolve, reject) => {
          state.rejectFirst = () => reject(new Error(error));
        });
      }
      throw new Error("Fixture: follow-up captured before transport");
    };
    return state;
  }, { stop: limit("claude", CLAUDE_WORK, "route-authority").turnStop, wallet, error: SYNTHETIC_ROUTE_ERROR });
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(PROMPT);
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", /^conversation:/);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => fixture.evaluate((state) => state.requests)).toMatchObject([{
    conversationId: expect.any(String), agentBackend: "codex_session", model: FIRST_ROUTE_MODEL,
    accountId: CODEX, subscriptionOnly: true, text: PROMPT,
  }]);
  const conversationId = (await fixture.evaluate((state) => state.requests[0].conversationId))!;
  const tab = page.locator(`[data-workspace-tab-key="conversation:${conversationId}"]`);
  await expect(tab).toHaveAttribute("data-active", "true");
  expect(await savedConversation(page, conversationId)).toMatchObject({ draftOnly: true, agentBackend: "claude_session" });
  expect(await routeHold(page, conversationId)).toBe(true);
  return { fixture, composer, conversationId, tab };
}

async function refreshConversationsAfterActivity(page: Page, conversationId: string) {
  await page.evaluate(async (id) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath);
    await emitHarnessEvent("conversation-activity", { conversationId: id });
  }, conversationId);
}

async function finishRestrictedAttemptInView(page: Page) {
  await expect(page.getByText(SYNTHETIC_ROUTE_ERROR, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toHaveCount(0);
  await page.clock.setFixedTime(RESETS_AT - 59_000);
}

for (const newerFirst of [true, false]) {
  test(`first subscription route: stale list proof cannot release the hold (${newerFirst ? "newer list published" : "newer list pending"})`, async ({ page }) => {
    const { fixture, conversationId } = await startPendingRestrictedAttempt(page);
    const newerTitle = "Proxy restart investigation (current list)";
    const lists = await page.evaluateHandle(async ({ id, proof, newerTitle }) => {
      const ipcPath = "/src/ipc.ts";
      const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
      const list = ipc.storage.listConversations;
      const state = { started: [] as number[], delivered: [] as number[], release: [] as Array<() => void> };
      let next = 0;
      ipc.storage.listConversations = async () => {
        const index = next++;
        const rows = await list();
        if (index > 1) return rows;
        const snapshot = rows.map((row) => {
          if (index === 0 && row.id === id) return { ...row, ...proof, draftOnly: false };
          if (index === 1 && row.id === "audit-proxy") return { ...row, title: newerTitle };
          return row;
        });
        await new Promise<void>((resolve) => {
          state.release[index] = resolve;
          state.started.push(index);
        });
        state.delivered.push(index);
        return snapshot;
      };
      return state;
    }, { id: conversationId, proof: RESTRICTED_ROUTE, newerTitle });
    await fixture.evaluate((state) => state.rejectFirst());
    await expect.poll(() => lists.evaluate((state) => state.started)).toEqual([0]);
    await refreshConversationsAfterActivity(page, conversationId);
    await expect.poll(() => lists.evaluate((state) => state.started)).toEqual([0, 1]);

    if (newerFirst) {
      await lists.evaluate((state) => state.release[1]());
      await expect(stripTab(page, newerTitle)).toBeVisible();
    }
    await lists.evaluate(async (state) => {
      state.release[0]();
      // Let the first attempt consume its reply without releasing the newer read.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    expect(await lists.evaluate((state) => state.delivered)).toEqual(newerFirst ? [1, 0] : [0]);
    expect(await routeHold(page, conversationId)).toBe(true);
    if (!newerFirst) await lists.evaluate((state) => state.release[1]());
    await expect(stripTab(page, newerTitle)).toBeVisible();
    await finishRestrictedAttemptInView(page);
    await expect(page.getByRole("button", { name: /^Response options:.*Opus/ })).toBeVisible();
    await expectHeldSend(page);
    expect(await fixture.evaluate((state) => state.requests)).toHaveLength(1);
    expect(await storedUserTexts(page, conversationId)).toEqual([]);
    expect(await sends(page)).toEqual([]);
  });
}

for (const newerFirst of [false, true]) {
  test(`first subscription route: current proof releases ${newerFirst ? "Retry before the old reply" : "Send after the old reply"}`, async ({ page }) => {
    await page.clock.setFixedTime(RESETS_AT - 60_000);
    const wallet = { ...WALLET, claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] } };
    await openHarness(page, "dark", ENABLED, wallet);
    await openClaudeChat(page);
    const fixture = await page.evaluateHandle(async ({ wallet, stop, prompt }) => {
      const ipcPath = "/src/ipc.ts";
      const limitsPath = "/src/agentAutoContinue.ts";
      const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
      const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
      usageLimitMemory.record(stop, wallet);
      const state = { firstId: null as string | null, submit: () => {}, committed: false, finish: () => {},
        started: [] as number[], release: [] as Array<() => void> };
      const send = ipc.chat.send;
      ipc.chat.send = async (request) => {
        if (request.text !== prompt) return send(request);
        await new Promise<void>((resolve) => { state.submit = resolve; state.firstId = request.conversationId; });
        try {
          return await send(request);
        } finally {
          await new Promise<void>((resolve) => { state.finish = resolve; state.committed = true; });
        }
      };
      const list = ipc.storage.listConversations;
      let next = 0;
      ipc.storage.listConversations = async () => {
        if (!state.committed) return list();
        const index = next++;
        const rows = await list();
        if (index > 2) return rows;
        await new Promise<void>((resolve) => { state.release[index] = resolve; state.started.push(index); });
        return rows.map((row) => row.id === "audit-proxy" ? { ...row, title: `Fixture route read ${index}` } : row);
      };
      return state;
    }, { wallet, stop: limit("claude", CLAUDE_WORK, "current-route-proof").turnStop, prompt: PROMPT });
    await scriptTurns(page, newerFirst ? null : { error: FIRST_ROUTE_ERROR, deltas: [] });
    await sendPrompt(page);
    await expect.poll(() => fixture.evaluate((state) => state.firstId)).toEqual(expect.any(String));
    const composer = page.getByRole("textbox", { name: "Message" });
    const queued = page.getByRole("button", { name: "Remove queued message" });
    if (newerFirst) {
      await composer.fill(FOLLOW_UP);
      await composer.press("Alt+Enter");
      await expect(queued).toHaveCount(1);
    }
    await fixture.evaluate((state) => state.submit());
    await expect.poll(() => fixture.evaluate((state) => state.committed)).toBe(true);
    const [{ conversationId }] = await sends(page);
    expect(await savedConversation(page, conversationId)).toMatchObject(RESTRICTED_ROUTE);
    const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });

    // Exact durable fields are not enough while the IPC is still open.
    await refreshConversationsAfterActivity(page, conversationId);
    await expect.poll(() => fixture.evaluate((state) => state.started)).toEqual([0]);
    await fixture.evaluate((state) => state.release[0]());
    await expect(stripTab(page, "Fixture route read 0")).toBeVisible();
    expect(await routeHold(page, conversationId)).toBe(true);

    await fixture.evaluate((state) => state.finish());
    await expect.poll(() => fixture.evaluate((state) => state.started)).toEqual([0, 1]);
    await refreshConversationsAfterActivity(page, conversationId);
    await expect.poll(() => fixture.evaluate((state) => state.started)).toEqual([0, 1, 2]);
    expect(await routeHold(page, conversationId)).toBe(true);
    if (newerFirst) {
      await fixture.evaluate((state) => state.release[2]());
      await expect(stripTab(page, "Fixture route read 2")).toBeVisible();
    }
    await fixture.evaluate((state) => state.release[1]());
    if (newerFirst) await waitForReply(page);
    else await expect(page.getByText(FIRST_ROUTE_ERROR, { exact: false }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop response", exact: true })).toHaveCount(0);
    await page.clock.setFixedTime(RESETS_AT - 59_000);
    if (!newerFirst) {
      // The stale exact reply has returned, but the winning read is pending.
      expect(await routeHold(page, conversationId)).toBe(true);
      const turns = await watchGuardedTurns(page, conversationId);
      await expectHeldRetry(page);
      await expectHeldSend(page);
      expect(await turns.evaluate((state) => state.calls)).toEqual([]);
      await turns.evaluate((state) => state.restore());
      await fixture.evaluate((state) => state.release[2]());
      await expect(stripTab(page, "Fixture route read 2")).toBeVisible();
      await expect(composer).toHaveValue(FOLLOW_UP);
    }
    expect(await sends(page)).toHaveLength(1);
    expect(await regenerates(page)).toEqual([]);
    expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
    expect(await routeHold(page, conversationId)).toBe(false);
    await expect(page.getByRole("button", { name: CODEX_COMPOSER })).toBeVisible();

    const route = { conversationId, agentBackend: "codex_session", model: FIRST_ROUTE_MODEL,
      accountId: CODEX, subscriptionOnly: true };
    if (newerFirst) {
      await expect(queued).toHaveCount(1);
      await expect(page.getByText(FOLLOW_UP, { exact: true })).toBeVisible();
      await queued.click();
      await page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last().click();
      await expect.poll(() => regenerates(page)).toMatchObject([{ ...route, text: PROMPT }]);
      expect(await sends(page)).toHaveLength(1);
    } else {
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect.poll(() => sends(page)).toMatchObject([{ text: PROMPT }, { ...route, text: FOLLOW_UP }]);
      expect(await regenerates(page)).toEqual([]);
    }
    await waitForReply(page);
    expect(await storedUserTexts(page, conversationId)).toEqual(newerFirst ? [PROMPT] : [PROMPT, FOLLOW_UP]);
  });
}

for (const routeSource of ["explicit selection", "current list proof"] as const) {
  test(`first subscription route: a late draft acknowledgment cannot replace ${routeSource}`, async ({ page }) => {
    const { fixture, composer, conversationId } = await startPendingRestrictedAttempt(page);
    const draft = await page.evaluateHandle(async ({ id, text }) => {
      const ipcPath = "/src/ipc.ts";
      const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
      const save = ipc.storage.setConversationDraft;
      const state = { snapshot: null as ConversationSummary | null, release: () => {} };
      ipc.storage.setConversationDraft = async (request) => {
        const row = await save(request);
        if (request.conversationId !== id || request.draft !== text) return row;
        // Persist the text now. Delay only the acknowledgment with the old route.
        await new Promise<void>((resolve) => {
          state.snapshot = row;
          state.release = resolve;
        });
        return row;
      };
      return state;
    }, { id: conversationId, text: FOLLOW_UP });
    await composer.fill(FOLLOW_UP);
    await expect.poll(() => draft.evaluate((state) => state.snapshot)).toMatchObject({
      id: conversationId, draft: FOLLOW_UP, agentBackend: "claude_session", agentSessionModel: "opus",
    });

    const byList = routeSource === "current list proof";
    // The mock route setter cannot add a subscription pin. Supply that one
    // field on storage replies for the same backend, including explicit saves.
    await page.evaluate(async ({ id, proof, byList }) => {
      const ipcPath = "/src/ipc.ts";
      const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
      const list = ipc.storage.listConversations;
      const save = ipc.storage.setConversationAgentBackend;
      await save({ conversationId: id, agentBackend: proof.agentBackend,
        agentSessionModel: byList ? proof.agentSessionModel : null });
      const withPin = (row: ConversationSummary) => row.id === id && row.agentBackend === proof.agentBackend
        ? { ...row, subscriptionAccountId: proof.subscriptionAccountId } : row;
      ipc.storage.listConversations = async () => (await list()).map(withPin);
      ipc.storage.setConversationAgentBackend = async (request) => withPin(await save(request));
    }, { id: conversationId, proof: RESTRICTED_ROUTE, byList });
    await fixture.evaluate((state) => state.rejectFirst());
    await finishRestrictedAttemptInView(page);
    if (!byList) {
      expect(await routeHold(page, conversationId)).toBe(true);
      await chooseComposerModel(page, /^gpt-5\.5 · via Codex CLI$/);
      await expect.poll(() => savedConversation(page, conversationId)).toMatchObject({
        agentBackend: "codex_session", agentSessionModel: OTHER_ROUTE_MODEL,
      });
    }
    await expect.poll(() => routeHold(page, conversationId)).toBe(false);
    await draft.evaluate(async (state) => {
      state.release();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await expect(page.getByRole("button", { name: byList ? CODEX_COMPOSER : /^Response options:.*gpt-5\.5/ })).toBeVisible();
    await expect(composer).toHaveValue(FOLLOW_UP);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    // The account and restriction read the saved summary. The composer can
    // still show the accepted model even if a late acknowledgment replaced it.
    // The failed first message waits at the head of the held queue, so Send
    // retries it first, on the accepted route. The fixture refuses that send
    // before transport, so the follow-up stays queued behind it.
    await expect.poll(() => fixture.evaluate((state) => state.requests.slice(1))).toMatchObject([{
      conversationId, agentBackend: "codex_session", model: byList ? FIRST_ROUTE_MODEL : OTHER_ROUTE_MODEL,
      accountId: CODEX, subscriptionOnly: true, text: PROMPT,
    }]);
    expect(await sends(page)).toEqual([]);
  });
}

test("first subscription route: empty draft cleanup cannot clear a pending attempt's hold across reload", async ({ page }) => {
  const { fixture, composer, conversationId, tab } = await startPendingRestrictedAttempt(page);
  // The submit clears the input locally. A new edit, then an empty edit,
  // exercises the persisted empty-draft cleanup while the send is still held.
  // The cleanup waits for the first send to settle, so the row stays while
  // that send is in flight.
  await composer.fill("Temporary draft text");
  await composer.fill("");
  await page.waitForTimeout(1_000);
  expect(await savedConversation(page, conversationId)).toMatchObject({ id: conversationId, draftOnly: true });
  await expect(tab).toHaveCount(1);
  expect.soft(await routeHold(page, conversationId), "the hold survives the empty draft while the send is in flight").toBe(true);

  // Model the cleanup landing anyway, as the saved empty draft does once the
  // send settles: it deletes the draft-only row.
  await page.evaluate(async (id) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    await ipc.storage.setConversationDraft({ conversationId: id, draft: "" });
  }, conversationId);
  await expect.poll(() => savedConversation(page, conversationId)).toBeUndefined();
  expect.soft(await routeHold(page, conversationId), "the hold survives deletion of the draft-only row").toBe(true);

  // The pending send can reuse the reserved ID after the draft row is gone.
  // Model only that storage effect; no request is passed to the chat transport.
  await fixture.evaluate((state, id) => state.recreate(id), conversationId);
  expect(await savedConversation(page, conversationId)).toMatchObject({ id: conversationId, draft: PROMPT, draftOnly: true });
  expect(await storedUserTexts(page, conversationId)).toEqual([]);
  expect(await fixture.evaluate((state) => state.requests)).toHaveLength(1);
  expect(await sends(page)).toEqual([]);

  // Reload while the first IPC call is still gated. Restore the draft row,
  // not the renderer's attempt or a native handoff claim.
  await reopenSavedChat(page, conversationId, null);
  await expect(tab).toHaveAttribute("data-active", "true");
  await expect(composer).toHaveValue(PROMPT);
  expect(await pendingHandoff(page, conversationId)).toBeNull();
  expect.soft(await routeHold(page, conversationId), "the recreated conversation is still held after reload").toBe(true);
  const turns = await watchGuardedTurns(page, conversationId);
  await expectHeldSend(page);
  expect(await turns.evaluate((state) => state.calls)).toEqual([]);
  expect(await storedUserTexts(page, conversationId)).toEqual([]);
  expect(await sends(page)).toEqual([]);
});

test("first subscription route: an incomplete saved route keeps its hold after reload", async ({ page }) => {
  const conversationId = await firstSubscriptionTurn(page, "success", null);
  const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
  // Restore only the mock database rows. The renderer must recover the hold
  // from its own storage, not from injected test state or a live claim.
  await reopenSavedChat(page, conversationId, PROMPT);
  expect(await savedConversation(page, conversationId)).toMatchObject({ agentSessionModel: null });
  expect(await pendingHandoff(page, conversationId)).toBeNull();
  await stripTab(page, /Proxy restart investigation/).click();
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", "conversation:audit-proxy");
  await page.locator(`[data-workspace-tab-key="conversation:${conversationId}"]`).click();
  await expect(page.getByText(PROMPT, { exact: true }).first()).toBeVisible();
  const turns = await watchGuardedTurns(page, conversationId);
  // Retry first: an earlier blocked Send must not be what installs the hold.
  await expectHeldRetry(page);
  await expectHeldSend(page);
  expect(await turns.evaluate((state) => state.calls)).toEqual([]);
  expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
});

test("first subscription route: explicit saves are serialized and only the latest accepted choice releases Send", async ({ page }) => {
  const conversationId = await firstSubscriptionTurn(page, "success", null);
  const turns = await watchGuardedTurns(page, conversationId);
  const saves = await page.evaluateHandle(async (id) => {
    const ipcPath = "/src/ipc.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const save = ipc.storage.setConversationAgentBackend;
    const calls: Array<Parameters<typeof save>[0]> = [];
    const settle: Array<(error?: string) => void> = [];
    ipc.storage.setConversationAgentBackend = async (request) => {
      if (request.conversationId !== id) return save(request);
      calls.push(request);
      await new Promise<void>((resolve, reject) => {
        settle.push((error) => error ? reject(new Error(error)) : resolve());
      });
      return save(request);
    };
    return { calls, settle };
  }, conversationId);
  const a = { conversationId, agentBackend: "claude_session", agentSessionModel: "sonnet" };
  const b = { conversationId, agentBackend: "codex_session", agentSessionModel: OTHER_ROUTE_MODEL };
  const c = { conversationId, agentBackend: "claude_session", agentSessionModel: "opus" };
  await chooseComposerModel(page, /^Sonnet 5 · via Claude Code$/);
  await expect.poll(() => saves.evaluate((state) => state.calls)).toEqual([a]);
  await chooseComposerModel(page, /^gpt-5\.5 · via Codex CLI$/);
  await expectHeldSend(page);
  expect(await saves.evaluate((state) => state.calls)).toEqual([a]);
  expect(await savedConversation(page, conversationId)).toMatchObject({ agentSessionModel: null });

  await saves.evaluate((state) => state.settle[0]());
  await expect.poll(() => saves.evaluate((state) => state.calls)).toEqual([a, b]);
  expect(await savedConversation(page, conversationId)).toMatchObject({
    id: conversationId, agentBackend: a.agentBackend, agentSessionModel: a.agentSessionModel,
  });
  await expect(page.getByRole("button", { name: /^Response options:.*gpt-5\.5/ })).toBeVisible();
  await expectHeldSend(page);

  const saveError = "Fixture: latest model choice was not saved";
  await saves.evaluate((state, error) => state.settle[1](error), saveError);
  await expect(page.getByText(saveError, { exact: true }).first()).toBeVisible();
  await expectHeldSend(page);
  expect(await turns.evaluate((state) => state.calls)).toEqual([]);
  expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT]);

  await chooseComposerModel(page, /^Opus/);
  await expect.poll(() => saves.evaluate((state) => state.calls)).toEqual([a, b, c]);
  await saves.evaluate((state) => state.settle[2]());
  await expect.poll(() => savedConversation(page, conversationId))
    .toMatchObject({ agentBackend: c.agentBackend, agentSessionModel: c.agentSessionModel });
  await turns.evaluate((state) => state.restore());
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(FOLLOW_UP);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => sends(page)).toMatchObject([
    { conversationId, text: PROMPT },
    { conversationId, agentBackend: c.agentBackend, model: c.agentSessionModel, accountId: null,
      subscriptionOnly: false, text: FOLLOW_UP },
  ]);
  await waitForReply(page, 2);
  expect(await storedUserTexts(page, conversationId)).toEqual([PROMPT, FOLLOW_UP]);
});

test("first subscription route: another turn drains eligible input without consuming held input", async ({ page }) => {
  await page.clock.setFixedTime(RESETS_AT - 60_000);
  const wallet = { ...WALLET, claude: { ...WALLET.claude, accounts: [WALLET.claude.accounts[0]] } };
  await openHarness(page, "dark", ENABLED, wallet);
  await openClaudeChat(page);
  const otherPrompt = "Run the eligible fixture";
  const otherQueued = "An eligible queued follow-up";
  const heldDraft = "Keep this draft separate from the queue";
  const turns = await page.evaluateHandle(async ({ stop, wallet, prompt, otherPrompt }) => {
    const ipcPath = "/src/ipc.ts";
    const limitsPath = "/src/agentAutoContinue.ts";
    const { ipc } = await import(ipcPath) as typeof import("../../src/ipc");
    const { usageLimitMemory } = await import(limitsPath) as typeof import("../../src/agentAutoContinue");
    usageLimitMemory.record(stop, wallet);
    const send = ipc.chat.send;
    const state = { calls: [] as Array<Parameters<typeof send>[0]>, finishHeld: () => {}, finishOther: () => {} };
    ipc.chat.send = async (request) => {
      state.calls.push(request);
      if (request.text === prompt) {
        await new Promise<void>((_resolve, reject) => {
          state.finishHeld = () => reject(new Error("Fixture: no route saved"));
        });
      }
      if (request.text === otherPrompt) {
        await new Promise<void>((resolve) => { state.finishOther = resolve; });
      }
      return send(request);
    };
    return state;
  }, { stop: limit("claude", CLAUDE_WORK, "held-queue").turnStop, wallet, prompt: PROMPT, otherPrompt });
  await sendPrompt(page);
  await expect.poll(() => turns.evaluate((state) => state.calls)).toMatchObject([
    { text: PROMPT, subscriptionOnly: true },
  ]);
  const conversationId = (await turns.evaluate((state) => state.calls[0].conversationId))!;
  const heldTab = page.locator(`[data-workspace-tab-key="conversation:${conversationId}"]`);
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(FOLLOW_UP);
  await composer.press("Alt+Enter");
  await expect(page.getByText(FOLLOW_UP, { exact: true })).toBeVisible();
  await composer.fill(heldDraft);
  await turns.evaluate((state) => state.finishHeld());
  await expect(page.getByText("Fixture: no route saved", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop response", exact: true })).toHaveCount(0);
  const before = await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId });
  await page.clock.setFixedTime(RESETS_AT - 59_000);

  await newAgentHere(page);
  await chooseComposerModel(page, /^gpt-5\.6-sol · via Codex CLI$/);
  await sendPrompt(page, otherPrompt);
  await expect.poll(() => turns.evaluate((state) => state.calls.map((call) => call.text))).toEqual([PROMPT, otherPrompt]);
  await composer.fill(otherQueued);
  await composer.press("Alt+Enter");
  await expect(page.getByText(otherQueued, { exact: true })).toBeVisible();
  await turns.evaluate((state) => state.finishOther());
  await waitForReply(page, 2);
  await expect(page.getByRole("button", { name: "Remove queued message" })).toHaveCount(0);

  await heldTab.click();
  await expect(composer).toHaveValue(heldDraft);
  await expect(queuedTexts(page)).toHaveText([PROMPT, FOLLOW_UP]);
  expect(await turns.evaluate((state) => state.calls.map((call) => call.text))).toEqual([PROMPT, otherPrompt, otherQueued]);
  expect(await invoke<StoredMessage[]>(page, "storage_get_messages", { conversationId })).toEqual(before);
});

// Claude stops on its weekly limit and the handoff reaches Codex, either in
// this page (live) or in a native turn that outlives a webview reload. The
// user then sends or retries without touching the model selector.
async function continueClaudeOnCodex(page: Page, reload: boolean) {
  if (!reload) {
    await openHarness(page, "dark", ENABLED, TWO_CODEX_WALLET);
    await openClaudeChat(page);
    await scriptTurns(page, limit("claude", CLAUDE_WORK, "cross-first"),
      limit("claude", CLAUDE_PERSONAL, "cross-second"), null);
    await sendPrompt(page);
    await waitForReply(page);
    const [original, ...automatic] = await sends(page);
    expect(automatic).toMatchObject([
      automaticRoute(original.conversationId, "claude", CLAUDE_PERSONAL),
      automaticRoute(original.conversationId, "codex", CODEX),
    ]);
    expect(automatic[1].model).toMatch(CODEX_MODEL);
    await page.evaluate(() => Reflect.set(window, "__harnessChatSends", []));
    return { conversationId: original.conversationId, handoffText: automatic[1].text };
  }
  await openHarness(page, "dark", REFUSED, TWO_CODEX_WALLET);
  await openClaudeChat(page);
  await scriptTurns(page, limit("claude", CLAUDE_WORK, "cross-reload"));
  await sendPrompt(page);
  await expect(card(page)).toBeVisible();
  const [{ conversationId }] = await sends(page);
  await reopenSavedChat(page, conversationId, PROMPT, {
    prompt: HANDOFF_TEXT,
    agentBackend: "codex_session",
    model: "gpt-5.6-sol",
    accountId: CODEX,
  });
  const reattached = page.locator("[data-agent-reattached-handoff]");
  await expect(reattached).toContainText(HANDOFF_TEXT);
  await expect(page.getByRole("button", { name: /^Response options:.*Opus/ })).toBeVisible();
  await releaseHandoff(page, conversationId, 300);
  await expect(reattached).toHaveCount(0, { timeout: 5_000 });
  await expect(page.getByText(HANDOFF_REPLY, { exact: true })).toBeVisible();
  return { conversationId, handoffText: HANDOFF_TEXT };
}

for (const reload of [false, true]) {
  for (const action of ["Send", "Retry", "provider change"] as const) {
    test(`Claude to Codex handoff${reload ? " after a reload" : ""}: next ${action}`, async ({ page }) => {
      const { conversationId, handoffText } = await continueClaudeOnCodex(page, reload);
      // The composer follows the committed destination route.
      await expect(page.getByRole("button", { name: CODEX_COMPOSER })).toBeVisible();
      await invoke(page, "wallet_select", { provider: "codex", accountId: CODEX_OTHER });
      // Wait out the composer's submit guard after the last turn.
      await page.waitForTimeout(350);
      if (action === "Retry") {
        await page.getByRole("button", { name: /^(Retry|Regenerate)$/ }).last().click();
        await expect.poll(() => regenerates(page)).toMatchObject([
          { conversationId, agentBackend: "codex_session", accountId: CODEX, subscriptionOnly: true, text: handoffText },
        ]);
        await expect(page.getByRole("heading", { name: "Browser audit response", exact: true }).last()).toBeVisible();
        expect(await sends(page)).toEqual([]);
        return;
      }
      if (action === "provider change") await chooseComposerModel(page, /^Opus/);
      await sendPrompt(page, NEXT_PROMPT);
      await expect.poll(() => sends(page)).toMatchObject([action === "Send"
        ? { conversationId, agentBackend: "codex_session", model: expect.stringMatching(CODEX_MODEL),
          accountId: CODEX, subscriptionOnly: true, freshSession: false, automaticContinuation: false, text: NEXT_PROMPT }
        : { conversationId, agentBackend: "claude_session", model: expect.stringMatching(/opus/),
          accountId: null, subscriptionOnly: false, freshSession: false, automaticContinuation: false, text: NEXT_PROMPT }]);
      await expect(page.getByText("saved subscription route", { exact: false })).toHaveCount(0);
      await expect(page.getByText("unsupported Codex CLI model", { exact: false })).toHaveCount(0);
      expect((await storedUserTexts(page, conversationId)).at(-1)).toBe(NEXT_PROMPT);
    });
  }
}

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [[1200, 800], [900, 640]] as const) {
    const variant = `${theme}-${width}x${height}`;
    test(`offer, transcript notice and setting at ${variant}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openHarness(page, theme);
      await openClaudeChat(page);
      await scriptTurns(page, limit("claude", CLAUDE_WORK, "visual"), null);
      await sendPrompt(page);

      const accept = offer(page).getByRole("button", { name: "Always continue automatically", exact: true });
      await expect(accept).toBeVisible();
      expect(await sends(page)).toHaveLength(1);
      await page.mouse.move(0, 0);
      await expect(offer(page)).toHaveScreenshot(`agent-auto-continue-offer-${variant}.png`);
      await accept.click();
      await expect(offer(page)).toHaveCount(0);
      await expect(notice(page)).toBeVisible();
      await waitForReply(page);
      expect(await storedSetting(page)).toEqual(ENABLED);
      const [original, ...automatic] = await sends(page);
      expect(automatic).toMatchObject([automaticRoute(original.conversationId, "claude", CLAUDE_PERSONAL)]);
      await page.mouse.move(0, 0);
      await expect(notice(page)).toHaveScreenshot(`agent-auto-continue-notice-${variant}.png`);

      const dialog = await openSettings(page);
      await expect(setting(page)).toBeChecked();
      await page.mouse.move(0, 0);
      await expect(dialog.locator("label").filter({ has: setting(page) }))
        .toHaveScreenshot(`agent-auto-continue-settings-${variant}.png`);
      await setting(page).uncheck();
      expect(await storedSetting(page)).toEqual(REFUSED);
    });
  }
}
