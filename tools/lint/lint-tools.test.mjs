import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addedEntries } from "./baseline-guard.mjs";
import { collect, diffBaselines, eslintOptions, lineHash } from "./lint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

const baseline = (entries) => ({ version: 1, entries });
const A = lineHash("const a = value as string;");
const B = lineHash("useEffect(() => run(), []);");

test("the guard accepts the same baseline, a lower count and a dropped entry", () => {
  const base = baseline({ "src/a.ts": { r1: { [A]: 2 } }, "src/b.ts": { r2: { [B]: 1 } } });
  assert.deepEqual(addedEntries(base, base), []);
  assert.deepEqual(addedEntries(base, baseline({ "src/a.ts": { r1: { [A]: 1 } } })), []);
  assert.deepEqual(addedEntries(base, baseline({})), []);
});

test("the guard refuses a new file, a new rule and a raised count", () => {
  const base = baseline({ "src/a.ts": { r1: { [A]: 1 } } });
  assert.deepEqual(addedEntries(base, baseline({ "src/a.ts": { r1: { [A]: 1 } }, "src/new.ts": { r1: { [A]: 1 } } })), [
    { file: "src/new.ts", rule: "r1", hash: A, base: 0, head: 1 },
  ]);
  assert.deepEqual(addedEntries(base, baseline({ "src/a.ts": { r1: { [A]: 1 }, r2: { [A]: 1 } } })), [
    { file: "src/a.ts", rule: "r2", hash: A, base: 0, head: 1 },
  ]);
  assert.deepEqual(addedEntries(base, baseline({ "src/a.ts": { r1: { [A]: 2 } } })), [
    { file: "src/a.ts", rule: "r1", hash: A, base: 1, head: 2 },
  ]);
});

test("the guard refuses a swapped violation even when the total goes down", () => {
  const base = baseline({ "src/a.ts": { r1: { [A]: 3 } } });
  const head = baseline({ "src/a.ts": { r1: { [B]: 1 } } });
  assert.deepEqual(addedEntries(base, head), [{ file: "src/a.ts", rule: "r1", hash: B, base: 0, head: 1 }]);
});

test("the guard rejects a malformed baseline", () => {
  assert.throws(() => addedEntries(baseline({}), { entries: {} }), /version 1/);
  assert.throws(() => addedEntries(baseline({}), baseline({ "src/a.ts": { r1: { [A]: 0 } } })), /positive whole count/);
  assert.throws(() => addedEntries(baseline({}), baseline({ "src/a.ts": { r1: [A] } })), /fingerprints to counts/);
});

const result = (file, source, messages) => ({ filePath: join(root, file), source, messages });
const error = (ruleId, line, column = 1) => ({ ruleId, line, column, severity: 2, message: `${ruleId} broke` });

test("a fingerprint follows the line text, not its position", () => {
  const before = collect([result("src/a.ts", "x;\nconst a = value as string;\n", [error("r1", 2, 11)])], () => "");
  const moved = collect([result("src/a.ts", "x;\ny;\n\n  const a = value as string;\n", [error("r1", 4, 13)])], () => "");
  assert.deepEqual(before.baseline, moved.baseline);
  assert.deepEqual(diffBaselines(before.baseline, moved.baseline), { added: [], fixed: [] });
});

test("an edited line with a recorded violation counts as a new violation", () => {
  const before = collect([result("src/a.ts", "const a = value as string;\n", [error("r1", 1)])], () => "");
  const edited = collect([result("src/a.ts", "const b = value as string;\n", [error("r1", 1)])], () => "");
  const { added, fixed } = diffBaselines(before.baseline, edited.baseline);
  assert.equal(added.length, 1);
  assert.equal(fixed.length, 1);
  assert.deepEqual(addedEntries(before.baseline, edited.baseline).length, 1);
});

test("identical lines count each violation", () => {
  const source = "f(x as string);\nf(x as string);\n";
  const { baseline: b } = collect([result("src/a.ts", source, [error("r1", 1), error("r1", 2)])], () => "");
  assert.deepEqual(b.entries, { "src/a.ts": { r1: { [lineHash("f(x as string);")]: 2 } } });
  const one = collect([result("src/a.ts", source, [error("r1", 1)])], () => "").baseline;
  assert.deepEqual(diffBaselines(b, one).fixed.length, 1);
  assert.deepEqual(diffBaselines(one, b).added.length, 1);
});

test("parse errors, inline config comments and warnings are never recorded", () => {
  const { baseline: b, unrecordable } = collect([result("src/a.ts", "x\n", [
    { ruleId: null, fatal: true, severity: 2, line: 1, column: 1, message: "Parsing error" },
    { ruleId: null, severity: 1, line: 1, column: 1, message: "has no effect because you have 'noInlineConfig'" },
    { ruleId: "r1", severity: 1, line: 1, column: 1, message: "a warning" },
  ])], () => "");
  assert.deepEqual(b.entries, {});
  assert.equal(unrecordable.length, 3);
});

test("the real config turns an eslint-disable comment into a problem", async () => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: root });
  const [lintResult] = await eslint.lintText("// eslint-disable-next-line no-unused-vars\nexport const a = 1;\n", {
    filePath: join(root, "tools/lint/probe.mjs"),
  });
  const { unrecordable } = collect([lintResult], () => "");
  assert.equal(unrecordable.length, 1);
  assert.match(unrecordable[0].message, /noInlineConfig/);
});

test("the guard command passes a shrinking baseline and fails a new entry", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "halv-lint-guard-"));
  const write = (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const guard = join(here, "baseline-guard.mjs");
  const base = write("base.json", baseline({ "src/a.ts": { r1: { [A]: 2 } } }));
  const smaller = write("smaller.json", baseline({ "src/a.ts": { r1: { [A]: 1 } } }));
  const swapped = write("swapped.json", baseline({ "src/a.ts": { r1: { [B]: 1 } } }));
  execFileSync(process.execPath, [guard, base, smaller]);
  execFileSync(process.execPath, [guard, join(dir, "missing.json"), smaller]);
  const refused = spawnSync(process.execPath, [guard, base, swapped], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /adds 1 violation/);
});

// Lints a two-file project in its own process, like one CI run, with the options of `lint.mjs <argv>`.
async function lintProject(dir, argv) {
  const { execFileSync } = await import("node:child_process");
  const script = `
    import { ESLint } from "eslint";
    import tseslint from "typescript-eslint";
    import { eslintOptions } from "./lint.mjs";
    const dir = process.env.PROJECT;
    const eslint = new ESLint({
      ...eslintOptions(JSON.parse(process.env.ARGV)),
      cwd: dir,
      cacheLocation: dir + "/.eslintcache",
      overrideConfigFile: true,
      overrideConfig: [{
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser, parserOptions: { project: "./tsconfig.json", tsconfigRootDir: dir } },
        plugins: { "@typescript-eslint": tseslint.plugin },
        rules: { "@typescript-eslint/no-floating-promises": "error" },
      }],
    });
    const results = await eslint.lintFiles(["*.ts"]);
    console.log(JSON.stringify(results.flatMap((r) => r.messages.map((m) => [r.filePath.slice(dir.length + 1), m.ruleId]))));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: here, encoding: "utf8", env: { ...process.env, PROJECT: dir, ARGV: JSON.stringify(argv) },
  });
  return JSON.parse(out);
}

test("a fresh lint finds the caller that a changed signature in another file breaks", async () => {
  const { mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "halv-lint-cache-")));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, module: "nodenext", target: "es2022" }, include: ["*.ts"] }));
  writeFileSync(join(dir, "run.ts"), "export function run(): void {}\n");
  writeFileSync(join(dir, "caller.ts"), "import { run } from \"./run.js\";\nrun();\n");
  assert.deepEqual(await lintProject(dir, []), []);

  // Only run.ts changes. caller.ts keeps its content, and so its cached result.
  writeFileSync(join(dir, "run.ts"), "export async function run(): Promise<void> {}\n");
  assert.deepEqual(await lintProject(dir, []), [], "the cache keeps the stale result of caller.ts");
  assert.deepEqual(await lintProject(dir, ["--no-cache"]), [["caller.ts", "@typescript-eslint/no-floating-promises"]]);
});

test("CI lints every file again and keeps no lint results between runs", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  lint:\n"), workflow.indexOf("\n  lint-baseline:\n"));
  assert.match(job, /run: node tools\/lint\/lint\.mjs --no-cache\n/);
  assert.doesNotMatch(job, /pnpm lint\n|tools\/lint\/\.cache|actions\/cache/);
});

// Runs the local `halv/held-activation-key` rule on one snippet.
async function heldActivationMessages(code) {
  const { Linter } = await import("eslint");
  const { default: halvRules } = await import("./halv-rules.mjs");
  const linter = new Linter();
  const messages = linter.verify(code, [{
    files: ["**/*.js"],
    plugins: { halv: halvRules },
    rules: { "halv/held-activation-key": "error" },
    languageOptions: { ecmaVersion: 2022, sourceType: "module" },
  }], "handler.js");
  return messages.map((m) => m.message);
}

test("held-activation-key flags an Enter or Space handler that ignores a held key", async () => {
  for (const code of [
    `const onKey = (event) => { if (event.key === "Enter") submit(); };`,
    `function onKey(event) { if (event.key === " ") press(); }`,
    `function onKey(event) { if ("Enter" === event.key) go(); }`,
    `function onKey(event) { switch (event.key) { case "Enter": go(); break; } }`,
    `function onKey(event) { if (event.key === "Enter" && event.target) go(); }`,
  ]) {
    const messages = await heldActivationMessages(code);
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /ignoreHeldActivation/, "the message names the API to use");
    assert.match(messages[0], /src\/keyboardGuards\.ts/);
  }
});

test("held-activation-key accepts the guard, a repeat check and other keys", async () => {
  for (const code of [
    `const onKey = (event) => { if (ignoreHeldActivation(event)) return; if (event.key === "Enter") submit(); };`,
    `const onKey = (event) => { if (handleDialogKey(event, close)) return; if (event.key === "Enter") submit(); };`,
    `function onKey(event) { if (event.repeat) return; if (event.key === "Enter") submit(); }`,
    `function onKey(event) { if (event.key === "Escape") close(); if (event.key === "ArrowDown") next(); }`,
    `function pick(key) { return key === "Enter"; }`,
    `function onKey(event) { if (event.key === "Enter" && event.shiftKey) back(); }`,
    `function onKey(event) { if (event.metaKey && event.key === "Enter") submit(); }`,
  ]) {
    assert.deepEqual(await heldActivationMessages(code), [], code);
  }
});

test("held-activation-key judges each function on its own", async () => {
  const code = `
    function outer(event) {
      if (event.repeat) return;
      const inner = (other) => { if (other.key === "Enter") go(); };
      inner(event);
    }
  `;
  assert.equal((await heldActivationMessages(code)).length, 1);
});
