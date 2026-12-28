import { spawn, spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { classify, clippy, playwright, record, rust, temp } from "./records.mjs";

const [, , mode, ...args] = process.argv;
const lines = text => text.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));

function nodeTests(files, attempt) {
  if (attempt === 1) {
    const script = JSON.parse(readFileSync("package.json", "utf8")).scripts[files[0]];
    const match = /^node (?:--experimental-strip-types )?--test (.+)$/.exec(script);
    if (!match) throw new Error("Expected a node --test script");
    files = match[1].replaceAll('"', "").split(" ");
    if (args[0] === "test:lint-tools") files.push(".github/ci/metrics.test.mjs", ".github/ci/release-caches.test.mjs", ".github/ci/rerun-unacquired.test.mjs", ".github/ci/visual-scope.test.mjs");
  }
  const report = temp("node-" + attempt + ".jsonl");
  const flags = files.some(file => file.endsWith(".ts")) ? ["--experimental-strip-types"] : [];
  const run = spawnSync(process.execPath, [...flags, "--test", "--test-reporter=spec",
    "--test-reporter=./.github/ci/node-reporter.mjs", "--test-reporter-destination=stdout",
    "--test-reporter-destination=" + report, ...files],
  { stdio: "inherit", env: { ...process.env, CI_ATTEMPT: String(attempt) } });
  return { code: run.status ?? 1, rows: existsSync(report) ? lines(readFileSync(report, "utf8")) : [] };
}

function browserTests(filters, attempt) {
  const report = temp("browser-" + attempt + ".json");
  const run = spawnSync("pnpm", [mode, ...filters, "--reporter=line,json"], {
    stdio: "inherit", env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
  });
  return { code: run.status ?? 1, rows: existsSync(report) ? playwright(JSON.parse(readFileSync(report, "utf8")), attempt) : [] };
}

async function cargo(options, attempt) {
  const child = spawn("cargo", options, { stdio: ["ignore", "pipe", "pipe"] });
  const chunks = [];
  const lints = [];
  child.stderr.on("data", chunk => {
    process.stderr.write(chunk);
    chunks.push(chunk);
  });
  const exit = new Promise(resolve => child.on("close", code => resolve(code ?? 1)));
  if (mode === "clippy") {
    for await (const line of createInterface({ input: child.stdout })) {
      const { reason, message } = JSON.parse(line);
      if (reason !== "compiler-message") continue;
      if (message.rendered) process.stderr.write(message.rendered);
      lints.push(...clippy(message));
    }
    record([{ kind: "source", source: "lint" }, ...lints]);
  } else {
    child.stdout.on("data", chunk => {
      process.stdout.write(chunk);
      chunks.push(chunk);
    });
  }
  const code = await exit;
  const tests = rust(Buffer.concat(chunks).toString(), attempt);
  return { code, tests, rows: tests.map(test => test.row) };
}

async function main() {
  const first = mode === "node" ? nodeTests(args, 1) :
    mode.startsWith("test:") ? browserTests(args, 1) : await cargo(args, 1);
  process.exitCode = first.code;
  record(first.rows);
  const failures = first.rows.filter(row => row.result === "fail");
  if (!first.code || !failures.length || process.env.GITHUB_EVENT_NAME === "repository_dispatch") return;
  // Keep the first exit status, even when every diagnostic rerun passes.
  let retry = [];
  if (mode === "node") {
    const files = [...new Set(failures.map(row => row.file))].filter(file => !file.startsWith("-") && existsSync(file));
    if (files.length) retry = nodeTests(files, 2).rows;
  } else if (mode.startsWith("test:")) {
    // Preserve failure evidence before Playwright clears the output directory.
    return;
  } else {
    const end = args.indexOf("--");
    const flags = end < 0 ? args : args.slice(0, end);
    const ignored = args.includes("--ignored") ? ["--ignored"] : [];
    const names = new Set(first.tests.filter(test => test.row.result === "fail").map(test => test.name));
    for (const name of names) {
      retry.push(...(await cargo([...flags, "--", "--exact", ...ignored, name], 2)).rows);
    }
  }
  record([...retry, ...classify(first.rows, retry)]);
}

if (process.env.GITHUB_EVENT_NAME === "repository_dispatch") {
  process.exitCode = spawnSync("pnpm", args, { stdio: "inherit" }).status ?? 1;
} else if (mode === "rerun") {
  const source = temp("sources.jsonl");
  const first = existsSync(source) ? lines(readFileSync(source, "utf8")).filter(row => row.kind === "test") : [];
  if (first.some(row => row.result === "fail")) {
    const report = temp("browser-2.json");
    spawnSync("pnpm", [args[0], "--last-failed", "--reporter=line,json"], {
      stdio: "inherit", env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
    });
    const retry = existsSync(report) ? playwright(JSON.parse(readFileSync(report, "utf8")), 2) : [];
    record([...retry, ...classify(first, retry)]);
  }
} else {
  await main();
}
