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
  isAssignedRecentTabChord,
  shortcutIsAssigned,
  shortcutMatchesEvent,
  shortcutsOverlap,
} from "../src/shortcuts.ts";
import { terminalKeyAction } from "../src/surfaceKeys.ts";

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

test("records Option and a letter on macOS from the physical key (#1086)", () => {
  // Option+Shift+Y on a macOS keyboard composes "Á" in event.key.
  const optionShiftY = keyEvent("Á", { code: "KeyY", altKey: true, shiftKey: true });
  assert.equal(shortcutFromKeyboardEvent(optionShiftY, "MacIntel"), "alt+shift+y");
  assert.equal(shortcutMatchesEvent(optionShiftY, "alt+shift+y", "MacIntel"), true);

  // Option+Y gives "¥", and Command+Option+B gives "∫".
  assert.equal(
    shortcutFromKeyboardEvent(keyEvent("¥", { code: "KeyY", altKey: true }), "MacIntel"),
    "alt+y",
  );
  const commandOptionB = keyEvent("∫", { code: "KeyB", metaKey: true, altKey: true });
  assert.equal(shortcutFromKeyboardEvent(commandOptionB, "MacIntel"), "mod+alt+b");
  assert.equal(shortcutMatchesEvent(commandOptionB, "mod+alt+b", "MacIntel"), true);

  // A dead key (Option+E) and an Option digit (Option+1 gives "¡").
  assert.equal(
    shortcutFromKeyboardEvent(keyEvent("Dead", { code: "KeyE", altKey: true }), "MacIntel"),
    "alt+e",
  );
  assert.equal(
    shortcutFromKeyboardEvent(keyEvent("¡", { code: "Digit1", altKey: true }), "MacIntel"),
    "alt+1",
  );

  // A Latin letter on another layout keeps its character.
  assert.equal(
    shortcutFromKeyboardEvent(keyEvent("a", { code: "KeyQ", metaKey: true }), "MacIntel"),
    "mod+a",
  );
  // Named keys keep their names.
  assert.equal(
    shortcutFromKeyboardEvent(
      keyEvent("ArrowUp", { code: "ArrowUp", metaKey: true, altKey: true }),
      "MacIntel",
    ),
    "mod+alt+arrowup",
  );
});

test("AltGr on Windows and Linux types its character, not a shortcut (#1089)", () => {
  // Windows reports AltGr as Ctrl+Alt with the AltGraph modifier state on.
  const altGr = (key: string, code: string) => ({
    ...keyEvent(key, { code, ctrlKey: true, altKey: true }),
    getModifierState: (modifier: string) => modifier === "AltGraph",
  });

  // AltGr+B on a Czech or Hungarian layout gives "{".
  const leftBrace = altGr("{", "KeyB");
  assert.equal(shortcutMatchesEvent(leftBrace, "mod+alt+b", "Win32"), false);
  assert.notEqual(shortcutFromKeyboardEvent(leftBrace, "Win32"), "mod+alt+b");
  assert.equal(
    shortcutMatchesEvent(leftBrace, effectiveShortcut("workspace.toggle_review", {}, "Win32"), "Win32"),
    false,
  );

  // AltGr+N gives "}" (Czech) or "ń" (Polish Programmers).
  for (const key of ["}", "ń"]) {
    const event = altGr(key, "KeyN");
    assert.notEqual(shortcutFromKeyboardEvent(event, "Win32"), "mod+alt+n", key);
    assert.equal(shortcutMatchesEvent(event, "mod+alt+n", "Win32"), false, key);
  }

  // Windows treats a real Ctrl+Alt like AltGr, even without the modifier state.
  const ctrlAltB = keyEvent("{", { code: "KeyB", ctrlKey: true, altKey: true });
  assert.equal(shortcutMatchesEvent(ctrlAltB, "mod+alt+b", "Win32"), false);

  // Linux AltGr (ISO Level 3 Shift) can arrive without Ctrl or Alt.
  const linuxAltGr = {
    ...keyEvent("{", { code: "KeyB", ctrlKey: true }),
    getModifierState: (modifier: string) => modifier === "AltGraph",
  };
  assert.equal(shortcutMatchesEvent(linuxAltGr, "mod+b", "Linux x86_64"), false);

  // Ctrl+Alt+B that types "b" still matches and records.
  const plain = keyEvent("b", { ctrlKey: true, altKey: true });
  assert.equal(shortcutFromKeyboardEvent(plain, "Win32"), "mod+alt+b");
  assert.equal(shortcutMatchesEvent(plain, "mod+alt+b", "Win32"), true);

  // Option on macOS still takes the physical key.
  const option = { ...keyEvent("∫", { code: "KeyB", metaKey: true, altKey: true }),
    getModifierState: () => false };
  assert.equal(shortcutMatchesEvent(option, "mod+alt+b", "MacIntel"), true);
});

test("every recorded Option chord passes the stored shortcut format", () => {
  // The same byte rule as validate_keyboard_shortcuts in preferences.rs.
  const stored = /^[A-Za-z0-9+\-[\]\/,.`]{1,64}$/;
  const composed: Array<[string, string]> = [
    ["Á", "KeyY"],
    ["å", "KeyA"],
    ["ß", "KeyS"],
    ["Ω", "KeyZ"],
    ["@", "KeyL"],
    ["¡", "Digit1"],
    ["Dead", "KeyN"],
  ];
  for (const [key, code] of composed) {
    for (const shiftKey of [false, true]) {
      const binding = shortcutFromKeyboardEvent(
        keyEvent(key, { code, altKey: true, shiftKey }),
        "MacIntel",
      );
      assert.ok(binding && stored.test(binding), `${key} ${code} gave ${binding}`);
    }
  }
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

test("a chord of the terminal splits is a conflict only on macOS", () => {
  for (const [binding, id] of [["mod+d", "terminal.split_vertical"], ["mod+shift+d", "terminal.split_horizontal"]]) {
    assert.equal(shortcutConflict("task.new", binding, {}, "MacIntel")?.id, id);
    for (const platform of ["Win32", "Linux x86_64"]) {
      assert.equal(shortcutConflict("task.new", binding, {}, platform), null, `${binding} on ${platform}`);
    }
  }
});

test("a fixed chord that every platform has is a conflict on each one", () => {
  for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
    assert.equal(
      shortcutConflict("workspace.focus_next_region", "shift+f10", {}, platform)?.id,
      "project_tree.context_menu",
      platform,
    );
  }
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
  assert.deepEqual(terminalKeyAction(keyEvent("k", { metaKey: true }), {}, "MacIntel"), {
    type: "clear",
  });
  // The focused terminal stops the chord, so the command menu does not open too.
  const source = readFileSync(
    new URL("../src/components/TerminalPane.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /if \(action\.type !== "leave-to-app"\) event\.preventDefault\(\);[\s\S]*?if \(action\.type === "clear"\) terminal\.clear\(\);/,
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

test("Shift+Tab matches and records its chord with the WebKitGTK key name", () => {
  const event = keyEvent("Unidentified", { code: "Tab", ctrlKey: true, shiftKey: true });
  assert.equal(shortcutMatchesEvent(event, "ctrl+shift+tab", "Linux x86_64"), true);
  assert.equal(shortcutMatchesEvent({ ...event, shiftKey: false }, "ctrl+tab", "Linux x86_64"), true);
  assert.equal(shortcutFromKeyboardEvent(event, "Linux x86_64"), "mod+shift+tab");
  assert.equal(shortcutMatchesEvent({ ...event, code: "KeyJ" }, "ctrl+shift+tab", "Linux x86_64"), false);
});

test("a Shift+Tab shortcut that an older Linux version saved still works", () => {
  const linux = "Linux x86_64";
  const event = keyEvent("Unidentified", { code: "Tab", ctrlKey: true, shiftKey: true });
  const overrides = { "application.settings": "mod+shift+unidentified" };
  const binding = effectiveShortcut("application.settings", overrides, linux);
  assert.equal(shortcutMatchesEvent(event, binding, linux), true);
  assert.equal(formatShortcut(binding, linux), "Ctrl+Shift+Tab");
  assert.equal(shortcutConflict("task.new", "mod+shift+tab", overrides, linux)?.id, "application.settings");
  assert.equal(
    effectiveShortcut("application.settings", { "application.settings": "mod+alt+shift+unidentified" }, linux),
    "mod+alt+shift+tab",
  );
});

test("other saved shortcuts do not become Shift+Tab", () => {
  const read = (binding: string, platform: string) =>
    effectiveShortcut("application.settings", { "application.settings": binding }, platform);
  for (const binding of ["mod+unidentified", "mod+alt+unidentified", "mod+shift+y", "mod+tab", "disabled"]) {
    assert.equal(read(binding, "Linux x86_64"), binding);
  }
  // Only WebKitGTK gives Shift+Tab this name.
  for (const platform of ["MacIntel", "Win32"]) {
    assert.equal(read("mod+shift+unidentified", platform), "mod+shift+unidentified");
  }
  // A new recording of another key without a name must not become Shift+Tab.
  const unnamed = keyEvent("Unidentified", { code: "", ctrlKey: true, shiftKey: true });
  assert.equal(shortcutFromKeyboardEvent(unnamed, "Linux x86_64"), null);
  assert.equal(shortcutFromKeyboardEvent(unnamed, "Win32"), "mod+shift+unidentified");
});

test("a new Shift+Tab shortcut wins over the one that an older Linux version saved", () => {
  const linux = "Linux x86_64";
  const overrides = {
    "application.settings": "mod+shift+unidentified",
    "task.new": "mod+shift+tab",
  };
  assert.equal(effectiveShortcut("task.new", overrides, linux), "mod+shift+tab");
  assert.equal(effectiveShortcut("application.settings", overrides, linux), "disabled");
  assert.equal(findShortcutConflict(overrides, linux), null);
  // Two actions that can share a chord both keep it.
  const shared = {
    "workspace.previous_terminal_tab": "mod+shift+unidentified",
    "task.previous": "mod+shift+tab",
  };
  assert.equal(effectiveShortcut("workspace.previous_terminal_tab", shared, linux), "mod+shift+tab");
  assert.equal(effectiveShortcut("task.previous", shared, linux), "mod+shift+tab");
});

test("the tab switcher knows when an action has Ctrl+Shift+Tab", () => {
  const event = keyEvent("Tab", { code: "Tab", ctrlKey: true, shiftKey: true });
  for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
    assert.equal(shortcutIsAssigned(event, {}, platform), false, platform);
  }
  const overrides = { "application.settings": "mod+shift+tab" };
  assert.equal(shortcutIsAssigned(event, overrides, "Win32"), true);
  assert.equal(shortcutIsAssigned(event, overrides, "MacIntel"), false);
});

test("the assigned chord of the tab switcher needs Shift and an action", () => {
  const options = { code: "Tab", ctrlKey: true, shiftKey: true };
  const overrides = { "application.settings": "ctrl+shift+tab" };
  for (const platform of ["Linux x86_64", "Win32", "MacIntel"]) {
    for (const key of ["Tab", "Unidentified"]) {
      const event = keyEvent(key, options);
      assert.equal(isAssignedRecentTabChord(event, overrides, platform), true, platform);
      assert.equal(isAssignedRecentTabChord(event, {}, platform), false, platform);
    }
    for (const other of [{ shiftKey: false }, { ctrlKey: false }]) {
      const event = keyEvent("Tab", { ...options, ...other });
      assert.equal(isAssignedRecentTabChord(event, overrides, platform), false, platform);
    }
  }
});
