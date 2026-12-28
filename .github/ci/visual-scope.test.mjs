import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { decide, isRust } from "./visual-scope.mjs";

// The file lists below are copied from the pull requests of halv-ai/halv.
const agents = names => names.map(name => `src-tauri/src/agent_sessions/${name}.rs`);
const pulls = {
  470: agents(["mod", "subscription_tests", "subscription_tests/retry_keeps_reply"]),
  471: [...agents(["session_files"]), ...["app_folders", "appimage", "bwrap", "mod", "protected_names"].map(name => `src-tauri/src/exec/${name}.rs`),
    "src-tauri/src/test_env.rs"],
  464: [...agents(["claude", "kimi", "mod", "plan_mode", "subscription_tests", "subscription_tests/handoff_cancel", "subscription_tests/plan_toggle"]),
    "src-tauri/src/chat/mod.rs", "tests/visual/plan-refusal.visual.spec.ts"],
  467: [...agents(["mod", "subscription_tests", "subscription_tests/conversation_stop", "subscription_tests/handoff_cancel", "subscription_tests/handoff_claim"]),
    "src-tauri/src/chat/mod.rs", "src-tauri/src/storage/mod.rs", "src/App.tsx", "src/harness/mock-ipc.ts", "src/types.ts",
    "tests/chatQueueAdmission.test.ts", "tests/visual/user-stop-cancel.visual.spec.ts"],
};
const event = { number: 1, head: { sha: "head" } };
const modified = names => names.map(filename => ({ filename, status: "modified" }));

function api(files, { changed_files = files.length, sha = "head" } = {}) {
  return async path => {
    const url = new URL(path, "https://api.github.com/");
    if (url.pathname === "/pulls/1") return { changed_files, head: { sha } };
    assert.equal(url.pathname, "/pulls/1/files");
    const page = Number(url.searchParams.get("page"));
    return files.slice((page - 1) * 100, page * 100);
  };
}
const skips = async (files, state) => (await decide(event, api(files, state))).skip;

test("a pull request with only Rust files skips Visual", async () => {
  assert.equal(await skips(modified(pulls[470])), true);
  assert.equal(await skips(modified(pulls[471])), true);
  assert.equal(await skips(modified(["src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "crates/a/src/lib.rs"])), true);
});

test("a pull request that touches the frontend or a visual spec runs Visual", async () => {
  assert.equal(await skips(modified(pulls[464])), false);
  assert.equal(await skips(modified(pulls[467])), false);
});

test("a file that is not in the list runs Visual", async () => {
  for (const file of ["src-tauri/app-icon.svg", "src-tauri/tauri.conf.json", "package.json", "playwright.config.ts", "rust-toolchain.toml",
    ".github/workflows/build.yml", ".github/ci/visual-scope.mjs", "docs/a.md", "src/a.rs", "other/src-tauri/a.rs", "src-tauri/a.rs.ts", "src-tauri/a.rs\n.ts"]) {
    assert.equal(await skips(modified([...pulls[470], file])), false, file);
  }
});

test("a rename counts the old path", async () => {
  const rename = previous_filename => [{ filename: "src-tauri/src/a.rs", previous_filename, status: "renamed" }];
  assert.equal(await skips(rename("src-tauri/src/b.rs")), true);
  assert.equal(await skips(rename("src/b.ts")), false);
  assert.equal(await skips(rename(undefined)), false);
});

test("an incomplete list or a newer commit runs Visual", async () => {
  const files = modified(pulls[470]);
  assert.equal(await skips([]), false);
  assert.equal(await skips(files, { changed_files: 4 }), false);
  assert.equal(await skips(files, { changed_files: null }), false);
  assert.equal(await skips(files, { sha: "newer" }), false);
  const many = modified(Array.from({ length: 250 }, (_, i) => `src-tauri/src/${i}.rs`));
  assert.equal(await skips(many), true);
  assert.equal(await skips([...many, ...modified(["src/App.tsx"])]), false);
});

async function runScript(t, status) {
  const dir = mkdtempSync(join(tmpdir(), "scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const get = api(modified(pulls[470]));
  const server = createServer(async (request, response) => {
    if (status !== 200) response.writeHead(status).end();
    else response.end(JSON.stringify(await get(request.url.replace("/repos/halv-ai/halv/", ""))));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const [payload, output] = [join(dir, "event.json"), join(dir, "output")];
  writeFileSync(payload, JSON.stringify({ pull_request: event }));
  writeFileSync(output, "");
  const child = spawn(process.execPath, [".github/ci/visual-scope.mjs"], { env: { PATH: process.env.PATH, GH_TOKEN: "token",
    GITHUB_EVENT_PATH: payload, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "halv-ai/halv", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` } });
  let log = "";
  child.stdout.on("data", data => { log += data; });
  const code = await new Promise(done => child.on("close", done));
  return { code, log, output: readFileSync(output, "utf8") };
}

test("the script writes the decision, and an API error runs Visual with a warning", async t => {
  const ok = await runScript(t, 200);
  assert.deepEqual([ok.code, ok.output], [0, "skip=true\n"]);
  const broken = await runScript(t, 502);
  assert.deepEqual([broken.code, broken.output], [0, "skip=false\n"]);
  assert.match(broken.log, /^::warning::Visual runs: .*HTTP 502/);
});

test("the frontend and the visual specs import no file that can skip Visual", () => {
  const found = [];
  for (const root of ["src", "tests/visual"]) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(tsx?|mjs|css|html)$/.test(entry.name)) continue;
      const source = readFileSync(join(entry.parentPath, entry.name), "utf8");
      for (const [, path] of source.matchAll(/(?:from|import|import\(|url\(|new URL\()\s*["'](\.[^"']+)["']/g)) {
        const target = relative(".", resolve(entry.parentPath, path.split("?")[0])).replaceAll("\\", "/");
        if (/^(src-tauri|crates)\//.test(target)) found.push(target);
      }
    }
  }
  assert.ok(found.includes("src-tauri/app-icon.svg"), "the search finds the known import");
  assert.deepEqual(found.filter(isRust), []);
});

test("only a skip from Visual scope stops the Visual job", () => {
  const visual = readFileSync(".github/workflows/build.yml", "utf8").split(/^ {2}visual:\n/m)[1].split(/^ {2}[\w-]+:\n/m)[0];
  assert.match(visual, /^ {4}needs: visual-scope$/m);
  const condition = /^ {4}if: \$\{\{ (.+) \}\}$/m.exec(visual)[1];
  const runs = new Function("github", "needs", "cancelled", `return ${condition.replace("needs.visual-scope", 'needs["visual-scope"]')};`);
  const visualRuns = (event_name, skip, cancelled = false) =>
    runs({ event_name }, { "visual-scope": { outputs: { skip } } }, () => cancelled);
  assert.equal(visualRuns("push", ""), true);
  assert.equal(visualRuns("pull_request", "false"), true);
  // A Visual scope that failed has no output.
  assert.equal(visualRuns("pull_request", ""), true);
  assert.equal(visualRuns("pull_request", "true"), false);
  assert.equal(visualRuns("pull_request", "false", true), false);
  assert.equal(visualRuns("repository_dispatch", ""), false);
  assert.equal(visualRuns("workflow_dispatch", ""), false);
});
