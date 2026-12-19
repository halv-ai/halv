import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addedEntries } from "./baseline-guard.mjs";
import { depsEntries, moduleName } from "./deps.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

const violation = (from, to, name) => ({ from, to, rule: { name, severity: "error" } });

test("an import into node_modules is named by its package", () => {
  assert.equal(moduleName("node_modules/.pnpm/@tauri-apps+api@2.13.0/node_modules/@tauri-apps/api/app.js"), "@tauri-apps/api");
  assert.equal(moduleName("node_modules/.pnpm/react@19.3.1/node_modules/react/index.js"), "react");
  assert.equal(moduleName("src/ipc.ts"), "src/ipc.ts");
});

test("violations become baseline entries by file, rule and imported module", () => {
  const report = { modules: [
    { source: "src/a.ts", dependencies: [{ resolved: "src/b.ts", circular: true }, { resolved: "src/c.ts", circular: false }] },
    { source: "src/b.ts", dependencies: [{ resolved: "src/a.ts", circular: true }] },
  ], summary: { violations: [
    violation("src/a.ts", "src/b.ts", "no-cycle"),
    violation("src/components/X.tsx", "node_modules/.pnpm/@tauri-apps+plugin-dialog@2.9.0/node_modules/@tauri-apps/plugin-dialog/dist-js/index.d.ts", "ui-not-to-tauri"),
  ] } };
  assert.deepEqual(depsEntries(report), { version: 1, entries: {
    "src/a.ts": { "deps/no-cycle": { "src/b.ts": 1 } },
    "src/b.ts": { "deps/no-cycle": { "src/a.ts": 1 } },
    "src/components/X.tsx": { "deps/ui-not-to-tauri": { "@tauri-apps/plugin-dialog": 1 } },
  } });
});

test("the import baseline has the form that the lint baseline guard reads", () => {
  const recorded = JSON.parse(readFileSync(join(here, "deps-baseline.json"), "utf8"));
  assert.deepEqual(addedEntries(recorded, recorded), []);
});

test("the real rules refuse a cycle and each folder boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "halv-deps-"));
  const write = (file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  write("tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true } }));
  write("src/a.ts", "import { b } from \"./b.ts\";\nexport const a = (): number => b;\n");
  write("src/b.ts", "import { a } from \"./a.ts\";\nexport const b = 1;\nexport const c = a;\n");
  write("src/app.ts", "import { probe } from \"./harness/probe.ts\";\nimport { fixture } from \"../tests/fixture.ts\";\nexport const app = [probe, fixture];\n");
  write("src/harness/probe.ts", "export const probe = 1;\n");
  write("tests/fixture.ts", "export const fixture = 1;\n");
  write("src/i18n/strings.ts", "import { Button } from \"../components/Button.ts\";\nexport const strings = Button;\n");
  write("src/components/Button.ts", "export const Button = 1;\n");
  const bin = join(here, "node_modules", "dependency-cruiser", "bin", "dependency-cruiser.mjs");
  const run = spawnSync(process.execPath, [bin, "--config", join(here, "dependency-cruiser.mjs"), "--output-type", "json", "src", "tests"], { cwd: dir, encoding: "utf8" });
  const entries = depsEntries(JSON.parse(run.stdout)).entries;
  assert.deepEqual(entries, {
    "src/a.ts": { "deps/no-cycle": { "src/b.ts": 1 } },
    "src/app.ts": { "deps/app-not-to-harness": { "src/harness/probe.ts": 1 }, "deps/src-not-to-tests": { "tests/fixture.ts": 1 } },
    "src/b.ts": { "deps/no-cycle": { "src/a.ts": 1 } },
    "src/i18n/strings.ts": { "deps/i18n-not-to-ui": { "src/components/Button.ts": 1 } },
  });
});

test("the real rules refuse a direct Tauri import in a component", () => {
  const recorded = JSON.parse(readFileSync(join(here, "deps-baseline.json"), "utf8"));
  assert.ok(recorded.entries["src/components/SettingsPanel.tsx"]?.["deps/ui-not-to-tauri"]?.["@tauri-apps/api"]);
});

test("CI checks the imports and guards their baseline", () => {
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  deps:\n"), workflow.indexOf("\n  lint-baseline:\n"));
  assert.match(job, /run: pnpm deps\n/);
  const guard = workflow.slice(workflow.indexOf("\n  lint-baseline:\n"), workflow.indexOf("\n  validate-release:\n"));
  assert.match(guard, /base\/tools\/lint\/baseline-guard\.mjs base\/tools\/lint\/deps-baseline\.json head\/tools\/lint\/deps-baseline\.json/);
});
