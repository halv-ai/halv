import { expect, test, type Locator, type Page } from "@playwright/test";

// Three panels open a CLI login in a terminal: the connection screen
// (ConnectGate), Agent sessions, and Connect in Settings › AI connections.
// Each panel shows only its own login. When the login ends (an exit with
// code 0, the × of the panel, or the × of the pane), Halv stops the login
// terminal and forgets its row. A failed login stays until the user closes it. So no ended login stays in the sidebar, no later panel
// restores it as a new shell, and a plain shell of the user is not touched.

type Row = { id: string; projectName: string; status: string };

async function terminalRows(page: Page): Promise<Row[]> {
  return page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const rows = (await ipc.terminal.list()) as Row[];
    return rows.map(({ id, projectName, status }) => ({ id, projectName, status }));
  });
}

// A plain shell of the user, without a conversation. A panel without an
// owner lists such shells, so a login panel must not show or touch it.
async function openUserShell(page: Page) {
  return page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const shell = await ipc.terminal.open({ projectId: 1, workspaceId: null, cols: 80, rows: 24, executionProfile: "full_access" });
    return shell.id as string;
  });
}

// The test login never signs in, so the Log in button stays.
async function keepSignedOut(page: Page, agentKind: string) {
  await page.evaluate(async (kind) => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const runtime = window as unknown as { __signedOutAgent: string | null };
    runtime.__signedOutAgent = kind;
    const original = ipc.agent.sessionLaneOptions;
    ipc.agent.sessionLaneOptions = async () => {
      const options = (await original()) as Array<{ agentKind: string; lanes: Array<{ loggedIn: boolean | null }> }>;
      for (const option of options) {
        if (option.agentKind !== runtime.__signedOutAgent) continue;
        for (const lane of option.lanes) lane.loggedIn = false;
      }
      return options;
    };
  }, agentKind);
}

async function exitLogin(page: Page, sessionId: string, exitCode = 0) {
  await page.evaluate(async ({ id, code }) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent, exitHarnessTerminal } = await import(modulePath);
    if (code !== 0) {
      await emitHarnessEvent("terminal_event", {
        sessionId: id, sequence: 500_000, kind: "data", data: "login failed\r\n",
      });
    }
    await exitHarnessTerminal(id, { exitCode: code });
  }, { id: sessionId, code: exitCode });
}

async function supervisedClose(page: Page, on: boolean) {
  await page.evaluate((value) => {
    (window as Window & { __harnessSupervisedClose?: boolean }).__harnessSupervisedClose = value;
  }, on);
}

// "failed, then …": the login exits with code 1. Its pane stays with the
// output of the CLI until the user closes it.
type End = "exit" | "panel ×" | "pane ×" | "failed, then Close pane" | "failed, then panel ×";
const ENDS: End[] = ["exit", "panel ×", "pane ×", "failed, then Close pane", "failed, then panel ×"];

// One login round: the panel shows the new login only, and the end leaves
// nothing behind.
async function loginRound(
  page: Page,
  input: { panel: Locator; agentKind: string; open: () => Promise<void>; end: End; before: Row[] },
) {
  await input.open();
  const panes = input.panel.locator("[data-terminal-session-id]");
  await expect(panes).toHaveCount(1);
  const loginId = (await panes.getAttribute("data-terminal-session-id"))!;
  expect(loginId).toMatch(new RegExp(`^audit-${input.agentKind}-login-\\d+$`));
  // The login panel opens no shell of its own.
  await expect(input.panel.getByRole("button", { name: "New shell", exact: true })).toHaveCount(0);
  await expect(input.panel.locator(".terminal-split-menu")).toHaveCount(0);
  if (input.end === "exit") {
    await exitLogin(page, loginId);
  } else if (input.end === "panel ×") {
    await input.panel.getByRole("button", { name: "Close terminal panel", exact: true }).click();
  } else if (input.end === "pane ×") {
    await input.panel.getByRole("button", { name: `Close ${input.agentKind} login`, exact: true }).click();
  } else {
    // The pane must be in view: a terminal out of view does not paint.
    await input.panel.locator(`[data-terminal-session-id="${loginId}"]`).scrollIntoViewIfNeeded();
    await exitLogin(page, loginId, 1);
    // A failed login does not go away on its own: the user can read why.
    const pane = input.panel.locator(`[data-terminal-session-id="${loginId}"]`);
    await expect(pane.getByText("Process exited (1)", { exact: true })).toBeVisible();
    await expect(pane.locator(".xterm-rows")).toContainText("login failed");
    await page.waitForTimeout(300);
    await expect(pane).toBeVisible();
    expect((await terminalRows(page)).find((row) => row.id === loginId)?.status).toBe("exited");
    // The pane offers only its close: no shell, no restart.
    await expect(pane.locator(".terminal-exit-actions").getByRole("button")).toHaveText(["Close pane"]);
    if (input.end === "failed, then Close pane") {
      await pane.locator(".terminal-exit-actions").getByRole("button", { name: "Close pane", exact: true }).click();
    } else {
      await input.panel.getByRole("button", { name: "Close terminal panel", exact: true }).click();
    }
  }
  // No "Stop … login?" prompt: the close of a login panel ends the login.
  await expect(page.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0);
  await expect(input.panel.locator(`[data-terminal-session-id="${loginId}"]`)).toHaveCount(0);
  await expect.poll(async () => (await terminalRows(page)).filter((row) => row.id === loginId)).toEqual([]);
  expect(await terminalRows(page)).toEqual(input.before);
}

async function expectNothingLeft(page: Page, before: Row[], userShellId: string) {
  const after = await terminalRows(page);
  // No saved login pane came back as a shell, and the user's shell runs.
  expect(after.filter((row) => row.projectName === "Shell")).toEqual([]);
  expect(after).toEqual(before);
  expect(after.find((row) => row.id === userShellId)?.status).toBe("running");
  const storage = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.includes("sign-in:") || key.endsWith("panel:global")),
  );
  expect(storage).toEqual([]);
}

for (const supervised of [false, true]) {
  const mode = supervised ? "supervised" : "in-process";

  test(`the Connect login in Settings leaves no pane, row, or shell behind (${mode} close)`, async ({ page }) => {
    await page.goto("/ux-audit.html?state=marketing-app-dark");
    await supervisedClose(page, supervised);
    const userShellId = await openUserShell(page);
    await page.getByLabel("Workspace and application menu", { exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("button", { name: /^AI connections/ }).click();
    const before = await terminalRows(page);
    const cards = [
      { card: "Codex", agentKind: "codex" },
      { card: "Claude Code", agentKind: "claude" },
      { card: "Codex", agentKind: "codex" },
      { card: "Claude Code", agentKind: "claude" },
      { card: "Codex", agentKind: "codex" },
    ];
    for (const [index, end] of ENDS.entries()) {
      const { card, agentKind } = cards[index];
      await loginRound(page, {
        panel: dialog,
        agentKind,
        open: () => dialog.getByRole("region", { name: card, exact: true }).getByRole("button", { name: "Reconnect", exact: true }).click(),
        end,
        before,
      });
      await expect(page.locator("aside").getByText(/^(codex|claude) login$/)).toHaveCount(0);
    }
    await expectNothingLeft(page, before, userShellId);
  });

  test(`the Agent sessions login leaves no pane, row, or shell behind (${mode} close)`, async ({ page }) => {
    await page.goto("/ux-audit.html?state=marketing-app-dark");
    await supervisedClose(page, supervised);
    const userShellId = await openUserShell(page);
    await keepSignedOut(page, "kimi");
    await page.locator('summary[aria-label="Workspace and application menu"]').click();
    await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
    const overlay = page.locator(".agent-sessions-overlay");
    const main = overlay.locator(".agent-sessions-main");
    const before = await terminalRows(page);
    for (const end of ENDS) {
      await loginRound(page, {
        panel: main,
        agentKind: "kimi",
        open: async () => {
          if (!(await overlay.locator(".agent-session-new-form").count())) {
            await overlay.getByRole("button", { name: /Open agent terminal/ }).click();
          }
          await overlay.locator(".agent-session-agent-card", { hasText: "Kimi" }).click();
          const connection = overlay.getByLabel("Session connection");
          if (!(await connection.isVisible())) {
            await overlay.locator("summary", { hasText: "Advanced options" }).click();
          }
          await connection.selectOption("kimiSubscription");
          // A lane choice closes Advanced options again.
          const login = overlay.locator(".agent-session-account-status").getByRole("button", { name: "Log in", exact: true });
          await expect(async () => {
            if (!(await login.isVisible())) {
              await overlay.locator("summary", { hasText: "Advanced options" }).click();
            }
            await expect(login).toBeVisible({ timeout: 1_000 });
          }).toPass();
          await login.click();
        },
        end,
        before,
      });
      await expect(page.locator("aside").getByText(/^kimi login$/)).toHaveCount(0);
    }
    await overlay.locator(".agent-sessions-close").click();
    await expectNothingLeft(page, before, userShellId);
  });

  test(`the connection screen login leaves no pane, row, or shell behind (${mode} close)`, async ({ page }) => {
    await page.goto("/ux-audit.html?state=connect-gate");
    await page.getByText("Bring the account you already use.").waitFor();
    await supervisedClose(page, supervised);
    const userShellId = await openUserShell(page);
    await keepSignedOut(page, "claude");
    const gate = page.locator("main");
    const before = await terminalRows(page);
    for (const end of ENDS) {
      await loginRound(page, {
        panel: gate,
        agentKind: "claude",
        open: () => gate.getByRole("button", { name: "Log in", exact: true }).click(),
        end,
        before,
      });
    }
    // A login that signs in ends the screen. Its row is gone from the sidebar.
    await page.evaluate(() => {
      (window as unknown as { __signedOutAgent: string | null }).__signedOutAgent = null;
    });
    await loginRound(page, {
      panel: gate,
      agentKind: "claude",
      open: () => gate.getByRole("button", { name: "Log in", exact: true }).click(),
      end: "exit",
      before,
    });
    await page.getByRole("button", { name: /Choose my first task/ }).click();
    await expect(page.getByRole("complementary", { name: "Conversation navigation" })).toBeVisible();
    await expect(page.locator("aside").getByText(/^claude login$/)).toHaveCount(0);
    await expectNothingLeft(page, before, userShellId);
  });
}
