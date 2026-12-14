import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  launcherFocusIndex,
  launcherItemKey,
  launcherItems,
  workspaceLauncherShown,
} from "../src/workspaceLauncher.ts";
// @ts-expect-error Node's test runner needs the source extension.
import { plusMenuItems } from "../src/workspaceTabs.ts";

const AGENTS = [
  { kind: "codex", ready: true },
  { kind: "claude", ready: true },
  { kind: "kimi", ready: false },
];

test("the launcher lists the ready agents in the order of the '+' menu, then Terminal, then Text conversation", () => {
  const items = launcherItems({
    platform: "mac",
    agents: AGENTS,
    defaultAgent: "claude",
    shellTabs: true,
  });
  assert.deepEqual(items.map(launcherItemKey), [
    "agent:claude",
    "agent:codex",
    "terminal",
    "text",
  ]);
  // The default agent and the terminal show their chords.
  assert.deepEqual(items[0], { kind: "agent", agentKind: "claude", shortcut: "⌥⌘T" });
  assert.deepEqual(items[1], { kind: "agent", agentKind: "codex", shortcut: null });
  assert.deepEqual(items[2], { kind: "terminal", shortcut: "⌘T" });

  // The agents keep the order of the "+" menu.
  const plusAgents = plusMenuItems({
    platform: "mac",
    agents: AGENTS,
    defaultAgent: "claude",
    shellTabs: true,
    reopen: { shown: false, available: false },
  }).flatMap((item: { type: string; agentKind?: string }) =>
    item.type === "agent" ? [`agent:${item.agentKind}`] : [],
  );
  assert.deepEqual(items.filter((item) => item.kind === "agent").map(launcherItemKey), plusAgents);
});

test("the launcher chords follow the platform, and Terminal needs shell tabs", () => {
  const linux = launcherItems({
    platform: "linux",
    agents: AGENTS,
    defaultAgent: "claude",
    shellTabs: true,
  });
  assert.deepEqual(linux[0], { kind: "agent", agentKind: "claude", shortcut: null });
  assert.deepEqual(linux[2], { kind: "terminal", shortcut: "Ctrl+Shift+T" });

  const noShells = launcherItems({
    platform: "mac",
    agents: [],
    defaultAgent: null,
    shellTabs: false,
  });
  assert.deepEqual(noShells.map(launcherItemKey), ["text"], "a text conversation is always there");
});

test("an empty strip shows the launcher, never the empty chat (#759)", () => {
  assert.equal(
    workspaceLauncherShown({ stripKeys: [], composing: false, textDraft: false }),
    true,
    "a workspace without tabs, or the last tab closed",
  );
  assert.equal(
    workspaceLauncherShown({ stripKeys: [], composing: true, textDraft: false }),
    true,
    "New task and a new project land on the launcher",
  );
});

test("only a Text conversation draft shows the composer on an empty strip", () => {
  assert.equal(
    workspaceLauncherShown({ stripKeys: [], composing: true, textDraft: true }),
    false,
  );
  // A text draft that stopped composing does not hold the chat.
  assert.equal(
    workspaceLauncherShown({ stripKeys: [], composing: false, textDraft: true }),
    true,
  );
});

test("a strip with a tab or no strip shows no launcher", () => {
  assert.equal(
    workspaceLauncherShown({ stripKeys: ["conversation:a"], composing: false, textDraft: false }),
    false,
    "an existing conversation reopens in its tab",
  );
  assert.equal(
    workspaceLauncherShown({ stripKeys: ["shell:a"], composing: true, textDraft: false }),
    false,
  );
  assert.equal(
    workspaceLauncherShown({ stripKeys: null, composing: false, textDraft: false }),
    false,
    "no strip, no launcher",
  );
});

test("the arrow keys move through the launcher and wrap", () => {
  assert.equal(launcherFocusIndex("ArrowDown", -1, 4), 0);
  assert.equal(launcherFocusIndex("ArrowDown", 3, 4), 0);
  assert.equal(launcherFocusIndex("ArrowUp", 0, 4), 3);
  assert.equal(launcherFocusIndex("ArrowUp", -1, 4), 3);
  assert.equal(launcherFocusIndex("Home", 2, 4), 0);
  assert.equal(launcherFocusIndex("End", 0, 4), 3);
  assert.equal(launcherFocusIndex("Enter", 1, 4), null, "Enter stays with the button");
  assert.equal(launcherFocusIndex("ArrowDown", -1, 0), null);
});
