import { continueInTerminal } from "./continueInTerminal";
import { expect, test, type Page } from "@playwright/test";

// Regression for the terminal-restore saga: the terminal opens at the first
// message after "Continue in terminal", a split saves as a split, and a reload
// (the harness stand-in for an app relaunch) restores the split side by side
// with every pane auto-resumed. ?slow=1 gives session creation real-world
// latency so the historical race conditions stay covered.
const HARNESS_URL = "/ux-audit.html?scenario=normal&ghostty=off&slow=1";

type SavedTerminalPanel = {
  panes?: {
    cliSessionId?: string | null;
    agentKind?: string;
    laneKind?: string;
    credentialProfileId?: string | null;
  }[];
};

async function waitForHarnessApp(page: Page) {
  await page
    .locator(".group button", { hasText: "Audit agent refactor" })
    .first()
    .waitFor({ timeout: 30_000 });
}

async function openFixtureConversation(page: Page) {
  await waitForHarnessApp(page);
  await page
    .locator(".group button", { hasText: "Audit agent refactor" })
    .first()
    .click();
}

test("pro terminals restore their split and resume after a relaunch", async ({
  page,
}) => {
  await page.goto(HARNESS_URL);
  await waitForHarnessApp(page);
  await page.evaluate(() => {
    for (const key of Object.keys(window.localStorage)) {
      if (key.includes("terminal")) window.localStorage.removeItem(key);
    }
  });
  await page.reload();

  await openFixtureConversation(page);
  await continueInTerminal(page);

  // The terminal opens at send — before any assistant response.
  await page
    .getByPlaceholder(/describe a task|message/i)
    .first()
    .fill("regression: terminal at send");
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1, {
    timeout: 15_000,
  });

  // The message rides along as the CLI's prompt argument at spawn; typing
  // it into the booting TUI used to lose it.
  const spawnPrompts = await page.evaluate(
    () =>
      (
        window as typeof window & {
          __harnessInitialPrompts?: Array<{ prompt: string }>;
        }
      ).__harnessInitialPrompts ?? [],
  );
  expect(spawnPrompts.map((item) => item.prompt)).toContain(
    "regression: terminal at send",
  );

  // Split — one tab holding one split with two panes, never loose tabs.
  await page.locator('summary[aria-label="Split terminal right"]').click();
  await page
    .locator(".terminal-split-menu-popover button", { hasText: "Duplicate" })
    .first()
    .click();
  await expect(page.locator(".terminal-pane")).toHaveCount(2, {
    timeout: 15_000,
  });
  await expect(page.locator(".terminal-split")).toHaveCount(1);
  // One tab hides the strip; panes live inside the single tab.
  await expect(page.locator(".terminal-tab")).toHaveCount(0);
  await page.waitForFunction(() => {
    return Object.keys(window.localStorage).some((key) => {
      if (!key.startsWith("ux-audit.terminal-restore:")) return false;
      const raw = window.localStorage.getItem(key);
      if (!raw) return false;
      try {
        const saved = JSON.parse(raw) as { panes?: unknown[] };
        return saved.panes?.length === 2;
      } catch {
        return false;
      }
    });
  });

  // Relaunch: the split comes back side by side and both panes resume
  // (no "Saved terminal" overlays stay behind).
  await page.reload();
  await openFixtureConversation(page);
  await expect(page.locator(".terminal-split")).toHaveCount(1, {
    timeout: 20_000,
  });
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect(page.locator(".terminal-tab")).toHaveCount(0);
  await expect(page.locator(".terminal-exit-card")).toHaveCount(0, {
    timeout: 20_000,
  });
});

// Google agents run on the custom lane, which the pane saves as such.
// Antigravity never reports the id of an interactive conversation, so its
// saved pane has none.
async function saveGoogleTerminal(page: Page, agentKind: "gemini" | "antigravity") {
  await page.goto(HARNESS_URL);
  await openFixtureConversation(page);
  await continueInTerminal(page);
  await page.getByPlaceholder(/describe a task|message/i).first().fill(`${agentKind} relaunch`);
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1);
  await page.waitForFunction(() => Object.keys(localStorage).some(key => {
    if (!key.startsWith("ux-audit.terminal-restore:")) return false;
    const panel = JSON.parse(localStorage.getItem(key) ?? "null") as SavedTerminalPanel | null;
    return panel?.panes?.some(pane => pane.cliSessionId);
  }));
  await page.evaluate((kind) => {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("ux-audit.terminal-restore:")) continue;
      const panel = JSON.parse(localStorage.getItem(key) ?? "null") as SavedTerminalPanel | null;
      for (const pane of panel?.panes ?? []) {
        pane.agentKind = kind;
        pane.laneKind = "custom";
        pane.credentialProfileId = null;
        if (kind === "antigravity") pane.cliSessionId = null;
      }
      localStorage.setItem(key, JSON.stringify(panel));
    }
  }, agentKind);
}

function terminalCreateRequests(page: Page) {
  return page.evaluate(
    () =>
      (window as typeof window & { __harnessTerminalCreateRequests?: Array<string | null> })
        .__harnessTerminalCreateRequests ?? [],
  );
}

test("a saved gemini terminal resumes after a relaunch", async ({ page }) => {
  await saveGoogleTerminal(page, "gemini");

  await page.reload();
  await openFixtureConversation(page);
  await expect(page.locator(".terminal-pane")).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator(".terminal-exit-card")).toHaveCount(0, { timeout: 20_000 });
  await expect(
    page.getByText("Reconnect this terminal lane before you resume the session."),
  ).toHaveCount(0);
});

test("a saved antigravity terminal without a conversation id keeps its scrollback and offers Start fresh", async ({ page }, testInfo) => {
  await saveGoogleTerminal(page, "antigravity");

  await page.reload();
  await openFixtureConversation(page);
  const card = page.locator(".terminal-exit-card");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card.getByText("Saved terminal", { exact: true })).toBeVisible();
  const requestsBefore = await terminalCreateRequests(page);

  await card.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(
    page.getByText(/cannot tell which Antigravity conversation this terminal had/).first(),
  ).toBeVisible();
  expect(await terminalCreateRequests(page)).toEqual(requestsBefore);
  await expect(card).toBeVisible();
  await expect(card.getByText("Saved terminal", { exact: true })).toBeVisible();

  await page.screenshot({ path: testInfo.outputPath("antigravity-resume-en.png") });
  await card.getByRole("button", { name: "Start fresh", exact: true }).click();
  await expect(page.locator(".terminal-exit-card")).toHaveCount(0, { timeout: 20_000 });
  expect(await terminalCreateRequests(page)).toEqual([...requestsBefore, null]);
});

test("a launch failure preserves the saved conversation for retry", async ({ page }) => {
  await page.goto(HARNESS_URL);
  await openFixtureConversation(page);
  await continueInTerminal(page);
  await page.getByPlaceholder(/describe a task|message/i).first().fill("restore failure check");
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1);
  await page.waitForFunction(() => Object.keys(localStorage).some(key => {
    if (!key.startsWith("ux-audit.terminal-restore:")) return false;
    const panel = JSON.parse(localStorage.getItem(key) ?? "null") as SavedTerminalPanel | null;
    return panel?.panes?.some(pane => pane.cliSessionId);
  }));

  await page.goto(`${HARNESS_URL}&failAgentLaunch=1`);
  await openFixtureConversation(page);
  await page.getByRole("button", { name: "Focus terminal for Audit agent refactor", exact: true }).click();
  await expect(page.getByText("Account initialization connection failed", { exact: true }).first()).toBeVisible();
  const failedCalls = await page.evaluate(() => (window as unknown as { __harnessTerminalCreateRequests: string[] }).__harnessTerminalCreateRequests);
  expect(failedCalls).toHaveLength(1);
  expect(failedCalls[0]).toBeTruthy();
  await expect(page.locator(".terminal-pane")).toHaveCount(1);

  await page.evaluate(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("failAgentLaunch");
    window.history.replaceState(null, "", url);
  });
  await page.locator(".terminal-exit-card").getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.locator(".terminal-exit-card")).toHaveCount(0);
  const allCalls = await page.evaluate(() => (window as unknown as { __harnessTerminalCreateRequests: string[] }).__harnessTerminalCreateRequests);
  expect(allCalls).toEqual([failedCalls[0], failedCalls[0]]);
});

test("the saved terminal card is translated in pt-BR", async ({ page }, testInfo) => {
  await saveGoogleTerminal(page, "antigravity");

  await page.reload();
  await openFixtureConversation(page);
  const card = page.locator(".terminal-exit-card");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  await expect(card.getByText("Terminal salvo", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Retomar", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Começar do zero", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Fechar painel", exact: true })).toBeVisible();
  await card.screenshot({ path: testInfo.outputPath("saved-terminal-card-pt-BR.png") });

  const requestsBefore = await terminalCreateRequests(page);
  await card.getByRole("button", { name: "Retomar", exact: true }).click();
  await expect(page.getByText(/O Halv não consegue identificar a conversa do Antigravity/).first()).toBeVisible();
  await expect(page.getByText(/cannot tell which Antigravity conversation/)).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Começar do zero", exact: true })).toBeVisible();
  expect(await terminalCreateRequests(page)).toEqual(requestsBefore);
  await page.screenshot({ path: testInfo.outputPath("antigravity-resume-pt-BR.png") });
});

test("the agy may-not-resume notice shows only in the conversation of its pane", async ({ page }, testInfo) => {
  await page.goto(HARNESS_URL);
  await openFixtureConversation(page);
  await continueInTerminal(page);
  await page.getByPlaceholder(/describe a task|message/i).first().fill("agy without --settings");
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1);

  const sessionId = await page.evaluate(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = await import(path) as typeof import("../../src/ipc.ts");
    const rows = await ipc.terminal.list();
    return rows.find((row) => row.status === "running" && row.conversationId)?.id ?? null;
  });
  expect(sessionId).not.toBeNull();
  await page.evaluate(async (id) => {
    const path = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(path) as typeof import("../../src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-resume-uncaptured", { sessionId: id });
  }, sessionId);

  const notice = page.getByRole("status").filter({ hasText: "Antigravity opened without saving its conversation" });
  await expect(notice).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("agy-notice-own-conversation.png") });

  await page.locator(".group button", { hasText: "Streaming markdown polish" }).first().click();
  await expect(page.locator("strong[title=\"Streaming markdown polish\"]")).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("agy-notice-other-conversation.png") });

  await openFixtureConversation(page);
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
});

test("closing the agy pane takes its may-not-resume notice away in every conversation", async ({ page }) => {
  await page.goto(HARNESS_URL);
  await openFixtureConversation(page);
  await continueInTerminal(page);
  await page.getByPlaceholder(/describe a task|message/i).first().fill("agy pane to close");
  await page.getByRole("button", { name: "Send" }).first().click();
  const pane = page.locator(".terminal-pane");
  await expect(pane).toHaveCount(1);

  const sessionId = await page.evaluate(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = await import(path) as typeof import("../../src/ipc.ts");
    const rows = await ipc.terminal.list();
    return rows.find((row) => row.status === "running" && row.conversationId)?.id ?? null;
  });
  expect(sessionId).not.toBeNull();
  await page.evaluate(async (id) => {
    const path = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(path) as typeof import("../../src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-resume-uncaptured", { sessionId: id });
  }, sessionId);
  const notice = page.getByRole("status").filter({ hasText: "Antigravity opened without saving its conversation" });
  await expect(notice).toBeVisible();

  await pane.getByRole("button", { name: /^Close / }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await expect(notice).toHaveCount(0);

  await page.locator(".group button", { hasText: "Streaming markdown polish" }).first().click();
  await expect(page.locator("strong[title=\"Streaming markdown polish\"]")).toBeVisible();
  await expect(notice).toHaveCount(0);
});
