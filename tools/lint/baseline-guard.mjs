// Compares two lint baselines and lists every entry that the new one adds.
// CI runs the copy of this file from the base commit, so a pull request
// cannot change the check that judges it. Keep it free of dependencies.
//
//   node baseline-guard.mjs <base-baseline.json> <head-baseline.json>
//
// An entry is one violation fingerprint: file, rule and a hash of the line.
// The head baseline may drop entries or lower their count. It may not add an
// entry or raise a count, also when it drops more than it adds: a new
// violation that replaces a fixed one is still a new violation.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** @param {unknown} baseline */
function entriesOf(baseline) {
  if (baseline == null || typeof baseline !== "object" || Array.isArray(baseline)) {
    throw new Error("A lint baseline must be a JSON object.");
  }
  const { version, entries } = /** @type {{ version?: unknown, entries?: unknown }} */ (baseline);
  if (version !== 1 || entries == null || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("A lint baseline must have version 1 and an entries object.");
  }
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const [file, rules] of Object.entries(entries)) {
    if (rules == null || typeof rules !== "object" || Array.isArray(rules)) {
      throw new Error(`Lint baseline entry ${file} must map rules to fingerprints.`);
    }
    for (const [rule, hashes] of Object.entries(rules)) {
      if (hashes == null || typeof hashes !== "object" || Array.isArray(hashes)) {
        throw new Error(`Lint baseline entry ${file} ${rule} must map fingerprints to counts.`);
      }
      for (const [hash, count] of Object.entries(hashes)) {
        if (!Number.isInteger(count) || count < 1) {
          throw new Error(`Lint baseline entry ${file} ${rule} ${hash} must have a positive whole count.`);
        }
        counts.set(JSON.stringify([file, rule, hash]), count);
      }
    }
  }
  return counts;
}

/**
 * @param {unknown} base The baseline of the trusted base commit.
 * @param {unknown} head The baseline of the change.
 * @returns {{ file: string, rule: string, hash: string, base: number, head: number }[]}
 */
export function addedEntries(base, head) {
  const before = entriesOf(base);
  const added = [];
  for (const [key, count] of entriesOf(head)) {
    const previous = before.get(key) ?? 0;
    if (count > previous) {
      const [file, rule, hash] = /** @type {[string, string, string]} */ (JSON.parse(key));
      added.push({ file, rule, hash, base: previous, head: count });
    }
  }
  return added;
}

function main(argv) {
  const [basePath, headPath] = argv;
  if (!basePath || !headPath) {
    console.error("Usage: node baseline-guard.mjs <base-baseline.json> <head-baseline.json>");
    return 2;
  }
  const head = JSON.parse(readFileSync(headPath, "utf8"));
  let base;
  try {
    base = JSON.parse(readFileSync(basePath, "utf8"));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
    console.log(`The base commit has no lint baseline (${basePath}). This change creates it.`);
    entriesOf(head);
    return 0;
  }
  const added = addedEntries(base, head);
  if (added.length === 0) {
    console.log("The lint baseline adds no violation to the base commit.");
    return 0;
  }
  console.error(`The lint baseline adds ${added.length} violation(s) that the base commit does not have:`);
  for (const entry of added) {
    console.error(`  ${entry.file}  ${entry.rule}  ${entry.hash}  (base ${entry.base}, now ${entry.head})`);
  }
  console.error("Fix the new violations instead of recording them. Run `pnpm lint` to see each one with its line.");
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
