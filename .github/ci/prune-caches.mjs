// Deletes the old Rust caches of main and shows what is left in the cache.
// A change of Rust or of a Cargo.lock starts a new entry, and nothing reads the
// one before it again. In December 2026 six old entries used 6 GB of the 10 GB of the repository.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAIN = "refs/heads/main";

// rust-cache adds the hash of the environment and the hash of the lock files.
// release-caches.test.mjs compares this list with build.yml.
export const RUST_CACHES = [
  "v1-rust-ubuntu-22.04-lint-rust-Linux-x64",
  "v1-rust-ubuntu-22.04-test-Linux-x64",
  "v1-rust-windows-2025-lint-rust-windows-Windows_NT-x64",
  "v1-rust-windows-2025-test-windows-Windows_NT-x64",
  "v1-rust-release-aarch64-apple-darwin-build-artifacts-Darwin-arm64",
  "v1-rust-release-x86_64-apple-darwin-build-intel-macos-Darwin-arm64",
  "v1-rust-release-x86_64-pc-windows-msvc-build-artifacts-Windows_NT-x64",
  "v1-rust-release-x86_64-unknown-linux-gnu-build-artifacts-Linux-x64",
];

const rustCache = key => /^(.+)-[0-9a-f]{8}-[0-9a-f]{8}$/.exec(key)?.[1];

/** The entries of main in RUST_CACHES that have a newer entry of the same cache. */
export function oldRustCaches(caches) {
  const newest = new Map();
  const old = [];
  const byAge = caches.filter(cache => cache.ref === MAIN && RUST_CACHES.includes(rustCache(cache.key)))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  for (const cache of byAge) {
    const name = rustCache(cache.key);
    if (newest.has(name)) old.push(cache);
    else newest.set(name, cache);
  }
  return old;
}

const megabytes = caches => Math.round(caches.reduce((sum, cache) => sum + cache.size_in_bytes, 0) / 1e6);

/** The Markdown table of the space in use before and after the prune. */
export function report(caches, deleted) {
  const groups = {
    "Headroom runtimes of main": cache => cache.ref === MAIN && cache.key.startsWith("headroom-runtime-"),
    "Release Rust caches of main": cache => cache.ref === MAIN && cache.key.startsWith("v1-rust-release-"),
    "Other Rust caches of main": cache => cache.ref === MAIN && cache.key.startsWith("v1-rust-"),
    "Other caches of main": cache => cache.ref === MAIN,
    "Caches of other branches and pull requests": () => true,
  };
  const row = (name, before) => {
    const after = before.filter(cache => !deleted.includes(cache));
    return `| ${name} | ${before.length} | ${megabytes(before)} | ${after.length} | ${megabytes(after)} |`;
  };
  let rest = caches;
  const rows = Object.entries(groups).map(([name, matches]) => {
    const group = rest.filter(matches);
    rest = rest.filter(cache => !matches(cache));
    return row(name, group);
  });
  return ["| Caches | Entries before | MB before | Entries after | MB after |", "| --- | --- | --- | --- | --- |",
    ...rows, row("Total (GitHub keeps 10,000 MB)", caches)].join("\n");
}

async function main(env) {
  const request = async (path, method = "GET") => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/caches${path}`, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    });
    // GitHub can remove an entry between the list and the delete.
    if (method === "DELETE" && response.status === 404) return null;
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
    return method === "GET" ? response.json() : null;
  };
  // An entry can move to the next page between two requests, so the API can list it twice.
  const byId = new Map();
  for (let page = 1; ; page++) {
    const body = await request(`?per_page=100&sort=created_at&direction=asc&page=${page}`);
    for (const cache of body.actions_caches) byId.set(cache.id, cache);
    if (!body.actions_caches.length || byId.size >= body.total_count) break;
  }
  const caches = [...byId.values()];
  const old = oldRustCaches(caches);
  for (const cache of old) {
    await request(`/${cache.id}`, "DELETE");
    console.log(`Deleted ${cache.key} (${megabytes([cache])} MB, created ${cache.created_at})`);
  }
  const table = report(caches, old);
  console.log(table);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `### Cache space\n\n${table}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env);
