// Decides if a finished Build run gets a re-run of its failed jobs, and starts it.
// The only reason to re-run is that GitHub found no runner for any job that did not pass.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// GitHub drops a job after 15 to 19 minutes without a runner, so each attempt
// is also the wait before the next one. Six attempts wait for 1.5 to 2 hours.
export const MAX_ATTEMPTS = 6;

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

async function neverStarted(get, job) {
  if (job.conclusion !== "cancelled" || job.runner_id !== 0 || job.steps.length) return false;
  const annotations = await get(`check-runs/${job.id}/annotations?per_page=100`);
  return annotations.some(({ message }) => message.startsWith(NOT_ACQUIRED));
}

async function isCurrent(get, run) {
  if (run.event === "push") {
    return run.head_branch === "main" && (await get("git/ref/heads/main")).object.sha === run.head_sha;
  }
  const head = run.head_repository;
  if (!head) return false;
  const pulls = await get(`pulls?state=open&per_page=100&head=${encodeURIComponent(`${head.owner.login}:${run.head_branch}`)}`);
  return pulls.some(pull => pull.head.sha === run.head_sha && pull.head.repo?.full_name === head.full_name);
}

/**
 * `run` is the workflow_run of the event. `get` reads a path of the repository API.
 * An API error throws, so a doubt never becomes a re-run.
 */
export async function decide(run, get) {
  if (run.event !== "push" && run.event !== "pull_request") return skip(`A ${run.event} run is never re-run.`);
  if (run.conclusion !== "failure") return skip(`The run ended as ${run.conclusion}, not as failure.`);

  const failed = (await allJobs(get, run)).filter(job => job.conclusion !== "success" && job.conclusion !== "skipped");
  if (!failed.length) return skip("No job failed.");
  if (failed.some(job => !job.conclusion)) throw new Error("The jobs API still shows an unfinished job. Re-run this workflow.");
  for (const job of failed) {
    if (!await neverStarted(get, job)) return skip(`Not only a missing runner: ${names([job])} ended as ${job.conclusion}.`);
  }

  // A re-run joins the concurrency group of its ref and cancels the run in progress there.
  // Read the state of the ref last, just before the re-run.
  const branch = encodeURIComponent(run.head_branch);
  const { workflow_runs: runs } = await get(`actions/workflows/${run.workflow_id}/runs?per_page=100&branch=${branch}`);
  const active = runs.find(other => other.id !== run.id && other.status !== "completed" &&
    other.head_repository?.full_name === run.head_repository?.full_name);
  if (active) return skip(`Run ${active.id} is active on the same ref.`);
  if ((await get(`actions/runs/${run.id}`)).run_attempt !== run.run_attempt) return skip("The run already has a newer attempt.");
  if (!await isCurrent(get, run)) return skip("The commit is not the tip of main or the head of an open pull request.");

  const missing = `GitHub found no runner for ${names(failed)}`;
  return run.run_attempt < MAX_ATTEMPTS
    ? { action: "rerun", reason: `${missing}. This starts attempt ${run.run_attempt + 1} of ${MAX_ATTEMPTS}.` }
    : { action: "limit", reason: `${missing} in attempt ${run.run_attempt}. The limit is ${MAX_ATTEMPTS} attempts, so the Build run stays red. No test failed. Re-run its failed jobs by hand when GitHub has macOS capacity.` };
}

async function main(env) {
  const { workflow_run: run } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const request = async (path, method = "GET") => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
    return method === "GET" ? response.json() : null;
  };
  const { action, reason } = await decide(run, request);
  if (action === "rerun") await request(`actions/runs/${run.id}/rerun-failed-jobs`, "POST");
  const title = { skip: "No re-run", rerun: "Failed jobs re-run", limit: "Re-run limit reached" }[action];
  appendFileSync(env.GITHUB_STEP_SUMMARY,
    `### ${title}\n\n${reason}\n\n[Build run ${run.id}, attempt ${run.run_attempt}](${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${run.id}/attempts/${run.run_attempt})\n`);
  console.log(`${action === "limit" ? "::error::" : ""}${title}: ${reason}`);
  if (action === "limit") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env);
