import { expect, test, type Locator, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

type HarnessWindow = Window & {
  __harnessTerminalWrites?: Array<{ sessionId: string; data: string }>;
};

const TABS_QUERY = "sidebar=projects&ghostty=off";
const F6_SEQUENCE = "\u001b[17~";

async function openTabs(page: Page, flags: string) {
  await openVisualState(page, "workspace-tabs-dark", `flags=${flags}&${TABS_QUERY}`);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}

async function openWithNav(page: Page) {
  await openTabs(page, "projectTree,workspaceTabs,shellTabs,paneKeyboardNav");
}

/** The region that holds focus, as "kind:label". */
function focusedRegion(page: Page) {
  return page.evaluate(() => {
    const region = document.activeElement?.closest<HTMLElement>("[data-pane-region]");
    return region ? `${region.dataset.paneRegion ?? ""}:${region.getAttribute("aria-label") ?? ""}` : "none";
  });
}

function announcement(page: Page) {
  return page.locator("[data-pane-announcer]");
}

async function focusSidebar(page: Page) {
  await page.locator('[data-pane-region="sidebar"] [role="treeitem"][tabindex="0"]').first().focus();
  await expect.poll(() => focusedRegion(page)).toBe("sidebar:Conversation navigation");
}

type RingSides = { top: number; right: number; bottom: number; left: number };

const FULL_RING: RingSides = { top: 100, right: 100, bottom: 100, left: 100 };
const NO_RING: RingSides = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * The percentage of accent pixels on each side of the region, 1 px inside its
 * edge. It reads the painted pixels, because content can cover a ring that the
 * computed style still shows.
 */
async function ringSides(page: Page, region: Locator): Promise<RingSides> {
  const box = (await region.boundingBox())!;
  const png = (await page.screenshot()).toString("base64");
  return page.evaluate(async ({ box, png }) => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const accent = getComputedStyle(document.documentElement)
      .getPropertyValue("--accent").trim().split(/\s+/).map(Number);
    const scale = image.width / window.innerWidth;
    const side = (x: number, y: number, width: number, height: number) => {
      const { data } = context.getImageData(
        Math.round(x * scale), Math.round(y * scale),
        Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)),
      );
      let hits = 0;
      for (let index = 0; index < data.length; index += 4) {
        if (accent.every((value, channel) => Math.abs(data[index + channel] - value) <= 6)) hits++;
      }
      return Math.round((hits / (data.length / 4)) * 100);
    };
    const { x, y, width, height } = box;
    return {
      top: side(x, y + 1, width, 0),
      right: side(x + width - 1, y, 0, height),
      bottom: side(x, y + height - 1, width, 0),
      left: side(x + 1, y, 0, height),
    };
  }, { box, png });
}

async function terminalWrites(page: Page) {
  return page.evaluate(() =>
    ((window as HarnessWindow).__harnessTerminalWrites ?? []).map((write) => write.data).join(""),
  );
}

test("F6 cycles the visible regions, announces each one and wraps", async ({ page }) => {
  await openWithNav(page);
  await focusSidebar(page);

  const expected = [
    "tabs:Tab bar",
    "main:Terminal",
    "side:Task routing",
    "side:Diff rail",
    "sidebar:Conversation navigation",
  ];
  for (const [step, region] of expected.entries()) {
    await page.keyboard.press("F6");
    await expect.poll(() => focusedRegion(page)).toBe(region);
    await expect(announcement(page)).toHaveText(region.split(":")[1]);
    if (step < 3) {
      await page.screenshot({ path: test.info().outputPath(`cycle-${step + 1}-${region.split(":")[0]}.png`) });
    }
  }
});

test("Shift+F6 walks the regions backwards", async ({ page }) => {
  await openWithNav(page);
  await focusSidebar(page);

  await page.keyboard.press("Shift+F6");
  await expect.poll(() => focusedRegion(page)).toBe("side:Diff rail");
  await page.keyboard.press("Shift+F6");
  await expect.poll(() => focusedRegion(page)).toBe("side:Task routing");
  await page.keyboard.press("Shift+F6");
  await expect.poll(() => focusedRegion(page)).toBe("main:Terminal");
});

test("a region gets back the element that last had focus", async ({ page }) => {
  await openWithNav(page);
  await focusSidebar(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const picked = await page.evaluate(() => document.activeElement?.textContent ?? "");
  expect(picked).not.toBe("");

  await page.keyboard.press("F6");
  await expect.poll(() => focusedRegion(page)).toBe("tabs:Tab bar");
  await page.keyboard.press("Shift+F6");
  await expect.poll(() => focusedRegion(page)).toBe("sidebar:Conversation navigation");
  expect(await page.evaluate(() => document.activeElement?.textContent ?? "")).toBe(picked);
});

test("F6 leaves the terminal without writing to it, and other keys still reach it", async ({ page }) => {
  await openWithNav(page);
  const terminal = page.locator('[data-pane-region="main"] .xterm-helper-textarea').first();
  await terminal.focus();
  await page.evaluate(() => { (window as HarnessWindow).__harnessTerminalWrites = []; });

  await page.keyboard.type("ls");
  await expect.poll(() => terminalWrites(page)).toBe("ls");
  await page.keyboard.press("F6");
  await expect.poll(() => focusedRegion(page)).toBe("side:Task routing");
  expect(await terminalWrites(page)).toBe("ls");

  // Shift+F6 returns to the terminal, which shows the keyboard ring.
  await page.keyboard.press("Shift+F6");
  await expect(terminal).toBeFocused();
  const region = page.locator('[data-pane-region="main"]');
  await expect(region).toHaveAttribute("data-pane-keyboard-focus", "");
  expect(await ringSides(page, region)).toEqual(FULL_RING);

  // A click hides the ring again.
  await region.click({ position: { x: 200, y: 200 } });
  await expect(region).not.toHaveAttribute("data-pane-keyboard-focus", "");
  expect(await ringSides(page, region)).toEqual(NO_RING);
});

// WebKitGTK hides :focus-visible on script focus after a click. Chromium does
// not, so these tests check the mark that draws the ring there.
test("F6 after a click in the terminal marks the element that takes focus", async ({ page }) => {
  await openWithNav(page);
  const terminal = page.locator('[data-pane-region="main"]');
  const marked = page.locator("[data-pane-keyboard-focus]");
  const expectMarkedFocus = async (region: string) => {
    await expect.poll(() => focusedRegion(page)).toBe(region);
    await expect(marked).toHaveCount(1);
    await expect(marked).toBeFocused();
  };

  await terminal.click({ position: { x: 200, y: 200 } });
  await expect(marked).toHaveCount(0);
  await page.keyboard.press("F6");
  await expectMarkedFocus("side:Task routing");
  // The rail buttons touch other panes and the window edge, so the ring stays
  // inside each button.
  await expect(marked).toHaveCSS("outline-offset", "-2px");
  await page.keyboard.press("F6");
  await expectMarkedFocus("side:Diff rail");
  await expect(marked).toHaveAccessibleName("Open diff rail");
  await expect(marked).toHaveCSS("outline-style", "solid");
  await expect(marked).toHaveCSS("outline-offset", "-2px");
  await page.screenshot({ path: test.info().outputPath("diff-rail-ring.png") });
  await page.keyboard.press("F6");
  await expectMarkedFocus("sidebar:Conversation navigation");
  await expect(marked).toHaveCSS("outline-style", "none");
  await expect(marked.locator(":scope > .project-tree-row")).toHaveCSS("outline-style", "solid");

  // The mark follows an arrow key in the tree.
  const first = await marked.getAttribute("data-tree-key");
  await page.keyboard.press("ArrowDown");
  await expectMarkedFocus("sidebar:Conversation navigation");
  expect(await marked.getAttribute("data-tree-key")).not.toBe(first);

  await terminal.click({ position: { x: 200, y: 200 } });
  await expect(marked).toHaveCount(0);
  await page.keyboard.press("Shift+F6");
  await expectMarkedFocus("tabs:Tab bar");
  await expect(marked).toHaveCSS("outline-offset", "-2px");
});

// Reproduces the WebKitGTK condition in every engine: no rule of the app
// matches :focus-visible, so only the mark can draw the ring. The browser's own
// ring has the style "auto", not "solid".
test("F6 shows the ring when :focus-visible does not match", async ({ page }) => {
  await openWithNav(page);
  const replaced = await page.evaluate(() => {
    let count = 0;
    for (const style of document.querySelectorAll("style")) {
      const css = style.textContent ?? "";
      if (!css.includes(":focus-visible")) continue;
      count++;
      style.textContent = css.replace(/:focus-visible/g, ".never-focus-visible");
    }
    return count;
  });
  expect(replaced).toBeGreaterThan(0);
  const expectOutline = async (region: string, ring: Locator) => {
    await expect.poll(() => focusedRegion(page)).toBe(region);
    await expect(ring).toHaveCSS("outline-style", "solid");
    await expect(ring).toHaveCSS("outline-width", "2px");
    await expect(ring).toHaveCSS("outline-offset", "-2px");
  };
  const focused = page.locator(":focus");
  const terminal = page.locator('[data-pane-region="main"]');

  await terminal.click({ position: { x: 200, y: 200 } });
  await page.keyboard.press("F6");
  await expectOutline("side:Task routing", focused);
  await page.keyboard.press("F6");
  await expectOutline("side:Diff rail", focused);
  await page.keyboard.press("F6");
  await expectOutline("sidebar:Conversation navigation", focused.locator(":scope > .project-tree-row"));
  await page.keyboard.press("F6");
  await expectOutline("tabs:Tab bar", focused);
  await page.keyboard.press("F6");
  await expect.poll(() => focusedRegion(page)).toBe("main:Terminal");
  expect(await ringSides(page, terminal)).toEqual(FULL_RING);
});

test("a mouse press after F6 removes the mark", async ({ page }) => {
  await openWithNav(page);
  await focusSidebar(page);
  await page.keyboard.press("Shift+F6");
  const button = page.getByRole("button", { name: "Open diff rail", exact: true });
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("outline-style", "solid");

  await button.hover();
  // WebKit on macOS does not focus a button on a mouse press.
  await page.mouse.down();
  await expect(page.locator("[data-pane-keyboard-focus]")).toHaveCount(0);
  // Release outside the button, so the rail stays collapsed.
  await page.mouse.move(400, 400);
  await page.mouse.up();
  await expect(button).toBeVisible();
});

/**
 * Opens a chat in a workspace tab and moves focus to it with F6. The chat takes
 * focus itself, and its header lies on the top edge of the region.
 */
async function focusChatWithF6(page: Page, theme: "dark" | "light" = "dark") {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-chatgpt-only", `flags=defaults&theme=${theme}`);
  const projects = page.getByRole("tree", { name: "Projects" });
  const workspace = projects.locator('[data-tree-key="workspace:primary-2"] > .project-tree-row');
  await workspace.hover();
  await workspace.getByTitle(/^Show history/).click();
  await projects.getByRole("treeitem", { name: /Release checklist/ }).click();
  await expect(page.locator("[data-chat-workspace-header]")).toBeVisible();
  await expect(page.getByText("Build the frontend.")).toBeVisible();
  // The phone hint of the header hangs over the top edge of the chat.
  await page.locator(".header-hint").getByRole("button").click();
  const chat = page.locator('[data-pane-region="main"]');
  for (let step = 0; step < 6; step++) {
    await page.keyboard.press("F6");
    if (await chat.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(chat).toBeFocused();
  await expect.poll(() => ringSides(page, chat)).toEqual(FULL_RING);
  return chat;
}

for (const theme of ["dark", "light"] as const) {
  test(`F6 after a click shows all four sides of the terminal ring (${theme})`, async ({ page }) => {
    await openVisualState(
      page,
      `workspace-tabs-${theme}`,
      `flags=projectTree,workspaceTabs,shellTabs,paneKeyboardNav&${TABS_QUERY}`,
    );
    await page.locator('main[data-workspace-tabs="ready"]').waitFor();
    const terminal = page.locator('[data-pane-region="main"]');
    await terminal.click({ position: { x: 200, y: 200 } });
    expect(await ringSides(page, terminal)).toEqual(NO_RING);

    await page.keyboard.press("F6");
    await expect.poll(() => focusedRegion(page)).toBe("side:Task routing");
    await page.keyboard.press("Shift+F6");
    await expect.poll(() => focusedRegion(page)).toBe("main:Terminal");
    await page.screenshot({ path: test.info().outputPath(`terminal-ring-${theme}.png`) });
    expect(await ringSides(page, terminal)).toEqual(FULL_RING);
  });

  test(`F6 shows all four sides of the chat ring, and a click removes them (${theme})`, async ({ page }) => {
    const chat = await focusChatWithF6(page, theme);
    await page.screenshot({ path: test.info().outputPath(`chat-ring-${theme}.png`) });
    await chat.click({ position: { x: 5, y: 200 } });
    expect(await ringSides(page, chat)).toEqual(NO_RING);
  });
}

test("F6 shows all four sides of the ring of a shell in the terminal panel", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-chatgpt-only", "flags=paneKeyboardNav&ghostty=off");
  await page.keyboard.press("Meta+j");
  const panel = page.locator('[data-pane-region="terminal"]');
  await panel.locator(".terminal-new-shell-button").click();
  const shell = panel.locator(".xterm-helper-textarea").first();
  await shell.focus();
  await page.keyboard.press("F6");
  await expect.poll(() => focusedRegion(page)).not.toBe("terminal:Terminal panel");
  await page.keyboard.press("Shift+F6");
  await expect(shell).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("terminal-panel-ring.png") });
  expect(await ringSides(page, panel)).toEqual(FULL_RING);
});

test("the ring layer lets clicks, text selection and scrolling reach the chat", async ({ page }) => {
  const chat = await focusChatWithF6(page);
  const box = (await chat.boundingBox())!;
  // A layer that takes the pointer makes the region itself the hit target.
  const hits = await chat.evaluate((region) => {
    const { left, top, right, bottom } = region.getBoundingClientRect();
    return [
      [(left + right) / 2, top + 1],
      [right - 1, (top + bottom) / 2],
      [(left + right) / 2, bottom - 1],
      [left + 1, (top + bottom) / 2],
      [(left + right) / 2, (top + bottom) / 2],
    ].map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && hit !== region && region.contains(hit);
    });
  });
  expect(hits).toEqual([true, true, true, true, true]);

  const text = chat.locator("p:visible").first();
  await text.scrollIntoViewIfNeeded();
  await text.evaluate((element) => {
    const spacer = document.createElement("div");
    spacer.style.height = "3000px";
    element.after(spacer);
  });
  const scrollTop = () =>
    chat.evaluate((region) =>
      Math.max(...Array.from(region.querySelectorAll("*"), (element) => element.scrollTop)),
    );
  const before = await scrollTop();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, before > 0 ? -300 : 300);
  await expect.poll(scrollTop).not.toBe(before);

  await text.scrollIntoViewIfNeeded();
  await text.dblclick({ position: { x: 12, y: 8 } });
  expect(await page.evaluate(() => window.getSelection()?.toString().trim())).not.toBe("");
});

test("the chat loses its F6 ring when a click moves focus into an iframe", async ({ page }) => {
  const chat = await focusChatWithF6(page);
  await chat.evaluate((element) => {
    const frame = document.createElement("iframe");
    frame.srcdoc = "<button>Inside</button>";
    frame.style.cssText = "position: fixed; left: 500px; top: 200px; z-index: 9999";
    element.append(frame);
  });
  await page.frameLocator('[data-pane-region="main"] > iframe').getByRole("button", { name: "Inside" }).click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
  expect(await ringSides(page, chat)).toEqual(NO_RING);
});

test("the chat loses its F6 ring when focus is lost", async ({ page }) => {
  const chat = await focusChatWithF6(page);
  await chat.evaluate((element) => element.blur());
  await expect(chat).not.toBeFocused();
  expect(await ringSides(page, chat)).toEqual(NO_RING);
});

test("with the flag off, nothing is marked and F6 still goes to the terminal", async ({ page }) => {
  await openTabs(page, "projectTree,workspaceTabs,shellTabs");
  await expect(page.locator("[data-pane-region]")).toHaveCount(0);
  await expect(announcement(page)).toHaveCount(0);

  const terminal = page.locator(".conversation-mode-stack .xterm-helper-textarea").first();
  await terminal.focus();
  await page.evaluate(() => { (window as HarnessWindow).__harnessTerminalWrites = []; });
  await page.keyboard.press("F6");
  await expect.poll(() => terminalWrites(page)).toBe(F6_SEQUENCE);
  await expect(terminal).toBeFocused();
});

test("a new profile moves between regions with F6 without turning anything on in Labs", async ({ page }) => {
  await openTabs(page, "defaults");
  await focusSidebar(page);
  await page.keyboard.press("F6");
  await expect.poll(() => focusedRegion(page)).toBe("tabs:Tab bar");
  await expect(announcement(page)).toHaveText("Tab bar");
  await page.keyboard.press("Shift+F6");
  await expect.poll(() => focusedRegion(page)).toBe("sidebar:Conversation navigation");

  const terminal = page.locator('[data-pane-region="main"] .xterm-helper-textarea').first();
  await terminal.focus();
  await page.evaluate(() => { (window as HarnessWindow).__harnessTerminalWrites = []; });
  await page.keyboard.press("F6");
  await expect.poll(() => focusedRegion(page)).not.toBe("main:Terminal");
  expect(await terminalWrites(page)).toBe("");
  await page.screenshot({ path: test.info().outputPath("defaults-f6.png") });
});

test("turning region navigation off in Labs gives F6 back to the terminal", async ({ page }) => {
  await openTabs(page, "defaults");
  await focusSidebar(page);
  await page.keyboard.press("Meta+k");
  const search = page.getByRole("combobox", { name: "Search commands" });
  await search.fill("labs-pane-nav");
  await page.locator("#halv-command-option-labs\\.pane_keyboard_nav").click();
  await expect(search).toBeHidden();
  await expect(page.locator("[data-pane-region]")).toHaveCount(0);
  await expect(announcement(page)).toHaveCount(0);

  const terminal = page.locator(".conversation-mode-stack .xterm-helper-textarea").first();
  await terminal.focus();
  await page.evaluate(() => { (window as HarnessWindow).__harnessTerminalWrites = []; });
  await page.keyboard.press("F6");
  await expect.poll(() => terminalWrites(page)).toBe(F6_SEQUENCE);
  await expect(terminal).toBeFocused();
});

test("the composer is a region in a chat", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-chatgpt-only", "flags=paneKeyboardNav");
  await page.getByRole("searchbox", { name: "Search conversations" }).focus();

  const seen: string[] = [];
  for (let step = 0; step < 4; step++) {
    await page.keyboard.press("F6");
    await expect.poll(() => focusedRegion(page)).not.toBe(seen.at(-1) ?? "");
    seen.push(await focusedRegion(page));
  }
  expect(seen).toContain("composer:Message composer");
  await expect(page.getByRole("form", { name: "Message composer" })).toBeVisible();

  while ((await focusedRegion(page)) !== "composer:Message composer") await page.keyboard.press("F6");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("composer.png") });
});

test("the palette lists the region commands with their shortcut only when the flag is on", async ({ page }) => {
  await openWithNav(page);
  await focusSidebar(page);
  await page.keyboard.press("Meta+k");
  const search = page.getByRole("combobox", { name: "Search commands" });
  await search.fill("region");
  const next = page.locator("#halv-command-option-workspace\\.focus_next_region");
  const previous = page.locator("#halv-command-option-workspace\\.focus_previous_region");
  await expect(next).toContainText("focus-next-region");
  await expect(next).toContainText("F6");
  await expect(previous).toContainText(/(⇧|Shift\+)F6/);
  await page.screenshot({ path: test.info().outputPath("palette.png") });

  // Running the command from the palette moves focus once it closes.
  await search.fill("focus-next-region");
  await next.click();
  await expect(search).toBeHidden();
  await expect.poll(() => focusedRegion(page)).toBe("tabs:Tab bar");

  await openTabs(page, "projectTree,workspaceTabs,shellTabs");
  await page.locator('[role="treeitem"][tabindex="0"]').first().focus();
  await page.keyboard.press("Meta+k");
  await search.fill("region");
  await expect(page.locator("#halv-command-option-workspace\\.focus_next_region")).toHaveCount(0);
});

async function openShortcuts(page: Page, flags: string) {
  await page.goto(`/ux-audit.html?state=marketing-app-dark&flags=${flags}`);
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^Preferences/ }).click();
  await settings.getByRole("button", { name: "Open keyboard shortcuts", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("the shortcuts panel lists the region shortcuts and records a bare function key", async ({ page }) => {
  const dialog = await openShortcuts(page, "paneKeyboardNav");
  const row = dialog
    .locator("div.rounded-lg")
    .filter({ has: page.getByText("Focus next region", { exact: true }) });
  const recorder = row.locator("[data-shortcut-recorder]");
  await expect(recorder).toHaveText("F6");
  await expect(dialog.getByText("Focus previous region", { exact: true })).toBeVisible();

  await recorder.click();
  await expect(recorder).toHaveText("Press keys…");
  await page.keyboard.press("F7");
  await expect(recorder).toHaveText("F7");
  await expect(row.getByText("custom", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("shortcuts-panel.png") });
});

test("the shortcuts panel hides the region shortcuts with the flag off", async ({ page }) => {
  const dialog = await openShortcuts(page, "");
  await expect(dialog.getByText("Toggle sidebar", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Focus next region", { exact: true })).toHaveCount(0);
});
