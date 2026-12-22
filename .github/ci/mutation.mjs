// Port of Canter's bounded operator pilot. Use the TypeScript AST to avoid
// changing comments, strings or type arguments.
import { createRequire } from "node:module";
const ts = createRequire(new URL("../../tools/lint/package.json", import.meta.url))("typescript");
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { hash, record } from "./records.mjs";

const file = "src/lifetimeOffer.ts";
const source = readFileSync(file, "utf8");
const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
const equivalents = new Set(readFileSync(".github/ci/equivalents.txt", "utf8")
  .split(/\r?\n/).map(line => line.split("#")[0].trim()).filter(Boolean));
const swaps = new Map([["<", "<="], ["<=", "<"], [">", ">="], [">=", ">"],
  ["===", "!=="], ["!==", "==="], ["&&", "||"], ["||", "&&"], ["true", "false"], ["false", "true"]]);
const mutants = [];
function visit(node) {
  const token = ts.isBinaryExpression(node) ? node.operatorToken :
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(node.kind) ? node : null;
  if (token && swaps.has(token.getText())) {
    const start = token.getStart();
    const { line, character } = tree.getLineAndCharacterOfPosition(start);
    const from = token.getText();
    const to = swaps.get(from);
    const operator = ["true", "false"].includes(from) ? "boolean" :
      ["===", "!=="].includes(from) ? "equality" : ["||", "&&"].includes(from) ? "logical" : "relational";
    const lines = source.split("\n");
    const text = lines[line].trim();
    const nth = lines.slice(0, line).filter(other => other.trim() === text).length;
    const offset = character - lines[line].indexOf(text);
    const mutant_id = hash([file, text, nth, offset, from + " -> " + to].join("|")).slice(0, 12);
    mutants.push({ start, to, end: token.end, row: { mutant_id, file, line: line + 1, column: character + 1, operator } });
  }
  ts.forEachChild(node, visit);
}
visit(tree);

function run(env = process.env) {
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "tests/lifetimeOffer.test.ts"],
    { env, timeout: 30000, killSignal: "SIGKILL", stdio: "ignore" });
  if (child.error?.code === "ETIMEDOUT") return "timeout";
  if (child.status === null) throw new Error("Could not run the mutation suite");
  return child.status === 0 ? "survived" : "killed";
}
function baselineCoverage() {
  const dir = mkdtempSync(join(tmpdir(), "halv-coverage-"));
  const url = pathToFileURL(realpathSync(file)).href;
  try {
    if (run({ ...process.env, NODE_V8_COVERAGE: dir }) !== "survived") {
      record([{ kind: "mutation", error: "baseline_failed" }]);
      throw new Error("Clean mutation baseline failed");
    }
    const reports = readdirSync(dir).filter(name => name.endsWith(".json"));
    if (!reports.length) {
      record([{ kind: "mutation", error: "coverage_unavailable" }]);
      throw new Error("No V8 coverage report");
    }
    return reports.flatMap(name => JSON.parse(readFileSync(join(dir, name), "utf8")).result)
      .filter(script => script.url === url)
      .map(script => script.functions.flatMap(fn => fn.ranges)
        .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Type stripping preserves offsets. The innermost V8 range overrides its parent in each process.
const coverage = baselineCoverage();
function covered(offset) {
  return coverage.some(ranges => ranges.find(r => r.startOffset <= offset && offset < r.endOffset)?.count > 0);
}

const counts = { generated: mutants.length, killed: 0, survived: 0, equivalent: 0, timeout: 0, no_coverage: 0 };
const survivors = [];
try {
  for (const { start, to, end, row } of mutants) {
    let status = "equivalent";
    if (!equivalents.has(row.mutant_id)) {
      if (covered(start)) {
        writeFileSync(file, source.slice(0, start) + to + source.slice(end));
        status = run();
      } else {
        status = "no_coverage";
      }
    }
    counts[status]++;
    if (status === "survived") survivors.push(row);
    record([{ kind: "mutant", ...row, status }]);
  }
} finally {
  writeFileSync(file, source);
}
const denominator = counts.generated - counts.equivalent;
const score = denominator ? Number((counts.killed / denominator).toFixed(4)) : null;
record([{ kind: "mutation", ...counts, score, scope: [file], survivors }]);
console.log({ ...counts, score });
