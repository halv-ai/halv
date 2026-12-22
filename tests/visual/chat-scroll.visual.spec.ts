import { expect, test, type Page } from "@playwright/test";
import type { ChatDeltaPayload } from "../../src/types.ts";
import { openVisualState } from "./capture";
import { useWebKitGtkShiftTab } from "./webkitGtkKeys";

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

// Starts a turn that stays open: "pnpm lint" is finished, "pnpm test" runs.
async function runCommands(page: Page) {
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
  return { card, conversationId, emit, jump, lines, target };
}

// The follow runs in the frame after the update.
const twoFrames = (page: Page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );

test("tool output keeps the place of a reader who opened a card", async ({ page }) => {
  const { card, emit, jump, lines, target } = await runCommands(page);
  const header = card("pnpm lint").locator("summary");
  const top = async () => Math.round((await header.boundingBox())?.y ?? -1);
  await header.click();
  await expect(jump).toBeVisible();
  const opened = await top();
  await emit({ kind: "tool_output", callId: "test", tail: lines("test") });
  await card("pnpm test").getByText("test 40").waitFor({ state: "attached" });
  await twoFrames(page);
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

type Commands = Awaited<ReturnType<typeof runCommands>>;

// None of these leaves the reader away from the end.
const PRESSES: Record<string, (page: Page, commands: Commands) => Promise<void>> = {
  "Copy": async (page) => {
    const turn = page.locator("article[data-message-id]", { hasText: "Run the checks" });
    await turn.hover();
    await turn.getByRole("button", { name: "Actions", exact: true }).click();
    await turn.getByRole("menuitem", { name: "Copy", exact: true }).click();
    await expect(turn.getByRole("menu")).toBeHidden();
  },
  "a card opened and closed": async (_page, { card, jump }) => {
    const header = card("pnpm lint").locator("summary");
    await header.click();
    await expect(jump).toBeVisible();
    await header.click();
    await expect(jump).toBeHidden();
  },
  "a press released outside the control": async (page, { card }) => {
    await card("pnpm lint").locator("summary").hover();
    await page.mouse.down();
    await page.mouse.move(5, 5);
    await page.mouse.up();
  },
  "a key that only moves the focus": async (page, { card }) => {
    await card("pnpm lint").locator("summary").focus();
    await page.keyboard.press("Tab");
  },
  "a return to the end with the card open": async (page, { card, jump, target }) => {
    await card("pnpm lint").locator("summary").click();
    await expect(jump).toBeVisible();
    await target.evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
    await expect(jump).toBeHidden();
  },
};

for (const [name, press] of Object.entries(PRESSES)) {
  test(`an approval card comes into view after ${name}`, async ({ page }) => {
    const commands = await runCommands(page);
    await press(page, commands);
    await twoFrames(page);
    await commands.emit({
      kind: "tool_call", callId: "push", toolKind: "shell", command: "git push", cwd: "/tmp/halv", status: "awaiting_approval",
    });
    await expect(page.locator('[data-approval-card="current"]')).toBeInViewport({ ratio: 1 });
    await twoFrames(page);
    expect(await fromEnd(commands.target)).toBe(0);
    await expect(commands.jump).toBeHidden();
  });
}

// A fast command answers in the frame of the press, before the follow runs.
const ANSWERS = {
  "in the same task as Allow": "same-task",
  "right after Allow": "next-task",
  // The chat gets shorter, which moves the place up, and then longer than
  // before. The scroll event comes after both.
  "after the approval card is gone": "card-gone",
} as const;

for (const [name, timing] of Object.entries(ANSWERS)) {
  test(`the chat follows the output that comes ${name}`, async ({ page }) => {
    const { conversationId, emit, jump, lines, target } = await runCommands(page);
    const approval = page.locator('[data-approval-card="current"]');
    await emit({
      kind: "tool_call", callId: "push", toolKind: "shell", command: "git push", cwd: "/tmp/halv", status: "awaiting_approval",
    });
    await expect(approval).toBeInViewport({ ratio: 1 });
    await twoFrames(page);
    const answer: ToolDelta[] = [
      { kind: "tool_output", callId: "push", tail: lines("push") },
      { kind: "tool_result", callId: "push", status: "completed", exitCode: 0, wallTimeMs: 9 },
      { kind: "delta", text: `\`\`\`text\n${lines("pushed")}\`\`\`\n` },
    ];
    await approval.getByRole("button", { name: "Allow", exact: true }).evaluate(
      async (button: HTMLElement, [id, payloads, when]) => {
        const modulePath = "/src/harness/mock-ipc.ts";
        const { emitHarnessEvent } = await import(modulePath);
        const { port1, port2 } = new MessageChannel();
        const task = () =>
          new Promise<void>((done) => {
            port1.onmessage = () => done();
            port2.postMessage(null);
          });
        // The whole frame is left for the press and the answer.
        await new Promise((done) => requestAnimationFrame(done));
        await task();
        button.click();
        if (when === "next-task") await new Promise((done) => setTimeout(done));
        if (when === "card-gone") {
          const shown = () => document.querySelector('[data-approval-card="current"]');
          for (let turn = 0; turn < 500 && shown(); turn += 1) await task();
          // WebKit can do this layout by itself between two frames.
          document.body.getBoundingClientRect();
        }
        for (const payload of payloads) {
          await emitHarnessEvent("chat_delta", { conversationId: id, ...payload });
        }
      },
      [conversationId, answer, timing] as const,
    );
    await expect(page.getByText("pushed 40")).toBeAttached();
    await expect(approval).toBeHidden();
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    await expect(jump).toBeHidden();
  });
}

// A delta can be on the page before the follow reaches it. A press in that
// gap opens nothing, so neither that delta nor the output after it is held.
// The packaged app has no navigator.clipboard and copies through a textarea.
for (const [name, fallback] of [["", false], [" through the hidden textarea", true]] as const) {
  test(`a Copy press before the follow reaches the output keeps the follow${name}`, async ({ page }) => {
    if (fallback) {
      await page.addInitScript(() =>
        Object.defineProperty(Navigator.prototype, "clipboard", {
          configurable: true,
          get: () => undefined,
        }),
      );
    } else {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    }
    const { conversationId, emit, jump, lines, target } = await runCommands(page);
    await emit({ kind: "delta", text: "```text\ncopy me\n```\n" });
    const copy = page
      .locator("article[data-message-id]")
      .last()
      .getByRole("button", { name: "Copy", exact: true })
      .first();
    await expect(copy).toBeInViewport({ ratio: 1 });
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    const gap = await copy.evaluate(
      async (button: HTMLElement, [id, payload]) => {
        const modulePath = "/src/harness/mock-ipc.ts";
        const { emitHarnessEvent } = await import(modulePath);
        let scroller = button.parentElement;
        while (scroller && getComputedStyle(scroller).overflowY !== "auto") {
          scroller = scroller.parentElement;
        }
        if (!scroller) throw new Error("The transcript has no scroller.");
        const node = scroller;
        const fromEnd = () => node.scrollHeight - node.scrollTop - node.clientHeight;
        // Mutation records come right after the update, before the next frame.
        const pressed = new Promise<number>((done) => {
          const observer = new MutationObserver(() => {
            if (fromEnd() < 96) return;
            observer.disconnect();
            const distance = fromEnd();
            button.click();
            done(distance);
          });
          observer.observe(node, { characterData: true, childList: true, subtree: true });
        });
        await emitHarnessEvent("chat_delta", { conversationId: id, ...payload });
        return pressed;
      },
      [conversationId, { kind: "delta", text: `\`\`\`text\n${lines("reply")}\`\`\`\n` }] as const,
    );
    expect(gap).toBeGreaterThanOrEqual(96);
    await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeAttached();
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    await expect(jump).toBeHidden();

    // Output after the press is followed too.
    await emit({ kind: "tool_output", callId: "test", tail: lines("test") });
    await page.getByText("test 40").waitFor({ state: "attached" });
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    await expect(jump).toBeHidden();
  });
}

// A press on Copy marks a click in the transcript. Output that comes after it,
// even before the press has settled, is the reply and must be followed.
const LATE_OUTPUT = {
  "in the same task as the press": "same-task",
  "before the next frame": "next-task",
  "two frames after the press": "frames",
} as const;

for (const [name, timing] of Object.entries(LATE_OUTPUT)) {
  test(`output that comes ${name} on Copy is followed`, async ({ page }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const { conversationId, emit, jump, lines, target } = await runCommands(page);
    await emit({ kind: "delta", text: "```text\ncopy me\n```\n" });
    const copy = page
      .locator("article[data-message-id]")
      .last()
      .getByRole("button", { name: "Copy", exact: true })
      .first();
    await expect(copy).toBeInViewport({ ratio: 1 });
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    await copy.evaluate(
      async (button: HTMLElement, [id, payloads, when]) => {
        const modulePath = "/src/harness/mock-ipc.ts";
        const { emitHarnessEvent } = await import(modulePath);
        const frame = () => new Promise((done) => requestAnimationFrame(done));
        await frame();
        button.click();
        if (when === "next-task") await new Promise((done) => setTimeout(done));
        if (when === "frames") {
          await frame();
          await frame();
        }
        for (const payload of payloads) {
          await emitHarnessEvent("chat_delta", { conversationId: id, ...payload });
        }
      },
      [
        conversationId,
        [
          { kind: "tool_output", callId: "test", tail: lines("test") },
          { kind: "delta", text: `More text.\n\n\`\`\`text\n${lines("late")}\`\`\`\n` },
        ],
        timing,
      ] as const,
    );
    await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeAttached();
    await expect(page.getByText("late 40")).toBeAttached();
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    await expect(jump).toBeHidden();

    // A later reply delta, with no other press, is followed as well.
    await emit({ kind: "delta", text: PARAGRAPH.repeat(4) });
    await twoFrames(page);
    expect(await fromEnd(target)).toBe(0);
    await expect(jump).toBeHidden();
  });
}

// The label stays for 1.2 s only, so a slow machine can read it too late.
async function recordCopied(target: Scroller) {
  const record = await target.evaluateHandle((node) => {
    const state = { copied: false };
    new MutationObserver((changes) => {
      for (const { oldValue, target: text } of changes) {
        if (oldValue === "Copy" && text.nodeValue === "Copied" && text.parentElement?.closest("button")) {
          state.copied = true;
        }
      }
    }).observe(node, { characterData: true, characterDataOldValue: true, subtree: true });
    return state;
  });
  return () => record.evaluate((state) => state.copied);
}

// The packaged app has no clipboard API, so a press there also moves the focus
// to a hidden field.
for (const ending of ["done", "error"] as const) {
  test(`Copy, more updates, then the end of the turn (${ending}) keep the follow`, async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      document.execCommand = () => true;
    });
    const target = await openLongChat(page);
    const jump = page.getByRole("button", { name: JUMP });
    if (ending === "error") {
      await page.evaluate((paragraph) => {
        (window as typeof window & { __harnessChatStreamFailure?: unknown })
          .__harnessChatStreamFailure = {
          deltas: Array.from(
            { length: 24 },
            (_, index) => `${paragraph}\`\`\`sh\necho ${index + 1}\n\`\`\`\n\n`,
          ),
          error: "The fixture ends this reply.",
        };
      }, PARAGRAPH);
    }
    await page.getByRole("textbox", { name: "Message" }).fill("Run the checks");
    await page.getByRole("button", { name: "Send message" }).first().click();
    const code = page.getByText(ending === "done" ? "await invoke" : "echo 4").last();
    await code.waitFor({ state: "attached" });
    const copied = await recordCopied(target);
    // A locator click scrolls the button into view first, and that is a move up.
    const point = await target.evaluate((node) => {
      const view = node.getBoundingClientRect();
      const box = [...node.querySelectorAll("button")]
        .filter((button) => button.textContent === "Copy")
        .map((button) => button.getBoundingClientRect())
        .filter((rect) => rect.top > view.top && rect.bottom < view.bottom - 40)
        .at(-1);
      if (!box) throw new Error("No Copy button is in view.");
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.click(point.x, point.y);
    await expect.poll(copied).toBe(true);

    const lastWords = page
      .getByText(ending === "done" ? "use the production rendering path." : "The fixture ends this reply.")
      .last();
    await lastWords.waitFor({ state: "attached" });
    // The stored reply takes the place of the stream, and the footer comes.
    await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
    await page.waitForTimeout(500);
    await expect(lastWords).toBeInViewport();
    expect(await fromEnd(target)).toBe(0);
    await expect(jump).toBeHidden();
  });
}

test("PageUp during a reply lets the reader go", async ({ page }) => {
  const { emit, jump, lines, target } = await runCommands(page);
  await target.evaluate((node) => {
    node.tabIndex = -1;
    node.focus({ preventScroll: true });
  });
  await emit({ kind: "tool_output", callId: "test", tail: lines("test") });
  await page.keyboard.press("PageUp");
  await expect(jump).toBeVisible();
  await emit({ kind: "delta", text: PARAGRAPH });
  await twoFrames(page);
  expect(await fromEnd(target)).toBeGreaterThan(96);
});

// Sends a small delta each 100 ms, so every move comes right after an update.
async function streamSmallDeltas(page: Page, conversationId: string) {
  await page.evaluate(async (id) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(modulePath);
    let count = 0;
    window.setInterval(() => {
      count += 1;
      void emitHarnessEvent("chat_delta", {
        conversationId: id, kind: "delta", text: `word${count} `,
      });
    }, 100);
  }, conversationId);
  await expect(page.getByText("word3 ")).toBeAttached();
}

// The Linux app gives Shift+Tab another key name.
const SHIFT_TAB_ENGINES = ["", " (WebKitGTK key name)"];

for (const engine of SHIFT_TAB_ENGINES) {
  test(`Shift+Tab during a reply keeps the focused control in view${engine}`, async ({ page }) => {
    if (engine) await useWebKitGtkShiftTab(page);
    const { card, conversationId, jump, target } = await runCommands(page);
    await card("pnpm test").locator("summary").focus();
    await streamSmallDeltas(page, conversationId);

    const offScreen: string[] = [];
    let inTranscript = 0;
    for (let press = 1; press <= 12; press += 1) {
      await page.keyboard.press("Shift+Tab");
      // Two or more updates come before the place is read.
      await page.waitForTimeout(250);
      const focus = await target.evaluate((node) => {
        const control = document.activeElement;
        if (!control || !node.contains(control)) return null;
        const view = node.getBoundingClientRect();
        const box = control.getBoundingClientRect();
        return {
          name: control.getAttribute("aria-label") ?? control.textContent?.slice(0, 40),
          visible: box.bottom > view.top && box.top < view.bottom,
        };
      });
      if (!focus) continue;
      inTranscript += 1;
      if (!focus.visible) offScreen.push(`${press}: ${focus.name}`);
    }
    expect(inTranscript).toBeGreaterThan(6);
    expect(offScreen).toEqual([]);
    await expect(jump).toBeVisible();
    expect(await fromEnd(target)).toBeGreaterThan(96);
  });
}

// The browser can move the view before the app receives the scroll event.
async function holdScrollEvents(target: Scroller) {
  const release = await target.evaluateHandle((node) => {
    const hold = (event: Event) => {
      if (event.target === node) event.stopImmediatePropagation();
    };
    window.addEventListener("scroll", hold, true);
    return () => {
      window.removeEventListener("scroll", hold, true);
      node.dispatchEvent(new Event("scroll"));
    };
  });
  return () => release.evaluate((resume) => resume());
}

for (const engine of SHIFT_TAB_ENGINES) {
  test(`Shift+Tab keeps Copy in view when the reply updates before the scroll event${engine}`, async ({ page }) => {
    if (engine) await useWebKitGtkShiftTab(page);
    const { card, emit, jump, target } = await runCommands(page);
    await card("pnpm test").locator("summary").focus();
    await emit({ kind: "delta", text: "First words. " });
    await expect(page.getByText("First words.")).toBeAttached();
    await twoFrames(page);

    const release = await holdScrollEvents(target);
    for (let press = 0; press < 12 && (await fromEnd(target)) < 96; press += 1) {
      await page.keyboard.press("Shift+Tab");
    }
    const copy = page.getByRole("button", { name: "Copy", exact: true }).and(page.locator(":focus"));
    await expect(copy).toBeInViewport();
    await emit({ kind: "delta", text: "More words." });
    await expect(page.getByText("More words.")).toBeAttached();
    await twoFrames(page);
    expect(await jump.isVisible()).toBe(true);
    await expect(copy).toBeInViewport({ timeout: 1 });
    await release();
    await twoFrames(page);
    await expect(copy).toBeInViewport({ timeout: 1 });
    await expect(jump).toBeVisible();
  });
}

test("Find in task goes to its match during a reply", async ({ page }) => {
  const { conversationId, jump } = await runCommands(page);
  await streamSmallDeltas(page, conversationId);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in task" }).fill("root HTML entry");
  await page.waitForTimeout(300);
  await expect(page.locator("[data-task-find-current]")).toBeInViewport({ timeout: 1 });
  await expect(jump).toBeVisible();
});

test("Find in task lets the reader go to another place during a reply", async ({ page }) => {
  const { conversationId, target } = await runCommands(page);
  await streamSmallDeltas(page, conversationId);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in task" }).fill("root HTML entry");
  const match = page.locator("[data-task-find-current]");
  await expect(match).toBeInViewport();

  const box = await target.boundingBox();
  if (!box) throw new Error("The transcript has no box.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1200);
  // Two or more updates come before each time the place is read.
  await page.waitForTimeout(300);
  await expect(match).not.toBeInViewport({ timeout: 1 });
  const held = await target.evaluate((node) => node.scrollTop);
  await page.waitForTimeout(600);
  expect(await target.evaluate((node) => node.scrollTop)).toBe(held);
});

// A follow step that waits for its frame can run before the scroll event.
test("Find in task keeps its match when the follow runs before the scroll event", async ({ page }) => {
  const { emit, jump, target } = await runCommands(page);
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find in task" });
  await expect(find).toBeFocused();
  await twoFrames(page);
  const release = await holdScrollEvents(target);
  await find.fill("root HTML entry");
  for (const text of ["first ", "second "]) {
    await emit({ kind: "delta", text });
    await twoFrames(page);
  }
  await release();
  await twoFrames(page);
  await expect(page.locator("[data-task-find-current]")).toBeInViewport({ timeout: 1 });
  await expect(jump).toBeVisible();
});

test("the next and previous buttons of Find go to their match during a reply", async ({ page }) => {
  const { emit, target } = await runCommands(page);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in task" }).fill("root HTML");
  const match = page.locator("[data-task-find-current]");
  const id = () => match.getAttribute("data-message-id");
  await expect(match).toBeInViewport();
  const first = await id();
  for (const name of ["Next match", "Previous match"]) {
    // The reader is at another place when they ask for the match.
    await target.evaluate((node) => node.scrollTo({ top: 0 }));
    await twoFrames(page);
    await page.getByRole("button", { name }).click();
    for (const text of ["more ", "words "]) {
      await emit({ kind: "delta", text });
      await twoFrames(page);
    }
    await expect(match).toBeInViewport({ timeout: 1 });
    if (name === "Next match") expect(await id()).not.toBe(first);
  }
  expect(await id()).toBe(first);
});

test("a match near the end stays in view while the reply grows", async ({ page }) => {
  const { emit, jump } = await runCommands(page);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in task" }).fill("Run the checks");
  const match = page.locator("[data-task-find-current]");
  await expect(match).toBeInViewport();
  for (let update = 0; update < 3; update += 1) {
    await emit({ kind: "delta", text: PARAGRAPH.repeat(3) });
    await twoFrames(page);
  }
  await expect(match).toBeInViewport({ timeout: 1 });
  await expect(jump).toBeVisible();

  // The button starts the follow again, also with Find open.
  await jump.click();
  await expect(jump).toBeHidden();
  await emit({ kind: "delta", text: PARAGRAPH.repeat(3) });
  await expect(match).not.toBeInViewport();
  await expect(jump).toBeHidden();
});

// The browser can move the place up on its own right after an update. That is
// not the reader, so it must not end the follow.
test("a move up that the page makes after Copy keeps the follow", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const { conversationId, emit, jump, lines, target } = await runCommands(page);
  await emit({ kind: "delta", text: "```text\ncopy me\n```\n" });
  const copy = page
    .locator("article[data-message-id]")
    .last()
    .getByRole("button", { name: "Copy", exact: true })
    .first();
  await expect(copy).toBeInViewport({ ratio: 1 });
  await copy.click();
  await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeAttached();
  // Later output after the press is followed.
  await emit({ kind: "tool_output", callId: "test", tail: lines("test") });
  await twoFrames(page);
  expect(await fromEnd(target)).toBe(0);

  await target.evaluate(
    async (node, [id, tail]) => {
      const modulePath = "/src/harness/mock-ipc.ts";
      const { emitHarnessEvent } = await import(modulePath);
      // The update is on the page, and the browser moves the place up before
      // the next frame.
      const moved = new Promise<void>((done) => {
        const observer = new MutationObserver(() => {
          if (!node.textContent?.includes("The last words.")) return;
          observer.disconnect();
          node.scrollTop -= 40;
          done();
        });
        observer.observe(node, { characterData: true, childList: true, subtree: true });
      });
      await emitHarnessEvent("chat_delta", { conversationId: id, kind: "delta", text: tail });
      await moved;
    },
    [conversationId, `\n\nThe last words.\n\n\`\`\`text\n${lines("end")}\`\`\`\n`] as const,
  );
  await page.getByText("end 40").waitFor({ state: "attached" });
  await twoFrames(page);
  expect(await fromEnd(target)).toBe(0);
  await expect(jump).toBeHidden();

  // A wheel move up is still the reader's, and it ends the follow.
  const box = await target.boundingBox();
  if (!box) throw new Error("The transcript has no box.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -400);
  await expect(jump).toBeVisible();
});

test("a shorter view keeps the end in view while it follows", async ({ page }) => {
  const { jump, target } = await runCommands(page);
  // The composer grows at the end of a turn: no new content, no scroll event.
  await target.evaluate((node) => {
    node.style.flex = "none";
    node.style.height = `${node.clientHeight - 120}px`;
  });
  await twoFrames(page);
  await expect.poll(() => fromEnd(target)).toBe(0);
  await expect(jump).toBeHidden();
});

test("a card opened before its output stays in view when the output comes", async ({ page }) => {
  const { card, emit, lines, target } = await runCommands(page);
  const running = card("pnpm test");
  const header = running.locator("summary");
  const top = async () => Math.round((await header.boundingBox())?.y ?? -1);
  const closed = await top();
  await header.click();
  await twoFrames(page);
  // A small card leaves the end in reach, and opening it moves nothing.
  expect(await top()).toBe(closed);

  await emit({ kind: "tool_output", callId: "test", tail: lines("test") });
  await running.getByText("test 40").waitFor({ state: "attached" });
  await twoFrames(page);
  await expect(running).toBeInViewport({ ratio: 1 });
  expect(await fromEnd(target)).toBe(0);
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
