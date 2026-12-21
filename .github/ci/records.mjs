// Canter v1 records. Test names and diagnostics stay on the runner.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join, relative, resolve, isAbsolute } from "node:path";

export const hash = value => createHash("sha256").update(value).digest("hex");
export const temp = name => join(process.env.RUNNER_TEMP, name);
export function record(rows) {
  if (!process.env.RUNNER_TEMP) return;
  try {
    appendFileSync(temp("sources.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  } catch {
    console.warn("::warning::Could not save CI metrics");
  }
}

function pathInRepo(path) {
  const file = relative(process.env.GITHUB_WORKSPACE || process.cwd(), resolve(path)).replaceAll("\\", "/");
  return !file || isAbsolute(file) || file.startsWith("../") ? "unknown" : file;
}

export function lint(file, rule, key, line = null, column = null, severity = "error", synthetic = false) {
  file = pathInRepo(file);
  return { kind: "lint", file, rule, severity, line, column,
    fingerprint: hash(JSON.stringify([file, rule, key])), synthetic };
}

export function baselineRows({ entries }) {
  const rows = [];
  for (const [file, rules] of Object.entries(entries)) {
    for (const [rule, keys] of Object.entries(rules)) {
      for (const [key, count] of Object.entries(keys)) {
        const row = lint(file, rule, key);
        for (let i = 0; i < count; i++) rows.push(row);
      }
    }
  }
  return rows;
}

export function clippy(message) {
  if (!message.code?.code || !["warning", "error"].includes(message.level)) return [];
  return message.spans.filter(span => span.is_primary).map(span => {
    const { file_name: file, line_start: line, column_start: column } = span;
    let key = line;
    try {
      key = hash(readFileSync(file, "utf8").split("\n")[line - 1].trim()).slice(0, 16);
    } catch { /* Generated source can disappear before collection. */ }
    return lint(file, message.code.code, key, line, column, message.level);
  });
}

export function result(path, name, status, ms, attempt = 1) {
  const file = pathInRepo(path);
  return { kind: "test", test_id: hash(file + "::" + name).slice(0, 16), file,
    result: status, duration_ms: ms == null ? null : Math.round(ms), attempt_in_job: attempt };
}

export function classify(first, retry) {
  const again = new Map(retry.map(row => [row.test_id, row.result]));
  return first.filter(row => row.result === "fail").map(({ test_id, file }) => {
    const second = again.get(test_id);
    return { kind: "classification", test_id, file, classification:
      second === "pass" ? "flaky_same_env" : second === "fail" ? "consistent_fail" : "not_rerun" };
  });
}

export function playwright(report, attempt) {
  const rows = [];
  function visit(suite, titles) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        for (const run of test.results) {
          const status = run.status === "skipped" ? "skip" : run.status === test.expectedStatus ? "pass" : "fail";
          rows.push(result(join(report.config.rootDir, spec.file), [...titles, spec.title, test.projectName].join(" > "),
            status, run.duration, attempt));
        }
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...titles, child.title]);
  }
  visit(report, []);
  return rows;
}

export function rust(text, attempt) {
  let file = "src/lib.rs";
  const tests = [];
  for (const line of text.split(/\r?\n/)) {
    const target = /^\s*Running (?:unittests )?([^ ]+\.rs) \(/.exec(line);
    if (target) file = target[1];
    const match = /^test (.+) \.\.\. (ok|FAILED|ignored)(?:, .*)?$/.exec(line);
    if (!match) continue;
    const [, name, status] = match;
    tests.push({ name, row: result(file, name, { ok: "pass", FAILED: "fail", ignored: "skip" }[status], null, attempt) });
  }
  return tests;
}

export function eslintRows(results, lineHash, synthetic = false) {
  const rows = [];
  const probes = new Set();
  for (const result of results) {
    if (!result.messages.length) continue;
    const lines = (result.source ?? readFileSync(result.filePath, "utf8")).split(/\r?\n/);
    for (const message of result.messages) {
      const { line = 0, column = 0, ruleId, severity } = message;
      const row = lint(result.filePath, ruleId ?? "parse-error", lineHash(lines[line - 1] ?? ""),
        line, column, severity === 2 ? "error" : "warning", synthetic);
      if (synthetic) {
        const key = [row.fingerprint, line, column].join(":");
        if (probes.has(key)) continue;
        probes.add(key);
      }
      rows.push(row);
    }
  }
  return rows;
}
