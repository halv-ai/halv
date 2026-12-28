import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { temp } from "./records.mjs";

export const expected = {
  "required-test": [1], test: [1, "test"], "frontend-checks": [1, "test"],
  "lint-rust": [1, "lint"], "lint-rust-windows": [1, "lint"], "test-windows": [2, "test"], "perf-budget": [1, "test"],
  visual: [2, "test"], "lint-tools": [1, "test", "lint"], lint: [4, "lint"],
  deps: [1, "lint"], knip: [1, "lint"], "lint-baseline": [1, "suppressions"], mutation: [1, "mutation"],
};

export function absences(lines, needs, jobs, event) {
  const missing = [];
  for (const [job, [count, ...sources]] of Object.entries(expected)) {
    if (event === "workflow_dispatch" && job !== "mutation") continue;
    if (event === "pull_request" && job === "mutation") continue;
    for (let i = 1; i <= count; i++) {
      const shard = count === 1 ? null : i;
      const report = lines.find(row => row.kind === "job" && row.job === job && row.shard === shard);
      const result = needs[job]?.result;
      const visual = job === "visual" && jobs.find(item => item.name === 'Visual (' + i + '/2)');
      function miss(source, reason) {
        missing.push({ kind: "absence", source, source_job: job, source_shard: shard, reason, job_result: result });
      }
      for (const source of ["job", ...sources]) {
        if (report && (source === "job" || report.sources[source] != null)) continue;
        if (result === "skipped") miss(source, "skipped");
        else if (visual && !visual.runner_id && !visual.steps?.length) miss(source, "runner_not_acquired");
        else if (result === "cancelled" || report?.status === "cancelled") miss(source, "cancelled");
        else if (!report) miss(source, "artifact_missing");
        else miss(source, "no_data");
      }
      // The PR suite always selects a subset, even when the restore specs run.
      if (job === "visual" && event === "pull_request" && report?.sources.test) {
        miss("visual_full_suite", "skipped_by_path_filter");
      }
    }
  }
  return missing;
}

export function summarize(lines) {
  const summary = { kind: "summary", lines: {}, jobs: {}, failure_classifications: {},
    tests: {}, tests_rerun: {}, test_classifications: {}, lints: { real: 0, synthetic: 0 },
    suppressions: { current: null, baseline: null }, absences: {} };
  const bump = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1; };
  for (const row of lines) {
    bump(summary.lines, row.kind);
    switch (row.kind) {
      case "job":
        bump(summary.jobs, row.status);
        if (row.failure_classification) bump(summary.failure_classifications, row.failure_classification);
        break;
      case "test": bump(row.attempt_in_job === 1 ? summary.tests : summary.tests_rerun, row.result); break;
      case "classification": bump(summary.test_classifications, row.classification); break;
      case "lint": bump(summary.lints, row.synthetic ? "synthetic" : "real"); break;
      case "suppressions":
        summary.suppressions.current += row.current;
        summary.suppressions.baseline += row.baseline;
        break;
      case "absence": bump(summary.absences, row.reason); break;
    }
  }
  return summary;
}

export function collectSummary(group, event) {
  const lines = [];
  const directory = temp("inputs");
  let jobs = [];
  try { jobs = JSON.parse(readFileSync(temp("jobs.json"), "utf8")).jobs; } catch { /* API unavailable */ }
  for (const name of readdirSync(directory, { recursive: true })) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(directory, name), "utf8").split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row.schema === "faberi.ci-metrics/v1" && row.run_id === Number(process.env.GITHUB_RUN_ID) &&
            Object.keys(group).every(key => row[key] === group[key])) lines.push(row);
      } catch { /* A truncated artifact must not hide missing jobs. */ }
    }
  }
  const missing = absences(lines, JSON.parse(process.env.NEEDS), jobs, event);
  const summary = summarize([...lines, ...missing]);
  console.log(JSON.stringify(summary));
  return [...missing, { ...summary, group }];
}
