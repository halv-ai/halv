import { expect, test, type Page } from "@playwright/test";

// #832: the composer shows each conversation's access mode and changes it
// through the same path as /mode.
const HARNESS_URL = "/ux-audit.html?scenario=normal";

// The harness can take a minute to start on a loaded machine.
test.describe.configure({ timeout: 120_000 });

type InvokeWindow = Window & {
  __TAURI_INTERNALS__: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
};

async function openHarness(page: Page) {
  await page.goto(HARNESS_URL);
  await conversationRow(page, "Audit agent refactor").waitFor({ timeout: 60_000 });
}

function conversationRow(page: Page, title: string) {
  return page.locator(".group button", { hasText: title }).first();
}

function accessChip(page: Page) {
  return page.getByRole("button", { name: /^Agent access: / });
}

function accessOption(page: Page, label: string) {
  return page
    .getByRole("listbox", { name: "Agent access" })
    .getByRole("option", { name: new RegExp(`^${label}\\b`) });
}

function invoke(page: Page, command: string, args: Record<string, unknown>) {
  return page.evaluate(
    ([name, payload]) =>
      (window as unknown as InvokeWindow).__TAURI_INTERNALS__.invoke(
        name as string,
        payload as Record<string, unknown>,
      ),
    [command, args] as const,
  );
}

async function defaultApprovalPolicy(page: Page) {
  const preferences = (await invoke(page, "preferences_get", {})) as {
    defaultApprovalPolicy: string | null;
  };
  return preferences.defaultApprovalPolicy;
}

test("each conversation keeps its own access mode", async ({ page }) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");

  await accessChip(page).click();
  await accessOption(page, "On failure").click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: On failure");
  // The choice belongs to the conversation, not to the global default that
  // every conversation without its own policy follows.
  expect(await defaultApprovalPolicy(page)).toBeNull();

  await conversationRow(page, "Proxy restart investigation").click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");

  await conversationRow(page, "Audit agent refactor").click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: On failure");

  // /mode takes the same path.
  const composer = page.getByRole("textbox").last();
  await composer.fill("/mode ask");
  await composer.press("Enter");
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");
  expect(await defaultApprovalPolicy(page)).toBeNull();
});

test("Full access asks first and stands out", async ({ page }) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();

  await accessChip(page).click();
  await accessOption(page, "Full access").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Full access removes Halv's sandbox.");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");

  await accessChip(page).click();
  await accessOption(page, "Full access").click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Full access");
  await expect(accessChip(page)).toHaveAttribute("data-access-mode", "full_access");
  await expect(accessChip(page)).toHaveClass(/text-danger/);

  await conversationRow(page, "Proxy restart investigation").click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");
});

test("the Full access question takes the focus and Escape closes it", async ({ page }) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();
  await accessChip(page).click();
  await accessOption(page, "Full access").click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "Confirm" });
  await expect(confirm).toBeFocused();
  // The composer does not take the focus back while the question is open.
  await page.waitForTimeout(300);
  await expect(confirm).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();
});

test("holding Enter on Full access does not answer its question", async ({ page }) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();
  await accessChip(page).click();
  await accessOption(page, "Full access").focus();

  // Playwright sends a second keydown of a key still down as a repeat, like
  // the OS does while the key is held.
  await page.keyboard.down("Enter");
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "Confirm" });
  await expect(confirm).toBeFocused();
  for (let i = 0; i < 15; i++) {
    await page.keyboard.down("Enter");
    await page.waitForTimeout(30);
  }
  await page.keyboard.up("Enter");
  await page.waitForTimeout(300);
  await expect(dialog).toHaveCount(1);
  await expect(confirm).toBeFocused();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");

  // A new press still answers it.
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Full access");
});

test("a read-only guided conversation shows its access locked", async ({ page }) => {
  await page.addInitScript(() => {
    (
      window as Window & {
        __harnessConversationApprovalPolicies?: Record<string, string>;
      }
    ).__harnessConversationApprovalPolicies = { "audit-proxy": "read_only" };
  });
  await openHarness(page);
  await conversationRow(page, "Proxy restart investigation").click();

  const chip = accessChip(page);
  await expect(chip).toHaveAccessibleName("Agent access: Read-only");
  await expect(chip).toBeDisabled();
  await expect(chip).toHaveAttribute("data-access-mode", "locked");
  await expect(chip).toHaveAttribute(
    "title",
    "This conversation stays read-only. Start a new conversation to choose another access mode.",
  );
  const modes = page.getByRole("radiogroup", { name: "Chat mode" });
  await expect(modes.getByRole("radio", { name: "Chat" })).toBeDisabled();
  await expect(modes.getByRole("radio", { name: "Agent" })).toBeDisabled();

  const composer = page.getByRole("textbox").last();
  await composer.fill("/mode full_access");
  await composer.press("Enter");
  await expect(
    page.getByText(
      "This conversation stays read-only. Start a new conversation to choose another access mode.",
    ).first(),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(chip).toHaveAccessibleName("Agent access: Read-only");

  // /mode chat is refused too: turning Agent off would leave the conversation
  // stuck in Chat, since the lock keeps Agent from coming back.
  await composer.fill("/mode chat");
  await composer.press("Enter");
  await expect(modes.getByRole("radio", { name: "Agent" })).toBeChecked();
  await expect(modes.getByRole("radio", { name: "Chat" })).not.toBeChecked();
  await expect(chip).toHaveAccessibleName("Agent access: Read-only");
  await expect(
    page.getByText(
      "This conversation stays read-only. Start a new conversation to choose another access mode.",
    ).first(),
  ).toBeVisible();
});

test("a read-only access stored outside the view shows when the conversation opens", async ({ page }, testInfo) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();
  await expect(accessChip(page)).toHaveAccessibleName("Agent access: Ask first");

  // The backend applies the stored policy, so the composer must show it,
  // not the mode picked last in this view.
  await invoke(page, "storage_set_conversation_approval_policy", {
    conversationId: "audit-proxy",
    policy: "read_only",
  });
  await conversationRow(page, "Proxy restart investigation").click();
  const chip = accessChip(page);
  await expect(chip).toHaveAccessibleName("Agent access: Read-only");
  await expect(chip).toHaveAttribute("data-access-mode", "locked");
  const target = page.locator("button[data-access-mode]").locator("xpath=ancestor::*[.//textarea][1]");
  await target.screenshot({ path: testInfo.outputPath("composer-stored-read-only-en.png") });
  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  await expect(page.locator("button[data-access-mode]")).toHaveAccessibleName("Acesso do agente: Somente leitura");
  await target.screenshot({ path: testInfo.outputPath("composer-stored-read-only-pt-BR.png") });
});

for (const trust of [null, "untrusted"] as const) {
  test(`a project with trust ${trust ?? "never set"} shows the Ask access the backend applies`, async ({ page }, testInfo) => {
    await page.addInitScript((trustLevel) => {
      const harness = window as Window & {
        __harnessConversationApprovalPolicies?: Record<string, string | null>;
        __harnessProjectTrust?: Record<string, string | null>;
      };
      harness.__harnessProjectTrust = { "1": trustLevel };
      harness.__harnessConversationApprovalPolicies = { "audit-proxy": null };
    }, trust);
    await openHarness(page);
    await conversationRow(page, "Proxy restart investigation").click();
    // Without a stored policy the backend runs a project that is not
    // trusted in Ask; Auto here would promise commands it then declines.
    const chip = accessChip(page);
    await expect(chip).toHaveAccessibleName("Agent access: Ask first");
    await expect(chip).toHaveAttribute("data-access-mode", "ask");
    expect(await defaultApprovalPolicy(page)).toBeNull();
    if (trust === null) {
      // The composer box, found from the chip so it holds in any locale.
      const target = page.locator("button[data-access-mode]").locator("xpath=ancestor::*[.//textarea][1]");
      await target.screenshot({ path: testInfo.outputPath("composer-trust-unset-en.png") });
      await page.evaluate(async () => {
        const path = "/src/i18n/runtime.tsx";
        const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
        setActiveLocale("pt-BR");
      });
      const translated = page.locator("button[data-access-mode]");
      await expect(translated).toHaveAccessibleName("Acesso do agente: Perguntar primeiro");
      await target.screenshot({ path: testInfo.outputPath("composer-trust-unset-pt-BR.png") });
    }
  });
}

test("without the sandbox, Agent access is disabled with the reason", async ({ page }) => {
  const reason = "Sandbox unavailable: bubblewrap is not installed.";
  await page.addInitScript((message) => {
    (window as Window & { __harnessAgentCapabilities?: unknown }).__harnessAgentCapabilities = {
      platform: "linux",
      sandboxAvailable: false,
      message,
    };
  }, reason);
  await openHarness(page);

  await conversationRow(page, "Audit agent refactor").click();
  await accessChip(page).click();
  for (const mode of ["Auto", "On failure", "Full access"]) {
    const option = accessOption(page, mode);
    await expect(option).toBeDisabled();
    await expect(option).toContainText(reason);
  }
  await expect(accessOption(page, "Ask first")).toBeEnabled();
  await page.keyboard.press("Escape");

  // Back in Chat, Agent cannot be turned on, and says why.
  const modes = page.getByRole("radiogroup", { name: "Chat mode" });
  await modes.getByRole("radio", { name: "Chat" }).click();
  const agent = modes.getByRole("radio", { name: "Agent" });
  await expect(agent).toBeDisabled();
  await expect(agent).toHaveAttribute("title", reason);
});
