import { expect, test, type Page } from "@playwright/test";
import { continueInTerminal } from "./continueInTerminal";
import { activeTab, openFromSearch, openWorkspaceTabsWithShells, strip, stripTab, tabBody, tabKeys } from "./workspaceTabsProbe";

// A message opens a terminal, and the terminal does not take it. The message
// is back in the composer, so the end of the pane must not close the tab.

const CONVERSATION = "audit-release";
const TITLE = "Release checklist";
const TAB = `conversation:${CONVERSATION}`;
const MESSAGE = "Check the release notes";
const REFERENCE = "Alpha";

const CLOSE_SHORTCUT = process.platform === "darwin" ? "Meta+w" : "Control+Shift+w";

const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const pane = (page: Page) => tabBody(page, CONVERSATION).locator(".terminal-pane[data-terminal-session-id]");
const card = (page: Page) => pane(page).locator(".terminal-exit-card");
const reference = (page: Page) => page.getByRole("button", { name: `Remove ${REFERENCE}`, exact: true });
const image = (page: Page) => page.getByRole("button", { name: "Remove layout.png", exact: true });

// The composer ignores a click on Send for 300 ms after a turn. The clock of the harness is fixed,
// so that time never ends, and the messages go with Enter.

/** Opens the conversation beside a text conversation of its project. Its agents get their messages
 *  in `__prompts`, and end at once with `exitCode` unless it is null. */
async function openInTwoTabs(page: Page, exitCode: number | null) {
  await openWorkspaceTabsWithShells(page);
  await openFromSearch(page, "release verification", TITLE, { focusTarget: composer(page) });
  await strip(page).getByRole("button", { name: "New tab" }).click();
  await page.getByRole("menuitem", { name: "Text conversation" }).click();
  await expect(page.locator("article[data-message-id]")).toHaveCount(0);
  await composer(page).fill(REFERENCE);
  await composer(page).press("Enter");
  await expect(page.getByRole("button", { name: "Regenerate", exact: true })).toBeEnabled();
  await stripTab(page, TITLE).click();
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", TAB);
  await continueInTerminal(page);
  await page.evaluate(async ({ ipcPath, mockPath, exitCode }) => {
    const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
    const { exitHarnessTerminal } = (await import(mockPath)) as typeof import("../../src/harness/mock-ipc");
    const prompts: string[] = [];
    Reflect.set(window, "__prompts", prompts);
    const { attach } = ipc.terminal;
    if (exitCode !== null) {
      ipc.terminal.attach = async (args) => ({ ...await attach(args), sequence: 0, scrollback: "" });
    }
    const create = ipc.agent.terminalCreate;
    ipc.agent.terminalCreate = async (args) => {
      prompts.push(args.initialPrompt ?? "");
      const session = await create(args);
      if (exitCode !== null) await exitHarnessTerminal(session.id, { exitCode });
      return session;
    };
  }, { ipcPath: "/src/ipc.ts", mockPath: "/src/harness/mock-ipc.ts", exitCode });
}

const prompts = (page: Page) => page.evaluate(() => Reflect.get(window, "__prompts") as string[]);

async function exitSession(page: Page, sessionId: string, exitCode: number) {
  await page.evaluate(async ({ path, sessionId, exitCode }) => {
    const { exitHarnessTerminal } = (await import(path)) as typeof import("../../src/harness/mock-ipc");
    await exitHarnessTerminal(sessionId, { exitCode });
  }, { path: "/src/harness/mock-ipc.ts", sessionId, exitCode });
}

/** The terminal fails, and its message is back in the composer with a reference and an image. */
async function failToOpen(page: Page) {
  await openInTwoTabs(page, 1);
  await expect(async () => {
    await composer(page).fill(`${MESSAGE} @${REFERENCE}`);
    await page.getByRole("button", { name: `@${REFERENCE} Conversation` }).click({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(reference(page)).toBeVisible();
  await composer(page).press("Enter");
  await expect(card(page)).toBeVisible();
  await expect(composer(page)).toHaveValue(new RegExp(MESSAGE));
  await expect(reference(page)).toBeVisible();
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "layout.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
  });
  await expect(image(page)).toBeVisible();
  expect(await prompts(page)).toHaveLength(1);
  return composer(page).inputValue();
}

/** The conversation shows without its terminal, with the message once in the composer. */
async function expectMessageKept(page: Page, text: string) {
  await expect(pane(page)).toHaveCount(0);
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", TAB);
  await expect(composer(page)).toHaveCount(1);
  await expect(composer(page)).toBeVisible();
  await expect(composer(page)).toHaveValue(text);
  await expect(reference(page)).toHaveCount(1);
  await expect(image(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Edit queued message", exact: true })).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  // Nothing sends the message again by itself.
  expect(await prompts(page)).toHaveLength(1);
}

const CLOSES: Record<string, (page: Page) => Promise<void>> = {
  "Close pane": (page) => card(page).getByRole("button", { name: "Close pane", exact: true }).click(),
  "the pane ×": (page) => pane(page).locator('button[title="Close pane"]').click(),
  "the close shortcut in the composer": async (page) => {
    await composer(page).focus();
    await page.keyboard.press(CLOSE_SHORTCUT);
  },
  "the close shortcut in the pane": async (page) => {
    await card(page).getByRole("button", { name: "Close pane", exact: true }).focus();
    await page.keyboard.press(CLOSE_SHORTCUT);
  },
};

for (const [name, close] of Object.entries(CLOSES)) {
  test(`${name} after a failed terminal keeps the conversation with its message`, async ({ page }) => {
    const text = await failToOpen(page);
    await page.screenshot({ path: test.info().outputPath("failed-terminal.png") });
    await close(page);
    await page.waitForTimeout(500);
    await page.screenshot({ path: test.info().outputPath("after-close.png") });
    await expectMessageKept(page, text);

    // Without a pane, the shortcut closes the tab as before.
    await page.keyboard.press(CLOSE_SHORTCUT);
    await expect(stripTab(page, TITLE)).toHaveCount(0);
  });
}

test("the text alone keeps the conversation open", async ({ page }) => {
  await failToOpen(page);
  await image(page).click();
  await CLOSES["Close pane"](page);
  await expect(pane(page)).toHaveCount(0);
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", TAB);
  await expect(composer(page)).toHaveValue(new RegExp(MESSAGE));
});

test("the image alone keeps the conversation open", async ({ page }) => {
  await failToOpen(page);
  await composer(page).fill("");
  await CLOSES["Close pane"](page);
  await expect(pane(page)).toHaveCount(0);
  await expect(activeTab(page)).toHaveAttribute("data-workspace-tab-key", TAB);
  await expect(image(page)).toBeVisible();
});

test("the last pane closes the tab when the user deleted the message", async ({ page }) => {
  await failToOpen(page);
  await image(page).click();
  await composer(page).fill("");
  await CLOSES["Close pane"](page);
  await expect(stripTab(page, TITLE)).toHaveCount(0);
});

test("the last pane closes the tab when the terminal took the message", async ({ page }) => {
  await openInTwoTabs(page, null);
  await composer(page).fill(MESSAGE);
  await composer(page).press("Enter");
  await expect(pane(page)).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(composer(page)).toHaveCount(0);
  await exitSession(page, (await pane(page).getAttribute("data-terminal-session-id"))!, 1);
  await CLOSES["Close pane"](page);
  await expect(stripTab(page, TITLE)).toHaveCount(0);
  await expect(activeTab(page)).toContainText(REFERENCE);
});

test("Open shell here after a failed terminal keeps the message, also when the shell ends", async ({ page }) => {
  const text = await failToOpen(page);
  const failed = await pane(page).getAttribute("data-terminal-session-id");
  await card(page).getByRole("button", { name: "Open shell here", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(pane(page)).toHaveCount(1);
  await expect(pane(page)).not.toHaveAttribute("data-terminal-session-id", failed!);
  await expect(composer(page)).toHaveCount(1);
  await expect(composer(page)).toHaveValue(text);
  await expect(reference(page)).toHaveCount(1);
  await expect(image(page)).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("shell-after-failure.png") });

  await exitSession(page, (await pane(page).getAttribute("data-terminal-session-id"))!, 0);
  await expectMessageKept(page, text);
  expect(await tabKeys(page)).toContain(TAB);
});
