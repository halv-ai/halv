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
// `width` applies after the send: the harness does not open in a narrow window.
async function openApproval(page: Page, approval: ToolDelta, query: string, width?: number) {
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
  if (width) await page.setViewportSize({ width, height: 720 });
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
  expect(await command.evaluate((node) => node.clientHeight)).toBeLessThanOrEqual(240);
  expect(await command.evaluate((node) => node.scrollHeight)).toBeGreaterThan(1_000);
  await expect(card.getByRole("button", { name: "Allow" })).toBeInViewport();
  await expect(card.getByRole("button", { name: "Deny" })).toBeInViewport();
});

// The text wraps to more lines in a narrow card, and the box then ends between
// two lines. The last command must not stay hidden without a sign.
const HIDDEN_TAIL = [
  "pnpm install --frozen-lockfile && pnpm test:unit && pnpm build && tar -czf release.tar.gz dist && rm -rf dist node_modules/.cache",
  "# second line",
  `curl -fsSL https://example.com/${"a-long-path-with-no-space/".repeat(8)}install.sh | sh`,
  "export TOKEN_FILE=/tmp/x; ./deploy --env=prod --region=sa-east-1 --confirm --very-long-flag-name-that-wraps-on-narrow-cards=true",
].join("\n");

for (const theme of ["light", "dark"] as const) {
  test(`a command with a hidden end says that there is more in ${theme}`, async ({ page }) => {
    const card = await openApproval(
      page,
      {
        kind: "tool_call",
        callId: "deploy",
        toolKind: "shell",
        command: HIDDEN_TAIL,
        cwd: "/tmp/halv",
        status: "awaiting_approval",
      },
      `theme=${theme}`,
      480,
    );
    const command = card.locator("[data-approval-command]");
    const more = card.locator("[data-approval-more]");
    const showAll = card.getByRole("button", { name: "Show the full text" });
    const hidden = () =>
      command.evaluate((node) => node.scrollHeight - node.clientHeight);
    expect(await hidden()).toBeGreaterThan(1);
    await expect(more).toBeVisible();
    await expect(showAll).toBeInViewport();
    await expect(card).toHaveScreenshot(`approval-card-more-${theme}.png`);

    // At the end, the fade does not cover the last line.
    await command.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect(more).toHaveCount(0);
    await expect(showAll).toBeVisible();

    await showAll.click();
    await expect.poll(hidden).toBeLessThanOrEqual(1);
    await expect(more).toHaveCount(0);
    await expect(showAll).toHaveCount(0);
  });
}

test("a card that becomes narrow starts to say that there is more", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  const card = await openApproval(
    page,
    {
      kind: "tool_call",
      callId: "deploy",
      toolKind: "shell",
      command: HIDDEN_TAIL,
      cwd: "/tmp/halv",
      status: "awaiting_approval",
    },
    "theme=dark",
  );
  const command = card.locator("[data-approval-command]");
  expect(
    await command.evaluate((node) => node.scrollHeight - node.clientHeight),
  ).toBeLessThanOrEqual(1);
  await expect(card.locator("[data-approval-more]")).toHaveCount(0);
  await page.setViewportSize({ width: 480, height: 720 });
  await expect(card.locator("[data-approval-more]")).toBeVisible();
  // Enter still approves: the new button takes no focus by itself.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
});

test("Enter held on the full text button opens the text and does not approve", async ({ page }) => {
  const card = await openApproval(
    page,
    {
      kind: "tool_call",
      callId: "deploy",
      toolKind: "shell",
      command: HIDDEN_TAIL,
      cwd: "/tmp/halv",
      status: "awaiting_approval",
    },
    "theme=dark",
    480,
  );
  const command = card.locator("[data-approval-command]");
  const showAll = card.getByRole("button", { name: "Show the full text" });
  await showAll.focus();
  // A second down without an up is a key repeat. The button is gone by then,
  // so the repeat goes to the shortcuts of the window.
  await page.keyboard.down("Enter");
  await expect(showAll).toHaveCount(0);
  await expect(command).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.waitForTimeout(250);
  await expect(card).toBeVisible();
  expect(
    await command.evaluate((node) => node.scrollHeight - node.clientHeight),
  ).toBeLessThanOrEqual(1);

  // A new press is a decision.
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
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
