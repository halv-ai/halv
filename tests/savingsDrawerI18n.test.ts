import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { localeDefinitions } from "../src/i18n/config.ts";
import { formatMessage } from "../src/i18n/messages.ts";
import { translatePlanUnavailableReason } from "../src/planUnavailableReason.ts";
import {
  activityMonthName,
  activityWeekdayName,
  buildActivityGrid,
  formatActivityDate,
} from "../src/tokenActivity.ts";
import { formatUsdExact } from "../src/format.ts";

const catalogLocales = localeDefinitions.filter(({ code }) => code !== "en");

// The savings drawer files. Every string they translate needs a real
// translation, so pt-BR and es never show the English text (QA of 1.9.0).
const drawerFiles = [
  "../src/components/SavingsPanel.tsx",
  "../src/components/TokenActivityGrid.tsx",
  "../src/planUnavailableReason.ts",
];

// Sources that read the same in some locales on purpose.
const sameAsSource: Record<string, readonly string[]> = {
  "\u2248 {amount}": catalogLocales.map(({ code }) => code),
  "{provider} {window} \u2014": catalogLocales.map(({ code }) => code),
  Tokens: ["pt-BR", "es", "de", "fr", "nl"],
  Dollars: ["fr", "nl"],
  Routing: ["de"],
};

async function drawerSources() {
  const sources = new Set<string>();
  for (const file of drawerFiles) {
    const code = await readFile(new URL(file, import.meta.url), "utf8");
    for (const match of code.matchAll(/(?<![\w$])t\(\s*"((?:[^"\\]|\\.)*)"/g)) {
      sources.add(JSON.parse(`"${match[1]}"`) as string);
    }
  }
  return [...sources];
}

async function catalog(locale: string): Promise<Record<string, string>> {
  return JSON.parse(
    await readFile(
      new URL(`../src/i18n/catalogs/${locale}.json`, import.meta.url),
      "utf8",
    ),
  ) as Record<string, string>;
}

test("every savings drawer string is translated in every locale", async () => {
  const sources = await drawerSources();
  for (const expected of [
    "last 7 days",
    "recent calls",
    "{amount} all-time",
    "Less",
    "More",
    "no readable Claude credential",
    "No recent replies saved tokens yet.",
    "{title}: {amount} total from {start} to {end}.",
  ]) {
    assert.ok(sources.includes(expected), expected);
  }

  for (const { code } of catalogLocales) {
    const entries = await catalog(code);
    for (const source of sources) {
      if (sameAsSource[source]?.includes(code)) continue;
      assert.notEqual(entries[source], undefined, `${code}: ${source}`);
      assert.notEqual(entries[source], source, `${code}: ${source}`);
    }
  }
});

test("the RTK note in the drawer is translated in every locale", async () => {
  for (const { code } of catalogLocales) {
    const entries = await catalog(code);
    assert.notEqual(entries["RTK hook not active"], "RTK hook not active", code);
  }
});

function catalogTranslate(entries: Record<string, string>) {
  return (source: string, values?: Record<string, string | number>) => {
    const text = entries[source] ?? source;
    return values ? formatMessage(text, values) : text;
  };
}

test("the plan window reasons from the native side are shown in the app locale", async () => {
  const t = catalogTranslate(await catalog("pt-BR"));
  assert.equal(
    translatePlanUnavailableReason("no readable Claude credential", t),
    "nenhuma credencial do Claude legível",
  );
  assert.equal(
    translatePlanUnavailableReason("usage request failed (HTTP 401)", t),
    "a consulta de uso falhou (HTTP 401)",
  );
  assert.equal(
    translatePlanUnavailableReason("usage response was invalid", t),
    "a resposta de uso veio inválida",
  );
  // A reason the app does not know is shown as it came.
  assert.equal(
    translatePlanUnavailableReason("something new", t),
    "something new",
  );
});

test("the activity grid names months, weekdays and dates in the app locale", () => {
  assert.equal(activityMonthName(7, "en-US"), "Aug");
  assert.equal(activityMonthName(7, "pt-BR"), "ago.");
  assert.equal(activityWeekdayName(1, "en-US"), "Mon");
  assert.equal(activityWeekdayName(1, "pt-BR"), "seg.");
  assert.equal(activityWeekdayName(3, "es-ES"), "mié");
  assert.equal(formatActivityDate("2025-12-21", "pt-BR"), "21 de dez. de 2025");
  assert.equal(formatActivityDate("2025-12-21", "es-ES"), "21 dic 2025");
  assert.equal(formatActivityDate("2026-12-20", "en-US"), "Dec 20, 2026");
});

test("the activity grid keeps the month index of each label", () => {
  const grid = buildActivityGrid([], new Date(2026, 7, 21, 18, 30));
  for (const label of grid.monthLabels) {
    assert.equal(typeof label.monthIndex, "number");
    assert.equal(activityMonthName(label.monthIndex!, "en-US"), label.label);
  }
});

test("dollars with cents follow the app locale", () => {
  assert.equal(formatUsdExact(1.5, "en-US"), "$1.50");
  assert.equal(formatUsdExact(1.5, "pt-BR"), "$\u00a01,50");
  assert.equal(formatUsdExact(1.5, "de-DE"), "1,50\u00a0$");
  assert.equal(formatUsdExact(null), "$0.00");
});
