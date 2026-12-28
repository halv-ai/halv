import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(".github/workflows/build.yml", "utf8");
const match = /RESTORE_PATHS: (\^.+)$/m.exec(workflow);
assert.ok(match, "RESTORE_PATHS is missing from the build workflow");
const restorePaths = new RegExp(match[1]);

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
