import { formatCompactTier, formatUsdCompact } from "./format.ts";
import { getLocaleDefinition, type Locale } from "./i18n/config.ts";
import {
  formatMessage,
  translateText,
  type MessageValues,
} from "./i18n/messages.ts";
import { calculateInputSavings } from "./savings.ts";
import { buildSavingsSparkline } from "./savingsSparkline.ts";
import type {
  AccountAuthStatus,
  DailyTokenActivity,
  LaneUsage,
  SavingsTotals,
} from "./types.ts";
import { summarizeSavingsByLane } from "./usageByLane.ts";

const CARD_WIDTH = 1080;
const CARD_HEIGHT = 1080;
const DAYS_IN_PERIOD = 7;

export type ReceiptData = {
  periodStart: string;
  periodEnd: string;
  tokensSaved: number;
  /** Dollars saved in the period (ADR 0015); null before the dollar metric. */
  savingsUsd: number | null;
  percentSaved: number | null;
  daily: number[];
  /** Dollars saved per day; the bars use them when the period has dollars. */
  dailyUsd: number[];
  agents: { label: string; tokensSaved: number; percent: number }[];
  receiptId: string | null;
  inviteCode: string | null;
};

export function getReceiptCardLayout() {
  const contentLeft = 80;
  const contentRight = CARD_WIDTH - contentLeft;

  return {
    card: { width: CARD_WIDTH, height: CARD_HEIGHT, radius: 28 },
    content: { left: contentLeft, right: contentRight },
    header: { baseline: 106 },
    headline: {
      valueBaseline: 426,
      labelBaseline: 510,
      summaryBaseline: 570,
      summaryLineHeight: 37,
      summaryWidth: 850,
    },
    dailyBars: {
      x: contentLeft,
      baseline: 840,
      barWidth: 118,
      gap: 16,
      radius: 5,
      scale: 4.17,
      dayBaseline: 875,
    },
    footer: {
      x: contentLeft,
      rightX: contentRight,
      dividerY: 914,
      baseline: 977,
      inviteX: 650,
      inviteY: 940,
      inviteWidth: 350,
      inviteHeight: 60,
    },
  };
}

export type ReceiptTheme = {
  accent: string;
  accentContrast: string;
  bg: string;
  border: string;
  fg: string;
  muted: string;
  secondary: string;
};

type BuildReceiptDataInput = {
  dailyTokenActivity: readonly DailyTokenActivity[];
  usageByLane: readonly LaneUsage[];
  weeklyTokensSaved: number | null;
  weeklyDollarsUsd?: number | null;
  totals: SavingsTotals | null;
  account: AccountAuthStatus | null;
  now: Date;
};

export function formatReceiptTokens(value: number, locale: Locale = "en"): string {
  const safeValue = finiteNonnegative(value);
  const { intlLocale } = getLocaleDefinition(locale);
  if (Math.round(safeValue) < 1_000) {
    return new Intl.NumberFormat(intlLocale, { maximumFractionDigits: 0 }).format(
      safeValue,
    );
  }

  const tiers = [1_000_000_000, 1_000_000, 1_000];
  const found = tiers.findIndex((threshold) => safeValue >= threshold);
  let tierIndex = found < 0 ? tiers.length - 1 : found;
  let compact = compactUnit(safeValue, tiers[tierIndex]);
  // 999,600 rounds to 1000K; the next unit up reads 1M.
  if (compact.rounded >= 1_000 && tierIndex > 0) {
    tierIndex -= 1;
    compact = compactUnit(safeValue, tiers[tierIndex]);
  }
  // The unit follows the app language like the rest of the receipt:
  // 482K in English, 482 mil in pt-BR.
  return formatCompactTier(compact.rounded, tiers[tierIndex], intlLocale, {
    maximumFractionDigits: compact.digits,
    useGrouping: true,
    exact: safeValue,
  });
}

function compactUnit(value: number, threshold: number) {
  const scaled = value / threshold;
  const digits = scaled >= 100 || Number.isInteger(scaled) ? 0 : 1;
  return { digits, rounded: Number(scaled.toFixed(digits)) };
}

export function formatReceiptPeriod(
  periodStart: string,
  periodEnd: string,
  locale: Locale = "en",
) {
  const { intlLocale } = getLocaleDefinition(locale);
  const format = (key: string) =>
    dateFromKey(key).toLocaleDateString(intlLocale, {
      month: "short",
      day: "numeric",
    });
  return `${format(periodStart)} \u2013 ${format(periodEnd)}`.toLocaleUpperCase(
    intlLocale,
  );
}

/** The receipt follows the app's language, so its dollars use that locale. */
export function formatReceiptUsd(value: number, locale: Locale = "en"): string {
  return formatUsdCompact(
    finiteNonnegative(value),
    getLocaleDefinition(locale).intlLocale,
  );
}

export function receiptHasDollars(data: ReceiptData): boolean {
  return data.savingsUsd !== null && data.savingsUsd > 0;
}

export function formatReceiptSummary(data: ReceiptData, locale: Locale = "en") {
  const translate = receiptTranslator(locale);
  const percent = new Intl.NumberFormat(getLocaleDefinition(locale).intlLocale, {
    style: "percent",
    maximumFractionDigits: 0,
  });
  const kept = receiptHasDollars(data)
    ? translate("{tokens} tokens kept out of context, at API prices.", {
        tokens: formatReceiptTokens(data.tokensSaved, locale),
      })
    : translate("Cached once, reused all week.");
  const agents = data.agents
    .slice(0, 2)
    .map((agent) => `${agent.label} ${percent.format(Math.round(agent.percent) / 100)}`)
    .join(", ");
  const breakdown = agents ? ` \u2014 ${agents}` : "";
  const traffic =
    data.percentSaved === null
      ? translate("My agent traffic ran through halv{breakdown}.", { breakdown })
      : translate("{percent}% of my agent traffic ran through halv{breakdown}.", {
          percent: Math.round(data.percentSaved),
          breakdown,
        });
  // Chinese and Japanese sentences follow a full-width stop with no space.
  return /[\u3002\uff01\uff1f]$/u.test(kept) ? `${kept}${traffic}` : `${kept} ${traffic}`;
}

const HEADLINE_FONT_SIZE = 248;

export function receiptHeadlineFont(fontSize: number) {
  return `700 ${fontSize}px Arial, ui-sans-serif, system-ui, sans-serif`;
}

/**
 * The largest headline size, up to 248 px, at which the number fits the
 * content width. Long units ("48,2 Mio.") get a smaller font instead of
 * the narrower glyphs the canvas maxWidth would squeeze them into.
 */
export function fitReceiptHeadline(
  text: string,
  maxWidth: number,
  measure: (text: string, fontSize: number) => number,
): number {
  let fontSize = HEADLINE_FONT_SIZE;
  const width = measure(text, fontSize);
  if (width <= maxWidth) {
    return fontSize;
  }
  fontSize = Math.floor((fontSize * maxWidth) / width);
  while (fontSize > 1 && measure(text, fontSize) > maxWidth) {
    fontSize -= 1;
  }
  return fontSize;
}

const SUMMARY_FONT_SIZE = 31;
const SUMMARY_MIN_FONT_SIZE = 24;
const SUMMARY_MAX_LINES = 2;
// The tallest bar's value label starts near y=669, so a third line at the
// smallest size (baseline 628) still clears it.
const SUMMARY_OVERFLOW_LINES = 3;

export function receiptSummaryFont(fontSize: number) {
  return `400 ${fontSize}px ui-sans-serif, system-ui, sans-serif`;
}

export type ReceiptSummaryLayout = {
  fontSize: number;
  lineHeight: number;
  lines: string[];
  truncated: boolean;
};

/**
 * Translations run longer than the English copy, so the summary shrinks until
 * it fits two lines instead of cutting the agent breakdown with an ellipsis.
 */
export function layoutReceiptSummary(
  text: string,
  maxWidth: number,
  measure: (text: string, fontSize: number) => number,
): ReceiptSummaryLayout {
  const { summaryLineHeight } = getReceiptCardLayout().headline;
  const lineHeightFor = (fontSize: number) =>
    Math.round((fontSize * summaryLineHeight) / SUMMARY_FONT_SIZE);
  for (let fontSize = SUMMARY_FONT_SIZE; fontSize >= SUMMARY_MIN_FONT_SIZE; fontSize -= 1) {
    const lines = wrapText(text, maxWidth, (line) => measure(line, fontSize));
    if (lines.length <= SUMMARY_MAX_LINES) {
      return { fontSize, lineHeight: lineHeightFor(fontSize), lines, truncated: false };
    }
  }
  const fontSize = SUMMARY_MIN_FONT_SIZE;
  const fit = (line: string) => measure(line, fontSize);
  const lines = wrapText(text, maxWidth, fit);
  const truncated = lines.length > SUMMARY_OVERFLOW_LINES;
  const visible = lines.slice(0, SUMMARY_OVERFLOW_LINES);
  if (truncated) {
    let last = visible[visible.length - 1] ?? "";
    while (last && fit(`${last}\u2026`) > maxWidth) {
      last = last.slice(0, -1).trimEnd();
    }
    visible[visible.length - 1] = `${last}\u2026`;
  }
  return { fontSize, lineHeight: lineHeightFor(fontSize), lines: visible, truncated };
}

// Han and kana have no spaces between words, so each character (with the
// punctuation that must stay on its line) is a break opportunity.
const WRAP_TOKEN =
  /\s+|[\uff08\u300c\u300e]*[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff01-\uff60][\u3001\u3002\uff09\uff0c\uff1a\u300d\u300f\uff01\uff1f]*|[^\s\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff01-\uff60]+/gu;

function wrapText(
  text: string,
  maxWidth: number,
  measure: (text: string) => number,
): string[] {
  const lines: string[] = [];
  let line = "";
  let space = false;
  for (const [token] of text.matchAll(WRAP_TOKEN)) {
    if (/^\s+$/u.test(token)) {
      space = line.length > 0;
      continue;
    }
    const candidate = `${line}${space ? " " : ""}${token}`;
    if (line && measure(candidate) > maxWidth) {
      lines.push(line);
      line = token;
    } else {
      line = candidate;
    }
    space = false;
  }
  if (line) lines.push(line);
  return lines;
}

function receiptTranslator(locale: Locale) {
  return (source: string, values: MessageValues = {}) =>
    formatMessage(translateText(locale, source), values);
}

export function buildReceiptData({
  dailyTokenActivity,
  usageByLane,
  weeklyTokensSaved,
  weeklyDollarsUsd = null,
  account,
  now,
}: BuildReceiptDataInput): ReceiptData {
  const periodEndDate = localDay(now);
  const periodStartDate = addLocalDays(periodEndDate, -(DAYS_IN_PERIOD - 1));
  const periodStart = dateKey(periodStartDate);
  const periodEnd = dateKey(periodEndDate);
  const activityByDate = new Map(
    dailyTokenActivity.map((activity) => [activity.date, activity]),
  );
  const periodActivity = Array.from({ length: DAYS_IN_PERIOD }, (_, index) =>
    activityByDate.get(dateKey(addLocalDays(periodStartDate, index))),
  );
  const daily = periodActivity.map((activity) =>
    finiteNonnegative(activity?.tokensSaved ?? 0),
  );
  const tokensSaved = finiteNonnegative(
    weeklyTokensSaved ?? daily.reduce((total, value) => total + value, 0),
  );
  const compressedInputTokens = periodActivity.reduce(
    (total, activity) => total + finiteNonnegative(activity?.inputTokens ?? 0),
    0,
  );
  const inputSavings = calculateInputSavings(compressedInputTokens, tokensSaved);
  const dailyUsd = periodActivity.map((activity) =>
    finiteNonnegative(activity?.dollarsUsd ?? 0),
  );
  // The period's own dollars. Old savings have no dollar method, so a
  // period before the dollar metric has no dollar value.
  const periodUsd = finiteNonnegative(
    weeklyDollarsUsd ?? dailyUsd.reduce((total, value) => total + value, 0),
  );
  const savingsUsd = periodUsd > 0 ? periodUsd : null;

  return {
    periodStart,
    periodEnd,
    tokensSaved,
    savingsUsd,
    percentSaved: inputSavings?.percent ?? null,
    daily,
    dailyUsd,
    agents: summarizeSavingsByLane(usageByLane)
      .slice(0, 4)
      .map(({ label, tokensSaved: laneTokensSaved, percent }) => ({
        label,
        tokensSaved: laneTokensSaved,
        percent,
      })),
    receiptId: null,
    inviteCode:
      account?.referral?.code ?? account?.entitlements?.referral?.code ?? null,
  };
}

export function drawReceiptCard(
  canvas: HTMLCanvasElement,
  data: ReceiptData,
  theme: ReceiptTheme,
  locale: Locale = "en",
) {
  const translate = receiptTranslator(locale);
  const { intlLocale } = getLocaleDefinition(locale);
  const layout = getReceiptCardLayout();
  const ratio = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.round(layout.card.width * ratio);
  canvas.height = Math.round(layout.card.height * ratio);
  canvas.style.aspectRatio = `${layout.card.width} / ${layout.card.height}`;
  canvas.style.width = `${layout.card.width}px`;
  canvas.style.height = "auto";

  const context = canvas.getContext("2d");
  if (!context) {
    return;
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, layout.card.width, layout.card.height);

  drawRoundedRectPath(
    context,
    0.5,
    0.5,
    layout.card.width - 1,
    layout.card.height - 1,
    layout.card.radius,
  );
  context.save();
  context.clip();
  context.fillStyle = theme.bg;
  context.fillRect(0, 0, layout.card.width, layout.card.height);
  const glow = context.createRadialGradient(
    layout.card.width,
    layout.card.height,
    0,
    layout.card.width,
    layout.card.height,
    560,
  );
  glow.addColorStop(0, colorWithAlpha(theme.accent, 0.1));
  glow.addColorStop(1, colorWithAlpha(theme.accent, 0));
  context.fillStyle = glow;
  context.fillRect(0, 0, layout.card.width, layout.card.height);
  context.restore();
  context.strokeStyle = colorWithAlpha(theme.border, 0.28);
  context.lineWidth = 1;
  drawRoundedRectPath(
    context,
    0.5,
    0.5,
    layout.card.width - 1,
    layout.card.height - 1,
    layout.card.radius,
  );
  context.stroke();

  context.textBaseline = "alphabetic";
  context.fillStyle = theme.fg;
  context.font = "500 24px ui-monospace, SFMono-Regular, Menlo, monospace";
  drawLetterSpacedText(
    context,
    "HALV",
    layout.content.left,
    layout.header.baseline,
    8,
  );
  context.textAlign = "right";
  context.font = "500 20px ui-monospace, SFMono-Regular, Menlo, monospace";
  context.fillStyle = theme.muted;
  context.fillText(
    formatReceiptPeriod(data.periodStart, data.periodEnd, locale),
    layout.content.right,
    layout.header.baseline,
  );

  context.textAlign = "left";
  context.fillStyle = theme.accent;
  const dollars = receiptHasDollars(data);
  const headline = dollars
    ? formatReceiptUsd(data.savingsUsd ?? 0, locale)
    : formatReceiptTokens(data.tokensSaved, locale);
  const headlineWidth = layout.content.right - layout.content.left;
  context.font = receiptHeadlineFont(
    fitReceiptHeadline(headline, headlineWidth, (text, fontSize) => {
      context.font = receiptHeadlineFont(fontSize);
      return context.measureText(text).width;
    }),
  );
  context.fillText(
    headline,
    layout.content.left,
    layout.headline.valueBaseline,
    headlineWidth,
  );
  context.fillStyle = theme.fg;
  context.font = "700 48px ui-sans-serif, system-ui, sans-serif";
  context.fillText(
    dollars
      ? translate("saved with Halv this week")
      : translate("tokens saved this week"),
    layout.content.left,
    layout.headline.labelBaseline,
    layout.content.right - layout.content.left,
  );
  context.fillStyle = theme.secondary;
  const summary = layoutReceiptSummary(
    formatReceiptSummary(data, locale),
    layout.headline.summaryWidth,
    (text, fontSize) => {
      context.font = receiptSummaryFont(fontSize);
      return context.measureText(text).width;
    },
  );
  context.font = receiptSummaryFont(summary.fontSize);
  summary.lines.forEach((line, index) => {
    context.fillText(
      line,
      layout.content.left,
      layout.headline.summaryBaseline + index * summary.lineHeight,
    );
  });

  drawDailyBars(
    context,
    data.periodStart,
    dollars ? data.dailyUsd : data.daily,
    (value) =>
      dollars ? formatReceiptUsd(value, locale) : formatReceiptTokens(value, locale),
    intlLocale,
    theme,
    layout,
  );

  context.textAlign = "left";
  context.strokeStyle = colorWithAlpha(theme.border, 0.24);
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(layout.content.left, layout.footer.dividerY);
  context.lineTo(layout.content.right, layout.footer.dividerY);
  context.stroke();

  context.fillStyle = theme.accent;
  context.beginPath();
  context.arc(layout.footer.x + 5, layout.footer.baseline - 8, 5, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = theme.fg;
  context.font = "500 22px ui-monospace, SFMono-Regular, Menlo, monospace";
  context.fillText(
    data.receiptId ? `halv.ai/r/${data.receiptId}` : "halv.ai",
    layout.footer.x + 24,
    layout.footer.baseline,
  );
  if (data.inviteCode) {
    const invite = `${translate("Invite code")} ${data.inviteCode}`.toLocaleUpperCase(
      intlLocale,
    );
    const inviteFont = (size: number) =>
      `500 ${size}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    context.font = "500 22px ui-monospace, SFMono-Regular, Menlo, monospace";
    const footerTextRight =
      layout.footer.x +
      24 +
      context.measureText(data.receiptId ? `halv.ai/r/${data.receiptId}` : "halv.ai").width;
    const pill = layoutReceiptInvitePill(
      (size, spacing) => {
        context.font = inviteFont(size);
        return letterSpacedWidth(context, invite, spacing);
      },
      layout,
      footerTextRight,
    );
    context.fillStyle = theme.accent;
    drawRoundedRectPath(
      context,
      pill.x,
      layout.footer.inviteY,
      pill.width,
      layout.footer.inviteHeight,
      layout.footer.inviteHeight / 2,
    );
    context.fill();
    context.fillStyle = theme.accentContrast;
    context.textAlign = "left";
    context.font = inviteFont(pill.fontSize);
    drawCenteredLetterSpacedText(
      context,
      invite,
      pill.x + pill.width / 2,
      layout.footer.inviteY + 38,
      pill.letterSpacing,
    );
  }
}

const INVITE_PILL_MAX_FONT = 19;
const INVITE_PILL_MIN_FONT = 12;
const INVITE_PILL_PADDING = 40;
const INVITE_PILL_MIN_SCALED_FONT = 6;
const INVITE_LETTER_SPACING = 2;

// Longer translations shrink the type first, then the pill grows leftward toward
// the receipt link, and only then does the type go under the readable floor, so
// the code is never clipped or drawn outside the pill.
export function layoutReceiptInvitePill(
  measure: (fontSize: number, letterSpacing: number) => number,
  layout: ReceiptCardLayout,
  footerTextRight: number,
) {
  const rightEdge = layout.footer.inviteX + layout.footer.inviteWidth;
  const inner = layout.footer.inviteWidth - INVITE_PILL_PADDING;
  const spacing = INVITE_LETTER_SPACING;
  for (let size = INVITE_PILL_MAX_FONT; size >= INVITE_PILL_MIN_FONT; size -= 1) {
    if (measure(size, spacing) <= inner) {
      return {
        x: layout.footer.inviteX,
        width: layout.footer.inviteWidth,
        fontSize: size,
        letterSpacing: spacing,
      };
    }
  }
  const maxWidth = Math.max(layout.footer.inviteWidth, rightEdge - footerTextRight - 24);
  const needed = measure(INVITE_PILL_MIN_FONT, spacing) + INVITE_PILL_PADDING;
  if (needed <= maxWidth) {
    return {
      x: rightEdge - needed,
      width: needed,
      fontSize: INVITE_PILL_MIN_FONT,
      letterSpacing: spacing,
    };
  }
  // Last resort: scale the glyphs and the letter spacing together so the whole
  // run, spacing included, fits the widest pill without cutting the code.
  const available = maxWidth - INVITE_PILL_PADDING;
  const scale = Math.min(
    1,
    available / measure(INVITE_PILL_MIN_SCALED_FONT, spacing),
  );
  return {
    x: rightEdge - maxWidth,
    width: maxWidth,
    fontSize: INVITE_PILL_MIN_SCALED_FONT * scale,
    letterSpacing: spacing * scale,
  };
}

type ReceiptCardLayout = ReturnType<typeof getReceiptCardLayout>;

function drawDailyBars(
  context: CanvasRenderingContext2D,
  periodStart: string,
  daily: readonly number[],
  formatValue: (value: number) => string,
  intlLocale: string,
  theme: ReceiptTheme,
  layout: ReceiptCardLayout,
) {
  const series = buildSavingsSparkline([...daily], DAYS_IN_PERIOD);
  const highlightIndex = series.bars.reduce(
    (bestIndex, bar, index, bars) =>
      bestIndex < 0 || bar.value > bars[bestIndex].value ? index : bestIndex,
    -1,
  );
  const highlightedValue = series.bars[highlightIndex]?.value ?? 0;
  const start = dateFromKey(periodStart);

  series.bars.forEach((bar, index) => {
    const height = bar.height * layout.dailyBars.scale;
    const x =
      layout.dailyBars.x +
      index * (layout.dailyBars.barWidth + layout.dailyBars.gap);
    const highlighted = index === highlightIndex && highlightedValue > 0;
    context.fillStyle = theme.accent;
    const mutedBarAlpha = isDarkColor(theme.bg) ? 0.58 : 0.2;
    context.globalAlpha = highlighted ? 1 : mutedBarAlpha;
    drawRoundedRectPath(
      context,
      x,
      layout.dailyBars.baseline - height,
      layout.dailyBars.barWidth,
      height,
      layout.dailyBars.radius,
    );
    context.fill();
    context.globalAlpha = 1;

    const day = addLocalDays(start, index)
      .toLocaleDateString(intlLocale, { weekday: "short" })
      .toLocaleUpperCase(intlLocale);
    context.textAlign = "center";
    context.fillStyle = highlighted ? theme.accent : theme.muted;
    context.font = "500 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.fillText(
      day,
      x + layout.dailyBars.barWidth / 2,
      layout.dailyBars.dayBaseline,
    );
    if (highlighted) {
      context.fillText(
        formatValue(bar.value),
        x + layout.dailyBars.barWidth / 2,
        layout.dailyBars.baseline - height - 11,
      );
    }
  });
  context.globalAlpha = 1;
}

function drawLetterSpacedText(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  spacing: number,
) {
  let cursor = x;
  for (const character of text) {
    context.fillText(character, cursor, y);
    cursor += context.measureText(character).width + spacing;
  }
}

function drawCenteredLetterSpacedText(
  context: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  y: number,
  spacing: number,
) {
  const width = letterSpacedWidth(context, text, spacing);
  drawLetterSpacedText(context, text, centerX - width / 2, y, spacing);
}

function letterSpacedWidth(
  context: CanvasRenderingContext2D,
  text: string,
  spacing: number,
) {
  return Array.from(text).reduce(
    (total, character, index) =>
      total + context.measureText(character).width + (index === 0 ? 0 : spacing),
    0,
  );
}


function drawRoundedRectPath(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const safeRadius = Math.max(0, Math.min(radius, width / 2, height / 2));
  context.beginPath();
  context.moveTo(x + safeRadius, y);
  context.arcTo(x + width, y, x + width, y + height, safeRadius);
  context.arcTo(x + width, y + height, x, y + height, safeRadius);
  context.arcTo(x, y + height, x, y, safeRadius);
  context.arcTo(x, y, x + width, y, safeRadius);
  context.closePath();
}

function colorWithAlpha(color: string, alpha: number) {
  const rgb = color.match(/[\d.]+/g)?.slice(0, 3).join(" ");
  return rgb ? `rgb(${rgb} / ${alpha})` : color;
}

function isDarkColor(color: string) {
  const [red = 255, green = 255, blue = 255] =
    color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
  return red * 0.2126 + green * 0.7152 + blue * 0.0722 < 128;
}

function localDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
}

function addLocalDays(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
}

function dateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function dateFromKey(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

function finiteNonnegative(value: number) {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}
