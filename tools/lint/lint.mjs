// Runs the type-aware lint and holds it to the baselines in tools/lint.
//
//   pnpm lint                 Fails on any violation that the baseline does not hold,
//                             and on baseline entries that no longer occur.
//   pnpm lint:update          Rewrites the baseline after you fixed violations.
//                             It refuses to add entries.
//   pnpm lint:update --record Also records new violations. Use it only to turn on a rule
//                             that the code already breaks: CI still refuses any entry
//                             that the base branch does not have.
//   pnpm lint --no-cache      Lints every file again instead of reusing tools/lint/.cache.
//                             CI always does: the cache keys each file by its own content,
//                             so it keeps a result that a changed type in another file breaks.
//   pnpm lint --shard 2/3     Lints only the second of three parts of the files and holds
//                             them to their own baseline entries. CI runs the parts side by
//                             side. Each part loads the whole program, so the type-aware rules
//                             still see every file.
//
// A baseline entry is a fingerprint: the file, the rule and a hash of the trimmed
// source line. Editing a line that holds a recorded violation makes it a new
// violation, so fix it while you are there.
//
// CI refuses every entry that the base branch does not have, so a rule that the
// code already breaks starts with a baseline file of its own (RULE_BASELINES).
// Add that file to the "Lint baseline" job too, so that it can only shrink.

import { eslintRows, record as recordMetrics } from "../../.github/ci/records.mjs";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
/**
 * The baseline file of each rule that does not use baseline.json. Only a new rule
 * may get one: the guard accepts any content in a file that the base branch does
 * not have, so only the review can stop an old rule that moves to a new file.
 */
export const RULE_BASELINES = { "halv/stale-async-result": "stale-async-baseline.json" };
const BASELINE_FILES = ["baseline.json", ...Object.values(RULE_BASELINES)];
const TARGETS = ["src", "tests", "scripts", "tools/lint", "*.config.ts", "eslint.config.mjs"];

/** @param {string} line */
export function lineHash(line) {
  return createHash("sha256").update(line.trim()).digest("hex").slice(0, 16);
}

/**
 * Turns ESLint results into baseline entries and the problems no baseline may hold.
 * @param {import("eslint").ESLint.LintResult[]} results
 * @param {(filePath: string) => string} readSource
 */
export function collect(results, readSource) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  /** @type {Map<string, { file: string, rule: string, hash: string, line: number, column: number, message: string }[]>} */
  const located = new Map();
  /** @type {{ file: string, line: number, column: number, message: string }[]} */
  const unrecordable = [];
  for (const result of results) {
    if (result.messages.length === 0) continue;
    const file = relative(root, result.filePath).split(sep).join("/");
    const lines = (result.source ?? readSource(result.filePath)).split(/\r?\n/);
    for (const message of result.messages) {
      const line = message.line ?? 0;
      const column = message.column ?? 0;
      // Parse errors, inline config comments and warnings are never recorded.
      if (message.fatal || message.ruleId == null || message.severity !== 2) {
        unrecordable.push({ file, line, column, message: message.message });
        continue;
      }
      const rule = message.ruleId;
      const hash = lineHash(lines[line - 1] ?? "");
      const byRule = (entries[file] ??= {});
      const byHash = (byRule[rule] ??= {});
      byHash[hash] = (byHash[hash] ?? 0) + 1;
      const key = JSON.stringify([file, rule, hash]);
      const list = located.get(key) ?? [];
      list.push({ file, rule, hash, line, column, message: message.message });
      located.set(key, list);
    }
  }
  return { baseline: sortBaseline({ version: 1, entries }), located, unrecordable };
}

/** @param {{ version: 1, entries: Record<string, Record<string, Record<string, number>>> }} baseline */
export function sortBaseline(baseline) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  for (const file of Object.keys(baseline.entries).sort()) {
    entries[file] = {};
    for (const rule of Object.keys(baseline.entries[file]).sort()) {
      entries[file][rule] = {};
      for (const hash of Object.keys(baseline.entries[file][rule]).sort()) {
        entries[file][rule][hash] = baseline.entries[file][rule][hash];
      }
    }
  }
  return { version: 1, entries };
}

/**
 * The content of each baseline file. Every rule goes to exactly one file.
 * @param {{ version: 1, entries: Record<string, Record<string, Record<string, number>>> }} baseline
 */
export function splitBaseline(baseline) {
  return Object.fromEntries(BASELINE_FILES.map((name) => {
    /** @type {Record<string, Record<string, Record<string, number>>>} */
    const entries = {};
    for (const [file, rules] of Object.entries(baseline.entries)) {
      const own = Object.entries(rules).filter(([rule]) => (RULE_BASELINES[rule] ?? "baseline.json") === name);
      if (own.length > 0) entries[file] = Object.fromEntries(own);
    }
    return [name, sortBaseline({ version: 1, entries })];
  }));
}

/**
 * One baseline with the entries of all files. An entry in the wrong file is an
 * error, because the guard of another file would accept it.
 * @param {Record<string, { version: 1, entries: Record<string, Record<string, Record<string, number>>> }>} files
 */
export function joinBaselines(files) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  for (const [name, baseline] of Object.entries(files)) {
    for (const [file, rules] of Object.entries(baseline.entries)) {
      for (const [rule, hashes] of Object.entries(rules)) {
        const owner = RULE_BASELINES[rule] ?? "baseline.json";
        if (owner !== name) throw new Error(`tools/lint/${name} holds ${rule}, which belongs in tools/lint/${owner}.`);
        (entries[file] ??= {})[rule] = hashes;
      }
    }
  }
  return sortBaseline({ version: 1, entries });
}

/**
 * @param {{ entries: Record<string, Record<string, Record<string, number>>> }} recorded
 * @param {{ entries: Record<string, Record<string, Record<string, number>>> }} current
 */
export function diffBaselines(recorded, current) {
  /** @type {{ file: string, rule: string, hash: string, recorded: number, current: number }[]} */
  const added = [];
  /** @type {{ file: string, rule: string, hash: string, recorded: number, current: number }[]} */
  const fixed = [];
  const count = (b, file, rule, hash) => b.entries[file]?.[rule]?.[hash] ?? 0;
  const keys = new Set();
  for (const b of [recorded, current]) {
    for (const [file, rules] of Object.entries(b.entries)) {
      for (const [rule, hashes] of Object.entries(rules)) {
        for (const hash of Object.keys(hashes)) keys.add(JSON.stringify([file, rule, hash]));
      }
    }
  }
  for (const key of [...keys].sort()) {
    const [file, rule, hash] = JSON.parse(key);
    const before = count(recorded, file, rule, hash);
    const now = count(current, file, rule, hash);
    if (now > before) added.push({ file, rule, hash, recorded: before, current: now });
    if (now < before) fixed.push({ file, rule, hash, recorded: before, current: now });
  }
  return { added, fixed };
}

/**
 * Reads `--shard i/n` or `--shard=i/n`.
 * @param {string[]} argv
 * @returns {{ index: number, count: number } | null}
 */
export function parseShard(argv) {
  const at = argv.findIndex((a) => a === "--shard" || a.startsWith("--shard="));
  if (at === -1) return null;
  const value = argv[at] === "--shard" ? argv[at + 1] : argv[at].slice("--shard=".length);
  const match = /^(\d+)\/(\d+)$/.exec(value ?? "");
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || count < 1 || index < 1 || index > count) {
    throw new Error(`--shard needs a value like 1/3, not ${JSON.stringify(value)}.`);
  }
  return { index, count };
}

/**
 * The files of one shard. Every file goes to exactly one shard. The largest files
 * go first, each to the shard with the fewest bytes so far, so the shards take
 * about the same time. Ties go by path, so every shard computes the same split.
 * @param {{ file: string, size: number }[]} files
 * @param {{ index: number, count: number }} shard
 */
export function shardFiles(files, shard) {
  const sizes = Array.from({ length: shard.count }, () => 0);
  /** @type {string[]} */
  const mine = [];
  const order = [...files].sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const { file, size } of order) {
    let target = 0;
    for (let i = 1; i < sizes.length; i++) if (sizes[i] < sizes[target]) target = i;
    sizes[target] += size;
    if (target === shard.index - 1) mine.push(file);
  }
  return mine.sort();
}

/**
 * The baseline entries that one shard answers for: the entries of its own files.
 * Shard 1 also answers for the entries of files that the lint no longer finds.
 * @param {{ version: 1, entries: Record<string, Record<string, Record<string, number>>> }} recorded
 * @param {Set<string>} mine
 * @param {Set<string>} all
 * @param {{ index: number, count: number }} shard
 */
export function baselineOfShard(recorded, mine, all, shard) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  for (const [file, rules] of Object.entries(recorded.entries)) {
    if (mine.has(file) || (shard.index === 1 && !all.has(file))) entries[file] = rules;
  }
  return { version: 1, entries };
}

/**
 * The files that `eslint.lintFiles(targets)` lints, relative to `cwd`, sorted.
 * It walks the tree the way ESLint does: dotfiles and dot-folders count, a symlink to a file
 * counts under its own path, a symlinked folder is not entered, and only `node_modules` and
 * the top-level `.git` are skipped before the ignore patterns of the config apply.
 * @param {import("eslint").ESLint} eslint
 * @param {{ cwd?: string, targets?: string[] }} [options]
 */
export async function listTargets(eslint, { cwd = root, targets = TARGETS } = {}) {
  /** @type {string[]} */
  const candidates = [];
  const walk = (/** @type {string} */ dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || (entry.name === ".git" && dir === cwd)) continue;
        walk(path);
      } else if (entry.isFile() || (entry.isSymbolicLink() && statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true)) {
        // A broken link stays in the list, so its shard fails as the full run does.
        candidates.push(path);
      }
    }
  };
  for (const target of targets) {
    const path = join(cwd, target);
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats?.isDirectory()) walk(path);
    else if (stats) candidates.push(path);
    else {
      const name = new RegExp(`^${target.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
      for (const entry of readdirSync(cwd, { withFileTypes: true })) {
        if (!entry.isDirectory() && name.test(entry.name)) candidates.push(join(cwd, entry.name));
      }
    }
  }
  /** @type {Set<string>} */
  const found = new Set();
  for (const path of candidates) {
    if (await eslint.isPathIgnored(path)) continue;
    if ((await eslint.calculateConfigForFile(path)) === undefined) continue;
    found.add(relative(cwd, path).split(sep).join("/"));
  }
  return [...found].sort();
}

/**
 * The ESLint options of a run.
 * @param {string[]} argv
 * @returns {import("eslint").ESLint.Options}
 */
export function eslintOptions(argv) {
  return {
    cwd: root,
    cache: !argv.includes("--no-cache"),
    cacheLocation: join(here, ".cache", "eslint"),
    cacheStrategy: "content",
    errorOnUnmatchedPattern: true,
  };
}

async function main(argv) {
  const record = argv.includes("--record");
  const update = record || argv.includes("--update");
  const shard = parseShard(argv);
  if (shard && update) {
    console.error("--shard cannot update the baseline. Run the update on all files.");
    return 1;
  }
  const options = eslintOptions(argv);
  const useCache = options.cache === true;
  const { ESLint } = await import("eslint");
  const eslint = new ESLint(options);
  const started = Date.now();
  let recorded = joinBaselines(Object.fromEntries(
    BASELINE_FILES.map((name) => [name, JSON.parse(readFileSync(join(here, name), "utf8"))]),
  ));
  let results;
  if (shard) {
    const all = await listTargets(eslint);
    const mine = shardFiles(all.map((file) => ({ file, size: statSync(join(root, file)).size })), shard);
    results = await eslint.lintFiles(mine.map((file) => join(root, file)));
    recorded = baselineOfShard(recorded, new Set(mine), new Set(all), shard);
    console.log(`Shard ${shard.index}/${shard.count}: ${mine.length} of ${all.length} files.`);
  } else {
    results = await eslint.lintFiles(TARGETS);
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const { baseline, located, unrecordable } = collect(results, (path) => readFileSync(path, "utf8"));
  if (process.env.CI_METRICS_LINT) recordMetrics([{ kind: "source", source: "lint" }, ...eslintRows(results, lineHash)]);
  const { added, fixed } = diffBaselines(recorded, baseline);
  console.log(`Linted ${results.length} files in ${seconds} s${useCache ? " (with cache)" : ""}.`);

  let failed = false;
  if (unrecordable.length > 0) {
    failed = true;
    console.error(`\n${unrecordable.length} problem(s) that the baseline cannot hold:`);
    for (const p of unrecordable) console.error(`  ${p.file}:${p.line}:${p.column}  ${p.message}`);
  }
  if (added.length > 0 && !record) {
    failed = true;
    console.error(`\n${added.reduce((n, a) => n + a.current - a.recorded, 0)} new violation(s):`);
    for (const a of added) {
      for (const p of located.get(JSON.stringify([a.file, a.rule, a.hash])) ?? []) {
        console.error(`  ${p.file}:${p.line}:${p.column}  ${p.rule}  ${p.message}`);
      }
    }
    console.error("\nFix them. The baseline only records violations that existed when a rule was turned on.");
  }
  if (update) {
    if (failed) {
      console.error("\nThe baseline was not updated.");
      return 1;
    }
    for (const [name, content] of Object.entries(splitBaseline(baseline))) {
      writeFileSync(join(here, name), `${JSON.stringify(content, null, 2)}\n`);
    }
    console.log(`Updated ${BASELINE_FILES.map((name) => `tools/lint/${name}`).join(" and ")}: ${fixed.length} entr${fixed.length === 1 ? "y" : "ies"} removed, ${record ? added.length : 0} recorded.`);
    return 0;
  }
  if (fixed.length > 0) {
    failed = true;
    console.error(`\n${fixed.length} baseline entr${fixed.length === 1 ? "y no longer occurs" : "ies no longer occur"}. Run \`pnpm lint:update\` to drop ${fixed.length === 1 ? "it" : "them"}:`);
    for (const f of fixed) console.error(`  ${f.file}  ${f.rule}  ${f.hash}  (recorded ${f.recorded}, now ${f.current})`);
  }
  if (!failed) console.log("No violation outside the baseline.");
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(error); process.exitCode = 2; },
  );
}
