import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";

import {
  effectiveShortcut,
  findShortcutConflict,
  formatShortcut,
  isReservedTerminalShortcut,
  shortcutConflict,
  shortcutDefinitions,
  shortcutFromKeyboardEvent,
  shortcutMatchesEvent,
  shortcutsOverlap,
} from "../src/shortcuts.ts";

function keyEvent(
  key: string,
  options: Partial<{
    code: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {},
) {
  return {
    key,
    code: options.code ?? `Key${key.toUpperCase()}`,
    metaKey: options.metaKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    altKey: options.altKey ?? false,
    shiftKey: options.shiftKey ?? false,
  };
}

test("captures portable macOS and non-macOS shortcut chords", () => {
  assert.equal(
    shortcutFromKeyboardEvent(keyEvent("k", { metaKey: true }), "MacIntel"),
    "mod+k",
  );
  assert.equal(
    shortcutFromKeyboardEvent(keyEvent("k", { ctrlKey: true }), "Linux x86_64"),
    "mod+k",
  );
  assert.equal(
    shortcutFromKeyboardEvent(
      keyEvent("D", { ctrlKey: true, shiftKey: true }),
      "MacIntel",
    ),
    "ctrl+shift+d",
  );
  assert.equal(shortcutFromKeyboardEvent(keyEvent("a"), "MacIntel"), null);
});

test("matches bindings without accepting accidental extra modifiers", () => {
  assert.equal(
    shortcutMatchesEvent(keyEvent("k", { metaKey: true }), "mod+k", "MacIntel"),
    true,
  );
  assert.equal(
    shortcutMatchesEvent(
      keyEvent("k", { metaKey: true, shiftKey: true }),
      "mod+k",
      "MacIntel",
    ),
    false,
  );
  assert.equal(
    shortcutMatchesEvent(
      keyEvent("+", { code: "Equal", metaKey: true, shiftKey: true }),
      "mod+plus",
      "MacIntel",
    ),
    true,
  );
});

test("uses overrides, formats them, and detects conflicts with defaults", () => {
  const overrides = { "application.settings": "mod+s" };
  assert.equal(effectiveShortcut("application.settings", overrides), "mod+s");
  assert.equal(formatShortcut("mod+shift+slash", "MacIntel"), "⌘⇧/");
  assert.equal(formatShortcut("ctrl+shift+d", "Linux"), "Ctrl+Shift+D");
  assert.equal(
    shortcutConflict("application.settings", "mod+k", overrides)?.id,
    "application.command_menu",
  );
});

test("defines terminal tab cycling with macOS bracket shortcuts", () => {
  assert.equal(
    shortcutDefinitions.find(
      (definition) => definition.id === "workspace.previous_terminal_tab",
    )?.defaultBinding,
    "mod+shift+bracketleft",
  );
  assert.equal(
    shortcutDefinitions.find(
      (definition) => definition.id === "workspace.next_terminal_tab",
    )?.defaultBinding,
    "mod+shift+bracketright",
  );
});

test("pinned conversation shortcuts do not overlap terminal bindings or plain shell keys", () => {
  for (const [id, key] of [["task.previous_pinned", "ArrowLeft"], ["task.next_pinned", "ArrowRight"]]) {
    const binding = effectiveShortcut(id, {});
    assert.equal(shortcutConflict(id, binding, {}), null);
    assert.equal(shortcutMatchesEvent(keyEvent(key, { metaKey: true, altKey: true }), binding, "MacIntel"), true);
    assert.equal(shortcutMatchesEvent(keyEvent(key, { altKey: true }), binding, "MacIntel"), false);
    assert.equal(shortcutMatchesEvent(keyEvent(key, { ctrlKey: true }), binding, "Linux"), false);
  }
  assert.equal(formatShortcut(effectiveShortcut("task.next_pinned", {}), "MacIntel"), "⌘⌥→");
});

test("the default shortcuts have no conflicts on macOS, Windows, or Linux", () => {
  for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
    assert.equal(findShortcutConflict({}, platform), null, platform);
  }
});

test("a reset that brings back a used default is a conflict", () => {
  // The user moved Settings to mod+n, then reset New task to its default.
  const conflict = findShortcutConflict({ "application.settings": "mod+n" }, "MacIntel");
  assert.deepEqual(
    [conflict?.first.id, conflict?.second.id, conflict?.binding],
    ["application.settings", "task.new", "mod+n"],
  );
  assert.equal(
    findShortcutConflict({ "application.settings": "mod+n", "task.new": "mod+alt+y" }, "MacIntel"),
    null,
  );
});

test("a digit chord conflicts with the tab number shortcut", () => {
  assert.equal(shortcutsOverlap("mod+digit", "mod+3"), true);
  assert.equal(shortcutsOverlap("mod+4", "mod+digit"), true);
  assert.equal(shortcutsOverlap("mod+shift+digit", "mod+3"), false);
  assert.equal(shortcutsOverlap("mod+digit", "disabled"), false);
  assert.equal(
    shortcutConflict("application.settings", "mod+3", {}, "MacIntel")?.id,
    "workspace.select_tab_by_number",
  );
});

test("the command menu and the terminal share the clear chord on purpose", () => {
  assert.equal(effectiveShortcut("workspace.clear_terminal", {}), "mod+k");
  assert.equal(shortcutConflict("workspace.clear_terminal", "mod+k", {}), null);
  // The focused terminal stops the chord, so the command menu does not open too.
  const source = readFileSync(
    new URL("../src/components/TerminalPane.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /"workspace\.clear_terminal", shortcutOverridesRef\.current\),\s*\)\s*\) \{[\s\S]*?event\.preventDefault\(\);\s*terminal\.clear\(\);/,
  );
});

test("terminal control chords stay with the terminal", () => {
  // On macOS, Command is mod. Only Control chords belong to the terminal.
  assert.equal(isReservedTerminalShortcut("ctrl+c", "MacIntel"), true);
  assert.equal(isReservedTerminalShortcut("ctrl+r", "MacIntel"), true);
  assert.equal(isReservedTerminalShortcut("mod+c", "MacIntel"), false);
  assert.equal(isReservedTerminalShortcut("ctrl+shift+d", "MacIntel"), false);
  // On Windows and Linux, mod is Ctrl.
  assert.equal(isReservedTerminalShortcut("mod+c", "Win32"), true);
  assert.equal(isReservedTerminalShortcut("mod+d", "Linux x86_64"), true);
  assert.equal(isReservedTerminalShortcut("mod+shift+c", "Linux x86_64"), false);
  assert.equal(isReservedTerminalShortcut("mod+k", "Linux x86_64"), false);

  // A stored override for a terminal chord does not apply.
  assert.equal(effectiveShortcut("application.settings", { "application.settings": "ctrl+c" }, "MacIntel"), "mod+comma");
  assert.equal(effectiveShortcut("application.settings", { "application.settings": "mod+c" }, "Linux x86_64"), "mod+comma");
  assert.equal(effectiveShortcut("application.settings", { "application.settings": "mod+c" }, "MacIntel"), "mod+c");

  // No default takes a terminal chord.
  for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
    for (const definition of shortcutDefinitions) {
      assert.equal(
        isReservedTerminalShortcut(effectiveShortcut(definition.id, {}, platform), platform),
        false,
        `${definition.id} on ${platform}`,
      );
    }
  }
});

test("a saved shortcut change does not recreate the terminal", () => {
  const source = readFileSync(
    new URL("../src/components/TerminalPane.tsx", import.meta.url),
    "utf8",
  );
  // The terminal effect reads the shortcuts through a ref.
  assert.match(source, /shortcutOverridesRef\.current = shortcutOverrides;/);
  assert.doesNotMatch(source, /\}, \[[^\]]*\bshortcutOverrides\b[^\]]*\]\);/);
});
