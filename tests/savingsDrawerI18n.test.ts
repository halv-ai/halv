import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { localeDefinitions } from "../src/i18n/config.ts";
import { formatMessage } from "../src/i18n/messages.ts";
import {
  PLAN_UNAVAILABLE_CODES,
  planUnavailableCode,
  planUnavailableStatus,
  translatePlanUnavailableReason,
  type PlanUnavailableCode,
} from "../src/planUnavailableReason.ts";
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

// Labels of the session meter, the Halv Engine dashboard and the token
// line under a reply. Their catalog values were the English source, which
// the audit accepts, so pt-BR and es showed "Last turn" and "12K out".
const savingsLabels: Record<string, string> = {
  "Last turn": "../src/components/SessionSavingsMeter.tsx",
  "0 saved": "../src/components/SessionSavingsMeter.tsx",
  "Session total": "../src/components/SessionSavingsMeter.tsx",
  "{count} out": "../src/components/SessionSavingsMeter.tsx",
  "{count} cached": "../src/components/SessionSavingsMeter.tsx",
  measured: "../src/components/SessionSavingsMeter.tsx",
  estimated: "../src/components/SessionSavingsMeter.tsx",
  "proxy measured": "../src/components/SessionSavingsMeter.tsx",
  "usage estimate": "../src/components/SessionSavingsMeter.tsx",
  "not measured": "../src/components/SessionSavingsMeter.tsx",
  Details: "../src/components/SessionSavingsMeter.tsx",
  "All-time saved": "../src/components/SavingsDashboard.tsx",
  "This app run": "../src/components/SavingsDashboard.tsx",
  "\u2193 {input} in \u00b7 {output} out \u00b7 {cached} cached":
    "../src/components/MessageBubble.tsx",
  // The meter details and the reply header still read English after #369.
  "{amount} last-turn cost": "../src/components/SessionSavingsMeter.tsx",
  "{amount} session cost": "../src/components/SessionSavingsMeter.tsx",
  Assistant: "../src/components/MessageBubble.tsx",
  You: "../src/components/MessageBubble.tsx",
  Developer: "../src/components/MessageBubble.tsx",
};

// German and Dutch write "Details" the same way, French "Assistant".
const savingsLabelsSameAsSource: Record<string, readonly string[]> = {
  Details: ["de", "nl"],
  Assistant: ["fr"],
};

test("the savings meter and dashboard labels are translated in every locale", async () => {
  for (const [source, file] of Object.entries(savingsLabels)) {
    const code = await readFile(new URL(file, import.meta.url), "utf8");
    const literal = JSON.stringify(source).replace(
      /[\u0080-\uffff]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    assert.ok(
      code.includes(`t(${JSON.stringify(source)}`) || code.includes(`t(${literal}`),
      `${source} is no longer in ${file}`,
    );
  }
  for (const { code } of catalogLocales) {
    const entries = await catalog(code);
    for (const source of Object.keys(savingsLabels)) {
      assert.notEqual(entries[source], undefined, `${code}: ${source}`);
      if (savingsLabelsSameAsSource[source]?.includes(code)) continue;
      assert.notEqual(entries[source], source, `${code}: ${source}`);
    }
    // The token counts keep their placeholders.
    for (const [source, placeholders] of [
      ["{count} out", ["{count}"]],
      ["{count} cached", ["{count}"]],
      ["{amount} last-turn cost", ["{amount}"]],
      ["{amount} session cost", ["{amount}"]],
      [
        "\u2193 {input} in \u00b7 {output} out \u00b7 {cached} cached",
        ["{input}", "{output}", "{cached}"],
      ],
    ] as const) {
      for (const placeholder of placeholders) {
        assert.ok(entries[source].includes(placeholder), `${code}: ${source}`);
      }
    }
  }
});

test("the meter costs read in the app locale's words and currency format", async () => {
  const pt = catalogTranslate(await catalog("pt-BR"));
  assert.equal(
    pt("{amount} session cost", { amount: formatUsdExact(3.2, "pt-BR") }),
    "$\u00a03,20 de custo na sess\u00e3o",
  );
  const de = catalogTranslate(await catalog("de"));
  assert.equal(
    de("{amount} last-turn cost", { amount: formatUsdExact(0.31, "de-DE") }),
    "0,31\u00a0$ Kosten im letzten Durchlauf",
  );
  const meter = await readFile(
    new URL("../src/components/SessionSavingsMeter.tsx", import.meta.url),
    "utf8",
  );
  // formatUsd always writes "$0.31"; the costs use the app locale's format.
  assert.doesNotMatch(meter, /formatUsd\(/);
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

function reason(
  unavailableCode: PlanUnavailableCode | null,
  unavailableStatus: number | null = null,
  unavailableReason: string | null = "English text from the native side",
) {
  return { unavailableReason, unavailableCode, unavailableStatus };
}

test("the plan window reasons from the native side are shown in the app locale", async () => {
  const t = catalogTranslate(await catalog("pt-BR"));
  assert.equal(
    translatePlanUnavailableReason(reason("credential"), t),
    "nenhuma credencial do Claude legível",
  );
  assert.equal(
    translatePlanUnavailableReason(reason("request"), t),
    "a consulta de uso falhou",
  );
  assert.equal(
    translatePlanUnavailableReason(reason("http", 401), t),
    "a consulta de uso falhou (HTTP 401)",
  );
  assert.equal(
    translatePlanUnavailableReason(reason("http"), t),
    "a consulta de uso falhou",
  );
  assert.equal(
    translatePlanUnavailableReason(reason("response"), t),
    "a resposta de uso veio inválida",
  );
  // Without a known code, the reason is shown as it came.
  assert.equal(
    translatePlanUnavailableReason(reason(null, null, "something new"), t),
    "something new",
  );
});

test("every plan window reason code is translated in every locale", async () => {
  for (const { code: locale } of catalogLocales) {
    const t = catalogTranslate(await catalog(locale));
    for (const code of PLAN_UNAVAILABLE_CODES) {
      const text = translatePlanUnavailableReason(reason(code, 503, null), t);
      const english = translatePlanUnavailableReason(
        reason(code, 503, null),
        (source, values) => (values ? formatMessage(source, values) : source),
      );
      assert.ok(text.length > 0, `${locale} ${code}`);
      assert.notEqual(text, english, `${locale} ${code}`);
    }
  }
});

test("the plan window reason codes match the ones the native side sends", () => {
  const rust = readFileSync(
    new URL("../src-tauri/src/agent_sessions/claude.rs", import.meta.url),
    "utf8",
  );
  const body = /pub enum UsageUnavailableCode \{([^}]*)\}/.exec(rust)?.[1];
  assert.ok(body, "UsageUnavailableCode not found in claude.rs");
  assert.match(rust, /#\[serde\(rename_all = "snake_case"\)\]\npub enum UsageUnavailableCode/);
  const variants = [...body.matchAll(/^\s*([A-Z][A-Za-z]*),?\s*$/gm)].map(
    ([, name]) => name.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase(),
  );
  assert.deepEqual(variants.sort(), [...PLAN_UNAVAILABLE_CODES].sort());
});

test("the native usage result is read with its code and status", () => {
  assert.equal(planUnavailableCode("http"), "http");
  assert.equal(planUnavailableCode("Http"), null);
  assert.equal(planUnavailableCode(undefined), null);
  assert.equal(planUnavailableStatus(401), 401);
  assert.equal(planUnavailableStatus(42), null);
  assert.equal(planUnavailableStatus("401"), null);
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
