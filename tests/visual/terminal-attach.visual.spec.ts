import { expect, test, type Page } from "@playwright/test";

async function openInterruptedCodexPane(page: Page, failEveryAttempt: boolean) {
  await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
  await expect(
    page.locator('.conversation-mode-surface .terminal-pane[data-terminal-scene-complete="true"]'),
  ).toHaveCount(3, { timeout: 20_000 });
  await page.clock.install();
  await page.evaluate(async (failEveryAttempt) => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    const original = ipc.terminal.attach;
    let attempts = 0;
    ipc.terminal.attach = (args: { sessionId: string }) => {
      if (args.sessionId.includes("codex")) {
        Reflect.set(window, "__codexAttachAttempts", ++attempts);
        if (attempts === 1 || failEveryAttempt) return new Promise(() => {});
      }
      return original(args);
    };
  }, failEveryAttempt);
  await page.locator('summary[aria-label="Workspace and application menu"]').click();
  await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
  const pane = page.locator('.agent-sessions-overlay .terminal-pane[data-terminal-session-id*="codex"]');
  await expect(pane.getByText("Opening terminal…")).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__codexAttachAttempts"))).toBe(1);
  return pane;
}

test("a stalled Codex snapshot reconnects to the same pane", async ({ page }) => {
  const pane = await openInterruptedCodexPane(page, false);
  const sessionId = await pane.getAttribute("data-terminal-session-id");

  await page.clock.fastForward(10_500);

  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(pane).toHaveAttribute("data-terminal-session-id", sessionId!);
  await expect(pane.getByText("Opening terminal…")).toHaveCount(0);
});

test("a Codex pane reports snapshots that time out twice", async ({ page }) => {
  const pane = await openInterruptedCodexPane(page, true);

  await page.clock.fastForward(10_500);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__codexAttachAttempts"))).toBe(2);
  await page.clock.fastForward(10_500);

  await expect(pane.getByText("Opening terminal…")).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "Timed out while connecting to the terminal." }).first()).toBeVisible();
});
