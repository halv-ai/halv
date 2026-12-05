import { expect, test, type Page } from "@playwright/test";
import {
  claudeModelsInComposer,
  responseOptions,
  watchModelReads,
} from "./composerModels";

test("settings separates billing and AI connections and preserves provider access", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog.getByRole("button", { name: /^Account & plan/ })).toHaveAttribute("aria-current", "page");
  await expect(dialog.getByRole("button", { name: "Manage billing", exact: true })).toBeVisible();
  const cancellation = dialog.getByRole("button", { name: "Cancel subscription", exact: true });
  expect(await cancellation.evaluate((button) => Number.parseFloat(getComputedStyle(button).borderTopWidth))).toBe(0);
  await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-account.png") });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  await expect(dialog.getByRole("region", { name: "Codex", exact: true })).toBeVisible();
  await expect(dialog.getByRole("region", { name: "Claude Code", exact: true })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Credential profiles", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Manage billing", exact: true })).toBeHidden();
  const claudeCard = dialog.getByRole("region", { name: "Claude Code", exact: true });
  await expect(claudeCard.getByRole("button", { name: "Reconnect", exact: true })).toBeEnabled();
  await expect(claudeCard.getByRole("button", { name: "Add account", exact: true })).toBeEnabled();
  await expect(claudeCard.getByRole("radio", { name: /^System default/ })).toBeChecked();
  await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-connections.png") });
  await dialog.getByRole("button", { name: /^Preferences/ }).click();
  await expect(dialog.getByRole("heading", { name: "Preferences", exact: true, level: 3 })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 740 });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  await expect(dialog.getByRole("region", { name: "Claude Code", exact: true })).toBeVisible();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-narrow.png") });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("the auto-continue setting shows without agent chat and keeps its value", async ({ page, context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  const checkbox = dialog.getByRole("checkbox", { name: "Continue automatically after a usage limit", exact: true });
  const toggleAgentChat = () => page.evaluate(async () => {
    const modulePath = "/src/featureFlags.ts";
    const { featureFlagStore } = await import(modulePath);
    featureFlagStore.toggle("agentChat");
  });
  const readPreference = () => page.evaluate(() => localStorage.getItem("halv.agent-auto-continue.v1"));

  // Agent terminals use the setting too, so Labs does not hide it (#126).
  await expect(checkbox).toBeVisible();
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  const saved = await readPreference();
  expect(JSON.parse(saved ?? "null")).toEqual({ enabled: true, offered: false });

  await toggleAgentChat();
  await expect(checkbox).toBeChecked();
  expect(await readPreference()).toBe(saved);
  await toggleAgentChat();
  await expect(checkbox).toBeChecked();
});

test("JEV appears above Preferences and saves an agent for each tier", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const categoryLabels = await dialog
    .locator("nav.settings-navigation button")
    .allTextContents();
  expect(categoryLabels.findIndex((label) => label.includes("JEV"))).toBeLessThan(
    categoryLabels.findIndex((label) => label.includes("Preferences")),
  );

  await dialog.getByRole("button", { name: /^JEV/ }).click();
  await expect(
    dialog.getByRole("heading", { name: "JEV", exact: true, level: 3 }),
  ).toBeVisible();
  const cheapAgent = dialog.getByRole("combobox", { name: "Cheap Agent" });
  await cheapAgent.selectOption("codex:gpt-6.1-sol:xhigh");
  await expect(dialog.getByRole("status")).toContainText(
    "Saved gpt-6.1-sol for Cheap.",
  );
  const saved = await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    return ipc.preferences.get();
  });
  expect(saved.routingTierAgents.cheap).toEqual({
    lane: "codex",
    model: "gpt-6.1-sol",
    effort: "xhigh",
  });
  expect(saved.workerLane).toBe("auto");
  await dialog.screenshot({
    animations: "disabled",
    path: testInfo.outputPath("settings-jev.png"),
  });
});

test("recent memory extraction shows results and surfaces failures", async ({ page }) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    let extracted = false;
    let attempts = 0;
    ipc.storage.listAgentMemories = async () => extracted ? [{ id: "memory-test", projectId: null, projectName: null, content: "Use pnpm for this project.", sourceConversationId: null, createdAt: 1788972000, updatedAt: 1788972000 }] : [];
    ipc.storage.rebuildAgentMemories = async () => {
      if (++attempts === 1) throw new Error("Memory extraction connection test error");
      extracted = true;
      return 1;
    };
  });
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^Agent & privacy/ }).click();
  const extract = dialog.getByRole("button", { name: "Extract recent history", exact: true });
  await expect(extract).toBeEnabled();
  await extract.click();
  await expect(dialog.getByRole("alert")).toContainText("Memory extraction connection test error");
  await extract.click();
  await expect(dialog.getByText("Use pnpm for this project.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Recent history checked. Only durable facts are saved.", { exact: true })).toBeVisible();
});

test("billing actions open the portal and each AI connection launches the right login", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=marketing-app-light");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const runtime = window as unknown as { __settingsCalls: Array<{ command: string; args?: Record<string, unknown> }> };
    runtime.__settingsCalls = [];
    ipc.billing.portal = async () => { runtime.__settingsCalls.push({ command: "billing_portal" }); };
    ipc.agent.loginLaunch = async (args: Record<string, unknown>) => {
      runtime.__settingsCalls.push({ command: "agent_login_launch", args });
      throw new Error("Login launch test error");
    };
  });
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: "Manage billing", exact: true }).click();
  await dialog.getByRole("button", { name: "Cancel subscription", exact: true }).click();
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  for (const provider of ["Codex", "Claude Code"]) {
    await dialog.getByRole("region", { name: provider, exact: true }).getByRole("button", { name: "Reconnect", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Login launch test error");
  }
  const calls = await page.evaluate(() => (window as unknown as { __settingsCalls: Array<{command: string; args?: Record<string, unknown>}> }).__settingsCalls);
  expect(calls.filter((call) => call.command === "billing_portal")).toHaveLength(2);
  expect(calls.filter((call) => call.command === "agent_login_launch").map((call) => call.args?.agentKind)).toEqual(["codex", "claude"]);
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-connections-light.png") });
});

test("Google CLI connections show installation guidance and launch the selected login", async ({ page }) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  for (const provider of ["Gemini CLI", "Antigravity CLI"]) {
    await dialog.getByRole("region", { name: provider, exact: true }).getByRole("button", { name: "Installation instructions" }).click();
    await expect(dialog.getByRole("alert")).toContainText(`${provider} was not found.`);
  }
  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const original = ipc.agent.sessionProbe;
    ipc.agent.sessionProbe = async () => ({
      ...await original(),
      gemini: { found: true, binary: "/fixture/gemini", version: "test" },
      antigravity: { found: true, binary: "/fixture/agy", version: "test" },
    });
    const state = window as unknown as { googleLoginCalls: string[] };
    state.googleLoginCalls = [];
    ipc.agent.loginLaunch = async ({ agentKind }: { agentKind: string }) => {
      state.googleLoginCalls.push(agentKind);
      throw new Error("Fixture login reached");
    };
  });
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  for (const provider of ["Gemini CLI", "Antigravity CLI"]) {
    await dialog.getByRole("region", { name: provider, exact: true }).getByRole("button", { name: "Connect", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("Fixture login reached");
  }
  expect(await page.evaluate(() => (window as unknown as { googleLoginCalls: string[] }).googleLoginCalls)).toEqual(["gemini", "antigravity"]);
});

test("a second click where Save account was does not reach another action", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  // The native app runs in WKWebView, which has no scroll anchoring.
  // Chromium keeps the view still when content above grows, so turn that off.
  await dialog.locator(".settings-content").evaluate((element) => { element.style.overflowAnchor = "none"; });
  const codexCard = dialog.getByRole("region", { name: "Codex", exact: true });
  const chatGptSignOut = dialog.getByRole("button", { name: "Sign out", exact: true });
  await expect(chatGptSignOut).toBeEnabled();

  await codexCard.getByRole("button", { name: "Add account", exact: true }).click();
  const addSection = dialog.getByRole("region", { name: "Add Codex account", exact: true });
  const save = addSection.getByRole("button", { name: "Save account", exact: true });
  await expect(save).toBeVisible();
  await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-add-open.png") });
  const box = await save.boundingBox();
  if (!box) throw new Error("Save account has no box");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.click(x, y);
  await expect(addSection).toBeHidden();
  // The new account makes the Codex card taller.
  await expect(codexCard.getByRole("radio", { name: /work1@example\.com/ })).toBeChecked();

  const target = await page.evaluate(([pointX, pointY]) => {
    const control = document.elementFromPoint(pointX, pointY)?.closest("button, a, input, select, textarea, [role='button']");
    return control ? `${control.tagName} ${control.textContent?.trim() ?? ""}`.trim() : null;
  }, [x, y]);
  expect(target).toBeNull();
  await page.mouse.click(x, y);
  await expect(chatGptSignOut).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Connect ChatGPT", exact: true })).toHaveCount(0);
  await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-after-add.png") });
});

test("the account wallet adds, switches, and removes a Codex account", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  const codexCard = dialog.getByRole("region", { name: "Codex", exact: true });

  await codexCard.getByRole("button", { name: "Add account", exact: true }).click();
  const addSection = dialog.getByRole("region", { name: "Add Codex account", exact: true });
  await expect(addSection).toBeVisible();
  await addSection.getByRole("button", { name: "Save account", exact: true }).click();
  await expect(addSection).toBeHidden();

  const added = codexCard.getByRole("radio", { name: /work1@example\.com/ });
  await expect(added).toBeChecked();
  await codexCard.screenshot({ animations: "disabled", path: testInfo.outputPath("settings-wallet.png") });

  await codexCard.getByRole("radio", { name: /^System default/ }).check();
  await expect(codexCard.getByRole("radio", { name: /^System default/ })).toBeChecked();

  await codexCard.getByRole("button", { name: "Remove work1@example.com", exact: true }).click();
  await page.getByRole("dialog", { name: "Remove account", exact: true }).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(added).toBeHidden();
});

test("Add account saves on its own when the login command ends before the panel listens", async ({ page }) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  // A test CLI ends at once, so its exit comes before the panel listens.
  await page.evaluate(() => {
    (window as Window & { __harnessWalletLoginExitsAtOnce?: boolean }).__harnessWalletLoginExitsAtOnce = true;
  });
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  const codexCard = dialog.getByRole("region", { name: "Codex", exact: true });
  const addSection = dialog.getByRole("region", { name: "Add Codex account", exact: true });

  for (const number of [1, 2, 3]) {
    await codexCard.getByRole("button", { name: "Add account", exact: true }).click();
    // No click on Save account: the ended login saves the account.
    await expect(codexCard.getByRole("radio", { name: new RegExp(`work${number}@example\\.com`) })).toBeChecked();
    await expect(addSection).toBeHidden();
  }
});

async function openConnections(page: Page) {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  return dialog;
}

async function terminalRows(page: Page) {
  return page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const rows = (await ipc.terminal.list()) as Array<{ id: string; projectName: string; status: string }>;
    return rows.map(({ id, projectName, status }) => ({ id, projectName, status }));
  });
}

test("an ended sign-in leaves no login pane, terminal row, or restored shell behind", async ({ page }) => {
  const dialog = await openConnections(page);
  // A plain shell of the user, without a conversation. A panel without an
  // owner lists such shells, so the sign-in panel must not show or touch it.
  const userShellId = await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const runtime = window as unknown as { __walletCancels: string[] };
    runtime.__walletCancels = [];
    const cancel = ipc.wallet.addCancel;
    ipc.wallet.addCancel = async (args: { provider: string; pendingId: string }) => {
      runtime.__walletCancels.push(args.pendingId);
      return cancel(args);
    };
    const shell = await ipc.terminal.open({ projectId: 1, workspaceId: null, cols: 80, rows: 24, executionProfile: "full_access" });
    return shell.id as string;
  });
  const before = await terminalRows(page);
  const rounds = [
    { card: "Codex", provider: "Codex", end: "save" },
    { card: "Claude Code", provider: "Claude", end: "cancel" },
    { card: "Codex", provider: "Codex", end: "exit" },
    { card: "Claude Code", provider: "Claude", end: "save" },
  ] as const;
  for (const round of rounds) {
    await dialog.getByRole("region", { name: round.card, exact: true }).getByRole("button", { name: "Add account", exact: true }).click();
    const addSection = dialog.getByRole("region", { name: `Add ${round.provider} account`, exact: true });
    await expect(addSection.getByRole("button", { name: "Save account", exact: true })).toBeVisible();
    // The panel shows the new login terminal only: no ended login, no
    // restored shell, and no shell of the user.
    const panes = addSection.locator("[data-terminal-session-id]");
    await expect(panes).toHaveCount(1);
    const loginId = await panes.getAttribute("data-terminal-session-id");
    expect(loginId).toMatch(/-wallet-login-\d+$/);
    // The sign-in panel opens no shell of its own.
    await expect(addSection.getByRole("button", { name: "New shell", exact: true })).toHaveCount(0);
    await expect(addSection.locator(".terminal-split-menu")).toHaveCount(0);
    if (round.end === "save") {
      await addSection.getByRole("button", { name: "Save account", exact: true }).click();
    } else if (round.end === "cancel") {
      await addSection.getByRole("button", { name: "Cancel", exact: true }).click();
    } else {
      // The login command exits by itself after the sign-in.
      await page.evaluate(async (sessionId) => {
        const modulePath = "/src/harness/mock-ipc.ts";
        const { exitHarnessTerminal } = await import(modulePath);
        await exitHarnessTerminal(sessionId, { exitCode: 0 });
      }, loginId!);
    }
    await expect(addSection).toBeHidden();
    // The login terminal is gone from the backend and from the sidebar.
    await expect.poll(async () => (await terminalRows(page)).filter((row) => row.id === loginId)).toEqual([]);
    await expect(page.locator("aside").getByText(/^(codex|claude) login$/)).toHaveCount(0);
  }
  const after = await terminalRows(page);
  // No restored shell started, and every other terminal is as before.
  expect(after.filter((row) => row.projectName === "Shell")).toEqual([]);
  expect(after).toEqual(before);
  expect(after.find((row) => row.id === userShellId)?.status).toBe("running");
  const storage = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes("sign-in:") || key.endsWith("panel:global")));
  expect(storage).toEqual([]);
  // Only the cancelled sign-in lost its folder.
  expect(await page.evaluate(() => (window as unknown as { __walletCancels: string[] }).__walletCancels)).toEqual(["pending2"]);
  await expect(dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("radio", { name: /work2@example\.com/ })).toBeChecked();
});

for (const viewport of [{ width: 1200, height: 800 }, { width: 390, height: 740 }]) {
  test(`a long account e-mail truncates inside the card at ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
    const email = "a.very.long.account.name.for.testing.overflow@a-very-long-company-domain.example.com";
    await page.setViewportSize(viewport);
    await page.goto("/ux-audit.html?state=marketing-app-dark");
    await page.evaluate((next) => {
      (window as unknown as { __harnessWalletAddEmail: string }).__harnessWalletAddEmail = next;
    }, email);
    await page.getByLabel("Workspace and application menu", { exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("button", { name: /^AI connections/ }).click();
    const codexCard = dialog.getByRole("region", { name: "Codex", exact: true });
    await codexCard.getByRole("button", { name: "Add account", exact: true }).click();
    await dialog.getByRole("region", { name: "Add Codex account", exact: true }).getByRole("button", { name: "Save account", exact: true }).click();
    await expect(codexCard.getByRole("radio", { name: /a-very-long-company-domain/ })).toBeChecked();
    const label = codexCard.getByTitle(email, { exact: true });
    await expect(label).toHaveText(email);
    const layout = await codexCard.evaluate((card) => {
      const cardBox = card.getBoundingClientRect();
      const scroller = document.querySelector(".settings-content")!;
      return {
        cardRight: cardBox.right,
        rowRights: [...card.querySelectorAll("fieldset > div")].map((row) => row.getBoundingClientRect().right),
        scrollerOverflow: scroller.scrollWidth - scroller.clientWidth,
      };
    });
    for (const right of layout.rowRights) expect(right).toBeLessThanOrEqual(layout.cardRight);
    expect(layout.scrollerOverflow).toBe(0);
    // The text is cut with an ellipsis, and the title holds the full address.
    expect(await label.evaluate((element) => [element.scrollWidth > element.clientWidth, getComputedStyle(element).textOverflow])).toEqual([true, "ellipsis"]);
    await codexCard.screenshot({ animations: "disabled", path: testInfo.outputPath(`settings-long-email-${viewport.width}.png`) });
  });
}

for (const [language, width] of [["en", 1200], ["en", 640], ["pt-BR", 640]] as const) {
  test(`account rows and their buttons stay in the card (${language}, ${width} px)`, async ({ page }, testInfo) => {
    // A saved Claude account needs a new sign-in.
    await page.goto("/ux-audit.html?state=wallet-legacy");
    await page.getByLabel("Workspace and application menu", { exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog").first();
    if (language !== "en") {
      await dialog.getByRole("button", { name: /^Preferences/ }).click();
      await dialog.locator("#settings-language").selectOption(language);
    }
    await dialog.locator("nav.settings-navigation button").nth(1).click();
    const signIn = dialog.getByRole("button", { name: language === "en" ? "Sign in as research@lab.example" : "Entrar como research@lab.example", exact: true });
    await expect(signIn).toBeVisible();
    await page.setViewportSize({ width, height: 800 });
    const overflow = await dialog.locator(".settings-provider-card").evaluateAll((cards) => cards.flatMap((card) => {
      const right = card.getBoundingClientRect().right;
      return [...card.querySelectorAll("fieldset > div, fieldset button")]
        .filter((node) => node.getBoundingClientRect().right > right + 0.5)
        .map((node) => node.textContent);
    }));
    expect(overflow).toEqual([]);
    expect(await dialog.locator(".settings-content").evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    // The e-mail of the row with the sign-in button stays readable.
    const email = dialog.getByTitle("research@lab.example", { exact: true });
    expect(await email.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(40);
    await dialog.locator(".settings-provider-grid").screenshot({ animations: "disabled", path: testInfo.outputPath(`settings-wallet-buttons-${language}-${width}.png`) });
  });
}

for (const anchoring of ["auto", "none"]) {
  test(`the unfinished sign-in message shows when the panel is at the top edge (overflow-anchor ${anchoring})`, async ({ page }, testInfo) => {
    const dialog = await openConnections(page);
    await page.evaluate(async () => {
      const modulePath = "/src/ipc.ts";
      const { ipc } = await import(modulePath);
      // The login is not done yet: the save adds no account.
      ipc.wallet.addFinish = async () => ({ state: await ipc.wallet.list(), added: false });
    });
    // WKWebView can keep the view still when content above grows, as
    // Chromium does with overflow-anchor; check both cases.
    const scroller = dialog.locator(".settings-content");
    const add = dialog.getByRole("region", { name: "Codex", exact: true }).getByRole("button", { name: "Add account", exact: true });
    await scroller.evaluate((element, mode) => {
      element.style.overflowAnchor = mode;
      element.scrollTop = element.scrollHeight;
    }, anchoring);
    // Come from the bottom: scroll up only until Add account is at the top edge.
    await add.evaluate((button) => {
      const element = document.querySelector(".settings-content")!;
      element.scrollTop -= element.getBoundingClientRect().top - button.getBoundingClientRect().top + 4;
    });
    await add.evaluate((button: HTMLButtonElement) => button.click());
    const addSection = dialog.getByRole("region", { name: "Add Codex account", exact: true });
    const save = addSection.getByRole("button", { name: "Save account", exact: true });
    await expect(save).toBeVisible();
    // The panel opens with its top at the top edge of the view.
    await expect.poll(() => page.evaluate(() => {
      const top = document.querySelector(".settings-content")!.getBoundingClientRect().top;
      const section = document.querySelector("section[aria-label='Add Codex account']")!.getBoundingClientRect().top;
      // Rem layout can leave a fraction of a pixel; -0 must count as 0.
      return Math.abs(Math.round(section - top));
    })).toBe(0);
    const saveBox = await save.boundingBox();
    await save.evaluate((button: HTMLButtonElement) => button.click());
    const message = dialog.getByRole("alert").filter({ hasText: "The Codex sign-in has not finished yet." });
    await expect(message).toHaveCount(1);
    await expect.poll(async () => {
      const view = await scroller.boundingBox();
      const box = await message.boundingBox();
      return Boolean(view && box && box.y >= view.y && box.y + box.height <= view.y + view.height);
    }).toBe(true);
    // The message does not move Save account.
    expect(await save.boundingBox()).toEqual(saveBox);
    await dialog.screenshot({ animations: "disabled", path: testInfo.outputPath(`settings-unfinished-${anchoring}.png`) });
  });
}

// The test records every finish and cancel of an add, can hold a finish,
// and records if the generic "Open agent terminal" launcher ever shows in a
// sign-in panel.
async function watchWalletAdd(page: Page, options: { added: boolean; supervisedClose: boolean }) {
  await page.evaluate(async ({ added, supervisedClose }) => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const runtime = window as unknown as {
      __harnessSupervisedClose?: boolean;
      __walletFinishes: string[];
      __walletCancels: string[];
      __holdWalletFinish: Promise<void> | null;
      __releaseWalletFinish: () => void;
      __sawLauncherInSignIn: boolean;
    };
    runtime.__harnessSupervisedClose = supervisedClose;
    runtime.__walletFinishes = [];
    runtime.__walletCancels = [];
    runtime.__holdWalletFinish = null;
    runtime.__releaseWalletFinish = () => undefined;
    runtime.__sawLauncherInSignIn = false;
    const finish = ipc.wallet.addFinish;
    ipc.wallet.addFinish = async (args: { provider: string; pendingId: string }) => {
      runtime.__walletFinishes.push(args.pendingId);
      await runtime.__holdWalletFinish;
      return added ? finish(args) : { state: await ipc.wallet.list(), added: false };
    };
    const cancel = ipc.wallet.addCancel;
    ipc.wallet.addCancel = async (args: { provider: string; pendingId: string }) => {
      runtime.__walletCancels.push(args.pendingId);
      return cancel(args);
    };
    new MutationObserver(() => {
      for (const section of document.querySelectorAll("section[aria-label^='Add ']")) {
        if (section.textContent?.includes("Open agent terminal")) runtime.__sawLauncherInSignIn = true;
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, options);
}

async function holdWalletFinish(page: Page) {
  await page.evaluate(() => {
    const runtime = window as unknown as { __holdWalletFinish: Promise<void> | null; __releaseWalletFinish: () => void };
    runtime.__holdWalletFinish = new Promise((resolve) => {
      runtime.__releaseWalletFinish = resolve;
    });
  });
}

async function walletAddRecord(page: Page) {
  return page.evaluate(() => {
    const runtime = window as unknown as { __walletFinishes: string[]; __walletCancels: string[]; __sawLauncherInSignIn: boolean };
    return { finishes: runtime.__walletFinishes, cancels: runtime.__walletCancels, sawLauncher: runtime.__sawLauncherInSignIn };
  });
}

async function exitLogin(page: Page, sessionId: string) {
  await page.evaluate(async (id) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { exitHarnessTerminal } = await import(modulePath);
    await exitHarnessTerminal(id, { exitCode: 0 });
  }, sessionId);
}

// The sign-in panel has its own close button. The × of the login pane must
// end the add in the same way, and leave nothing behind: no launcher in the
// panel, no terminal row, and no "codex login" row in the sidebar.
for (const supervisedClose of [true, false]) {
  for (const added of [true, false]) {
    test(`the × of the login pane ends the add (${added ? "signed in" : "not signed in"}, ${supervisedClose ? "supervised" : "in-process"} close)`, async ({ page }) => {
      const dialog = await openConnections(page);
      await watchWalletAdd(page, { added, supervisedClose });
      const before = await terminalRows(page);
      const codexCard = dialog.getByRole("region", { name: "Codex", exact: true });
      const accounts = codexCard.getByRole("radio");
      const accountCount = await accounts.count();
      await codexCard.getByRole("button", { name: "Add account", exact: true }).click();
      const addSection = dialog.getByRole("region", { name: "Add Codex account", exact: true });
      const pane = addSection.locator("[data-terminal-session-id]");
      await expect(pane).toHaveCount(1);
      const loginId = (await pane.getAttribute("data-terminal-session-id"))!;
      await addSection.getByRole("button", { name: "Close codex login", exact: true }).click();
      // As the × of the panel, the × of the pane ends the add at once.
      await expect(addSection).toBeHidden();
      await expect(page.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0);
      await expect.poll(async () => (await terminalRows(page)).filter((row) => row.id === loginId)).toEqual([]);
      expect(await terminalRows(page)).toEqual(before);
      await expect(page.locator("aside").getByText(/^(codex|claude) login$/)).toHaveCount(0);
      const record = await walletAddRecord(page);
      expect(record.sawLauncher).toBe(false);
      expect(record.finishes).toEqual(["pending1"]);
      if (added) {
        await expect(accounts).toHaveCount(accountCount + 1);
        expect(record.cancels).toEqual([]);
      } else {
        await expect(accounts).toHaveCount(accountCount);
        expect(record.cancels).toEqual(["pending1"]);
        await expect(dialog.getByRole("alert").filter({ hasText: "The Codex sign-in did not finish" })).toHaveCount(1);
      }
    });
  }
}

// The login can end at about the same time as the × of the pane. The two
// ends race, but the add finishes once and saves the account once.
for (const order of ["exit, then ×", "×, then exit"] as const) {
  test(`a login that ends as its pane closes saves the account once (${order})`, async ({ page }) => {
    const dialog = await openConnections(page);
    await watchWalletAdd(page, { added: true, supervisedClose: true });
    const before = await terminalRows(page);
    const codexCard = dialog.getByRole("region", { name: "Codex", exact: true });
    const accounts = codexCard.getByRole("radio");
    const accountCount = await accounts.count();
    await codexCard.getByRole("button", { name: "Add account", exact: true }).click();
    const addSection = dialog.getByRole("region", { name: "Add Codex account", exact: true });
    const pane = addSection.locator("[data-terminal-session-id]");
    await expect(pane).toHaveCount(1);
    const loginId = (await pane.getAttribute("data-terminal-session-id"))!;
    // The first finish waits, so the second end comes while it runs.
    await holdWalletFinish(page);
    const close = addSection.getByRole("button", { name: "Close codex login", exact: true });
    if (order === "exit, then ×") {
      await exitLogin(page, loginId);
      await expect(addSection.getByRole("button", { name: "Saving...", exact: true })).toBeVisible();
      await close.click();
    } else {
      await close.click();
      await expect(addSection.getByRole("button", { name: "Saving...", exact: true })).toBeVisible();
      await exitLogin(page, loginId);
    }
    await page.evaluate(() => (window as unknown as { __releaseWalletFinish: () => void }).__releaseWalletFinish());
    await expect(addSection).toBeHidden();
    await expect(accounts).toHaveCount(accountCount + 1);
    await expect.poll(async () => (await terminalRows(page)).filter((row) => row.id === loginId)).toEqual([]);
    expect(await terminalRows(page)).toEqual(before);
    await expect(page.locator("aside").getByText(/^(codex|claude) login$/)).toHaveCount(0);
    expect(await walletAddRecord(page)).toEqual({ finishes: ["pending1"], cancels: [], sawLauncher: false });
  });
}

// Settings > AI connections can connect an agent (Connect, Install, Add
// account). The composer shows its models without a window focus.
test("a Claude Code login from Settings adds the Claude models, and the open chat keeps its model", async ({ page }) => {
  // A profile with ChatGPT only: Claude Code is installed, with no login.
  await page.goto("/ux-audit.html?state=chat-chatgpt-only");
  // A cold dev server can take a while to serve the first page.
  await expect(responseOptions(page)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: /^Audit agent refactor/ }).first().click();
  await expect(responseOptions(page)).toBeVisible();
  expect(await claudeModelsInComposer(page)).toBe(false);
  const model = (await responseOptions(page).getAttribute("aria-label"))!;
  const watch = await watchModelReads(page);

  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  const claude = dialog.getByRole("region", { name: "Claude Code", exact: true });
  await claude.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(claude.getByRole("button", { name: "Reconnect", exact: true })).toBeVisible();
  // Settings stays open: the reload does not wait for a close.
  await expect.poll(() => watch.modelReads()).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => claudeModelsInComposer(page)).toBe(true);
  await expect(responseOptions(page)).toHaveAttribute("aria-label", model);
  expect(await watch.focusEvents()).toBe(0);
});
