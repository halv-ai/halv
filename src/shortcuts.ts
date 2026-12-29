import type { FeatureFlagName } from "./featureFlags";
import { isTabKey } from "./keyboardGuards.ts";

export type ShortcutCategory = "General" | "Task" | "Input" | "Workspace";

export type ShortcutDefinition = {
  id: string;
  label: string;
  description: string;
  category: ShortcutCategory;
  /** The macOS default. Also the default elsewhere when no other value exists. */
  defaultBinding: string;
  /** The Windows and Linux default, when it differs from macOS. */
  defaultBindingOther?: string;
  /** The action exists only while this flag is on. */
  featureFlag?: FeatureFlagName;
};

export const shortcutDefinitions: ShortcutDefinition[] = [
  {
    id: "application.command_menu",
    label: "Command menu",
    description: "Open the command palette.",
    category: "General",
    defaultBinding: "mod+k",
  },
  {
    id: "application.settings",
    label: "Settings",
    description: "Open application settings.",
    category: "General",
    defaultBinding: "mod+comma",
  },
  {
    id: "application.keyboard_shortcuts",
    label: "Keyboard shortcuts",
    description: "Review or customize keyboard shortcuts.",
    category: "General",
    defaultBinding: "mod+shift+slash",
  },
  {
    id: "workspace.open_folder",
    label: "Open folder",
    description: "Add a local project folder.",
    category: "Workspace",
    defaultBinding: "mod+o",
  },
  {
    id: "navigation.back",
    label: "Navigate back",
    description: "Open the previous task in the list.",
    category: "General",
    defaultBinding: "mod+bracketleft",
  },
  {
    id: "navigation.forward",
    label: "Navigate forward",
    description: "Open the next task in the list.",
    category: "General",
    defaultBinding: "mod+bracketright",
  },
  {
    id: "appearance.increase_font",
    label: "Increase font size",
    description: "Increase the app UI scale.",
    category: "General",
    defaultBinding: "mod+plus",
  },
  {
    id: "appearance.decrease_font",
    label: "Decrease font size",
    description: "Decrease the app UI scale.",
    category: "General",
    defaultBinding: "mod+minus",
  },
  {
    id: "application.toggle_sidebar",
    label: "Toggle sidebar",
    description: "Show or hide the task sidebar.",
    category: "General",
    defaultBinding: "mod+b",
  },
  {
    id: "workspace.open_review",
    label: "Open diff rail",
    description: "Open and focus the terminal diff rail.",
    category: "Workspace",
    defaultBinding: "ctrl+shift+g",
  },
  {
    id: "workspace.toggle_review",
    label: "Toggle diff rail",
    description: "Show or hide the terminal diff rail.",
    category: "Workspace",
    defaultBinding: "mod+alt+b",
  },
  {
    id: "workspace.open_browser",
    label: "Open shared browser",
    description: "Open the browser preview and annotation surface.",
    category: "Workspace",
    defaultBinding: "mod+shift+b",
  },
  {
    id: "workspace.toggle_bottom_panel",
    label: "Toggle bottom panel",
    description: "Show or hide the integrated terminal panel.",
    category: "Workspace",
    defaultBinding: "mod+j",
  },
  {
    id: "workspace.toggle_terminal",
    label: "Toggle terminal",
    description: "Show or hide the integrated terminal panel.",
    category: "Workspace",
    defaultBinding: "ctrl+backquote",
  },
  {
    id: "workspace.clear_terminal",
    label: "Clear terminal",
    description: "Clear the visible integrated terminal buffer.",
    category: "Workspace",
    // Not ctrl+l: the CLIs in agent terminals use ctrl+l themselves.
    defaultBinding: "mod+k",
  },
  {
    id: "workspace.previous_terminal_tab",
    label: "Previous tab",
    description: "Show the previous tab of the workspace.",
    category: "Workspace",
    defaultBinding: "mod+shift+bracketleft",
  },
  {
    id: "workspace.next_terminal_tab",
    label: "Next tab",
    description: "Show the next tab of the workspace.",
    category: "Workspace",
    defaultBinding: "mod+shift+bracketright",
  },
  {
    id: "workspace.select_tab_by_number",
    label: "Select tab by number",
    description: "Show tab 1 to 8 of the workspace. 9 shows the last tab.",
    category: "Workspace",
    defaultBinding: "mod+digit",
  },
  {
    id: "workspace.new_agent_tab",
    label: "New agent tab",
    description: "Start the default agent in a new tab of the workspace.",
    category: "Workspace",
    defaultBinding: "mod+alt+t",
    // Ctrl+Alt+T opens a terminal window on many Linux desktops.
    defaultBindingOther: "disabled",
  },
  {
    id: "workspace.new_shell_tab",
    label: "New terminal tab",
    description: "Open a shell in a new tab of the workspace.",
    category: "Workspace",
    defaultBinding: "mod+t",
    // Ctrl+T stays with the CLIs in the terminal.
    defaultBindingOther: "mod+shift+t",
  },
  {
    id: "workspace.close_pane_or_tab",
    label: "Close pane or tab",
    description: "Close the focused pane, else the tab. With nothing to close, hide the window.",
    category: "Workspace",
    defaultBinding: "mod+w",
    // Ctrl+W stays "delete word" in the terminal.
    defaultBindingOther: "mod+shift+w",
  },
  {
    id: "workspace.reopen_closed_tab",
    label: "Reopen closed tab",
    description: "Open the last closed tab of the workspace again.",
    category: "Workspace",
    defaultBinding: "mod+shift+t",
    // Ctrl+Shift+T opens a terminal tab on Windows and Linux.
    defaultBindingOther: "disabled",
  },
  {
    id: "workspace.rename_tab",
    label: "Rename tab",
    description: "Rename the visible tab of the workspace.",
    category: "Workspace",
    defaultBinding: "mod+r",
    // Ctrl+R stays reverse search in the terminal.
    defaultBindingOther: "disabled",
  },
  {
    id: "workspace.recent_tab",
    label: "Switch to a recent tab",
    description: "Hold Ctrl and press Tab to pick a recent tab of the workspace. Shift goes back.",
    category: "Workspace",
    defaultBinding: "ctrl+tab",
  },
  {
    id: "workspace.previous_workspace",
    label: "Previous workspace",
    description: "Show the workspace above in the sidebar.",
    category: "Workspace",
    defaultBinding: "mod+alt+arrowup",
    // Ctrl+Alt+Up switches the desktop on many Linux desktops. Orca uses
    // Ctrl+Shift+Up there.
    defaultBindingOther: "mod+shift+arrowup",
  },
  {
    id: "workspace.next_workspace",
    label: "Next workspace",
    description: "Show the workspace below in the sidebar.",
    category: "Workspace",
    defaultBinding: "mod+alt+arrowdown",
    defaultBindingOther: "mod+shift+arrowdown",
  },
  {
    id: "workspace.focus_next_region",
    label: "Focus next region",
    description: "Move focus to the next region of the window.",
    category: "Workspace",
    defaultBinding: "f6",
    featureFlag: "paneKeyboardNav",
  },
  {
    id: "workspace.focus_previous_region",
    label: "Focus previous region",
    description: "Move focus to the previous region of the window.",
    category: "Workspace",
    defaultBinding: "shift+f6",
    featureFlag: "paneKeyboardNav",
  },
  {
    id: "task.quick_chat",
    label: "Quick Chat",
    description: "Start a new chat without a project.",
    category: "Task",
    defaultBinding: "mod+alt+n",
  },
  {
    id: "task.new",
    label: "New task",
    description: "Start a task in the selected project.",
    category: "Task",
    defaultBinding: "mod+n",
  },
  {
    id: "task.search",
    label: "Search tasks",
    description: "Focus task and message search.",
    category: "Task",
    defaultBinding: "mod+g",
  },
  {
    id: "task.find",
    label: "Find in task",
    description: "Find text inside the open task.",
    category: "Task",
    defaultBinding: "mod+f",
  },
  {
    id: "task.previous",
    label: "Previous task",
    description: "Open the previous task.",
    category: "Task",
    defaultBinding: "mod+shift+bracketleft",
  },
  {
    id: "task.next",
    label: "Next task",
    description: "Open the next task.",
    category: "Task",
    defaultBinding: "mod+shift+bracketright",
  },
  {
    id: "task.previous_pinned",
    label: "Previous pinned conversation",
    description: "Cycle to the previous pinned conversation.",
    category: "Task",
    defaultBinding: "mod+alt+arrowleft",
  },
  {
    id: "task.next_pinned",
    label: "Next pinned conversation",
    description: "Cycle to the next pinned conversation.",
    category: "Task",
    defaultBinding: "mod+alt+arrowright",
  },
  {
    id: "task.next_in_queue",
    label: "Open next in queue",
    description: "Open the oldest item that waits for you or has an unread result.",
    category: "Task",
    defaultBinding: "mod+shift+u",
  },
  {
    id: "input.dictation",
    label: "Dictation",
    description: "Start or stop speech dictation in the composer.",
    category: "Input",
    defaultBinding: "ctrl+shift+d",
  },
  {
    id: "input.stash_draft",
    label: "Stash draft",
    description: "Set the composer text aside to restore it later.",
    category: "Input",
    defaultBinding: "ctrl+shift+s",
  },
];

export type FixedShortcutDefinition = Pick<
  ShortcutDefinition,
  "id" | "label" | "defaultBinding" | "defaultBindingOther"
>;

/** Chords that belong to one component. The shortcuts panel does not list
 *  them, but it refuses them for another action. They resolve like every other action, so the component asks
 *  `eventMatchesAction` and keeps no key rule of its own. */
export const fixedShortcutDefinitions: readonly FixedShortcutDefinition[] = [
  { id: "composer.toggle_plan", label: "Toggle Plan mode", defaultBinding: "shift+tab" },
  // Ctrl+D is end of input in a terminal, so there is no chord elsewhere.
  {
    id: "terminal.split_vertical",
    label: "Split terminal right",
    defaultBinding: "mod+d",
    defaultBindingOther: "disabled",
  },
  {
    id: "terminal.split_horizontal",
    label: "Split terminal down",
    defaultBinding: "mod+shift+d",
    defaultBindingOther: "disabled",
  },
  { id: "task_find.next_match", label: "Next match", defaultBinding: "enter" },
  { id: "task_find.previous_match", label: "Previous match", defaultBinding: "shift+enter" },
  {
    id: "project_tree.context_menu",
    label: "Open sidebar item menu",
    defaultBinding: "shift+f10",
  },
];

export type KeyboardShortcutOverrides = Record<string, string>;

/** The actions of the features whose flag is on. */
export function shortcutDefinitionsForFlags(
  flags: Readonly<Partial<Record<FeatureFlagName, boolean>>>,
) {
  return shortcutDefinitions.filter(
    (definition) => !definition.featureFlag || flags[definition.featureFlag] === true,
  );
}

const definitionById = new Map<string, FixedShortcutDefinition>(
  [...shortcutDefinitions, ...fixedShortcutDefinitions].map((definition) => [
    definition.id,
    definition,
  ]),
);

export function isMacPlatform(platform?: string) {
  const value =
    platform ??
    (typeof navigator === "undefined" ? "MacIntel" : navigator.platform);
  return /mac|iphone|ipad|ipod/i.test(value);
}

/** The default binding of an action on this platform. */
export function defaultShortcut(
  definition: Pick<ShortcutDefinition, "defaultBinding" | "defaultBindingOther">,
  platform?: string,
) {
  return isMacPlatform(platform)
    ? definition.defaultBinding
    : definition.defaultBindingOther ?? definition.defaultBinding;
}

const LEGACY_SHIFT_TAB = /\+shift\+unidentified$/;

function isLinuxPlatform(platform?: string) {
  return /linux/i.test(
    platform ?? (typeof navigator === "undefined" ? "" : navigator.platform),
  );
}

/** The saved chord of an action. Halv 1.12.1 and older on Linux saved
 *  Shift+Tab as "shift+unidentified", the key name that WebKitGTK gives it.
 *  An action that has the same chord with "tab" keeps it, because that
 *  recording is newer. The old one is then unassigned. */
function savedShortcut(
  id: string,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
): string | undefined {
  const saved = overrides[id];
  if (saved === undefined || !LEGACY_SHIFT_TAB.test(saved) || !isLinuxPlatform(platform)) {
    return saved;
  }
  const binding = saved.replace(LEGACY_SHIFT_TAB, "+shift+tab");
  const taken = shortcutDefinitions.some(
    (other) =>
      other.id !== id &&
      overrides[other.id] === binding &&
      !shortcutsMayShareChord(id, other.id),
  );
  return taken ? "disabled" : binding;
}

export function effectiveShortcut(
  id: string,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
) {
  const definition = definitionById.get(id);
  const override = savedShortcut(id, overrides, platform);
  // An override that takes a terminal chord does not apply. The chord stays
  // with the terminal. Neither does a bare function key on an action that
  // needs a modifier: F1 to F12 alone would otherwise reach the app from
  // every text field and terminal (#1932).
  if (
    override !== undefined &&
    !isReservedTerminalShortcut(override, platform) &&
    (!isBareFunctionKeyBinding(override) ||
      (definition !== undefined && acceptsBareFunctionKey(definition)))
  ) {
    return override;
  }
  return definition ? defaultShortcut(definition, platform) : "disabled";
}

const BARE_FUNCTION_KEY_BINDING = /^(?:shift\+)?f(?:[1-9]|1[0-2])$/;

/** True for F1 to F12 alone or with Shift only. */
export function isBareFunctionKeyBinding(binding: string) {
  return BARE_FUNCTION_KEY_BINDING.test(binding);
}

/** True when the action starts on a bare function key, like F6 for the
 *  region actions. Only those actions take one as a custom shortcut. */
export function acceptsBareFunctionKey(
  definition: Pick<ShortcutDefinition, "defaultBinding" | "defaultBindingOther">,
) {
  return (
    isBareFunctionKeyBinding(definition.defaultBinding) ||
    (definition.defaultBindingOther !== undefined &&
      isBareFunctionKeyBinding(definition.defaultBindingOther))
  );
}

// The CLIs in the terminal use Ctrl with these keys: interrupt (C), end of
// input (D), suspend (Z), clear (L), reverse search (R), and line editing
// (A, E, U, W). An app shortcut must not take them from the terminal.
const TERMINAL_CONTROL_KEYS = new Set(["a", "c", "d", "e", "l", "r", "u", "w", "z"]);

/** True when the binding is Ctrl and one terminal control key. On macOS,
 *  `mod` is Command, so only `ctrl` is a terminal chord there. */
export function isReservedTerminalShortcut(binding: string, platform?: string) {
  const tokens = binding.split("+");
  if (tokens.length !== 2 || !TERMINAL_CONTROL_KEYS.has(tokens[1])) return false;
  return tokens[0] === "ctrl" || (tokens[0] === "mod" && !isMacPlatform(platform));
}

/** True when one key event can match both bindings. A `digit` binding
 *  overlaps each chord with the same modifiers and a digit from 1 to 9. */
export function shortcutsOverlap(left: string, right: string) {
  if (!left || !right || left === "disabled" || right === "disabled") return false;
  if (left === right) return true;
  const split = (binding: string) => {
    const tokens = binding.split("+");
    return { modifiers: tokens.slice(0, -1).join("+"), key: tokens[tokens.length - 1] };
  };
  const first = split(left);
  const second = split(right);
  if (first.modifiers !== second.modifiers) return false;
  return (
    (first.key === "digit" && /^[1-9]$/.test(second.key)) ||
    (second.key === "digit" && /^[1-9]$/.test(first.key))
  );
}

// Each pair shares one chord on purpose. The workspace strip takes the
// chord while it shows. Otherwise the task action keeps it. A focused
// terminal takes the clear chord. Otherwise the command menu keeps it.
const ALLOWED_SHARED_CHORDS: ReadonlyArray<readonly [string, string]> = [
  ["workspace.previous_terminal_tab", "task.previous"],
  ["workspace.next_terminal_tab", "task.next"],
  ["workspace.clear_terminal", "application.command_menu"],
];

export function shortcutsMayShareChord(left: string, right: string) {
  return ALLOWED_SHARED_CHORDS.some(
    ([first, second]) =>
      (first === left && second === right) || (first === right && second === left),
  );
}

/** The digit 1 to 9 of a key event, or null. The physical key wins, so a
 *  shifted digit or another keyboard layout still gives its number. */
export function eventDigit(event: Pick<KeyboardEvent, "key" | "code">) {
  const fromCode = /^(?:Digit|Numpad)([1-9])$/.exec(event.code ?? "");
  if (fromCode) return Number(fromCode[1]);
  return /^[1-9]$/.test(event.key) ? Number(event.key) : null;
}

/** For a binding with the `digit` token: the digit of a matching event.
 *  Null when the event does not match. */
export function shortcutDigitForEvent(
  event: KeyboardEventLike,
  binding: string,
  platform?: string,
) {
  if (!binding.endsWith("+digit") && binding !== "digit") return null;
  const digit = eventDigit(event);
  if (digit === null) return null;
  return shortcutMatchesEvent(event, binding, platform) ? digit : null;
}

/** A recorded chord for an action. A digit action stores the `digit`
 *  token, so one chord covers every number. */
export function recordedShortcutBinding(id: string, binding: string) {
  const definition = definitionById.get(id);
  if (!definition?.defaultBinding.endsWith("+digit")) return binding;
  return binding.replace(/\+[1-9]$/, "+digit");
}

// A letter or digit key read from its physical position, for an event
// whose `key` is not a plain ASCII letter or digit.
const PHYSICAL_LETTER_OR_DIGIT = /^(?:Key([A-Z])|Digit([0-9]))$/;

export function normalizeShortcutKey(key: string, code = "", physicalFallback = true) {
  // On macOS, Option composes another character (Option+Shift+Y gives "Á"),
  // and other layouts can give a non-Latin letter or a dead key. The binding
  // then takes the physical key, so recording and matching agree and the
  // stored value stays ASCII (#1086). Callers turn this off for AltGr, where
  // the composed character is what the person means to type.
  if (physicalFallback && !/^[a-z0-9]$/i.test(key)) {
    const physical = PHYSICAL_LETTER_OR_DIGIT.exec(code);
    if (physical) return (physical[1] ?? physical[2]).toLowerCase();
  }
  const normalizedCode = code.toLowerCase();
  if (normalizedCode === "equal" || key === "+" || key === "=") return "plus";
  if (normalizedCode === "minus" || key === "-") return "minus";
  if (normalizedCode === "comma" || key === ",") return "comma";
  if (normalizedCode === "period" || key === ".") return "period";
  if (normalizedCode === "slash" || key === "/" || key === "?") return "slash";
  if (normalizedCode === "bracketleft" || key === "[") return "bracketleft";
  if (normalizedCode === "bracketright" || key === "]") return "bracketright";
  if (normalizedCode === "backquote" || key === "`") return "backquote";
  if (key === " ") return "space";
  if (isTabKey({ key, code })) return "tab";
  return key.toLowerCase();
}

export type KeyboardEventLike = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
> & { getModifierState?: (key: "AltGraph") => boolean };

// Off for AltGr on Windows and Linux. Windows reports AltGr as Ctrl+Alt and
// treats a real Ctrl+Alt the same way, so AltGr+B on a Czech layout ("{")
// must stay "{" instead of matching mod+alt+b (#1089).
function usesPhysicalKey(event: KeyboardEventLike, mac: boolean) {
  if (mac) return true;
  if (event.getModifierState?.("AltGraph")) return false;
  return !(event.ctrlKey && event.altKey);
}

function eventShortcutKey(event: KeyboardEventLike, mac: boolean) {
  return normalizeShortcutKey(event.key, event.code, usesPhysicalKey(event, mac));
}

const FUNCTION_KEY = /^f(?:[1-9]|1[0-2])$/;

export function shortcutFromKeyboardEvent(
  event: KeyboardEventLike,
  platform?: string,
  options: { allowFunctionKeys?: boolean } = {},
) {
  const mac = isMacPlatform(platform);
  const key = eventShortcutKey(event, mac);
  if (["meta", "control", "alt", "shift"].includes(key)) return null;

  const modifiers: string[] = [];
  if (mac ? event.metaKey : event.ctrlKey) modifiers.push("mod");
  if (mac && event.ctrlKey) modifiers.push("ctrl");
  if (event.altKey) modifiers.push("alt");
  if (event.shiftKey && key !== "plus") modifiers.push("shift");
  // F1 to F12 alone or with Shift only for actions that start on a function
  // key, so other actions keep needing a modifier.
  const bareAllowed = options.allowFunctionKeys === true && FUNCTION_KEY.test(key);
  if (
    !bareAllowed &&
    (modifiers.length === 0 || (modifiers.length === 1 && modifiers[0] === "shift"))
  ) {
    return null;
  }
  const binding = [...modifiers, key].join("+");
  // Another key without a name must not become Shift+Tab (`savedShortcut`).
  if (LEGACY_SHIFT_TAB.test(binding) && isLinuxPlatform(platform)) return null;
  return binding;
}

export function shortcutMatchesEvent(
  event: KeyboardEventLike,
  binding: string,
  platform?: string,
) {
  if (!binding || binding === "disabled") return false;
  const tokens = binding.split("+");
  const key = tokens[tokens.length - 1];
  const modifiers = new Set(tokens.slice(0, -1));
  const mac = isMacPlatform(platform);
  const expectedMeta = mac && modifiers.has("mod");
  const expectedCtrl = mac
    ? modifiers.has("ctrl")
    : modifiers.has("mod") || modifiers.has("ctrl");
  const expectedAlt = modifiers.has("alt");
  const expectedShift = modifiers.has("shift") || key === "plus";
  const keyMatches =
    key === "digit"
      ? eventDigit(event) !== null
      : eventShortcutKey(event, mac) === key;

  return (
    keyMatches &&
    event.metaKey === expectedMeta &&
    event.ctrlKey === expectedCtrl &&
    event.altKey === expectedAlt &&
    event.shiftKey === expectedShift
  );
}

/** True when the event is the chord that the action has now. Components call
 *  this. They do not compare a key with a modifier themselves. */
export function eventMatchesAction(
  event: KeyboardEventLike,
  id: string,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
) {
  return shortcutMatchesEvent(event, effectiveShortcut(id, overrides, platform), platform);
}

/** True when the chord of the event belongs to one of the actions. */
export function shortcutIsAssigned(
  event: KeyboardEventLike,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
  definitions: readonly ShortcutDefinition[] = shortcutDefinitions,
) {
  return definitions.some((definition) =>
    shortcutMatchesEvent(event, effectiveShortcut(definition.id, overrides, platform), platform),
  );
}

/** True for the chord of the tab switcher with Shift, when an action has it.
 *  The closed switcher lets this event pass, so a terminal must not send it
 *  to the program. */
export function isAssignedRecentTabChord(
  event: KeyboardEventLike,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
) {
  const { key, code, metaKey, ctrlKey, altKey, shiftKey } = event;
  return (
    shiftKey &&
    shortcutMatchesEvent(
      { key, code, metaKey, ctrlKey, altKey, shiftKey: false },
      effectiveShortcut("workspace.recent_tab", overrides, platform),
      platform,
    ) &&
    shortcutIsAssigned(event, overrides, platform)
  );
}

export function formatShortcut(binding: string, platform?: string) {
  if (!binding || binding === "disabled") return "Unassigned";
  const mac = isMacPlatform(platform);
  const labels: Record<string, string> = mac
    ? { mod: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" }
    : { mod: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
  const keyLabels: Record<string, string> = {
    plus: "+",
    minus: "−",
    comma: ",",
    period: ".",
    slash: "/",
    bracketleft: "[",
    bracketright: "]",
    backquote: "`",
    space: "Space",
    enter: "Enter",
    arrowleft: "←",
    arrowright: "→",
    arrowup: "↑",
    arrowdown: "↓",
    tab: "Tab",
    digit: "1…9",
  };
  const parts = binding.split("+").map((part) => labels[part] ?? keyLabels[part] ?? part.toUpperCase());
  return mac ? parts.join("") : parts.join("+");
}

export function shortcutForAction(
  id: string,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
) {
  return effectiveShortcut(id, overrides, platform);
}

/** The other action that uses this chord, or null. The fixed chords count too. */
export function shortcutConflict(
  id: string,
  binding: string,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
  definitions: readonly ShortcutDefinition[] = shortcutDefinitions,
): FixedShortcutDefinition | null {
  if (binding === "disabled") return null;
  return (
    [...definitions, ...fixedShortcutDefinitions].find(
      (definition) =>
        definition.id !== id &&
        !shortcutsMayShareChord(id, definition.id) &&
        shortcutsOverlap(effectiveShortcut(definition.id, overrides, platform), binding),
    ) ?? null
  );
}

/** The first two actions that share a chord, or null. A reset can bring
 *  back a default that another action now uses, so check before a save. */
export function findShortcutConflict(
  overrides: KeyboardShortcutOverrides,
  platform?: string,
  definitions: readonly ShortcutDefinition[] = shortcutDefinitions,
) {
  for (const [index, definition] of definitions.entries()) {
    const binding = effectiveShortcut(definition.id, overrides, platform);
    const other = definitions
      .slice(index + 1)
      .find(
        (candidate) =>
          !shortcutsMayShareChord(definition.id, candidate.id) &&
          shortcutsOverlap(effectiveShortcut(candidate.id, overrides, platform), binding),
      );
    if (other) return { first: definition, second: other, binding };
  }
  return null;
}

export function shortcutSearchText(definition: ShortcutDefinition) {
  return `${definition.label} ${definition.description} ${definition.category}`.toLowerCase();
}
