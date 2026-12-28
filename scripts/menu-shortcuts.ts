// Writes src-tauri/menu-shortcuts.json, the part of the shortcut table that
// the native menu reads (src-tauri/src/app_menu.rs). Each value comes from the
// resolver in src/shortcuts.ts, so Rust has no shortcut rule of its own.
// tests/shortcutSurfaces.test.ts fails when the file is out of date.
//
// node --experimental-strip-types scripts/menu-shortcuts.ts [--check]

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { effectiveShortcut } from "../src/shortcuts.ts";

export const MENU_SHORTCUTS_FILE = "src-tauri/menu-shortcuts.json";

const MENU_ACTIONS = ["application.settings"];
// Only macOS has the native menu.
const PLATFORM = "MacIntel";

const MODIFIERS = ["mod", "ctrl", "alt", "shift"];
const KEYS = [
  ..."abcdefghijklmnopqrstuvwxyz0123456789",
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
  ..."plus minus comma period slash bracketleft bracketright backquote space tab enter escape".split(" "),
  ..."backspace delete home end pageup pagedown arrowup arrowdown arrowleft arrowright".split(" "),
];

function everyChord() {
  const chords: string[] = [];
  for (let mask = 0; mask < 2 ** MODIFIERS.length; mask += 1) {
    const modifiers = MODIFIERS.filter((_, index) => mask & (1 << index));
    for (const key of KEYS) chords.push([...modifiers, key].join("+"));
  }
  return chords;
}

/** For each menu action: its default, and the saved chords that do not apply. */
export function menuShortcuts() {
  const table = Object.fromEntries(
    MENU_ACTIONS.map((id) => [
      id,
      {
        default: effectiveShortcut(id, {}, PLATFORM),
        ignored: everyChord().filter(
          (chord) => effectiveShortcut(id, { [id]: chord }, PLATFORM) !== chord,
        ),
      },
    ]),
  );
  return `${JSON.stringify(table, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes("--check")) {
    writeFileSync(MENU_SHORTCUTS_FILE, menuShortcuts());
  } else if (readFileSync(MENU_SHORTCUTS_FILE, "utf8") !== menuShortcuts()) {
    console.error(`${MENU_SHORTCUTS_FILE} is out of date. Run \`pnpm shortcuts:menu\`.`);
    process.exitCode = 1;
  }
}
