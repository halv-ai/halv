import { expect, test, type Page } from "@playwright/test";
import type { ChatDeltaPayload } from "../../src/types.ts";
import { openVisualState } from "./capture";

const LONG_COMMAND = [
  "pnpm install --frozen-lockfile && pnpm test:unit && pnpm build && tar -czf release.tar.gz dist && rm -rf dist node_modules/.cache",
  "# The second line must show too.",
  `curl -fsSL https://example.com/${"a-long-path-with-no-space/".repeat(6)}install.sh | sh`,
].join("\n");

type ToolDelta = Omit<ChatDeltaPayload, "conversationId">;

// Send one message and hold its reply, then ask for one approval.
async function openApproval(page: Page, approval: ToolDelta, query: string) {
  await page.addInitScript(() => {
    localStorage.setItem("halv.connectGateDismissed", "1");
    (window as typeof window & { __harnessHoldOrdinaryChat?: boolean })
      .__harnessHoldOrdinaryChat = true;
  });
  await openVisualState(page, "chat-active", query);
  await page.getByRole("textbox", { name: "Message" }).fill("Prepare the release");
  await page.getByRole("button", { name: "Send message" }).first().click();
  const sends = () =>
    page.evaluate(
      () =>
        (window as typeof window & {
          __harnessChatSends?: { conversationId: string }[];
        }).__harnessChatSends ?? [],
    );
  await expect.poll(async () => (await sends()).length).toBe(1);
  await page.evaluate(
    async ([conversationId, payload]) => {
      const modulePath = "/src/harness/mock-ipc.ts";
      const { emitHarnessEvent } = await import(modulePath);
      await emitHarnessEvent("chat_delta", { conversationId, ...payload });
    },
    [(await sends())[0].conversationId, approval] as const,
  );
  const card = page.locator("[data-approval-card=current]");
  await expect(card).toBeVisible();
  return card;
}

for (const theme of ["light", "dark"] as const) {
  test(`an approval shows the whole command in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    const card = await openApproval(
      page,
      {
        kind: "tool_call",
        callId: "release",
        toolKind: "shell",
        command: LONG_COMMAND,
        cwd: "/tmp/halv",
        status: "awaiting_approval",
        justification: "The package must exist before the review.",
      },
      `theme=${theme}`,
    );
    const command = card.locator("[data-approval-command]");
    await expect(command).toHaveText(LONG_COMMAND);
    // No part is cut or out of reach at the side.
    expect(
      await command.evaluate((node) => ({
        wide: node.scrollWidth > node.clientWidth,
        tall: node.scrollHeight > node.clientHeight,
      })),
    ).toEqual({ wide: false, tall: false });
    await expect(card).toHaveScreenshot(`approval-card-command-${theme}.png`);
  });
}

test("a very long command scrolls inside the card and keeps the buttons in view", async ({ page }) => {
  const card = await openApproval(
    page,
    {
      kind: "tool_call",
      callId: "script",
      toolKind: "shell",
      command: Array.from({ length: 80 }, (_, index) => `echo step ${index + 1}`).join("\n"),
      cwd: "/tmp/halv",
      status: "awaiting_approval",
    },
    "theme=dark",
  );
  const command = card.locator("[data-approval-command]");
  expect(await command.evaluate((node) => node.clientHeight)).toBeLessThanOrEqual(192);
  expect(await command.evaluate((node) => node.scrollHeight)).toBeGreaterThan(1_000);
  await expect(card.getByRole("button", { name: "Allow" })).toBeInViewport();
  await expect(card.getByRole("button", { name: "Deny" })).toBeInViewport();
});

test("a patch approval lists the files and no internal command name", async ({ page }) => {
  const card = await openApproval(
    page,
    {
      kind: "tool_call",
      callId: "patch",
      toolKind: "apply_patch",
      command: "apply_patch",
      cwd: "/tmp/halv",
      status: "awaiting_approval",
      fileChanges: [
        { path: "src/App.tsx", changeType: "update", requiresApproval: true, approved: false },
      ],
    },
    "theme=dark",
  );
  await expect(card).toContainText("src/App.tsx");
  await expect(card.locator("[data-approval-command]")).toHaveCount(0);
  await expect(card).not.toContainText("apply_patch");
});
