// Decides if a pull request can skip the Visual job, which needs two macOS runners.
// Every doubt runs Visual: an unknown file, an incomplete list or an API error.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// The visual specs open the frontend in Vite with src/harness/mock-ipc.ts, so no Rust code runs.
// Do not add all of src-tauri: the frontend imports icons from there.
const RUST = /^(src-tauri|crates)\/.+\.(rs|toml|lock)$/;

export const isRust = path => RUST.test(path);

/** `event` is the pull_request of the event. `get` reads a path of the repository API. */
export async function decide(event, get) {
  const pull = await get(`pulls/${event.number}`);
  if (pull.head.sha !== event.head.sha) return { skip: false, reason: "The pull request has a newer commit." };
  const files = [];
  for (let page = 1; files.length < pull.changed_files; page++) {
    const next = await get(`pulls/${event.number}/files?per_page=100&page=${page}`);
    if (!next.length) break;
    files.push(...next);
  }
  // GitHub lists at most 3000 files.
  if (!files.length || files.length !== pull.changed_files) return { skip: false, reason: "The list of files is not complete." };
  for (const { filename, previous_filename: previous, status } of files) {
    const paths = status === "renamed" ? [filename, previous] : [filename];
    if (!paths.every(path => path && isRust(path))) {
      return { skip: false, reason: `Not only Rust files: ${JSON.stringify(paths.find(path => !path || !isRust(path)) ?? null)}.` };
    }
  }
  return { skip: true, reason: "The pull request changes only Rust files, which the visual specs do not use." };
}

async function main(env) {
  const { pull_request: event } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const get = async path => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
    return response.json();
  };
  const { skip, reason, warn } = await decide(event, get).catch(error => ({ skip: false, warn: true, reason: `The API failed. ${error.message}` }));
  appendFileSync(env.GITHUB_OUTPUT, `skip=${skip}\n`);
  console.log(`${warn ? "::warning::" : ""}${skip ? "Visual is skipped" : "Visual runs"}: ${reason}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env);
