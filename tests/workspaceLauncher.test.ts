import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  launcherFocusIndex,
  launcherItemKey,
  launcherItems,
  newTaskChoosesProject,
  projectChoiceOrder,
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

test("a New task draft whose row failed to save keeps its composer", () => {
  assert.equal(
    workspaceLauncherShown({
      stripKeys: ["shell:1"],
      composing: true,
      textDraft: false,
      draftSaveFailed: true,
    }),
    false,
    "the composer shows the save error instead of the launcher",
  );
  assert.equal(
    workspaceLauncherShown({
      stripKeys: ["shell:1"],
      composing: false,
      textDraft: false,
      draftSaveFailed: true,
    }),
    false,
    "a strip that stopped composing shows its tab",
  );
});

test("a strip with a tab or no strip shows no launcher", () => {
  assert.equal(
    workspaceLauncherShown({ stripKeys: ["conversation:a"], composing: false, textDraft: false }),
    false,
    "an existing conversation reopens in its tab",
  );
  assert.equal(
    workspaceLauncherShown({ stripKeys: null, composing: true, textDraft: false }),
    false,
    "the loose view has no workspace launcher",
  );
  assert.equal(
    workspaceLauncherShown({ stripKeys: null, composing: false, textDraft: false }),
    false,
    "no strip, no launcher",
  );
});

test("New task in a strip with tabs shows the launcher, not the chat composer (#855)", () => {
  assert.equal(
    workspaceLauncherShown({ stripKeys: ["shell:a"], composing: true, textDraft: false }),
    true,
  );
  assert.equal(
    workspaceLauncherShown({
      stripKeys: ["conversation:a", "agent:b"],
      composing: true,
      textDraft: false,
    }),
    true,
  );
  // A draft that has text (a typed or prefilled command) keeps its composer.
  assert.equal(
    workspaceLauncherShown({
      stripKeys: ["shell:a", "conversation:draft"],
      composing: true,
      draftConversation: true,
      textDraft: false,
    }),
    false,
  );
  // "Text conversation" still opens the chat composer.
  assert.equal(
    workspaceLauncherShown({ stripKeys: ["shell:a"], composing: true, textDraft: true }),
    false,
  );
});

test("New task without a project asks for the project, never the chat (#855)", () => {
  const base = { projectId: null, newTask: true, textDraft: false, workspaceTabs: true };
  assert.equal(newTaskChoosesProject(base), true);
  assert.equal(newTaskChoosesProject({ ...base, projectId: 4 }), false, "a project has its launcher");
  assert.equal(newTaskChoosesProject({ ...base, textDraft: true }), false, "Text conversation is chat");
  assert.equal(newTaskChoosesProject({ ...base, newTask: false }), false, "Quick chat stays chat");
  assert.equal(newTaskChoosesProject({ ...base, workspaceTabs: false }), false);
});

test("the project choice lists the last opened projects first", () => {
  const order = projectChoiceOrder([
    { id: 1, name: "beta", lastOpenedAt: "2026-12-01T10:00:00Z" },
    { id: 2, name: "alpha", lastOpenedAt: null },
    { id: 3, name: "gamma", lastOpenedAt: "2026-12-10T10:00:00Z" },
    { id: 4, name: "Aardvark" },
  ]);
  assert.deepEqual(order.map((project) => project.id), [3, 1, 4, 2]);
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
