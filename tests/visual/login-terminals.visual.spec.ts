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

// The app is ready. On a cold Vite server, the first load can reload the
// page (dependency optimization), and a shell that the test opened before
// is then gone.
async function openApp(page: Page) {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await expect(page.getByLabel("Workspace and application menu", { exact: true })).toBeVisible();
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
    await openApp(page);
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
    await openApp(page);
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

// The user can leave a login panel while its login runs. The login then
// ends, as with the × of the panel, and leaves no row behind. Only on the
// connection screen, a login whose agent already shows as connected runs
// on, and Halv forgets its row after it exits.

// Records the IPC calls that end a login, in order.
async function recordLoginCalls(page: Page) {
  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const runtime = window as unknown as { __loginCalls: string[] };
    runtime.__loginCalls = [];
    const close = ipc.terminal.close;
    ipc.terminal.close = async (args: { sessionId: string }) => {
      runtime.__loginCalls.push(`close ${args.sessionId}`);
      return close(args);
    };
    const forget = ipc.terminal.forget;
    ipc.terminal.forget = async (args: { sessionId: string }) => {
      const result = await forget(args);
      runtime.__loginCalls.push(`forget ${args.sessionId}`);
      return result;
    };
  });
}

async function loginCalls(page: Page) {
  return page.evaluate(() => (window as unknown as { __loginCalls: string[] }).__loginCalls);
}

async function openLoginPane(panel: Locator, agentKind: string) {
  const pane = panel.locator("[data-terminal-session-id]");
  await expect(pane).toHaveCount(1);
  const loginId = (await pane.getAttribute("data-terminal-session-id"))!;
  expect(loginId).toMatch(new RegExp(`^audit-${agentKind}-(wallet-)?login-\\d+$`));
  return loginId;
}

async function expectLoginGone(page: Page, loginId: string, before: Row[], userShellId: string) {
  await expect.poll(async () => (await terminalRows(page)).filter((row) => row.id === loginId)).toEqual([]);
  await expect(page.locator("aside").getByText(/^(codex|claude|kimi) login$/)).toHaveCount(0);
  expect(await terminalRows(page)).toEqual(before);
  expect((await terminalRows(page)).find((row) => row.id === userShellId)?.status).toBe("running");
}

function sidebarLogin(page: Page, agentKind: string) {
  return page.getByRole("complementary", { name: "Conversation navigation" })
    .locator(`button[title^="${agentKind} login · "]`);
}

async function publishLoginOutput(page: Page, id: string) {
  // The native CLI prints during sign-in. The mock needs an explicit event
  // to make the app discover the running row, also when the gate hid CHATS.
  await page.evaluate(async (sessionId) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath);
    await emitHarnessEvent("terminal_event", {
      sessionId, kind: "data", sequence: 10_000, data: "Waiting for sign-in\r\n",
    });
  }, id);
}

async function expectPrivateLogin(page: Page, pane: Locator, id: string, agentKind: string) {
  await publishLoginOutput(page, id);
  // Wait for xterm to paint the same event that triggers the sidebar read.
  await pane.scrollIntoViewIfNeeded();
  await expect(pane.locator(".xterm-rows")).toContainText("Waiting for sign-in");
  await expect(sidebarLogin(page, agentKind)).toHaveCount(0);
}

async function openSettingsConnections(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  return dialog;
}

for (const supervised of [false, true]) {
  const mode = supervised ? "supervised" : "in-process";

  test(`a close of Settings ends the Connect login (${mode} close)`, async ({ page }) => {
    await openApp(page);
    await supervisedClose(page, supervised);
    const userShellId = await openUserShell(page);
    const dialog = await openSettingsConnections(page);
    const before = await terminalRows(page);
    await recordLoginCalls(page);
    await dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("button", { name: "Reconnect", exact: true }).click();
    const loginId = await openLoginPane(dialog, "codex");
    await expectPrivateLogin(page, dialog.locator(`[data-terminal-session-id="${loginId}"]`), loginId, "codex");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expectLoginGone(page, loginId, before, userShellId);
    expect(await loginCalls(page)).toEqual([`close ${loginId}`, `forget ${loginId}`]);
  });

  for (const added of [false, true]) {
    test(`a close of Settings ends the add-account sign-in (${added ? "signed in" : "not signed in"}, ${mode} close)`, async ({ page }) => {
      await openApp(page);
      await supervisedClose(page, supervised);
      const userShellId = await openUserShell(page);
      const dialog = await openSettingsConnections(page);
      const before = await terminalRows(page);
      await recordLoginCalls(page);
      const accountsBefore = await page.evaluate(async () => {
        const modulePath = "/src/ipc.ts";
        const { ipc } = await import(modulePath);
        return (await ipc.wallet.list()).codex.accounts.length as number;
      });
      await page.evaluate(async (signedIn) => {
        const modulePath = "/src/ipc.ts";
        const { ipc } = await import(modulePath);
        const runtime = window as unknown as { __loginCalls: string[] };
        const finish = ipc.wallet.addFinish;
        ipc.wallet.addFinish = async (args: { provider: string; pendingId: string }) => {
          runtime.__loginCalls.push(`finish ${args.pendingId}`);
          return signedIn ? finish(args) : { state: await ipc.wallet.list(), added: false };
        };
        const cancel = ipc.wallet.addCancel;
        ipc.wallet.addCancel = async (args: { provider: string; pendingId: string }) => {
          runtime.__loginCalls.push(`cancel ${args.pendingId}`);
          return cancel(args);
        };
      }, added);
      await dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("button", { name: "Add account", exact: true }).click();
      const loginId = await openLoginPane(dialog.getByRole("region", { name: "Add Codex account", exact: true }), "codex");
      await expectPrivateLogin(page, dialog.locator(`[data-terminal-session-id="${loginId}"]`), loginId, "codex");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expectLoginGone(page, loginId, before, userShellId);
      // As the × of the pane: a finished sign-in saves the account once. An
      // unfinished one deletes its folder after its login stopped.
      await expect.poll(() => loginCalls(page)).toEqual(
        added
          ? ["finish pending1", `close ${loginId}`, `forget ${loginId}`]
          : ["finish pending1", `close ${loginId}`, `forget ${loginId}`, "cancel pending1"],
      );
      const accountsAfter = await page.evaluate(async () => {
        const modulePath = "/src/ipc.ts";
        const { ipc } = await import(modulePath);
        return (await ipc.wallet.list()).codex.accounts.length as number;
      });
      expect(accountsAfter).toBe(accountsBefore + (added ? 1 : 0));
      // The add ends once: no second finish or cancel comes later.
      await page.waitForTimeout(300);
      expect((await loginCalls(page)).filter((call) => call.startsWith("finish") || call.startsWith("cancel")).length).toBe(added ? 1 : 2);
    });
  }

  test(`a close of Agent sessions ends its login (${mode} close)`, async ({ page }) => {
    await openApp(page);
    await supervisedClose(page, supervised);
    const userShellId = await openUserShell(page);
    await keepSignedOut(page, "kimi");
    const menu = page.locator('summary[aria-label="Workspace and application menu"]');
    await menu.click();
    await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
    const overlay = page.locator(".agent-sessions-overlay");
    const before = await terminalRows(page);
    await recordLoginCalls(page);
    await overlay.getByRole("button", { name: /Open agent terminal/ }).click();
    await overlay.locator(".agent-session-agent-card", { hasText: "Kimi" }).click();
    const connection = overlay.getByLabel("Session connection");
    if (!(await connection.isVisible())) {
      await overlay.locator("summary", { hasText: "Advanced options" }).click();
    }
    await connection.selectOption("kimiSubscription");
    const login = overlay.locator(".agent-session-account-status").getByRole("button", { name: "Log in", exact: true });
    await expect(async () => {
      if (!(await login.isVisible())) {
        await overlay.locator("summary", { hasText: "Advanced options" }).click();
      }
      await expect(login).toBeVisible({ timeout: 1_000 });
    }).toPass();
    await login.click();
    const loginId = await openLoginPane(overlay.locator(".agent-sessions-main"), "kimi");
    await expectPrivateLogin(page, overlay.locator(`[data-terminal-session-id="${loginId}"]`), loginId, "kimi");
    await overlay.locator(".agent-sessions-close").click();
    await expect(overlay).toBeHidden();
    await expectLoginGone(page, loginId, before, userShellId);
    expect(await loginCalls(page)).toEqual([`close ${loginId}`, `forget ${loginId}`]);
    // The panel opens again without the ended login.
    await menu.click();
    await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
    await expect(overlay).toBeVisible();
    await expect(overlay.locator(".agent-session-row, .agent-sessions-main").first()).toBeVisible();
    await page.waitForTimeout(300);
    await expect(overlay.locator(`[data-terminal-session-id="${loginId}"]`)).toHaveCount(0);
  });
}

test("a login that runs when the user leaves the connection screen ends, unless its agent shows as connected", async ({ page }) => {
  await page.goto("/ux-audit.html?state=connect-gate");
  await page.getByText("Bring the account you already use.").waitFor();
  const userShellId = await openUserShell(page);
  const gate = page.locator("main");
  const before = await terminalRows(page);
  await recordLoginCalls(page);
  // The browser sign-in is done, and the gate shows Claude as connected,
  // but the login command has not exited yet.
  await gate.getByRole("button", { name: "Log in", exact: true }).click();
  const loginId = await openLoginPane(gate, "claude");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: /Choose my first task/ }).click();
  await expect(page.getByRole("complementary", { name: "Conversation navigation" })).toBeVisible();
  await publishLoginOutput(page, loginId);
  // Halv does not stop the login in the middle.
  await page.waitForTimeout(300);
  expect(await loginCalls(page)).toEqual([]);
  expect((await terminalRows(page)).find((row) => row.id === loginId)?.status).toBe("running");
  await expect(sidebarLogin(page, "claude")).toHaveCount(0);
  // A stale focus request must not open it in the workspace terminal.
  await page.evaluate(async (sessionId) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath);
    await emitHarnessEvent("terminal-notification-clicked", { sessionId });
  }, loginId);
  await expect(page.locator(`[data-terminal-session-id="${loginId}"]`)).toHaveCount(0);
  // After its exit, its row goes, and the sidebar does not show it.
  await exitLogin(page, loginId);
  await expectLoginGone(page, loginId, before, userShellId);
  expect(await loginCalls(page)).toEqual([`close ${loginId}`, `forget ${loginId}`]);
});

test("a login whose agent does not show as connected ends when the user leaves the connection screen", async ({ page }) => {
  await page.goto("/ux-audit.html?state=connect-gate");
  await page.getByText("Bring the account you already use.").waitFor();
  const userShellId = await openUserShell(page);
  await keepSignedOut(page, "claude");
  const gate = page.locator("main");
  const before = await terminalRows(page);
  await recordLoginCalls(page);
  await gate.getByRole("button", { name: "Log in", exact: true }).click();
  const loginId = await openLoginPane(gate, "claude");
  // Another account connects, so the user can leave the screen.
  await gate.getByRole("button", { name: /Sign in with ChatGPT/ }).click();
  await page.getByRole("button", { name: /Choose my first task/ }).click();
  await expect(page.getByRole("complementary", { name: "Conversation navigation" })).toBeVisible();
  await expectLoginGone(page, loginId, before, userShellId);
  expect(await loginCalls(page)).toEqual([`close ${loginId}`, `forget ${loginId}`]);
});

test("login output before the launch reply does not publish a chat row", async ({ page }) => {
  await openApp(page);
  const delayed = await page.evaluateHandle(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const launch = ipc.agent.loginLaunch;
    let id: string | null = null;
    let release = () => {};
    const reply = new Promise<void>((resolve) => { release = resolve; });
    ipc.agent.loginLaunch = async (args: unknown) => {
      id = await launch(args);
      await reply;
      return id;
    };
    return { get id() { return id; }, release };
  });
  const dialog = await openSettingsConnections(page);
  await dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect.poll(() => delayed.evaluate(({ id }) => id)).toMatch(/^audit-codex-login-/);
  const id = (await delayed.evaluate(({ id }) => id))!;
  await publishLoginOutput(page, id);
  // Let the terminal list reply and the next frame run with the launch held.
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  ));
  await expect(sidebarLogin(page, "codex")).toHaveCount(0);
  await delayed.evaluate(({ release }) => release());
  expect(await openLoginPane(dialog, "codex")).toBe(id);
  await expect(sidebarLogin(page, "codex")).toHaveCount(0);
});

test("a warm reopen clears a panel login and preserves the user's shell", async ({ page }) => {
  // The fixture transport normally starts empty on reload. Recreate the
  // supervisor's rows before App mounts. Login IDs are deterministic.
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    await route.fulfill({ response, body: source.replace(
      "installUxAuditHarness(selection);",
      `installUxAuditHarness(selection);
      if (sessionStorage.getItem("audit.warm-reopen")) {
        const { ipc } = await import("/src/ipc.ts");
        const shell = await ipc.terminal.open({ projectId: 1, workspaceId: null, cols: 80, rows: 24, executionProfile: "full_access" });
        await ipc.terminal.rename({ sessionId: shell.id, title: "codex login" });
        sessionStorage.setItem("audit.reopened-shell", shell.id);
        await ipc.agent.loginLaunch({ agentKind: "codex" });
        window.__harnessSupervisedClose = true;
      }`,
    ) });
  });
  await openApp(page);
  const dialog = await openSettingsConnections(page);
  await dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("button", { name: "Reconnect", exact: true }).click();
  const loginId = await openLoginPane(dialog, "codex");
  expect((await terminalRows(page)).find((row) => row.id === loginId)?.status).toBe("running");
  await page.evaluate(() => sessionStorage.setItem("audit.warm-reopen", "1"));
  await page.reload();
  await expect(page.getByRole("complementary", { name: "Conversation navigation" })).toBeVisible();
  await expect.poll(async () => (await terminalRows(page)).find((row) => row.id === loginId)).toBeUndefined();
  const shellId = await page.evaluate(() => sessionStorage.getItem("audit.reopened-shell"));
  expect((await terminalRows(page)).find((row) => row.id === shellId)?.status).toBe("running");
  // A user terminal with the same title still has its own row.
  await expect(sidebarLogin(page, "codex")).toHaveCount(1);
  await expect(page.locator(`[data-terminal-session-id="${loginId}"]`)).toHaveCount(0);
});

// Settings › AI connections: the Connect panel is below the cards. When it
// opens, it comes into view, so a failed login shows without a scroll. It
// keeps its place on the page.
for (const anchoring of ["auto", "none"]) {
  test(`the Connect login in Settings opens in view (overflow-anchor ${anchoring})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openApp(page);
    const dialog = await openSettingsConnections(page);
    const scroller = dialog.locator(".settings-content");
    await scroller.evaluate((element, mode) => {
      element.style.overflowAnchor = mode;
      element.scrollTop = 0;
    }, anchoring);
    await dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("button", { name: "Reconnect", exact: true }).click();
    const loginId = await openLoginPane(dialog, "codex");
    const pane = dialog.locator(`[data-terminal-session-id="${loginId}"]`);
    const inView = async (locator: Locator) => {
      const view = await scroller.boundingBox();
      const box = await locator.boundingBox();
      return Boolean(view && box && box.y >= view.y - 0.5 && box.y + box.height <= view.y + view.height + 0.5);
    };
    // The panel is the box around the login pane.
    const panel = pane.locator("xpath=ancestor::div[contains(@class, 'h-[26rem]')][1]");
    await expect.poll(() => inView(panel)).toBe(true);
    // The panel stays below the ChatGPT setting, the last item of the page.
    expect(await panel.evaluate((element) => element.previousElementSibling?.classList.contains("settings-chat-connection"))).toBe(true);
    await exitLogin(page, loginId, 1);
    const exited = pane.getByText("Process exited (1)", { exact: true });
    await expect(exited).toBeVisible();
    expect(await inView(exited)).toBe(true);
    await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath(`settings-connect-in-view-${anchoring}.png`) });
  });
}
