import { expect, test, type Locator, type Page } from "@playwright/test";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { openVisualState } from "./capture";
import { skipFixtureAdoption, strip } from "./workspaceTabsProbe";

// An upgrade from 1.0.6 with the wallet of the Rust fixture
// `wallet-1.0.6.json`: the active Claude account used an Orca folder, so it
// must sign in again in Halv. Claude stays visible with the sign-in as its
// action: a notice, the status bar pill, the "+" menu and the gate.

const TABS_QUERY = "flags=projectTree,workspaceTabs,shellTabs&sidebar=projects&ghostty=off";
const VIEWPORTS = [
  { width: 1200, height: 800 },
  { width: 900, height: 640 },
] as const;

// Full-window captures for the review, outside the baselines.
const EVIDENCE_DIR = process.env.HALV_EVIDENCE_DIR ?? "test-results/wallet-reconnect";

async function evidence(page: Page, name: string) {
  const { width, height } = page.viewportSize()!;
  await page.screenshot({ path: `${EVIDENCE_DIR}/${name}-${width}x${height}.png` });
}

function notice(page: Page) {
  return page.getByRole("region", { name: "Sign in to Claude again", exact: true });
}

// True when the element gets the pointer at its left, center and right,
// so no other layer covers it.
async function hitsSelf(locator: Locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const y = box.top + box.height / 2;
    return [0.1, 0.5, 0.9].every((ratio) => {
      const hit = document.elementFromPoint(box.left + box.width * ratio, y);
      return hit !== null && element.contains(hit);
    });
  });
}

async function setLocale(page: Page, locale: string) {
  // The harness opens in English, then switches the locale.
  await page.evaluate(async (next) => {
    const runtime = await import("/src/i18n/runtime.tsx");
    runtime.setActiveLocale(next);
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, locale);
}

async function openActiveLegacy(page: Page, theme: "dark" | "light") {
  await skipFixtureAdoption(page);
  // The user passed the connect gate in 1.0.6 with some providers connected.
  await page.addInitScript(() => window.localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, `wallet-106-active-legacy-${theme}`, TABS_QUERY);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}

async function finishSignIn(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const signIn = dialog.getByRole("region", { name: "Add Claude account" });
  await expect(signIn).toContainText("In the terminal, sign in to Claude as legacy@example.com.");
  await signIn.getByRole("button", { name: "Save account" }).click();
  await expect(signIn).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

for (const theme of ["dark", "light"] as const) {
  for (const viewport of VIEWPORTS) {
    const size = `${viewport.width}x${viewport.height}`;

    test(`the active legacy Claude account shows a notice, a pill and a New tab entry (${theme}, ${size})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openActiveLegacy(page, theme);

      const card = notice(page);
      await expect(card).toBeVisible();
      await expect(card).toContainText("Sign in to Claude again as legacy@example.com");
      await expect(card).toContainText("Halv no longer uses Orca's account folders.");
      const button = card.getByRole("button", { name: "Sign in to Claude", exact: true });
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(24);
      // The Codex account is native and active, so Codex has no notice.
      await expect(page.locator("[data-wallet-reconnect]")).toHaveCount(1);
      // The notice stays inside the window.
      const cardBox = (await card.boundingBox())!;
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(viewport.width);
      // The first launch shows the Pro mode coach mark over the end of the
      // notice. The notice button stays reachable under it.
      const hint = page.locator(".agent-session-pro-hint");
      await expect(hint).toBeVisible();
      expect(await hitsSelf(button)).toBe(true);
      await evidence(page, `active-legacy-coach-mark-${theme}`);
      // The baseline shows the notice alone, as after a dismiss.
      await hint.getByRole("button", { name: "Dismiss Agent terminals hint" }).click();
      await expect(hint).toHaveCount(0);
      expect(await hitsSelf(card.locator("p").last())).toBe(true);
      if (viewport.width === 1200) await expect(card).toHaveScreenshot(`wallet-reconnect-notice-${theme}.png`);

      // The Claude pill stays, and says what to do.
      const pill = page.locator('[data-status-provider="claude"]');
      await expect(pill).toContainText("Sign in again");
      await expect(pill).toHaveAttribute("aria-label", "Claude usage: Sign in to this account in Halv");
      await evidence(page, `active-legacy-${theme}`);
      await pill.click();
      const popover = page.getByRole("dialog", { name: "Claude usage and accounts" });
      await expect(popover.locator("[data-status-popover-sign-in]")).toContainText(
        "Sign in to legacy@example.com again in Halv to use this account.",
      );
      await expect(popover.getByRole("button", { name: "Sign in as legacy@example.com" })).toBeEnabled();
      await evidence(page, `active-legacy-popover-${theme}`);
      await page.keyboard.press("Escape");

      // New tab lists Claude Code with the sign-in.
      await strip(page).getByRole("button", { name: "New tab" }).click();
      const menu = page.getByRole("menu", { name: "New tab" });
      const item = menu.getByRole("menuitem", { name: "Claude Code: sign in again" });
      await expect(item).toBeVisible();
      await expect(item).toContainText("Sign in again");
      await expect(menu.getByRole("menuitem", { name: "No agents ready" })).toHaveCount(0);
      if (viewport.width === 1200) await expect(menu).toHaveScreenshot(`wallet-reconnect-new-tab-${theme}.png`);
      await evidence(page, `active-legacy-new-tab-${theme}`);
    });
  }
}

test("the notice opens the targeted sign-in, and the sign-in brings Claude back", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[0]);
  await openActiveLegacy(page, "dark");
  await notice(page).getByRole("button", { name: "Sign in to Claude", exact: true }).click();
  await finishSignIn(page);

  await expect(page.locator("[data-wallet-reconnect]")).toHaveCount(0);
  const pill = page.locator('[data-status-provider="claude"]');
  await expect(pill).not.toContainText("Sign in again");
  await strip(page).getByRole("button", { name: "New tab" }).click();
  const menu = page.getByRole("menu", { name: "New tab" });
  await expect(menu.getByRole("menuitem", { name: "Claude Code: sign in again" })).toHaveCount(0);
  await expect(menu.locator('[data-agent-sign-in]')).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: /Claude Code/ })).toBeVisible();
  // The sign-in kept the account id, and the account stays active.
  const claude = await page.evaluate(async () => {
    const { walletStore } = await import("/src/accountWallet.ts");
    return walletStore.getSnapshot().state.claude;
  });
  expect(claude.activeId).toBe("legacy-claude");
  expect(claude.accounts.map((account: { id: string }) => account.id)).toEqual(["legacy-claude"]);
});

test("the New tab entry and the status bar row open the same targeted sign-in", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[1]);
  await openActiveLegacy(page, "light");
  await strip(page).getByRole("button", { name: "New tab" }).click();
  await page.getByRole("menu", { name: "New tab" })
    .getByRole("menuitem", { name: "Claude Code: sign in again" }).click();
  await finishSignIn(page);
  await expect(page.locator("[data-wallet-reconnect]")).toHaveCount(0);
});

test("the status bar row of the active legacy account opens the targeted sign-in", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[0]);
  await openActiveLegacy(page, "dark");
  await page.locator('[data-status-provider="claude"]').click();
  await page.getByRole("dialog", { name: "Claude usage and accounts" })
    .getByRole("button", { name: "Sign in as legacy@example.com" }).click();
  await finishSignIn(page);
  await expect(page.locator('[data-status-provider="claude"]')).not.toContainText("Sign in again");
});

for (const theme of ["dark", "light"] as const) {
  for (const viewport of VIEWPORTS) {
    const size = `${viewport.width}x${viewport.height}`;

    test(`the optional gate lists the sign-in, and Log in opens it instead of an error (${theme}, ${size})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openVisualState(page, `wallet-106-gate-optional-${theme}`);
      await expect(page.getByRole("heading", { name: "You're connected. Let's use it." })).toBeVisible();
      // Both legacy entries have a sign-in row, also in the optional state.
      await expect(page.getByRole("button", { name: "Sign in as legacy@example.com" })).toHaveCount(2);
      await expect(page.getByText("Sign in to this account in Halv").first()).toBeVisible();
      await evidence(page, `gate-optional-${theme}`);

      // The Claude row offers the sign-in, not a plain CLI login.
      const claudeRow = page.getByRole("button", { name: "Sign in to account", exact: true });
      await expect(claudeRow).toBeVisible();
      await claudeRow.click();
      const signIn = page.getByRole("region", { name: "Add Claude account" });
      await expect(signIn).toContainText("In the terminal, sign in to Claude as legacy@example.com.");
      await expect(page.getByText(/before you use it/)).toHaveCount(0);
      await evidence(page, `gate-optional-sign-in-${theme}`);
      await signIn.getByRole("button", { name: "Save account" }).click();
      await expect(signIn).toHaveCount(0);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      // The Claude row of the account list is gone; the Codex legacy row stays.
      await expect(page.getByRole("button", { name: "Sign in as legacy@example.com" })).toHaveCount(1);
    });

    test(`the gate with no other provider lists the sign-in (${theme}, ${size})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openVisualState(page, `wallet-106-gate-alone-${theme}`);
      await expect(page.getByRole("heading", { name: "Bring the account you already use." })).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign in as legacy@example.com" })).toHaveCount(2);
      await expect(page.getByRole("button", { name: "Sign in to account", exact: true })).toBeVisible();
      await evidence(page, `gate-alone-${theme}`);
    });
  }
}

test("the notice and the pill follow the active locale", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[0]);
  await openActiveLegacy(page, "dark");
  await setLocale(page, "pt-BR");
  const card = page.getByRole("region", { name: "Entre de novo no Claude", exact: true });
  await expect(card).toContainText("Entre de novo no Claude como legacy@example.com");
  await expect(card).toContainText("O Halv não usa mais as pastas de conta do Orca.");
  await expect(card.getByRole("button", { name: "Entrar no Claude", exact: true })).toBeVisible();
  await expect(page.locator('[data-status-provider="claude"]')).toContainText("Entrar de novo");
  await evidence(page, "active-legacy-pt-BR");
});

// The New tab entry keeps "Claude Code" on one line next to the badge,
// and the menu stays inside the window.
for (const locale of ["en", "pt-BR", "de"] as const) {
  for (const viewport of VIEWPORTS) {
    const size = `${viewport.width}x${viewport.height}`;
    test(`the New tab sign-in entry keeps the agent name on one line (${locale}, ${size})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openActiveLegacy(page, "dark");
      if (locale !== "en") await setLocale(page, locale);
      await strip(page).locator(".workspace-tab-plus-button").click();
      const menu = page.locator(".workspace-tab-menu");
      const item = menu.locator('[data-agent-sign-in="claude"]');
      await expect(item).toBeVisible();
      const label = item.locator(".workspace-tab-menu-label");
      await expect(label).toHaveText("Claude Code");
      const lines = await label.evaluate((element) => {
        const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
        return Math.round(element.getBoundingClientRect().height / lineHeight);
      });
      expect(lines).toBe(1);
      // The name does not run into the badge, and the badge keeps the
      // padding of the entry.
      const fit = await item.evaluate((element) => {
        const label = element.querySelector(".workspace-tab-menu-label")!.getBoundingClientRect();
        const badge = element.querySelector(".workspace-tab-menu-badge")!.getBoundingClientRect();
        const right = element.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(element).paddingRight);
        return { gap: badge.left - label.right, overflow: badge.right - right, scroll: element.scrollWidth - element.clientWidth };
      });
      expect(fit.gap).toBeGreaterThanOrEqual(0);
      expect(fit.overflow).toBeLessThanOrEqual(0.5);
      expect(fit.scroll).toBe(0);
      // The menu keeps its width in English.
      const box = (await menu.boundingBox())!;
      if (locale === "en") expect(box.width).toBe(220);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      await evidence(page, `active-legacy-new-tab-${locale}`);
    });
  }
}

function signedInAgainChip(page: Page, name = "Signed in again") {
  const pane = page.locator(`.terminal-pane[data-terminal-session-id="${IDS.working}"]`);
  return pane.getByRole("region", { name, exact: true });
}

for (const theme of ["dark", "light"] as const) {
  test(`a pane on the old sign-in of the same account says "signed in again" (${theme})`, async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[0]);
    await openVisualState(page, `wallet-106-signed-in-again-${theme}`);
    const chip = signedInAgainChip(page);
    await expect(chip).toContainText("You signed in to Claude again as legacy@example.com");
    // The pane keeps its old sign-in folder, and Restart does not promise
    // to resume.
    await expect(chip).toContainText(
      "Until this session ends, it keeps its old sign-in folder, which can be from Orca. Restart tries to resume the conversation with the new sign-in. If it cannot, this session stays as it is.",
    );
    await expect(chip).not.toContainText("still signed in as");
    await expect(chip).not.toContainText("It resumes the same conversation.");
    await expect(chip.getByRole("button", { name: "Keep old sign-in", exact: true })).toBeVisible();
    await expect(chip).toHaveScreenshot(`wallet-reconnect-signed-in-again-${theme}.png`);

    // The status bar names the old sign-in, not an old account.
    await page.locator('[data-status-provider="claude"]').click();
    const prompt = page.locator('[data-account-restart-prompt="claude"]');
    await expect(prompt).toHaveAttribute("data-account-signed-in-again", "");
    await expect(prompt).toContainText("1 Claude session still uses the old sign-in.");
    await expect(prompt).toContainText(
      "When its current turn ends, each session tries to resume with the new sign-in. A session that cannot resume stays as it is.",
    );
    await expect(prompt).not.toContainText("old account");
    await evidence(page, `signed-in-again-status-${theme}`);
    await page.keyboard.press("Escape");

    await chip.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(chip).toContainText(
      "When the current turn ends, Halv tries to resume this conversation with the new sign-in.",
    );
  });
}

test("a refused restart after a sign-in again leaves the pane as it is", async ({ page }) => {
  await page.addInitScript(() => {
    // Rust's check finds no transcript of the session in the new folder.
    (window as Window & { __harnessRestartBlocker?: string }).__harnessRestartBlocker =
      "transcriptMissing";
  });
  await page.setViewportSize(VIEWPORTS[0]);
  await openVisualState(page, `wallet-106-signed-in-again-dark`);
  // The fixture pane is in a turn. Let it rest, so the queued restart runs.
  await page.evaluate(async () => {
    const { terminalActivityStore } = await import("/src/terminalActivityStore.ts");
    terminalActivityStore.paneIsBusy = () => false;
  });
  const chip = signedInAgainChip(page);
  await chip.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(chip.getByRole("alert")).toHaveText(
    "The new sign-in cannot open this conversation. This session stays as it is, on its old sign-in.",
  );
  await expect(chip.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  // Halv never stopped the pane.
  await expect(page.locator(`.terminal-pane[data-terminal-session-id="${IDS.working}"]`)).toBeVisible();
  await evidence(page, "signed-in-again-refused");
});

for (const [locale, name, body] of [
  [
    "en",
    "Signed in again",
    "Until this session ends, it keeps its old sign-in folder, which can be from Orca.",
  ],
  [
    "pt-BR",
    "Login feito de novo",
    "Até encerrar, esta sessão mantém a pasta de login anterior, que pode ser do Orca.",
  ],
  [
    "de",
    "Erneut angemeldet",
    "Bis diese Sitzung endet, behält sie ihren alten Anmeldeordner, der von Orca stammen kann.",
  ],
] as const) {
  for (const viewport of VIEWPORTS) {
    const size = `${viewport.width}x${viewport.height}`;
    test(`the "signed in again" card follows the active locale (${locale}, ${size})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await openVisualState(page, `wallet-106-signed-in-again-dark`);
      await expect(signedInAgainChip(page)).toBeVisible();
      if (locale !== "en") await setLocale(page, locale);
      const chip = signedInAgainChip(page, name);
      await expect(chip).toContainText(body);
      // The card stays inside its pane, with both buttons in view.
      const pane = page.locator(`.terminal-pane[data-terminal-session-id="${IDS.working}"]`);
      const [chipBox, paneBox] = [(await chip.boundingBox())!, (await pane.boundingBox())!];
      expect(chipBox.x).toBeGreaterThanOrEqual(paneBox.x);
      expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width);
      expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(paneBox.y + paneBox.height);
      for (const button of await chip.getByRole("button").all()) {
        expect(await hitsSelf(button)).toBe(true);
      }
      await evidence(page, `signed-in-again-${locale}`);
    });
  }
}
