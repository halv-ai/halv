import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(".github/workflows/build.yml", "utf8");
function pathsOf(name: string) {
  const match = new RegExp(`${name}: (\\^.+)$`, "m").exec(workflow);
  assert.ok(match, `${name} is missing from the build workflow`);
  return new RegExp(match[1]);
}
const restorePaths = pathsOf("RESTORE_PATHS");
const attachPaths = pathsOf("ATTACH_PATHS");

test("restore visual specs run for restore-related paths", () => {
  for (const path of [
    "src/App.tsx",
    "src/ipc.ts",
    "src/terminalRestore.ts",
    "src/workspaceTabs.ts",
    "src/components/TerminalPane.tsx",
    "src/harness/index.ts",
    "tests/visual/terminal-restore.visual.spec.ts",
  ]) {
    assert.ok(restorePaths.test(path), `${path} should run the restore specs`);
  }
});

test("restore visual specs skip unrelated paths", () => {
  // The specs use the mock IPC, so Rust code cannot change their result.
  for (const path of ["src/AppX.tsx", "README.md", "src/ipcExtra.ts", "src/utils.ts", "src-tauri/src/terminal_state.rs"]) {
    assert.ok(!restorePaths.test(path), `${path} should skip the restore specs`);
  }
});

test("the terminal attach visual spec runs for terminal and returned message paths", () => {
  for (const path of [
    "src/App.tsx",
    "src/ipc.ts",
    "src/terminalAttach.ts",
    "src/terminalOpening.ts",
    "src/agentSessions.ts",
    "src/heldQueue.ts",
    "src/sendReceipt.ts",
    "src/components/TerminalPane.tsx",
    "src/components/AgentSessionView.tsx",
    "src/components/ChatComposer.tsx",
    "src/harness/mock-ipc.ts",
    "tests/visual/terminal-attach.visual.spec.ts",
    "tests/visual/terminalReplayProbe.tsx",
    "tests/visual/continueInTerminal.ts",
    "tests/visual/steer-draft.visual.spec.ts",
  ]) {
    assert.ok(attachPaths.test(path), `${path} should run the terminal attach spec`);
  }
});

test("the terminal attach visual spec skips unrelated paths", () => {
  for (const path of [
    ".github/workflows/build.yml",
    "README.md",
    "src/workspaceTabs.ts",
    "src/heldQueueExtra.ts",
    "src/components/ChatComposer.css",
    "src/components/MessageList.tsx",
    "tests/terminalOpening.test.ts",
    "tests/visual/terminal-restore.visual.spec.ts",
    "src-tauri/src/terminal_state.rs",
  ]) {
    assert.ok(!attachPaths.test(path), `${path} should skip the terminal attach spec`);
  }
});

test("the workflow gives each path list its own visual specs", () => {
  for (const [name, specs] of [
    ["RESTORE_PATHS", ["workspace-tab-restore", "terminal-restore"]],
    ["ATTACH_PATHS", ["terminal-attach", "steer-draft"]],
  ] as const) {
    const added = new RegExp(`grep -Eq "\\$${name}" <<< "\\$changed"; then\\n\\s+specs="\\$specs (.+)"\\n`).exec(workflow);
    assert.deepEqual(added?.[1].split(" "), specs.map((spec) => `tests/visual/${spec}.visual.spec.ts`));
  }
});

test("only a pull request skips the @main-only visual tests", () => {
  const commands = [...workflow.matchAll(/run\.mjs test:visual .+/g)].map(([command]) => command);
  assert.deepEqual(commands.map((command) => command.includes("--grep-invert @main-only")), [true, false]);
});
