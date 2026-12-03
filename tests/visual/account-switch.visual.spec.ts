import { expect, test, type Page } from "@playwright/test";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { openVisualState } from "./capture";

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
  test(`the swap notice offers the account with the most room in ${theme} mode`, async ({ page }) => {
    await openVisualState(page, `account-swap-${theme}`);
    const notice = swapNotice(page);
    await expect(notice).toContainText("Claude usage is at 92%");
    await expect(notice).toContainText("dev@acme.example · resets in 41m");
    // research@ is at 92 % too, so personal@ (64 % at most) has the most room.
    await expect(notice).toContainText(
      "Switch to auditor.personal@example.com? It has used 64% of its limits.",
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
  // Give a rotation or a card the time that a switch takes in Orca mode.
  await page.waitForTimeout(1_000);
  await expect(pill).toHaveAttribute("title", "Claude · dev@acme.example");
  await expect(rotationCard(page)).toHaveCount(0);
  await expect(swapNotice(page)).toHaveCount(0);
});

test("without a target below the start percent, the assisted card is the fallback", async ({ page }) => {
  // personal@ is at 64 % and research@ at 92 %: none is below 50 %.
  await turnOnRotation(page, { startPercent: 50, latestPercent: 99 });
  await openVisualState(page, "account-swap-dark");
  const notice = swapNotice(page);
  await expect(notice).toContainText("Claude usage is at 92%");
  await expect(notice).toContainText(
    "Switch to auditor.personal@example.com? It has used 64% of its limits.",
  );
  await expect(rotationCard(page)).toHaveCount(0);
  await expect(page.locator('[data-status-provider="claude"]')).toHaveAttribute(
    "title",
    "Claude · dev@acme.example",
  );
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

test("the account owner switch moves the accounts from Orca to Halv and back", async ({ page }) => {
  const dialog = await openConnections(page, "status-bar-orca");
  const owner = dialog.locator("[data-accounts-owner-setting]");
  const toggle = owner.getByRole("checkbox", { name: /^Manage accounts in Halv only/ });
  // Orca owns the accounts only after an explicit `orca` choice.
  await expect(toggle).not.toBeChecked();
  await expect(owner).toContainText("Halv stops syncing accounts with Orca.");
  await expect(dialog.getByText("Synced with Orca").first()).toBeVisible();
  const importar = owner.getByRole("button", { name: "Import accounts from Orca" });
  await expect(importar).toHaveCount(0);

  // The change applies at once, without a restart.
  await toggle.check();
  await expect(toggle).toBeChecked();
  await expect(dialog.getByText("Synced with Orca")).toHaveCount(0);
  await expect(importar).toBeVisible();

  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await expect(dialog.getByText("Synced with Orca").first()).toBeVisible();
});

test("without Orca and without a choice, the account owner switch stays away", async ({ page }) => {
  const dialog = await openConnections(page, "marketing-app-dark");
  await expect(dialog.getByRole("checkbox", { name: /^Rotate Claude accounts automatically/ })).toBeVisible();
  await expect(dialog.locator("[data-accounts-owner-setting]")).toHaveCount(0);
});


test("a failed Orca import at startup says why and offers Import from Orca", async ({ page }) => {
  const dialog = await openConnections(page, "orca-import-failed");
  const failure = dialog.locator("[data-orca-import-failure]");
  await expect(failure).toContainText("Halv could not import your Orca accounts.");
  await expect(failure).toContainText("Halv could not read Orca's accounts. Quit Orca, then try again.");
  // Halv owns the accounts by default, also with Orca on the computer.
  await expect(dialog.getByText("Synced with Orca")).toHaveCount(0);
  await expect(dialog.getByRole("checkbox", { name: /^Manage accounts in Halv only/ })).toBeChecked();

  await failure.getByRole("button", { name: "Import from Orca" }).click();
  await expect(failure).toHaveCount(0);
  const claude = dialog.getByRole("group", { name: "Claude accounts" });
  const codex = dialog.getByRole("group", { name: "Codex accounts" });
  await expect(claude.getByText("dev@acme.example")).toBeVisible();
  await expect(codex.getByText("ops@acme.example")).toBeVisible();
});

test("a failed Orca import at startup shows in the status bar switcher", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=orca-import-failed");
  for (const provider of ["claude", "codex"] as const) {
    const name = provider === "claude" ? "Claude" : "Codex";
    await page.locator(`[data-status-provider="${provider}"]`).click();
    const popover = page.getByRole("dialog", { name: `${name} usage and accounts` });
    const failure = popover.locator("[data-orca-import-failure]");
    await expect(failure).toContainText("Halv could not import your Orca accounts.");
    await expect(failure).toContainText("Halv could not read Orca's accounts. Quit Orca, then try again.");
    await expect(failure.getByRole("button", { name: "Import from Orca", exact: true })).toBeEnabled();
    await expect(popover).not.toContainText("Synced with Orca");
    await popover.screenshot({ path: testInfo.outputPath(`orca-import-failed-${provider}.png`) });
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
  }

  await page.locator('[data-status-provider="claude"]').click();
  const claude = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await claude.locator("[data-orca-import-failure]").getByRole("button", { name: "Import from Orca" }).click();
  await expect(claude.locator("[data-orca-import-failure]")).toHaveCount(0);
  await expect(claude.getByRole("group", { name: "Claude accounts" })).toContainText("dev@acme.example");
  // As at startup, the import keeps the account that Orca had active.
  await expect(claude.getByRole("button", { name: /^dev@acme\.example active/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // The import fills both lists, so the Codex switcher has no failure left.
  await page.locator('[data-status-provider="codex"]').click();
  const codex = page.getByRole("dialog", { name: "Codex usage and accounts" });
  await expect(codex.getByRole("group", { name: "Codex accounts" })).toContainText("ops@acme.example");
  await expect(codex.locator("[data-orca-import-failure]")).toHaveCount(0);
});

test("a failed Orca import with no connection shows on the connect gate, not the welcome screen", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=orca-import-failed-gate");
  // The user had accounts in Orca, so Halv does not greet a new user.
  await expect(page.getByRole("heading", { name: "Bring the account you already use." })).toBeVisible();
  await expect(page.getByText("More getting it done.", { exact: true })).toHaveCount(0);
  const failure = page.locator("[data-orca-import-failure]");
  await expect(failure).toContainText("Halv could not import your Orca accounts.");
  await expect(failure).toContainText("Halv could not read Orca's accounts. Quit Orca, then try again.");
  await page.screenshot({ path: testInfo.outputPath("orca-import-failed-gate.png") });

  await failure.getByRole("button", { name: "Import from Orca", exact: true }).click();
  await expect(failure).toHaveCount(0);
  // The import keeps Orca's active Claude account, so Claude is connected
  // and the gate lets the user go on without a new sign-in.
  await expect(page.getByText("One account connected. You're ready.")).toBeVisible();
  await page.getByRole("button", { name: /^Choose my first task/ }).click();
  await page.locator('[data-status-provider="claude"]').click();
  const claude = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await expect(claude.getByRole("button", { name: /^dev@acme\.example active/ })).toBeVisible();
});

test("the status bar shows a failed Orca import also for a provider without a pill", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=orca-import-failed");
  const failureChip = page.locator("[data-orca-import-failure-chip]");
  await expect(failureChip).toHaveText(/Orca import failed/);
  await page.getByRole("region", { name: "Status bar" }).screenshot({ path: testInfo.outputPath("orca-import-failed-status-bar.png") });
  await expect(failureChip).toHaveAttribute("title", "Halv could not read Orca's accounts. Quit Orca, then try again.");
  await failureChip.click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const failure = dialog.locator("[data-orca-import-failure]");
  await expect(failure).toContainText("Halv could not import your Orca accounts.");
  await failure.getByRole("button", { name: "Import from Orca" }).click();
  await expect(failure).toHaveCount(0);
  await expect(failureChip).toHaveCount(0);
});

test("Halv mode adds Claude and Codex accounts with its own sign-in", async ({ page }) => {
  const dialog = await openConnections(page, "orca-import-failed");
  await expect(dialog.getByText("Synced with Orca")).toHaveCount(0);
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
  // No add goes through Orca.
  await expect(dialog.getByText(/Orca now adds Claude accounts|could not (find|reach) (the )?Orca/)).toHaveCount(0);
});

test("importa as pastas do Orca e pede login para o Claude legado", async ({ page }) => {
  const dialog = await openConnections(page, "orca-import");
  const importar = dialog.getByRole("button", { name: "Import accounts from Orca" });
  await importar.click();
  await expect(dialog.getByText("Linked: 3 · Need sign-in: 1 · Unchanged: 0")).toBeVisible();
  const claude = dialog.getByRole("group", { name: "Claude accounts" });
  const codex = dialog.getByRole("group", { name: "Codex accounts" });
  await expect(claude.getByText("dev@acme.example")).toBeVisible();
  await expect(codex.getByText("ops@acme.example")).toBeVisible();
  await expect(claude.getByRole("button", { name: "Sign in as research@lab.example" })).toBeVisible();
  await importar.click();
  await expect(dialog.getByText("Linked: 0 · Need sign-in: 0 · Unchanged: 4")).toBeVisible();
  await expect(claude.getByText("research@lab.example")).toHaveCount(1);
});

test("a wallet row shows its full text in a tooltip, and its sign-in link is a 24 px target", async ({ page }) => {
  const dialog = await openConnections(page, "orca-import");
  await dialog.getByRole("button", { name: "Import accounts from Orca" }).click();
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
