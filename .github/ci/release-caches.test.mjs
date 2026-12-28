import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { oldRustCaches, report, RUST_CACHES } from "./prune-caches.mjs";

const WORKFLOWS = ".github/workflows";
const read = name => readFileSync(join(WORKFLOWS, name), "utf8");
const build = read("build.yml");
const caller = read("release-caches.yml");
const freezer = read("freeze-runtime.yml");
const withoutComments = text => text.replace(/^ *#.*\n/gm, "");
const section = (text, name) => withoutComments(text).split(new RegExp(`^${name}:\\n`, "m"))[1].split(/^\S/m)[0];
const jobs = text => new Map(section(text, "jobs").split(/^(?= {2}[\w-]+:\n)/m).filter(job => job.trim())
  .map(job => [/^ {2}([\w-]+):/.exec(job)[1], job]));

// Keys, dates and sizes like those of halv-ai/halv on 2026-12-27.
let id = 0;
const cache = (key, created_at, megabytes, ref = "refs/heads/main") =>
  ({ id: ++id, key, ref, created_at, size_in_bytes: megabytes * 1e6 });
const TEST = "v1-rust-ubuntu-22.04-test-Linux-x64";
const LINT = "v1-rust-ubuntu-22.04-lint-rust-Linux-x64";
const newest = cache(`${TEST}-0a1b2c3d-9f3256d3`, "2026-12-27T20:00:00Z", 852);
const older = cache(`${TEST}-482bf386-9f3256d3`, "2026-12-22T20:00:00Z", 1455);
const oldest = cache(`${TEST}-122cd6ec-9f3256d3`, "2026-12-22T08:00:00Z", 1443);
const kept = [
  cache(`${LINT}-482bf386-9f3256d3`, "2026-12-22T20:00:00Z", 640),
  cache(`${TEST}-482bf386-9f3256d3`, "2026-12-21T20:00:00Z", 10, "refs/heads/qa/visual"),
  cache(`${TEST}-482bf386-9f3256d3`, "2026-12-21T20:00:00Z", 10, "refs/pull/452/merge"),
  cache(`${TEST}-extra-482bf386-9f3256d3`, "2026-12-21T20:00:00Z", 10),
  cache(`${TEST}-482bf386`, "2026-12-21T20:00:00Z", 10),
  cache("headroom-runtime-v1-macos-15-aarch64-apple-darwin-355ceea6", "2026-12-20T20:00:00Z", 172),
  cache("headroom-runtime-v1-macos-15-aarch64-apple-darwin-0123abcd", "2026-12-27T20:00:00Z", 172),
  cache("v1-rust-other-job-Linux-x64-482bf386-9f3256d3", "2026-12-20T20:00:00Z", 10),
  cache("v1-rust-other-job-Linux-x64-0a1b2c3d-9f3256d3", "2026-12-27T20:00:00Z", 10),
  cache("node-cache-Linux-x64-pnpm-1", "2026-12-20T20:00:00Z", 80),
  cache("node-cache-Linux-x64-pnpm-2", "2026-12-27T20:00:00Z", 80),
];

test("only the older entries of a listed Rust cache of main are deleted", () => {
  assert.deepEqual(oldRustCaches([oldest, ...kept, newest, older]), [older, oldest]);
  assert.deepEqual(oldRustCaches([...kept, newest]), []);
  assert.deepEqual(oldRustCaches([]), []);
});

test("the report gives the space before and after", () => {
  const table = report([oldest, ...kept, newest, older], [older, oldest]);
  assert.match(table, /^\| Headroom runtimes of main \| 2 \| 344 \| 2 \| 344 \|$/m);
  assert.match(table, /^\| Other Rust caches of main \| 8 \| 4430 \| 6 \| 1532 \|$/m);
  assert.match(table, /^\| Caches of other branches and pull requests \| 2 \| 20 \| 2 \| 20 \|$/m);
  assert.match(table, /^\| Total .* \| 14 \| 4954 \| 12 \| 2056 \|$/m);
});

async function prune(t, { caches, gone = [], refused = [], broken = false }) {
  const dir = mkdtempSync(join(tmpdir(), "prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deleted = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace("/repos/halv-ai/halv/actions/caches", "");
    if (broken) response.writeHead(502).end();
    else if (request.method === "DELETE") {
      deleted.push(Number(path.slice(1)));
      response.writeHead(gone.includes(deleted.at(-1)) ? 404 : refused.includes(deleted.at(-1)) ? 403 : 204).end();
    } else {
      const page = Number(url.searchParams.get("page"));
      response.end(JSON.stringify({ total_count: caches.length, actions_caches: caches.slice((page - 1) * 5, page * 5) }));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const child = spawn(process.execPath, [".github/ci/prune-caches.mjs"], { stdio: "ignore", env: {
    PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "halv-ai/halv", GH_TOKEN: "test",
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` } });
  const code = await new Promise(resolve => child.on("close", resolve));
  return { code, deleted, summary: readFileSync(summary, "utf8") };
}

test("the script reads every page, deletes by id and fails on an API error", async t => {
  const caches = [oldest, ...kept, newest, older];
  const [done, raced, refused, broken] = await Promise.all([
    prune(t, { caches }), prune(t, { caches, gone: [older.id] }),
    prune(t, { caches, refused: [older.id] }), prune(t, { caches, broken: true }),
  ]);
  assert.deepEqual([done.code, done.deleted], [0, [older.id, oldest.id]]);
  assert.match(done.summary, /Cache space[^]*\| Total /);
  assert.deepEqual([raced.code, raced.deleted], [0, [older.id, oldest.id]]);
  assert.deepEqual([refused.code, refused.deleted, refused.summary], [1, [older.id], ""]);
  assert.deepEqual([broken.code, broken.deleted, broken.summary], [1, [], ""]);
});

test("the prune list has every Rust cache that build.yml saves", () => {
  const systems = { "macos-15": "Darwin-arm64", "ubuntu-22.04": "Linux-x64", "windows-2025": "Windows_NT-x64" };
  const steps = /uses: Swatinem\/rust-cache@[^]*?prefix-key: (\S+)\n +key: (.+)\n/;
  const expected = [];
  for (let [name, job] of jobs(build)) {
    const release = jobs(build).get("build-artifacts");
    if (/steps: \*build-steps/.test(job)) job = job.replace("steps: *build-steps", release.split("steps: &build-steps")[1]);
    const [, prefix, key] = steps.exec(job) ?? [];
    if (!prefix) continue;
    const platforms = key === "${{ matrix.target }}"
      ? [...job.matchAll(/- platform: (\S+)\n(?: +runtime_platform: .+\n)? +target: (\S+)/g)].map(([, platform, target]) => [platform, target])
      : [[key, key]];
    for (const [platform, value] of platforms) expected.push(`${prefix}-${value}-${name}-${systems[platform]}`);
  }
  assert.equal(build.match(/uses: Swatinem\/rust-cache@/g).length, 4);
  assert.deepEqual([...RUST_CACHES].sort(), expected.sort());
});

const steps = job => new Map(withoutComments(job).split(/^ {6}- /m).slice(1).map(step => {
  const text = step.replace(/^&[\w-]+\n +/, "").trimEnd().split("\n").map(line => line.replace(/^ {8}/, "")).join("\n");
  return [/^name: (.+)/.exec(text)?.[1], text.trimEnd()];
}));

test("the runtime is frozen with the steps and the key of the release build", () => {
  const release = steps(jobs(build).get("build-artifacts"));
  release.set("Setup Node", steps(jobs(build).get("freeze-intel-runtime")).get("Setup Node"));
  const freeze = steps(jobs(freezer).get("freeze"));
  const extra = "Check that the cache has the runtime";
  const names = [...freeze.keys()].filter(name => name !== extra);
  assert.deepEqual(names, [...release.keys()].filter(name => names.includes(name)));
  assert.equal(names.length, 12);
  for (const name of names) {
    const expected = release.get(name)
      .replace("matrix.runtime_platform || matrix.platform", "inputs.platform")
      .replace(/\bmatrix\./g, "inputs.")
      .replace("  ref: ${{ needs.validate-release.outputs.release_sha }}\n", "")
      .replace("enable-cache: true", "enable-cache: false");
    assert.equal(freeze.get(name), expected, name);
  }
  assert.equal([...freeze.keys()].at(-1), extra);
  assert.match(freeze.get(extra), /lookup-only: true\n +fail-on-cache-miss: true/);
  const entry = text => /path: (.+)\n +key: (.+)/.exec(text).slice(1);
  const lookup = steps(jobs(freezer).get("lookup")).get("Look up the frozen Headroom runtime");
  assert.deepEqual(entry(lookup), entry(freeze.get("Restore frozen Headroom runtime")));
  assert.match(lookup, /lookup-only: true/);
});

test("the workflow keeps the runtime of every release target", () => {
  const targets = job => [...job.matchAll(/- platform: (\S+)\n(?: +runtime_platform: (\S+)\n)? +target: (\S+)/g)]
    .map(([, platform, runtime, target]) => `${runtime ?? platform} ${target}`);
  const release = [...targets(jobs(build).get("build-artifacts")), ...targets(jobs(build).get("build-intel-macos"))];
  assert.equal(release.length, 4);
  assert.deepEqual(targets(jobs(caller).get("runtime")).sort(), release.sort());
  // A change of a file in the key starts a run.
  const inputs = [...new Set([.../hashFiles\((.+?)\)/.exec(freezer)[1].matchAll(/'(.+?)'/g)].map(([, path]) => path.replace("/**/*", "/**")))];
  for (const path of inputs) assert.ok(section(caller, "on").includes(`      - ${path}\n`), path);
});

test("a pull request cannot save what a release restores, and nothing signed is saved", () => {
  const events = text => [...section(text, "on").matchAll(/^ {2}(\w+):/gm)].map(([, event]) => event);
  assert.deepEqual(events(caller), ["push", "schedule", "workflow_dispatch", "workflow_run"]);
  assert.deepEqual(events(freezer), ["workflow_call"]);
  assert.match(section(caller, "on"), /^ {2}push:\n {4}branches: \[main\]$/m);
  for (const [name, job] of jobs(caller)) {
    assert.match(job, /^ {4}if: .*github\.repository == 'halv-ai\/halv' && github\.ref == 'refs\/heads\/main'/m, name);
  }
  assert.match(jobs(caller).get("runtime"), /^ {4}if: .*github\.event_name != 'workflow_run'/m);
  for (const text of [caller, freezer]) assert.doesNotMatch(text, /secrets\.|^ +secrets:|environment:|sign-headroom|APPLE_|TAURI_SIGNING/m);

  for (const name of readdirSync(WORKFLOWS)) {
    const text = withoutComments(read(name));
    // GitHub gives the untrusted events no write access to the caches of main, unless a workflow asks for it.
    assert.doesNotMatch(text, /cache-mode:|pull_request_target/, name);
    if (!["build.yml", "release-caches.yml", "freeze-runtime.yml"].includes(name)) {
      assert.doesNotMatch(text, /headroom-runtime-v|v1-rust-release|freeze-runtime\.yml/, name);
    }
  }
  for (const [name, job] of jobs(build)) {
    if (/Save verified unsigned Headroom runtime|\*save-runtime|v1-rust-release|\*build-steps/.test(job)) {
      assert.match(job, /^ {4}if: .*github\.event_name == 'repository_dispatch'/m, name);
    }
  }
});

test("only the prune job can write to Actions, and it runs only the script of main", () => {
  const writes = text => [...withoutComments(text).matchAll(/^ +([\w-]+: write)\b/gm)].map(([, scope]) => scope);
  assert.deepEqual(writes(caller), ["actions: write"]);
  assert.deepEqual(writes(freezer), []);
  assert.match(caller, /^permissions: \{\}$/m);
  const job = jobs(caller).get("prune");
  assert.deepEqual(writes(job), ["actions: write"]);
  assert.deepEqual(job.match(/^ +ref: .+$/gm)?.map(line => line.trim()), ["ref: main"]);
  assert.deepEqual(job.match(/^ +run: .+$/gm)?.map(line => line.trim()), ["run: node .github/ci/prune-caches.mjs"]);
  assert.match(build, /^name: Build$/m);
});
