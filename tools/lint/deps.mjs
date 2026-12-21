// Runs the import rules of tools/lint/dependency-cruiser.mjs and holds the
// violations to tools/lint/deps-baseline.json. The rules forbid import cycles
// and imports across the folder boundaries of the frontend.
//
//   pnpm deps                 Fails on any violation that the baseline does not hold,
//                             and on baseline entries that no longer occur.
//   pnpm deps:update          Rewrites the baseline after you fixed violations.
//                             It refuses to add entries.
//
// A baseline entry is the importing file, the rule and the imported module. For a
// cycle, the entry is each import that is part of the cycle, so the entry does not
// change when another import changes the path that the report shows. The lint
// baseline guard also judges this baseline in CI, so a pull request cannot add an entry.

import { baselineRows, record } from "../../.github/ci/records.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { diffBaselines, sortBaseline } from "./lint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
export const DEPS_BASELINE_PATH = join(here, "deps-baseline.json");
const TARGETS = ["src", "tests", "scripts"];

/**
 * The name of an imported module: the package for node_modules, else the path.
 * @param {string} resolved
 */
export function moduleName(resolved) {
  const at = resolved.lastIndexOf("node_modules/");
  if (at === -1) return resolved;
  const parts = resolved.slice(at + "node_modules/".length).split("/");
  return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

/**
 * Turns the JSON report of dependency-cruiser into baseline entries.
 * The report lists each cycle once, from a module that depends on the start of the
 * walk. So the cycle entries come from the modules: one entry for every import
 * that is part of a cycle.
 * @param {{
 *   modules: { source: string, dependencies: { resolved: string, circular?: boolean }[] }[],
 *   summary: { violations: { from: string, to: string, rule: { name: string } }[] },
 * }} report
 */
export function depsEntries(report) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  const add = (/** @type {string} */ from, /** @type {string} */ rule, /** @type {string} */ to) => {
    const byRule = ((entries[from] ??= {})[`deps/${rule}`] ??= {});
    byRule[to] = (byRule[to] ?? 0) + 1;
  };
  for (const module of report.modules) {
    for (const dependency of module.dependencies) {
      if (dependency.circular === true) add(module.source, "no-cycle", moduleName(dependency.resolved));
    }
  }
  for (const violation of report.summary.violations) {
    if (violation.rule.name !== "no-cycle") add(violation.from, violation.rule.name, moduleName(violation.to));
  }
  return sortBaseline({ version: 1, entries });
}

function runCruiser() {
  const bin = join(here, "node_modules", "dependency-cruiser", "bin", "dependency-cruiser.mjs");
  const run = spawnSync(process.execPath, [bin, "--config", join(here, "dependency-cruiser.mjs"), "--output-type", "json", ...TARGETS], {
    cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
  });
  // dependency-cruiser exits with the number of errors it found.
  const report = run.stdout ? JSON.parse(run.stdout) : null;
  if (report?.summary == null) throw new Error(`dependency-cruiser failed with exit code ${run.status}:\n${run.stderr}`);
  return report;
}

function main(argv) {
  const update = argv.includes("--update");
  const report = runCruiser();
  const current = depsEntries(report);
  const recorded = JSON.parse(readFileSync(DEPS_BASELINE_PATH, "utf8"));
  if (process.env.CI_METRICS_LINT) record([{ kind: "source", source: "lint" }, ...baselineRows(current)]);
  const { added, fixed } = diffBaselines(recorded, current);
  console.log(`Checked the imports of ${report.summary.totalCruised} modules.`);
  if (added.length > 0) {
    console.error(`${added.length} new import violation(s):`);
    for (const a of added) console.error(`  ${a.file}  ${a.rule}  ${a.hash}`);
    console.error("\nFix them. tools/lint/dependency-cruiser.mjs tells why each rule exists.");
    if (update) console.error("\nThe baseline was not updated.");
    return 1;
  }
  if (update) {
    writeFileSync(DEPS_BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Updated tools/lint/deps-baseline.json: ${fixed.length} entr${fixed.length === 1 ? "y" : "ies"} removed.`);
    return 0;
  }
  if (fixed.length > 0) {
    console.error(`${fixed.length} import baseline entr${fixed.length === 1 ? "y no longer occurs" : "ies no longer occur"}. Run \`pnpm deps:update\` to drop ${fixed.length === 1 ? "it" : "them"}:`);
    for (const f of fixed) console.error(`  ${f.file}  ${f.rule}  ${f.hash}`);
    return 1;
  }
  console.log("No import violation outside the baseline.");
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error);
    process.exitCode = 2;
  }
}
