import assert from "node:assert/strict";
import test from "node:test";
import type { CustomTheme } from "../src/customThemes.ts";
import {
  APP_THEME, customThemeChoice, isProjectThemeChoice, PROJECT_THEMES_KEY, projectThemeChoice,
  readProjectThemes, resolveProjectTheme, visibleProjectThemeChoice, withProjectTheme, writeProjectThemes,
} from "../src/projectThemes.ts";

const ocean: CustomTheme = {
  id: "ocean", name: "Ocean", appearance: "dark", canvas: "#102840", accent: "#65e0cf",
};

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

test("a project without a choice uses the app theme", () => {
  assert.equal(projectThemeChoice({}, 1), APP_THEME);
  assert.equal(resolveProjectTheme(undefined, [ocean]), null);
  assert.equal(resolveProjectTheme(APP_THEME, [ocean]), null);
});

test("a built-in palette fixes the appearance without a custom palette", () => {
  assert.deepEqual(resolveProjectTheme("builtin:dark", []), { appearance: "dark" });
  assert.deepEqual(resolveProjectTheme("builtin:light", [ocean]), { appearance: "light" });
});

test("a custom palette applies with its own appearance", () => {
  assert.deepEqual(resolveProjectTheme(customThemeChoice("ocean"), [ocean]), {
    appearance: "dark",
    palette: ocean,
  });
});

test("a deleted custom palette falls back to the app theme and keeps the choice", () => {
  const themes = withProjectTheme({}, 7, customThemeChoice("ocean"));
  assert.equal(resolveProjectTheme(themes["7"], []), null);
  assert.equal(visibleProjectThemeChoice(themes["7"], []), APP_THEME);
  assert.equal(visibleProjectThemeChoice(themes["7"], [ocean]), "custom:ocean");
  assert.equal(projectThemeChoice(themes, 7), "custom:ocean");
});

test("a custom palette that fails the contrast checks falls back to the app theme", () => {
  const unreadable: CustomTheme = {
    ...ocean, id: "dim", colors: { "surface-base": "#777777", "surface-raised": "#ffffff", "surface-sunken": "#000000" },
  };
  assert.equal(resolveProjectTheme(customThemeChoice("dim"), [unreadable]), null);
});

test("the app theme removes the entry of the project", () => {
  const themes = withProjectTheme(withProjectTheme({}, 1, "builtin:light"), 2, "builtin:dark");
  assert.deepEqual(themes, { 1: "builtin:light", 2: "builtin:dark" });
  assert.deepEqual(withProjectTheme(themes, 1, APP_THEME), { 2: "builtin:dark" });
});

test("only valid choices are accepted", () => {
  for (const value of [APP_THEME, "builtin:light", "builtin:dark", "custom:ocean", "custom:a_b-1"]) {
    assert.equal(isProjectThemeChoice(value), true, value);
  }
  for (const value of ["", "light", "builtin:system", "custom:", "custom:a b", "custom:x;y", 1, null]) {
    assert.equal(isProjectThemeChoice(value), false, String(value));
  }
});

test("the stored map round-trips and drops corrupt entries", () => {
  const storage = memoryStorage();
  const themes = withProjectTheme(withProjectTheme({}, 1, "builtin:light"), 3, customThemeChoice("ocean"));
  assert.equal(writeProjectThemes(themes, storage), true);
  assert.deepEqual(readProjectThemes(storage), themes);
  const corrupt = memoryStorage({
    [PROJECT_THEMES_KEY]: JSON.stringify({ 1: "builtin:dark", 2: "bogus", x: "builtin:light", 4: APP_THEME, 5: 3 }),
  });
  assert.deepEqual(readProjectThemes(corrupt), { 1: "builtin:dark" });
  for (const value of ["{", "[]", "null", "\"x\""]) {
    assert.deepEqual(readProjectThemes(memoryStorage({ [PROJECT_THEMES_KEY]: value })), {});
  }
});

test("a storage that throws or is missing reads empty and refuses writes", () => {
  const throwing = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  assert.deepEqual(readProjectThemes(throwing), {});
  assert.deepEqual(readProjectThemes(null), {});
  assert.equal(writeProjectThemes({ 1: "builtin:dark" }, throwing), false);
  assert.equal(writeProjectThemes({ 1: "builtin:dark" }, null), false);
});
