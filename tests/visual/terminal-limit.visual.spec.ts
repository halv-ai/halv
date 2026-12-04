import { expect, test, type Page } from "@playwright/test";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { nativeWalletState } from "../../src/harness/wallet-fixtures.ts";
import { FIXED_VISUAL_NOW } from "../../src/harness/states.ts";
import type { WalletState } from "../../src/accountWallet.ts";
import { openVisualState } from "./capture";

// The usage limit card of a Claude terminal pane (#126). The harness has no
// Rust: the spec sends the `terminal-usage-limit` and `agent-status` events
// that the transcript watcher and the hook journal send, and it reads the
// IPC calls that the mock records.

type HarnessWindow = Window & {
  __harnessWalletState?: WalletState;
  __harnessRestartChecks?: Array<{ sessionId: string; accountId: string | null }>;
  __harnessTerminalLaunches?: Array<Record<string, unknown>>;
};

const NOW = Date.parse(FIXED_VISUAL_NOW);
const RESETS_AT = Date.parse("2026-08-14T12:00:00.000Z");
const REFUSED_AT = NOW - 2_000;

function pane(page: Page, sessionId: string) {
  return page.locator(`.terminal-pane[data-terminal-session-id="${sessionId}"]`);
}

function card(page: Page, sessionId: string) {
  return pane(page, sessionId).getByRole("region", { name: "Usage limit", exact: true });
}

function wallet({ claudeAccounts = 3, codex = true } = {}): WalletState {
  const state = nativeWalletState();
  state.claude.accounts = state.claude.accounts.slice(0, claudeAccounts);
  state.codex.handoffEligible = codex;
  return state;
}

async function seed(page: Page, state: WalletState, autoContinue: boolean | null = null) {
  await page.addInitScript(
    ([seededWallet, enabled]) => {
      (window as HarnessWindow).__harnessWalletState = seededWallet;
      if (enabled !== null) {
        localStorage.setItem(
          "halv.agent-auto-continue.v1",
          JSON.stringify({ enabled, offered: true }),
        );
      }
    },
    [state, autoContinue] as const,
  );
}

async function emit(page: Page, event: string, payload: unknown) {
  await page.evaluate(
    async ([name, data]) => {
      const modulePath = "/src/harness/mock-ipc.ts";
      const { emitHarnessEvent } = await import(modulePath);
      await emitHarnessEvent(name, data);
    },
    [event, payload] as const,
  );
}

// The pane rests in the limit menu, and its StopFailure hook says rate_limit.
async function stopFailure(page: Page, sessionId: string) {
  await emit(page, "agent-status", {
    sessionId,
    status: "needsInput",
    reason: "dialog",
    updatedAt: NOW,
    unread: false,
    waitSeq: 9,
    turnSeq: 9,
    source: "presence",
    stopFailure: { error: "rate_limit", at: REFUSED_AT + 500 },
  });
}

async function limit(
  page: Page,
  sessionId: string,
  accountId: string,
  extra: Record<string, unknown> = {},
) {
  await emit(page, "terminal-usage-limit", {
    sessionId,
    cliSessionId: "claude-plan-api-service",
    accountId,
    window: "weekly",
    resetsAt: RESETS_AT,
    refusedAt: REFUSED_AT,
    promptKnown: true,
    toolActivity: false,
    failedResponseHadNoToolCall: true,
    refusalUuid: `refusal-${sessionId}`,
    ...extra,
  });
}

const launches = (page: Page) =>
  page.evaluate(() => (window as HarnessWindow).__harnessTerminalLaunches ?? []);

async function activeClaudeAccount(page: Page) {
  return page.evaluate(async () => {
    const state = (await (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<WalletState> };
      }
    ).__TAURI_INTERNALS__.invoke("wallet_list", {})) as WalletState;
    return state.claude.activeId;
  });
}

test("with the setting off, the card offers each target and a click resumes on that account", async ({ page }, testInfo) => {
  await seed(page, wallet());
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");

  const limitCard = card(page, IDS.approval);
  await expect(limitCard).toContainText("Claude hit its weekly limit · resets Aug 14, 12:00 PM");
  const buttons = limitCard.getByRole("button");
  await expect(buttons).toHaveText([
    "Always continue automatically",
    "Not now",
    "Continue on auditor.personal@example.com",
    "Continue on research@lab.example",
    "Continue in Codex",
    "Dismiss",
  ]);
  await limitCard.screenshot({ path: testInfo.outputPath("terminal-limit-card.png") });
  await limitCard.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(limitCard.locator("[data-terminal-limit-offer]")).toHaveCount(0);
  expect(await launches(page)).toEqual([]);

  await limitCard
    .getByRole("button", { name: "Continue on auditor.personal@example.com", exact: true })
    .click();
  await expect(pane(page, IDS.approval)).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as HarnessWindow).__harnessRestartChecks ?? []),
  ).toEqual([{ sessionId: IDS.approval, accountId: "native-claude-personal" }]);
  const [launch] = await launches(page);
  expect(launch).toMatchObject({
    agentKind: "claude",
    accountId: "native-claude-personal",
    resumeCliSessionId: "claude-plan-api-service",
    resumeMissing: "fail",
    limitContinuation: "resume",
  });
  expect(launch?.initialPrompt).toBeUndefined();
  // The pane resumes on that account only; the active account stays.
  expect(await activeClaudeAccount(page)).toBe("native-claude-work");
  const resumed = page.locator(".terminal-pane").filter({
    hasText: "Continued on auditor.personal@example.com · Claude weekly limit on dev@acme.example",
  });
  await expect(resumed).toHaveCount(1);
});

test("with the setting on and two sources, Halv resumes the same session on the next account", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");

  await expect(pane(page, IDS.approval)).toHaveCount(0);
  const [launch] = await launches(page);
  expect(launch).toMatchObject({
    agentKind: "claude",
    accountId: "native-claude-personal",
    resumeCliSessionId: "claude-plan-api-service",
    limitContinuation: "resumeAndContinue",
  });
  expect(await activeClaudeAccount(page)).toBe("native-claude-work");
});

test("a turn with a tool, or a limit with no second source, shows only the card", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work", { toolActivity: true });
  await expect(card(page, IDS.approval).getByRole("button", { name: "Continue in Codex" })).toBeVisible();

  // The working pane has no StopFailure and no limit text on its screen.
  await limit(page, IDS.working, "native-claude-research", { refusalUuid: "refusal-2" });
  // Halv waits up to 10 s for a second source, then shows the card.
  await expect(card(page, IDS.working)).toHaveAttribute("data-terminal-limit", "checking");
  await expect(card(page, IDS.working).getByRole("button", { name: "Continue in Codex" })).toBeVisible({
    timeout: 15_000,
  });
  expect(await launches(page)).toEqual([]);
});

test("a second pane of the limited account does not offer that account", async ({ page }) => {
  await seed(page, wallet());
  await openVisualState(page, "agent-status-dark");
  await limit(page, IDS.approval, "native-claude-work");
  await expect(card(page, IDS.approval)).toBeVisible();
  await limit(page, IDS.working, "native-claude-personal", { refusalUuid: "refusal-2" });
  const second = card(page, IDS.working);
  await expect(second.getByRole("button", { name: /^Continue/ })).toHaveText([
    "Continue on research@lab.example",
    "Continue in Codex",
  ]);
});

test("without another Claude account, Codex opens in the same pane with the context", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 1 }));
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  const limitCard = card(page, IDS.approval);
  await expect(limitCard.getByRole("button", { name: /^Continue/ })).toHaveText(["Continue in Codex"]);
  // Nothing goes to Codex before the click.
  expect(await launches(page)).toEqual([]);

  await limitCard.getByRole("button", { name: "Continue in Codex", exact: true }).click();
  await expect(pane(page, IDS.approval)).toHaveCount(0);
  const [launch] = await launches(page);
  expect(launch).toMatchObject({
    agentKind: "codex",
    lane: { kind: "codexChatGpt", proxied: false },
    accountId: "system",
    limitContinuation: "codex",
    cwd: "/Users/demo/programming/halv",
  });
  expect(launch?.resumeCliSessionId).toBeUndefined();
  expect(launch?.previousSessionId).toBeUndefined();
  expect(launch?.initialPrompt).toBe(
    "Halv continues this task in a new session. Claude Code stopped at a usage limit.\n\n" +
      "Earlier requests in this conversation (shortened):\n- Add a --dry-run flag to scripts/deploy.sh\n\n" +
      "Continue this request:\nNow add a test for it",
  );
  await expect(
    page.locator(".terminal-pane").filter({ hasText: "Claude hit its weekly limit · continued in Codex" }),
  ).toHaveCount(1);
  // The Claude session stays saved, so the user can resume it after the reset.
  const kept = await page.evaluate(async (id) => {
    const sessions = (await (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<Array<{ id: string; status: string }>> };
      }
    ).__TAURI_INTERNALS__.invoke("agent_session_list", {})) as Array<{ id: string; status: string }>;
    return sessions.find((session) => session.id === id)?.status ?? null;
  }, IDS.approval);
  expect(kept).toBe("exited");
});

test("an unverified Codex destination does not stop Claude", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 1 }));
  await page.addInitScript(() => {
    (window as Window & { __harnessCodexPreflightUnavailable: boolean }).__harnessCodexPreflightUnavailable = true;
  });
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  await card(page, IDS.approval).getByRole("button", { name: "Continue in Codex" }).click();
  await expect(card(page, IDS.approval)).toContainText("cannot verify subscription-only billing");
  await expect(pane(page, IDS.approval)).toHaveCount(1);
  expect(await launches(page)).toEqual([]);
});

test("a stale or replaced refusal cannot start Codex", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 1 }));
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work", { refusalUuid: "replaced-refusal" });
  await card(page, IDS.approval).getByRole("button", { name: "Continue in Codex" }).click();
  await expect(card(page, IDS.approval)).toHaveAttribute("data-terminal-limit", "failed");
  await expect(pane(page, IDS.approval)).toHaveCount(1);
  expect(await launches(page)).toEqual([]);
});

test("with one Claude account and no Codex subscription, the card shows only the limit", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 1, codex: false }));
  await openVisualState(page, "agent-status-dark");
  await limit(page, IDS.approval, "native-claude-work");
  const limitCard = card(page, IDS.approval);
  await expect(limitCard).toContainText("Claude hit its weekly limit · resets Aug 14, 12:00 PM");
  await expect(limitCard.getByRole("button")).toHaveText(["Dismiss"]);
  await limitCard.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(limitCard).toHaveCount(0);
  // The same refusal does not come back.
  await limit(page, IDS.approval, "native-claude-work");
  await expect(limitCard).toHaveCount(0);
});
