import { expect, test, type Page } from "@playwright/test";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { FIXED_VISUAL_NOW } from "../../src/harness/states.ts";
import { openVisualState } from "./capture";
import {
  claudeLaneSignedIn,
  claudeModelsInComposer,
  composerCredentialProfiles,
  composerModelGroups,
  holdNextAgentAccountsRead,
  continueInTerminalTitle,
  responseOptions,
  watchModelReads,
} from "./composerModels";

// The restart states reuse the agent status panes: the Codex pane rests
// after a finished turn, and the Claude pane works.
type HarnessWindow = Window & {
  __harnessTerminalCreateRequests?: Array<string | null>;
  __harnessTerminalResizes?: string[];
  __harnessRestartBlocker?: string | null;
  __harnessSupervisedClose?: boolean;
  __harnessSupervisedExitDelayMs?: number;
};

function pane(page: Page, sessionId: string) {
  return page.locator(`.terminal-pane[data-terminal-session-id="${sessionId}"]`);
}

function chip(page: Page, sessionId: string) {
  return pane(page, sessionId).getByRole("region", { name: "Account switched", exact: true });
}

function swapNotice(page: Page) {
  return page.getByRole("region", { name: "Claude usage limit", exact: true });
}

function invoke<T>(page: Page, command: string, args: Record<string, unknown> = {}) {
  return page.evaluate(
    ([name, payload]) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__.invoke(name, payload),
    [command, args] as const,
  ) as Promise<T>;
}

// The count of the resource chip equals the running rows of terminal_list.
async function expectStatusBarTerminalCount(page: Page) {
  const running = (await invoke<{ status: string }[]>(page, "terminal_list")).filter(
    (row) => row.status === "running",
  ).length;
  const label = running === 1 ? "1 terminal" : `${running} terminals`;
  await expect(page.locator("[data-resource-usage-segment]")).toHaveAttribute(
    "aria-label",
    new RegExp(`, ${label}$`),
  );
}

async function waitForClaudeUsage(page: Page) {
  await expect(page.locator('[data-status-provider="claude"]')).toContainText("% used");
}

for (const theme of ["dark", "light"] as const) {
  test(`the swap notice offers an eligible native account in ${theme} mode`, async ({ page }) => {
    await openVisualState(page, `account-swap-${theme}`);
    const notice = swapNotice(page);
    await expect(notice).toContainText("Claude usage is at 92%");
    await expect(notice).toContainText("dev@acme.example · resets in 41m");
    await expect(notice).toContainText(
      "Switch to auditor.personal@example.com? Halv does not know its usage yet.",
    );
    await expect(notice.getByRole("button", { name: "Switch account", exact: true })).toBeVisible();

    const box = (await notice.boundingBox())!;
    const bar = (await page.getByRole("region", { name: "Status bar", exact: true }).boundingBox())!;
    expect(box.x).toBe(12);
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y - 12);
    await expect(notice).toHaveScreenshot(`account-swap-notice-${theme}.png`);
  });

  test(`stale panes ask to restart on the new account in ${theme} mode`, async ({ page }) => {
    await openVisualState(page, `account-restart-${theme}`);
    const codex = chip(page, IDS.done);
    await expect(codex).toContainText("Codex is still signed in as ops@acme.example");
    await expect(codex).toContainText(
      "Restart this session to use lab@acme.example. It resumes the same conversation.",
    );
    await expect(codex.getByRole("button", { name: "Keep old account", exact: true })).toBeVisible();
    await expect(codex.getByRole("button", { name: "Restart", exact: true })).toBeVisible();
    // The pane that waits for an approval runs the active account.
    await expect(chip(page, IDS.approval)).toHaveCount(0);

    // The Claude pane works, so its restart waits for the end of the turn.
    const claude = chip(page, IDS.working);
    await expect(claude).toContainText("Claude is still signed in as auditor.personal@example.com");
    await claude.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(claude).toContainText("Restarts on dev@acme.example when the current turn ends.");
    await expect(claude.getByRole("button", { name: "Restart", exact: true })).toHaveCount(0);
    await expect(pane(page, IDS.working)).toBeVisible();

    await expect(codex).toHaveScreenshot(`account-restart-chip-${theme}.png`);
    await expect(claude).toHaveScreenshot(`account-restart-chip-queued-${theme}.png`);
  });

  test(`the status bar prompt restarts every stale pane in ${theme} mode`, async ({ page }) => {
    await openVisualState(page, `account-restart-${theme}`);
    await expect(chip(page, IDS.done)).toBeVisible();
    await page.locator('[data-status-provider="codex"]').click();
    const popover = page.getByRole("dialog", { name: "Codex usage and accounts" });
    const prompt = popover.locator('[data-account-restart-prompt="codex"]');
    await expect(prompt).toContainText("1 Codex session is still on the old account.");
    await expect(prompt).toContainText("Each session restarts when its current turn ends.");
    await expect(popover).toHaveScreenshot(`account-restart-prompt-${theme}.png`);

    await prompt.getByRole("button", { name: "Restart session", exact: true }).click();
    await expect(prompt).toHaveCount(0);
    await expect(pane(page, IDS.done)).toHaveCount(0);
  });
}

test("a resting pane restarts in place and resumes its CLI session", async ({ page }) => {
  await openVisualState(page, "account-restart-dark");
  const codex = chip(page, IDS.done);
  await codex.getByRole("button", { name: "Restart", exact: true }).click();

  // A new session takes the slot of the old pane, with the same CLI session.
  await expect(pane(page, IDS.done)).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? []),
    )
    .toContain("codex-refresh-api-service");
  await expect(page.locator(".terminal-pane")).toHaveCount(3);
  // Only the working Claude pane still runs an old account.
  await expect(page.getByRole("region", { name: "Account switched", exact: true })).toHaveCount(1);
});

test("a failed check keeps the pane on the old account and shows the reason", async ({ page }) => {
  await page.addInitScript(() => {
    (window as Window & { __harnessRestartBlocker?: string }).__harnessRestartBlocker =
      "signedOut";
  });
  await openVisualState(page, "account-restart-dark");
  const codex = chip(page, IDS.done);
  await codex.getByRole("button", { name: "Restart", exact: true }).click();

  await expect(codex.getByRole("alert")).toHaveText(
    "The new account is signed out. Sign in to it, then try again. The session stays on the old account.",
  );
  await expect(codex.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  // Halv never stopped the pane, and never launched a replacement.
  await expect(pane(page, IDS.done)).toBeVisible();
  expect(
    await page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? []),
  ).not.toContain("codex-refresh-api-service");
});

for (const blocked of [true, false]) {
  test(`a restart ${blocked ? "after a failed check" : "on the first try"} leaves no stale session error`, async ({
    page,
  }) => {
    await page.addInitScript((blockFirst) => {
      const harness = window as HarnessWindow;
      if (blockFirst) harness.__harnessRestartBlocker = "signedOut";
      // Like a supervised terminal: the kill drops the PTY, no exit event
      // follows, and any later call for the old id fails as in Rust.
      harness.__harnessSupervisedClose = true;
    }, blocked);
    // The slow launch keeps the old pane on screen while the restart runs.
    await openVisualState(page, "account-restart-dark", "slow=800");
    const codex = chip(page, IDS.done);
    await codex.getByRole("button", { name: "Restart", exact: true }).click();
    if (blocked) {
      await expect(codex.getByRole("alert")).toBeVisible();
      // The user signs in to the new account, then tries again.
      await page.evaluate(() => {
        (window as HarnessWindow).__harnessRestartBlocker = null;
      });
      await codex.getByRole("button", { name: "Try again", exact: true }).click();
    }
    // The old session is stopped, and the new one starts. A layout change
    // in this gap resizes the old pane.
    await expect
      .poll(() =>
        page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? []),
      )
      .toContain("codex-refresh-api-service");
    const resizesBefore = await page.evaluate(
      () => (window as HarnessWindow).__harnessTerminalResizes?.length ?? 0,
    );
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: viewport.width - 160, height: viewport.height - 80 });

    await expect(pane(page, IDS.done)).toHaveCount(0);
    await expect(page.locator(".terminal-pane")).toHaveCount(3);
    // The panel shows no error, and the stopped session got no size.
    await expect(page.locator(".terminal-error")).toHaveCount(0);
    const resizesAfter = await page.evaluate(
      () => (window as HarnessWindow).__harnessTerminalResizes ?? [],
    );
    expect(resizesAfter.length).toBeGreaterThan(resizesBefore);
    expect(resizesAfter.slice(resizesBefore)).not.toContain(IDS.done);
  });
}

for (const supervised of [true, false]) {
  test(`a failed resume after a restart offers Resume and Start fresh${supervised ? " (supervised close)" : ""}`, async ({
    page,
  }) => {
    await page.addInitScript((supervisedClose) => {
      // A supervised close drops the PTY, and no exit event follows.
      (window as HarnessWindow).__harnessSupervisedClose = supervisedClose;
    }, supervised);
    // Every agent launch fails, so the resume after the stop fails.
    await openVisualState(page, "account-restart-dark", "failAgentLaunch=1");
    const codex = chip(page, IDS.done);
    await codex.getByRole("button", { name: "Restart", exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? []),
      )
      .toContain("codex-refresh-api-service");

    // The pane keeps the saved state, and shows its actions at once.
    const card = pane(page, IDS.done).locator(".terminal-exit-card");
    await expect(card).toContainText("Saved terminal");
    await expect(card.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Start fresh", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Close pane", exact: true })).toBeVisible();
    // The status bar counts the same terminals as the backend: the stopped
    // session has no process, also after a close that sends no exit event.
    await expectStatusBarTerminalCount(page);
    // The retry is manual: no automatic resume launches the agent again.
    await page.waitForTimeout(1500);
    await expectStatusBarTerminalCount(page);
    expect(
      await page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? []),
    ).toEqual(["codex-refresh-api-service"]);

    // Start fresh launches the agent again in the same pane, without the
    // old CLI session.
    await page.evaluate(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("failAgentLaunch");
      window.history.replaceState(null, "", url);
    });
    const launchesBefore = await page.evaluate(
      () => (window as HarnessWindow).__harnessTerminalCreateRequests?.length ?? 0,
    );
    await card.getByRole("button", { name: "Start fresh", exact: true }).click();
    await expect(pane(page, IDS.done)).toHaveCount(0);
    await expect(page.locator(".terminal-pane")).toHaveCount(3);
    const launches = await page.evaluate(
      () => (window as HarnessWindow).__harnessTerminalCreateRequests ?? [],
    );
    expect(launches.slice(launchesBefore)).toEqual([null]);
  });
}

test("a timed-out account restart updates the pane and status bar when the process exits", async ({ page }) => {
  await page.addInitScript(() => {
    const harness = window as HarnessWindow;
    harness.__harnessSupervisedClose = true;
    harness.__harnessSupervisedExitDelayMs = 15_000;
  });
  await openVisualState(page, "account-restart-dark");
  await page.clock.install();
  const codex = chip(page, IDS.done);
  const oldTerminal = async () =>
    (await invoke<{ id: string; status: string }[]>(page, "terminal_list"))
      .find((row) => row.id === IDS.done)?.status;
  await codex.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(codex).toContainText("Restarting");
  await page.clock.runFor(11_000);
  await expect(codex.getByRole("alert")).toHaveText("The old session did not stop in time.");
  expect(await oldTerminal()).toBe("running");
  const card = pane(page, IDS.done).locator(".terminal-exit-card");
  await expect(card).toHaveCount(0);
  await expectStatusBarTerminalCount(page);

  // The supervisor records the late exit without sending a terminal event.
  await page.clock.runFor(10_000);
  expect(await oldTerminal()).toBe("exited");
  await expectStatusBarTerminalCount(page);
  await expect(card).toContainText("Saved terminal");
  await expect(card.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? []),
  ).toEqual([]);
});

for (const recovery of ["Resume", "Start fresh"] as const) {
  test(`${recovery} after a failed restart forgets the stopped session`, async ({ page }) => {
    await page.addInitScript(() => {
      (window as HarnessWindow).__harnessSupervisedClose = true;
    });
    await openVisualState(page, "account-restart-dark", "failAgentLaunch=1");
    await chip(page, IDS.done).getByRole("button", { name: "Restart", exact: true }).click();
    const card = pane(page, IDS.done).locator(".terminal-exit-card");
    await expect(card).toContainText("Saved terminal");
    await expectStatusBarTerminalCount(page);

    // The user fixes the cause and recovers the pane from the card.
    await page.evaluate(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("failAgentLaunch");
      window.history.replaceState(null, "", url);
    });
    await card.getByRole("button", { name: recovery, exact: true }).click();
    await expect(pane(page, IDS.done)).toHaveCount(0);
    await expect(page.locator(".terminal-pane")).toHaveCount(3);
    // Resume keeps the CLI session. Start fresh starts a new one.
    expect(
      (await page.evaluate(() => (window as HarnessWindow).__harnessTerminalCreateRequests ?? [])).slice(1),
    ).toEqual([recovery === "Resume" ? "codex-refresh-api-service" : null]);

    // The stopped session goes, as after a restart that worked.
    await expect
      .poll(async () => (await invoke<{ id: string }[]>(page, "terminal_list")).map((row) => row.id))
      .not.toContain(IDS.done);
    await expect
      .poll(async () =>
        (await invoke<{ id: string }[]>(page, "agent_session_list")).map((entry) => entry.id),
      )
      .not.toContain(IDS.done);
    // The count follows the new session.
    await expectStatusBarTerminalCount(page);
    // The status bar no longer asks to restart the stopped session.
    await page.locator('[data-status-provider="codex"]').click();
    const popover = page.getByRole("dialog", { name: "Codex usage and accounts" });
    await expect(popover).toBeVisible();
    await expect(popover.locator('[data-account-restart-prompt="codex"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    // Each close removes one pane. The stopped session never comes back,
    // also after the last pane of the conversation closes.
    for (let open = 3; open > 0; open -= 1) {
      const panes = page.locator(".terminal-pane");
      await expect(panes).toHaveCount(open);
      await panes.last().getByRole("button", { name: /^Close / }).first().click();
      await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
      await expect(panes).toHaveCount(open - 1);
    }
    await page.waitForTimeout(1000);
    await expect(page.locator(".terminal-pane")).toHaveCount(0);
    await expect(page.getByText("was not found")).toHaveCount(0);
  });
}

test("Keep old account leaves the pane alone until the next switch", async ({ page }) => {
  await openVisualState(page, "account-restart-dark");
  const codex = chip(page, IDS.done);
  await codex.getByRole("button", { name: "Keep old account", exact: true }).click();
  await expect(codex).toHaveCount(0);
  await expect(pane(page, IDS.done)).toBeVisible();
  // A focus refresh asks Rust again; the kept pane does not come back.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(chip(page, IDS.done)).toHaveCount(0);
});

test("one click switches through the normal path, and the notice stays away", async ({ page }) => {
  await openVisualState(page, "account-swap-dark");
  const notice = swapNotice(page);
  await notice.getByRole("button", { name: "Switch account", exact: true }).click();
  await expect(notice).toBeHidden();
  const pill = page.locator('[data-status-provider="claude"]');
  await expect(pill).toHaveAttribute("title", "Claude · auditor.personal@example.com");
  await expect(pill).toContainText("8% used");
  await expect(notice).toBeHidden();
});

test("Later hides the notice, and the setting keeps it off", async ({ page }) => {
  await openVisualState(page, "account-swap-dark");
  const notice = swapNotice(page);
  await notice.getByRole("button", { name: "Later", exact: true }).click();
  await expect(notice).toBeHidden();

  await page.addInitScript(() => {
    window.localStorage.setItem("halv.account-swap-notice.v1", "off");
  });
  await openVisualState(page, "account-swap-dark");
  await waitForClaudeUsage(page);
  await expect(page.locator('[data-status-provider="claude"]')).toContainText("92% used");
  await expect(swapNotice(page)).toHaveCount(0);
});

// Automatic rotation of Claude accounts (ADR 0017). The setting is off by
// default; these tests turn it on in the localStorage of the viewer.
const ROTATION_KEY = "halv.account-auto-rotation.v1";

async function turnOnRotation(
  page: Page,
  settings: { startPercent: number; latestPercent: number } = {
    startPercent: 92,
    latestPercent: 99,
  },
) {
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, value),
    { key: ROTATION_KEY, value: JSON.stringify({ enabled: true, ...settings }) },
  );
}

function rotationCard(page: Page) {
  return page.getByRole("region", { name: "Automatic account switch", exact: true });
}

for (const theme of ["dark", "light"] as const) {
  test(`automatic rotation switches Claude and says so in ${theme} mode`, async ({ page }) => {
    await turnOnRotation(page);
    await openVisualState(page, `account-swap-${theme}`);
    const card = rotationCard(page);
    await expect(card).toContainText("Switched Claude to auditor.personal@example.com");
    await expect(card).toContainText("dev@acme.example reached 92% of its limit.");
    await expect(card.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
    const pill = page.locator('[data-status-provider="claude"]');
    await expect(pill).toHaveAttribute("title", "Claude · auditor.personal@example.com");
    await expect(pill).toContainText("8% used");
    // The rotation replaces the assisted card.
    await expect(swapNotice(page)).toHaveCount(0);
    // The card never takes the focus.
    expect(await card.evaluate((element) => element.contains(document.activeElement))).toBe(false);

    const box = (await card.boundingBox())!;
    const bar = (await page.getByRole("region", { name: "Status bar", exact: true }).boundingBox())!;
    expect(box.x).toBe(12);
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y - 12);
    await expect(card).toHaveScreenshot(`account-auto-rotation-${theme}.png`);
  });

  test(`the rotation settings show two percents in ${theme} mode`, async ({ page }) => {
    await page.goto(`/ux-audit.html?state=marketing-app-${theme}`);
    await page.getByLabel("Workspace and application menu", { exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("button", { name: /^AI connections/ }).click();
    const group = dialog.locator("[data-account-switch-settings]");
    const toggle = group.getByRole("checkbox", { name: /^Rotate Claude accounts automatically/ });
    await expect(toggle).not.toBeChecked();
    await expect(group.getByRole("spinbutton")).toHaveCount(0);

    await toggle.check();
    const start = group.getByRole("spinbutton", { name: "Start at", exact: true });
    const latest = group.getByRole("spinbutton", { name: "Switch by", exact: true });
    await expect(start).toHaveValue("92");
    await expect(latest).toHaveValue("99");
    await expect(group).toContainText(
      "Between 92% and 99% of a limit, Halv switches to the Claude account with the most room. It waits for a pause between turns until 99%.",
    );
    // The screenshot shows the resting controls, without hover or focus.
    await toggle.blur();
    await page.mouse.move(0, 0);
    await expect(group).toHaveScreenshot(`account-rotation-settings-${theme}.png`);
  });
}

test("the rotation settings clamp bad input and persist", async ({ page }) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  const group = dialog.locator("[data-account-switch-settings]");
  await group.getByRole("checkbox", { name: /^Rotate Claude accounts automatically/ }).check();
  const start = group.getByRole("spinbutton", { name: "Start at", exact: true });
  const latest = group.getByRole("spinbutton", { name: "Switch by", exact: true });

  await start.fill("30");
  await start.press("Enter");
  await expect(start).toHaveValue("50");
  await latest.fill("140");
  await latest.blur();
  await expect(latest).toHaveValue("100");
  // An empty field keeps the stored value.
  await latest.fill("");
  await latest.press("Enter");
  await expect(latest).toHaveValue("100");
  // The latest percent never goes below the start percent.
  await start.fill("97");
  await start.press("Enter");
  await latest.fill("90");
  await latest.press("Enter");
  await expect(latest).toHaveValue("97");
  expect(
    JSON.parse((await page.evaluate((key) => window.localStorage.getItem(key), ROTATION_KEY))!),
  ).toEqual({ enabled: true, startPercent: 97, latestPercent: 97 });

  await group.getByRole("checkbox", { name: /^Rotate Claude accounts automatically/ }).uncheck();
  await expect(group.getByRole("spinbutton")).toHaveCount(0);
  expect(
    JSON.parse((await page.evaluate((key) => window.localStorage.getItem(key), ROTATION_KEY))!),
  ).toEqual({ enabled: false, startPercent: 97, latestPercent: 97 });
});

test("below the start percent, nothing rotates and the assisted card stays away", async ({ page }) => {
  await turnOnRotation(page, { startPercent: 95, latestPercent: 99 });
  await openVisualState(page, "account-swap-dark");
  await waitForClaudeUsage(page);
  const pill = page.locator('[data-status-provider="claude"]');
  await expect(pill).toContainText("92% used");
  // Leave time for a rotation or an assisted notice to appear.
  await page.waitForTimeout(1_000);
  await expect(pill).toHaveAttribute("title", "Claude · dev@acme.example");
  await expect(rotationCard(page)).toHaveCount(0);
  await expect(swapNotice(page)).toHaveCount(0);
});

test("rotation can move through native accounts with no inactive usage samples", async ({ page }) => {
  await turnOnRotation(page, { startPercent: 50, latestPercent: 99 });
  await openVisualState(page, "account-swap-dark");
  // After the first switch, the native 64% weekly sample triggers another rotation.
  await expect(rotationCard(page)).toContainText("Switched Claude to research@lab.example");
  await expect(rotationCard(page)).toContainText("auditor.personal@example.com reached 64% of its limit.");
  await expect(swapNotice(page)).toHaveCount(0);
});

test("the rotation waits for the Claude turns to end", async ({ page }) => {
  await turnOnRotation(page);
  await openVisualState(page, "account-rotation-busy-dark");
  await waitForClaudeUsage(page);
  const pill = page.locator('[data-status-provider="claude"]');
  await expect(pill).toContainText("92% used");
  // One Claude pane works, and one waits for an approval.
  await page.waitForTimeout(1_000);
  await expect(rotationCard(page)).toHaveCount(0);
  await expect(pill).toHaveAttribute("title", "Claude · dev@acme.example");

  const rest = (sessionId: string, turnSeq: number) =>
    page.evaluate(
      async ({ entry }) => {
        // @ts-expect-error Served by the harness dev server.
        const { emitHarnessEvent } = await import("/src/harness/mock-ipc.ts");
        await emitHarnessEvent("agent-status", entry);
      },
      {
        entry: {
          sessionId,
          status: "done",
          updatedAt: Date.parse("2026-08-13T15:00:00.000Z"),
          unread: true,
          waitSeq: 0,
          turnSeq,
          source: "presence",
        },
      },
    );
  await rest(IDS.working, 3);
  await page.waitForTimeout(500);
  // The approval pane is still busy.
  await expect(rotationCard(page)).toHaveCount(0);
  await rest(IDS.approval, 4);
  await expect(rotationCard(page)).toContainText(
    "Switched Claude to auditor.personal@example.com",
  );
  await expect(pill).toHaveAttribute("title", "Claude · auditor.personal@example.com");
});

for (const command of ["agent_session_list", "agent_status_snapshot"] as const) {
  test(`rotation waits for the initial ${command} read`, async ({ page }) => {
    await page.route(/\/src\/harness\/mock-ipc\.ts(?:\?|$)/, async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const handler = `${command}: routeFixtureCommand("${command}")`;
      expect(body).toContain(handler);
      await route.fulfill({
        response,
        body: body.replace(handler, `${command}: async (transport, args) => {
          if (!document.documentElement.dataset.rotationReadHeld) {
            document.documentElement.dataset.rotationReadHeld = "true";
            await new Promise(resolve => window.addEventListener("release-rotation-read", resolve, { once: true }));
          }
          return transport.routeCommand("${command}", args);
        }`),
      });
    });
    await turnOnRotation(page);
    // The visual-ready marker waits for status hydration too.
    await page.clock.setFixedTime(new Date(FIXED_VISUAL_NOW));
    await page.goto("/ux-audit.html?state=account-rotation-busy-dark", {
      waitUntil: "domcontentloaded",
    });
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-rotation-read-held", "true");
    await waitForClaudeUsage(page);
    const pill = page.locator('[data-status-provider="claude"]');
    await expect(pill).toContainText("92% used");
    await expect(rotationCard(page)).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("release-rotation-read")));
    await expect(root).toHaveAttribute("data-visual-ready", "account-rotation-busy-dark");
    await expect(pill).toHaveAttribute("title", "Claude · dev@acme.example");
  });
}

test("at the latest percent, the rotation does not wait for busy panes", async ({ page }) => {
  await turnOnRotation(page, { startPercent: 90, latestPercent: 92 });
  await openVisualState(page, "account-rotation-busy-dark");
  await expect(rotationCard(page)).toContainText(
    "Switched Claude to auditor.personal@example.com",
  );
  // Escape closes the card when the focus is in it.
  await rotationCard(page).getByRole("button", { name: "Dismiss", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(rotationCard(page)).toHaveCount(0);
});

async function openConnections(page: Page, state: string) {
  await page.goto(`/ux-audit.html?state=${state}`);
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  return dialog;
}

test("the connect gate signs in to a retained wallet account", async ({ page }) => {
  await page.goto("/ux-audit.html?state=wallet-legacy-gate");
  await expect(page.getByRole("heading", { name: "Bring the account you already use." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in as ops@acme.example" })).toBeEnabled();
  await page.getByRole("button", { name: "Sign in as research@lab.example" }).click();
  const signIn = page.getByRole("region", { name: "Add Claude account" });
  await expect(signIn).toContainText("In the terminal, sign in to Claude as research@lab.example.");
  await signIn.getByRole("button", { name: "Save account" }).click();
  await expect(page.getByText("One account connected. You're ready.")).toBeVisible();
  await page.getByRole("button", { name: /^Choose my first task/ }).click();
  await page.locator('[data-status-provider="claude"]').click();
  const claude = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await expect(claude.getByRole("button", { name: /^research@lab\.example active/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "I'll start with my own question", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Response options: Opus 5\.5/ })).toBeVisible();
});

test("adds Claude and Codex accounts with native sign-in", async ({ page }) => {
  const dialog = await openConnections(page, "status-bar-wallet");
  for (const [provider, group] of [["Claude", "Claude accounts"], ["Codex", "Codex accounts"]] as const) {
    const accounts = dialog.getByRole("group", { name: group });
    const before = await accounts.getByRole("radio").count();
    await dialog.getByRole("region", { name: provider === "Claude" ? "Claude Code" : "Codex", exact: true })
      .getByRole("button", { name: "Add account" }).click();
    const add = dialog.getByRole("region", { name: `Add ${provider} account` });
    await expect(add).toContainText(`Sign in to the new ${provider} account in the terminal.`);
    await add.getByRole("button", { name: "Save account" }).click();
    await expect(add).toHaveCount(0);
    await expect(accounts.getByRole("radio")).toHaveCount(before + 1);
  }
});

test("a wallet row shows its full text in a tooltip, and its sign-in link is a 24 px target", async ({ page }) => {
  const dialog = await openConnections(page, "wallet-legacy");
  const claude = dialog.getByRole("group", { name: "Claude accounts" });
  // The row truncates a long email and reason. The tooltip has all of it.
  await expect(claude.getByText("research@lab.example")).toHaveAttribute("title", "research@lab.example");
  const reason = "Sign in to this account in Halv";
  await expect(claude.getByText(reason)).toHaveAttribute("title", reason);
  const signIn = claude.getByRole("button", { name: "Sign in as research@lab.example" });
  await expect(signIn).toHaveText("Sign in to account");
  const box = (await signIn.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(24);
  expect(box.width).toBeGreaterThanOrEqual(24);
  // The taller link does not make the row taller than a row without it.
  const row = (locator: ReturnType<typeof claude.getByText>) => locator.locator("xpath=ancestor::div[1]");
  const withLink = (await row(claude.getByText("research@lab.example")).boundingBox())!;
  const plain = (await row(claude.getByText("dev@acme.example")).boundingBox())!;
  expect(withLink.height).toBe(plain.height);

  // A sign-in keeps the account in its place in the list.
  const emails = () => claude.locator("label span.text-xs").allTextContents();
  const before = await emails();
  await signIn.click();
  await dialog.getByRole("button", { name: "Save account" }).click();
  await expect(signIn).toHaveCount(0);
  expect(await emails()).toEqual(before);
});

// A connected agent shows in the composer without a window focus. The
// profile has ChatGPT only: Claude Code has no login and no wallet account.
async function openChatWithoutClaude(page: Page) {
  await page.goto("/ux-audit.html?state=chat-chatgpt-only");
  // A cold dev server can take a while to serve the first page.
  await expect(responseOptions(page)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /^Audit agent refactor/ }).first().click();
  await expect(responseOptions(page)).toBeVisible();
  expect(await claudeModelsInComposer(page)).toBe(false);
  return (await responseOptions(page).getAttribute("aria-label"))!;
}

// The wallet has a Claude account that needs a sign-in in Halv.
async function openChatWithLegacyAccount(page: Page) {
  await page.goto("/ux-audit.html?state=wallet-legacy");
  // A cold dev server can take a while to serve the first page.
  await expect(responseOptions(page)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /^Audit agent refactor/ }).first().click();
  await expect(responseOptions(page)).toBeVisible();
  return (await responseOptions(page).getAttribute("aria-label"))!;
}

async function openConnectionsFromChat(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  return dialog;
}

async function closeSettings(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
}

// The native wallet sign-ins, through IPC only. Rust tells the frontend
// with the wallet-changed event, so no button handler reloads the models.
const walletSignIns = {
  "Add account": undefined,
  "a sign-in to a listed account": "native-claude-research",
} as const;
type WalletSignInKind = keyof typeof walletSignIns;

async function signInThroughWallet(page: Page, kind: WalletSignInKind) {
  const { pendingId } = await invoke<{ pendingId: string }>(page, "wallet_add_launch", { provider: "claude" });
  await invoke(page, "wallet_add_finish", {
    provider: "claude",
    pendingId,
    targetAccountId: walletSignIns[kind] ?? null,
  });
}

test("Add account of the first Claude account adds the Claude models, and the open chat keeps its model", async ({ page }) => {
  const model = await openChatWithoutClaude(page);
  const watch = await watchModelReads(page);
  const dialog = await openConnectionsFromChat(page);
  const claude = dialog.getByRole("region", { name: "Claude Code", exact: true });
  await claude.getByRole("button", { name: "Add account", exact: true }).click();
  const add = dialog.getByRole("region", { name: "Add Claude account" });
  await add.getByRole("button", { name: "Save account" }).click();
  await expect(add).toHaveCount(0);
  await closeSettings(page);

  // Back to the chat, with no window change.
  await expect.poll(() => claudeModelsInComposer(page)).toBe(true);
  await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
  expect(await watch.focusEvents()).toBe(0);

  // A switch of the active account does not reload the models, and does
  // not change the model.
  const reads = await watch.modelReads();
  const again = await openConnectionsFromChat(page);
  const systemDefault = again
    .getByRole("group", { name: "Claude accounts" })
    .getByRole("radio", { name: /^System default/ });
  await systemDefault.check();
  await expect(systemDefault).toBeChecked();
  await closeSettings(page);
  await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
  expect(await watch.modelReads()).toBe(reads);
  expect(await watch.focusEvents()).toBe(0);
});

// The status bar starts the sign-in to a listed account in Settings.
test("a status bar sign-in to a listed account reloads the models, and the open chat keeps its model", async ({ page }) => {
  const model = await openChatWithLegacyAccount(page);
  const watch = await watchModelReads(page);
  await page.locator('[data-status-provider="claude"]').click();
  const popover = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await popover.getByRole("button", { name: "Sign in as research@lab.example" }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const signIn = settings.getByRole("region", { name: "Add Claude account" });
  await expect(signIn).toContainText("In the terminal, sign in to Claude as research@lab.example.");
  await signIn.getByRole("button", { name: "Save account" }).click();
  await expect(signIn).toHaveCount(0);
  await closeSettings(page);

  await expect.poll(() => watch.modelReads()).toBeGreaterThan(0);
  await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
  expect(await watch.focusEvents()).toBe(0);
});

// A sign-in that only sends wallet-changed reloads the models. A model
// that the user chose for the draft stays.
for (const kind of Object.keys(walletSignIns) as WalletSignInKind[]) {
  test(`${kind} that only sends wallet-changed reloads the models, and a chosen draft model stays`, async ({ page }) => {
    if (kind === "Add account") await openChatWithoutClaude(page);
    else await openChatWithLegacyAccount(page);
    await page.getByRole("button", { name: /^(New chat|New task)$/, exact: true }).first().click();
    // The user chooses a model for the draft.
    await responseOptions(page).focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("dialog", { name: "Response options", exact: true });
    await menu.locator("select").first().selectOption("gpt-5.6-luna");
    await page.keyboard.press("Escape");
    await expect(responseOptions(page)).toHaveAttribute("aria-label", /^Response options: gpt-5\.6-luna/);
    const model = (await responseOptions(page).getAttribute("aria-label"))!;
    const watch = await watchModelReads(page);

    await signInThroughWallet(page, kind);

    await expect.poll(() => watch.modelReads()).toBeGreaterThan(0);
    await expect.poll(() => claudeModelsInComposer(page)).toBe(true);
    await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
    expect(await watch.focusEvents()).toBe(0);
    const groups = await composerModelGroups(page);
    expect(groups.find((group) => group.label === "Claude")?.models.length).toBeGreaterThan(0);
  });
}

// A switch is the first wallet change after the start: the wallet already
// had accounts when it loaded. The switch refreshes the lanes only.
test("a switch of the active account refreshes the lanes, not the models, and keeps the model", async ({ page }) => {
  await page.goto("/ux-audit.html?state=status-bar-wallet");
  const claude = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await expect(claude.getByRole("button", { name: /^dev@acme\.example active/ })).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Escape");
  await expect(claude).toBeHidden();
  await page.getByRole("button", { name: /^Audit agent refactor/ }).first().click();
  await expect(responseOptions(page)).toBeVisible();
  const model = (await responseOptions(page).getAttribute("aria-label"))!;
  const watch = await watchModelReads(page);

  await page.locator('[data-status-provider="claude"]').click();
  await claude.getByRole("button", { name: /^auditor\.personal@example\.com/ }).click();
  await expect(
    claude.getByRole("button", { name: /^auditor\.personal@example\.com active/ }),
  ).toBeVisible();
  await expect.poll(() => watch.laneReads()).toBeGreaterThan(0);
  expect(await watch.modelReads()).toBe(0);
  await page.keyboard.press("Escape");
  await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
  expect(await watch.focusEvents()).toBe(0);
});

// The read that a wallet sign-in starts can end after a newer read of the
// lanes: the switch of an active account, or a window focus. Only the read
// that started last may write the lanes, the probe and the profiles. The
// held read gives an older state, so a write from it shows.
for (const kind of Object.keys(walletSignIns) as WalletSignInKind[]) {
  for (const newer of ["an account switch", "a window focus"] as const) {
    test(`a read of ${kind} that ends after ${newer} does not bring back older lanes, probe or profiles`, async ({ page }) => {
      // With Ghostty as the choice, the menu title shows the Ghostty probe.
      await page.addInitScript(() => localStorage.setItem("halv.agent-terminal-app", "ghostty"));
      const model = kind === "Add account"
        ? await openChatWithoutClaude(page)
        : await openChatWithLegacyAccount(page);
      const ghostty = await continueInTerminalTitle(page);
      expect(ghostty).toContain("Ghostty");
      const watch = await watchModelReads(page);
      const read = await holdNextAgentAccountsRead(page);

      await signInThroughWallet(page, kind);
      await expect.poll(() => read.held()).toBe(3);

      if (newer === "an account switch") {
        const lanes = await watch.laneReads();
        await invoke(page, "wallet_select", { provider: "claude", accountId: null });
        await expect.poll(() => watch.laneReads()).toBeGreaterThan(lanes);
      } else {
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        // The focus read has the models too.
        await expect.poll(() => claudeModelsInComposer(page)).toBe(true);
      }
      // The newer read wrote its state.
      await expect.poll(() => claudeLaneSignedIn(page)).toBe(true);

      await read.release();
      // Let the held read end, and any read after it.
      await page.evaluate(() => new Promise((resolve) => window.setTimeout(resolve, 500)));

      expect(await claudeLaneSignedIn(page)).toBe(true);
      expect(await continueInTerminalTitle(page)).toBe(ghostty);
      const profiles = await composerCredentialProfiles(page);
      expect(profiles).toContain("API work key");
      expect(profiles).not.toContain("Stale work key");
      // The models of the sign-in still arrive, and agree with the lanes.
      await expect.poll(() => claudeModelsInComposer(page)).toBe(true);
      await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
      expect(await watch.focusEvents()).toBe(newer === "a window focus" ? 1 : 0);
    });
  }
}
