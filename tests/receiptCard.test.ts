import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  buildReceiptData,
  drawReceiptCard,
  fitReceiptHeadline,
  formatReceiptPeriod,
  formatReceiptSummary,
  formatReceiptTokens,
  formatReceiptUsd,
  getReceiptCardLayout,
  layoutReceiptInvitePill,
  layoutReceiptSummary,
  type ReceiptData,
} from "../src/receiptCard.ts";
import type {
  AccountAuthStatus,
  DailyTokenActivity,
  LaneUsage,
  SavingsTotals,
} from "../src/types.ts";

test("receipt token formatting stays compact", () => {
  assert.equal(formatReceiptTokens(482_000), "482K");
  assert.equal(formatReceiptTokens(1_200_000), "1.2M");
  assert.equal(formatReceiptTokens(Number.NaN), "0");
  assert.equal(formatReceiptTokens(999_600), "1M");
  assert.equal(formatReceiptTokens(999.6), "1K");
  assert.equal(formatReceiptTokens(1_234_000_000), "1.2B");
});

test("receipt token counts use the app language's compact unit", () => {
  const nbsp = "\u00a0";
  assert.equal(formatReceiptTokens(482_000, "pt-BR"), `482${nbsp}mil`);
  assert.equal(formatReceiptTokens(1_234_000, "pt-BR"), `1,2${nbsp}mi`);
  assert.equal(formatReceiptTokens(999_600, "pt-BR"), `1${nbsp}mi`);
  assert.equal(formatReceiptTokens(482_000, "es"), `482${nbsp}mil`);
  assert.equal(formatReceiptTokens(1_234_000, "es"), `1,2${nbsp}M`);
  assert.equal(formatReceiptTokens(1_234_000, "de"), `1,2${nbsp}Mio.`);
  // German has no unit for thousands, so Intl writes the number out.
  assert.equal(formatReceiptTokens(482_000, "de"), "482.000");
  // Japanese counts in 万, so the receipt takes Intl's own unit.
  assert.equal(formatReceiptTokens(482_000, "ja"), "48.2\u4e07");
  assert.equal(formatReceiptTokens(1_234_000, "ja"), "123.4\u4e07");
  assert.equal(formatReceiptTokens(1_234_000, "zh-CN"), "123.4\u4e07");
  assert.equal(formatReceiptTokens(950, "pt-BR"), "950");
  for (const value of [482_000, 1_234_000, 999_600]) {
    assert.doesNotMatch(formatReceiptTokens(value, "pt-BR"), /\d[KMB]$/, String(value));
    assert.doesNotMatch(formatReceiptTokens(value, "es"), /\d[KMB]$/, String(value));
  }
});

test("receipt footer uses the content left padding", () => {
  const layout = getReceiptCardLayout();

  assert.equal(layout.footer.x, layout.content.left);
  assert.deepEqual(layout.card, { width: 1080, height: 1080, radius: 28 });
});

test("receipt period formatting uses the requested short form", () => {
  assert.equal(formatReceiptPeriod("2026-08-25", "2026-08-31"), "AUG 25 \u2013 AUG 31");
});

test("receipt data covers seven local days and summarizes agent savings", () => {
  const activity: DailyTokenActivity[] = [
    day("2026-08-25", 100, 400),
    day("2026-08-27", 300, 600),
    day("2026-08-31", 600, 2_000),
  ];
  const lanes: LaneUsage[] = [
    lane("codex_chatgpt", "openai", 700),
    lane("claude_subscription", "anthropic", 300),
    lane("codex_chatgpt", "openai", 200),
  ];
  const totals = {
    tokensSaved: 10_000,
    savingsUsd: 20,
  } as SavingsTotals;
  const account = {
    signedIn: true,
    referral: {
      code: "K7PQ2M4X",
      link: "https://halv.ai/i/K7PQ2M4X",
      trialDays: 14,
      invited: 3,
      rewarded: 1,
      claimedCode: null,
    },
  } as AccountAuthStatus;

  const receipt = buildReceiptData({
    dailyTokenActivity: activity,
    usageByLane: lanes,
    weeklyTokensSaved: 1_000,
    totals,
    account,
    now: new Date(2026, 7, 31, 23, 30),
  });

  assert.equal(receipt.periodStart, "2026-08-25");
  assert.equal(receipt.periodEnd, "2026-08-31");
  assert.deepEqual(receipt.daily, [100, 0, 300, 0, 0, 0, 600]);
  assert.equal(receipt.percentSaved, 25);
  // No dollars in the period: the receipt does not pro-rate all-time dollars.
  assert.equal(receipt.savingsUsd, null);
  assert.equal(receipt.inviteCode, "K7PQ2M4X");
  assert.deepEqual(receipt.agents, [
    { label: "Codex", tokensSaved: 900, percent: 75 },
    { label: "Claude Code", tokensSaved: 300, percent: 25 },
  ]);
  assert.equal(
    formatReceiptSummary(receipt),
    "Cached once, reused all week. 25% of my agent traffic ran through halv \u2014 Codex 75%, Claude Code 25%.",
  );
});

test("receipt leads with the period's own dollars", () => {
  const activity: DailyTokenActivity[] = [
    { ...day("2026-08-30", 400, 400), dollarsUsd: 0.25 },
    { ...day("2026-08-31", 600, 2_000), dollarsUsd: 1.0 },
  ];
  const receipt = buildReceiptData({
    dailyTokenActivity: activity,
    usageByLane: [],
    weeklyTokensSaved: 1_000,
    weeklyDollarsUsd: 1.25,
    totals: { tokensSaved: 50_000, savingsUsd: 900 } as SavingsTotals,
    account: null,
    now: new Date(2026, 7, 31, 23, 30),
  });

  assert.equal(receipt.savingsUsd, 1.25);
  assert.deepEqual(receipt.dailyUsd, [0, 0, 0, 0, 0, 0.25, 1]);
  assert.equal(formatReceiptUsd(receipt.savingsUsd ?? 0), "$1.25");
  assert.ok(
    formatReceiptSummary(receipt).startsWith(
      "1K tokens kept out of context, at API prices. ",
    ),
  );
});

test("receipt image follows the app's language and currency format", () => {
  const nbsp = "\u00a0";
  assert.equal(formatReceiptUsd(3.6, "de"), `3,60${nbsp}$`);
  assert.equal(formatReceiptUsd(3.6, "pt-BR"), `$${nbsp}3,60`);
  assert.equal(formatReceiptUsd(3.6), "$3.60");
  assert.equal(formatReceiptTokens(1_200_000, "de"), `1,2${nbsp}Mio.`);
  assert.equal(formatReceiptPeriod("2026-08-25", "2026-08-31", "de"), "25. AUG. \u2013 31. AUG.");

  const receipt = buildReceiptData({
    dailyTokenActivity: [{ ...day("2026-08-31", 1_000, 2_000), dollarsUsd: 3.6 }],
    usageByLane: [lane("codex_chatgpt", "openai", 1_000)],
    weeklyTokensSaved: 1_200_000,
    weeklyDollarsUsd: 3.6,
    totals: null,
    account: null,
    now: new Date(2026, 7, 31, 23, 30),
  });
  assert.equal(
    formatReceiptSummary(receipt, "pt-BR"),
    "1,2\u00a0mi tokens mantidos fora do contexto, a preços de API. 100% do tráfego dos meus agentes passou pelo Halv \u2014 Codex 100%.",
  );
  assert.equal(
    formatReceiptSummary(receipt),
    "1.2M tokens kept out of context, at API prices. 100% of my agent traffic ran through halv \u2014 Codex 100%.",
  );
});

const twoAgentWeek: ReceiptData = {
  periodStart: "2026-08-25",
  periodEnd: "2026-08-31",
  tokensSaved: 482_000,
  savingsUsd: 3.6,
  percentSaved: 96,
  daily: [0, 0, 0, 0, 0, 0, 482_000],
  dailyUsd: [0, 0, 0, 0, 0, 0, 3.6],
  agents: [
    { label: "Codex", tokensSaved: 289_200, percent: 60 },
    { label: "Claude Code", tokensSaved: 192_800, percent: 40 },
  ],
  receiptId: null,
  inviteCode: null,
};

test("receipt agent breakdown uses the language's percent format", () => {
  const nbsp = "\u00a0";
  assert.ok(formatReceiptSummary(twoAgentWeek, "de").endsWith(`Codex 60${nbsp}%, Claude Code 40${nbsp}%.`));
  assert.ok(formatReceiptSummary(twoAgentWeek).endsWith("Codex 60%, Claude Code 40%."));
});

test("receipt summary has no space after a full-width stop", () => {
  for (const locale of ["ja", "zh-CN", "zh-TW"] as const) {
    const summary = formatReceiptSummary(twoAgentWeek, locale);
    assert.match(summary, /\u3002\S/u, locale);
    assert.doesNotMatch(summary, /\u3002 /u, locale);
  }
});

// Every character is half the font size wide: a stand-in for the canvas
// (54 characters a line at 31 px, 70 at 24 px).
const monospace = (text: string, fontSize: number) =>
  (Array.from(text).length * fontSize) / 2;

test("receipt summary shrinks to two lines instead of cutting the agents", () => {
  const short = layoutReceiptSummary("a".repeat(40), 850, monospace);
  assert.equal(short.fontSize, 31);
  assert.equal(short.lineHeight, 37);
  assert.deepEqual(short.lines, ["a".repeat(40)]);

  const text = Array.from({ length: 11 }, () => "abcdefghij").join(" ");
  const layout = layoutReceiptSummary(text, 850, monospace);
  assert.equal(layout.truncated, false);
  assert.equal(layout.lines.length, 2);
  assert.ok(layout.fontSize < 31 && layout.fontSize >= 24, String(layout.fontSize));
  assert.equal(layout.lines.join(" "), text);
});

test("receipt summary keeps a third line at the smallest size before an ellipsis", () => {
  const words = (count: number) => Array.from({ length: count }, () => "abcdefghij").join(" ");
  const three = layoutReceiptSummary(words(15), 850, monospace);
  assert.equal(three.fontSize, 24);
  assert.equal(three.lines.length, 3);
  assert.equal(three.truncated, false);

  const four = layoutReceiptSummary(words(40), 850, monospace);
  assert.equal(four.lines.length, 3);
  assert.equal(four.truncated, true);
  assert.ok(four.lines[2].endsWith("\u2026"));
});

test("receipt summary wraps Japanese and Chinese between characters", () => {
  const text = `${"\u6f22".repeat(69)}\u3002${"\u5b57".repeat(60)}`;
  const layout = layoutReceiptSummary(text, 850, monospace);
  assert.equal(layout.truncated, false);
  assert.ok(layout.lines.length > 1);
  assert.equal(layout.lines.join(""), text);
  for (const line of layout.lines) {
    assert.ok(monospace(line, layout.fontSize) <= 850, line);
    assert.ok(!line.startsWith("\u3002"), "a stop never starts a line");
  }
});

test("receipt headline keeps its size when it fits and shrinks when it does not", () => {
  // 248 px is the full size; at half the font a character, 7 characters fit 920.
  assert.equal(fitReceiptHeadline("48.2M", 920, monospace), 248);
  const size = fitReceiptHeadline("48,2\u00a0Mio.", 920, monospace);
  assert.ok(size < 248, String(size));
  assert.ok(monospace("48,2\u00a0Mio.", size) <= 920);
  assert.ok(monospace("48,2\u00a0Mio.", size + 1) > 920);
});

/**
 * Draws the receipt on a stand-in canvas whose text is half the font size
 * wide per character, and returns each headline fillText with its width.
 */
function drawnHeadlines(data: ReceiptData, locale: Parameters<typeof drawReceiptCard>[3]) {
  const calls: { text: string; width: number; maxWidth: number | undefined }[] = [];
  const fontSize = (font: string) => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 10);
  const gradient = { addColorStop() {} };
  const state: Record<string, unknown> = { font: "10px sans-serif" };
  const context = new Proxy(
    state,
    {
      get(target, key) {
        if (key === "measureText") {
          return (text: string) => ({ width: monospace(text, fontSize(String(target.font))) });
        }
        if (key === "fillText") {
          return (text: string, _x: number, _y: number, maxWidth?: number) => {
            if (String(target.font).startsWith("700 ") && fontSize(String(target.font)) > 100) {
              calls.push({ text, width: monospace(text, fontSize(String(target.font))), maxWidth });
            }
          };
        }
        if (key === "createRadialGradient" || key === "createLinearGradient") {
          return () => gradient;
        }
        if (key in target) {
          return target[key as string];
        }
        return () => {};
      },
      set(target, key, value) {
        target[key as string] = value;
        return true;
      },
    },
  );
  const canvas = { width: 0, height: 0, style: {}, getContext: () => context };
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = { devicePixelRatio: 1 };
  try {
    drawReceiptCard(
      canvas as unknown as HTMLCanvasElement,
      data,
      {
        accent: "#22c55e",
        accentContrast: "#000000",
        bg: "#000000",
        border: "#ffffff",
        fg: "#ffffff",
        muted: "#999999",
        secondary: "#cccccc",
      },
      locale,
    );
  } finally {
    globals.window = previous;
  }
  return calls;
}

test("receipt headline in German shrinks its font instead of being squeezed", () => {
  const big = { ...twoAgentWeek, tokensSaved: 48_213_000, savingsUsd: null };
  const [german] = drawnHeadlines(big, "de");
  assert.equal(german.text, "48,2\u00a0Mio.");
  assert.ok(german.width <= (german.maxWidth ?? 0), `${german.width} > ${String(german.maxWidth)}`);
  const [english] = drawnHeadlines(big, "en");
  assert.equal(english.text, "48.2M");
  assert.equal(english.width, monospace("48.2M", 248));
});

function day(
  date: string,
  tokensSaved: number,
  inputTokens: number,
): DailyTokenActivity {
  return { date, inputTokens, outputTokens: 0, tokensSaved };
}

function lane(
  laneName: LaneUsage["lane"],
  provider: LaneUsage["provider"],
  tokensSaved: number,
): LaneUsage {
  return {
    lane: laneName,
    provider,
    billing: "plan",
    requests: 1,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    tokensSaved,
  };
}

test("receipt invite pill keeps the longest code inside the pill in every language", () => {
  const layout = getReceiptCardLayout();
  const rightEdge = layout.footer.inviteX + layout.footer.inviteWidth;
  const catalogDir = new URL("../src/i18n/catalogs/", import.meta.url);
  const labels: Array<readonly [string, string]> = readdirSync(catalogDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const catalog = JSON.parse(
        readFileSync(new URL(name, catalogDir), "utf8"),
      ) as Record<string, string>;
      return [name, catalog["Invite code"]] as const;
    });
  labels.push(["en", "Invite code"]);
  assert.equal(labels.length, 11);
  const glyph = 0.62;
  const footerTextRight = layout.footer.x + 24 + 22 * glyph * "halv.ai/r/".length + 22 * glyph * 16;
  for (const [name, label] of labels) {
    for (const codeLength of [8, 11, 16, 24, 32, 48, 64, 80, 128, 400]) {
      const text = `${label} ${"W".repeat(codeLength)}`.toLocaleUpperCase();
      const measure = (size: number, spacing: number) =>
        Array.from(text).length * size * glyph + (Array.from(text).length - 1) * spacing;
      const pill = layoutReceiptInvitePill(measure, layout, footerTextRight);
      const where = `${name} code length ${codeLength}`;
      assert.equal(pill.x + pill.width, rightEdge, where);
      assert.ok(
        measure(pill.fontSize, pill.letterSpacing) <= pill.width - 40 + 1e-6,
        `${where}: text overflows pill`,
      );
      assert.ok(pill.x >= 0 && pill.x + pill.width <= 1080, `${where}: pill leaves the canvas`);
      assert.ok(pill.x >= footerTextRight + 24 - 1e-6 || pill.width === layout.footer.inviteWidth, `${where}: pill hits footer link`);
      if (codeLength <= 11) assert.ok(pill.fontSize >= 12, where);
    }
  }
});
