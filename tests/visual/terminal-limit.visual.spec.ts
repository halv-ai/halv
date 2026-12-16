import { expect, test, type Page } from "@playwright/test";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { nativeWalletState } from "../../src/harness/wallet-fixtures.ts";
import { FIXED_VISUAL_NOW } from "../../src/harness/states.ts";
import type { WalletState } from "../../src/accountWallet.ts";
import type { TerminalUsageLimit } from "../../src/terminalLimitContinue.ts";
import { openVisualState } from "./capture";

// The harness has no Rust: send the native event shapes and observe the
// renderer and its calls to the mock IPC transport.

test.beforeEach(async ({ context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
});

type HarnessWindow = Window & {
  __harnessWalletState?: WalletState;
  __harnessRestartChecks?: Array<{ sessionId: string; accountId: string | null; terminalLimit: boolean }>;
  __harnessTerminalLaunches?: Array<Record<string, unknown>>;
  __harnessTerminalLimitRefusals?: Record<string, TerminalUsageLimit>;
  __limitIpcCalls?: string[];
  __harnessAnalyticsCalls?: Array<{ command: string; args: { event?: string } }>;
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

function refusal(sessionId: string, accountId: string, extra: Partial<TerminalUsageLimit> = {}): TerminalUsageLimit {
  return {
    sessionId,
    agentKind: "claude",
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
  };
}

async function limit(page: Page, sessionId: string, accountId: string, extra?: Partial<TerminalUsageLimit>) {
  await emit(page, "terminal-usage-limit", refusal(sessionId, accountId, extra));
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

function codexRefusal(): TerminalUsageLimit {
  return {
    agentKind: "codex",
    sessionId: IDS.done,
    cliSessionId: "codex-refresh-api-service",
    accountId: null,
    window: "unknown",
    resetsAt: null,
    refusedAt: REFUSED_AT,
    promptKnown: true,
    toolActivity: false,
    failedResponseHadNoToolCall: null,
    refusalUuid: "codex-turn-9",
    partialOutput: true,
    turnSeq: 9,
  };
}

async function watchLimitIpc(page: Page) {
  await page.evaluate(async () => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { FixtureTransport } = await import(modulePath) as typeof import("../../src/harness/mock-ipc.ts");
    const calls: string[] = [];
    (window as HarnessWindow).__limitIpcCalls = calls;
    const invoke = FixtureTransport.prototype.invoke;
    FixtureTransport.prototype.invoke = function (this: InstanceType<typeof FixtureTransport>, name, args) {
      if (name.startsWith("wallet_") ||
          /^(agent_(terminal_|ghostty_launch|login_launch|session_(create|send|kill|forget))|terminal_(open|write|close|forget|duplicate|restore_shell|continue_shell))/.test(name)) {
        calls.push(name);
      }
      return invoke.call(this, name, args);
    } as typeof invoke;
  });
}

const limitIpcCalls = (page: Page) =>
  page.evaluate(() => (window as HarnessWindow).__limitIpcCalls);

function codexSession(page: Page, sessionId: string = IDS.done) {
  return page.evaluate(async (id) => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath) as typeof import("../../src/ipc.ts");
    return (await ipc.agent.sessionList()).find((row) => row.id === id);
  }, sessionId);
}

async function waitForVisualFrame(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

test("the Codex notice starts hidden until /labs-codex-limit is run", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  await emit(page, "terminal-usage-limit", codexRefusal());
  await waitForVisualFrame(page);
  await expect(pane(page, IDS.done)).toBeVisible();
  const notice = card(page, IDS.done);
  await expect(notice).toHaveCount(0);

  const toggleNotice = async () => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Search commands" }).fill("labs-codex-limit");
    await page.getByRole("option", { name: /labs-codex-limit/ }).click();
  };
  await toggleNotice();
  await expect(notice.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
  await toggleNotice();
  await expect(notice).toHaveCount(0);
});

test("the Codex notice only dismisses and preserves the running session", async ({ page }, testInfo) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark", "flags=codexTerminalLimit");
  const refusal = codexRefusal();
  const source = pane(page, refusal.sessionId);
  const notice = card(page, refusal.sessionId);
  const original = await codexSession(page);
  expect(original).toMatchObject({ agentKind: "codex", laneKind: "codexChatGpt", status: "running", cliSessionId: refusal.cliSessionId });
  await watchLimitIpc(page);
  await stopFailure(page, refusal.sessionId);
  await emit(page, "terminal-usage-limit", refusal);

  await expect(notice).toContainText("Codex hit its usage limit · reset not reported");
  await expect(notice).toContainText("This session stays open. Continue in this terminal when you have quota again.");
  const dismiss = notice.getByRole("button", { name: "Dismiss", exact: true });
  await expect(notice.getByRole("button")).toHaveText(["Dismiss"]);
  await notice.screenshot({ path: testInfo.outputPath("codex-terminal-limit.png") });
  await dismiss.click();
  await expect(notice).toHaveCount(0);
  await emit(page, "terminal-usage-limit", refusal);
  await waitForVisualFrame(page);
  await expect(notice).toHaveCount(0);
  await expect(source).toBeVisible();
  await expect(source.locator(".terminal-exit-card")).toHaveCount(0);
  expect(await codexSession(page)).toEqual(original);
  expect(await limitIpcCalls(page)).toEqual([]);

  // Recreate native recovery: the session list still contains the dismissed
  // refusal when the webview opens again.
  await page.addInitScript((stop) => {
    (window as HarnessWindow).__harnessTerminalLimitRefusals = { [stop.sessionId]: stop };
  }, refusal);
  await page.reload();
  await expect(source).toBeVisible({ timeout: 15_000 });
  expect(await codexSession(page)).toMatchObject({ status: "running", terminalLimitRefusal: refusal });
  await watchLimitIpc(page);
  await emit(page, "terminal-usage-limit", refusal);
  await waitForVisualFrame(page);
  await expect(notice).toHaveCount(0);
  await emit(page, "terminal-usage-limit", {
    ...refusal, refusalUuid: "codex-turn-10", turnSeq: 10, refusedAt: REFUSED_AT + 500,
  });
  await expect(dismiss).toBeVisible();
  await expect(source).toBeVisible();
  expect(await limitIpcCalls(page)).toEqual([]);
});

test("the idle Codex notice follows watcher proof without a session refresh", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark", "flags=codexTerminalLimit");
  const refusal = { ...codexRefusal(), proofRevision: 1, resetsAt: RESETS_AT };
  const notice = card(page, refusal.sessionId);
  const dismiss = notice.getByRole("button", { name: "Dismiss", exact: true });
  await watchLimitIpc(page);
  await emit(page, "terminal-usage-limit", refusal);
  await expect(dismiss).toBeVisible();
  await expect(notice).toContainText("Codex hit its usage limit · resets");
  const original = await notice.elementHandle();
  const revised = { ...refusal, proofRevision: 2, resetsAt: null, toolActivity: true };
  await emit(page, "terminal-usage-limit", revised);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("Codex hit its usage limit · reset not reported");
  expect(await notice.evaluate((node, initial) => node === initial, original)).toBe(true);
  const loss = { ...revised, proofRevision: 3, proofLost: true };
  await emit(page, "terminal-usage-limit", loss);
  await expect(notice).toHaveCount(0);
  await emit(page, "terminal-usage-limit", { ...revised, proofRevision: 4 });
  await expect(dismiss).toBeVisible();
  await emit(page, "terminal-usage-limit", loss);
  await waitForVisualFrame(page);
  await expect(dismiss).toBeVisible();
  await dismiss.click();
  await emit(page, "terminal-usage-limit", { ...loss, proofRevision: 5 });
  await emit(page, "terminal-usage-limit", { ...revised, proofRevision: 6 });
  await waitForVisualFrame(page);
  await expect(notice).toHaveCount(0);
  expect(await limitIpcCalls(page)).toEqual([]);
});

test("a Codex notice loses its proof while the next turn waits for approval", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 });
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark", "flags=codexTerminalLimit");
  const refusal = { ...codexRefusal(), proofRevision: 1 };
  const { sessionId } = refusal;
  const source = pane(page, sessionId);
  const notice = card(page, sessionId);
  const surface = page.locator(".terminal-diff-surface", { has: source });
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  await rail.getByRole("button", { name: "Open diff rail", exact: true }).click();
  await expect(rail.getByRole("button", { name: "Close diff rail", exact: true })).toBeVisible();
  await watchLimitIpc(page);
  await emit(page, "terminal-usage-limit", refusal);
  await expect(notice).toBeVisible();
  const cardBox = (await notice.boundingBox())!;
  const railBox = (await rail.boundingBox())!;
  expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(railBox.x + 0.5);
  await notice.getByRole("button", { name: "Dismiss", exact: true }).click({ trial: true });

  await emit(page, "agent-status", {
    sessionId, status: "needsApproval", reason: "permission", source: "presence",
    updatedAt: NOW + 1, unread: true, waitSeq: 10, turnSeq: 10,
  });
  await waitForVisualFrame(page);
  await expect(notice).toBeVisible();
  await emit(page, "terminal-usage-limit", { ...refusal, proofRevision: 2, proofLost: true });
  await expect(notice).toHaveCount(0);
  await emit(page, "terminal-usage-limit", { ...refusal, proofRevision: 3 });
  await waitForVisualFrame(page);
  await expect(notice).toHaveCount(0);
  await expect(pane(page, sessionId)).toBeVisible();
  expect(await limitIpcCalls(page)).toEqual([]);
});

for (const labs of [false, true]) {
  test(`a Codex refusal is not a first-task success (Labs ${labs ? "on" : "off"})`, async ({ page }) => {
    await seed(page, wallet(), true);
    await openVisualState(page, "first-run-codex", `ghostty=off${labs ? "&flags=codexTerminalLimit" : ""}`);
    await page.getByRole("radio", { name: /Understand this project/ }).check();
    await page.getByRole("button", { name: "Choose a project folder", exact: true }).click();
    await page.getByText(/Run in .* · change/).click();
    await page.getByRole("button", { name: /^Agent terminals/ }).click();
    await page.getByRole("button", { name: "Run my first task", exact: true }).click();

    const source = page.locator(".terminal-pane[data-terminal-session-id]:visible").first();
    await expect(source).toBeVisible();
    const sessionId = (await source.getAttribute("data-terminal-session-id"))!;
    const original = await codexSession(page, sessionId);
    expect(original).toMatchObject({ agentKind: "codex", laneKind: "codexChatGpt", status: "running" });
    const guide = page.getByRole("region", { name: "First task progress" });
    const readSuccess = () => page.evaluate(() => ({
      firstResult: localStorage.getItem("halv.firstResult"),
      onboarding: localStorage.getItem("halv.guidedFirstTask"),
      analytics: (window as HarnessWindow).__harnessAnalyticsCalls?.some(
        ({ command, args }) => command === "analytics_record" && args.event === "first_task_completed",
      ) ?? false,
    }));
    const noSuccess = { firstResult: null, onboarding: null, analytics: false };
    expect(await readSuccess()).toEqual(noSuccess);

    const finishTurn = async (turnId: string, outcome: "aborted" | "completed") => {
      await emit(page, "agent-session-event", { sessionId, event: { type: "embeddedTurnStarted", turnId } });
      await emit(page, "agent-session-event", { sessionId, event: { type: "embeddedTurnFinished", turnId, outcome } });
    };
    // A terminal 429 maps to an aborted turn but has no quota event.
    await finishTurn("generic-429", "aborted");
    await expect(guide).toContainText("Let's get this task working.");
    await expect(card(page, sessionId)).toHaveCount(0);
    expect(await readSuccess()).toEqual(noSuccess);
    await guide.getByRole("button", { name: "Try again", exact: true }).click();

    const stop = {
      ...codexRefusal(),
      sessionId,
      cliSessionId: original!.cliSessionId!,
      refusedAt: NOW,
      refusalUuid: "guided-refusal",
      turnSeq: 1,
      partialOutput: false,
    };
    // The Rust parser test covers how both refusal aliases yield this outcome.
    await finishTurn(stop.refusalUuid, "aborted");
    await emit(page, "terminal-usage-limit", stop);
    await waitForVisualFrame(page);
    expect(await readSuccess()).toEqual(noSuccess);
    await expect(guide).toContainText("Let's get this task working.");
    if (labs) {
      await expect(card(page, sessionId).getByRole("button")).toHaveText(["Dismiss"]);
    } else {
      await expect(card(page, sessionId)).toHaveCount(0);
    }
    await expect(source.locator(".terminal-exit-card")).toHaveCount(0);
    expect(await codexSession(page, sessionId)).toEqual(original);

    // A real completion after retry reaches the same subscriptions and spy.
    await guide.getByRole("button", { name: "Try again", exact: true }).click();
    await finishTurn("guided-retry", "completed");
    await expect(guide).toContainText("Your first result. Your next move.");
    await expect.poll(readSuccess).toEqual({ firstResult: "1", onboarding: "completed", analytics: true });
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
  ).toEqual(["personal", "research", "personal"].map((id) => ({
    sessionId: IDS.approval, accountId: `native-claude-${id}`, terminalLimit: true,
  })));
  const [launch] = await launches(page);
  expect(launch).toMatchObject({
    agentKind: "claude",
    accountId: "native-claude-personal",
    resumeCliSessionId: "claude-plan-api-service",
    resumeMissing: "fail",
    limitContinuation: "resume",
  });
  expect(launch?.initialPrompt).toBeUndefined();
  expect(launch?.automatic).toBeUndefined();
  // The pane resumes on that account only; the active account stays.
  expect(await activeClaudeAccount(page)).toBe("native-claude-work");
  await expect(page.getByText("Continued on auditor.personal@example.com · Claude weekly limit on dev@acme.example")).toHaveCount(0);
});

test("partial Claude output requires explicit resume and sends no continuation prompt", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work", { partialOutput: true });

  const source = pane(page, IDS.approval);
  const resume = card(page, IDS.approval).getByRole("button", {
    name: "Continue on auditor.personal@example.com",
    exact: true,
  });
  await expect(resume).toBeVisible();
  await expect(source).toBeVisible();
  expect(await launches(page)).toEqual([]);

  await resume.click();
  await expect(source).toHaveCount(0);
  const [launch] = await launches(page);
  expect(launch).toMatchObject({
    accountId: "native-claude-personal",
    resumeCliSessionId: "claude-plan-api-service",
    limitContinuation: "resume",
    previousSessionId: IDS.approval,
  });
  expect(launch?.initialPrompt).toBeUndefined();
  expect(launch?.automatic).toBeUndefined();
});

test("late partial Claude output offers one explicit resume across reload", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  const observed = refusal(IDS.approval, "native-claude-work", { partialOutput: false });
  await page.evaluate((stop) => Object.assign(window, { __harnessLatePartialLimit: stop }), observed);
  await stopFailure(page, IDS.approval);
  await emit(page, "terminal-usage-limit", observed);

  const source = pane(page, IDS.approval);
  const resume = card(page, IDS.approval).getByRole("button", {
    name: "Continue on auditor.personal@example.com",
    exact: true,
  });
  await expect(resume).toBeVisible();
  await expect(source).toBeVisible();
  const native = await codexSession(page, IDS.approval);
  expect(native?.status).toBe("running");
  expect(native?.terminalLimitRefusal).toMatchObject({ manualResumeAvailable: true });
  expect((await launches(page)).map((request) => request.limitContinuation)).toEqual(["resumeAndContinue"]);

  await page.addInitScript((stop) => {
    if (stop) (window as HarnessWindow).__harnessTerminalLimitRefusals = { [stop.sessionId]: stop };
  }, native?.terminalLimitRefusal);
  await page.reload();
  await expect(resume).toBeVisible();
  await stopFailure(page, IDS.approval);
  await emit(page, "terminal-usage-limit", observed);
  await expect(resume).toBeVisible();
  expect(await launches(page)).toEqual([]);

  await resume.click();
  await expect(source).toHaveCount(0);
  const requests = await launches(page);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    accountId: "native-claude-personal",
    resumeCliSessionId: observed.cliSessionId,
    limitContinuation: "resume",
    previousSessionId: observed.sessionId,
  });
  expect(requests[0]?.initialPrompt).toBeUndefined();
  expect(requests[0]?.automatic).toBeUndefined();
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
    automatic: true,
  });
  expect(await activeClaudeAccount(page)).toBe("native-claude-work");
});

test("a turn with a tool, or a limit with no second source, shows only the card", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work", { toolActivity: true });
  await expect(card(page, IDS.approval).getByRole("button", { name: /Continue on/ }).first()).toBeVisible();

  // The working pane has no StopFailure and no limit text on its screen.
  await limit(page, IDS.working, "native-claude-research", { refusalUuid: "refusal-2" });
  // Halv waits up to 10 s for a second source, then shows the card.
  await expect(card(page, IDS.working)).toHaveAttribute("data-terminal-limit", "checking");
  await expect(card(page, IDS.working).getByRole("button", { name: /Continue on/ }).first()).toBeVisible({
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
  ]);
});

test("without another Claude account, a connected Codex leaves Claude running", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 1 }));
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  const limitCard = card(page, IDS.approval);
  await expect(limitCard).toContainText("Claude hit its weekly limit · resets Aug 14, 12:00 PM");
  await expect(limitCard.getByRole("button")).toHaveText(["Dismiss"]);
  await expect(pane(page, IDS.approval).locator(".terminal-exit-card")).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});

test("only a confirmed Claude account appears in the card", async ({ page }) => {
  await seed(page, wallet());
  await page.addInitScript(() => {
    Object.assign(window, { __harnessTerminalLimitChecks: { "native-claude-personal": "reject" } });
  });
  await openVisualState(page, "agent-status-dark");
  await limit(page, IDS.approval, "native-claude-work");
  await expect(card(page, IDS.approval).getByRole("button", { name: /^Continue on/ })).toHaveText([
    "Continue on research@lab.example",
  ]);
  expect(await launches(page)).toEqual([]);
});

for (const auto of [false, true]) {
  test(`a Claude launch failure shows recovery in the same pane (automatic: ${auto})`, async ({ page }) => {
    await seed(page, wallet(), auto);
    await page.addInitScript(() => {
      Object.assign(window, { __harnessSupervisedClose: true, __harnessLimitRestartFault: "launch" });
    });
    await openVisualState(page, "agent-status-dark");
    await stopFailure(page, IDS.approval);
    await limit(page, IDS.approval, "native-claude-work");
    const source = pane(page, IDS.approval);
    if (!auto) {
      await card(page, IDS.approval).getByRole("button", { name: "Continue on auditor.personal@example.com" }).click();
    }
    await expect(source.locator(".terminal-exit-card")).toContainText("Saved terminal");
    await expect(source.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await expect(source.getByRole("button", { name: "Start fresh", exact: true })).toBeVisible();
    await expect(card(page, IDS.approval).getByRole("button", { name: /^Continue on/ })).toHaveCount(0);
    const [continuation] = await launches(page);
    expect(continuation).toMatchObject({
      previousSessionId: IDS.approval,
      limitContinuation: auto ? "resumeAndContinue" : "resume",
    });
    expect(await launches(page)).toHaveLength(1);

    await source.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(source).toHaveCount(0);
    const recovery = await launches(page);
    expect(recovery).toHaveLength(2);
    const retry = recovery[1];
    expect(retry).toMatchObject({ previousSessionId: IDS.approval, resumeCliSessionId: "claude-plan-api-service" });
    expect(retry.accountId).toBeUndefined();
    expect(retry.initialPrompt).toBeUndefined();
    expect(retry.limitContinuation).toBeUndefined();
    expect(retry.limitRefusalUuid).toBeUndefined();
    expect(retry.automatic).toBeUndefined();
    expect(await activeClaudeAccount(page)).toBe("native-claude-work");
  });
}

test("a dismissed refusal does not come back after a webview reload", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 1 }));
  await openVisualState(page, "agent-status-dark");
  await limit(page, IDS.approval, "native-claude-work");
  const limitCard = card(page, IDS.approval);
  await limitCard.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(limitCard).toHaveCount(0);
  await page.reload();
  await expect(pane(page, IDS.approval)).toBeVisible();
  // A different refusal in the same pane must still make it through.
  await limit(page, IDS.approval, "native-claude-work", { window: "session", refusalUuid: "new-refusal" });
  await expect(limitCard).toContainText("Claude hit its 5-hour limit");
  await limit(page, IDS.approval, "native-claude-work");
  await expect(limitCard).toContainText("Claude hit its 5-hour limit");
});


test("a destination that loses eligibility before the click leaves Claude running", async ({ page }) => {
  await seed(page, wallet({ claudeAccounts: 2 }), false);
  await openVisualState(page, "agent-status-dark");
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  const limitCard = card(page, IDS.approval);
  const target = limitCard.getByRole("button", { name: "Continue on auditor.personal@example.com" });
  await expect(target).toBeVisible();
  await page.evaluate(() => Object.assign(window, {
    __harnessTerminalLimitChecks: { "native-claude-personal": "malformed" },
  }));
  await target.click();
  await expect(limitCard).toContainText("No other Claude account is available. This session stays open.");
  await expect(target).toHaveCount(0);
  await expect(pane(page, IDS.approval).locator(".terminal-exit-card")).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});

test("a claimed native refusal reappears after reload without auto-continuing", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  const recovered = refusal(IDS.approval, "native-claude-work", { restartAttempted: true });
  await page.addInitScript((stop) => {
    (window as HarnessWindow).__harnessTerminalLimitRefusals = { [stop.sessionId]: stop };
  }, recovered);
  await page.reload();
  const limitCard = card(page, IDS.approval);
  const target = limitCard.getByRole("button", { name: "Continue on auditor.personal@example.com" });
  await expect(limitCard).toBeVisible();
  await expect(target).toHaveCount(0);
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  await expect(target).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});

test("automatic continuation does not retry an attempted destination after reload", async ({ page }) => {
  await seed(page, wallet(), true);
  await openVisualState(page, "agent-status-dark");
  await page.evaluate(() => Object.assign(window, { __harnessLimitRestartFault: "stop" }));
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  const limitCard = card(page, IDS.approval);
  await expect(limitCard).toContainText("Fixture refused the stop");
  await expect(pane(page, IDS.approval)).toBeVisible();
  await expect(pane(page, IDS.approval).locator(".terminal-exit-card")).toHaveCount(0);
  await page.reload();
  await expect(pane(page, IDS.approval)).toBeVisible();
  await stopFailure(page, IDS.approval);
  await limit(page, IDS.approval, "native-claude-work");
  await expect(limitCard).toBeVisible();
  await expect(limitCard.getByRole("button", { name: /^Continue on/ })).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});
