import { expect, test, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { answerInAcpChat, openAcpChoice } from "./acpHarness";

// Throwaway QA probe for halv PR #384 (card #2479). Records what the UI shows
// on main and on the PR head with the same fixture patches.
const OUT = process.env.QA_OUT ?? "/tmp/qa-2479";
mkdirSync(OUT, { recursive: true });
function record(entry: Record<string, unknown>) {
  appendFileSync(join(OUT, "results.jsonl"), JSON.stringify(entry) + "\n");
}
test.describe.configure({ timeout: 180_000 });

type Trust = "trusted" | "untrusted" | null;

// Patch the harness module as Vite serves it: global default access and the
// trust of project 1 (with no stored project/conversation policy) are set
// before the app boots, the same on main and on the PR.
async function patchHarness(page: Page, opts: { trust?: Trust; globalDefault?: string | null }) {
  await page.addInitScript((o) => {
    (globalThis as Record<string, unknown>).__qaOpts = o;
  }, { trust: opts.trust === undefined ? "__keep" : opts.trust, globalDefault: opts.globalDefault ?? null });
  await page.route(/\/src\/harness\/mock-ipc\.ts(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    const before = body;
    body = body.replace(/defaultApprovalPolicy: null,/, "defaultApprovalPolicy: (globalThis.__qaOpts?.globalDefault ?? null),");
    body = body.replace(
      /(const state = createFixtureState\(selection\.definition\.fixture\);)/,
      `$1
  {
    const o = globalThis.__qaOpts;
    if (o && o.trust !== "__keep") {
      for (const p of state.projects) if (p.id === 1) { p.trustLevel = o.trust; p.approvalPolicy = null; }
      for (const c of state.conversations) {
        if (c.projectId === 1) c.projectTrustLevel = o.trust;
        if (c.id === "audit-proxy") c.approvalPolicyOverride = null;
      }
    }
  }`,
    );
    if (body === before) throw new Error("harness patch did not apply");
    await route.fulfill({ response, body });
  });
}

async function openHarness(page: Page) {
  await page.goto("/ux-audit.html?scenario=normal");
  await conversationRow(page, "Audit agent refactor").waitFor({ timeout: 90_000 });
}
function conversationRow(page: Page, title: string) {
  return page.locator(".group button", { hasText: title }).first();
}
function chip(page: Page) {
  return page.locator("button[data-access-mode]").first();
}
async function chipState(page: Page) {
  const c = chip(page);
  await c.waitFor();
  return {
    name: await c.getAttribute("aria-label") ?? (await c.textContent()),
    mode: await c.getAttribute("data-access-mode"),
    text: (await c.innerText()).trim(),
  };
}
async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (l) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as { setActiveLocale(l: string): void };
    setActiveLocale(l);
  }, locale);
  await page.waitForTimeout(300);
}
function composer(page: Page) {
  return page.locator("button[data-access-mode]").locator("xpath=ancestor::*[.//textarea][1]");
}
function invoke(page: Page, command: string, args: Record<string, unknown>) {
  return page.evaluate(([n, a]) => (window as unknown as { __TAURI_INTERNALS__: { invoke(n: string, a: unknown): Promise<unknown> } }).__TAURI_INTERNALS__.invoke(n as string, a), [command, args] as const);
}

const errors: string[] = [];
test.beforeEach(({ page }) => {
  errors.length = 0;
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
});

for (const trust of [null, "untrusted", "trusted"] as Trust[]) {
  for (const globalDefault of [null, "read_only", "skip_all", "on_failure", "ask"]) {
    test(`chip trust=${trust ?? "unset"} default=${globalDefault ?? "none"}`, async ({ page }, testInfo) => {
      await patchHarness(page, { trust, globalDefault });
      await openHarness(page);
      const prefs = await invoke(page, "preferences_get", {}) as { defaultApprovalPolicy: string | null };
      await conversationRow(page, "Proxy restart investigation").click();
      await page.waitForTimeout(500);
      const en = await chipState(page);
      const tag = `trust-${trust ?? "unset"}_default-${globalDefault ?? "none"}`;
      if (globalDefault === null) {
        await composer(page).screenshot({ path: join(OUT, `chip_${tag}_en.png`) });
        await setLocale(page, "pt-BR");
        const pt = await chipState(page);
        await composer(page).screenshot({ path: join(OUT, `chip_${tag}_pt-BR.png`) });
        record({ test: testInfo.title, prefsDefault: prefs.defaultApprovalPolicy, en, pt, errors: [...errors] });
      } else {
        record({ test: testInfo.title, prefsDefault: prefs.defaultApprovalPolicy, en, errors: [...errors] });
      }
    });
  }
}

test("stored read-only outside the view", async ({ page }, testInfo) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();
  await page.waitForTimeout(500);
  const audit0 = await chipState(page);
  await conversationRow(page, "Proxy restart investigation").click();
  await page.waitForTimeout(500);
  const proxy0 = await chipState(page);
  await conversationRow(page, "Audit agent refactor").click();
  await page.waitForTimeout(500);
  await invoke(page, "storage_set_conversation_approval_policy", { conversationId: "audit-proxy", policy: "read_only" });
  await conversationRow(page, "Proxy restart investigation").click();
  await page.waitForTimeout(800);
  const proxy1 = await chipState(page);
  const disabled = await chip(page).isDisabled();
  await composer(page).screenshot({ path: join(OUT, "stored-read-only_en.png") });
  // Does the lock leak to the other conversation?
  await conversationRow(page, "Audit agent refactor").click();
  await page.waitForTimeout(500);
  const audit1 = await chipState(page);
  await conversationRow(page, "Proxy restart investigation").click();
  await page.waitForTimeout(500);
  await setLocale(page, "pt-BR");
  const proxyPt = await chipState(page);
  await composer(page).screenshot({ path: join(OUT, "stored-read-only_pt-BR.png") });
  await setLocale(page, "en");
  // Cleared outside the view: the composer follows back.
  await conversationRow(page, "Audit agent refactor").click();
  await page.waitForTimeout(500);
  await invoke(page, "storage_set_conversation_approval_policy", { conversationId: "audit-proxy", policy: null });
  await conversationRow(page, "Proxy restart investigation").click();
  await page.waitForTimeout(800);
  const proxy2 = await chipState(page);
  // Stored while the conversation is already open (no navigation).
  await invoke(page, "storage_set_conversation_approval_policy", { conversationId: "audit-proxy", policy: "read_only" });
  await page.waitForTimeout(1500);
  const proxyOpen = await chipState(page);
  record({ test: testInfo.title, audit0, proxy0, proxy1, disabled, audit1, proxyPt, proxy2, proxyOpen, errors: [...errors] });
});

type Harness = { emitHarnessEvent(name: string, payload: unknown): Promise<void> };
test("ACP command cards", async ({ page }, testInfo) => {
  await openAcpChoice(page, true);
  await answerInAcpChat(page);
  await page.evaluate(async () => {
    const sends = (window as typeof window & { __harnessChatSends?: { conversationId: string }[] }).__harnessChatSends ?? [];
    const conversationId = sends.at(-1)?.conversationId;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = await import(modulePath) as Harness;
    const cwd = "/Users/auditor/Projects/halv";
    for (const delta of [
      { kind: "tool_call", callId: "qa-exit2", toolKind: "shell", command: "npm run lint", cwd, status: "running" },
      { kind: "tool_output", callId: "qa-exit2", tail: "src/App.tsx:12:7  error  unused variable\n" },
      { kind: "tool_result", callId: "qa-exit2", status: "failed", exitCode: 2, wallTimeMs: 3_120, truncatedOutput: false },
      { kind: "tool_call", callId: "qa-sig", toolKind: "shell", command: "sh -c 'while true; do sleep 1; done'", cwd, status: "running" },
      { kind: "tool_output", callId: "qa-sig", tail: "tick\ntick\n" },
      { kind: "tool_result", callId: "qa-sig", status: "interrupted", exitCode: null, wallTimeMs: 12_810, truncatedOutput: false },
      { kind: "tool_call", callId: "qa-cancel", toolKind: "shell", command: "cargo build --release", cwd, status: "running" },
      { kind: "tool_result", callId: "qa-cancel", status: "cancelled", exitCode: null, wallTimeMs: 61_400, truncatedOutput: false },
      { kind: "tool_call", callId: "qa-ok", toolKind: "shell", command: "git status --short", cwd, status: "running" },
      { kind: "tool_result", callId: "qa-ok", status: "completed", exitCode: 0, wallTimeMs: 140, truncatedOutput: false },
    ]) await harness.emitHarnessEvent("chat_delta", { conversationId, ...delta });
  });
  const cards: Record<string, string> = { exit2: "npm run lint", interrupted: "while true", cancelled: "cargo build", ok: "git status" };
  const out: Record<string, unknown> = {};
  for (const locale of ["en", "pt-BR"]) {
    await setLocale(page, locale);
    for (const [key, text] of Object.entries(cards)) {
      const card = page.locator("details", { has: page.locator("summary code", { hasText: text }) }).last();
      await card.waitFor();
      const label = card.locator("[data-tool-interrupted]");
      const summary = card.locator("summary");
      const box = await summary.boundingBox();
      const labelBox = (await label.count()) ? await label.boundingBox() : null;
      const overflow = await summary.evaluate((s) => s.scrollWidth > s.clientWidth + 1);
      out[`${key}_${locale}`] = {
        labels: await label.allInnerTexts(),
        summary: (await summary.innerText()).replace(/\s+/g, " ").trim(),
        labelInside: labelBox && box ? labelBox.x >= box.x && labelBox.x + labelBox.width <= box.x + box.width + 0.5 : null,
        overflow,
      };
      await card.screenshot({ path: join(OUT, `card_${key}_${locale}.png`) });
    }
  }
  // Narrow window: label and time still fit.
  await page.setViewportSize({ width: 760, height: 800 });
  await page.waitForTimeout(400);
  const killed = page.locator("details", { has: page.locator("summary code", { hasText: "while true" }) }).last();
  await killed.screenshot({ path: join(OUT, "card_interrupted_pt-BR_760.png") });
  out.narrow = { summary: (await killed.locator("summary").innerText()).replace(/\s+/g, " ").trim(), overflow: await killed.locator("summary").evaluate((s) => s.scrollWidth > s.clientWidth + 1) };
  record({ test: testInfo.title, ...out, errors: [...errors] });
});
