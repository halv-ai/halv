import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PANE_REGION_ORDER,
  clearPaneRegionTabIndexes,
  createPaneFocusMemory,
  isPaneRegionKind,
  nextPaneRegionIndex,
  orderPaneRegions,
  type PaneRegionKind,
} from "../src/paneRegions.ts";
import {
  acceptsBareFunctionKey,
  formatShortcut,
  findShortcutConflict,
  shortcutConflict,
  shortcutDefinitions,
  shortcutDefinitionsForFlags,
  shortcutForAction,
  shortcutFromKeyboardEvent,
  shortcutMatchesEvent,
} from "../src/shortcuts.ts";

const NEXT = "workspace.focus_next_region";
const PREVIOUS = "workspace.focus_previous_region";

function functionKey(key: string, modifiers: Partial<Record<"shiftKey" | "metaKey" | "ctrlKey" | "altKey", boolean>> = {}) {
  return {
    key,
    code: key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  };
}

test("regions cycle in the order of the window, then in document order", () => {
  const regions: Array<{ id: string; kind: PaneRegionKind }> = [
    { id: "composer", kind: "composer" },
    { id: "rail", kind: "side" },
    { id: "chat", kind: "main" },
    { id: "board", kind: "side" },
    { id: "strip", kind: "tabs" },
    { id: "tree", kind: "sidebar" },
    { id: "dock", kind: "terminal" },
  ];
  assert.deepEqual(
    orderPaneRegions(regions, (region) => region.kind).map((region) => region.id),
    ["tree", "strip", "chat", "dock", "composer", "rail", "board"],
  );
  assert.deepEqual([...PANE_REGION_ORDER], [
    "sidebar",
    "tabs",
    "main",
    "terminal",
    "composer",
    "side",
  ]);
});

test("the cycle wraps both ways and starts at an end outside every region", () => {
  assert.equal(nextPaneRegionIndex(4, 0, 1), 1);
  assert.equal(nextPaneRegionIndex(4, 3, 1), 0);
  assert.equal(nextPaneRegionIndex(4, 0, -1), 3);
  assert.equal(nextPaneRegionIndex(4, 2, -1), 1);
  assert.equal(nextPaneRegionIndex(4, -1, 1), 0);
  assert.equal(nextPaneRegionIndex(4, -1, -1), 3);
  // A single region keeps focus where it is.
  assert.equal(nextPaneRegionIndex(1, 0, 1), 0);
  assert.equal(nextPaneRegionIndex(0, -1, 1), -1);
});

test("only the known region kinds count", () => {
  assert.equal(isPaneRegionKind("composer"), true);
  assert.equal(isPaneRegionKind("footer"), false);
  assert.equal(isPaneRegionKind(null), false);
});

test("F6 and Shift+F6 are the default chords of the region commands", () => {
  assert.equal(shortcutForAction(NEXT, {}, "MacIntel"), "f6");
  assert.equal(shortcutForAction(PREVIOUS, {}, "MacIntel"), "shift+f6");
  assert.equal(shortcutForAction(NEXT, {}, "Win32"), "f6");
  assert.equal(shortcutForAction(PREVIOUS, {}, "Linux x86_64"), "shift+f6");
  assert.equal(formatShortcut("f6", "MacIntel"), "F6");
  assert.equal(formatShortcut("shift+f6", "MacIntel"), "⇧F6");
  assert.equal(formatShortcut("shift+f6", "Win32"), "Shift+F6");

  assert.equal(shortcutMatchesEvent(functionKey("F6"), "f6", "MacIntel"), true);
  assert.equal(shortcutMatchesEvent(functionKey("F6", { shiftKey: true }), "f6", "MacIntel"), false);
  assert.equal(
    shortcutMatchesEvent(functionKey("F6", { shiftKey: true }), "shift+f6", "MacIntel"),
    true,
  );
  assert.equal(shortcutMatchesEvent(functionKey("F7"), "f6", "MacIntel"), false);
});

test("a rebound region command follows its override", () => {
  const overrides = { [NEXT]: "mod+alt+period" };
  assert.equal(shortcutForAction(NEXT, overrides, "MacIntel"), "mod+alt+period");
  assert.equal(
    shortcutMatchesEvent(
      { ...functionKey("."), code: "Period", metaKey: true, altKey: true },
      shortcutForAction(NEXT, overrides, "MacIntel"),
      "MacIntel",
    ),
    true,
  );
  assert.equal(shortcutForAction(NEXT, { [NEXT]: "disabled" }, "MacIntel"), "disabled");
});

test("a bare function key is recorded only when the caller allows it", () => {
  assert.equal(shortcutFromKeyboardEvent(functionKey("F6"), "MacIntel"), null);
  assert.equal(shortcutFromKeyboardEvent(functionKey("F6", { shiftKey: true }), "MacIntel"), null);
  const allow = { allowFunctionKeys: true };
  assert.equal(shortcutFromKeyboardEvent(functionKey("F6"), "MacIntel", allow), "f6");
  assert.equal(
    shortcutFromKeyboardEvent(functionKey("F6", { shiftKey: true }), "MacIntel", allow),
    "shift+f6",
  );
  assert.equal(shortcutFromKeyboardEvent(functionKey("F12"), "Win32", allow), "f12");
  // Other keys still need a modifier.
  assert.equal(shortcutFromKeyboardEvent(functionKey("a"), "MacIntel", allow), null);
  assert.equal(shortcutFromKeyboardEvent(functionKey("F13"), "MacIntel", allow), null);
  // A modifier chord with a function key works without the option, as before.
  assert.equal(
    shortcutFromKeyboardEvent(functionKey("F6", { metaKey: true }), "MacIntel"),
    "mod+f6",
  );
});

test("the region actions exist only while paneKeyboardNav is on", () => {
  const ids = (flags: Record<string, boolean>) =>
    shortcutDefinitionsForFlags(flags).map((definition) => definition.id);
  const off = ids({ paneKeyboardNav: false });
  assert.equal(off.includes(NEXT), false);
  assert.equal(off.includes(PREVIOUS), false);
  // With the flag off, the panel lists exactly the actions of main.
  assert.deepEqual(
    off,
    shortcutDefinitions.filter((definition) => !definition.featureFlag).map((definition) => definition.id),
  );
  const on = ids({ paneKeyboardNav: true });
  assert.equal(on.includes(NEXT), true);
  assert.equal(on.includes(PREVIOUS), true);
  assert.equal(on.length, shortcutDefinitions.length);
});

test("F6 conflicts are reported against the visible actions only", () => {
  const visible = shortcutDefinitionsForFlags({ paneKeyboardNav: true });
  assert.equal(shortcutConflict("task.new", "f6", {}, "MacIntel", visible)?.id, NEXT);
  assert.equal(
    shortcutConflict("task.new", "f6", {}, "MacIntel", shortcutDefinitionsForFlags({})),
    null,
  );
  assert.equal(findShortcutConflict({}, "MacIntel", visible), null);
  assert.equal(findShortcutConflict({}, "Win32", visible), null);
  const swapped = findShortcutConflict({ [PREVIOUS]: "f6" }, "MacIntel", visible);
  assert.deepEqual([swapped?.first.id, swapped?.second.id], [NEXT, PREVIOUS]);
});

test("the region commands are in the palette registry behind the flag", () => {
  const source = readFileSync(new URL("../src/commands.ts", import.meta.url), "utf8");
  for (const [id, offset] of [
    [NEXT, "1"],
    [PREVIOUS, "-1"],
  ] as const) {
    const entry = source.match(
      new RegExp(`\\{\\s*id:\\s*"${id.replace(".", "\\.")}"[\\s\\S]*?\\n {2}\\},`),
    )?.[0];
    assert.ok(entry, `${id} must be a command`);
    assert.match(entry, /category:\s*"Workspace"/);
    assert.match(entry, /featureFlag:\s*"paneKeyboardNav"/);
    // The palette shows the effective chord of the action, so a rebind shows.
    assert.match(entry, new RegExp(`shortcutActionId:\\s*"${id.replace(".", "\\.")}"`));
    assert.match(entry, new RegExp(`focusPaneRegion\\(${offset}\\)`));
  }
  assert.match(
    source,
    /id:\s*"labs\.pane_keyboard_nav"[\s\S]*?featureFlagStore\.toggle\("paneKeyboardNav"\)/,
  );
  assert.match(
    source,
    /export function commandsForFlags[\s\S]*?!command\.featureFlag \|\| flags\[command\.featureFlag\]/,
  );
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /commandsForFlags\(commandRegistryWithCustomPrompts\(customPrompts\), featureFlags\)/);
});

test("only the actions that start on a bare function key take one (#1932)", () => {
  const byId = (id: string) => shortcutDefinitions.find((definition) => definition.id === id)!;
  assert.equal(acceptsBareFunctionKey(byId(NEXT)), true);
  assert.equal(acceptsBareFunctionKey(byId(PREVIOUS)), true);
  assert.equal(acceptsBareFunctionKey(byId("task.new")), false);
  assert.deepEqual(
    shortcutDefinitions.filter(acceptsBareFunctionKey).map((definition) => definition.id),
    [NEXT, PREVIOUS],
  );
  // A bare F key saved for another action does not apply, so it neither
  // fires nor shows in the sidebar once the flag is off.
  for (const binding of ["f8", "shift+f8", "f1", "f12"]) {
    assert.equal(shortcutForAction("task.new", { "task.new": binding }, "MacIntel"), "mod+n");
  }
  assert.equal(
    shortcutForAction("task.new", { "task.new": "mod+f8" }, "MacIntel"),
    "mod+f8",
  );
  assert.equal(shortcutForAction(NEXT, { [NEXT]: "f8" }, "MacIntel"), "f8");
  assert.equal(shortcutForAction(PREVIOUS, { [PREVIOUS]: "shift+f8" }, "Win32"), "shift+f8");
});

test("turning the feature off takes back the tabindex it gave to regions (#1932)", () => {
  const element = (attributes: Record<string, string>) => {
    const values = new Map(Object.entries(attributes));
    return {
      values,
      removeAttribute: (name: string) => values.delete(name),
    };
  };
  const given = element({ tabindex: "-1", "data-pane-region-tabindex": "" });
  const own = element({ tabindex: "-1" });
  const root = {
    querySelectorAll: (selector: string) => {
      assert.equal(selector, "[data-pane-region-tabindex]");
      return [given, own].filter((item) => item.values.has("data-pane-region-tabindex"));
    },
  };
  clearPaneRegionTabIndexes(root as unknown as ParentNode);
  assert.equal(given.values.size, 0);
  assert.equal(own.values.get("tabindex"), "-1");
});

test("a region gives focus back to its last element, but never to a frame", (t) => {
  class FakeElement {
    isConnected = true;
    classList = { contains: () => false };
    tagName: string;
    region: FakeElement | null;
    constructor(tagName: string, region: FakeElement | null = null) {
      this.tagName = tagName;
      this.region = region;
    }
    closest(selector: string) {
      return selector === "[data-pane-region]" ? this.region ?? this : null;
    }
    contains(element: FakeElement) {
      return element === this || element.region === this;
    }
    getAttribute(name: string) {
      return name === "data-pane-region" && !this.region ? "main" : null;
    }
    getBoundingClientRect() {
      return { width: 100, height: 100 };
    }
    querySelectorAll() {
      return [];
    }
  }
  const globals = globalThis as Record<string, unknown>;
  const saved = { HTMLElement: globals.HTMLElement, window: globals.window };
  t.after(() => Object.assign(globals, saved));
  globals.HTMLElement = FakeElement;
  globals.window = { getComputedStyle: () => ({ visibility: "visible", display: "block" }) };

  const chat = new FakeElement("DIV");
  const button = new FakeElement("BUTTON", chat);
  const preview = new FakeElement("IFRAME", chat);
  const memory = createPaneFocusMemory();
  const remember = (element: FakeElement) => memory.remember(element as unknown as EventTarget);
  const target = () => memory.targetFor(chat as unknown as HTMLElement) as unknown as FakeElement;

  remember(button);
  assert.equal(target(), button);
  remember(preview);
  assert.equal(target(), chat);
  remember(button);
  assert.equal(target(), button);
});
