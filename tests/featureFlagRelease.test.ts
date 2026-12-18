import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../.github/scripts/feature-flag-release.sh", import.meta.url));
const unix = { skip: process.platform === "win32" ? "The workflow step uses Bash on Linux" : false };

const PUBLISHED = '{"schema":1,"revision":2,"flags":{"workspaceTabs":false}}\n';

// A gh that answers like GitHub: GH_VIEW is ok, missing or error, GH_ASSETS
// lists the assets of the release, and GH_DOWNLOAD is the published file or
// fail. Each call goes to $LOG.
const GH = `#!/bin/bash
set -eu
printf '%s\\n' "$*" >> "$LOG"
case "$1 $2" in
  "release view")
    case "$GH_VIEW" in
      missing) echo "release not found" >&2; exit 1 ;;
      error) echo "HTTP 502: Bad Gateway (https://api.github.com/graphql)" >&2; exit 1 ;;
      *) [ -z "$GH_ASSETS" ] || printf '%s\\n' $GH_ASSETS ;;
    esac
    ;;
  "release download")
    if [ "$GH_DOWNLOAD" = fail ]; then echo "HTTP 500: Internal Server Error" >&2; exit 1; fi
    while [ "$1" != --output ]; do shift; done
    cp "$GH_DOWNLOAD" "$2"
    ;;
  "release upload"|"release create") ;;
  *) echo "unexpected gh $*" >&2; exit 64 ;;
esac
`;

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function run(
  args: string[],
  { view = "ok", assets = "", download = "published" }: { view?: string; assets?: string; download?: string } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "halv-flag-release-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH);
    chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(join(root, "published"), PUBLISHED);
    writeFileSync(join(root, "feature-flags.json"), '{"schema":1,"revision":3,"flags":{}}\n');
    const log = join(root, "log");
    const output = join(root, "output");
    writeFileSync(log, "");
    writeFileSync(output, "");
    const result = spawnSync("bash", [script, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        LOG: log,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "halv-ai/halv",
        GITHUB_SHA: "0123456789abcdef",
        RELEASE_TAG: "feature-flags",
        MANIFEST: "feature-flags.json",
        GH_VIEW: view,
        GH_ASSETS: assets,
        GH_DOWNLOAD: download === "fail" ? "fail" : join(root, "published"),
      },
    });
    const baseline = join(root, "published.json");
    return {
      status: result.status,
      stderr: result.stderr,
      calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      output: readFileSync(output, "utf8"),
      baseline: existsSync(baseline) ? readFileSync(baseline, "utf8") : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const writes = (calls: string[]) => calls.filter((call) => /^release (upload|create)/.test(call));

test("the baseline is a first publication only when GitHub confirms that there is none", unix, () => {
  const noRelease = run(["baseline", "published.json"], { view: "missing" });
  assert.equal(noRelease.status, 0, noRelease.stderr);
  assert.equal(noRelease.output, "state=no-release\nsha256=\n");
  assert.equal(noRelease.baseline, null);

  const noAsset = run(["baseline", "published.json"], { assets: "other.txt" });
  assert.equal(noAsset.status, 0, noAsset.stderr);
  assert.equal(noAsset.output, "state=no-asset\nsha256=\n");
});

test("the baseline downloads the published manifest and records its digest", unix, () => {
  const result = run(["baseline", "published.json"], { assets: "other.txt feature-flags.json" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `state=present\nsha256=${sha256(PUBLISHED)}\n`);
  assert.equal(result.baseline, PUBLISHED);
});

test("a read error stops the check instead of counting as a first publication", unix, () => {
  const viewFails = run(["baseline", "published.json"], { view: "error" });
  assert.notEqual(viewFails.status, 0);
  assert.match(viewFails.stderr, /published revision is unknown/);
  assert.match(viewFails.stderr, /HTTP 502/);
  assert.equal(viewFails.output, "");

  // The release holds a manifest, but its download fails.
  const downloadFails = run(["baseline", "published.json"], {
    assets: "feature-flags.json",
    download: "fail",
  });
  assert.notEqual(downloadFails.status, 0);
  assert.match(downloadFails.stderr, /revision is unknown/);
  assert.equal(downloadFails.output, "");
  assert.equal(downloadFails.baseline, null);
});

test("the publish replaces the asset only when it is still the validated one", unix, () => {
  const replaced = run(["publish", "feature-flags.json", "present", sha256(PUBLISHED)], {
    assets: "feature-flags.json",
  });
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.deepEqual(writes(replaced.calls), [
    "release upload feature-flags feature-flags.json --repo halv-ai/halv --clobber",
  ]);

  const changed = run(["publish", "feature-flags.json", "present", sha256("revision 9")], {
    assets: "feature-flags.json",
  });
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /changed since the check/);
  assert.deepEqual(writes(changed.calls), []);

  for (const options of [{ assets: "feature-flags.json", download: "fail" }, { view: "error" }]) {
    const unknown = run(["publish", "feature-flags.json", "present", sha256(PUBLISHED)], options);
    assert.notEqual(unknown.status, 0, JSON.stringify(options));
    assert.deepEqual(writes(unknown.calls), [], JSON.stringify(options));
  }

  const noDigest = run(["publish", "feature-flags.json", "present"], { assets: "feature-flags.json" });
  assert.notEqual(noDigest.status, 0);
  assert.deepEqual(writes(noDigest.calls), []);
});

test("a first publication never overwrites a manifest that appeared since the check", unix, () => {
  const created = run(["publish", "feature-flags.json", "no-release"], { view: "missing" });
  assert.equal(created.status, 0, created.stderr);
  assert.equal(writes(created.calls).length, 1);
  assert.match(writes(created.calls)[0], /^release create feature-flags feature-flags.json .*--prerelease --latest=false/);

  const added = run(["publish", "feature-flags.json", "no-asset"], { assets: "" });
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(writes(added.calls), ["release upload feature-flags feature-flags.json --repo halv-ai/halv"]);

  for (const [expected, options] of [
    ["no-release", { assets: "feature-flags.json" }],
    ["no-asset", { assets: "feature-flags.json" }],
    ["no-release", { assets: "" }],
  ] as const) {
    const raced = run(["publish", "feature-flags.json", expected], options);
    assert.notEqual(raced.status, 0, expected);
    assert.match(raced.stderr, /Run the workflow again/);
    assert.deepEqual(writes(raced.calls), [], expected);
  }
});
