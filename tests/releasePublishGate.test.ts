import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// GitHub runs a job with an `if:` that has no status function only when
// success() holds, and success() looks at every job above it, not only its
// direct needs. Release v1.6.0 stayed a draft because the lint jobs, skipped on
// a repository_dispatch, were needs of required-test, a need of
// publish-release. v1.6.1 stayed a draft too, with !cancelled() and
// !contains(needs.*.result, 'skipped') in the if and every direct need a
// success (run 50481548886). This file runs the job graph of build.yml on a
// release dispatch to keep the release path free of skipped jobs.

type Result = "success" | "failure" | "cancelled" | "skipped";

interface Job {
  condition: string;
  needs: string[];
}

interface Run {
  context: Record<string, string>;
  forced?: Record<string, Result>;
  runCancelled?: boolean;
}

const RELEASE_DISPATCH = {
  event_name: "repository_dispatch",
  actor_id: "34296734",
  repository: "halv-ai/halv",
};

function readJobs(): Map<string, Job> {
  const workflow = readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8");
  const lines = workflow.slice(workflow.indexOf("\njobs:\n") + 1).split("\n").slice(1);
  const jobs = new Map<string, Job>();
  let current: Job | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const id = /^ {2}([\w-]+):\s*$/.exec(line)?.[1];
    if (id) {
      current = { condition: "", needs: [] };
      jobs.set(id, current);
      continue;
    }
    if (!current) continue;
    const ifLine = /^ {4}if:\s*(.*)$/.exec(line);
    if (ifLine) {
      let value = ifLine[1].trim();
      if (value === ">-" || value === ">" || value === "|") {
        const parts: string[] = [];
        while (i + 1 < lines.length && /^ {6,}\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
        value = parts.join(" ");
      }
      current.condition = value.replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
      continue;
    }
    const needsLine = /^ {4}needs:\s*(.*)$/.exec(line);
    if (needsLine) {
      const inline = needsLine[1].trim();
      if (inline.startsWith("[")) {
        current.needs = inline.slice(1, -1).split(",").map((need) => need.trim()).filter(Boolean);
      } else if (inline) {
        current.needs = [inline];
      } else {
        while (i + 1 < lines.length && /^ {6}- /.test(lines[i + 1])) current.needs.push(lines[++i].trim().slice(2));
      }
    }
  }
  return jobs;
}

function tokenize(expression: string): string[] {
  const tokens: string[] = [];
  const pattern = /\s*(\(\)|&&|\|\||==|!=|[()!]|'[^']*'|[\w.-]+)/y;
  while (pattern.lastIndex < expression.length) {
    const match = pattern.exec(expression);
    if (!match) throw new Error(`Cannot read the expression at ${pattern.lastIndex}: ${expression}`);
    tokens.push(match[1]);
    if (/^\s*$/.test(expression.slice(pattern.lastIndex))) break;
  }
  return tokens;
}

// The part of the GitHub expression syntax that build.yml uses for job
// conditions: contexts, string literals, ==, !=, !, && and ||, parentheses
// and the status functions.
function evaluate(expression: string, lookup: (name: string) => string | boolean): boolean {
  const tokens = tokenize(expression);
  let at = 0;
  const truthy = (value: string | boolean) => value !== false && value !== "";
  const primary = (): string | boolean => {
    const token = tokens[at++];
    if (token === "(") {
      const value = or();
      assert.equal(tokens[at++], ")", expression);
      return value;
    }
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1);
    if (tokens[at] === "()") {
      at++;
      return lookup(`${token}()`);
    }
    return lookup(token);
  };
  const comparison = (): string | boolean => {
    const left = primary();
    const operator = tokens[at];
    if (operator !== "==" && operator !== "!=") return left;
    at++;
    const equal = String(left).toLowerCase() === String(primary()).toLowerCase();
    return operator === "==" ? equal : !equal;
  };
  const and = (): string | boolean => {
    let value = comparison();
    while (tokens[at] === "&&") {
      at++;
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = (): string | boolean => {
    let value = and();
    while (tokens[at] === "||") {
      at++;
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const value = or();
  assert.equal(at, tokens.length, `Unread tokens in: ${expression}`);
  return truthy(value);
}

function ancestors(jobs: Map<string, Job>, id: string, seen = new Set<string>()): Set<string> {
  for (const need of jobs.get(id)?.needs ?? []) {
    if (seen.has(need)) continue;
    seen.add(need);
    ancestors(jobs, need, seen);
  }
  return seen;
}

function hasStatusFunction(condition: string): boolean {
  return /\b(?:always|cancelled|success|failure)\(\)/.test(condition);
}

// Whether the job's own condition holds. With `ignoreAncestors`, success()
// and failure() look only at the direct needs, which is what a reader of the
// workflow tends to expect.
function conditionHolds(
  jobs: Map<string, Job>,
  id: string,
  results: Map<string, Result>,
  run: Run,
  ignoreAncestors = false,
): boolean {
  const job = jobs.get(id);
  assert.ok(job, `job ${id}`);
  const before = ignoreAncestors ? new Set(job.needs) : ancestors(jobs, id);
  const resultsBefore = [...before].map((need) => results.get(need));
  const expression = job.condition || "success()";
  const full = hasStatusFunction(expression) ? expression : `success() && (${expression})`;
  return evaluate(full, (name) => {
    if (name === "always()") return true;
    if (name === "cancelled()") return run.runCancelled === true;
    if (name === "success()") return resultsBefore.every((result) => result === "success") && !run.runCancelled;
    if (name === "failure()") return resultsBefore.some((result) => result === "failure");
    const context = /^github\.(\w+)$/.exec(name)?.[1];
    if (context) return run.context[context] ?? "";
    const need = /^needs\.([\w-]+)\.result$/.exec(name)?.[1];
    if (need) {
      assert.ok(job.needs.includes(need), `${id} reads needs.${need} without needing it`);
      return results.get(need) ?? "";
    }
    if (name === "true" || name === "false") return name === "true";
    throw new Error(`${id}: unknown name ${name}`);
  });
}

function simulator(jobs: Map<string, Job>, run: Run): (id: string) => Result {
  const results = new Map<string, Result>();
  const resultOf = (id: string): Result => {
    const known = results.get(id);
    if (known) return known;
    for (const need of jobs.get(id)?.needs ?? []) resultOf(need);
    const runs = conditionHolds(jobs, id, results, run);
    const result = runs ? run.forced?.[id] ?? "success" : "skipped";
    results.set(id, result);
    return result;
  };
  return resultOf;
}

function simulate(jobs: Map<string, Job>, run: Run): Map<string, Result> {
  const resultOf = simulator(jobs, run);
  return new Map([...jobs.keys()].map((id) => [id, resultOf(id)]));
}

const jobs = readJobs();
const publish = jobs.get("publish-release");

test("the graph reader finds the release jobs and their needs", () => {
  assert.ok(publish, "build.yml has a publish-release job");
  assert.ok(publish.needs.includes("smoke-signed-macos"));
  assert.ok(jobs.get("required-test")?.needs.includes("lint"));
  for (const job of jobs.values()) {
    for (const need of job.needs) assert.ok(jobs.has(need), `need ${need} is a job`);
  }
});

test("the expression reader follows GitHub for the forms build.yml uses", () => {
  const lookup = (name: string) => ({ "github.event_name": "push", "needs.a.result": "skipped" })[name] ?? "";
  assert.equal(evaluate("github.event_name == 'push'", lookup), true);
  assert.equal(evaluate("github.event_name == 'PUSH'", lookup), true);
  assert.equal(evaluate("github.event_name != 'push'", lookup), false);
  assert.equal(evaluate("!(github.event_name == 'pull_request') && needs.a.result == 'skipped'", lookup), true);
  assert.equal(evaluate("github.event_name == 'pull_request' || needs.a.result == 'success'", lookup), false);
});

test("a release dispatch with every job passing runs every job of the release path, publish included", () => {
  const results = simulate(jobs, { context: RELEASE_DISPATCH });
  for (const id of ["lint", "lint-tools", "knip", "deps", "lint-baseline"]) {
    assert.equal(results.get(id), "skipped", `${id} only runs on pull requests and pushes`);
  }
  for (const id of [
    "validate-release",
    "prepare-release",
    "app-sbom",
    "build-artifacts",
    "smoke-signed-macos",
    "test",
    "frontend-checks",
    "lint-rust",
    "required-test",
    "publish-release",
  ]) {
    assert.equal(results.get(id), "success", `${id} runs on the release dispatch`);
  }
});

test("no job has a skipped job above it on a release dispatch", () => {
  const resultOf = simulator(jobs, { context: RELEASE_DISPATCH });
  for (const [id, job] of jobs) {
    // required-test checks each need's result itself, so it runs with always()
    // and lets the lint jobs be skipped. Nothing may need it (next test).
    if (/\balways\(\)/.test(job.condition)) continue;
    const skipped = [...ancestors(jobs, id)].filter((above) => resultOf(above) === "skipped").sort();
    assert.deepEqual(
      skipped,
      [],
      `${id}: ${skipped.join(", ")} ${skipped.length === 1 ? "is" : "are"} skipped on a release dispatch and ` +
        `${skipped.length === 1 ? "sits" : "sit"} above it. Take the job that brings them in out of its needs.`,
    );
  }
});

test("no job needs a job that runs with always() over skipped needs", () => {
  const gates = [...jobs].filter(([, job]) => /\balways\(\)/.test(job.condition)).map(([id]) => id);
  assert.ok(gates.includes("required-test"));
  for (const [id, job] of jobs) {
    for (const gate of gates) assert.ok(!job.needs.includes(gate), `${id} needs ${gate}, whose needs are skipped on a dispatch`);
  }
});

test("no job condition reads needs.*", () => {
  // !cancelled() && !contains(needs.*.result, 'skipped') skipped publish-release
  // with every direct need a success (run 50481548886).
  for (const [id, job] of jobs) assert.doesNotMatch(job.condition, /needs\.\*/, id);
});

test("a direct need of the publish job that fails, is cancelled or is skipped leaves the release a draft", () => {
  assert.ok(publish);
  for (const need of publish.needs) {
    for (const result of ["failure", "cancelled", "skipped"] as const) {
      const results = simulate(jobs, { context: RELEASE_DISPATCH, forced: { [need]: result } });
      assert.equal(results.get(need), result, `${need} ends ${result}`);
      assert.equal(results.get("publish-release"), "skipped", `${need} ${result}: publish-release must not run`);
    }
  }
});

test("a release run cancelled after every need passed does not publish", () => {
  const results = simulate(jobs, { context: RELEASE_DISPATCH });
  assert.equal(conditionHolds(jobs, "publish-release", results, { context: RELEASE_DISPATCH, runCancelled: true }), false);
});

test("pull requests and pushes never publish", () => {
  for (const event_name of ["pull_request", "push"]) {
    const results = simulate(jobs, { context: { event_name, actor_id: "1", repository: "halv-ai/halv" } });
    assert.equal(results.get("required-test"), "success", `${event_name}: the Test gate runs`);
    assert.equal(results.get("publish-release"), "skipped", `${event_name}: no publish`);
  }
});
