export const CUSTOM_THEMES_KEY = "halv.custom-themes.v1";
export const THEME_LIMIT = 50;
export const IMPORT_LIMIT = 64 * 1024;
export const NAME_LIMIT = 48;

const tokens = [
  "surface-base", "surface-panel", "surface-raised", "surface-sunken", "surface-glass",
  "surface-border", "line-strong", "content-primary", "content-secondary", "content-muted",
  "content-inverse", "accent", "accent-strong", "accent-muted", "accent-contrast", "focus-ring",
  "danger", "danger-surface", "warning", "warning-surface", "add", "add-bg", "del", "del-bg",
  "code-bg", "code-header", "preview-canvas", "syntax-fg", "syntax-comment", "syntax-keyword",
  "syntax-string", "syntax-number", "syntax-title", "syntax-params", "syntax-meta", "shadow-color",
  "terminal-background", "terminal-foreground", "terminal-cursor", "terminal-selection",
  "terminal-selection-foreground", "agent-question", "agent-working", "agent-done",
  "terminal-ansi-black", "terminal-ansi-red", "terminal-ansi-green", "terminal-ansi-yellow",
  "terminal-ansi-blue", "terminal-ansi-magenta", "terminal-ansi-cyan", "terminal-ansi-white",
  "terminal-ansi-bright-black", "terminal-ansi-bright-red", "terminal-ansi-bright-green",
  "terminal-ansi-bright-yellow", "terminal-ansi-bright-blue", "terminal-ansi-bright-magenta",
  "terminal-ansi-bright-cyan", "terminal-ansi-bright-white",
  "agent-unverifiable", "agent-failed", "agent-idle",
] as const;
type Token = typeof tokens[number];
type Colors = Record<Token, string>;

export interface CustomTheme {
  id: string;
  name: string;
  appearance: "light" | "dark";
  canvas: string;
  accent: string;
  colors?: Partial<Colors>;
}

export interface ThemeLibrary {
  themes: CustomTheme[];
  activeId: string | null;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function hex(value: unknown): string | null {
  if (typeof value !== "string" || !/^#[\da-f]{3}([\da-f]{3})?$/i.test(value)) return null;
  return value.length === 4 ? value.replace(/[\da-f]/gi, digit => digit + digit) : value;
}

function validate(value: unknown): CustomTheme | null {
  if (!object(value)) return null;
  const { id, name, appearance, canvas, accent, colors } = value;
  if (typeof id !== "string" || !/^[a-z0-9_-]{1,80}$/i.test(id) ||
      typeof name !== "string" || !name.trim() || name.length > NAME_LIMIT ||
      (appearance !== "light" && appearance !== "dark") ||
      typeof canvas !== "string" || !hex(canvas) || typeof accent !== "string" || !hex(accent)) return null;
  const theme: CustomTheme = { id, name: name.trim(), appearance, canvas, accent };
  if (colors !== undefined) {
    if (!object(colors)) return null;
    for (const token of tokens) {
      const color = colors[token];
      if (color === undefined) continue;
      if (typeof color !== "string" || !hex(color)) return null;
      (theme.colors ??= {})[token] = color;
    }
  }
  return theme;
}

export function importTheme(json: string): CustomTheme {
  const theme = json.length <= IMPORT_LIMIT ? validate(JSON.parse(json)) : null;
  if (!theme) throw new Error("Invalid theme name, appearance, ID or hex color.");
  return theme;
}

export function exportTheme(theme: CustomTheme): string {
  return JSON.stringify(validate(theme), null, 2);
}

export function readThemes(enabled: boolean, storage?: Pick<Storage, "getItem">): ThemeLibrary {
  const empty = { themes: [], activeId: null };
  if (!enabled) return empty;
  try {
    const data: unknown = JSON.parse((storage ?? window.localStorage).getItem(CUSTOM_THEMES_KEY) ?? "null");
    if (!object(data) || !Array.isArray(data.themes)) return empty;
    const themes: CustomTheme[] = [];
    const ids = new Set<string>();
    for (const item of data.themes) {
      const theme = validate(item);
      if (!theme || ids.has(theme.id)) continue;
      themes.push(theme);
      ids.add(theme.id);
      if (themes.length === THEME_LIMIT) break;
    }
    const active = themes.find(theme => theme.id === data.activeId);
    const activeId = active && !contrastIssues(deriveColors(active)).length ? active.id : null;
    return { themes, activeId };
  } catch {
    return empty;
  }
}

export function canAddTheme(themes: CustomTheme[]) {
  return themes.length < THEME_LIMIT;
}

export function writeThemes(library: ThemeLibrary, storage?: Pick<Storage, "setItem">): boolean {
  try {
    (storage ?? window.localStorage).setItem(CUSTOM_THEMES_KEY, JSON.stringify(library));
    return true;
  } catch {
    return false;
  }
}

export function adjustedCanvas(theme: CustomTheme, preview = deriveColors(theme)): string | null {
  const base = preview["surface-base"];
  return !theme.colors?.["surface-base"] && base !== theme.canvas ? base : null;
}

function channels(color: string) {
  const full = hex(color)!;
  return [1, 3, 5].map(i => parseInt(full.slice(i, i + 2), 16));
}

function mix(base: string, target: string, weight: number) {
  const end = channels(target);
  return "#" + channels(base).map((start, i) =>
    Math.round(start + (end[i] - start) * weight).toString(16).padStart(2, "0"),
  ).join("");
}

function luminance(color: string) {
  const [r, g, b] = channels(color).map(c => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string) {
  const x = luminance(a) + 0.05;
  const y = luminance(b) + 0.05;
  return Math.max(x, y) / Math.min(x, y);
}

function farthest(color: string) {
  return contrast(color, "#fff") > contrast(color, "#000") ? "#fff" : "#000";
}

// The ratio must hold on every background, so a step toward the far end is
// only kept once the least contrasted background passes.
function readable(background: string | string[], color: string, ratio = 4.5) {
  const backgrounds = typeof background === "string" ? [background] : background;
  const end = farthest(backgrounds[0]);
  for (let i = 0; i < 20; i++) {
    const candidate = mix(color, end, i / 20);
    if (backgrounds.every(item => contrast(item, candidate) >= ratio)) return candidate;
  }
  return end;
}

// WCAG 2.2 AA: 4.5:1 for text (1.4.3), 3:1 for the focus ring (1.4.11).
const TEXT_TOKENS = ["content-primary", "content-secondary", "content-muted", "accent-strong"] as const;
const SURFACE_TOKENS = ["surface-base", "surface-panel", "surface-raised", "surface-sunken"] as const;
export const CONTRAST_CHECKS: readonly { color: Token; background: Token; minimum: number }[] = [
  ...TEXT_TOKENS.flatMap(color => SURFACE_TOKENS.map(background => ({ color, background, minimum: 4.5 }))),
  { color: "accent-contrast", background: "accent", minimum: 4.5 },
  { color: "content-inverse", background: "content-primary", minimum: 4.5 },
  { color: "terminal-foreground", background: "terminal-background", minimum: 4.5 },
  ...SURFACE_TOKENS.map(background => ({ color: "focus-ring" as const, background, minimum: 3 })),
];

export interface ContrastIssue {
  color: Token;
  background: Token;
  ratio: number;
  minimum: number;
}

/** A palette without `focus-ring` uses the accent, as src/focus.css does. */
export function contrastIssues(colors: Partial<Colors>): ContrastIssue[] {
  const palette: Partial<Colors> = { "focus-ring": colors.accent, ...colors };
  return CONTRAST_CHECKS.flatMap(({ color, background, minimum }) => {
    const ratio = contrast(palette[color]!, palette[background]!);
    return ratio < minimum ? [{ color, background, ratio, minimum }] : [];
  });
}

// A mid-tone canvas leaves no text color with AA contrast on all surfaces.
// Move it toward its nearest end until the derived palette passes. Text,
// accent labels, terminal ink and the focus ring set by hand are then moved
// just far enough to pass on their own backgrounds; only hand-set surfaces
// that leave no readable color are reported by the editor.
export function deriveColors(theme: CustomTheme): Colors {
  const set = theme.colors?.["surface-base"];
  let base = set ?? theme.canvas;
  if (!set) {
    const derived = { ...theme, colors: undefined };
    const near = farthest(base) === "#fff" ? "#000" : "#fff";
    for (let step = 0; step < 20 && contrastIssues(build(derived, base)).length; step++) {
      base = mix(theme.canvas, near, (step + 1) / 20);
    }
  }
  return legible(build(theme, base));
}

// Checks run in order, so content-inverse is fixed against the final
// content-primary.
function legible(palette: Colors): Colors {
  const done = new Set<Token>();
  for (const { color, minimum } of CONTRAST_CHECKS) {
    if (done.has(color)) continue;
    done.add(color);
    const backgrounds = CONTRAST_CHECKS.filter(check => check.color === color).map(check => palette[check.background]);
    if (backgrounds.some(background => contrast(background, palette[color]) < minimum)) {
      palette[color] = readable(backgrounds, palette[color], minimum);
    }
  }
  return palette;
}

function build(theme: CustomTheme, base: string): Colors {
  const { colors = {} } = theme;
  const accent = colors.accent ?? theme.accent;
  // Elevation follows the canvas, not the appearance: a dark canvas in the
  // light appearance would otherwise get near-white raised surfaces under
  // light text.
  const dark = farthest(base) === "#fff";
  const panel = colors["surface-panel"] ?? mix(base, "#fff", dark ? 0.04 : 0.3);
  const sunken = colors["surface-sunken"] ?? mix(base, "#000", dark ? 0.2 : 0.05);
  const raised = colors["surface-raised"] ?? mix(base, "#fff", dark ? 0.09 : 0.75);
  const surfaces = [base, panel, raised, sunken];
  // The tier ratio is for the canvas; every other surface only needs AA.
  const tier = (ratio: number) => readable(surfaces, readable(base, base, ratio));
  // Hand-set text and ink feed derived tokens (syntax, borders, selection), so
  // they are made legible here as well as in legible().
  const text = readable(surfaces, colors["content-primary"] ?? tier(12));
  const secondary = tier(7);
  const muted = tier(4.5);
  const strong = readable(surfaces, accent);
  const terminal = colors["terminal-background"] ?? sunken;
  const ink = readable(terminal, colors["terminal-foreground"] ?? text);
  const ansi = (color: string, bright = false) =>
    readable(terminal, mix(color, accent, 0.08), bright ? 7 : 4.5);
  const red = readable(base, "#dc2626");
  const green = readable(base, "#059669");
  const amber = readable(base, "#d97706");
  return {
    "surface-base": base, "surface-panel": panel, "surface-glass": panel,
    "surface-raised": raised, "surface-sunken": sunken,
    "surface-border": mix(base, text, 0.55), "line-strong": mix(base, text, 0.65),
    "content-primary": text, "content-secondary": secondary, "content-muted": muted,
    "content-inverse": readable(text, base), accent, "accent-strong": strong,
    "accent-muted": mix(base, accent, 0.2), "accent-contrast": readable(accent, accent, 12),
    "focus-ring": readable(surfaces, accent, 3),
    danger: red, "danger-surface": mix(base, red, 0.12), warning: amber,
    "warning-surface": mix(base, amber, 0.12), add: green, "add-bg": mix(base, green, 0.12),
    del: red, "del-bg": mix(base, red, 0.12),
    "code-bg": sunken, "code-header": panel, "preview-canvas": sunken,
    "syntax-fg": text, "syntax-comment": muted, "syntax-keyword": strong,
    "syntax-string": green, "syntax-number": amber, "syntax-title": text,
    "syntax-params": secondary, "syntax-meta": muted, "shadow-color": mix(base, "#000", 0.8),
    "terminal-background": terminal, "terminal-foreground": ink,
    "terminal-cursor": readable(terminal, accent, 3), "terminal-selection": accent,
    "terminal-selection-foreground": readable(mix(terminal, colors["terminal-selection"] ?? accent, 0.4), ink),
    "terminal-ansi-black": mix(terminal, "#000", 0.8),
    "terminal-ansi-red": ansi("#dc2626"),
    "terminal-ansi-green": ansi("#059669"),
    "terminal-ansi-yellow": ansi("#d97706"),
    "terminal-ansi-blue": ansi("#2563eb"),
    "terminal-ansi-magenta": ansi("#c026d3"),
    "terminal-ansi-cyan": ansi("#0891b2"),
    "terminal-ansi-white": mix(terminal, "#fff", 0.8),
    "terminal-ansi-bright-black": mix(terminal, ink, 0.55),
    "terminal-ansi-bright-red": ansi("#fb7185", true),
    "terminal-ansi-bright-green": ansi("#34d399", true),
    "terminal-ansi-bright-yellow": ansi("#fbbf24", true),
    "terminal-ansi-bright-blue": ansi("#60a5fa", true),
    "terminal-ansi-bright-magenta": ansi("#e879f9", true),
    "terminal-ansi-bright-cyan": ansi("#22d3ee", true),
    "terminal-ansi-bright-white": mix(terminal, "#fff", 0.97),
    "agent-question": readable(base, "#ea580c", 3), "agent-working": amber,
    "agent-done": green, "agent-unverifiable": amber, "agent-failed": red, "agent-idle": muted,
    ...colors,
  };
}

export function applyPalette(root: HTMLElement, theme?: CustomTheme) {
  if (!theme && !root.hasAttribute("data-custom-theme")) return;
  const colors = theme && deriveColors(theme);
  for (const token of tokens) {
    if (colors) root.style.setProperty("--" + token, channels(colors[token]).join(" "));
    else root.style.removeProperty("--" + token);
  }
  if (theme) root.dataset.customTheme = theme.id;
  else delete root.dataset.customTheme;
}
