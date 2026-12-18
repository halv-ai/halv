import assert from "node:assert/strict";
import test from "node:test";
import { readTerminalPalette } from "../src/terminalSurface.ts";
import {
  applyPalette, contrast, CUSTOM_THEMES_KEY, deriveColors, exportTheme, hex,
  importTheme, NAME_LIMIT, readThemes, type CustomTheme,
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

test("text, accent labels, focus and terminal ink stay legible across luminances", () => {
  for (const canvas of ["#fff", "#000", "#777", "#757575", "#00ff00", "#102840"]) {
    for (const appearance of ["dark", "light"] as const) {
      const palette = deriveColors({ ...ocean, canvas, appearance, accent: canvas });
      for (const color of Object.values(palette)) assert.ok(hex(color));
      for (const key of ["content-primary", "content-secondary", "content-muted", "accent-contrast"] as const) {
        assert.ok(contrast(canvas, palette[key]) >= 4.5);
      }
      assert.ok(contrast(canvas, palette["focus-ring"]) >= 3);
      assert.ok(contrast(palette["terminal-background"], palette["terminal-foreground"]) >= 4.5);
    }
  }
});

test("disabled themes never read storage and corrupt storage restores built-ins", () => {
  const empty = { themes: [], activeId: null };
  let reads = 0;
  const storage = { getItem() { reads++; throw new Error("unavailable"); } };
  assert.deepEqual(readThemes(false, storage), empty);
  assert.equal(reads, 0);
  assert.deepEqual(readThemes(true, storage), empty);
  for (const raw of [null, "{", "[]", '{"themes":[null]}', JSON.stringify({ themes: [ocean, ocean] })]) {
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
