// Runs knip and holds its findings to tools/lint/knip-baseline.json.
// knip finds files, exports, types and dependencies that nothing uses.
//
//   pnpm knip                 Fails on any finding that the baseline does not hold,
//                             and on baseline entries that no longer occur.
//   pnpm knip:update          Rewrites the baseline after you removed unused code.
//                             It refuses to add entries.
//
// A baseline entry is the file, the kind of finding (for example knip/exports) and
// the name that knip reports. The lint baseline guard also judges this baseline in CI,
// so a pull request cannot add an entry.

import { baselineRows, record } from "../../.github/ci/records.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { diffBaselines, sortBaseline } from "./lint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
export const KNIP_BASELINE_PATH = join(here, "knip-baseline.json");

/**
 * Turns the JSON report of knip into baseline entries.
 * @param {{ issues: Record<string, unknown>[] }} report
 */
export function knipEntries(report) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  for (const issue of report.issues) {
    const file = /** @type {string} */ (issue.file);
    for (const [kind, items] of Object.entries(issue)) {
      if (kind === "file" || kind === "owners" || !Array.isArray(items)) continue;
      for (const item of items) {
        // A duplicate is a group of exports with the same value.
        const name = Array.isArray(item)
          ? item.map((part) => /** @type {{ name: string }} */ (part).name).sort().join(" = ")
          : /** @type {{ name: string }} */ (item).name;
        const byKind = ((entries[file] ??= {})[`knip/${kind}`] ??= {});
        byKind[name] = (byKind[name] ?? 0) + 1;
      }
    }
  }
  return sortBaseline({ version: 1, entries });
}

function runKnip() {
  const bin = join(here, "node_modules", "knip", "bin", "knip.js");
  const run = spawnSync(process.execPath, [bin, "--config", join(here, "knip.json"), "--reporter", "json", "--no-progress"], {
    cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  // knip exits with 1 when it finds something. Any other failure stops the check.
  if (run.status !== 0 && run.status !== 1) {
    throw new Error(`knip failed with exit code ${run.status}:\n${run.stderr}`);
  }
  return JSON.parse(run.stdout);
}

function main(argv) {
  const update = argv.includes("--update");
  const current = knipEntries(runKnip());
  const recorded = JSON.parse(readFileSync(KNIP_BASELINE_PATH, "utf8"));
  if (process.env.CI_METRICS_LINT) record([{ kind: "source", source: "lint" }, ...baselineRows(current)]);
  const { added, fixed } = diffBaselines(recorded, current);
  if (added.length > 0) {
    console.error(`${added.length} new knip finding(s):`);
    for (const a of added) console.error(`  ${a.file}  ${a.rule}  ${a.hash}`);
    console.error("\nRemove the unused code, or use it. The baseline only records findings that existed when knip was turned on.");
    if (update) console.error("\nThe baseline was not updated.");
    return 1;
  }
  if (update) {
    writeFileSync(KNIP_BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Updated tools/lint/knip-baseline.json: ${fixed.length} entr${fixed.length === 1 ? "y" : "ies"} removed.`);
    return 0;
  }
  if (fixed.length > 0) {
    console.error(`${fixed.length} knip baseline entr${fixed.length === 1 ? "y no longer occurs" : "ies no longer occur"}. Run \`pnpm knip:update\` to drop ${fixed.length === 1 ? "it" : "them"}:`);
    for (const f of fixed) console.error(`  ${f.file}  ${f.rule}  ${f.hash}`);
    return 1;
  }
  console.log("No knip finding outside the baseline.");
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
