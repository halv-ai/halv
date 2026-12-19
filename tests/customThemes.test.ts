import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { readTerminalPalette } from "../src/terminalSurface.ts";
import {
  adjustedCanvas, applyPalette, canAddTheme, contrast, CONTRAST_CHECKS, contrastIssues, CUSTOM_THEMES_KEY, deriveColors, exportTheme, hex,
  IMPORT_LIMIT, importTheme, NAME_LIMIT, readThemes, THEME_LIMIT, writeThemes, type CustomTheme,
} from "../src/customThemes.ts";

const ocean: CustomTheme = {
  id: "ocean", name: "Ocean", appearance: "dark", canvas: "#102840", accent: "#6ed",
};

test("import accepts only named themes and plain RGB hex colors", () => {
  assert.equal(hex("#AbC"), "#AAbbCC");
  for (const value of ["red", " #123", "#1234", "#123456ff", "url(x)", "var(--accent)", "#fff; color:red", 123, null]) {
    assert.throws(() => importTheme(JSON.stringify({ ...ocean, canvas: value })));
    assert.throws(() => importTheme(JSON.stringify({ ...ocean, colors: { "surface-panel": value } })));
  }
  for (const patch of [{ id: "" }, { name: " " }, { name: "x".repeat(NAME_LIMIT + 1) },
    { appearance: "system" }, { colors: [] }, { accent: "rgb(1 2 3)" }]) {
    assert.throws(() => importTheme(JSON.stringify({ ...ocean, ...patch })));
  }
  assert.throws(() => importTheme("{"));
});

test("import rejects oversized JSON before parsing", () => {
  const json = JSON.stringify(ocean).padEnd(IMPORT_LIMIT);
  assert.deepEqual(importTheme(json), ocean);
  assert.throws(() => importTheme(json + " "), /Invalid theme/);
  assert.throws(() => importTheme(json + "{"), /Invalid theme/);
});

test("only an automatically adjusted canvas needs a contrast note", () => {
  const mid = { ...ocean, canvas: "#777777" };
  assert.equal(adjustedCanvas(mid), "#7e7e7e");
  assert.equal(adjustedCanvas(ocean), null);
  assert.equal(adjustedCanvas({ ...mid, colors: { "surface-base": "#123" } }), null);
});

test("storage recovery keeps the first valid copy and later valid themes", () => {
  const other = { ...ocean, id: "other" };
  const themes = [null, ocean, { ...ocean, name: "Duplicate" }, { id: "broken" }, other];
  for (const activeId of ["other", "broken"]) {
    const library = readThemes(true, { getItem: () => JSON.stringify({ themes, activeId }) });
    assert.deepEqual(library.themes, [ocean, other]);
    assert.equal(library.activeId, activeId === "broken" ? null : activeId);
  }
});

test("unreadable stored themes remain editable but are inactive on startup", () => {
  const colors = { "surface-base": "#777", "surface-raised": "#fff", "surface-sunken": "#000" };
  const themes = [{ ...ocean, colors }];
  const library = readThemes(true, { getItem: () => JSON.stringify({ themes, activeId: ocean.id }) });
  assert.deepEqual(library, { themes, activeId: null });
});

test("the library accepts the fiftieth theme and refuses the next one", () => {
  assert.equal(THEME_LIMIT, 50);
  const themes = Array.from({ length: 51 }, (_, i) => ({ ...ocean, id: String(i) }));
  assert.equal(canAddTheme(themes.slice(0, 49)), true);
  assert.equal(canAddTheme(themes.slice(0, 50)), false);
  const library = readThemes(true, { getItem: () => JSON.stringify({ themes, activeId: "50" }) });
  assert.deepEqual(library, { themes: themes.slice(0, 50), activeId: null });
});

test("a quota failure is reported and the session library can be saved again", () => {
  const library = { themes: [ocean], activeId: ocean.id };
  assert.equal(writeThemes(library, { setItem() { throw new Error("quota"); } }), false);
  assert.equal(writeThemes(library, { setItem(key, value) {
    assert.equal(key, CUSTOM_THEMES_KEY);
    assert.deepEqual(JSON.parse(value), { themes: [ocean], activeId: ocean.id });
  } }), true);
});

test("export keeps only the source colors and recognized overrides", () => {
  const colors = { "terminal-background": "#234", "content-primary": "#fff" };
  const theme = importTheme(JSON.stringify({ ...ocean, css: "body{}", colors: { ...colors, unknown: "url(x)" } }));
  assert.deepEqual(theme, { ...ocean, colors });
  assert.deepEqual(JSON.parse(exportTheme(theme)), theme);
  assert.deepEqual(importTheme(exportTheme(theme)), theme);
  const palette = deriveColors(theme);
  assert.equal(palette["terminal-background"], "#234");
  assert.equal(palette["content-primary"], "#fff");
  assert.equal(palette["terminal-foreground"], "#ffffff");
});

// The built-in palettes, read from the stylesheet as the app paints them.
function builtInPalette(selector: string) {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const start = css.indexOf(`\n${selector} {`);
  assert.notEqual(start, -1, selector);
  const body = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(\d+) (\d+) (\d+);/g)].map(
    ([, name, ...rgb]) => [name, "#" + rgb.map(c => Number(c).toString(16).padStart(2, "0")).join("")],
  ));
}

test("the built-in light and dark palettes meet WCAG AA for text and focus", () => {
  const light = builtInPalette(":root");
  const dark = { ...light, ...builtInPalette(".dark") };
  for (const palette of [light, dark]) {
    for (const { color, background } of CONTRAST_CHECKS) {
      assert.ok(palette[color] && palette[background] || color === "focus-ring", `${color}/${background}`);
    }
    assert.deepEqual(contrastIssues(palette), []);
  }
});

test("every derived palette meets WCAG AA for text and focus, whatever the canvas and accent", () => {
  const levels = ["00", "40", "77", "80", "bf", "ff"];
  for (const appearance of ["dark", "light"] as const) {
    for (const r of levels) for (const g of levels) for (const b of levels) {
      for (const accent of ["#ff0000", "#00ff00", "#757575", "#ffffff"]) {
        const canvas = `#${r}${g}${b}`;
        const palette = deriveColors({ ...ocean, appearance, canvas, accent });
        for (const color of Object.values(palette)) assert.ok(hex(color));
        assert.deepEqual(contrastIssues(palette), [], `${appearance} ${canvas} ${accent}`);
      }
    }
  }
  assert.equal(deriveColors(ocean)["surface-base"], "#102840");
});

test("imported text, label, ink and focus colors are made legible on their own backgrounds", () => {
  const invisible = importTheme(JSON.stringify({
    id: "x", name: "X", appearance: "dark", canvas: "#102840", accent: "#65e0cf",
    colors: {
      "content-primary": "#102840", "content-secondary": "#102840", "content-muted": "#1a3550",
      "accent-contrast": "#65e0cf", "terminal-foreground": "#0d2033", "focus-ring": "#102840",
    },
  }));
  const palette = deriveColors(invisible);
  assert.deepEqual(contrastIssues(palette), []);
  assert.ok(contrast(palette["surface-base"], palette["content-primary"]) >= 4.5);
  assert.ok(contrast(palette.accent, palette["accent-contrast"]) >= 4.5);
  assert.ok(contrast(palette["terminal-background"], palette["terminal-foreground"]) >= 4.5);
  assert.ok(contrast(palette["surface-base"], palette["focus-ring"]) >= 3);
  // Tokens derived from the text follow the adjusted color.
  assert.equal(palette["syntax-fg"], palette["content-primary"]);
  for (const color of Object.values(palette)) assert.ok(hex(color));
  // An override that already passes is kept as written.
  const kept = deriveColors({ ...ocean, colors: { "content-muted": "#9fb4c8", "accent-contrast": "#000" } });
  assert.equal(kept["content-muted"], "#9fb4c8");
  assert.equal(kept["accent-contrast"], "#000");
});

test("hand-set surfaces that leave no legible text are reported", () => {
  const colors = { "surface-base": "#777777", "surface-raised": "#ffffff", "surface-sunken": "#000000" };
  const palette = deriveColors({ ...ocean, colors });
  assert.equal(palette["surface-base"], "#777777");
  const issues = contrastIssues(palette);
  assert.ok(issues.some(issue => issue.color === "content-primary"));
  for (const issue of issues) assert.ok(issue.ratio < issue.minimum);
});

test("disabled themes never read storage and corrupt storage restores built-ins", () => {
  const empty = { themes: [], activeId: null };
  let reads = 0;
  const storage = { getItem() { reads++; throw new Error("unavailable"); } };
  assert.deepEqual(readThemes(false, storage), empty);
  assert.equal(reads, 0);
  assert.deepEqual(readThemes(true, storage), empty);
  for (const raw of [null, "{", "[]", '{"themes":[null]}']) {
    assert.deepEqual(readThemes(true, { getItem: () => raw }), empty);
  }
  const library = { themes: [ocean], activeId: ocean.id };
  assert.deepEqual(readThemes(true, { getItem(key) {
    assert.equal(key, CUSTOM_THEMES_KEY);
    return JSON.stringify(library);
  } }), library);
  assert.equal(readThemes(true, { getItem: () => JSON.stringify({ ...library, activeId: "missing" }) }).activeId, null);
});

test("switching back clears every applied token and preserves unrelated inline styles", () => {
  const props = new Map([["--other", "1"]]);
  const dataset: Record<string, string> = {};
  const root = {
    dataset, hasAttribute: () => !!dataset.customTheme,
    style: { setProperty: props.set.bind(props), removeProperty: props.delete.bind(props) },
  } as unknown as HTMLElement;
  applyPalette(root, ocean);
  assert.equal(dataset.customTheme, ocean.id);
  assert.equal(props.get("--surface-base"), "16 40 64");
  assert.equal(props.get("--accent"), "102 238 221");
  applyPalette(root, { ...ocean, colors: { "terminal-selection-foreground": "#abc" } });
  const style = { getPropertyValue: (name: string) => props.get(name) ?? "" };
  const terminal = readTerminalPalette(style, true);
  assert.equal(terminal.selectionForeground, "rgb(170 187 204)");
  assert.equal(terminal.background, "rgb(13 32 51)");
  assert.equal(readTerminalPalette(style).selectionForeground, terminal.foreground);
  applyPalette(root);
  assert.deepEqual(dataset, {});
  assert.deepEqual([...props], [["--other", "1"]]);
});
