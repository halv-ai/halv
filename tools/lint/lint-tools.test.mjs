import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addedEntries } from "./baseline-guard.mjs";
import {
  baselineOfShard, collect, diffBaselines, eslintOptions, joinBaselines, lineHash, listTargets, parseShard, RULE_BASELINES, shardFiles,
  splitBaseline,
} from "./lint.mjs";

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

test("--shard reads i/n and refuses a part outside 1 to n", () => {
  assert.equal(parseShard(["--no-cache"]), null);
  assert.deepEqual(parseShard(["--no-cache", "--shard", "2/3"]), { index: 2, count: 3 });
  assert.deepEqual(parseShard(["--shard=1/1"]), { index: 1, count: 1 });
  for (const bad of [["--shard", "0/3"], ["--shard", "4/3"], ["--shard=1/0"], ["--shard"], ["--shard", "a/b"]]) {
    assert.throws(() => parseShard(bad), /--shard needs a value like 1\/3/);
  }
});

test("the shards lint every file exactly once, with about the same bytes each", () => {
  const files = [
    { file: "src/App.tsx", size: 900 }, { file: "src/a.ts", size: 300 }, { file: "tests/x.ts", size: 300 },
    { file: "src/b.tsx", size: 200 }, { file: "scripts/y.mjs", size: 100 }, { file: "eslint.config.mjs", size: 100 },
    { file: "src/d.ts", size: 50 },
  ];
  for (const count of [1, 2, 3, 4, 9]) {
    const parts = Array.from({ length: count }, (_, i) => shardFiles(files, { index: i + 1, count }));
    assert.deepEqual(parts.flat().sort(), files.map((f) => f.file).sort());
  }
  assert.deepEqual(shardFiles(files, { index: 1, count: 2 }), ["scripts/y.mjs", "src/App.tsx"]);
  assert.deepEqual(shardFiles(files, { index: 2, count: 2 }), ["eslint.config.mjs", "src/a.ts", "src/b.tsx", "src/d.ts", "tests/x.ts"]);
  assert.deepEqual(shardFiles([...files].reverse(), { index: 2, count: 2 }), shardFiles(files, { index: 2, count: 2 }));
});

test("a shard answers for the entries of its own files, and shard 1 for files that are gone", () => {
  const recorded = baseline({ "src/a.ts": { r1: { [A]: 1 } }, "src/b.ts": { r1: { [B]: 1 } }, "src/gone.ts": { r1: { [A]: 1 } } });
  const all = new Set(["src/a.ts", "src/b.ts"]);
  assert.deepEqual(baselineOfShard(recorded, new Set(["src/a.ts"]), all, { index: 1, count: 2 }).entries,
    { "src/a.ts": { r1: { [A]: 1 } }, "src/gone.ts": { r1: { [A]: 1 } } });
  assert.deepEqual(baselineOfShard(recorded, new Set(["src/b.ts"]), all, { index: 2, count: 2 }).entries,
    { "src/b.ts": { r1: { [B]: 1 } } });
});

test("the shard file list holds the files that the full lint finds", async () => {
  const { ESLint } = await import("eslint");
  const files = await listTargets(new ESLint({ cwd: root }));
  for (const file of ["eslint.config.mjs", "tools/lint/lint.mjs", "tools/lint/lint-tools.test.mjs"]) assert.ok(files.includes(file), file);
  assert.ok(files.some((f) => f.startsWith("src/") && f.endsWith(".tsx")));
  assert.ok(files.some((f) => f.startsWith("tests/")));
  assert.ok(files.some((f) => f.startsWith("scripts/")));
  assert.ok(!files.some((f) => f.includes("node_modules/") || f.startsWith("src-tauri/") || f.endsWith(".json")));
});

test("the shard file list matches the full lint on dotfiles, dot-folders and symlinks", async () => {
  const { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { ESLint } = await import("eslint");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "halv-lint-targets-")));
  for (const folder of ["src/.dotdir", "src/nested/.git", "src/node_modules/pkg", "outside", ".git"]) mkdirSync(join(dir, folder), { recursive: true });
  const files = ["src/a.ts", "src/.dot.ts", "src/.dotdir/b.ts", "src/nested/.git/c.ts", "src/node_modules/pkg/d.ts",
    "outside/e.ts", "outside/f.ts", ".git/g.ts", "x.config.ts", ".y.config.ts", "z.config.js"];
  for (const file of files) writeFileSync(join(dir, file), "export const a = 1;\n");
  symlinkSync(join(dir, "outside/e.ts"), join(dir, "src/link.ts"));
  symlinkSync(join(dir, "outside"), join(dir, "src/linkdir"));
  const eslint = new ESLint({ cwd: dir, overrideConfigFile: true, overrideConfig: [{ files: ["**/*.ts"] }] });
  const targets = ["src", "*.config.ts"];
  const listed = await listTargets(eslint, { cwd: dir, targets });
  const linted = (await eslint.lintFiles(targets)).map((r) => r.filePath.slice(dir.length + 1).split("\\").join("/")).sort();
  assert.deepEqual(listed, linted);
  for (const file of ["src/.dot.ts", "src/.dotdir/b.ts", "src/link.ts", ".y.config.ts"]) assert.ok(listed.includes(file), file);
});

// Lints a two-file project in its own process, like one CI run, with the options of `lint.mjs <argv>`.
// `files` limits the run to some files, like one shard.
async function lintProject(dir, argv, files = ["*.ts"]) {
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
    const results = await eslint.lintFiles(JSON.parse(process.env.FILES));
    console.log(JSON.stringify(results.flatMap((r) => r.messages.map((m) => [r.filePath.slice(dir.length + 1), m.ruleId]))));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: here, encoding: "utf8", env: { ...process.env, PROJECT: dir, ARGV: JSON.stringify(argv), FILES: JSON.stringify(files) },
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
  // A shard that holds only caller.ts still reads the new type of run.ts.
  assert.deepEqual(await lintProject(dir, ["--no-cache"], ["caller.ts"]), [["caller.ts", "@typescript-eslint/no-floating-promises"]]);
});

test("a rule with its own baseline file keeps its entries there, and the lint reads all files as one", () => {
  const stale = "halv/stale-async-result";
  const all = baseline({ "src/a.ts": { [stale]: { [A]: 2 }, r1: { [B]: 1 } }, "src/b.ts": { r1: { [A]: 1 } } });
  const files = splitBaseline(all);
  assert.deepEqual(files, {
    "baseline.json": baseline({ "src/a.ts": { r1: { [B]: 1 } }, "src/b.ts": { r1: { [A]: 1 } } }),
    "stale-async-baseline.json": baseline({ "src/a.ts": { [stale]: { [A]: 2 } } }),
  });
  assert.deepEqual(joinBaselines(files), all);
  assert.throws(() => joinBaselines({ "stale-async-baseline.json": baseline({ "src/a.ts": { r1: { [B]: 1 } } }) }),
    /holds r1, which belongs in tools\/lint\/baseline\.json/);
});

test("CI guards every baseline file against new entries", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  lint-baseline:\n"));
  for (const name of ["baseline.json", ...Object.values(RULE_BASELINES)]) {
    assert.ok(job.includes(`            tools/lint/${name}\n`), `the job checks out ${name}`);
    assert.ok(job.includes(`node base/tools/lint/baseline-guard.mjs base/tools/lint/${name} head/tools/lint/${name}\n`), `the guard reads ${name}`);
  }
});

test("CI lints every file again in all shards and keeps no lint results between runs", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  lint:\n"), workflow.indexOf("\n  lint-baseline:\n"));
  const shards = /shard: \[([\d, ]+)\]/.exec(job)?.[1].split(",").map(Number) ?? [];
  assert.deepEqual(shards, Array.from({ length: shards.length }, (_, i) => i + 1));
  assert.ok(shards.length > 1, "the matrix lists the shards 1 to n");
  assert.ok(job.includes(`run: node tools/lint/lint.mjs --no-cache --shard \${{ matrix.shard }}/${shards.length}\n`));
  assert.doesNotMatch(job, /pnpm lint\n|tools\/lint\/\.cache|actions\/cache/);
});

test("publish-release runs on direct needs alone and still requires every one to succeed", async () => {
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  publish-release:\n"));
  const header = job.slice(0, job.indexOf("\n    steps:\n"));
  const condition = /\n    if: (.+)\n/.exec(header)?.[1] ?? "";
  // Without a status function GitHub adds success(), which also fails on skipped ancestors.
  assert.match(condition, /!cancelled\(\)/);
  // contains(needs.*.result, 'skipped') is true even when every direct need succeeded.
  assert.doesNotMatch(condition, /needs\.\*/);
  assert.ok(condition.includes("github.event_name == 'repository_dispatch'"));
  const needs = header.slice(header.indexOf("needs:")).match(/^      - (\S+)$/gm).map((l) => l.slice(8));
  assert.deepEqual(needs.sort(), [
    "app-sbom", "build-artifacts", "build-intel-macos", "frontend-checks", "lint-rust", "prepare-release",
    "required-test", "smoke-signed-macos", "test", "validate-release",
  ]);
  for (const need of needs) {
    assert.ok(condition.includes(`needs.${need}.result == 'success'`), `the gate requires ${need} to succeed`);
  }
});

// Runs the jq check of the Test gate on the given results of its needs.
async function testGatePasses(event, results) {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  required-test:\n"), workflow.indexOf("\n  test:\n"));
  const step = job.split("\n      - name: ").find((step) => step.includes("jq -e"));
  const declarations = /\n        env:\n((?:          .+\n)+)/.exec(step)?.[1];
  assert.ok(declarations, "the Test gate declares its step environment");
  const program = /jq -e '\n([\s\S]+?)\n\s*' > \/dev\/null/.exec(step)?.[1];
  assert.ok(program, "the Test gate checks its needs with jq -e");
  const needs = Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }]));
  const env = { PATH: process.env.PATH };
  if (event !== undefined) env.GITHUB_EVENT_NAME = event;
  const expressions = { "${{ toJSON(needs) }}": JSON.stringify(needs), "${{ github.event_name }}": event ?? "" };
  for (const line of declarations.trim().split("\n")) {
    const [name, value] = line.trim().split(": ");
    assert.ok(Object.hasOwn(expressions, value), `unsupported gate expression: ${value}`);
    env[name] = expressions[value];
  }
  assert.ok(env.NEEDS, "the Test gate receives its needs");
  try {
    execFileSync("jq", ["-e", program], { input: env.NEEDS, env, stdio: ["pipe", "ignore", "ignore"] });
    return true;
  } catch (error) {
    if (error.status === 1 || error.status === 5) return false;
    throw error;
  }
}

const lints = ["lint", "lint-tools", "knip", "deps", "lint-baseline"];
const allPassed = Object.fromEntries(["test", "frontend-checks", "lint-rust", ...lints].map((job) => [job, "success"]));

for (const event of [undefined, ""]) {
  test(`the Test gate fails when the event name is ${event === undefined ? "missing" : "empty"}`, async () => {
    assert.equal(await testGatePasses(event, allPassed), false, "even when every job succeeds");
    assert.equal(await testGatePasses(event, { ...allPassed, lint: "skipped" }), false, "with lint skipped");
  });
}

test("the Test gate takes a skipped lint job only outside a pull request", async () => {
  for (const event of ["pull_request", "push", "repository_dispatch", "workflow_dispatch"]) {
    assert.equal(await testGatePasses(event, allPassed), true, `${event} passes when every job succeeds`);
    for (const job of lints) {
      for (const result of ["failure", "cancelled"]) {
        assert.equal(await testGatePasses(event, { ...allPassed, [job]: result }), false, `${event} fails on ${job} ${result}`);
      }
      assert.equal(await testGatePasses(event, { ...allPassed, [job]: "skipped" }), event !== "pull_request", `${event} with ${job} skipped`);
    }
    for (const job of ["test", "frontend-checks", "lint-rust"]) {
      assert.equal(await testGatePasses(event, { ...allPassed, [job]: "skipped" }), false, `${event} fails on ${job} skipped`);
    }
  }
  const missingLint = { ...allPassed };
  delete missingLint.lint;
  assert.equal(await testGatePasses("push", missingLint), false, "a need left out of the list fails the gate");
});

async function ruleMessages(code, rule) {
  const { Linter } = await import("eslint");
  const { default: tseslint } = await import("typescript-eslint");
  const { default: halvRules } = await import("./halv-rules.mjs");
  const linter = new Linter();
  const messages = linter.verify(code, [{
    files: ["**/*.js"],
    plugins: { halv: halvRules },
    rules: { [`halv/${rule}`]: "error" },
    languageOptions: { parser: tseslint.parser, sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } },
  }], "handler.js");
  return messages.map((m) => m.message);
}

const heldActivationMessages = (code) => ruleMessages(code, "held-activation-key");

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

const shortcutMessages = (code) => ruleMessages(code, "shortcut-resolver");

test("shortcut-resolver flags a key compared with a modifier", async () => {
  for (const code of [
    // The copies that review found in the composer and the terminal.
    `function onKey(event) { if (event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey) togglePlan(); }`,
    `function onKey(event) {
      if (event.type === "keydown" && event.metaKey && !event.ctrlKey && event.key.toLowerCase() === "d") {
        split(event.shiftKey ? "horizontal" : "vertical");
      }
    }`,
    `function onKey(event) { if ((event.metaKey || event.ctrlKey) && event.key === "k") open(); }`,
    `function onKey(event) { if (event.code === "KeyK" && event.altKey) open(); }`,
    `function onKey(event) { if (isTabKey(event) && event.shiftKey) back(); }`,
    `function onKey(event) { if (event.ctrlKey && ["a", "c"].includes(event.key)) return; run(event); }`,
    `const RESERVED = new Set(["a", "c"]); const reserved = (event) => event.ctrlKey && RESERVED.has(event.key);`,
    `function onKey(event) { if (event.metaKey) { if (event.key === "d") split(); } }`,
    `function onKey(event) { if (event.key === "d") { if (event.metaKey) split(); } }`,
    `function onKey(event) { if (!event.metaKey) return; if (event.key === "d") split(); }`,
    `function onKey(event) { if (event.key !== "d" || !event.metaKey) return; split(); }`,
    `function onKey(event) { if (event.key !== "d") return; if (!event.metaKey) return; split(); }`,
    `function onKey(event) { switch (event.key) { case "d": if (event.metaKey) split(); break; } }`,
    `function onKey(event) { const mod = event.metaKey || event.ctrlKey; const isK = event.key === "k"; if (mod && isK) open(); }`,
    `function onKey({ key, metaKey }) { if (metaKey && key === "d") split(); }`,
    `function onKey(event) { const { key, shiftKey } = event; if (shiftKey && key === "Tab") back(); }`,
    `function onKey(event) { if (event.shiftKey === true && event.key === "Enter") back(); }`,
    `function onKey(event) { if (event.getModifierState("Meta") && event.key === "d") split(); }`,
    `function onKey(event) { return event.metaKey ? event.key === "d" : false; }`,
    `const isSplit = (event) => event.metaKey && event.key === "d";`,
    // The copy that #461 removed from ProjectTree.tsx: one side of `||` is a chord.
    `function onKey(event) { if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) openMenu(); }`,
    `function onKey(event) { if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") { openMenu(); return; } type(event); }`,
    `function onKey(event) { if (event.key === "Enter") { if (event.metaKey || forced) send(); } }`,
    `function onKey(event) { if (event.metaKey && event.keyCode === 68) split(); }`,
    `function onKey(event) { if (event.ctrlKey && [65, 67].includes(event.keyCode)) copy(); }`,
    `function onKey(event) { if (event.shiftKey && event.key.startsWith("Arrow")) extend(); }`,
    `const hasMod = (event) => event.metaKey || event.ctrlKey; function onKey(event) { if (hasMod(event) && event.key === "k") open(); }`,
    `function onKey(event) { if (!hasMod(event)) return; if (event.key === "k") open(); } function hasMod(e) { return e.metaKey || e.ctrlKey; }`,
    `const isK = (event) => event.key === "k"; function onKey(event) { if (event.metaKey && isK(event)) open(); }`,
    `const isSplit = (event) => { const mod = event.metaKey; return mod && event.key === "d"; }; function onKey(event) { if (isSplit(event)) split(); }`,
    `function onKey(event) { if (event.metaKey) { switch (event.key) { case "d": split(); break; case "k": clear(); break; } } }`,
    `function onKey(event) { if (!event.metaKey) return; switch (event.key) { case "d": split(); } }`,
    // An event under another name.
    `function onKey(input) { if (input.metaKey && input.key === "d") split(); }`,
    `function onKey(press: React.KeyboardEvent, held) { if (held.metaKey && press.key === "d") split(); }`,
    `function onKey(event) { const native = event.nativeEvent; if (event.metaKey && native.key === "d") split(); }`,
  ]) {
    const messages = await shortcutMessages(code);
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /src\/shortcuts\.ts/, "the message names the table");
    assert.match(messages[0], /eventMatchesAction\(event, id, overrides\)/, "the message names the API to use");
  }
});

test("shortcut-resolver flags a chord written in the component", async () => {
  for (const code of [
    `if (shortcutMatchesEvent(event, "mod+d")) split();`,
    `const CHORD = "shift+tab"; function onKey(event) { if (shortcutMatchesEvent(event, CHORD)) togglePlan(); }`,
    `const digit = shortcutDigitForEvent(event, "mod+digit");`,
  ]) {
    const messages = await shortcutMessages(code);
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /eventMatchesAction\(event, id, overrides\)/);
  }
});

test("shortcut-resolver accepts the resolver and plain editing keys", async () => {
  for (const code of [
    `function onKey(event) { if (eventMatchesAction(event, "composer.toggle_plan", overrides)) togglePlan(); }`,
    `function onKey(event) { if (shortcutMatchesEvent(event, shortcutForAction(id, overrides))) run(); }`,
    `function onKey(event) { if (event.key === "Enter") submit(); }`,
    `function onKey(event) { if (event.key === "Escape") close(); if (event.key === "ArrowDown") next(); }`,
    `function onKey(event) { switch (event.key) { case "ArrowUp": previous(); break; case "ArrowDown": next(); break; } }`,
    `function onKey(event) { if (event.key === "Enter" && !event.shiftKey) send(); }`,
    `function onKey(event) { if (event.key === "Enter") { if (event.shiftKey) return; send(); } }`,
    `function onKey(event) { if (event.metaKey || event.ctrlKey || event.altKey) return; if (event.key === "ArrowUp") recall(); }`,
    `function onKey(event) { const modified = event.metaKey || event.altKey; if (event.key === "ArrowUp" && !modified) recall(); }`,
    `function onKey(event) { if (event.key === "Tab") focus(event.shiftKey ? last : first); }`,
    `function onKeyUp(event) { if (event.key === "Control" && !event.ctrlKey) commit(); }`,
    `function onClick(event) { if (event.metaKey) open(); }`,
    `function pick(entry) { return entry.key === "d" && entry.enabled; }`,
    // No side of the `||` is a chord on its own.
    `function onKey(event) { if (event.key === "ContextMenu" || event.key === "Enter") openMenu(); }`,
    `function onKey(event) { if (event.key === "ContextMenu" || eventMatchesAction(event, "project_tree.context_menu", overrides)) openMenu(); }`,
    `function onKey(event) { if (event.key === "Escape" || event.metaKey) close(); }`,
    `function onKey(event) { if (event.key !== "Tab" && !event.shiftKey) return; if (event.key === "Tab") focus(); }`,
    // The `key` or `code` of something that is not an event.
    `function onClick(event, row) { if (event.metaKey && row.key === "notes") select(row); }`,
    `function onClick(event, row) { if (event.metaKey && row.key.startsWith("shell:")) select(row); }`,
    `function onClick(event, { key }) { if (event.shiftKey && key === "notes") extend(); }`,
    `function onClick(event, error) { if (event.altKey && error.code === "messageNotFound") retry(); }`,
    `function onKey(event) { if (event.keyCode !== 229 && !event.metaKey) type(); if (event.metaKey && event.keyCode === 229) wait(); }`,
    `const hasMod = (event) => event.metaKey || event.ctrlKey; function onKey(event) { if (event.key === "ArrowUp" && !hasMod(event)) recall(); }`,
    `const again = (event) => again(event); function onKey(event) { if (again(event) && event.key === "k") open(); }`,
    `function onKey(event) { if (event.metaKey) return; switch (event.key) { case "ArrowUp": previous(); } }`,
  ]) {
    assert.deepEqual(await shortcutMessages(code), [], code);
  }
});

test("dialog-key-guard requires the dialog API even without an activation key check", async () => {
  for (const code of [
    `<div role="dialog" onKeyDown={e => { if (e.key === "Escape") close(); }} />;`,
    `const key = e => ignoreHeldActivation(e); <section role="alertdialog" onKeyDown={key} />;`,
    `<AppDialogFrame><section onKeyDown={e => close()} /></AppDialogFrame>;`,
    `function Prompt() {
      function key(e) { if (e.key === "Tab") trap(); }
      return <AppDialogFrame><div onKeyDown={key} /></AppDialogFrame>;
    }`,
    `<div role="dialog" onKeyDown={e => { const inner = () => handleDialogKey(e, close); }} />;`,
    // The command palette's shape: the backdrop has the role, the panel the keys.
    `function Palette() {
      function key(e) {
        if (e.key === "Escape") { close(); return; }
        if (e.key === "Tab") trap(e);
      }
      return <div role="dialog" aria-modal="true"><div onKeyDown={key} ref={panel} /></div>;
    }`,
    `<div role="alertdialog"><form onKeyDown={e => close()} /></div>;`,
    `<div role="dialog" onKeyDown={e => { if (e.key === "Enter") confirm(); handleDialogKey(e, close); }} />;`,
    `<div role="dialog" onKeyDown={e => { if (e.key === "Tab") handleDialogKey(e, close); else if (e.key === "Enter") confirm(); }} />;`,
    `<div role="dialog" onKeyDown={e => { handleDialogKey(e, close); if (e.key === "Enter") confirm(); }} />;`,
  ]) {
    const messages = await ruleMessages(code, "dialog-key-guard");
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /handleDialogKey\(event, onCancel\).*src\/keyboardGuards\.ts first/);
  }
});

test("dialog-key-guard accepts guarded panels and leaves nested controls alone", async () => {
  for (const code of [
    `<div role="dialog" onKeyDown={e => handleDialogKey(e, close)} />;`,
    `const key = e => handleDialogKey(e, close); <div role={"alertdialog"} onKeyDown={key} />;`,
    `<AppDialogFrame><form onKeyDown={e => handleDialogKey(e, close)} /></AppDialogFrame>;`,
    `function Prompt() {
      return <AppDialogFrame><div onKeyDown={key} /></AppDialogFrame>;
      function key(e) { if (handleDialogKey(e, close)) return; trap(e); }
    }`,
    `<AppDialogFrame><div><input onKeyDown={search} /></div></AppDialogFrame>;`,
    `<div role="dialog"><button onKeyDown={press} /></div>;`,
    `<div role="dialog"><input onKeyDown={search} /></div>;`,
    `<div role="dialog"><div onKeyDown={e => { if (handleDialogKey(e, close)) return; trap(e); }} /></div>;`,
    `<div role="dialog" onKeyDown={e => { handleDialogKey(e, close); }} />;`,
  ]) {
    assert.deepEqual(await ruleMessages(code, "dialog-key-guard"), [], code);
  }
});

test("dialog-key-guard requires the guard in a dialog's Escape listener", async () => {
  for (const code of [
    // KeyboardShortcutsPanel's shape before the guard.
    `function Panel() {
      useEffect(() => {
        function closeOnEscape(event) { if (event.key === "Escape" && idle) { event.preventDefault(); onClose(); } }
        document.addEventListener("keydown", closeOnEscape);
      });
      return <div className="backdrop"><section role="dialog" /></div>;
    }`,
    `function Panel() {
      useEffect(() => window.addEventListener("keydown", (event) => { if (event.key !== "Escape") return; onClose(); }, true));
      return <section role="dialog" />;
    }`,
    `function Panel() {
      const onKey = (event) => { switch (event.key) { case "Escape": onClose(); } };
      useEffect(() => document.addEventListener("keydown", onKey));
      return <AppDialogFrame><div /></AppDialogFrame>;
    }`,
    `function Panel() {
      const onKey = (event) => { if (event.key === "Escape") onClose(); handleDialogKey(event, onClose); };
      useEffect(() => document.addEventListener("keydown", onKey));
      return <div role="alertdialog" />;
    }`,
  ]) {
    const messages = await ruleMessages(code, "dialog-key-guard");
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /held Enter or Space.*handleDialogKey\(event, onCancel\).*src\/keyboardGuards\.ts/);
  }
});

test("dialog-key-guard accepts guarded listeners and Escape listeners outside dialogs", async () => {
  for (const code of [
    `function Panel() {
      useEffect(() => document.addEventListener("keydown", (event) => handleDialogKey(event, onClose)));
      return <section role="dialog" />;
    }`,
    `function Panel() {
      function onKey(event) { if (handleDialogKey(event, () => { if (!busy) onClose(); })) return; }
      useEffect(() => window.addEventListener("keydown", onKey));
      return <section role="dialog" />;
    }`,
    // A recorder reads every key, Escape included, but closes nothing.
    `function Panel() {
      useEffect(() => window.addEventListener("keydown", (event) => record(event), true));
      return <section role="dialog" />;
    }`,
    `function Menu() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") close(); }));
      return <div role="menu" />;
    }`,
    // A popover's listener in a component that also holds a dialog further down.
    `function Composer() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeMenus(); }));
      return <form><div><div role="dialog" /></div></form>;
    }`,
    `function Panel() {
      useEffect(() => document.addEventListener("pointerdown", (event) => { if (event.key === "Escape") close(); }));
      return <section role="dialog" />;
    }`,
  ]) {
    assert.deepEqual(await ruleMessages(code, "dialog-key-guard"), [], code);
  }
});

// The AttentionQueue popover, the project switcher and the plan popover keep
// their Escape listener outside the component that returns the dialog.
test("dialog-key-guard follows a dialog into portals, implicit returns, its parent and its file's hooks", async () => {
  for (const code of [
    `function Popover() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key !== "Escape") return; close(); }, true));
      return createPortal(<div role="dialog" />, document.body);
    }`,
    `function Popover() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") close(); }));
      return ReactDOM.createPortal(<div role="dialog" />, document.body);
    }`,
    `function Sidebar() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") setOpen(false); }));
      return <nav>{open ? <Switcher /> : null}</nav>;
    }
    function Switcher() { return <div role="dialog" />; }`,
    `const Switcher = () => <div role="dialog" />;
    function Sidebar() {
      const onEscape = (event) => { if (event.key === "Escape") setOpen(false); };
      useEffect(() => document.addEventListener("keydown", onEscape));
      return <nav><Switcher /></nav>;
    }`,
    `function useQueuePopover() {
      useEffect(() => {
        const onKeyDown = (event) => { if (event.key !== "Escape") return; event.stopPropagation(); close(true); };
        document.addEventListener("keydown", onKeyDown, true);
      });
    }
    function QueuePopover() { return createPortal(<div role="dialog" />, document.body); }`,
  ]) {
    const messages = await ruleMessages(code, "dialog-key-guard");
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /held Enter or Space.*handleDialogKey\(event, onCancel\).*src\/keyboardGuards\.ts/);
  }
});

test("dialog-key-guard leaves portals, parents and hooks without a dialog alone", async () => {
  for (const code of [
    `function Popover() {
      useEffect(() => document.addEventListener("keydown", (event) => handleDialogKey(event, close), true));
      return createPortal(<div role="dialog" />, document.body);
    }`,
    `function Tooltip() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") hide(); }));
      return createPortal(<div role="tooltip" />, document.body);
    }`,
    `function Sidebar() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") setOpen(false); }));
      return <nav><Menu /></nav>;
    }
    function Menu() { return <div role="menu" />; }`,
    `function useMenu() {
      useEffect(() => document.addEventListener("keydown", (event) => { if (event.key === "Escape") close(); }));
    }
    function Menu() { return <div role="menu" />; }`,
    `function useQueuePopover() {
      useEffect(() => document.addEventListener("keydown", (event) => handleDialogKey(event, () => close(true)), true));
    }
    const QueuePopover = () => createPortal(<div role="dialog" />, document.body);`,
  ]) {
    assert.deepEqual(await ruleMessages(code, "dialog-key-guard"), [], code);
  }
});

test("send-keeps-text reports a draft or a queue dropped by its sender", async () => {
  for (const code of [
    `async function handleSend() { setDraft(""); await sendMessage(draft); }`,
    `async function handleSend() { await sendMessage(draft); setDraft(""); }`,
    `const handleSend = () => { void ipc.chat.send(request).then(() => setDraftAttachments([])); };`,
    `function Composer() { return <form onSubmit={() => { onSteer(draft); onDraftChange(""); }} />; }`,
    `function clearLater() { clearComposerDraftLocally(key); }`,
    `const drop = () => ipc.chat.consumeConversationDraft(id);`,
    `const sendReview = async () => { await onSendReview(text); reviewCommentStore.clearSent(sent); };`,
    `async function dispatch(item) {
      replaceQueuedMessages(queue.filter((other) => other !== item));
      await sendMessageRef.current(item.content);
    }`,
    `function queueDraft() { replaceQueuedMessages([...queue, item]); setReferenceIds([]); }`,
    `async function send() {
      const receipt = holdForSend({ clear: () => setDraft("") });
      await sendMessage(draft);
      receipt.stored();
      setDraftAttachments([]);
    }`,
    `async function send() { other({ clear: () => setDraft("") }); await sendMessage(draft); }`,
  ]) {
    const messages = await ruleMessages(code, "send-keeps-text");
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /holdForSend\(\{ clear, discard, giveBack \}\).*src\/sendReceipt\.ts/);
  }
});

test("send-keeps-text accepts a receipt and a clear that is not a send", async () => {
  for (const code of [
    `async function send() {
      const receipt = holdForSend({
        clear() { setDraft(""); setDraftAttachments([]); },
        discard: () => clearComposerDraftLocally(key),
        giveBack: () => setDraft(text),
      });
      await sendMessage(text).then(receipt.stored, receipt.refused);
    }`,
    `async function send() {
      const drop = () => { void ipc.chat.consumeConversationDraft(id); };
      const receipt = holdForSend({ discard: drop });
      await sendMessage(text);
      receipt.stored();
    }`,
    `async function dispatch(item) {
      const consume = () => replaceQueuedMessages(queue.filter((other) => other !== item));
      const admission = createQueuedAdmission(state, consume);
      await sendMessageRef.current(item.content, { admission });
    }`,
    `function startNewConversation() { setDraft(""); setDraftAttachments([]); setReferenceIds([]); }`,
    `function useSession() { useEffect(() => { setDraft(""); }, [sessionId]); const send = () => sendMessage(draft); }`,
    `function handleRemoveQueued(id) { replaceQueuedMessages(queue.filter((item) => item.id !== id)); }`,
    `async function handleSend() { await sendMessage(draft); setDraft(nextDraft); }`,
    `function Panel() {
      return agents.map((agent) => <>
        <button onClick={() => setMessageDraft("")} />
        <button onClick={() => onSendMessage(agent.id)} />
      </>);
    }`,
  ]) {
    assert.deepEqual(await ruleMessages(code, "send-keeps-text"), [], code);
  }
});

const staleAsyncMessages = (code) => ruleMessages(`
  const [value, setValue] = useState(null);
  const operations = useOperationScope(owner);
  ${code}
`, "stale-async-result");

test("stale-async-result flags a state change after a wait without a check", async () => {
  for (const code of [
    `async function load() { const next = await read(); setValue(next); }`,
    `async function load() { setValue(await read()); }`,
    `const load = () => read().then((next) => { setValue(next); });`,
    `const load = () => read().then(setValue);`,
    `const load = () => read().catch(() => setValue(null));`,
    `const load = () => read().finally(() => { setValue(null); });`,
    `async function load() { try { await read(); } catch { setValue(null); } }`,
    `async function load() { try { await read(); } finally { setValue(null); } }`,
    `async function load() { for (const item of items) { setValue(item); await save(item); } }`,
    `async function load() { for await (const item of stream()) setValue(item); }`,
    `async function load() { const all = await read(); all.forEach((item) => setValue(item)); }`,
    `async function load() { if (slow) await read(); setValue(1); }`,
    `async function send() { const text = await read(); chatStore.append(id, text); }`,
    `async function send() { const text = await read(); app.chatStore.append(id, text); }`,
    `async function load() { const entry = await read(); limitStore.noteAgentStatus(entry); }`,
    `async function load() { await read(); const request = diffRailStore.beginSnapshot(key); }`,
    `async function load() { await read(); await sessionStore.connect(); }`,
    `async function load() { await read(); accountRestartStore.begin(id); }`,
  ]) {
    assert.equal((await staleAsyncMessages(code)).length, 1, code);
  }
});

test("stale-async-result does not take another check, or a check before the last wait", async () => {
  for (const code of [
    `async function load() { const next = await read(); if (!mountedRef.current) return; setValue(next); }`,
    `async function load() { const next = await read(); if (cancelled) return; setValue(next); }`,
    `async function load() { const next = await read(); if (requestRef.current !== id) return; setValue(next); }`,
    `async function load() { const next = await read(); if (!isMounted()) return; setValue(next); }`,
    `async function load() { const next = await read(); if (!screen.isMounted()) return; setValue(next); }`,
    `async function load() { const next = await read(); if (!isCurrent()) return; setValue(next); }`,
    `async function load() { const next = await read(); if (!limits.isCurrent(next)) return; setValue(next); }`,
    `async function load() {
       const operation = operations.begin("load");
       const next = await read(); if (!operation.isCurrent()) return;
       const more = await read(next); setValue(more);
     }`,
    `async function load() { const operation = operations.begin("load"); operation.isCurrent(); await read(); setValue(1); }`,
    `async function load() { const operation = operations.begin("load"); await read(); if (operation.isCurrent()) return; setValue(1); }`,
    `async function load() { const operation = operations.begin("load"); await read(); if (operation.isCurrent() || force) setValue(1); }`,
    `async function load() {
       const operation = operations.begin("load");
       try { const next = await read(); if (!operation.isCurrent()) return; setValue(next); } finally { setValue(null); }
     }`,
  ]) {
    assert.equal((await staleAsyncMessages(code)).length, 1, code);
  }
});

test("stale-async-result accepts a check after the last wait", async () => {
  for (const code of [
    `async function load() { const operation = operations.begin("load"); const next = await read(); if (!operation.isCurrent()) return; setValue(next); }`,
    `async function load() { const operation = operations.begin("load"); const next = await read(); if (operation.isCurrent()) setValue(next); }`,
    `async function load() { const operation = operations.begin("load"); const next = await read(); if (next && operation.isCurrent()) setValue(next); }`,
    `async function load() { const operation = operations.begin("load"); const next = await read(); if (!next || !operation.isCurrent()) return; setValue(next); }`,
    `async function load() { const operation = operations.begin("load"); const next = await read(); operation.isCurrent() && setValue(next); }`,
    `const load = () => { const operation = operations.begin("load"); return read().then((next) => { if (operation.isCurrent()) setValue(next); }); };`,
    `async function load() {
       const operation = operations.begin("load");
       try { const next = await read(); if (!operation.isCurrent()) return; setValue(next); }
       catch { if (!operation.isCurrent()) return; setValue(null); }
       finally { if (operation.isCurrent()) setValue(null); }
     }`,
    `async function load() {
       const operation = operations.begin("load");
       for (const item of items) { await save(item); if (!operation.isCurrent()) break; setValue(item); }
     }`,
  ]) {
    assert.deepEqual(await staleAsyncMessages(code), [], code);
  }
});

test("stale-async-result leaves code without a stale result alone", async () => {
  for (const code of [
    `async function load() { setValue(null); await read(); }`,
    `async function load() { if (cached) { setValue(cached); return; } await read(); }`,
    `async function load() { await read(); button.onclick = () => setValue(1); }`,
    `async function load() { await read(); setTitle("done"); }`,
    `async function load() { await read(); await chatStore.refresh(); }`,
    `async function load() { await read(); showNote(limitStore.noteFor(id)); }`,
    `const pick = () => items.map((item) => setValue(item));`,
  ]) {
    assert.deepEqual(await staleAsyncMessages(code), [], code);
  }
});

test("stale-async-result lets an accepted send write its result to the owner that sent it", async () => {
  const send = (target) => `async function send() {
    const operation = operations.begin("send");
    const reply = await post();
    chatStore.append(${target}, reply);
    if (operation.isCurrent()) setValue(reply);
  }`;
  assert.deepEqual(await staleAsyncMessages(send("operation.owner")), []);
  assert.equal((await staleAsyncMessages(send("owner"))).length, 1);
  assert.equal((await staleAsyncMessages(send("screen.owner"))).length, 1);
});

test("stale-async-result flags an operation that begins after a wait", async () => {
  for (const code of [
    `async function load() { const next = await read(); const operation = operations.begin("load"); if (!operation.isCurrent()) return; setValue(next); }`,
    `async function load() { const next = await read(); if (operations.begin("load").isCurrent()) setValue(next); }`,
    `async function load() { let operation = null; const next = await read(); operation = scopeRef.current.begin("load"); if (operation.isCurrent()) setValue(next); }`,
    `async function load() { const operation = operations.begin(await readKey()); if (operation.isCurrent()) setValue(1); }`,
    `const load = () => read().then((next) => { const operation = operations.begin("load"); if (operation.isCurrent()) setValue(next); });`,
    `async function load() { try { await read(); } catch { const operation = operations.begin("load"); if (operation.isCurrent()) setValue(null); } }`,
    `async function load() {
       const id = await create();
       const operation = operations.begin("load");
       const next = await read(id); if (!operation.isCurrent()) return;
       setValue(next);
     }`,
    `async function load() {
       const first = operations.begin("first");
       await create();
       const second = operations.begin("second");
       if (!first.isCurrent() || !second.isCurrent()) return;
       setValue(1);
     }`,
    `async function poll() {
       while (open) { const operation = operations.begin("poll"); const next = await read(); if (operation.isCurrent()) setValue(next); await sleep(); }
     }`,
    `async function send() { const reply = await post(); const operation = operations.begin("send"); chatStore.append(operation.owner, reply); }`,
  ]) {
    const messages = await staleAsyncMessages(code);
    assert.equal(messages.length, 1, code);
    assert.match(messages[0], /begin` starts an operation after a wait\..*above the first await/);
  }
});

test("stale-async-result accepts an operation that begins before the wait or after a check", async () => {
  for (const code of [
    `async function load() {
       const first = operations.begin("create");
       const id = await create(); if (!first.isCurrent()) return;
       const second = operations.begin("load");
       const next = await read(id); if (!second.isCurrent()) return;
       setValue(next);
     }`,
    `async function load() {
       for (const item of items) { const operation = operations.begin("load"); const next = await read(item); if (!operation.isCurrent()) return; setValue(next); }
     }`,
    `async function load() { if (cached) { await touch(); } else { const operation = operations.begin("load"); await read(); if (operation.isCurrent()) setValue(1); } }`,
    `async function load() { await read(); button.onclick = () => operations.begin("load"); }`,
    `async function resume() { await read(); const end = resumeGuard.begin(); end(); }`,
  ]) {
    assert.deepEqual(await staleAsyncMessages(code), [], code);
  }
});

test("stale-async-result names the change and teaches the fix", async () => {
  const [message] = await staleAsyncMessages(`const load = () => read().then(setValue);`);
  for (const part of ["`setValue`", "scope.begin(key)", "if (!operation.isCurrent()) return;", "mounted check is not enough", "operation.owner"]) {
    assert.ok(message.includes(part), part);
  }
});
