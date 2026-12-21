import { continueInTerminal } from "./continueInTerminal";
import { expect, test, type Page } from "@playwright/test";

const HARNESS_URL = "/ux-audit.html?scenario=normal&ghostty=off&slow=1";
const SIDE = process.env.QA_SIDE ?? "pr";
const OUT = process.env.QA_OUT ?? "/tmp/qa-2591";
const NOTICE = /Antigravity opened without saving its conversation|O Antigravity abriu sem salvar a conversa/;
const consoleErrors: string[] = [];
test.setTimeout(240_000);

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `${OUT}/${SIDE}-${name}.png` });
}

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (loc) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as { setActiveLocale: (l: string) => void };
    setActiveLocale(loc);
  }, locale);
}

async function openConversation(page: Page, title: string) {
  const button = page.locator(".group button", { hasText: title }).first();
  await button.waitFor({ timeout: 30_000 });
  await button.click();
  await expect(page.locator(`[data-app-header]`)).toContainText(title, { timeout: 30_000 });
  await page.waitForTimeout(400);
}

async function openAgentPane(page: Page, conversation: string, prompt: string, exclude: (string | null)[] = []) {
  await openConversation(page, conversation);
  await continueInTerminal(page);
  await shot(page, `dbg-after-continue-${prompt.replace(/\W+/g, "_")}`);
  await page.getByPlaceholder(/describe a task|message|ask anything/i).first().fill(prompt);
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1, { timeout: 20_000 });
  for (let i = 0; i < 40; i += 1) {
  const found = await page.evaluate(async ([title, skip]) => {
    const path = "/src/ipc.ts";
    const { ipc } = await import(path) as { ipc: { terminal: { list: () => Promise<Array<{ id: string; status: string; conversationId?: string | null; title?: string }>> } } };
    const rows = await ipc.terminal.list();
    const running = rows.filter((row) => row.status === "running" && row.conversationId && !(skip as string[]).includes(row.id));
    return running[running.length - 1]?.id ?? null;
  }, [conversation, exclude] as const);
  if (found) return found;
  if (i === 39) {
    const rows = await page.evaluate(async () => { const { ipc } = await import("/src/ipc.ts" as string) as { ipc: { terminal: { list: () => Promise<unknown> } } }; return ipc.terminal.list(); });
    test.info().annotations.push({ type: "rows", description: JSON.stringify(rows).slice(0, 1500) });
  }
  await page.waitForTimeout(500);
  }
  return null;
}

async function emit(page: Page, payload: unknown) {
  await page.evaluate(async (p) => {
    const path = "/src/harness/mock-ipc.ts";
    const { emitHarnessEvent } = await import(path) as { emitHarnessEvent: (e: string, p: unknown) => Promise<void> };
    await emitHarnessEvent("agent-resume-uncaptured", p);
  }, payload);
}

function notice(page: Page) {
  return page.getByRole("status").filter({ hasText: NOTICE });
}

async function clipping(page: Page, selector: string) {
  return page.evaluate((sel) => [...document.querySelectorAll<HTMLElement>(sel)].map((el) => ({
    text: el.innerText,
    clipped: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
    w: Math.round(el.getBoundingClientRect().width),
    h: Math.round(el.getBoundingClientRect().height),
  })), selector);
}

test.beforeEach(async ({ page }) => {
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  await page.goto(HARNESS_URL);
  await page.locator(".group button", { hasText: "Audit agent refactor" }).first().waitFor({ timeout: 90_000 });
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.includes("terminal")) localStorage.removeItem(key);
  });
  await page.reload();
});

test.afterAll(() => {
  test.info().annotations.push({ type: "console-errors", description: JSON.stringify(consoleErrors.slice(0, 20)) });
});

for (const locale of ["en", "pt-BR"]) {
  test(`1+3 scoped notice and dismiss (${locale})`, async ({ page }) => {
    const id = await openAgentPane(page, "Audit agent refactor", `agy ${locale}`);
    expect(id).not.toBeNull();
    await setLocale(page, locale);
    await expect(notice(page)).toHaveCount(0);
    await emit(page, { sessionId: id });
    if (SIDE === "main") {
      await page.waitForTimeout(1500);
      await expect(notice(page)).toHaveCount(0);
      await shot(page, `1-${locale}-own-conversation`);
      return;
    }
    await expect(notice(page)).toBeVisible();
    await expect(notice(page)).toHaveCount(1);
    const text = await notice(page).innerText();
    test.info().annotations.push({ type: `notice-${locale}`, description: text });
    await shot(page, `1-${locale}-own-conversation`);
    await notice(page).screenshot({ path: `${OUT}/${SIDE}-1-${locale}-notice-crop.png` });
    test.info().annotations.push({ type: `notice-clip-${locale}`, description: JSON.stringify(await clipping(page, '[role="status"] span.min-w-0')) });

    for (let i = 0; i < 3; i += 1) {
      await openConversation(page, "Streaming markdown polish");
      await expect(notice(page)).toHaveCount(0);
      if (i === 0) await shot(page, `1-${locale}-other-conversation`);
      await openConversation(page, "Audit agent refactor");
      await expect(notice(page)).toBeVisible();
    }
    await shot(page, `1-${locale}-back-home`);

    const dismiss = notice(page).getByRole("button", { name: /Dismiss|Dispensar/ });
    const box = await dismiss.boundingBox();
    test.info().annotations.push({ type: `dismiss-box-${locale}`, description: JSON.stringify(box) });
    await dismiss.focus();
    await page.keyboard.press("Enter");
    await expect(notice(page)).toHaveCount(0);
    await shot(page, `3-${locale}-dismissed`);
    await openConversation(page, "Streaming markdown polish");
    await openConversation(page, "Audit agent refactor");
    await expect(notice(page)).toHaveCount(0);
    // Re-emitting after a dismiss shows it again (new launch).
    await emit(page, { sessionId: id });
    await expect(notice(page)).toBeVisible();
  });

  test(`2 close pane removes notice everywhere (${locale})`, async ({ page }) => {
    const id = await openAgentPane(page, "Audit agent refactor", `agy close ${locale}`);
    await setLocale(page, locale);
    await emit(page, { sessionId: id });
    if (SIDE === "main") return;
    await expect(notice(page)).toBeVisible();
    const pane = page.locator(".terminal-pane");
    await pane.getByRole("button", { name: /^(Close|Fechar) / }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await shot(page, `2-${locale}-confirm-dialog`);
    await dialog.getByRole("button", { name: /^(Confirm|Confirmar)$/ }).click();
    await expect(pane).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await shot(page, `2-${locale}-after-close`);
    await openConversation(page, "Streaming markdown polish");
    await expect(notice(page)).toHaveCount(0);
    await shot(page, `2-${locale}-after-close-other`);
    await openConversation(page, "Audit agent refactor");
    await expect(notice(page)).toHaveCount(0);
  });

  test(`4 exit card close pane label (${locale})`, async ({ page }) => {
    const id = await openAgentPane(page, "Audit agent refactor", `agy exit ${locale}`);
    await setLocale(page, locale);
    await page.evaluate(async (sid) => {
      const path = "/src/harness/mock-ipc.ts";
      const { exitHarnessTerminal } = await import(path) as { exitHarnessTerminal: (id: string, e: unknown) => Promise<void> };
      await exitHarnessTerminal(sid as string, { exitCode: 1, continueInShell: false });
    }, id);
    const card = page.locator(".terminal-exit-card");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(800);
    const label = locale === "pt-BR" && SIDE === "pr" ? "Fechar painel" : "Close pane";
    await expect(card.getByRole("button", { name: label, exact: true })).toBeVisible();
    test.info().annotations.push({ type: `exit-card-${locale}`, description: await card.innerText() });
    test.info().annotations.push({ type: `exit-clip-${locale}`, description: JSON.stringify(await clipping(page, ".terminal-exit-card button, .terminal-exit-card strong")) });
    await shot(page, `4-${locale}-exit-card`);
    await card.screenshot({ path: `${OUT}/${SIDE}-4-${locale}-exit-card-crop.png` });
    // Narrow: shrink the viewport to the app minimum and split the pane.
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(500);
    test.info().annotations.push({ type: `exit-clip-900-${locale}`, description: JSON.stringify(await clipping(page, ".terminal-exit-card button, .terminal-exit-card strong")) });
    await card.screenshot({ path: `${OUT}/${SIDE}-4-${locale}-exit-card-900-crop.png` });
    await card.getByRole("button", { name: label, exact: true }).click();
    await expect(page.locator(".terminal-pane")).toHaveCount(0);
  });

  test(`4b saved terminal card (${locale})`, async ({ page }) => {
    await openAgentPane(page, "Audit agent refactor", `agy saved ${locale}`);
    await page.waitForFunction(() => Object.keys(localStorage).some((key) => {
      if (!key.startsWith("ux-audit.terminal-restore:")) return false;
      const panel = JSON.parse(localStorage.getItem(key) ?? "null") as { panes?: { cliSessionId?: string }[] } | null;
      return panel?.panes?.some((pane) => pane.cliSessionId);
    }));
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith("ux-audit.terminal-restore:")) continue;
        const panel = JSON.parse(localStorage.getItem(key) ?? "null");
        for (const pane of panel?.panes ?? []) { pane.agentKind = "antigravity"; pane.laneKind = "custom"; pane.credentialProfileId = null; pane.cliSessionId = null; }
        localStorage.setItem(key, JSON.stringify(panel));
      }
    });
    await page.reload();
    await openConversation(page, "Audit agent refactor");
    const card = page.locator(".terminal-exit-card");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await setLocale(page, locale);
    await page.waitForTimeout(500);
    test.info().annotations.push({ type: `saved-card-${locale}`, description: await card.innerText() });
    test.info().annotations.push({ type: `saved-clip-${locale}`, description: JSON.stringify(await clipping(page, ".terminal-exit-card button, .terminal-exit-card strong, .terminal-exit-card p")) });
    await card.screenshot({ path: `${OUT}/${SIDE}-4b-${locale}-saved-card-crop.png` });
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(500);
    test.info().annotations.push({ type: `saved-clip-900-${locale}`, description: JSON.stringify(await clipping(page, ".terminal-exit-card button, .terminal-exit-card strong, .terminal-exit-card p")) });
    await card.screenshot({ path: `${OUT}/${SIDE}-4b-${locale}-saved-card-900-crop.png` });
  });
}

test("5 edge payloads: duplicate, empty, non-string, unlisted id", async ({ page }) => {
  test.skip(SIDE === "main");
  const a = await openAgentPane(page, "Audit agent refactor", "agy A");
  expect(a).not.toBeNull();
  await emit(page, { sessionId: a });
  await emit(page, { sessionId: a });
  await expect(notice(page)).toHaveCount(1);
  await notice(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(notice(page)).toHaveCount(0);
  await emit(page, { sessionId: "" });
  await emit(page, { sessionId: 42 });
  await emit(page, {});
  await emit(page, null);
  await page.waitForTimeout(1000);
  await expect(notice(page)).toHaveCount(0);
  await openConversation(page, "Streaming markdown polish");
  await expect(notice(page)).toHaveCount(0);
  // Unknown session id: the "don't lose the warning" fallback shows it everywhere.
  await emit(page, { sessionId: "never-listed-session" });
  await expect(notice(page)).toHaveCount(1);
  await shot(page, "5-unlisted-fallback-other");
  await openConversation(page, "Audit agent refactor");
  await expect(notice(page)).toHaveCount(1);
  await shot(page, "5-unlisted-fallback-home");
});
