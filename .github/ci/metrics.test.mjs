import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { lineHash } from "../../tools/lint/lint.mjs";
import { classify, clippy, eslintRows, playwright, record, result, rust } from "./records.mjs";
import { absences, summarize } from "./summary.mjs";

test("a real ESLint probe is synthetic and deduplicates the same finding", () => {
  const { Linter } = createRequire(new URL("../../tools/lint/package.json", import.meta.url))("eslint");
  const source = "debugger;";
  const messages = new Linter().verify(source, [{ rules: { "no-debugger": "error" } }]);
  const probe = { filePath: ".github/ci/metrics.test.mjs", source, messages };
  const rows = eslintRows([probe, probe], lineHash, true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].synthetic, true);
  assert.equal(rows[0].rule, "no-debugger");
  assert.equal(rows[0].fingerprint, eslintRows([{ ...probe, source: "\n" + source,
    messages: messages.map(m => ({ ...m, line: 2 })) }], lineHash)[0].fingerprint);
  if (process.env.GITHUB_JOB === "lint-tools") record(rows);
});

test("clippy JSON drops messages, rendered code and secondary spans", () => {
  const rows = clippy({ code: { code: "clippy::needless_return" }, level: "error",
    message: "private", rendered: "private", spans: [{ is_primary: true, file_name: "src/lib.rs",
      line_start: 5, column_start: 2, text: ["private"] }, { is_primary: false }] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].column, 2);
  assert.ok(!JSON.stringify(rows).includes("private"));
});

test("libtest and Playwright keep only file, identity, duration and outcome", () => {
  const tests = rust(" Running unittests src/lib.rs (target/bin)\ntest private ... FAILED\ntest other ... ignored, slow\n", 1);
  assert.deepEqual(tests.map(t => t.row.result), ["fail", "skip"]);
  const [row] = playwright({ config: { rootDir: "tests/visual" }, suites: [{ title: "group",
    specs: [{ title: "private", file: "a.ts", tests: [{ expectedStatus: "passed",
      results: [{ status: "passed", duration: 42 }] }] }] }] }, 1);
  assert.equal(row.duration_ms, 42);
  assert.ok(!JSON.stringify([row, tests[0].row]).includes("private"));
});

test("only first failures classify and reruns stay separate", () => {
  const first = ["a", "b", "c"].map(name => result("a.ts", name, "fail", 5));
  const retry = [result("a.ts", "a", "pass", 6, 2), result("a.ts", "b", "fail", 7, 2)];
  const classes = classify(first, retry);
  assert.deepEqual(classes.map(c => c.classification), ["flaky_same_env", "consistent_fail", "not_rerun"]);
  assert.deepEqual(summarize([...first, ...retry, ...classes]).tests, { fail: 3 });
});

test("an unassigned Mac, a filtered suite and a cancelled job are distinct", () => {
  const rows = absences([{ kind: "job", job: "visual", shard: 1, sources: { test: 1 } }],
    { test: { result: "cancelled" } }, [{ name: "Visual (2/2)", runner_id: null }], "pull_request");
  for (const reason of ["runner_not_acquired", "cancelled", "skipped_by_path_filter", "artifact_missing"]) {
    assert.ok(rows.some(row => row.reason === reason));
  }
});

test("a setup failure without a failed test is infrastructure", async t => {
  const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "collector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = readFileSync(".github/workflows/build.yml", "utf8");
  const script = workflow.split("node --input-type=module <<'JS'\n")[1].split("\n          JS")[0];
  const event = join(dir, "event.json");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 9, head: { sha: "branch" }, base: { sha: "main" } } }));
  execFileSync(process.execPath, ["--input-type=module"], { input: script,
    env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_EVENT_PATH: event, GITHUB_JOB: "test", STATUS: "failure" } });
  const row = JSON.parse(readFileSync(join(dir, "metrics.jsonl"), "utf8"));
  assert.equal(row.failure_classification, "infra");
  assert.equal(row.sha, "branch");
  assert.equal(row.base_sha, "main");
});

test("probe a single transient failure", () => {
  assert.equal(process.env.CI_ATTEMPT, "2");
});
test("probe a persistent failure", () => {
  assert.fail("Diagnostic probe only");
});
