// Sends the jobs that got no runner back to the queue, in a Build run or in a QA run of a qa/* branch.
// A Build run gets a re-run only when GitHub found no runner for any job that did not pass.
// In a QA run, a job without a runner also gets a re-run when another job failed. The other job does not.
// When a person cancelled another job of the QA run, no job gets a re-run.
//
// Without an argument, the script handles the Build run of the event. With "sweep", it handles all recent QA runs.
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// GitHub accepts at most 50 re-runs of a run:
// https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs
export const MAX_ATTEMPTS = 51;
export const WARN_BELOW = 6;
// GITHUB_TOKEN gets 1,000 requests per hour for the whole repository. A sweep leaves this many for the other workflows.
export const KEEP_REQUESTS = 300;

const HOUR = 3_600_000;

const NOT_ACQUIRED = "The job was not acquired by Runner of type hosted";

const skip = reason => ({ action: "skip", reason });
// A pull request can set the job names, so remove what a log command or Markdown needs.
const names = jobs => jobs.map(job => job.name.replace(/[^\w (),./-]/g, "")).join(", ");

async function allJobs(get, run) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const body = await get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`);
    jobs.push(...body.jobs);
    if (!body.jobs.length || jobs.length >= body.total_count) return jobs;
  }
}

// The jobs API can lag behind the end of the run. No later event starts this
// workflow again, so wait for the API before the error.
async function finishedJobs(get, run, wait) {
  for (let read = 1; ; read++) {
    const jobs = await allJobs(get, run);
    if (jobs.every(job => job.conclusion)) return jobs;
    if (read === 4) throw new Error("The jobs API still shows an unfinished job. Re-run this workflow.");
    await wait(10_000);
  }
}

async function neverStarted(get, run, job) {
  if (job.conclusion !== "cancelled" || job.runner_id !== 0 || job.steps.length) return false;
  // The re-run of one job copies the other jobs to the new attempt with new ids and without annotations.
  // The copy keeps its times, so they lead to the job that has the annotations.
  for (let attempt = run.run_attempt, { id } = job; ;) {
    const annotations = await get(`check-runs/${id}/annotations?per_page=100`);
    if (annotations.length) return annotations.some(({ message }) => message.startsWith(NOT_ACQUIRED));
    if (--attempt < 1) return false;
    const original = (await allJobs(get, { ...run, run_attempt: attempt })).find(other =>
      other.name === job.name && other.started_at === job.started_at && other.completed_at === job.completed_at);
    if (!original) return false;
    id = original.id;
  }
}

const isQa = run => run.event === "push" && run.head_branch.startsWith("qa/") &&
  run.head_repository?.full_name === run.repository.full_name;

async function isCurrent(get, run) {
  if (isQa(run)) {
    const refs = await get(`git/matching-refs/heads/${run.head_branch.split("/").map(encodeURIComponent).join("/")}`);
    return refs.some(({ ref }) => ref === `refs/heads/${run.head_branch}`);
  }
  if (run.event === "push") {
    return run.head_branch === "main" && (await get("git/ref/heads/main")).object.sha === run.head_sha;
  }
  const head = run.head_repository;
  if (!head) return false;
  const pulls = await get(`pulls?state=open&per_page=100&head=${encodeURIComponent(`${head.owner.login}:${run.head_branch}`)}`);
  return pulls.some(pull => pull.head.sha === run.head_sha && pull.head.repo?.full_name === head.full_name);
}

/**
 * `run` is a finished workflow run. `get` reads a path of the repository API.
 * `path` in the result is the API path that starts the re-run.
 * An API error throws, so a doubt never becomes a re-run.
 */
export async function decide(run, get, wait = sleep) {
  if (run.event !== "push" && run.event !== "pull_request") return skip(`A ${run.event} run is never re-run.`);
  if (run.conclusion !== "failure") return skip(`The run ended as ${run.conclusion}, not as failure.`);

  const failed = (await finishedJobs(get, run, wait)).filter(job => job.conclusion !== "success" && job.conclusion !== "skipped");
  if (!failed.length) return skip("No job failed.");
  const missing = [];
  const others = [];
  for (const job of failed) (await neverStarted(get, run, job) ? missing : others).push(job);
  const blocker = isQa(run) && missing.length ? others.find(job => job.conclusion === "cancelled") : others[0];
  if (blocker) return skip(`Not only a missing runner: ${names([blocker])} ended as ${blocker.conclusion}.`);

  // A re-run of Build joins the concurrency group of its event and ref and cancels the run in progress there.
  // Other events have other groups. A release can wait on main for hours and must not stop a re-run.
  // Read the state of the ref last, just before the re-run.
  const branch = encodeURIComponent(run.head_branch);
  const { workflow_runs: runs } = await get(`actions/workflows/${run.workflow_id}/runs?per_page=100&branch=${branch}`);
  if (isQa(run)) {
    // The tip of a qa/* branch can move while the older run still counts, for example after a push of evidence.
    const newer = runs.find(other => other.run_number > run.run_number);
    if (newer) return skip(`Run ${newer.id} of the same workflow is newer on this branch.`);
  } else {
    const active = runs.find(other => other.id !== run.id && other.status !== "completed" && other.event === run.event &&
      other.head_repository?.full_name === run.head_repository?.full_name);
    if (active) return skip(`Run ${active.id} is active on the same ref.`);
  }
  if ((await get(`actions/runs/${run.id}`)).run_attempt !== run.run_attempt) return skip("The run already has a newer attempt.");
  if (!await isCurrent(get, run)) {
    return skip(isQa(run) ? "The qa/* branch is gone." : "The commit is not the tip of main or the head of an open pull request.");
  }

  const cause = `GitHub found no runner for ${names(missing)}`;
  const left = MAX_ATTEMPTS - run.run_attempt;
  if (left < 1) {
    return { action: "limit", reason: `${cause} in attempt ${run.run_attempt}. GitHub accepts no more re-runs of a run, so this run stays red. Push the branch again or start a new run when GitHub has macOS capacity.` };
  }
  // GitHub re-runs one job at a time while another job must stay red. The job that waits the longest goes first.
  const oldest = missing.reduce((a, b) => b.completed_at < a.completed_at ? b : a);
  const started = others.length
    ? `This starts only ${names([oldest])} again, in attempt ${run.run_attempt + 1} of ${MAX_ATTEMPTS}. ${names(others)} did not pass and stays as it is.`
    : `This starts attempt ${run.run_attempt + 1} of ${MAX_ATTEMPTS}.`;
  const warn = left < WARN_BELOW;
  return {
    action: "rerun", warn,
    path: others.length ? `actions/jobs/${oldest.id}/rerun` : `actions/runs/${run.id}/rerun-failed-jobs`,
    reason: `${cause}. ${started}${warn ? ` GitHub accepts only ${left - 1} more re-runs of this run after this one.` : ""}`,
  };
}

// A run that waits for a runner ends again and again, so a run that ended earlier than this is abandoned.
async function failedQaRuns(get, now) {
  const runs = [];
  const created = new Date(now - 30 * 24 * HOUR).toISOString().slice(0, 10);
  for (let page = 1; ; page++) {
    const body = await get(`actions/runs?event=push&status=failure&created=${encodeURIComponent(`>=${created}`)}&per_page=100&page=${page}`);
    runs.push(...body.workflow_runs);
    if (!body.workflow_runs.length || runs.length >= body.total_count) break;
  }
  // decide() refuses a run that has a newer run. Drop it here to save the requests for its jobs.
  return runs.filter(run => isQa(run) && now - Date.parse(run.updated_at) < 24 * HOUR && !runs.some(other =>
    other.workflow_id === run.workflow_id && other.head_branch === run.head_branch && other.run_number > run.run_number));
}

async function main(env, mode) {
  let requestsLeft = Infinity;
  const request = async (path, method = "GET") => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    });
    requestsLeft = Number(response.headers.get("x-ratelimit-remaining") ?? Infinity);
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
    return method === "GET" ? response.json() : null;
  };
  const handle = async run => {
    const { action, reason, path, warn } = await decide(run, request);
    if (action === "rerun") await request(path, "POST");
    const title = { skip: "No re-run", rerun: "Jobs without a runner re-run", limit: "Re-run limit reached" }[action];
    appendFileSync(env.GITHUB_STEP_SUMMARY,
      `### ${title}\n\n${reason}\n\n[Run ${run.id}, attempt ${run.run_attempt}](${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${run.id}/attempts/${run.run_attempt})\n\n`);
    // The result of this workflow shows on the tip of main, so only a run of main makes it red.
    const red = action === "limit" && run.event === "push" && run.head_branch === "main";
    console.log(`${red ? "::error::" : action === "limit" || warn ? "::warning::" : ""}${title}: run ${run.id}. ${reason}`);
    if (red) process.exitCode = 1;
  };
  if (mode !== "sweep") {
    const { workflow_run: finished } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    // Two requests for one run make GitHub refuse the second, so only the sweep handles a Build run of a qa/* branch.
    if (isQa(finished)) return console.log(`No re-run here: the sweep handles QA run ${finished.id}.`);
    return handle(finished);
  }

  for (const run of await failedQaRuns(request, Date.now())) {
    if (requestsLeft < KEEP_REQUESTS) {
      return console.log(`::warning::The sweep stopped before run ${run.id}: only ${requestsLeft} API requests are left in this hour.`);
    }
    try {
      await handle(run);
    } catch (error) {
      // One run must not stop the others. The next sweep tries again.
      console.log(`::warning::Run ${run.id}: ${error.message}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env, process.argv[2]);
