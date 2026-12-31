import { expect, test } from "@playwright/test";

test("terminal savings details explain the period and remain readable in a compact window", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
  const meter = page.locator('.terminal-header').getByRole("region", { name: "Session savings meter" }).first();
  await expect(meter).toBeVisible();
  await meter.getByText("Details", { exact: true }).click();
  await expect(meter.getByText(/means Halv/)).toBeVisible();
  await expect(meter.getByText(/Savings use API prices for the model that ran/)).toBeVisible();
  await expect(meter.getByText(/You pay a flat plan/)).toBeVisible();
  await expect(meter.getByText(/^Context reduction: .+ \(.+ tokens\)$/)).toBeVisible();
  await expect(meter.getByText("Routing savings not estimated yet")).toBeVisible();
  // Below 1260 px the meter shows the short form (issue #128, direction A).
  // The full sentence stays in its tooltip.
  await expect(meter.locator("strong")).toHaveText(/^\$[\d.,K<]+ saved$/);
  await expect(meter.locator("strong")).toHaveAttribute(
    "title",
    /^\$[\d.,K<]+ saved (in this conversation|this session) · (measured|estimated)$/,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("savings-details.png") });
});

test("a later measured sample does not relabel earlier estimates as measured", async ({ page }) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
  const pane = page.locator('.terminal-pane[data-terminal-scene-complete="true"]').first();
  await expect(pane).toBeVisible();
  const sessionId = (await pane.getAttribute("data-terminal-session-id"))!;
  await page.evaluate(async (sessionId) => {
    const { emitHarnessEvent } = await import("/src/harness/mock-ipc.ts");
    for (const savingsSource of ["estimated", "measured"]) {
      await emitHarnessEvent("agent-session-event", { sessionId, event: {
        type: "savingsSample", savingsTokens: 100, savingsSource, turnBoundary: true,
      } });
    }
  }, sessionId);
  const meter = page.locator('.terminal-header').getByRole("region", { name: "Session savings meter" }).first();
  await expect(meter.getByText("estimated", { exact: true })).toBeVisible();
  // The chip carries "estimated"; only a routing estimate adds "≈".
  await expect(meter.locator("strong")).toHaveText(/saved/);
  await expect(meter.locator("strong")).not.toHaveText(/^\u2248/);
});

test("the meter link opens How Halv estimates savings in Settings", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
  const meter = page.locator('.terminal-header').getByRole("region", { name: "Session savings meter" }).first();
  await meter.getByText("Details", { exact: true }).click();
  await meter.getByRole("button", { name: "How Halv estimates savings" }).click();
  const section = page.locator("#savings-method");
  await expect(section).toBeVisible();
  await expect(section).toContainText("Halv counts the dollars that the same work would cost at API list prices.");
  await expect(section).toContainText(/Prices as of/);
  await section.screenshot({ path: testInfo.outputPath("savings-method.png") });
});

// The cost rows under Details read English with en dollars after #369 (its QA).
for (const expected of [
  { locale: "pt-BR", intl: "pt-BR", lastTurn: "{amount} de custo no último turno", session: "{amount} de custo na sessão" },
  { locale: "es", intl: "es-ES", lastTurn: "{amount} de costo en el último turno", session: "{amount} de costo en la sesión" },
  { locale: "de", intl: "de-DE", lastTurn: "{amount} Kosten im letzten Durchlauf", session: "{amount} Kosten der Sitzung" },
  { locale: "ja", intl: "ja-JP", lastTurn: "直近のターンのコスト {amount}", session: "セッションのコスト {amount}" },
] as const) {
  test(`the meter costs read in the app locale (${expected.locale})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
    const pane = page.locator('.terminal-pane[data-terminal-scene-complete="true"]').first();
    await expect(pane).toBeVisible();
    const sessionId = (await pane.getAttribute("data-terminal-session-id"))!;
    await page.evaluate(async (sessionId) => {
      const modulePath = "/src/harness/mock-ipc.ts";
      const { emitHarnessEvent } = await import(modulePath) as typeof import("../../src/harness/mock-ipc.ts");
      for (const totalCostUsd of [2.89, 0.31]) {
        await emitHarnessEvent("agent-session-event", { sessionId, event: { type: "turnStarted" } });
        await emitHarnessEvent("agent-session-event", { sessionId, event: {
          type: "turnCompleted",
          usage: { inputTokens: 1_000, outputTokens: 100, totalCostUsd, savingsTokens: 0 },
        } });
      }
    }, sessionId);
    // The accessible name follows the locale, so the class finds the meter.
    const meter = page.locator(".terminal-header .agent-session-savings-meter").first();
    await meter.getByText("Details", { exact: true }).click();
    await expect(meter.getByText("$0.31 last-turn cost", { exact: true })).toBeVisible();
    await expect(meter.getByText(/^\$[\d.]+ session cost$/)).toBeVisible();
    const session = (await meter.getByText(/^\$[\d.]+ session cost$/).textContent())!;
    const sessionUsd = Number(/[\d.]+/.exec(session)![0]);
    const amounts = await page.evaluate(async ({ intl, sessionUsd }) => {
      const path = "/src/format.ts";
      const { formatUsdExact } = (await import(path)) as typeof import("../../src/format");
      return { lastTurn: formatUsdExact(0.31, intl), session: formatUsdExact(sessionUsd, intl) };
    }, { intl: expected.intl, sessionUsd });
    await page.evaluate(async (locale) => {
      const path = "/src/i18n/runtime.tsx";
      const { setActiveLocale } = (await import(path)) as typeof import("../../src/i18n/runtime");
      setActiveLocale(locale);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, expected.locale);
    await expect(meter.getByText(expected.lastTurn.replace("{amount}", amounts.lastTurn), { exact: true })).toBeVisible();
    await expect(meter.getByText(expected.session.replace("{amount}", amounts.session), { exact: true })).toBeVisible();
    await expect(meter).not.toContainText(/last-turn cost|session cost/);
    const path = testInfo.outputPath(`meter-costs-${expected.locale}.png`);
    await meter.screenshot({ path, animations: "disabled" });
    await testInfo.attach(`meter costs (${expected.locale})`, { path, contentType: "image/png" });
  });
}
