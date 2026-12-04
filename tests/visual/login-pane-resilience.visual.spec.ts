import { expect, test, type Page } from "@playwright/test";
import type { ipc as appIpc } from "../../src/ipc";

async function openSettingsConnections(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^AI connections/ }).click();
  return settings;
}

for (const action of ["Install & connect", "Add account"]) {
  test(`a completed install does not launch ${action} when Settings closes`, async ({ page }) => {
    await page.goto("/ux-audit.html?state=marketing-app-dark");
    await expect(page.getByLabel("Workspace and application menu", { exact: true })).toBeVisible({ timeout: 15_000 });
    const install = await page.evaluateHandle(async () => {
      const modulePath = "/src/ipc.ts";
      const { ipc } = await import(modulePath) as { ipc: typeof appIpc };
      const originalProbe = ipc.agent.sessionProbe;
      const originalLanes = ipc.agent.sessionLaneOptions;
      const originalInstall = ipc.agent.cliInstall;
      const originalLaunch = ipc.agent.loginLaunch;
      const originalAdd = ipc.wallet.addLaunch;
      const launched: string[] = [];
      let complete: (() => void) | undefined;
      let installed = false;
      ipc.agent.sessionProbe = async () => {
        const probe = await originalProbe();
        return { ...probe, claude: { found: installed } };
      };
      ipc.agent.sessionLaneOptions = async () => (await originalLanes()).map((option) =>
        option.agentKind === "claude" && !launched.length
          ? { ...option, lanes: option.lanes.map((lane) => ({ ...lane, loggedIn: false })) }
          : option,
      );
      ipc.agent.cliInstall = (args) => new Promise((resolve, reject) => {
        void originalInstall(args).then((outcome) => {
          complete = () => {
            installed = true;
            resolve(outcome);
          };
        }, reject);
      });
      ipc.agent.loginLaunch = (args) => {
        launched.push(`connect:${args.agentKind}`);
        return originalLaunch(args);
      };
      ipc.wallet.addLaunch = (args) => {
        launched.push(`add:${args.provider}`);
        return originalAdd(args);
      };
      return { get complete() { return complete; }, launched };
    });

    const settings = await openSettingsConnections(page);
    const claude = settings.getByRole("region", { name: "Claude Code", exact: true });
    await claude.getByRole("button", { name: action, exact: true }).click();
    await expect.poll(() => install.evaluate(({ complete }) => Boolean(complete))).toBe(true);

    // Finish the download and dismiss Settings in the same browser task.
    await settings.getByRole("button", { name: "Close", exact: true }).evaluate((button, held) => {
      held.complete!();
      (button as HTMLButtonElement).click();
    }, install);
    await expect(settings).toBeHidden();
    expect(await install.evaluate(({ launched }) => launched)).toEqual([]);

    // The installation stays available. A new user action can start sign-in.
    await openSettingsConnections(page);
    const adding = action === "Add account";
    const connect = claude.getByRole("button", { name: adding ? action : "Connect", exact: true });
    await expect(connect).toBeEnabled();
    await connect.click();
    const prefix = adding ? "audit-claude-wallet-login-" : "audit-claude-login-";
    await expect(settings.locator(`[data-terminal-session-id^="${prefix}"]`)).toBeVisible();
    expect(await install.evaluate(({ launched }) => launched)).toEqual([adding ? "add:claude" : "connect:claude"]);
  });
}

async function openGateLoginWithStatusControl(page: Page) {
  await page.goto("/ux-audit.html?state=connect-gate-claude-signed-out");
  await page.getByText("Bring the account you already use.").waitFor();
  const status = await page.evaluateHandle(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath) as { ipc: typeof appIpc };
    const originalStatus = ipc.auth.status;
    const close = ipc.terminal.close;
    const forget = ipc.terminal.forget;
    const stopped: string[] = [];
    const reads = { failed: 0, total: 0 };
    let focusEvents = 0;
    let fail = false;
    window.addEventListener("focus", () => {
      focusEvents += 1;
    });
    ipc.auth.status = async () => {
      reads.total += 1;
      if (fail) {
        reads.failed += 1;
        throw new Error("Account status read failed in the fixture");
      }
      return originalStatus();
    };
    ipc.terminal.close = (args) => {
      stopped.push(args.sessionId);
      return close(args);
    };
    ipc.terminal.forget = (args) => {
      stopped.push(args.sessionId);
      return forget(args);
    };
    return {
      setFail: (shouldFail: boolean) => {
        fail = shouldFail;
      },
      refresh: (shouldFail: boolean) => {
        fail = shouldFail;
        window.dispatchEvent(new Event("focus"));
      },
      focusEvents: () => focusEvents,
      reads,
      stopped,
      running: async (id: string) => (await ipc.terminal.list()).some((row) => row.id === id && row.status === "running"),
    };
  });
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  const login = page.locator('[data-terminal-session-id^="audit-claude-login-"]');
  await expect(login).toBeVisible();
  const id = (await login.getAttribute("data-terminal-session-id"))!;
  const error = page.getByText("Account status read failed in the fixture", { exact: false });
  return { status, login, id, error };
}

test("a status read error leaves the active login open on the connection screen", async ({ page }) => {
  const { status, login, id, error } = await openGateLoginWithStatusControl(page);

  await status.evaluate(({ refresh }) => refresh(true));
  await expect(error).toBeVisible();
  await expect(login).toHaveAttribute("data-terminal-session-id", id);
  await expect(error).toHaveAttribute("role", "alert");
  expect(await status.evaluate(({ stopped }) => stopped)).toEqual([]);
  expect(await status.evaluate(({ running }, terminalId) => running(terminalId), id)).toBe(true);

  await status.evaluate(({ refresh }) => refresh(false));
  await expect(error).toBeHidden();
  await expect(login).toHaveAttribute("data-terminal-session-id", id);
});

test("a failed status read on the 5 s timer leaves the active login open on the connection screen", async ({ page }) => {
  await page.clock.install();
  const { status, login, id, error } = await openGateLoginWithStatusControl(page);
  const focusBefore = await status.evaluate(({ focusEvents }) => focusEvents());

  // Only the status interval reads the account here: no focus event.
  await status.evaluate(({ setFail }) => setFail(true));
  await page.clock.runFor(5_000);
  await expect.poll(() => status.evaluate(({ reads }) => reads.failed)).toBeGreaterThan(0);
  await expect(error).toBeVisible();
  await expect(page.getByText("Checking account...", { exact: true })).toHaveCount(0);
  await expect(login).toHaveAttribute("data-terminal-session-id", id);
  expect(await status.evaluate(({ stopped }) => stopped)).toEqual([]);
  await expect(error).toHaveAttribute("role", "alert");
  expect(await status.evaluate(({ running }, terminalId) => running(terminalId), id)).toBe(true);

  // A second failed tick keeps the same state.
  await page.clock.runFor(5_000);
  await expect(login).toHaveAttribute("data-terminal-session-id", id);
  await expect(page.getByText("Checking account...", { exact: true })).toHaveCount(0);

  // The next good tick clears the error, and the same login stays open.
  const failedReads = await status.evaluate(({ reads }) => reads.failed);
  await status.evaluate(({ setFail }) => setFail(false));
  await page.clock.runFor(5_000);
  await expect(error).toBeHidden();
  await expect(login).toHaveAttribute("data-terminal-session-id", id);
  expect(await status.evaluate(({ stopped }) => stopped)).toEqual([]);
  expect(await status.evaluate(({ running }, terminalId) => running(terminalId), id)).toBe(true);
  expect(await status.evaluate(({ reads }) => reads.failed)).toBe(failedReads);
  expect(await status.evaluate(({ focusEvents }) => focusEvents())).toBe(focusBefore);
});
