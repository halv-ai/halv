import assert from "node:assert/strict";
import test from "node:test";
import type { CustomTheme } from "../src/customThemes.ts";
import {
  APP_THEME, customThemeChoice, isProjectThemeChoice, isUsableProjectPalette, PROJECT_THEMES_KEY,
  projectThemeChoice, readProjectThemes, resolveProjectTheme, visibleProjectThemeChoice, withProjectTheme,
  writeProjectThemes,
} from "../src/projectThemes.ts";
import type { Project } from "../src/types.ts";

const ocean: CustomTheme = {
  id: "ocean", name: "Ocean", appearance: "dark", canvas: "#102840", accent: "#65e0cf",
};

const dim: CustomTheme = {
  ...ocean, id: "dim", colors: { "surface-base": "#777777", "surface-raised": "#ffffff", "surface-sunken": "#000000" },
};

const ROOT = "/home/viewer/code";

function project(id: number, folder: string, name = folder): Project {
  return { id, name, rootPath: `${ROOT}/${folder}`, createdAt: `2026-12-0${id}T12:00:00.000000000+00:00` };
}

const halv = project(1, "halv");
const docs = project(2, "docs");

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
  assert.equal(projectThemeChoice({}, halv), APP_THEME);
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
  const themes = withProjectTheme({}, halv, customThemeChoice("ocean"));
  const choice = projectThemeChoice(themes, halv);
  assert.equal(choice, "custom:ocean");
  assert.equal(resolveProjectTheme(choice, []), null);
  assert.equal(visibleProjectThemeChoice(choice, []), APP_THEME);
  assert.equal(visibleProjectThemeChoice(choice, [ocean]), "custom:ocean");
});

test("the picker and the theme agree on a palette that fails the contrast checks", () => {
  assert.equal(isUsableProjectPalette(dim), false);
  assert.equal(isUsableProjectPalette(ocean), true);
  const choice = customThemeChoice("dim");
  assert.equal(resolveProjectTheme(choice, [dim, ocean]), null);
  // The picker shows the app theme, as applied, so the dialog says that the
  // palette is not available.
  assert.equal(visibleProjectThemeChoice(choice, [dim, ocean]), APP_THEME);
  assert.equal(visibleProjectThemeChoice(customThemeChoice("ocean"), [dim, ocean]), "custom:ocean");
});

test("the app theme removes the entry of the project", () => {
  const themes = withProjectTheme(withProjectTheme({}, halv, "builtin:light"), docs, "builtin:dark");
  assert.deepEqual(themes, { [halv.rootPath]: "builtin:light", [docs.rootPath]: "builtin:dark" });
  assert.deepEqual(withProjectTheme(themes, halv, APP_THEME), { [docs.rootPath]: "builtin:dark" });
});

test("a new project that reuses a removed project's ID starts with the app theme", () => {
  // SQLite: A=1, B=2, B removed, C gets 2 (INTEGER PRIMARY KEY).
  const reused = project(2, "fresh");
  const themes = withProjectTheme(withProjectTheme({}, halv, "builtin:light"), docs, "builtin:dark");
  assert.equal(projectThemeChoice(themes, reused), APP_THEME);
  assert.equal(projectThemeChoice(themes, halv), "builtin:light");

  // The same after a reload, from storage.
  const storage = memoryStorage();
  assert.equal(writeProjectThemes(themes, storage), true);
  const reloaded = readProjectThemes(storage);
  assert.equal(projectThemeChoice(reloaded, reused), APP_THEME);
  assert.equal(projectThemeChoice(reloaded, halv), "builtin:light");
});

test("a rename keeps the theme, and a removal clears it for the folder", () => {
  const themes = withProjectTheme({}, docs, "builtin:dark");
  assert.equal(projectThemeChoice(themes, { ...docs, name: "Documentation" }), "builtin:dark");
  // A failed removal changes nothing, so the entry stays as above. A
  // successful one clears it: the same folder added again starts clean.
  const cleared = withProjectTheme(themes, docs, APP_THEME);
  assert.equal(projectThemeChoice(cleared, project(3, "docs")), APP_THEME);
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
  const themes = withProjectTheme(withProjectTheme({}, halv, "builtin:light"), docs, customThemeChoice("ocean"));
  assert.equal(writeProjectThemes(themes, storage), true);
  assert.deepEqual(readProjectThemes(storage), themes);
  const corrupt = memoryStorage({
    [PROJECT_THEMES_KEY]: JSON.stringify({
      "/a": "builtin:dark", "/b": "bogus", "/c": APP_THEME, "/d": 3, "": "builtin:light",
      // An ID key would follow the ID to the next project.
      2: "builtin:dark",
      [`/${"x".repeat(4096)}`]: "builtin:dark",
    }),
  });
  assert.deepEqual(readProjectThemes(corrupt), { "/a": "builtin:dark" });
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
  assert.equal(writeProjectThemes({ "/a": "builtin:dark" }, throwing), false);
  assert.equal(writeProjectThemes({ "/a": "builtin:dark" }, null), false);
});
