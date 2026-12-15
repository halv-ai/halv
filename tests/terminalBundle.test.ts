import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Terminal as XtermTerminal } from "@xterm/xterm";
import { build, type Rollup } from "vite";

// The minifier can break xterm for some build targets, and the dev server
// never shows it. Build xterm with the target and the minifier of the shipped
// app, then run that code.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "terminal-bundle-entry.js");

// The Tauri CLI sets TAURI_ENV_PLATFORM before it runs `pnpm build`.
// Windows builds for chrome105, and macOS builds for safari14.
for (const [platform, target] of [
  ["windows", "chrome105"],
  ["darwin", "safari14"],
] as const) {
  describe(`the ${platform} terminal bundle (${target})`, () => {
    let outDir: string | undefined;
    let Terminal: typeof XtermTerminal;

    before(async () => {
      const previous = process.env.TAURI_ENV_PLATFORM;
      process.env.TAURI_ENV_PLATFORM = platform;
      let result: Rollup.RollupOutput;
      try {
        result = (await build({
          root: ROOT,
          configFile: path.join(ROOT, "vite.config.ts"),
          mode: "production",
          logLevel: "error",
          plugins: [
            {
              name: "terminal-bundle-entry",
              // The entry exists only here, not on disk.
              resolveId: (id) => (id === ENTRY ? id : null),
              load: (id) => (id === ENTRY ? 'export { Terminal } from "@xterm/xterm";' : null),
            },
            {
              name: "terminal-bundle-target",
              configResolved: (config) => assert.equal(config.build.target, target),
            },
          ],
          build: {
            write: false,
            rollupOptions: { input: ENTRY, preserveEntrySignatures: "strict" },
          },
        })) as Rollup.RollupOutput;
      } finally {
        if (previous === undefined) delete process.env.TAURI_ENV_PLATFORM;
        else process.env.TAURI_ENV_PLATFORM = previous;
      }
      const chunk = result.output.find((item) => item.type === "chunk" && item.isEntry);
      assert.ok(chunk?.type === "chunk", "the build has an entry chunk");
      outDir = mkdtempSync(path.join(tmpdir(), `halv-terminal-bundle-${platform}-`));
      const file = path.join(outDir, "terminal.mjs");
      writeFileSync(file, chunk.code);
      ({ Terminal } = (await import(pathToFileURL(file).href)) as { Terminal: typeof XtermTerminal });
    });

    after(() => {
      if (outDir) rmSync(outDir, { recursive: true, force: true });
    });

    // Codex sends these queries when it starts.
    for (const [name, query, reply] of [
      ["ANSI mode 8", "\x1b[8$p", "\x1b[8;0$y"],
      ["private mode 1007", "\x1b[?1007$p", "\x1b[?1007;0$y"],
    ] as const) {
      test(`the minified terminal answers a query for ${name} and keeps drawing`, { timeout: 10_000 }, async () => {
        const terminal = new Terminal({ allowProposedApi: true });
        const replies: string[] = [];
        terminal.onData((data) => replies.push(data));
        await new Promise<void>((resolve) => terminal.write(`${query}after-probe`, resolve));
        assert.deepEqual(replies, [reply]);
        assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "after-probe");
        terminal.dispose();
      });
    }
  });
}
