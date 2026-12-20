import assert from "node:assert/strict";
import test from "node:test";

import { formatPlanResetDuration } from "../src/format.ts";

test("formats plan reset durations below one hour", () => {
  assert.equal(formatPlanResetDuration(5), "05m");
});

test("formats plan reset durations below one day", () => {
  assert.equal(formatPlanResetDuration(90), "1h 30m");
  assert.equal(formatPlanResetDuration(5 * 60 + 2), "5h 02m");
});

test("formats plan reset durations above one day", () => {
  assert.equal(formatPlanResetDuration(2 * 24 * 60 + 5 * 60 + 2), "2d 05h 02m");
});

test("formats the exact one-day boundary with day units", () => {
  assert.equal(formatPlanResetDuration(24 * 60), "1d 00h 00m");
});

import { formatUsdCompact } from "../src/format.ts";

test("formats dollars saved in the compact form of ADR 0015", () => {
  const cases: [number, string][] = [
    [0, "$0"],
    [0.004, "<$0.01"],
    [0.42, "$0.42"],
    [4.27, "$4.27"],
    [9.996, "$10"],
    [12.34, "$12.3"],
    [12, "$12"],
    [99.96, "$100"],
    [123.4, "$123"],
    [999.6, "$1K"],
    [1_234, "$1.2K"],
    [12_000, "$12K"],
    [1_234_567, "$1.2M"],
    [-0.42, "-$0.42"],
    [Number.NaN, "$0"],
  ];
  for (const [value, expected] of cases) {
    assert.equal(formatUsdCompact(value), expected, String(value));
  }
  assert.equal(formatUsdCompact(null), "$0");
});

test("formats dollars saved in the app locale", () => {
  assert.equal(formatUsdCompact(0.42, "pt-BR"), "$ 0,42");
  assert.equal(formatUsdCompact(12.34, "pt-BR"), "$ 12,3");
  assert.equal(formatUsdCompact(0.42, "de-DE"), "0,42 $");
  assert.equal(formatUsdCompact(0.004, "de-DE"), "<0,01 $");
  assert.equal(formatUsdCompact(1_234_567, "de-DE"), "1,2 Mio. $");
  assert.equal(formatUsdCompact(0.42, "ja-JP"), "$0.42");
  assert.equal(formatUsdCompact(12_345, "ja-JP"), "$1.2万");
});

test("keeps the status bar amount within seven characters in English", () => {
  for (const value of [0.004, 4.27, 99.9, 999, 12_345, 999_999, 12_345_678]) {
    assert.ok(formatUsdCompact(value).length <= 7, formatUsdCompact(value));
  }
});

import { formatCompactTokens, formatRelativeTimeIn } from "../src/format.ts";

test("formats compact token counts in English as before", () => {
  const cases: [number, string][] = [
    [0, "0"],
    [999, "999"],
    [1_000, "1K"],
    [1_500, "1.5K"],
    [3_150, "3.1K"],
    [293_700, "293.7K"],
    [999_950, "1000K"],
    [1_900_000, "1.9M"],
    [2_500_000_000, "2500M"],
    [-1_500, "-1.5K"],
    [Number.NaN, "0"],
  ];
  for (const [value, expected] of cases) {
    assert.equal(formatCompactTokens(value), expected, String(value));
    assert.equal(formatCompactTokens(value, "en-US"), expected, String(value));
  }
  assert.equal(formatCompactTokens(null), "0");
  assert.equal(formatCompactTokens(undefined), "0");
});

test("formats compact token counts in pt-BR", () => {
  assert.equal(formatCompactTokens(999, "pt-BR"), "999");
  assert.equal(formatCompactTokens(1_500, "pt-BR"), "1,5\u00a0mil");
  assert.equal(formatCompactTokens(293_700, "pt-BR"), "293,7\u00a0mil");
  assert.equal(formatCompactTokens(1_900_000, "pt-BR"), "1,9\u00a0mi");
  assert.equal(formatCompactTokens(2_500_000_000, "pt-BR"), "2500\u00a0mi");
  assert.equal(formatCompactTokens(-1_500, "pt-BR"), "-1,5\u00a0mil");
});

test("formats compact token counts in es", () => {
  assert.equal(formatCompactTokens(999, "es-ES"), "999");
  assert.equal(formatCompactTokens(1_500, "es-ES"), "1,5\u00a0mil");
  assert.equal(formatCompactTokens(293_700, "es-ES"), "293,7\u00a0mil");
  assert.equal(formatCompactTokens(1_900_000, "es-ES"), "1,9\u00a0M");
});

test("falls back to the locale's own unit when it has none for the tier", () => {
  assert.equal(formatCompactTokens(1_500, "de-DE"), "1500");
  assert.equal(formatCompactTokens(1_900_000, "de-DE"), "1,9\u00a0Mio.");
  assert.equal(formatCompactTokens(293_700, "ja-JP"), "29.4万");
  assert.equal(formatCompactTokens(1_900_000, "ja-JP"), "190万");
});

test("the locale's own unit keeps the digits the tier rounding would drop", () => {
  // 万 is 10^4, so rounding to a tenth of a million first loses a digit.
  assert.equal(formatCompactTokens(1_234_000, "ja-JP"), "123.4万");
  assert.equal(formatCompactTokens(1_234_000, "zh-CN"), "123.4万");
  assert.equal(formatCompactTokens(1_234_000, "zh-TW"), "123.4萬");
  assert.equal(formatCompactTokens(1_234_000, "ko-KR"), "123.4만");
  assert.equal(formatCompactTokens(-1_234_000, "ja-JP"), "-123.4万");
  // German writes thousands out in full, so no rounded zeros either.
  assert.equal(formatCompactTokens(12_345, "de-DE"), "12.345");
  // English always has the tier's unit and is unchanged.
  assert.equal(formatCompactTokens(1_234_000, "en-US"), "1.2M");
  assert.equal(formatCompactTokens(12_345, "en-US"), "12.3K");
});

test("relative times read in the app locale and stay the same in English", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
  const hours = 3 * 60 * 60;
  assert.equal(formatRelativeTimeIn(at(10), "en-US", now), "just now");
  assert.equal(formatRelativeTimeIn(at(hours), "en-US", now), "3h ago");
  assert.equal(formatRelativeTimeIn(at(5 * 60), "en-US", now), "5m ago");
  assert.equal(formatRelativeTimeIn(at(-2 * 86_400), "en-US", now), "in 2d");
  assert.equal(formatRelativeTimeIn(at(hours), "pt-BR", now), "h\u00e1 3 h");
  assert.equal(formatRelativeTimeIn(at(hours), "es-ES", now), "hace 3 h");
  assert.equal(formatRelativeTimeIn(at(hours), "de-DE", now), "vor 3 Std.");
  assert.equal(formatRelativeTimeIn(at(hours), "ja-JP", now), "3 \u6642\u9593\u524d");
  assert.equal(formatRelativeTimeIn(at(10), "pt-BR", now), "agora");
  assert.equal(formatRelativeTimeIn("not a date", "pt-BR", now), null);
  for (const intlLocale of ["pt-BR", "es-ES", "fr-FR", "de-DE", "it-IT", "nl-NL", "ja-JP", "zh-CN", "zh-TW", "ko-KR"]) {
    for (const secondsAgo of [10, 5 * 60, hours, 2 * 86_400, 9 * 86_400, 60 * 86_400, 400 * 86_400]) {
      const text = formatRelativeTimeIn(at(secondsAgo), intlLocale, now) ?? "";
      assert.doesNotMatch(text, /\bago\b|just now/, `${intlLocale} ${secondsAgo}`);
    }
  }
});
