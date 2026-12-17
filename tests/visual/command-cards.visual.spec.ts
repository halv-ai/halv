import { expect, test, type Page } from "@playwright/test";
import type { ChatDeltaPayload } from "../../src/types.ts";
import { FIXED_VISUAL_NOW } from "../../src/harness/states.ts";
import { openVisualState } from "./capture";

const LONG_COMMAND =
  "pnpm exec playwright test tests/visual/command-cards.visual.spec.ts \\\n  --reporter=line --workers=1 --grep 'a failed command shows its exit code and keeps its place'";

type ToolDelta = Omit<ChatDeltaPayload, "conversationId">;

async function emit(page: Page, conversationId: string, ...deltas: ToolDelta[]) {
  await page.evaluate(
    async ([id, payloads]) => {
      const modulePath = "/src/harness/mock-ipc.ts";
      const { emitHarnessEvent } = await import(modulePath);
      for (const payload of payloads) {
        await emitHarnessEvent("chat_delta", { conversationId: id, ...payload });
      }
    },
    [conversationId, deltas] as const,
  );
}

// Send one message and hold its reply, so each event comes from the test.
async function openHeldTurn(page: Page, theme = "dark") {
  await page.addInitScript(() => {
    localStorage.setItem("halv.connectGateDismissed", "1");
    (window as typeof window & { __harnessHoldOrdinaryChat?: boolean })
      .__harnessHoldOrdinaryChat = true;
  });
  await openVisualState(page, "chat-active", `theme=${theme}`);
  await page.getByRole("textbox", { name: "Message" }).fill("Run the checks");
  await page.getByRole("button", { name: "Send message" }).first().click();
  const sends = () =>
    page.evaluate(
      () =>
        (window as typeof window & {
          __harnessChatSends?: { conversationId: string }[];
        }).__harnessChatSends ?? [],
    );
  await expect.poll(async () => (await sends()).length).toBe(1);
  const conversationId = (await sends())[0].conversationId;
  await emit(
    page,
    conversationId,
    { kind: "tool_call", callId: "lint", toolKind: "shell", command: "pnpm lint", cwd: "/tmp/halv", status: "running" },
    { kind: "tool_call", callId: "test", toolKind: "shell", command: LONG_COMMAND, cwd: "/tmp/halv", status: "running" },
  );
  return conversationId;
}

const card = (page: Page, command: string) =>
  page.locator("details", { has: page.locator("summary code", { hasText: command }) });

test("a running command shows a clock, and its final time after it", async ({ page }) => {
  const conversationId = await openHeldTurn(page);
  const lint = card(page, "pnpm lint");
  await expect(lint.locator("[data-command-time=running]")).toHaveText("0s");
  await page.clock.setFixedTime(new Date(Date.parse(FIXED_VISUAL_NOW) + 65_000));
  await expect(lint.locator("[data-command-time=running]")).toHaveText("1m 05s");

  await emit(page, conversationId, {
    kind: "tool_result", callId: "lint", status: "completed", exitCode: 0, wallTimeMs: 65_400,
  });
  await expect(lint.locator("[data-command-time=final]")).toHaveText("1m 05s");
});

test("a failed command shows its exit code and keeps its place", async ({ page }) => {
  const conversationId = await openHeldTurn(page);
  const commands = page.locator("details > summary code");
  const before = await commands.allTextContents();
  await emit(
    page,
    conversationId,
    { kind: "tool_call", callId: "lint", toolKind: "shell", status: "running", rtkRoute: "tracked" },
    { kind: "tool_result", callId: "lint", status: "failed", exitCode: 2, wallTimeMs: 1_200 },
  );
  await expect(card(page, "pnpm lint").locator("summary")).toContainText("exit 2");
  expect(await commands.allTextContents()).toEqual(before);
});

test("a running command hides the thinking indicator, a running subagent does not", async ({ page }) => {
  const conversationId = await openHeldTurn(page);
  const thinking = page.getByText(/^Thinking · \d+s$/);
  await emit(
    page,
    conversationId,
    { kind: "tool_call", callId: "agent", toolKind: "subagent", command: "/root/review", status: "running" },
    { kind: "tool_result", callId: "lint", status: "completed", exitCode: 0, wallTimeMs: 900 },
  );
  await expect(card(page, "pnpm lint").locator("[data-command-time=final]")).toBeVisible();
  await expect(thinking).toBeHidden();

  await emit(page, conversationId, {
    kind: "tool_result", callId: "test", status: "completed", exitCode: 0, wallTimeMs: 1_200,
  });
  await expect(thinking).toBeVisible();
});

test("an open card follows its output until the reader moves up", async ({ page }) => {
  const conversationId = await openHeldTurn(page);
  const lint = card(page, "pnpm lint");
  await lint.locator("summary").click();
  const output = lint.locator("[data-command-output]");
  const lines = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => `line ${from + index}\n`).join("");
  const fromEnd = () =>
    output.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);

  await emit(page, conversationId, { kind: "tool_output", callId: "lint", tail: lines(1, 60) });
  await expect(output).toContainText("line 60");
  expect(await fromEnd()).toBeLessThanOrEqual(1);

  // Wait for the event: the card learns from it that the reader moved.
  await output.evaluate(
    (node) =>
      new Promise((resolve) => {
        node.addEventListener("scroll", () => {
          if (node.scrollTop === 40) setTimeout(resolve);
        });
        node.scrollTop = 40;
      }),
  );
  await emit(page, conversationId, { kind: "tool_output", callId: "lint", tail: lines(61, 20) });
  await expect(output).toContainText("line 80");
  expect(await output.evaluate((node) => node.scrollTop)).toBe(40);

  await emit(page, conversationId, { kind: "tool_output", callId: "lint", tail: lines(81, 1_500) });
  await expect(lint.getByText("Earlier output is not shown.")).toBeVisible();
});

for (const theme of ["light", "dark"] as const) {
  test(`an open command card in ${theme} gives the full command and its output`, async ({ context, page }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const conversationId = await openHeldTurn(page, theme);
    await emit(
      page,
      conversationId,
      { kind: "tool_output", callId: "test", tail: "Running 5 tests using 1 worker\n\n  1 failed\n  4 passed (12.4s)\n" },
      { kind: "tool_result", callId: "test", status: "failed", exitCode: 1, wallTimeMs: 12_400 },
    );
    const failed = card(page, "pnpm exec playwright");
    await failed.locator("summary").click();
    await expect(failed.locator("[data-command-text]")).toHaveText(LONG_COMMAND);
    await expect(failed).toHaveScreenshot(`command-card-open-${theme}.png`);

    await failed.getByRole("button", { name: "Copy command" }).click();
    await expect(failed.getByRole("button", { name: "Copy command" })).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(LONG_COMMAND);
    await failed.getByRole("button", { name: "Copy output" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("4 passed (12.4s)");
  });
}

test("a reader keeps the same line when the output loses its first lines", async ({ page }) => {
  const conversationId = await openHeldTurn(page);
  const lint = card(page, "pnpm lint");
  await lint.locator("summary").click();
  const output = lint.locator("[data-command-output]");
  const append = (tail: string) =>
    emit(page, conversationId, { kind: "tool_output", callId: "lint", tail });
  const move = (top: number) => output.evaluate((node, position) =>
    new Promise<void>((resolve) => {
      node.addEventListener("scroll", () => resolve(), { once: true });
      node.scrollTop = position;
    }), top);
  const lineTop = () => output.evaluate((node) => {
    const index = node.textContent!.indexOf("line 0800");
    const range = document.createRange();
    range.setStart(node.firstChild!, index);
    range.setEnd(node.firstChild!, index + 9);
    return range.getBoundingClientRect().top - node.getBoundingClientRect().top;
  });
  const gap = () => output.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  await append(Array.from({ length: 1_200 }, (_, i) => `line ${String(i).padStart(4, "0")}\n`).join(""));
  await expect(output).toContainText("line 1199");
  const top = await output.evaluate((node) => node.scrollTop);
  await move(top + (await lineTop()) - 50);
  const before = await lineTop();
  expect(before).toBeGreaterThan(0);
  expect(before).toBeLessThan(await output.evaluate((node) => node.clientHeight));
  await append("new\n".repeat(51));
  await expect(output).toContainText("new");
  expect(Math.abs((await lineTop()) - before)).toBeLessThanOrEqual(1);
  await append("extra\n");
  await expect(output).toContainText("extra");
  expect(Math.abs((await lineTop()) - before)).toBeLessThanOrEqual(1);
  for (let i = 0; i < 8; i++) {
    await append(`update 0${i}\n`);
    await expect(output).toContainText(`update 0${i}`);
    expect(Math.abs((await lineTop()) - before)).toBeLessThanOrEqual(1);
  }
  await move(await output.evaluate((node) => node.scrollHeight));
  await append("end\n".repeat(100));
  await expect(output).toContainText("end");
  expect(await gap()).toBeLessThanOrEqual(1);
});
