import { expect, test } from "@playwright/test";
import { answerInAcpChat, checkComposerChoice, connections, openAcpChoice, showChoice } from "./acpHarness";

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
