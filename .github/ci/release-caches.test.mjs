import { spawn, spawnSync } from "node:child_process";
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

async function prune(t, { caches, total = caches.length, gone = [], refused = [], broken = false }) {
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
      response.end(JSON.stringify({ total_count: total, actions_caches: caches.slice((page - 1) * 5, page * 5) }));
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

test("an entry that the API lists twice is not deleted and counts once", async t => {
  // The newest entry ends page 1 and starts page 2. The oldest one comes only on page 3.
  const unique = [...kept.slice(0, 4), newest, ...kept.slice(4, 8), oldest];
  const caches = [...kept.slice(0, 4), newest, newest, ...kept.slice(4, 8), oldest];
  const { code, deleted, summary } = await prune(t, { caches, total: unique.length });
  assert.deepEqual([code, deleted], [0, [oldest.id]]);
  assert.match(summary, /^\| Total .* \| 10 \|/m);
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
  assert.equal(build.match(/uses: Swatinem\/rust-cache@/g).length, 5);
  assert.deepEqual([...RUST_CACHES].sort(), expected.sort());
});

const stepTexts = job => withoutComments(job).split(/^ {4}steps:.*\n/m)[1].split(/^ {6}- /m).slice(1);
const steps = job => {
  const entries = stepTexts(job).map(step => {
    const text = step.replace(/^&[\w-]+\n +/, "").trimEnd().split("\n").map(line => line.replace(/^ {8}/, "")).join("\n");
    return [/^name: (.+)/.exec(text)?.[1], text.trimEnd()];
  });
  const named = entries.map(([name]) => name).filter(Boolean);
  assert.equal(new Set(named).size, named.length, "two steps have the same name");
  return new Map(entries);
};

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

test("nothing else reaches the freeze of a release or of the cache", () => {
  const BUILD = "Build frozen Headroom runtime from the pinned fork";
  const release = [...steps(jobs(build).get("build-artifacts")).keys()];
  const freeze = [...steps(jobs(freezer).get("freeze")).keys()];
  // These do not touch what the freeze reads. A new step must go into freeze-runtime.yml or into this list.
  assert.deepEqual(release.slice(0, release.indexOf(BUILD)).filter(name => !freeze.includes(name)),
    ["Restore Rust release dependencies", "Setup pnpm", "Install frontend dependencies"]);
  const anchors = new Map([...build.matchAll(/^ {6}- &([\w-]+)\n {8}name: (.+)/gm)].map(([, anchor, name]) => [anchor, name]));
  const intel = stepTexts(jobs(build).get("freeze-intel-runtime"))
    .map(step => anchors.get(/^\*([\w-]+)\s*$/.exec(step)?.[1]) ?? /^name: (.+)/.exec(step)?.[1]);
  assert.deepEqual(intel, freeze.slice(0, -1).filter(name => name !== "Install Linux system dependencies"));

  const names = text => [...text.matchAll(/^ {2}(\w+):/gm)].map(([, name]) => name);
  assert.deepEqual(names(section(build, "env")), ["RELEASE_REPOSITORY", "RELEASE_NOTES", "WEBSITE_REPOSITORY"]);
  assert.doesNotMatch(build, /^defaults:/m);
  assert.doesNotMatch(freezer, /^(env|defaults):/m);
  for (const job of [jobs(build).get("build-artifacts"), jobs(build).get("freeze-intel-runtime"),
    jobs(build).get("build-intel-macos"), ...jobs(freezer).values()]) {
    assert.doesNotMatch(job, /^ {4}(env|defaults|container|services):/m);
  }

  const value = (job, name) => new RegExp(`^ {4}${name}: (.+)$`, "m").exec(jobs(freezer).get(job))?.[1];
  assert.equal(value("lookup", "runs-on"), "${{ startsWith(inputs.platform, 'windows') && inputs.platform || 'ubuntu-22.04' }}");
  assert.equal(value("freeze", "runs-on"), "${{ inputs.platform }}");
  assert.equal(value("freeze", "if"), "needs.lookup.outputs.cached != 'true'");
  assert.match(jobs(freezer).get("lookup"), /^ {4}outputs:\n {6}cached: \$\{\{ steps\.runtime\.outputs\.cache-hit \}\}$/m);
});

test("the daily run renews the Rust cache of every release target, and never compiles", () => {
  const job = jobs(caller).get("rust");
  const macos = /&macos-paths \|\n((?: {14}.+\n)+)/.exec(job)[1];
  const entries = job.replace("path: *macos-paths\n", `path: |\n${macos}`).split(/^ {10}- target: /m).slice(1).map(text => ({
    target: /^.+/.exec(text)[0], runner: /runner: (.+)/.exec(text)[1], cache: /cache: (.+)/.exec(text)[1],
    paths: [...text.matchAll(/^ {14}(\S+)$/gm)].map(([, path]) => path),
  }));
  assert.deepEqual(entries.map(entry => entry.cache).sort(), RUST_CACHES.filter(name => name.startsWith("v1-rust-release-")).sort());
  const workspaces = /workspaces: \|\n((?: {12}.+\n)+)/.exec(jobs(build).get("build-artifacts"))[1]
    .trim().split("\n").map(line => line.trim().replace(" -> ", "/"));
  for (const { target, runner, cache: name, paths } of entries) {
    const system = /(Darwin|Linux|Windows_NT)-\w+$/.exec(name)[1];
    const [home, checkout] = {
      Darwin: ["/Users/runner", "/Users/runner/work/halv/halv"],
      Linux: ["/home/runner", "/home/runner/work/halv/halv"],
      Windows_NT: ["C:/Users/runneradmin", "D:/a/halv/halv"],
    }[system];
    const expected = [`${home}/.cargo/registry`, `${home}/.cargo/git`, ...workspaces.map(path => `${checkout}/${path}`)];
    assert.deepEqual(paths, system === "Windows_NT" ? expected.map(path => path.replaceAll("/", "\\")) : expected, target);
    assert.ok(name.startsWith(`v1-rust-release-${target}-`), target);
    assert.equal(runner, system === "Windows_NT" ? "windows-2025" : "ubuntu-22.04", target);
  }
  assert.deepEqual([...steps(job).keys()], ["Look up the Rust cache of the last release", "Report the result"]);
  const lookup = steps(job).get("Look up the Rust cache of the last release");
  assert.match(lookup, /key: \$\{\{ matrix\.cache \}\}-newest\n +restore-keys: \$\{\{ matrix\.cache \}\}-\n +lookup-only: true$/);
  // The other cache actions can also save.
  assert.match(lookup, /^uses: actions\/cache\/restore@/m);
  const value = name => new RegExp(`^ {4}${name}: (.+)$`, "m").exec(job)?.[1];
  assert.equal(value("runs-on"), "${{ matrix.runner }}");
  assert.equal(value("if"), "github.repository == 'halv-ai/halv' && github.ref == 'refs/heads/main' && github.event_name != 'workflow_run'");
  const script = steps(job).get("Report the result").split(/^run: \|\n/m)[1].split("\n").map(line => line.trim());
  for (const line of script) {
    assert.match(line, /^(if \[\[ -n "\$KEY" \]\]; then|else|fi|echo "[\w .:]*\\`\$(KEY|CACHE)\\`" >> "\$GITHUB_STEP_SUMMARY")$/);
  }
});

test("the release saves the paths that the daily run looks up", () => {
  const cache = steps(jobs(build).get("build-artifacts")).get("Restore Rust release dependencies");
  // Another input can change the saved paths or the key. Then the daily run finds no entry and stays green.
  assert.deepEqual([...cache.split(/^with:\n/m)[1].matchAll(/^ {2}([\w-]+):/gm)].map(([, name]) => name),
    ["prefix-key", "key", "workspaces", "cache-bin", "save-if"]);
  assert.match(cache, /^ {2}cache-bin: false$/m);
});

test("the commands of RELEASING.md watch only the run that they start", t => {
  const commands = /```sh\n( +last_run\(\) \{[^]*?)```/.exec(readFileSync("RELEASING.md", "utf8"))[1];
  const dir = mkdtempSync(join(tmpdir(), "releasing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The first lookup gives $FIRST or fails, the second still lists the old run, and the third lists the new one.
  const fake = `
    sleep() { :; }
    gh() {
      echo "$1 $2 $3" >> calls
      case "$1 $2" in
        "run list")
          echo >> lookups
          case $(wc -l < lookups | tr -d ' ') in
            1) [ "$FIRST" != fail ] && echo "$FIRST" ;;
            2) echo "$FIRST" ;;
            *) echo 200 ;;
          esac ;;
        "workflow run") [ -z "$REFUSED" ] ;;
      esac
    }\n`;
  const run = env => {
    for (const name of ["calls", "lookups"]) rmSync(join(dir, name), { force: true });
    const { status } = spawnSync("bash", ["-c", fake + commands], { cwd: dir, timeout: 5000, env: { PATH: process.env.PATH, ...env } });
    return [status, readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(call => !call.startsWith("run list"))];
  };
  const started = ["workflow run release-caches.yml", "run watch 200"];
  assert.deepEqual(run({ FIRST: "100" }), [0, started]);
  assert.deepEqual(run({ FIRST: "" }), [0, started]);
  assert.deepEqual(run({ FIRST: "fail" }), [1, []]);
  assert.deepEqual(run({ FIRST: "100", REFUSED: "1" }), [1, started.slice(0, 1)]);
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
