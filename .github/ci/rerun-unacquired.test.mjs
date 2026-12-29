import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { decide, KEEP_REQUESTS, MAX_ATTEMPTS, WARN_BELOW } from "./rerun-unacquired.mjs";

// The runs, jobs and annotations below are copied from the GitHub API of halv-ai/halv.
const NO_RUNNER = "The job was not acquired by Runner of type hosted even after multiple attempts";
const SUPERSEDED = "Canceling since a higher priority waiting request for halv-ci-push-refs/heads/main exists";
const CAPACITY = "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.";
const halv = { full_name: "halv-ai/halv", owner: { login: "halv-ai" } };
const build = { workflow_id: 390937210, repository: halv, head_repository: halv, run_attempt: 1, event: "push", head_branch: "main", conclusion: "failure" };
const passed = [
  { id: 156115609572, name: "Visual (1/2)", conclusion: "success", runner_id: 1000005446, steps: Array(14).fill({}) },
  { id: 156115610434, name: "Lint baseline", conclusion: "skipped", runner_id: null, steps: [] },
];
const job = (id, name, conclusion, runner_id, steps, ...messages) =>
  ({ id, name, conclusion, runner_id, steps: Array(steps).fill({}), messages: [...messages, CAPACITY] });

const noRunner = {
  run: { ...build, id: 51008021779, head_sha: "8694db84851fc693938c3e32d82651d5df8721aa" },
  jobs: [job(157476978284, "Visual (1/2)", "cancelled", 0, 0, NO_RUNNER)],
};
const noRunnerAgain = {
  run: { ...noRunner.run, run_attempt: 2 },
  jobs: [job(157495279938, "Visual (1/2)", "cancelled", 0, 0, NO_RUNNER)],
};
const superseded = {
  run: { ...build, id: 51016508809, head_sha: "8d034d1338c355bed5a19c84bc0e80d1f2eccc0b", conclusion: "cancelled" },
  jobs: [
    job(157505566668, "Visual (2/2)", "cancelled", 1000009132, 18, SUPERSEDED, "The operation was canceled."),
    job(157505566910, "Visual (1/2)", "cancelled", 0, 0, SUPERSEDED),
  ],
};
const realFailure = {
  run: { ...build, id: 50594566861, head_sha: "0bb95c3beeaf125c204d29049ad98b1287866363" },
  jobs: [job(156115609362, "Visual (2/2)", "failure", 1000005435, 14, "Process completed with exit code 1.")],
};
const release = {
  run: { ...build, id: 50853399335, run_attempt: 2, event: "repository_dispatch", head_sha: "ea06e431a114039af69297b3e5745e68e8aad54c" },
  jobs: [job(157003142207, "Verify and publish release", "failure", 0, 0, "The deployment was rejected or didn't satisfy other protection rules.")],
};
// This release waited for approval on main when noRunner needed its re-run.
const waitingRelease = { id: 50991601146, event: "repository_dispatch", status: "waiting", head_branch: "main", head_repository: halv };
const pullRequest = {
  run: { ...build, id: 51023933028, event: "pull_request", head_branch: "fix/legacy-shift-tab-shortcut", head_sha: "d3057791ad205d860d1e5bc8f4bbb1ac882d1379" },
  jobs: [
    job(157530634893, "Visual (2/2)", "cancelled", 0, 0, NO_RUNNER),
    job(157530634980, "Visual (1/2)", "cancelled", 0, 0, NO_RUNNER),
  ],
};

const at = (item, completed_at) => ({ ...item, started_at: completed_at, completed_at });
const qaMissing = {
  run: { ...build, id: 52334512309, workflow_id: 471582999, run_number: 8, head_branch: "qa/pr461-shortcut-surfaces",
    head_sha: "984faa5f96933d2da0cffceb1fd4f22afdb68d4f", updated_at: "2026-12-28T16:33:41Z" },
  jobs: [at(job(161861784954, "macOS app (main-26)", "cancelled", 0, 0, NO_RUNNER), "2026-12-28T16:33:40Z")],
};
const qaMixed = {
  run: { ...build, id: 51134861949, workflow_id: 464232505, run_number: 5, head_branch: "qa/linux-focus-ring-after-click",
    head_sha: "8642e4cd33f8b53da76b68dc04526ebf82f7843e", updated_at: "2026-12-22T18:45:15Z" },
  jobs: [
    job(157914946430, "Visual spec (ubuntu-latest, chromium)", "failure", 1000010291, 13, "Process completed with exit code 1."),
    job(157914946922, "Visual spec (ubuntu-latest, webkit)", "failure", 1000010292, 13, "Process completed with exit code 1."),
    at(job(157914947144, "Visual spec (macos-15, webkit)", "cancelled", 0, 0, NO_RUNNER), "2026-12-22T18:45:14Z"),
    at(job(157914947103, "Visual spec (macos-15, chromium)", "cancelled", 0, 0, NO_RUNNER), "2026-12-22T18:43:34Z"),
  ],
};
const qaCancelled = {
  run: { ...build, id: 52363831442, run_number: 1307, head_branch: "qa/3909-fixed", conclusion: "cancelled" },
  jobs: [job(161962346773, "Rust tests (macos-15)", "cancelled", 0, 0, "The run was canceled by @pedr0v.")],
};
const qaBadLabel = {
  run: { ...build, id: 52315312258, workflow_id: 471582999, run_number: 5, head_branch: "qa/pr461-shortcut-surfaces", conclusion: "cancelled" },
  jobs: [job(161795943793, "macOS app (after-14)", "cancelled", 0, 0, "The configuration 'macos-14-arm64-us-default' is not supported")],
};

// Answers like the API. By default the commit is current and no other run is active.
function api({ run, jobs }, { tip = run.head_sha, others = [], attempt = run.run_attempt, pulls, branches = [run.head_branch], earlier = {} } = {}) {
  pulls ??= [{ head: { sha: run.head_sha, repo: run.head_repository } }];
  const all = [...passed, ...jobs];
  const routes = {
    [`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`]: query =>
      ({ total_count: all.length, jobs: all.slice((query.get("page") - 1) * 2, query.get("page") * 2) }),
    [`actions/workflows/${run.workflow_id}/runs`]: query => {
      assert.equal(query.get("branch"), run.head_branch);
      // The list can lag and still show this run in progress.
      return { workflow_runs: [{ ...run, status: "in_progress" }, ...others] };
    },
    [`actions/runs/${run.id}`]: () => ({ ...run, run_attempt: attempt }),
    "git/ref/heads/main": () => ({ object: { sha: tip } }),
    [`git/matching-refs/heads/${run.head_branch}`]: () => branches.map(name => ({ ref: `refs/heads/${name}` })),
    pulls: query => {
      assert.equal(query.get("state"), "open");
      assert.equal(query.get("head"), `${run.head_repository.owner.login}:${run.head_branch}`);
      return pulls;
    },
  };
  for (const [number, list] of Object.entries(earlier)) {
    routes[`actions/runs/${run.id}/attempts/${number}/jobs`] = () => ({ total_count: list.length, jobs: list });
  }
  for (const { id, messages } of [...jobs, ...Object.values(earlier).flat()]) routes[`check-runs/${id}/annotations`] = () => messages.map(message => ({ message }));
  return async path => {
    const url = new URL(path, "https://api.github.com/");
    const route = routes[url.pathname.slice(1)];
    if (!route) throw new Error(`Unexpected request: ${path}`);
    return route(url.searchParams);
  };
}
const noWait = async () => {};
const action = async (fixture, state) => (await decide(fixture.run, api(fixture, state), noWait)).action;

test("a run whose only cause is a missing runner is re-run", async () => {
  assert.equal(await action(noRunner), "rerun");
  assert.equal(await action(noRunnerAgain), "rerun");
  assert.equal(await action(pullRequest), "rerun");
});

test("a run that a newer push cancelled is never re-run", async () => {
  assert.equal(await action(superseded), "skip");
  assert.equal(await action({ run: { ...noRunner.run, conclusion: "cancelled" }, jobs: noRunner.jobs }), "skip");
  // The jobs alone must also refuse it, with each job on its own.
  for (const item of superseded.jobs) {
    assert.equal(await action({ run: { ...superseded.run, conclusion: "failure" }, jobs: [item] }), "skip");
  }
});

test("a real failure is never re-run, also next to a missing runner", async () => {
  assert.equal(await action(realFailure), "skip");
  assert.equal(await action({ run: realFailure.run, jobs: [...noRunner.jobs, ...realFailure.jobs] }), "skip");
});

test("each sign of a missing runner is necessary", async () => {
  const [missing] = noRunner.jobs;
  for (const change of [{ conclusion: "failure" }, { runner_id: 1000009132 }, { runner_id: null },
    { steps: [{}] }, { messages: [CAPACITY] }]) {
    assert.equal(await action({ run: noRunner.run, jobs: [{ ...missing, ...change }] }), "skip", JSON.stringify(change));
  }
  assert.equal(await action({ run: noRunner.run, jobs: [] }), "skip");
});

test("a release run is never re-run", async () => {
  assert.equal(await action(release), "skip");
  assert.equal(await action({ run: release.run, jobs: noRunner.jobs }), "skip");
});

test("a commit that is no longer current is never re-run", async () => {
  assert.equal(await action(noRunner, { tip: superseded.run.head_sha }), "skip");
  assert.equal(await action({ ...noRunner, run: { ...noRunner.run, head_branch: "other" } }), "skip");
  assert.equal(await action(pullRequest, { pulls: [] }), "skip");
  assert.equal(await action(pullRequest, { pulls: [{ head: { sha: "e615c9866eedee369ae80e122d58056729f010a9", repo: halv } }] }), "skip");
  assert.equal(await action(pullRequest, { pulls: [{ head: { sha: pullRequest.run.head_sha, repo: { full_name: "fork/halv" } } }] }), "skip");
});

test("another active run on the same ref or a newer attempt stops the re-run", async () => {
  for (const status of ["queued", "in_progress", "waiting"]) {
    assert.equal(await action(noRunner, { others: [waitingRelease, { id: 51016508809, event: "push", status, head_repository: halv }] }), "skip");
  }
  assert.equal(await action(noRunner, { others: [{ id: 51002546193, event: "push", status: "completed", head_repository: halv }] }), "rerun");
  const activePull = { id: 1, event: "pull_request", status: "queued", head_repository: halv };
  assert.equal(await action(pullRequest, { others: [activePull] }), "skip");
  // A branch of a fork can have the same name.
  assert.equal(await action(pullRequest, { others: [{ ...activePull, head_repository: { full_name: "fork/halv" } }] }), "rerun");
  assert.equal(await action(noRunner, { attempt: 2 }), "skip");
});

test("an active run of another event does not stop the re-run", async () => {
  assert.equal(await action(noRunner, { others: [waitingRelease] }), "rerun");
  const manual = { id: 1, event: "workflow_dispatch", status: "in_progress", head_repository: halv };
  assert.equal(await action(noRunner, { others: [manual] }), "rerun");
});

test("a jobs API that lags gets three more reads", async () => {
  const [missing] = noRunner.jobs;
  const lagging = { run: noRunner.run, jobs: [{ ...missing, conclusion: null }] };
  const waits = [];
  const finishAfter = count => async ms => {
    waits.push(ms);
    if (waits.length === count) lagging.jobs[0].conclusion = "cancelled";
  };
  assert.equal((await decide(lagging.run, api(lagging), finishAfter(3))).action, "rerun");
  assert.deepEqual(waits, [10_000, 10_000, 10_000]);

  lagging.jobs[0].conclusion = null;
  waits.length = 0;
  await assert.rejects(decide(lagging.run, api(lagging), finishAfter(4)), /unfinished job/);
  assert.equal(waits.length, 3);
});

test("a QA run with only missing runners is re-run while its branch has no newer run", async () => {
  const { action: result, path } = await decide(qaMissing.run, api(qaMissing), noWait);
  assert.deepEqual([result, path], ["rerun", "actions/runs/52334512309/rerun-failed-jobs"]);
  // The tip of the branch does not matter, and an older run does not stop the re-run.
  assert.equal(await action(qaMissing, { tip: "newer", others: [{ id: 1, run_number: 7, status: "queued" }] }), "rerun");
  assert.equal(await action(qaMissing, { others: [{ id: 2, run_number: 9, status: "completed" }] }), "skip");
  assert.equal(await action(qaMissing, { branches: [] }), "skip");
  assert.equal(await action(qaMissing, { branches: ["qa/pr461-shortcut-surfaces-2"] }), "skip");
  assert.equal(await action(qaMissing, { attempt: 2 }), "skip");
});

test("a mixed QA run re-runs only the job that waits the longest for a runner", async () => {
  const { action: result, path, reason } = await decide(qaMixed.run, api(qaMixed), noWait);
  assert.deepEqual([result, path], ["rerun", "actions/jobs/157914947103/rerun"]);
  assert.match(reason, /only Visual spec \(macos-15, chromium\) again.*\(ubuntu-latest, webkit\) did not pass and stays as it is/);
});

test("a QA run with a job that a person cancelled is never re-run, also next to a missing runner", async () => {
  const [linux, , webkit, chromium] = qaMixed.jobs;
  const byPerson = "The run was canceled by @pedr0v.";
  for (const cancelled of [
    job(1, "Rust tests (macos-15)", "cancelled", 0, 0, byPerson),
    job(1, "Rust tests (ubuntu-latest)", "cancelled", 1000010293, 7, byPerson),
  ]) {
    for (const jobs of [[webkit, cancelled], [cancelled, webkit, chromium], [linux, webkit, cancelled]]) {
      const { action: result, reason } = await decide(qaMixed.run, api({ run: qaMixed.run, jobs }), noWait);
      assert.equal(result, "skip");
      assert.match(reason, /Rust tests \([\w-]+\) ended as cancelled/);
    }
  }
});

test("a copied job without annotations gets its cause from the earlier attempt", async () => {
  // The re-run of the chromium job copies the webkit job with a new id and without annotations.
  const webkit = qaMixed.jobs[2];
  const copy = { ...webkit, id: 1, messages: [] };
  const next = { run: { ...qaMixed.run, run_attempt: 3 }, jobs: [qaMixed.jobs[0], copy] };
  const earlier = { 1: qaMixed.jobs, 2: [{ ...copy, id: 2 }] };
  assert.equal((await decide(next.run, api(next, { earlier }), noWait)).path, "actions/jobs/1/rerun");
  // Another job of that name, with other times, proves nothing.
  const other = { 1: [], 2: [at({ ...webkit, id: 2 }, "2026-12-22T18:00:00Z")] };
  assert.equal(await action(next, { earlier: other }), "skip");
});

test("a QA run that a person cancelled, a real failure and a run of a fork are never re-run", async () => {
  for (const { run, jobs } of [qaCancelled, qaBadLabel]) {
    assert.equal(await action({ run, jobs }), "skip");
    // The jobs alone must also refuse it.
    assert.equal(await action({ run: { ...run, conclusion: "failure" }, jobs }), "skip");
  }
  assert.equal(await action({ ...qaMixed, jobs: qaMixed.jobs.slice(0, 2) }), "skip");
  const fork = { full_name: "fork/halv", owner: { login: "fork" } };
  for (const change of [{ head_repository: fork }, { head_repository: null }, { event: "repository_dispatch" }, { event: "workflow_dispatch" }]) {
    assert.equal(await action({ ...qaMissing, run: { ...qaMissing.run, ...change } }), "skip", JSON.stringify(change));
  }
});

test("the last attempt reports the limit", async () => {
  const at = run_attempt => ({ ...noRunner, run: { ...noRunner.run, run_attempt } });
  assert.equal(await action(at(7)), "rerun");
  const rerun = async attempt => decide(at(attempt).run, api(at(attempt)));
  assert.equal((await rerun(MAX_ATTEMPTS - WARN_BELOW)).warn, false);
  assert.equal((await rerun(MAX_ATTEMPTS - WARN_BELOW + 1)).warn, true);
  const final = await rerun(MAX_ATTEMPTS - 1);
  assert.deepEqual([final.action, final.warn], ["rerun", true]);
  assert.match(final.reason, /attempt 51 of 51.*only 0 more re-runs/);
  const { action: last, reason } = await rerun(MAX_ATTEMPTS);
  assert.equal(last, "limit");
  assert.match(reason, /no runner for Visual \(1\/2\).*accepts no more re-runs/);
  assert.equal(await action(at(MAX_ATTEMPTS), { tip: "newer" }), "skip");
});

test("a job name cannot write a log command or Markdown", async () => {
  const hostile = { ...noRunner, jobs: [{ ...noRunner.jobs[0], name: "Visual\n::error::[x](y)`" }] };
  const { reason } = await decide(hostile.run, api(hostile));
  assert.ok(!/[\n:[\]`]/.test(reason), reason);
});

// `sweep` is the list of failed runs. `event` is what started the workflow.
async function runScript(t, fixture, { broken = false, sweep = null, state, requestsLeft = 1000, event = { workflow_run: fixture.run } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rerun-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const get = api(fixture, state);
  const posts = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer token");
    const path = request.url.replace("/repos/halv-ai/halv/", "");
    response.setHeader("x-ratelimit-remaining", requestsLeft);
    if (broken) response.writeHead(502).end();
    else if (request.method === "POST") {
      posts.push(path);
      response.writeHead(201).end("{}");
    } else if (sweep && path.startsWith("actions/runs?")) {
      const query = new URL(path, "https://api.github.com/").searchParams;
      assert.deepEqual([query.get("event"), query.get("status")], ["push", "failure"]);
      const page = Number(query.get("page"));
      response.end(JSON.stringify({ total_count: sweep.length, workflow_runs: sweep.slice(page - 1, page) }));
    } else {
      const body = await get(path).catch(() => null);
      if (body) response.end(JSON.stringify(body));
      else response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const eventFile = join(dir, "event.json");
  const summary = join(dir, "summary.md");
  writeFileSync(eventFile, JSON.stringify(event));
  writeFileSync(summary, "");
  const child = spawn(process.execPath, [".github/ci/rerun-unacquired.mjs", ...(sweep ? ["sweep"] : [])], { env: { PATH: process.env.PATH,
    GITHUB_EVENT_PATH: eventFile, GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "halv-ai/halv", GH_TOKEN: "token",
    GITHUB_SERVER_URL: "https://github.com", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` } });
  let log = "";
  child.stdout.on("data", data => { log += data; });
  const code = await new Promise(resolve => child.on("close", resolve));
  return { code, posts, log, summary: readFileSync(summary, "utf8") };
}

test("the script starts one re-run, stays green on a skip and goes red at the limit of main", async t => {
  const rerun = await runScript(t, noRunner);
  assert.deepEqual([rerun.code, rerun.posts], [0, ["actions/runs/51008021779/rerun-failed-jobs"]]);
  assert.match(rerun.summary, /attempt 2 of 51/);

  const skipped = await runScript(t, realFailure);
  assert.deepEqual([skipped.code, skipped.posts], [0, []]);
  assert.match(skipped.summary, /Visual \(2\/2\) ended as failure/);

  const limit = await runScript(t, { ...noRunner, run: { ...noRunner.run, run_attempt: MAX_ATTEMPTS } });
  assert.deepEqual([limit.code, limit.posts], [1, []]);
  assert.match(limit.log, /^::error::/);
  assert.match(limit.summary, /Re-run limit reached[^]*stays red/);

  // A red result here shows on the tip of main, which a pull request must not change.
  const pull = await runScript(t, { ...pullRequest, run: { ...pullRequest.run, run_attempt: MAX_ATTEMPTS } });
  assert.deepEqual([pull.code, pull.posts], [0, []]);
  assert.match(pull.log, /^::warning::/);
  assert.match(pull.summary, /Re-run limit reached[^]*stays red/);

  const broken = await runScript(t, noRunner, { broken: true });
  assert.deepEqual([broken.code, broken.posts, broken.summary], [1, [], ""]);
});

const now = new Date().toISOString();
const recentQa = { ...qaMissing, run: { ...qaMissing.run, updated_at: now } };
const RERUN_QA = "actions/runs/52334512309/rerun-failed-jobs";

test("the sweep re-runs the recent QA runs and one error does not stop the others", async t => {
  const unknown = { ...qaMixed.run, updated_at: now };
  const old = { ...recentQa.run, id: 3, workflow_id: 3, updated_at: "2026-12-01T00:00:00Z" };
  const replaced = { ...recentQa.run, id: 4, run_number: 7 };
  const main = { ...noRunner.run, updated_at: now };
  const { code, posts, log } = await runScript(t, recentQa, { sweep: [main, old, unknown, recentQa.run, replaced], event: { schedule: "7,22,37,52 * * * *" } });
  assert.deepEqual([code, posts], [0, [RERUN_QA]]);
  assert.match(log, /^::warning::Run 51134861949: .*HTTP 404$/m);
  assert.ok(!log.includes(main.id) && !/[Rr]un [34]\b/.test(log), log);
});

test("a newer run of another workflow or of another branch does not hide a QA run from the sweep", async t => {
  // The other run ended too long ago for the sweep, so only the filter reads it.
  const other = { ...recentQa.run, id: 5, run_number: 9, updated_at: "2026-12-01T00:00:00Z" };
  for (const change of [{ workflow_id: 5 }, { head_branch: "qa/other" }]) {
    const { code, posts } = await runScript(t, recentQa, { sweep: [{ ...other, ...change }, recentQa.run] });
    assert.deepEqual([code, posts], [0, [RERUN_QA]], JSON.stringify(change));
  }
  const hidden = await runScript(t, recentQa, { sweep: [other, recentQa.run] });
  assert.deepEqual([hidden.code, hidden.posts, hidden.log], [0, [], ""]);
});

test("the sweep does the same work after a Build with any result", async t => {
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const event = { workflow_run: { ...noRunner.run, conclusion } };
    const { code, posts, log } = await runScript(t, recentQa, { sweep: [recentQa.run], event });
    assert.deepEqual([code, posts], [0, [RERUN_QA]], conclusion);
    assert.ok(!log.includes(noRunner.run.id), log);
  }
});

test("a second sweep with an old list does not re-run the same run again", async t => {
  const { code, posts, log } = await runScript(t, recentQa, { sweep: [recentQa.run], state: { attempt: 2 } });
  assert.deepEqual([code, posts], [0, []]);
  assert.match(log, /already has a newer attempt/);
});

test("only the sweep handles a Build run of a qa/* branch", async t => {
  const qaBuild = { ...recentQa, run: { ...recentQa.run, workflow_id: build.workflow_id } };
  const direct = await runScript(t, qaBuild);
  assert.deepEqual([direct.code, direct.posts], [0, []]);
  assert.match(direct.log, /the sweep handles QA run 52334512309/);
  assert.deepEqual((await runScript(t, qaBuild, { sweep: [qaBuild.run] })).posts, [RERUN_QA]);

  // The sweep does not see a pull request, so its Build run keeps the direct path, also from a qa/* branch.
  const pull = { ...pullRequest, run: { ...pullRequest.run, head_branch: "qa/pull" } };
  assert.deepEqual((await runScript(t, pull)).posts, ["actions/runs/51023933028/rerun-failed-jobs"]);
});

test("the sweep keeps API requests for the other workflows", async t => {
  const low = await runScript(t, recentQa, { sweep: [recentQa.run], requestsLeft: KEEP_REQUESTS - 1 });
  assert.deepEqual([low.code, low.posts], [0, []]);
  assert.match(low.log, /^::warning::The sweep stopped before run 52334512309: only 299 API requests/);
  assert.deepEqual((await runScript(t, recentQa, { sweep: [recentQa.run], requestsLeft: KEEP_REQUESTS })).posts, [RERUN_QA]);
});

test("the workflow has minimal permissions and checks out only main", () => {
  const workflow = readFileSync(".github/workflows/rerun-unacquired.yml", "utf8");
  assert.match(workflow, /^permissions: \{\}$/m);
  const [, direct, sweep] = workflow.split(/^ {2}(?:build|sweep):$/m);
  const permissions = text => [...text.matchAll(/^ {6}([\w-]+): (read|write)\b/gm)].map(([, name, level]) => `${name}: ${level}`);
  assert.deepEqual(permissions(direct), ["actions: write", "checks: read", "contents: read", "pull-requests: read"]);
  assert.deepEqual(permissions(sweep), ["actions: write", "checks: read", "contents: read"]);
  for (const text of [direct, sweep]) {
    assert.deepEqual(text.match(/^ +ref: .+$/gm)?.map(line => line.trim()), ["ref: main"]);
    assert.equal(text.match(/uses: /g)?.length, 1);
    assert.equal(text.match(/uses: actions\/checkout@/g)?.length, 1);
  }
  assert.match(readFileSync(".github/workflows/build.yml", "utf8"), /^name: Build$/m);
});

test("the sweep runs after each Build, one at a time", () => {
  const workflow = readFileSync(".github/workflows/rerun-unacquired.yml", "utf8");
  const [head, direct, sweep] = workflow.split(/^ {2}(?:build|sweep):$/m);
  assert.match(head, /workflow_run:\n +workflows: \[Build\]\n +types: \[completed\]\n +schedule:/);
  // A condition or a dependency on the other job would stop the sweep after a green or cancelled Build.
  assert.doesNotMatch(sweep, /^ {4}(if|needs):/m);
  assert.match(sweep, /concurrency:\n +group: rerun-unacquired-qa\n +cancel-in-progress: false/);
  assert.match(sweep, /run: node \.github\/ci\/rerun-unacquired\.mjs sweep$/m);
  assert.match(direct, /if: github\.event\.workflow_run\.conclusion == 'failure' && github\.event\.workflow_run\.event != 'repository_dispatch'$/m);
  assert.match(direct, /group: rerun-unacquired-\$\{\{ github\.event\.workflow_run\.id \}\}$/m);
  assert.match(direct, /run: node \.github\/ci\/rerun-unacquired\.mjs$/m);
});
