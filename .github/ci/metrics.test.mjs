import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { lineHash } from "../../tools/lint/lint.mjs";
import { baselineRows, classify, clippy, eslintRows, playwright, record, result, rust } from "./records.mjs";
import { absences, expected, summarize } from "./summary.mjs";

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
  if (process.env.GITHUB_JOB === "lint-tools" && process.env.CI_ATTEMPT !== "2") record(rows);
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

test("a failed Rust test runs again with the same Cargo arguments", t => {
  const dir = mkdtempSync(join(tmpdir(), "halv-cargo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(join(dir, "cargo"), '#!/bin/sh\necho "$*" >> "$CARGO_CALLS"\necho "test a::live_b ... FAILED"\nexit 101\n', { mode: 0o755 });
  const calls = args => {
    writeFileSync(log, "");
    const run = spawnSync(process.execPath, [".github/ci/run.mjs", "rust", ...args], { encoding: "utf8",
      env: { ...process.env, PATH: dir + ":" + process.env.PATH, CARGO_CALLS: log, RUNNER_TEMP: dir, GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(run.status, 101, run.stderr);
    return readFileSync(log, "utf8").trim().split("\n");
  };
  assert.deepEqual(calls(["test"]), ["test", "test -- --exact a::live_b"]);
  assert.deepEqual(calls(["test", "--lib", "--", "--skip", "c"]), ["test --lib -- --skip c", "test --lib -- --exact a::live_b"]);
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

test("a Visual job that the pull request does not need is skipped, not without a runner", () => {
  const rows = absences([], { visual: { result: "skipped" } }, [{ name: "Visual (1/2)", runner_id: null }], "pull_request")
    .filter(row => row.source_job === "visual");
  assert.deepEqual(rows.map(row => [row.source, row.source_shard, row.reason]),
    [["job", 1, "skipped"], ["test", 1, "skipped"], ["job", 2, "skipped"], ["test", 2, "skipped"]]);
});

test("every job that collects metrics is in the needs of ci-metrics and in the summary", () => {
  const jobs = readFileSync(".github/workflows/build.yml", "utf8").split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:\n)/m);
  const name = job => /^ {2}([\w-]+):/.exec(job)?.[1];
  const needs = /^ {4}needs: \[(.+)\]$/m.exec(jobs.find(job => name(job) === "ci-metrics"))[1].split(", ");
  const collecting = jobs.filter(job => /^ {6}- [&*]collect\b/m.test(job)).map(name).filter(job => job !== "ci-metrics");
  assert.deepEqual(needs.toSorted(), Object.keys(expected).sort(), "needs of ci-metrics and expected in summary.mjs");
  assert.deepEqual(collecting.sort(), Object.keys(expected).sort(), "jobs with the collect step and expected in summary.mjs");
});

function collect(t, snapshots, status = "failure", sources = []) {
  const dir = mkdtempSync(join(tmpdir(), "collector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = readFileSync(".github/workflows/build.yml", "utf8");
  const script = workflow.split("node --input-type=module <<'JS'\n")[1].split("\n          JS")[0];
  const event = join(dir, "event.json");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 9, head: { sha: "branch" }, base: { sha: "main" } } }));
  writeFileSync(join(dir, "sources.jsonl"), sources.map(row => JSON.stringify(row)).join("\n"));
  const fixture = `
    const snapshots = ${JSON.stringify(snapshots)};
    globalThis.setTimeout = callback => callback();
    globalThis.fetch = async () => {
      const steps = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
      return Response.json({ jobs: steps ? [{ runner_name: 'runner', status: 'in_progress', steps }] : [] });
    };`;
  execFileSync(process.execPath, ["--input-type=module"], { input: fixture + script, timeout: 5000,
    env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_EVENT_PATH: event, GITHUB_JOB: "test",
      STATUS: status, RUNNER_NAME: "runner", GITHUB_API_URL: "https://example.com" } });
  return readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

const building = { number: 1, name: "Build frontend", status: "in_progress", started_at: "2026-12-01T00:00:00Z" };
const collector = { number: 2, name: "Collect CI metrics", status: "in_progress" };
const built = { ...building, status: "completed", conclusion: "success", completed_at: "2026-12-01T00:00:07Z" };

test("a setup failure without a failed test is infrastructure", t => {
  const [row] = collect(t, []);
  assert.equal(row.failure_classification, "infra");
  assert.equal(row.sha, "branch");
  assert.equal(row.base_sha, "main");
});

test("the collector waits for the final step when the jobs API lags", t => {
  const [row] = collect(t, [[building], [built, collector]], "success");
  assert.deepEqual(row.steps, [{ number: 1, name: built.name, outcome: "success", duration_ms: 7000 }]);
  assert.equal(row.steps_source, "api");
  assert.deepEqual(row.source_errors, []);
});

test("a delayed final failure identifies the failed check", t => {
  const [row] = collect(t, [[building, collector], [{ ...built, conclusion: "failure" }, collector]]);
  assert.equal(row.failed_step, built.name);
  assert.equal(row.failure_classification, "check_fail");
});

test("the collector flags an incomplete snapshot after bounded retries", t => {
  const [row] = collect(t, [[building]]);
  assert.equal(row.steps_source, "incomplete");
  assert.ok(row.source_errors.includes("steps"));
});

test("mutation coverage distinguishes sites on the same line and keeps uncovered sites in the score", t => {
  const dir = mkdtempSync(join(tmpdir(), "mutants-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ["src", "tests", ".github/ci"]) mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, ".github/ci/equivalents.txt"), "");
  const source = "export function positive(n: number) { return n > 0 ? true : false; }";
  const target = join(dir, "src/lifetimeOffer.ts");
  writeFileSync(target, source);
  writeFileSync(join(dir, "tests/lifetimeOffer.test.ts"), `
    import assert from 'node:assert/strict';
    import { positive } from '../src/lifetimeOffer.ts';
    assert.equal(positive(1), true);`);
  execFileSync(process.execPath, [join(process.cwd(), ".github/ci/mutation.mjs")], {
    cwd: dir, env: { PATH: process.env.PATH, RUNNER_TEMP: dir },
  });
  assert.equal(readFileSync(target, "utf8"), source);
  const rows = readFileSync(join(dir, "sources.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const summary = rows.pop();
  assert.deepEqual(rows.map(row => row.status), ["survived", "killed", "no_coverage"]);
  assert.equal(summary.no_coverage, 1);
  assert.equal(summary.score, 0.3333);
  assert.deepEqual(summary.survivors.map(row => row.mutant_id), [rows[0].mutant_id]);
});

test("real findings keep repeated baseline keys and ESLint columns", () => {
  const messages = [3, 7, 7].map(column => ({ ruleId: "rule", line: 1, column, severity: 2 }));
  const rows = eslintRows([{ filePath: "a.ts", source: "a(); a();", messages }], lineHash);
  assert.deepEqual(rows.map(row => row.column), [3, 7, 7]);
  assert.equal(new Set(rows.map(row => row.fingerprint)).size, 1);
  assert.equal(baselineRows({ entries: { "a.ts": { rule: { key: 2 } } } }).length, 2);
});

test("source rows cannot replace the envelope or add diagnostics", t => {
  const rows = collect(t, [[built, collector]], "success", [
    { ...result("a.ts", "case", "pass", 2), sha: "wrong", job: "wrong", message: "private" },
    { kind: "mutation", scope: ["a.ts"], survivors: [{ line: 7, code: "private" }] },
    { kind: "job", status: "failure" },
  ]);
  assert.deepEqual(rows.map(row => row.kind), ["test", "mutation", "job"]);
  assert.ok(rows.every(row => row.sha === "branch" && row.job === "test"));
  assert.deepEqual(rows[1].survivors, [{ line: 7 }]);
  assert.ok(!JSON.stringify(rows).includes("private"));
});
