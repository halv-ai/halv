import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MENU_SHORTCUTS_FILE, menuShortcuts } from "../scripts/menu-shortcuts.ts";
import {
  defaultShortcut,
  effectiveShortcut,
  fixedShortcutDefinitions,
  shortcutDefinitions,
  type KeyboardEventLike,
  type KeyboardShortcutOverrides,
} from "../src/shortcuts.ts";
import { composerKeyAction, terminalKeyAction } from "../src/surfaceKeys.ts";

type RemapCase = {
  saved: string;
  applies: { mac: boolean; other: boolean };
  settingsMenuItem: string | null;
};

// src-tauri/src/app_menu.rs runs the same cases on the native menu.
const cases = JSON.parse(
  readFileSync("tests/fixtures/shortcut-remap-cases.json", "utf8"),
) as RemapCase[];

const platforms = { mac: "MacIntel", other: "Linux x86_64" } as const;

type Surface = (
  event: KeyboardEventLike,
  overrides: KeyboardShortcutOverrides,
  platform: string,
) => unknown;

const surfaceActions: ReadonlyArray<{ id: string; surface: Surface; result: unknown }> = [
  { id: "composer.toggle_plan", surface: composerKeyAction, result: "toggle-plan" },
  {
    id: "terminal.split_vertical",
    surface: terminalKeyAction,
    result: { type: "split", direction: "vertical" },
  },
  {
    id: "terminal.split_horizontal",
    surface: terminalKeyAction,
    result: { type: "split", direction: "horizontal" },
  },
  {
    id: "workspace.previous_terminal_tab",
    surface: terminalKeyAction,
    result: { type: "cycle", offset: -1 },
  },
  {
    id: "workspace.next_terminal_tab",
    surface: terminalKeyAction,
    result: { type: "cycle", offset: 1 },
  },
  { id: "workspace.clear_terminal", surface: terminalKeyAction, result: { type: "clear" } },
];

const KEY_NAMES: Record<string, string> = {
  comma: ",",
  bracketleft: "[",
  bracketright: "]",
  arrowup: "ArrowUp",
  tab: "Tab",
};

function press(chord: string, mac: boolean): KeyboardEventLike {
  const tokens = chord.split("+");
  const key = tokens.pop()!;
  return {
    key: KEY_NAMES[key] ?? key,
    code: "",
    metaKey: mac && tokens.includes("mod"),
    ctrlKey: tokens.includes("ctrl") || (!mac && tokens.includes("mod")),
    altKey: tokens.includes("alt"),
    shiftKey: tokens.includes("shift"),
  };
}

const definitions = [...shortcutDefinitions, ...fixedShortcutDefinitions];

function defaultOf(id: string, platform: string) {
  return defaultShortcut(definitions.find((definition) => definition.id === id)!, platform);
}

for (const [name, platform] of Object.entries(platforms) as ["mac" | "other", string][]) {
  test(`the composer and the terminal follow each remapped shortcut (${name})`, () => {
    const mac = name === "mac";
    for (const { saved, applies } of cases) {
      for (const { id, surface, result } of surfaceActions) {
        const label = `${id} saved as ${saved}`;
        const overrides: KeyboardShortcutOverrides = { [id]: saved };
        // The other actions of the surface must not answer for this one.
        for (const other of surfaceActions) {
          if (other.id !== id) overrides[other.id] = "disabled";
        }
        const fallback = defaultOf(id, platform);
        const active = applies[name] ? saved : fallback;
        if (saved !== "disabled") {
          const expected = active === saved ? result : null;
          assert.deepEqual(surface(press(saved, mac), overrides, platform), expected, label);
        }
        if (fallback !== "disabled") {
          const expected = active === fallback ? result : null;
          assert.deepEqual(
            surface(press(fallback, mac), overrides, platform),
            expected,
            `${label}, default chord`,
          );
        }
      }
    }
  });
}

test("the native menu cases agree with the resolver", () => {
  const id = "application.settings";
  const defaultItem = cases.find(({ saved }) => saved === defaultOf(id, platforms.mac))!;
  for (const { saved, applies, settingsMenuItem } of cases) {
    const kept = effectiveShortcut(id, { [id]: saved }, platforms.mac) === saved;
    assert.equal(kept, applies.mac, saved);
    if (!applies.mac) assert.equal(settingsMenuItem, defaultItem.settingsMenuItem, saved);
  }
});

test("the shortcut table of the native menu is up to date", () => {
  assert.equal(
    readFileSync(MENU_SHORTCUTS_FILE, "utf8"),
    menuShortcuts(),
    "Run `pnpm shortcuts:menu` and commit src-tauri/menu-shortcuts.json.",
  );
});

test("editing keys are no surface shortcut", () => {
  for (const key of ["Enter", "Escape", "ArrowUp", "ArrowDown", "Tab", "a"]) {
    const event = press(key, true);
    assert.equal(composerKeyAction(event, {}, platforms.mac), null, key);
    assert.equal(terminalKeyAction(event, {}, platforms.mac), null, key);
  }
});

test("Shift+Tab toggles Plan mode with the WebKitGTK key name", () => {
  const event = { ...press("shift+tab", false), key: "Unidentified", code: "Tab" };
  assert.equal(composerKeyAction(event, {}, platforms.other), "toggle-plan");
});

test("the terminal keeps Ctrl+D and Ctrl+Shift+D outside macOS", () => {
  for (const chord of ["ctrl+d", "ctrl+shift+d"]) {
    assert.equal(terminalKeyAction(press(chord, false), {}, platforms.other), null, chord);
  }
});

test("a fixed chord does not take the default of a listed action", () => {
  for (const platform of Object.values(platforms)) {
    for (const fixed of fixedShortcutDefinitions) {
      const chord = defaultShortcut(fixed, platform);
      if (chord === "disabled") continue;
      for (const listed of shortcutDefinitions) {
        assert.notEqual(defaultShortcut(listed, platform), chord, `${fixed.id} and ${listed.id}`);
      }
    }
  }
});
