import { expect, test, type Page } from "@playwright/test";
import type { StoredMessage } from "../../src/types";

// DOM assertions only (no baseline). Rewind to here (#1027) puts a user turn
// back in the composer and shows it and the later turns as discarded. Nothing
// is deleted until the next send, Undo brings back the earlier draft, and the
// send removes the discarded turns through storage_truncate_from only: no
// turn revert, so project files stay as they are.

const HARNESS_URL = "/ux-audit.html?scenario=normal";
const CONVERSATION = "Onboarding copy ideas";
const CONVERSATION_ID = "audit-onboarding";
const FIRST_PROMPT = "What should a first-run checklist prioritize?";
const SECOND_PROMPT = "QA_REWIND list the second step";
const REPLACEMENT = "QA_REWIND list the third step instead";
const HALF_DRAFT = "half-written note";
const REPLY_TAIL = "usage footer all use the production rendering path.";
// ChatComposer ignores a submit for 300 ms after a turn ends; a margin is added.
const STOP_CLICK_GRACE_MS = 400;

type Recorder = typeof window & {
  __rewindCommands?: string[];
  __TAURI_INTERNALS__: {
    invoke: (name: string, args?: unknown, options?: unknown) => Promise<unknown>;
  };
};

function invoke<T>(page: Page, command: string, args: Record<string, unknown> = {}) {
  return page.evaluate(
    ({ command, args }) =>
      (window as unknown as Recorder).__TAURI_INTERNALS__.invoke(command, args) as Promise<T>,
    { command, args },
  );
}

async function storedRows(page: Page) {
  return (await invoke<StoredMessage[]>(page, "storage_get_messages", {
    conversationId: CONVERSATION_ID,
  })).map((row) => [row.role, row.role === "user" ? row.content : "reply"]);
}

// Records every IPC call the app makes from here on, by command group and
// method (the app calls the ipc module, not the Tauri bridge).
async function recordCommands(page: Page) {
  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath) as typeof import("../../src/ipc");
    const target = window as unknown as Recorder;
    target.__rewindCommands = [];
    const groups = ipc as unknown as Record<string, Record<string, unknown>>;
    for (const [group, methods] of Object.entries(groups)) {
      for (const [method, call] of Object.entries(methods)) {
        if (typeof call !== "function") continue;
        methods[method] = (...args: unknown[]) => {
          target.__rewindCommands!.push(`${group}.${method}`);
          return (call as (...args: unknown[]) => unknown)(...args);
        };
      }
    }
  });
}

function recordedCommands(page: Page) {
  return page.evaluate(() => (window as unknown as Recorder).__rewindCommands ?? []);
}

function userTurn(page: Page, text: string) {
  return page.locator("article[data-message-id]", { hasText: text });
}

async function rewindTo(page: Page, text: string) {
  // The dense transcript keeps turn actions in the Actions menu.
  // Its trigger takes pointer events only while the turn is hovered.
  const turn = userTurn(page, text);
  await turn.hover();
  await turn.getByRole("button", { name: "Actions", exact: true }).click();
  await turn.getByRole("menuitem", { name: "Rewind to here" }).click();
}

test("Rewind to here reloads the turn, Undo restores the draft, and Send removes only the discarded turns", async ({
  page,
}, testInfo) => {
  await page.goto(HARNESS_URL);
  const sidebarRow = page.locator(".group button", { hasText: CONVERSATION }).first();
  await sidebarRow.waitFor({ timeout: 30_000 });
  await sidebarRow.click();
  const composer = page.getByRole("textbox", { name: "Message" });

  await composer.fill(SECOND_PROMPT);
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(page.locator("article[data-message-id]", { hasText: REPLY_TAIL })).toHaveCount(1, {
    timeout: 15_000,
  });
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  await page.waitForTimeout(STOP_CLICK_GRACE_MS);
  const before = await storedRows(page);
  expect(before).toEqual([
    ["user", FIRST_PROMPT],
    ["assistant", "reply"],
    ["user", SECOND_PROMPT],
    ["assistant", "reply"],
  ]);
  await recordCommands(page);

  // Rewind: the turn's text replaces the draft; it and its reply are
  // discarded, the first turn is not, and nothing is deleted yet.
  await composer.fill(HALF_DRAFT);
  await rewindTo(page, SECOND_PROMPT);
  await expect(composer).toHaveValue(SECOND_PROMPT);
  const banner = page.locator("[data-rewind-banner]");
  await expect(banner).toContainText("Sending removes 2 messages from this conversation.");
  await expect(banner).toContainText("Project files are not changed.");
  const discarded = page.locator("[data-rewind-discarded]");
  await expect(discarded.locator("article[data-message-id]")).toHaveCount(2);
  await expect(discarded).toContainText(SECOND_PROMPT);
  await expect(discarded).not.toContainText(FIRST_PROMPT);
  expect(await discarded.evaluate((node) => (node as HTMLElement).inert)).toBe(true);
  expect(await storedRows(page)).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath("1-rewound.png") });

  // Undo: the earlier draft comes back and the thread is whole again.
  await page.locator("[data-rewind-undo]").click();
  await expect(composer).toHaveValue(HALF_DRAFT);
  await expect(banner).toHaveCount(0);
  await expect(discarded).toHaveCount(0);
  expect(await storedRows(page)).toEqual(before);

  // Rewinding to the first turn discards all four messages.
  await rewindTo(page, FIRST_PROMPT);
  await expect(composer).toHaveValue(FIRST_PROMPT);
  await expect(banner).toContainText("Sending removes 4 messages from this conversation.");
  await page.locator("[data-rewind-undo]").click();
  await expect(composer).toHaveValue(HALF_DRAFT);

  // Rewind and send a changed prompt: the discarded turns leave, the first
  // turn stays, and the new prompt gets its reply.
  await rewindTo(page, SECOND_PROMPT);
  await composer.fill(REPLACEMENT);
  await page.getByRole("button", { name: "Send message" }).first().click();
  await expect(composer).toHaveValue("");
  await expect(userTurn(page, REPLACEMENT)).toHaveCount(1);
  await expect(page.locator("article[data-message-id]", { hasText: REPLY_TAIL })).toHaveCount(1, {
    timeout: 15_000,
  });
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  await expect(userTurn(page, SECOND_PROMPT)).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  expect(await storedRows(page)).toEqual([
    ["user", FIRST_PROMPT],
    ["assistant", "reply"],
    ["user", REPLACEMENT],
    ["assistant", "reply"],
  ]);
  const commands = await recordedCommands(page);
  expect(commands.filter((name) => name === "storage.truncateFrom")).toHaveLength(1);
  expect(commands.filter((name) => /revert/i.test(name))).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("2-sent.png") });
});
