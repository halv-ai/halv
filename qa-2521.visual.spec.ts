import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { connections, openAcpChoice, showChoice } from "./acpHarness";

// QA probe for PR #393 (ACP session modes). Throwaway spec, not committed.

type W = typeof window & {
  __harnessAcpModes?: unknown;
  __harnessAcpAgentMode?: (modeId: string) => void;
  __harnessAcpSetModeError?: string;
  __harnessChatSends?: Record<string, unknown>[];
  __qaSetModeDelayMs?: number;
  __qaSetModeLateError?: string;
  __qaSetModeCalls?: unknown[];
};

const MODES = {
  currentModeId: "ask",
  revision: 1,
  availableModes: [
    { id: "ask", name: "Ask", description: "Asks before it edits a file or runs a command." },
    { id: "code", name: "Code", description: "Edits files and runs commands without asking." },
    { id: "architect", name: "Architect", description: "Plans the change without touching files." },
  ],
};

const log: Record<string, unknown> = {};
function note(testInfo: TestInfo, key: string, value: unknown) {
  log[key] = value;
  console.log(`QA ${testInfo.title.slice(0, 24)} | ${key}: ${JSON.stringify(value)}`);
}

// Delay / late error for agent_acp_set_mode, and a call log, patched into the harness.
async function patchHarness(page: Page) {
  await page.route("**/src/harness/mock-ipc.ts*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    const re = /this\.switchAcpMode\(session, modeId\);\s*return null;/;
    if (re.test(body)) {
      body = body.replace(re, `(window.__qaSetModeCalls ??= []).push({ sessionId: stringArg(args, "sessionId"), modeId, at: Date.now() });
        const qaDelay = window.__qaSetModeDelayMs ?? 0;
        if (qaDelay) return new Promise((resolve, reject) => setTimeout(() => {
          const late = window.__qaSetModeLateError;
          if (late) { reject(new Error(late)); return; }
          this.switchAcpMode(session, modeId); resolve(null);
        }, qaDelay));
        this.switchAcpMode(session, modeId);
        return null;`);
    } else {
      throw new Error("QA patch: needle not found in mock-ipc.ts");
    }
    await route.fulfill({ response, body });
  });
}

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (l) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as { setActiveLocale(l: string): void };
    setActiveLocale(l);
  }, locale);
}

async function shot(page: Page, testInfo: TestInfo, name: string, above = 260) {
  const composer = page.locator(".chat-composer").first();
  const box = (await composer.boundingBox())!;
  await page.screenshot({
    path: testInfo.outputPath(name),
    clip: { x: box.x, y: Math.max(0, box.y - above), width: box.width, height: box.height + Math.min(above, box.y) },
  });
}

async function composerState(page: Page) {
  return page.evaluate(() => {
    const composer = document.querySelector(".chat-composer");
    const buttons = [...(composer?.querySelectorAll("button") ?? [])]
      .filter((b) => (b as HTMLElement).offsetParent !== null)
      .map((b) => b.getAttribute("aria-label") || b.textContent?.trim() || "")
      .filter(Boolean);
    const access = document.querySelector("[data-access-mode]");
    return {
      acpMode: document.querySelector("[data-acp-mode]")?.getAttribute("data-acp-mode") ?? null,
      segment: [...document.querySelectorAll(".chat-composer [role=radio]")].map((r) => `${r.getAttribute("aria-label")}=${r.getAttribute("aria-checked")}`).join(","),
      access: access ? { mode: access.getAttribute("data-access-mode"), text: access.textContent?.trim() } : null,
      buttons,
    };
  });
}

async function chipOverflow(page: Page) {
  return page.evaluate(() => {
    const out: Record<string, unknown>[] = [];
    for (const el of document.querySelectorAll<HTMLElement>("[data-acp-mode] button, [data-acp-mode] [role=listbox], [data-acp-mode] [role=listbox] *, [role=alert]")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== "ellipsis" && getComputedStyle(el).overflow === "visible") {
        out.push({ tag: el.tagName, cls: el.className.slice(0, 40), text: el.textContent?.slice(0, 40), sw: el.scrollWidth, cw: el.clientWidth });
      }
      if (r.right > window.innerWidth + 0.5 || r.left < -0.5) out.push({ offscreen: true, text: el.textContent?.slice(0, 40), left: r.left, right: r.right, vw: window.innerWidth });
    }
    const chip = document.querySelector<HTMLElement>("[data-acp-mode] > button");
    const name = chip?.querySelector<HTMLElement>(".truncate");
    return { issues: out, chip: chip ? { w: chip.getBoundingClientRect().width, nameTruncated: name ? name.scrollWidth > name.clientWidth : null } : null };
  });
}

/** answerInAcpChat, with a check of the composer before the first message. */
async function firstAcpMessage(page: Page, testInfo: TestInfo, prefix: string) {
  const command = await connections(page);
  await command.fill("gemini --experimental-acp");
  await command.press("Enter");
  await expect.poll(() => page.evaluate(async () => {
    const api = (window as typeof window & { __TAURI_INTERNALS__: { invoke(name: string): Promise<{ acpCommand: string }> } }).__TAURI_INTERNALS__;
    return (await api.invoke("preferences_get")).acpCommand;
  })).toBe("gemini --experimental-acp");
  await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
  await (await showChoice(page)).click();
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(box).toHaveAttribute("placeholder", /^Describe a task for /);
  await page.waitForTimeout(400);
  note(testInfo, `${prefix}beforeFirstMessage`, await composerState(page));
  expect(await page.locator("[data-acp-mode]").count()).toBe(0);
  await shot(page, testInfo, `${prefix}01-before-first-message.png`);
  await box.fill("What languages does this project use? Run the tests if you can.");
  await box.press("Enter");
  await expect(page.getByText("The project uses TypeScript and Rust.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
}

test("baseline: ACP conversation composer (main and PR)", async ({ page }, testInfo) => {
  await patchHarness(page);
  await openAcpChoice(page, true);
  await page.evaluate((m) => { (window as W).__harnessAcpModes = m; }, MODES);
  await firstAcpMessage(page, testInfo, "base-");
  await page.waitForTimeout(500);
  note(testInfo, "base-afterFirstMessage", await composerState(page));
  await shot(page, testInfo, "base-02-after-first-message-en.png");
  await page.screenshot({ path: testInfo.outputPath("base-03-full-en.png") });
  await setLocale(page, "pt-BR");
  await page.waitForTimeout(300);
  await shot(page, testInfo, "base-04-after-first-message-pt-BR.png");
});

test("PR: chip after first message, switch, agent switch, refusal, access unchanged", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  await patchHarness(page);
  await openAcpChoice(page, true);
  await page.evaluate((m) => { (window as W).__harnessAcpModes = m; }, MODES);
  await firstAcpMessage(page, testInfo, "pr-");
  const chip = (name: string) => page.getByRole("button", { name: `The agent's own mode: ${name}`, exact: true });
  await expect(chip("Ask")).toBeVisible();
  const s0: Awaited<ReturnType<typeof composerState>> = await composerState(page);
  const send0 = await page.evaluate(() => (window as W).__harnessChatSends?.at(-1));
  note(testInfo, "afterFirstMessage", s0);
  await shot(page, testInfo, "pr-02-chip-en.png");

  // List: current marked, names + descriptions.
  await chip("Ask").click();
  const menu = page.getByRole("listbox", { name: "Modes of the ACP agent" });
  await expect(menu.getByRole("option")).toHaveCount(3);
  await expect(menu.getByRole("option", { name: /^Ask/ })).toHaveAttribute("aria-selected", "true");
  await expect(menu.getByRole("option", { name: /^Code/ })).toHaveAttribute("aria-selected", "false");
  note(testInfo, "menuText", await menu.innerText());
  note(testInfo, "overflow-menu-en", await chipOverflow(page));
  await shot(page, testInfo, "pr-03-menu-en.png");

  // Switch with a slow agent: chip stays on Ask, busy, until the agent accepts.
  await page.evaluate(() => { (window as W).__qaSetModeDelayMs = 1500; });
  await menu.getByRole("option", { name: /^Code/ }).click();
  await page.waitForTimeout(250);
  const pending = await page.evaluate(() => {
    const b = document.querySelector<HTMLButtonElement>("[data-acp-mode] > button")!;
    return { mode: b.parentElement!.getAttribute("data-acp-mode"), label: b.getAttribute("aria-label"), busy: b.getAttribute("aria-busy"), disabled: b.disabled, text: b.textContent };
  });
  note(testInfo, "pendingSwitch", pending);
  expect(pending.mode).toBe("ask");
  expect(pending.busy).toBe("true");
  await shot(page, testInfo, "pr-04-switch-pending-en.png");
  await expect(chip("Code")).toBeVisible();
  note(testInfo, "setModeCalls", await page.evaluate(() => (window as W).__qaSetModeCalls));
  await page.evaluate(() => { (window as W).__qaSetModeDelayMs = 0; });
  await shot(page, testInfo, "pr-05-switched-code-en.png");

  // Same mode again sends nothing.
  await chip("Code").click();
  await menu.getByRole("option", { name: /^Code/ }).click();
  note(testInfo, "callsAfterSameMode", (await page.evaluate(() => (window as W).__qaSetModeCalls))?.length);

  // Agent switches on its own.
  await page.evaluate(() => (window as W).__harnessAcpAgentMode?.("architect"));
  await expect(chip("Architect")).toBeVisible();
  await shot(page, testInfo, "pr-06-agent-switched-architect-en.png");

  // Refusal.
  await page.evaluate(() => { (window as W).__harnessAcpSetModeError = "the mode is locked during a review"; });
  await chip("Architect").click();
  await menu.getByRole("option", { name: /^Ask/ }).click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("The ACP agent did not switch modes: the mode is locked during a review");
  await expect(chip("Architect")).toBeVisible();
  note(testInfo, "overflow-alert-en", await chipOverflow(page));
  await shot(page, testInfo, "pr-07-refusal-en.png");
  await page.getByRole("button", { name: "Dismiss error" }).click();
  await expect(alert).toHaveCount(0);
  await expect(chip("Architect")).toBeVisible();
  await page.evaluate(() => { delete (window as W).__harnessAcpSetModeError; });

  // Composer in Agent mode: Halv's access chip shows; switching the ACP mode leaves it alone.
  const agentRadio = page.getByRole("radio", { name: "Agent", exact: true }).first();
  note(testInfo, "agentRadio", { disabled: await agentRadio.isDisabled(), title: await agentRadio.getAttribute("title"), checked: await agentRadio.getAttribute("aria-checked") });
  if (!(await agentRadio.isDisabled())) await agentRadio.click();
  await page.waitForTimeout(300);
  const accessA = await composerState(page);
  note(testInfo, "agentModeAccessBefore", accessA);
  await shot(page, testInfo, "pr-07b-agent-mode-access-en.png");
  await chip("Architect").click();
  await menu.getByRole("option", { name: /^Code/ }).click();
  await expect(chip("Code")).toBeVisible();
  await page.evaluate(() => (window as W).__harnessAcpAgentMode?.("architect"));
  await expect(chip("Architect")).toBeVisible();
  const accessB = await composerState(page);
  note(testInfo, "agentModeAccessAfter", accessB);
  expect(accessB.access).toEqual(accessA.access);
  await shot(page, testInfo, "pr-07c-agent-mode-access-after-switch-en.png");
  const chatRadio = page.getByRole("radio", { name: "Chat", exact: true }).first();
  if (!(await chatRadio.isDisabled())) await chatRadio.click();
  await page.waitForTimeout(200);
  s0.access = (await composerState(page)).access;

  // Access Halv applies, unchanged; next send carries the same options.
  const s1 = await composerState(page);
  note(testInfo, "afterSwitches", s1);
  expect(s1.access).toEqual(s0.access);
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill("Second turn");
  await box.press("Enter");
  await expect.poll(() => page.evaluate(() => (window as W).__harnessChatSends?.length)).toBeGreaterThan(1);
  const send1 = await page.evaluate(() => (window as W).__harnessChatSends?.at(-1));
  const strip = (s: Record<string, unknown> | undefined) => {
    const c = { ...(s ?? {}) };
    for (const k of Object.keys(c)) if (/message|content|text|prompt|id$|Id$|at$|At$/i.test(k) && k !== "conversationId") delete c[k];
    return c;
  };
  note(testInfo, "send0", strip(send0));
  note(testInfo, "send1", strip(send1));
  expect(strip(send1)).toEqual(strip(send0));
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await expect(chip("Architect")).toBeVisible();
  note(testInfo, "chipAfterSecondTurn", await composerState(page));

  // Late accept after a timeout error (review caveat 3).
  await page.evaluate(() => { (window as W).__qaSetModeDelayMs = 300; (window as W).__qaSetModeLateError = "it did not answer within 10 seconds"; });
  await chip("Architect").click();
  await menu.getByRole("option", { name: /^Code/ }).click();
  await expect(alert).toContainText("did not answer within 10 seconds");
  await page.evaluate(() => { delete (window as W).__qaSetModeLateError; (window as W).__qaSetModeDelayMs = 0; (window as W).__harnessAcpAgentMode?.("code"); });
  await expect(chip("Code")).toBeVisible();
  note(testInfo, "lateAccept", { alertStillVisible: await alert.count(), state: await composerState(page) });
  await shot(page, testInfo, "pr-08-late-accept-notice-stays-en.png");
  await page.getByRole("button", { name: "Dismiss error" }).click();

  // pt-BR and es.
  for (const locale of ["pt-BR", "es"]) {
    await setLocale(page, locale);
    const chipLocale = page.locator("[data-acp-mode] > button");
    await expect(chipLocale).toBeVisible();
    note(testInfo, `chip-${locale}`, { label: await chipLocale.getAttribute("aria-label"), text: await chipLocale.innerText() });
    await shot(page, testInfo, `pr-10-chip-${locale}.png`);
    await chipLocale.click();
    const lb = page.getByRole("listbox");
    await expect(lb).toBeVisible();
    note(testInfo, `menu-${locale}`, { label: await lb.getAttribute("aria-label"), text: await lb.innerText() });
    note(testInfo, `overflow-menu-${locale}`, await chipOverflow(page));
    await shot(page, testInfo, `pr-11-menu-${locale}.png`);
    await page.keyboard.press("Escape");
    await page.evaluate(() => { (window as W).__harnessAcpSetModeError = "the mode is locked during a review"; });
    await chipLocale.click();
    await lb.getByRole("option").first().click();
    await expect(page.getByRole("alert")).toBeVisible();
    note(testInfo, `alert-${locale}`, await page.getByRole("alert").innerText());
    note(testInfo, `overflow-alert-${locale}`, await chipOverflow(page));
    await shot(page, testInfo, `pr-12-refusal-${locale}.png`);
    await page.getByRole("alert").getByRole("button").first().click();
    await page.evaluate(() => { delete (window as W).__harnessAcpSetModeError; });
  }
  await setLocale(page, "en");
  note(testInfo, "consoleErrors", errors);
});

test("PR: keyboard", async ({ page }, testInfo) => {
  await patchHarness(page);
  await openAcpChoice(page, true);
  await page.evaluate((m) => { (window as W).__harnessAcpModes = m; }, MODES);
  await firstAcpMessage(page, testInfo, "kb-");
  const trigger = page.locator("[data-acp-mode] > button");
  await expect(trigger).toBeVisible();
  const active = () => page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return a ? (a.getAttribute("aria-label") || a.getAttribute("role") || a.tagName) + (a.closest("[data-acp-mode]") ? " [acp]" : "") : null;
  });
  await page.getByRole("textbox", { name: "Message", exact: true }).focus();
  const walk: (string | null)[] = [];
  let reached = -1;
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Tab");
    const a = await active();
    walk.push(a);
    if (a?.startsWith("The agent's own mode")) { reached = i + 1; break; }
  }
  note(testInfo, "tabWalk", walk);
  note(testInfo, "tabsToChip", reached);
  expect(reached).toBeGreaterThan(0);
  const ring = await trigger.evaluate((el) => { const cs = getComputedStyle(el); return { outline: cs.outlineStyle + " " + cs.outlineWidth + " " + cs.outlineColor, boxShadow: cs.boxShadow, focusVisible: el.matches(":focus-visible") }; });
  note(testInfo, "focusRing", ring);
  await shot(page, testInfo, "kb-01-chip-focused-en.png");
  await page.keyboard.press("Enter");
  const lb = page.getByRole("listbox", { name: "Modes of the ACP agent" });
  await expect(lb).toBeVisible();
  note(testInfo, "afterEnter", { open: await trigger.getAttribute("aria-expanded"), active: await active() });
  await page.keyboard.press("Escape");
  await expect(lb).toHaveCount(0);
  note(testInfo, "afterEscape", { open: await trigger.getAttribute("aria-expanded"), active: await active() });
  await trigger.focus();
  await page.keyboard.press(" ");
  await expect(lb).toBeVisible();
  note(testInfo, "afterSpace", { active: await active() });
  await page.keyboard.press("ArrowDown");
  note(testInfo, "afterArrowDown", { active: await active() });
  // Tab into options, choose Code with Enter.
  const optWalk: (string | null)[] = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    const a = await page.evaluate(() => (document.activeElement?.textContent ?? "").slice(0, 20) + (document.activeElement?.closest("[role=listbox]") ? " [lb]" : ""));
    optWalk.push(a);
    if (a.startsWith("Code")) break;
  }
  note(testInfo, "optionTabWalk", optWalk);
  await shot(page, testInfo, "kb-02-option-focused-en.png");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "The agent's own mode: Code", exact: true })).toBeVisible();
  note(testInfo, "afterOptionEnter", { active: await active(), open: await lb.count() });
  // Tab out of an open list: does it stay open?
  await trigger.focus();
  await page.keyboard.press("Enter");
  for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
  note(testInfo, "listAfterTabbingOut", { open: await lb.count(), active: await active() });
  await page.keyboard.press("Escape");
});

test("PR: no control without modes, with an empty list, in a text conversation, flag off; narrow and long names", async ({ page }, testInfo) => {
  await patchHarness(page);
  // Agent without modes.
  await openAcpChoice(page, true);
  await firstAcpMessage(page, testInfo, "nomodes-");
  await page.waitForTimeout(400);
  note(testInfo, "noModes", await composerState(page));
  expect(await page.locator("[data-acp-mode]").count()).toBe(0);
  await shot(page, testInfo, "edge-01-no-modes-en.png");

  // Empty list and a current id not in the list.
  for (const [name, modes] of [
    ["emptyList", { currentModeId: "ask", revision: 1, availableModes: [] }],
    ["currentNotInList", { currentModeId: "ghost", revision: 1, availableModes: MODES.availableModes }],
  ] as const) {
    await openAcpChoice(page, true);
    await page.evaluate((m) => { (window as W).__harnessAcpModes = m; }, modes);
    await firstAcpMessage(page, testInfo, `${name}-`);
    await page.waitForTimeout(400);
    note(testInfo, name, await composerState(page));
  }

  // Flag off: text conversation.
  await openAcpChoice(page, false);
  await page.evaluate((m) => { (window as W).__harnessAcpModes = m; }, MODES);
  await page.getByRole("menuitem", { name: /Text conversation/ }).click();
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill("Hello");
  await box.press("Enter");
  await page.waitForTimeout(1500);
  note(testInfo, "flagOff", await composerState(page));
  expect(await page.locator("[data-acp-mode]").count()).toBe(0);
  await shot(page, testInfo, "edge-02-flag-off-en.png");

  // Flag on, ACP chat with modes, then a plain text conversation in another tab.
  await openAcpChoice(page, true);
  await page.evaluate((m) => { (window as W).__harnessAcpModes = m; }, MODES);
  await firstAcpMessage(page, testInfo, "tabs-");
  await expect(page.locator("[data-acp-mode]")).toHaveCount(1);
  await (await showChoice(page)).isVisible();
  await page.getByRole("menuitem", { name: /Text conversation/ }).click();
  const box2 = page.getByRole("textbox", { name: "Message", exact: true });
  await box2.fill("Plain chat");
  await box2.press("Enter");
  await page.waitForTimeout(1500);
  note(testInfo, "textConversationBesideAcp", await composerState(page));
  await shot(page, testInfo, "edge-03-text-conversation-beside-acp-en.png");

  // Long names at narrow width.
  await openAcpChoice(page, true);
  await page.evaluate(() => {
    (window as W).__harnessAcpModes = {
      currentModeId: "long", revision: 1,
      availableModes: [
        { id: "long", name: "Architect with a very long descriptive name for planning", description: "Plans the change across the whole monorepo without touching any file, then writes a detailed proposal for a human to review before anything runs." },
        { id: "code", name: "Code", description: "" },
      ],
    };
  });
  await firstAcpMessage(page, testInfo, "narrow-");
  await page.setViewportSize({ width: 760, height: 800 });
  await page.waitForTimeout(400);
  await expect(page.locator("[data-acp-mode]")).toHaveCount(1);
  note(testInfo, "narrowChip", await chipOverflow(page));
  await shot(page, testInfo, "edge-04-narrow-long-name-en.png");
  await page.locator("[data-acp-mode] > button").click();
  note(testInfo, "narrowMenu", await chipOverflow(page));
  await shot(page, testInfo, "edge-05-narrow-long-menu-en.png", 360);
  await page.keyboard.press("Escape");
  await setLocale(page, "pt-BR");
  await page.locator("[data-acp-mode] > button").click();
  note(testInfo, "narrowMenuPt", await chipOverflow(page));
  await shot(page, testInfo, "edge-06-narrow-long-menu-pt-BR.png", 360);
});
