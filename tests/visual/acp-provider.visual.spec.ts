import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { answerInAcpChat, checkComposerChoice, connections, openAcpChoice, showChoice } from "./acpHarness";
import { useWebKitGtkShiftTab } from "./webkitGtkKeys";

type Harness = typeof import("../../src/harness/mock-ipc.ts");

test("ACP is absent from New tab and AI connections with Labs off", async ({ page }) => {
  await expect(await openAcpChoice(page, false)).toHaveCount(0);
  await checkComposerChoice(page, false);
  await expect(await connections(page)).toHaveCount(0);
});

test("ACP points to Settings until configured, then streams an answer and declines permission", async ({ page }) => {
  const choice = await openAcpChoice(page, true);
  await expect(choice).toBeVisible();
  await checkComposerChoice(page, true);
  await (await showChoice(page)).click();
  await expect(page.getByText("Set the ACP agent command in Settings → AI connections.")).toBeVisible();
  await answerInAcpChat(page);
  // An agent that announced no modes gets no mode selector.
  await expect(page.locator("[data-acp-mode]")).toHaveCount(0);

  const error = "ACP agent exited with status 7.";
  await page.evaluate((message) => {
    (window as typeof window & { __harnessChatStreamFailure?: unknown }).__harnessChatStreamFailure =
      { deltas: [], error: message };
  }, error);
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill("Try again");
  await box.press("Enter");
  await expect(page.getByRole("button", { name: /Retry/ }).first()).toBeVisible();
  await expect(page.getByText(error, { exact: true })).toHaveCount(1);
});

test("a command the ACP agent runs shows its output, time and exit code", async ({ page }, testInfo) => {
  await openAcpChoice(page, true);
  await answerInAcpChat(page);
  const card = page.locator("details", { has: page.locator("summary code", { hasText: "ls src src-tauri/src" }) });
  await expect(card.locator("[data-command-time=final]")).toBeVisible();
  if (!(await card.evaluate((node) => (node as HTMLDetailsElement).open))) await card.locator("summary").click();
  await expect(card).toContainText("agent_sessions");
  await card.screenshot({ path: testInfo.outputPath("acp-command-card.png") });

  // A command that fails shows its exit code on the card.
  await page.evaluate(async () => {
    const sends = (window as typeof window & { __harnessChatSends?: { conversationId: string }[] }).__harnessChatSends ?? [];
    const conversationId = sends.at(-1)?.conversationId;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = await import(modulePath) as Harness;
    for (const delta of [
      { kind: "tool_call", callId: "halv-term-2", toolKind: "shell", command: "npm run lint", cwd: "/Users/auditor/Projects/halv", status: "running" },
      { kind: "tool_output", callId: "halv-term-2", tail: "src/App.tsx:12:7  error  unused variable\n" },
      { kind: "tool_result", callId: "halv-term-2", status: "failed", exitCode: 2, wallTimeMs: 3_120, truncatedOutput: false },
    ]) await harness.emitHarnessEvent("chat_delta", { conversationId, ...delta });
  });
  const failed = page.locator("details", { has: page.locator("summary code", { hasText: "npm run lint" }) });
  await expect(failed.locator("summary")).toContainText("exit 2");
  await expect(failed.locator("[data-tool-interrupted]")).toHaveCount(0);
  await failed.screenshot({ path: testInfo.outputPath("acp-command-card-failed.png") });

  // A command killed by a signal (Stop, the flag turned off) says so: the
  // × and the time alone read as a failure of the command itself.
  await page.evaluate(async () => {
    const sends = (window as typeof window & { __harnessChatSends?: { conversationId: string }[] }).__harnessChatSends ?? [];
    const conversationId = sends.at(-1)?.conversationId;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = await import(modulePath) as Harness;
    for (const delta of [
      { kind: "tool_call", callId: "halv-term-3", toolKind: "shell", command: "sh -c 'while true; do sleep 1; done'", cwd: "/Users/auditor/Projects/halv", status: "running" },
      { kind: "tool_result", callId: "halv-term-3", status: "interrupted", exitCode: null, wallTimeMs: 12_810, truncatedOutput: false },
    ]) await harness.emitHarnessEvent("chat_delta", { conversationId, ...delta });
  });
  const killed = page.locator("details", { has: page.locator("summary code", { hasText: "while true" }) });
  await expect(killed.locator("[data-tool-interrupted]")).toHaveText("interrupted");
  await expect(killed.locator("summary")).not.toContainText("exit");
  await killed.screenshot({ path: testInfo.outputPath("acp-command-card-interrupted-en.png") });
  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  await expect(killed.locator("[data-tool-interrupted]")).toHaveText("interrompido");
  await killed.screenshot({ path: testInfo.outputPath("acp-command-card-interrupted-pt-BR.png") });
});

type AcpModesWindow = typeof window & {
  __harnessAcpModes?: unknown;
  __harnessAcpAgentMode?: (modeId: string) => void;
  __harnessAcpSetModeError?: string;
  __harnessAcpSetModeHold?: Promise<unknown>;
  __releaseAcpSetMode?: () => void;
};

/** Holds the next set_mode replies until the spec releases them. */
async function holdSetMode(page: Page) {
  await page.evaluate(() => {
    const harness = window as AcpModesWindow;
    harness.__harnessAcpSetModeHold = new Promise<void>((resolve) => {
      harness.__releaseAcpSetMode = resolve;
    });
  });
}

async function releaseSetMode(page: Page) {
  await page.evaluate(() => {
    const harness = window as AcpModesWindow;
    delete harness.__harnessAcpSetModeHold;
    harness.__releaseAcpSetMode?.();
  });
}

/** Opens an ACP chat whose agent announced three modes, Ask the current one. */
async function openModesChat(page: Page, testInfo: TestInfo) {
  await openAcpChoice(page, true);
  await page.evaluate(() => {
    (window as AcpModesWindow).__harnessAcpModes = {
      currentModeId: "ask",
      revision: 1,
      availableModes: [
        { id: "ask", name: "Ask", description: "Asks before it edits a file or runs a command." },
        { id: "code", name: "Code", description: "Edits files and runs commands without asking." },
        { id: "architect", name: "Architect", description: "Plans the change without touching files." },
      ],
    };
  });
  const access = page.locator("[data-access-mode]");
  const accessBefore = await access.count() ? await access.first().getAttribute("data-access-mode") : null;
  await answerInAcpChat(page);
  const composer = page.locator(".chat-composer").first();
  const shot = async (name: string) => {
    const box = (await composer.boundingBox())!;
    await page.screenshot({
      path: testInfo.outputPath(name),
      clip: { x: box.x, y: Math.max(0, box.y - 230), width: box.width, height: box.height + 230 },
    });
  };
  const mode = (name: string) => page.getByRole("button", { name: `The agent's own mode: ${name}`, exact: true });
  return { access, accessBefore, shot, mode, menu: page.getByRole("listbox", { name: "Modes of the ACP agent" }) };
}

test("the ACP agent's own modes show in the composer, switch, and follow the agent", async ({ page }, testInfo) => {
  const { access, accessBefore, shot, menu } = await openModesChat(page, testInfo);

  const control = page.getByRole("button", { name: "The agent's own mode: Ask", exact: true });
  await expect(control).toBeVisible();
  await control.click();
  await expect(menu.getByRole("option")).toHaveCount(3);
  await expect(menu.getByRole("option", { name: /^Ask/ })).toHaveAttribute("aria-selected", "true");
  await expect(menu).toContainText("Plans the change without touching files.");
  await shot("acp-modes-menu-en.png");

  // Switching sends session/set_mode; the composer follows the agent's answer.
  await menu.getByRole("option", { name: /^Code/ }).click();
  await expect(page.getByRole("button", { name: "The agent's own mode: Code", exact: true })).toBeVisible();

  // The agent may switch on its own (current_mode_update).
  await page.evaluate(() => (window as AcpModesWindow).__harnessAcpAgentMode?.("architect"));
  const architect = page.getByRole("button", { name: "The agent's own mode: Architect", exact: true });
  await expect(architect).toBeVisible();

  // A refusal keeps the current mode and says why.
  await page.evaluate(() => {
    (window as AcpModesWindow).__harnessAcpSetModeError = "the mode is locked during a review";
  });
  await architect.click();
  await menu.getByRole("option", { name: /^Ask/ }).click();
  await expect(page.getByRole("alert")).toContainText(
    "The ACP agent did not switch modes: the mode is locked during a review",
  );
  await expect(architect).toBeVisible();
  await page.getByRole("button", { name: "Dismiss error" }).click();

  // The agent's mode never changes the access Halv applies.
  expect(await access.count() ? await access.first().getAttribute("data-access-mode") : null).toBe(accessBefore);
  await shot("acp-modes-composer-en.png");

  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  const translated = page.getByRole("button", { name: "Modo do próprio agente: Architect", exact: true });
  await translated.click();
  await expect(page.getByRole("listbox", { name: "Modos do agente ACP" })).toBeVisible();
  await shot("acp-modes-menu-pt-BR.png");
});

test("Shift+Tab on the chip closes the ACP mode list with the WebKitGTK key name", async ({ page }, testInfo) => {
  await useWebKitGtkShiftTab(page);
  const { mode, menu } = await openModesChat(page, testInfo);
  await mode("Ask").click();
  await expect(menu).toBeVisible();
  await mode("Ask").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(menu).toHaveCount(0);
});

test("the ACP mode list works from the keyboard and drops a refusal the agent later took back", async ({ page }, testInfo) => {
  const { shot, mode, menu } = await openModesChat(page, testInfo);
  const option = (name: string) => menu.getByRole("option", { name: new RegExp(`^${name}`) });

  // Enter opens the list on the current mode; the arrows move and wrap.
  await mode("Ask").focus();
  await page.keyboard.press("Enter");
  await expect(option("Ask")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(option("Architect")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(option("Ask")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(option("Code")).toBeFocused();
  await shot("acp-modes-keyboard-en.png");

  // Enter picks the mode and gives the focus back to the chip.
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(mode("Code")).toBeFocused();

  // Tab closes the list without picking, the focus on the chip.
  await page.keyboard.press("ArrowDown");
  await expect(option("Code")).toBeFocused();
  await page.keyboard.press("End");
  await expect(option("Architect")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(mode("Code")).toBeFocused();

  // Escape does the same.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await expect(option("Ask")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(mode("Code")).toBeFocused();

  // Halv stops waiting after 10 seconds and says the agent did not switch...
  await page.evaluate(() => {
    (window as AcpModesWindow).__harnessAcpSetModeError = "it did not answer within 10 seconds";
  });
  await page.keyboard.press("Enter");
  await option("Architect").click();
  const notice = page.getByRole("alert").filter({ hasText: "did not switch modes" });
  await expect(notice).toContainText("The ACP agent did not switch modes: it did not answer within 10 seconds");
  await expect(mode("Code")).toBeVisible();
  await expect(mode("Code")).toBeFocused();
  await shot("acp-modes-timeout-en.png");

  // ...but the agent accepted late: the notice goes once it reports the mode.
  await page.evaluate(() => {
    const harness = window as AcpModesWindow;
    delete harness.__harnessAcpSetModeError;
    harness.__harnessAcpAgentMode?.("architect");
  });
  await expect(mode("Architect")).toBeVisible();
  await expect(notice).toHaveCount(0);
  await shot("acp-modes-late-accept-en.png");

  // A mode the agent reports that was not the one refused keeps the notice.
  await page.evaluate(() => {
    (window as AcpModesWindow).__harnessAcpSetModeError = "it did not answer within 10 seconds";
  });
  await mode("Architect").click();
  await option("Ask").click();
  await expect(notice).toBeVisible();
  await page.evaluate(() => (window as AcpModesWindow).__harnessAcpAgentMode?.("code"));
  await expect(mode("Code")).toBeVisible();
  await expect(notice).toBeVisible();

  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  const chip = page.getByRole("button", { name: "Modo do próprio agente: Code", exact: true });
  await chip.focus();
  await page.keyboard.press("ArrowDown");
  const list = page.getByRole("listbox", { name: "Modos do agente ACP" });
  await expect(list.getByRole("option", { name: /^Code/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(list.getByRole("option", { name: /^Architect/ })).toBeFocused();
  await shot("acp-modes-keyboard-pt-BR.png");
  await page.keyboard.press("Enter");
  await expect(chip).toBeFocused();
  await expect(page.getByRole("alert").filter({ hasText: "O agente ACP não trocou de modo" })).toBeVisible();
  await shot("acp-modes-timeout-pt-BR.png");
});

test("the ACP mode chip keeps the keyboard focus while a switch waits for the agent", async ({ page }, testInfo) => {
  const { shot, mode, menu } = await openModesChat(page, testInfo);
  await holdSetMode(page);
  await mode("Ask").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("option", { name: /^Code/ })).toBeFocused();
  await page.keyboard.press("Enter");

  // While the agent has not answered, the chip stays focused and does nothing.
  const chip = mode("Ask");
  await expect(chip).toHaveAttribute("aria-busy", "true");
  await expect(chip).toHaveAttribute("aria-disabled", "true");
  await expect(chip).toHaveJSProperty("disabled", false);
  await expect(chip).toBeFocused();
  for (const key of ["ArrowDown", "ArrowUp", "Enter", "Space"]) {
    await page.keyboard.press(key);
    await expect(menu).toHaveCount(0);
    await expect(chip).toBeFocused();
  }
  await shot("acp-modes-pending-en.png");

  await releaseSetMode(page);
  await expect(mode("Code")).toHaveAttribute("aria-busy", "false");
  await expect(mode("Code")).toHaveAttribute("aria-disabled", "false");
  await expect(mode("Code")).toBeFocused();
});

test("a set_mode failure that arrives after the agent reported the mode shows no notice", async ({ page }, testInfo) => {
  const { mode, menu } = await openModesChat(page, testInfo);
  const notice = page.getByRole("alert").filter({ hasText: "did not switch modes" });
  // Notes the late failure if it reaches the page at all, even for a moment.
  await page.evaluate(() => {
    const harness = window as typeof window & { __lateModeNoticeSeen?: boolean };
    harness.__lateModeNoticeSeen = false;
    new MutationObserver(() => {
      if (Array.from(document.querySelectorAll("[role=alert]"))
        .some((alert) => alert.textContent?.includes("within 10 seconds"))) {
        harness.__lateModeNoticeSeen = true;
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });

  // An older refusal is on screen when the next switch starts.
  await page.evaluate(() => {
    (window as AcpModesWindow).__harnessAcpSetModeError = "the mode is locked during a review";
  });
  await mode("Ask").click();
  await menu.getByRole("option", { name: /^Code/ }).click();
  await expect(notice).toContainText("the mode is locked during a review");

  // The next request waits; the agent reports the mode, then the request fails.
  await holdSetMode(page);
  await page.evaluate(() => {
    (window as AcpModesWindow).__harnessAcpSetModeError = "it did not answer within 10 seconds";
  });
  await mode("Ask").click();
  await menu.getByRole("option", { name: /^Architect/ }).click();
  await expect(mode("Ask")).toHaveAttribute("aria-busy", "true");
  await expect(notice).toHaveCount(0);
  await page.evaluate(() => (window as AcpModesWindow).__harnessAcpAgentMode?.("architect"));
  await expect(mode("Architect")).toBeVisible();
  await releaseSetMode(page);

  // The chip shows the mode the agent reported, and no notice comes back.
  await expect(mode("Architect")).toHaveAttribute("aria-busy", "false");
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => (window as typeof window & { __lateModeNoticeSeen?: boolean }).__lateModeNoticeSeen)).toBe(false);
  await page.evaluate(() => delete (window as AcpModesWindow).__harnessAcpSetModeError);
});

test("the tool calls, plan and thoughts of an ACP agent show in its turn and update in place", async ({ page }, testInfo) => {
  await openAcpChoice(page, true);
  await answerInAcpChat(page);
  await page.evaluate(() => {
    (window as typeof window & { __harnessHoldOrdinaryChat?: boolean }).__harnessHoldOrdinaryChat = true;
  });
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill("Fix the greeting and check the build.");
  await box.press("Enter");
  await expect.poll(() => page.evaluate(() =>
    (window as typeof window & { __harnessChatSends?: unknown[] }).__harnessChatSends?.length,
  )).toBe(2);
  const emit = (deltas: Record<string, unknown>[]) => page.evaluate(async (items) => {
    const sends = (window as typeof window & { __harnessChatSends?: { conversationId: string }[] }).__harnessChatSends ?? [];
    const conversationId = sends.at(-1)?.conversationId;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = await import(modulePath) as Harness;
    for (const delta of items) await harness.emitHarnessEvent("chat_delta", { conversationId, ...delta });
  }, deltas);

  // The deltas are those the Rust ACP adapter sends for tool_call,
  // tool_call_update, plan and agent_thought_chunk.
  const diff = "diff --git a/src/greeting.ts b/src/greeting.ts\n--- a/src/greeting.ts\n+++ b/src/greeting.ts\n@@ -1 +1 @@\n-export const greeting = \"helo\";\n+export const greeting = \"hello\";\n";
  await emit([
    { kind: "task_list", plan: [{ step: "Read the old greeting", status: "in_progress" }] },
    { kind: "task_list", plan: [
      { step: "Fix the greeting", status: "completed" },
      { step: "Build the project", status: "in_progress" },
      { step: "Report the result", status: "pending" },
    ] },
    { kind: "reasoning", text: "The greeting has a typo; fix it, then build." },
    { kind: "tool_call", callId: "acp-edit", toolKind: "acp", command: "Fix the greeting", acpKind: "edit", status: "pending", output: "" },
    { kind: "tool_call", callId: "acp-edit", toolKind: "acp", status: "running", locations: ["src/greeting.ts:1"] },
    { kind: "tool_call", callId: "acp-edit", toolKind: "acp", status: "completed", diff },
    { kind: "tool_call", callId: "acp-build", toolKind: "acp", command: "npm run build", acpKind: "execute", status: "pending", output: "" },
    { kind: "tool_call", callId: "acp-build", toolKind: "acp", status: "failed", output: "src/main.ts:4:1 - error TS2304: Cannot find name 'greet'.\n" },
    { kind: "tool_call", callId: "acp-search", toolKind: "acp", command: "Search for greet", acpKind: "search", status: "running", output: "" },
  ]);

  const plan = page.getByRole("region", { name: "Task progress" });
  await expect(plan).toContainText("1/3");
  await expect(plan.locator("li")).toHaveText(["✓Fix the greeting", "•Build the project", "○Report the result"]);
  await expect(plan).not.toContainText("Read the old greeting");
  // With no choice saved, an ACP thought starts as a closed summary.
  const thought = page.getByText("The greeting has a typo; fix it, then build.");
  await expect(thought).toHaveCount(0);
  await page.getByRole("button", { name: /Reasoning summary/ }).click();
  await expect(thought).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem("halv.reasoning-summary-open"))).toBe("true");

  const edit = page.locator('[data-acp-tool-call="acp-edit"]');
  const build = page.locator('[data-acp-tool-call="acp-build"]');
  const search = page.locator('[data-acp-tool-call="acp-search"]');
  await expect(page.locator("[data-acp-tool-call]")).toHaveCount(3);
  await expect(edit.locator("summary code").first()).toHaveText("Fix the greeting");
  await expect(edit.locator("[data-acp-kind=edit]")).toHaveText("edit");
  await expect(edit.locator("[data-acp-status]")).toHaveCount(0);
  await expect(build.locator("[data-acp-kind=execute]")).toHaveText("execute");
  await expect(build.locator("[data-acp-status=failed]")).toHaveText("failed");
  await expect(search.locator("[data-acp-status=running]")).toHaveText("in progress");

  await edit.locator("> summary").click();
  await expect(edit.locator("[data-acp-location]")).toHaveText("src/greeting.ts:1");
  const file = edit.locator("details", { has: page.locator("summary", { hasText: "src/greeting.ts" }) });
  if (!(await file.evaluate((node) => (node as HTMLDetailsElement).open))) await file.locator("summary").click();
  await expect(file).toContainText('export const greeting = "hello";');
  await build.locator("> summary").click();
  await expect(build).toContainText("Cannot find name 'greet'");
  // The plan stays on top of the turn and would cover the first card: a
  // taller window shows the plan and every card at once.
  await page.setViewportSize({ width: 1280, height: 1500 });
  await page.locator("main").screenshot({ path: testInfo.outputPath("acp-tool-calls-plan-en.png") });

  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  await expect(build.locator("[data-acp-status=failed]")).toHaveText("falhou");
  await expect(search.locator("[data-acp-status=running]")).toHaveText("em andamento");
  await expect(edit.locator("[data-acp-kind=edit]")).toHaveText("edição");
  await page.locator("main").screenshot({ path: testInfo.outputPath("acp-tool-calls-plan-pt-BR.png") });
});

test("an ACP update replaces repeated locations and an empty plan removes the task card", async ({ page }, testInfo) => {
  const keyWarnings: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("same key")) keyWarnings.push(message.text());
  });
  await page.addInitScript(() => localStorage.setItem("halv.reasoning-summary-open", "true"));
  await openAcpChoice(page, true);
  await answerInAcpChat(page);
  await page.evaluate(() => {
    (window as typeof window & { __harnessHoldOrdinaryChat?: boolean }).__harnessHoldOrdinaryChat = true;
  });
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill("Move the helper.");
  await box.press("Enter");
  await expect.poll(() => page.evaluate(() =>
    (window as typeof window & { __harnessChatSends?: unknown[] }).__harnessChatSends?.length,
  )).toBe(2);
  const emit = (deltas: Record<string, unknown>[]) => page.evaluate(async (items) => {
    const sends = (window as typeof window & { __harnessChatSends?: { conversationId: string }[] }).__harnessChatSends ?? [];
    const conversationId = sends.at(-1)?.conversationId;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = await import(modulePath) as Harness;
    for (const delta of items) await harness.emitHarnessEvent("chat_delta", { conversationId, ...delta });
  }, deltas);

  await emit([
    { kind: "task_list", plan: [
      { step: "Move the helper", status: "in_progress" },
      { step: "Update the imports", status: "pending" },
    ] },
    { kind: "reasoning", text: "Move it next to its only caller." },
    { kind: "tool_call", callId: "edit", toolKind: "acp", command: "Move the helper", acpKind: "edit", status: "running", locations: ["src/old.ts:1", "src/old.ts:1"] },
  ]);
  const plan = page.getByRole("region", { name: "Task progress" });
  await expect(plan).toContainText("0/2");
  // A choice the person saved wins over the closed ACP default.
  await expect(page.getByText("Move it next to its only caller.")).toHaveCount(1);
  const edit = page.locator('[data-acp-tool-call="edit"]');
  await edit.locator("> summary").click();
  await expect(edit.locator("[data-acp-location]")).toHaveText(["src/old.ts:1", "src/old.ts:1"]);

  await emit([
    { kind: "task_list", plan: [] },
    { kind: "tool_call", callId: "edit", toolKind: "acp", locations: ["src/new.ts:7"] },
  ]);
  await expect(edit.locator("[data-acp-location]")).toHaveText(["src/new.ts:7"]);
  await expect(plan).toHaveCount(0);
  expect(keyWarnings).toEqual([]);
  await page.locator("main").screenshot({ path: testInfo.outputPath("acp-locations-replaced-plan-cleared-en.png") });
});

test("an ACP agent that could not load the saved session says the earlier context is gone", async ({ page }, testInfo) => {
  await openAcpChoice(page, true);
  await answerInAcpChat(page);
  const notice = "The agent could not restore the previous context after restart. Your chat history is still here.";
  await expect(page.getByText(notice)).toHaveCount(0);
  // The delta the Rust manager sends when session/load fails and
  // session/new starts over.
  await page.evaluate(async () => {
    const sends = (window as typeof window & { __harnessChatSends?: { conversationId: string }[] }).__harnessChatSends ?? [];
    const conversationId = sends.at(-1)?.conversationId;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = await import(modulePath) as Harness;
    await harness.emitHarnessEvent("chat_delta", { conversationId, kind: "delta", nativeContextReset: true });
  });
  const status = page.getByRole("status").filter({ hasText: notice });
  await expect(status).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("acp-load-failed-notice-en.png") });

  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as typeof import("../../src/i18n/runtime.tsx");
    setActiveLocale("pt-BR");
  });
  await expect(page.getByRole("status").filter({ hasText: "O agente não conseguiu" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("acp-load-failed-notice-pt-BR.png") });
});
