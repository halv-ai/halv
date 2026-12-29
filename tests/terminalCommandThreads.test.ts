import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../src-tauri/src/terminal.rs", import.meta.url), "utf8");

// Tauri runs a synchronous command on the app main thread. A wait for the
// database there freezes the window.
for (const command of ["terminal_open", "terminal_list", "terminal_open_shell"]) {
  test(`${command} waits for the database off the main thread`, () => {
    const start = source.search(
      new RegExp(`#\\[tauri::command\\]\\n(#\\[[^\\n]*\\]\\n)*pub(\\(crate\\))? async fn ${command}\\(`),
    );
    assert.ok(start >= 0, `${command} is an async command`);
    const body = source.slice(start, source.indexOf("\n}\n", start));
    assert.match(body, /on_blocking_thread\(/);
  });
}
