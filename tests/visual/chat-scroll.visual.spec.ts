import { expect, test, type Page } from "@playwright/test";
import type { ChatDeltaPayload } from "../../src/types.ts";
import { openVisualState } from "./capture";

const JUMP = "Scroll to bottom";
const PARAGRAPH = `${"The reply keeps growing while the reader looks at it. ".repeat(6)}\n\n`;

// The scroller is the parent with its own scroll around the messages.
async function scroller(page: Page) {
  const handle = await page
    .locator("article[data-message-id]")
    .first()
    .evaluateHandle((node) => {
      let parent = node.parentElement;
      while (parent && getComputedStyle(parent).overflowY !== "auto") {
        parent = parent.parentElement;
      }
      if (!parent) throw new Error("The transcript has no scroller.");
      return parent;
    });
  return handle;
}

type Scroller = Awaited<ReturnType<typeof scroller>>;

const fromEnd = (target: Scroller) =>
  target.evaluate((node) =>
    Math.round(node.scrollHeight - node.scrollTop - node.clientHeight),
  );

async function openLongChat(page: Page, query = "") {
  await page.addInitScript(() =>
    localStorage.setItem("halv.connectGateDismissed", "1"),
  );
  await openVisualState(page, "perf-chat", query);
  const target = await scroller(page);
  await expect.poll(() => fromEnd(target)).toBe(0);
  return target;
}

// The harness sends one delta each 120 ms, then ends the turn with an error.
async function streamReply(page: Page, deltas: number) {
  await page.evaluate(
    ([paragraph, count]) => {
      const fixture = window as typeof window & {
        __harnessChatStreamFailure?: unknown;
      };
      fixture.__harnessChatStreamFailure = {
        deltas: Array.from(
          { length: count },
          (_, index) => `Part ${index + 1}. ${paragraph}`,
        ),
        error: "The fixture ends this reply.",
      };
    },
    [PARAGRAPH, deltas] as const,
  );
  await page.getByRole("textbox", { name: "Message" }).fill("Explain the plan");
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(page.getByText("Part 2.")).toBeVisible();
}

test("a reader far from the end can jump to it with no reply running", async ({ page }) => {
  const target = await openLongChat(page);
  const jump = page.getByRole("button", { name: JUMP });
  await expect(jump).toBeHidden();

  await target.evaluate((node) => node.scrollTo({ top: 200 }));
  await expect(jump).toBeVisible();

  await jump.click();
  await expect.poll(() => fromEnd(target)).toBe(0);
  await expect(jump).toBeHidden();
});

test("the transcript follows a reply without a scroll animation", async ({ page }) => {
  const target = await openLongChat(page);
  await streamReply(page, 14);
  await target.evaluate((node) => {
    const log = window as typeof window & { __scrollBehaviors?: string[] };
    log.__scrollBehaviors = [];
    const scrollTo = node.scrollTo.bind(node);
    node.scrollTo = ((options: ScrollToOptions) => {
      log.__scrollBehaviors?.push(options.behavior ?? "auto");
      scrollTo(options);
    }) as typeof node.scrollTo;
  });
  await expect(page.getByText("Part 10.")).toBeVisible();
  const behaviors = await page.evaluate(
    () =>
      (window as typeof window & { __scrollBehaviors?: string[] })
        .__scrollBehaviors ?? [],
  );
  expect(behaviors.length).toBeGreaterThan(3);
  expect(new Set(behaviors)).toEqual(new Set(["auto"]));
  await expect.poll(() => fromEnd(target)).toBe(0);
});

test("a short wheel move up during a reply lets the reader go", async ({ page }) => {
  const target = await openLongChat(page);
  const jump = page.getByRole("button", { name: JUMP });
  await streamReply(page, 24);

  const box = await target.boundingBox();
  if (!box) throw new Error("The transcript has no box.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -40);
  await expect(jump).toBeVisible();
  const held = await target.evaluate((node) => node.scrollTop);
  await expect(page.getByText("Part 12.")).toBeAttached();
  expect(await target.evaluate((node) => node.scrollTop)).toBe(held);

  // The button takes the reader back, and the follow starts again.
  await jump.click();
  await expect(jump).toBeHidden();
  await expect(page.getByText("Part 20.")).toBeVisible();
  await expect.poll(() => fromEnd(target)).toBe(0);
});

type ToolDelta = Omit<ChatDeltaPayload, "conversationId">;

test("tool output keeps the place of a reader who opened a card", async ({ page }) => {
  await page.addInitScript(() => {
    (window as typeof window & { __harnessHoldOrdinaryChat?: boolean })
      .__harnessHoldOrdinaryChat = true;
  });
  const target = await openLongChat(page);
  const jump = page.getByRole("button", { name: JUMP });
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
  const emit = (...deltas: ToolDelta[]) =>
    page.evaluate(
      async ([id, payloads]) => {
        const modulePath = "/src/harness/mock-ipc.ts";
        const { emitHarnessEvent } = await import(modulePath);
        for (const payload of payloads) {
          await emitHarnessEvent("chat_delta", { conversationId: id, ...payload });
        }
      },
      [conversationId, deltas] as const,
    );
  const lines = (name: string) =>
    Array.from({ length: 40 }, (_, index) => `${name} ${index + 1}\n`).join("");
  await emit(
    { kind: "tool_call", callId: "lint", toolKind: "shell", command: "pnpm lint", cwd: "/tmp/halv", status: "running" },
    { kind: "tool_output", callId: "lint", tail: lines("lint") },
    { kind: "tool_result", callId: "lint", status: "completed", exitCode: 0, wallTimeMs: 900 },
    { kind: "tool_call", callId: "test", toolKind: "shell", command: "pnpm test", cwd: "/tmp/halv", status: "running" },
  );
  const card = (command: string) =>
    page
      .locator("details", { has: page.locator("summary", { hasText: command }) })
      .last();
  await expect(card("pnpm test")).toBeVisible();
  await expect.poll(() => fromEnd(target)).toBe(0);

  const header = card("pnpm lint").locator("summary");
  const top = async () => Math.round((await header.boundingBox())?.y ?? -1);
  await header.click();
  await expect(jump).toBeVisible();
  const opened = await top();
  await emit({ kind: "tool_output", callId: "test", tail: lines("test") });
  await card("pnpm test").getByText("test 40").waitFor({ state: "attached" });
  // The follow runs in the frame after the update.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  expect(await top()).toBe(opened);
  await expect(jump).toBeVisible();

  // The closed card brings the end back, and the follow starts again.
  await header.click();
  await expect(jump).toBeHidden();
  await emit({
    kind: "tool_call", callId: "build", toolKind: "shell", command: "pnpm build", cwd: "/tmp/halv", status: "running",
  });
  await expect(card("pnpm build")).toBeInViewport();
  await expect.poll(() => fromEnd(target)).toBe(0);
});

test("a conversation opens again where the reader left it", async ({ page }) => {
  const target = await openLongChat(page);
  await target.evaluate((node) => node.scrollTo({ top: 200 }));
  const jump = page.getByRole("button", { name: JUMP });
  await expect(jump).toBeVisible();
  await page.waitForTimeout(100);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("article[data-message-id]").first().waitFor();
  const reopened = await scroller(page);
  await expect.poll(() => reopened.evaluate((node) => node.scrollTop)).toBe(200);
  await expect(page.getByRole("button", { name: JUMP })).toBeVisible();
});

for (const theme of ["light", "dark"] as const) {
  test(`scroll button in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    const target = await openLongChat(page, `theme=${theme}`);
    await target.evaluate((node) => node.scrollTo({ top: 200 }));
    await expect(page.getByRole("button", { name: JUMP })).toBeVisible();
    // The round edge over the blurred text can change by a few pixels.
    await expect(page).toHaveScreenshot(`chat-scroll-button-${theme}.png`, {
      maxDiffPixels: 40,
    });
  });
}
