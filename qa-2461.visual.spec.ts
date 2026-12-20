import { expect, test, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { openVisualState } from "./capture";

const OUT = process.env.QA_OUT ?? "/tmp/qa-2461";
const LABEL = process.env.QA_LABEL ?? "pr";

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (locale) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = (await import(path)) as { setActiveLocale: (l: string) => void };
    setActiveLocale(locale);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, locale);
}

async function recordIpc(page: Page) {
  await page.evaluate(async () => {
    const path = "/src/ipc.ts";
    const mod = (await import(path)) as { ipc: { agent: Record<string, (a: unknown) => Promise<unknown>> } };
    const w = window as unknown as { __qaCalls: unknown[] };
    w.__qaCalls = [];
    const orig = mod.ipc.agent.acpSetClientFs.bind(mod.ipc.agent);
    mod.ipc.agent.acpSetClientFs = (a: unknown) => { w.__qaCalls.push(a); return orig(a); };
  });
}

async function flagState(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/featureFlags.ts";
    const { featureFlagStore, FEATURE_FLAGS_STORAGE_KEY } = (await import(path)) as {
      featureFlagStore: { getSnapshot: () => Record<string, boolean> };
      FEATURE_FLAGS_STORAGE_KEY: string;
    };
    const stored = JSON.parse(localStorage.getItem(FEATURE_FLAGS_STORAGE_KEY) ?? "null");
    const calls = (window as unknown as { __qaCalls?: unknown[] }).__qaCalls ?? [];
    return { snapshot: featureFlagStore.getSnapshot().acpClientFs, stored: stored?.acpClientFs ?? null, lastIpc: calls.at(-1) ?? null, ipcCalls: calls.length };
  });
}

async function caption(page: Page, text: string) {
  await page.evaluate((text) => {
    let el = document.getElementById("qa-caption");
    if (!el) {
      el = document.createElement("div");
      el.id = "qa-caption";
      el.style.cssText = "position:fixed;left:12px;bottom:40px;z-index:2147483647;background:#fff;color:#000;font:600 13px/1.4 ui-monospace,monospace;padding:6px 10px;border:2px solid #e5533d;border-radius:6px;pointer-events:none;white-space:pre";
      document.body.appendChild(el);
    }
    el.textContent = text;
  }, text);
}

async function stateCaption(page: Page, label: string) {
  const s = await flagState(page);
  await caption(page, `QA probe overlay (not app UI) — ${label}\nfeatureFlagStore.acpClientFs = ${s.snapshot} · stored = ${JSON.stringify(s.stored)} · last ipc.agent.acpSetClientFs = ${JSON.stringify(s.lastIpc)} (${s.ipcCalls} calls)`);
}

async function openPalette(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: /.+/ }).filter({ has: page.getByRole("combobox") });
  await expect(palette.getByRole("combobox")).toBeFocused();
  await page.keyboard.type("labs-acp-files");
  const option = page.locator('[id="halv-command-option-labs.acp_client_fs"]');
  await expect(option).toBeVisible();
  return option;
}

async function measure(page: Page) {
  const option = page.locator('[id="halv-command-option-labs.acp_client_fs"]');
  return option.evaluate((el) => {
    const spans = el.querySelectorAll("span.truncate, span.block.truncate");
    const desc = el.querySelector("span.mt-0\\.5.block.truncate") as HTMLElement;
    const name = el.querySelector("span.truncate") as HTMLElement;
    const dialog = el.closest('[role="dialog"]') as HTMLElement;
    const r = desc.getBoundingClientRect();
    const d = dialog.getBoundingClientRect();
    return {
      text: desc.textContent,
      descScrollWidth: desc.scrollWidth,
      descClientWidth: desc.clientWidth,
      truncated: desc.scrollWidth > desc.clientWidth,
      nameTruncated: name.scrollWidth > name.clientWidth,
      descInsideDialog: r.left >= d.left && r.right <= d.right,
      spans: spans.length,
      textWidth: (() => { const r = document.createRange(); r.selectNodeContents(desc); return Math.round(r.getBoundingClientRect().width * 10) / 10; })(),
    };
  });
}

const results: Record<string, unknown> = {};

for (const locale of ["en", "pt-BR", "es"]) {
  test(`labs-acp-files description at 1200 (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openVisualState(page, "chat-active");
    await setLocale(page, locale);
    await openPalette(page);
    const m = await measure(page);
    results[`desc-${locale}`] = m;
    await page.screenshot({ path: `${OUT}/${LABEL}-desc-${locale}-1200.png` });
    writeFileSync(`${OUT}/${LABEL}-desc-${locale}.json`, JSON.stringify(m, null, 2));
  });
}

for (const locale of ["en", "pt-BR"]) {
  test(`acpClientFs toggles from the palette (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openVisualState(page, "chat-active");
    await setLocale(page, locale);
    await recordIpc(page);
    const log: unknown[] = [];
    const errors: string[] = [];
    page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
    page.on("pageerror", (e) => errors.push(String(e)));
    log.push({ step: "initial", ...(await flagState(page)) });

    await openPalette(page);
    await stateCaption(page, "flag OFF (default), before running the command");
    await page.screenshot({ path: `${OUT}/${LABEL}-flag-${locale}-0-off-before-run.png` });
    await page.keyboard.press("Enter");
    await expect(page.getByRole("combobox")).toHaveCount(0);
    await expect.poll(async () => (await flagState(page)).snapshot).toBe(true);
    const on = await flagState(page);
    log.push({ step: "after 1st run", ...on });
    await openPalette(page);
    await stateCaption(page, "flag ON after 1st run");
    await page.screenshot({ path: `${OUT}/${LABEL}-flag-${locale}-1-on.png` });

    await page.keyboard.press("Enter");
    await expect(page.getByRole("combobox")).toHaveCount(0);
    await expect.poll(async () => (await flagState(page)).snapshot).toBe(false);
    log.push({ step: "after 2nd run", ...(await flagState(page)) });
    await openPalette(page);
    await stateCaption(page, "flag OFF after 2nd run");
    await page.screenshot({ path: `${OUT}/${LABEL}-flag-${locale}-2-off.png` });
    await page.keyboard.press("Escape");

    // Reload keeps the stored value.
    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.type("labs-acp-files");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await flagState(page)).snapshot).toBe(true);
    await openVisualState(page, "chat-active");
    log.push({ step: "after 3rd run + reload", ...(await flagState(page)) });
    log.push({ consoleErrors: errors });
    writeFileSync(`${OUT}/${LABEL}-flag-${locale}.json`, JSON.stringify(log, null, 2));
  });
}
