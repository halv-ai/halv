import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

import {
  FAILURE_CODES,
  HISTORY_NOT_CHECKED_NOTE,
  MIN_ALIVE_AFTER_HOOK_SECONDS,
  crashReportAppVersion,
  earlierSessionReopened,
  evaluateRun,
  failedOnlyWith,
  formatVerdict,
  hostsBlockLines,
  newHalvCrashReports,
  parseSha256Sums,
  readCliMarkers,
  revokedAccessLines,
  signedByTeam,
  spctlAcceptsNotarized,
  updateHistoryCheck,
  verifyUpdaterSignature,
} from "../scripts/smoke-signed-macos-lib.mjs";

const PROFILE = "/Users/runner/work/_temp/h-a1";

function passingRun() {
  return {
    expectedVersion: "1.0.5",
    appVersion: "1.0.5",
    signatureChecks: [
      { name: "codesign", ok: true, details: "codesign" },
      { name: "team", ok: true, details: "team" },
      { name: "spctl", ok: true, details: "spctl" },
      { name: "stapler", ok: true, details: "stapler" },
    ],
    sendDone: true,
    hookRan: true,
    promptReceived: true,
    aliveAfterHookSeconds: (MIN_ALIVE_AFTER_HOOK_SECONDS + 5) as number | null,
    appExited: false,
    crashReports: [] as string[],
    revokedAccessLines: [] as string[],
    windowErrorSeen: false,
    historyPresent: null as boolean | null,
  };
}

// The updated app of an update run, judged like smoke-signed-macos.mjs does:
// the bundle of the updater archive, and the history check of the sessions
// that started after the update.
function updatedRun(
  sessions: { id: string; mode: string }[],
  earlierSessionId: string | null,
  changes: Partial<ReturnType<typeof passingRun>> = {},
) {
  return {
    ...passingRun(),
    updaterBundle: true,
    ...updateHistoryCheck(sessions, earlierSessionId),
    ...changes,
  };
}

function failingCheck(name: string) {
  return passingRun().signatureChecks.map((check) =>
    check.name === name ? { ...check, ok: false, details: `${name}: failed` } : check,
  );
}

function codes(run: ReturnType<typeof passingRun>) {
  return evaluateRun(run).failures.map((failure: { code: string }) => failure.code);
}

test("a run with the hook, the prompt and a live app passes", () => {
  const verdict = evaluateRun(passingRun());
  assert.equal(verdict.passed, true);
  assert.deepEqual(verdict.failures, []);
});

test("a new Halv crash report fails the run", () => {
  const run = { ...passingRun(), crashReports: ["halv-2026-12-02-221527.ips"] };
  assert.deepEqual(codes(run), [FAILURE_CODES.crash]);
});

test("a revoked access line about the profile fails the run", () => {
  const run = {
    ...passingRun(),
    revokedAccessLines: [
      `2026-12-02 22:15:22.983 Df kernel[0:dfba410] (Sandbox) syspolicyd[252] revoked access to ${PROFILE}/Library/Application Support/ai.halv.app/halv.sqlite3-shm`,
    ],
  };
  assert.deepEqual(codes(run), [FAILURE_CODES.revoked]);
});

test("a run where the hook never ran fails", () => {
  const run = { ...passingRun(), hookRan: false, aliveAfterHookSeconds: null };
  assert.deepEqual(codes(run), [FAILURE_CODES.hook]);
});

test("a run where the prompt never reached the CLI fails", () => {
  const run = { ...passingRun(), promptReceived: false };
  assert.deepEqual(codes(run), [FAILURE_CODES.prompt]);
});

test("an app that ends less than 20 s after the hook fails", () => {
  const run = { ...passingRun(), aliveAfterHookSeconds: 1, appExited: true };
  assert.deepEqual(codes(run), [FAILURE_CODES.exited]);
  const edge = { ...passingRun(), aliveAfterHookSeconds: MIN_ALIVE_AFTER_HOOK_SECONDS - 1 };
  assert.deepEqual(codes(edge), [FAILURE_CODES.exited]);
  const enough = { ...passingRun(), aliveAfterHookSeconds: MIN_ALIVE_AFTER_HOOK_SECONDS };
  assert.deepEqual(codes(enough), []);
});

test("an app that ends before the hook fails as exited and hook-not-run", () => {
  const run = {
    ...passingRun(),
    sendDone: false,
    hookRan: false,
    promptReceived: false,
    aliveAfterHookSeconds: null,
    appExited: true,
  };
  assert.deepEqual(codes(run), [
    FAILURE_CODES.ui,
    FAILURE_CODES.hook,
    FAILURE_CODES.prompt,
    FAILURE_CODES.exited,
  ]);
});

test("a version that is not the tag version fails", () => {
  assert.deepEqual(codes({ ...passingRun(), appVersion: "1.0.4" }), [FAILURE_CODES.version]);
  assert.deepEqual(codes({ ...passingRun(), appVersion: null as unknown as string }), [
    FAILURE_CODES.version,
  ]);
});

test("the window error boundary fails the run", () => {
  assert.deepEqual(codes({ ...passingRun(), windowErrorSeen: true }), [FAILURE_CODES.windowError]);
});

test("a failed signature check fails the run", () => {
  const run = passingRun();
  run.signatureChecks[2] = { name: "spctl", ok: false, details: "spctl: rejected" };
  assert.deepEqual(codes(run), [FAILURE_CODES.signature]);
});

test("update: no agent session of the stable version means the history is not checked", () => {
  // The stable version crashed or its prompt did not arrive: no session id.
  const run = updatedRun([{ id: "new", mode: "new" }], null);
  const verdict = evaluateRun(run);
  assert.equal(verdict.passed, true);
  assert.deepEqual(verdict.failures, []);
  assert.equal(run.historyPresent, null);
  assert.equal(
    HISTORY_NOT_CHECKED_NOTE,
    "history not checked: the stable version did not create an agent session",
  );
  assert.deepEqual(verdict.notes, [HISTORY_NOT_CHECKED_NOTE]);
  assert.match(formatVerdict("update", verdict), /- note: history not checked: the stable version/);
});

test("update: without a stable session, the updated app still has to pass everything else", () => {
  const broken: [Partial<ReturnType<typeof passingRun>>, string][] = [
    [{ appVersion: "1.0.4" }, FAILURE_CODES.version],
    [{ sendDone: false }, FAILURE_CODES.ui],
    [{ hookRan: false, aliveAfterHookSeconds: null }, FAILURE_CODES.hook],
    [{ promptReceived: false }, FAILURE_CODES.prompt],
    [{ aliveAfterHookSeconds: 1, appExited: true }, FAILURE_CODES.exited],
    [{ crashReports: ["halv-2026-12-03-101500.ips"] }, FAILURE_CODES.crash],
    [{ revokedAccessLines: ["kernel (Sandbox) syspolicyd revoked access to x"] }, FAILURE_CODES.revoked],
    [{ windowErrorSeen: true }, FAILURE_CODES.windowError],
    [{ signatureChecks: failingCheck("codesign") }, FAILURE_CODES.signature],
    [{ signatureChecks: failingCheck("team") }, FAILURE_CODES.signature],
    [{ signatureChecks: failingCheck("spctl") }, FAILURE_CODES.signature],
  ];
  for (const [changes, code] of broken) {
    const verdict = evaluateRun(updatedRun([], null, changes));
    assert.equal(verdict.notes.includes(HISTORY_NOT_CHECKED_NOTE), true, code);
    assert.equal(verdict.passed, false, code);
    assert.ok(verdict.failures.some((failure: { code: string }) => failure.code === code), code);
  }
  const noSig = evaluateRun(
    updatedRun([], null, {
      signatureChecks: [
        ...passingRun().signatureChecks,
        { name: "updater-signature", ok: false, details: "updater signature: file signature does not verify" },
      ],
    }),
  );
  assert.deepEqual(
    noSig.failures.map((failure: { code: string }) => failure.code),
    [FAILURE_CODES.signature],
  );
});

test("update: with a stable session, an app that does not reopen it fails", () => {
  const run = updatedRun([{ id: "def", mode: "new" }], "abc");
  assert.equal(run.historyPresent, false);
  const verdict = evaluateRun(run);
  assert.equal(verdict.passed, false);
  assert.deepEqual(
    verdict.failures.map((failure: { code: string }) => failure.code),
    [FAILURE_CODES.history],
  );
  assert.deepEqual(verdict.notes, []);
  assert.equal(evaluateRun(updatedRun([{ id: "abc", mode: "resume" }], "abc")).passed, true);
});

test("update: a failed stapler check on the updater bundle is recorded, not gating", () => {
  const verdict = evaluateRun(
    updatedRun([{ id: "abc", mode: "resume" }], "abc", { signatureChecks: failingCheck("stapler") }),
  );
  assert.equal(verdict.passed, true);
  assert.deepEqual(verdict.failures, []);
  assert.deepEqual(verdict.notes, ["recorded, not gating on the updater bundle: stapler: failed"]);
});

test("fresh: a failed stapler check on the app of the DMG fails the run", () => {
  const run = { ...passingRun(), signatureChecks: failingCheck("stapler") };
  assert.deepEqual(codes(run), [FAILURE_CODES.signature]);
  // Only the updated app of an update run records it.
  assert.deepEqual(codes({ ...run, updaterBundle: false }), [FAILURE_CODES.signature]);
});

test("recorded notes never make a failed run pass", () => {
  const verdict = evaluateRun({
    ...passingRun(),
    crashReports: ["halv-2026-12-03-101500.ips"],
    notes: ["crash reports of the stable version 1.0.4, recorded, not gating: halv-x.ips"],
  });
  assert.equal(verdict.passed, false);
  assert.deepEqual(verdict.notes, [
    "crash reports of the stable version 1.0.4, recorded, not gating: halv-x.ips",
  ]);
});

test("crashReportAppVersion reads the version of the first line of a report", () => {
  const header =
    '{"app_name":"halv","timestamp":"2026-11-30 17:40:57.00 -0300","app_version":"1.0.4","build_version":"1.0.4","bug_type":"309","name":"halv"}\n{';
  assert.equal(crashReportAppVersion(header), "1.0.4");
  assert.equal(crashReportAppVersion('{"app_name":"halv","bug_type":"309"}'), null);
  assert.equal(crashReportAppVersion(""), null);
});

test("a missing earlier conversation after the update fails the run", () => {
  assert.deepEqual(codes({ ...passingRun(), historyPresent: false }), [FAILURE_CODES.history]);
  assert.deepEqual(codes({ ...passingRun(), historyPresent: true }), []);
});

test("the crash of v1.0.4 gives every expected failure", () => {
  const run = {
    ...passingRun(),
    expectedVersion: "1.0.4",
    appVersion: "1.0.4",
    promptReceived: false,
    aliveAfterHookSeconds: 1,
    appExited: true,
    crashReports: ["halv-2026-12-03-101500.ips"],
    revokedAccessLines: ["kernel (Sandbox) syspolicyd[252] revoked access to x"],
  };
  assert.deepEqual(codes(run), [
    FAILURE_CODES.prompt,
    FAILURE_CODES.exited,
    FAILURE_CODES.crash,
    FAILURE_CODES.revoked,
  ]);
});

test("revokedAccessLines keeps kernel and syspolicyd lines about the profile only", () => {
  const log = [
    `2026-12-02 22:15:22.983 Df kernel[0:dfba410] (Sandbox) syspolicyd[252] revoked access to ${PROFILE}/Library/Application Support/ai.halv.app/halv.sqlite3`,
    "2026-12-02 22:15:22.983 Df kernel[0:dfba410] (Sandbox) syspolicyd[252] revoked access to /Users/runner/Library/Other/app.db",
    `2026-12-02 22:15:23.000 Df someapp[12] revoked access to ${PROFILE}/x`,
    `2026-12-02 22:15:24.000 Df kernel[0:1] (Sandbox) syspolicyd[252] revoked access to /private${"/var/folders/ab/h-a1"}/Library/x`,
    "",
  ].join("\n");
  assert.equal(revokedAccessLines(log, PROFILE).length, 1);
  assert.equal(revokedAccessLines(log, "/var/folders/ab/h-a1").length, 1);
});

test("readCliMarkers reads the session, the hook and the prompt of the test CLI", () => {
  const log = [
    "10:00:01 argv=[--session-id abc --settings /x/claude-settings.json] pid=1 pwd=/p",
    "10:00:01 session=abc mode=new settings=/x/claude-settings.json",
    "10:00:01 hook SessionStart start cmd=/x/halv-agent-hook agent-hook claude",
    "10:00:02 hook SessionStart exit=0",
    "10:00:03 prompt [abc] Halv smoke prompt 1a2b3c4d",
  ].join("\n");
  assert.deepEqual(readCliMarkers(log, "Halv smoke prompt 1a2b3c4d"), {
    hookRan: true,
    hookTime: "10:00:02",
    promptReceived: true,
    promptSessionId: "abc",
    sessions: [{ id: "abc", mode: "new" }],
  });
  assert.deepEqual(readCliMarkers(log.split("\n").slice(0, 3).join("\n"), "Halv smoke prompt 1a2b3c4d"), {
    hookRan: false,
    hookTime: null,
    promptReceived: false,
    promptSessionId: null,
    sessions: [{ id: "abc", mode: "new" }],
  });
  assert.equal(readCliMarkers(log, "another prompt").promptReceived, false);
});

test("earlierSessionReopened needs the session that got the earlier prompt", () => {
  assert.equal(earlierSessionReopened([{ id: "abc", mode: "resume" }], "abc"), true);
  assert.equal(earlierSessionReopened([{ id: "abc", mode: "new" }], "abc"), true);
  assert.equal(earlierSessionReopened([{ id: "def", mode: "resume" }], "abc"), false);
  assert.equal(earlierSessionReopened([], "abc"), false);
  assert.equal(earlierSessionReopened([{ id: "abc", mode: "resume" }], null), false);
});

test("newHalvCrashReports picks new reports of Halv and its helpers", () => {
  const since = 1_000_000;
  const reports = [
    { name: "halv-2026-12-03-101500.ips", mtimeMs: since + 5, header: "" },
    { name: "halv-supervisor-2026-12-03-101501.ips", mtimeMs: since + 6, header: "" },
    { name: "halv-2026-12-01-101500.ips", mtimeMs: since - 5, header: "" },
    { name: "Safari-2026-12-03-101500.ips", mtimeMs: since + 5, header: "{\"bundleID\":\"com.apple.Safari\"}" },
    { name: "agent-2026-12-03.ips", mtimeMs: since + 5, header: "{\"app_name\":\"halv-agent-hook\"}" },
    { name: "halv-2026-12-03.diag", mtimeMs: since + 5, header: "" },
  ];
  assert.deepEqual(newHalvCrashReports(reports, since), [
    "agent-2026-12-03.ips",
    "halv-2026-12-03-101500.ips",
    "halv-supervisor-2026-12-03-101501.ips",
  ]);
});

test("spctlAcceptsNotarized needs an accepted notarized Developer ID app", () => {
  assert.equal(
    spctlAcceptsNotarized("/x/Halv.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: X"),
    true,
  );
  assert.equal(spctlAcceptsNotarized("/x/Halv.app: accepted\nsource=Developer ID"), false);
  assert.equal(spctlAcceptsNotarized("/x/Halv.app: rejected\nsource=Notarized Developer ID"), false);
});

test("parseSha256Sums reads sha256sum output", () => {
  const sums = parseSha256Sums(`${"a".repeat(64)}  Halv_1.0.4_aarch64.dmg\n${"b".repeat(64)} *latest.json\nbad line\n`);
  assert.equal(sums.get("Halv_1.0.4_aarch64.dmg"), "a".repeat(64));
  assert.equal(sums.get("latest.json"), "b".repeat(64));
  assert.equal(sums.size, 2);
});

test("hostsBlockLines points every production host to nowhere", () => {
  const lines = hostsBlockLines();
  for (const host of [
    "halv.ai",
    "api.halv.ai",
    "relay.halv.ai",
    "www.halv.ai",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
  ]) {
    assert.ok(lines.includes(`0.0.0.0 ${host}`));
    assert.ok(lines.includes(`:: ${host}`));
  }
});

// A minisign key pair and signature in the format of the Tauri updater.
function minisignFixture(file: Buffer) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const keyId = randomBytes(8);
  const keyText = `untrusted comment: minisign public key: TEST\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`;
  const digest = createHash("blake2b512").update(file).digest();
  const signature = sign(null, digest, privateKey);
  const trusted = "timestamp:1764000000\tfile:Halv.app.tar.gz";
  const globalSignature = sign(null, Buffer.concat([signature, Buffer.from(trusted)]), privateKey);
  const sigText = [
    "untrusted comment: signature from tauri secret key",
    Buffer.concat([Buffer.from("ED"), keyId, signature]).toString("base64"),
    `trusted comment: ${trusted}`,
    globalSignature.toString("base64"),
    "",
  ].join("\n");
  return {
    publicKey: Buffer.from(keyText).toString("base64"),
    signature: Buffer.from(sigText).toString("base64"),
  };
}

test("verifyUpdaterSignature accepts a good updater signature", () => {
  const file = Buffer.from("updater archive bytes");
  const fixture = minisignFixture(file);
  assert.deepEqual(verifyUpdaterSignature(file, fixture.signature, fixture.publicKey), {
    ok: true,
    reason: "signature verifies",
  });
});

test("verifyUpdaterSignature refuses changed bytes and another key", () => {
  const file = Buffer.from("updater archive bytes");
  const fixture = minisignFixture(file);
  assert.equal(
    verifyUpdaterSignature(Buffer.from("changed bytes"), fixture.signature, fixture.publicKey).ok,
    false,
  );
  const other = minisignFixture(file);
  assert.equal(verifyUpdaterSignature(file, fixture.signature, other.publicKey).ok, false);
  assert.equal(verifyUpdaterSignature(file, "bm90IGEgc2lnbmF0dXJl", fixture.publicKey).ok, false);
});

function verdictWith(codes: string[]) {
  return {
    runs: [
      {
        passed: codes.length === 0,
        failures: codes.map((code) => ({ code, message: code })),
      },
    ],
  };
}

test("failedOnlyWith accepts only the expected failure codes", () => {
  const version = [FAILURE_CODES.version];
  assert.equal(failedOnlyWith(verdictWith(version), version).ok, true);
  // A driver, install or package failure next to the expected one does not count.
  for (const other of [FAILURE_CODES.ui, FAILURE_CODES.hook, FAILURE_CODES.signature, FAILURE_CODES.crash]) {
    assert.equal(failedOnlyWith(verdictWith([FAILURE_CODES.version, other]), version).ok, false);
  }
  assert.equal(failedOnlyWith(verdictWith([FAILURE_CODES.prompt]), version).ok, false);
  assert.equal(failedOnlyWith(verdictWith([]), version).ok, false);
  assert.equal(failedOnlyWith({ runs: [] }, version).ok, false);
  assert.equal(failedOnlyWith({ passed: true, runs: [{ passed: true, failures: [] }] }, version).ok, false);
});

test("the PR negative control requires a failed step and the exact report", {
  skip: process.platform === "win32" ? "The workflow step uses Bash on macOS" : false,
}, (t) => {
  const workflow = readFileSync(new URL("../.github/workflows/package-smoke.yml", import.meta.url), "utf8");
  // Execute the actual CI step, with fixtures at the paths used by the runner.
  const block = /^      - name: Verify the expected smoke failure\r?\n(?:^        .*\r?\n)*?^        run: \|\r?\n((?:^          .*\r?\n)+)/m.exec(workflow);
  assert.ok(block, "the negative control must verify the smoke step");
  const script = block[1].replace(/^ {10}/gm, "");
  const runnerTemp = mkdtempSync(join(tmpdir(), "halv-smoke-control-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  const reportDir = join(runnerTemp, "smoke-f1");
  mkdirSync(reportDir);
  const report = join(reportDir, "verdict.json");
  const mismatch = JSON.stringify(verdictWith([FAILURE_CODES.version]));
  const cases = [
    { name: "version mismatch", outcome: "failure", verdict: mismatch, exit: 0 },
    { name: "unexpected pass", outcome: "success", verdict: mismatch, exit: 1 },
    { name: "skipped smoke", outcome: "skipped", verdict: mismatch, exit: 1 },
    { name: "wrong reason", outcome: "failure", verdict: JSON.stringify(verdictWith([FAILURE_CODES.crash])), exit: 1 },
    { name: "extra reason", outcome: "failure", verdict: JSON.stringify(verdictWith([FAILURE_CODES.version, FAILURE_CODES.crash])), exit: 1 },
    { name: "passing report", outcome: "failure", verdict: JSON.stringify(verdictWith([])), exit: 1 },
    { name: "missing report", outcome: "failure", verdict: null, exit: 2 },
    { name: "invalid JSON", outcome: "failure", verdict: "{", exit: 2 },
  ];
  for (const { name, outcome, verdict, exit } of cases) {
    rmSync(report, { force: true });
    if (verdict !== null) writeFileSync(report, verdict);
    const result = spawnSync("bash", ["-c", script], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      env: {
        PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        RUNNER_TEMP: runnerTemp,
        GITHUB_STEP_SUMMARY: join(runnerTemp, "summary"),
        SMOKE_OUTCOME: outcome,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, exit, `${name}: ${result.stdout}${result.stderr}`);
  }
});

const RELEASE_REPOSITORY_GUARD = "github.repository == 'halv-ai/halv'";

type WorkflowJob = { if: string | null; needs: string[] };

// Reads the "if" and "needs" keys of each job. It knows only the layout of
// package-smoke.yml: two spaces before a job name, four before a job key.
function workflowJobs(workflow: string): Map<string, WorkflowJob> {
  const start = workflow.search(/^jobs:\r?$/m);
  assert.notEqual(start, -1, "the workflow must have jobs");
  const jobs = new Map<string, WorkflowJob>();
  let job: WorkflowJob | null = null;
  let inNeeds = false;
  for (const line of workflow.slice(start).split(/\r?\n/).slice(1)) {
    let match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) {
      job = { if: null, needs: [] };
      jobs.set(match[1], job);
      inNeeds = false;
      continue;
    }
    if (!job) continue;
    if ((match = /^ {4}if:\s*(.+?)\s*$/.exec(line))) {
      job.if = match[1].replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
      inNeeds = false;
    } else if ((match = /^ {4}needs:\s*(.*?)\s*$/.exec(line))) {
      job.needs = match[1].replace(/^\[|\]$/g, "").split(",").map((name) => name.trim()).filter(Boolean);
      inNeeds = match[1] === "";
    } else if (inNeeds && (match = /^ {6}- ([A-Za-z0-9_-]+)\s*$/.exec(line))) {
      job.needs.push(match[1]);
    } else if (/^ {4}\S/.test(line)) {
      inNeeds = false;
    }
  }
  return jobs;
}

// Tells for each job if GitHub skips it when github.repository is not
// halv-ai/halv. A job is skipped when its condition has the repository
// guard as an "&&" term, or when it keeps the implicit success() check and
// one of its needed jobs is skipped. A status function (always(),
// cancelled(), failure()) removes the implicit check.
function skippedOutsideReleaseRepository(jobs: Map<string, WorkflowJob>): Map<string, boolean> {
  const skipped = new Map<string, boolean>();
  const visit = (name: string): boolean => {
    const known = skipped.get(name);
    if (known !== undefined) return known;
    const job = jobs.get(name);
    if (!job) throw new Error(`unknown job ${name}`);
    const condition = job.if ?? "";
    const terms = condition.includes("||") ? [] : condition.split("&&").map((term) => term.trim());
    let result: boolean;
    if (terms.includes(RELEASE_REPOSITORY_GUARD)) result = true;
    else if (/\b(always|cancelled|failure)\(\)/.test(condition)) result = false;
    else result = job.needs.some(visit);
    skipped.set(name, result);
    return result;
  };
  for (const name of jobs.keys()) visit(name);
  return skipped;
}

test("package smoke runs only in the repository that publishes the releases", () => {
  const workflow = readFileSync(new URL("../.github/workflows/package-smoke.yml", import.meta.url), "utf8");
  const jobs = workflowJobs(workflow);
  assert.deepEqual([...jobs.keys()], [
    "releases",
    "smoke-pass",
    "sentinel-pass",
    "smoke-fail",
    "sentinel-fail",
    "smoke-skipped",
    "sentinel-skipped",
    "controls",
  ]);
  // In halv-ai/halv the guard is true, so the conditions act as before.
  assert.equal(jobs.get("releases")?.if, RELEASE_REPOSITORY_GUARD);
  assert.equal(jobs.get("controls")?.if, `always() && ${RELEASE_REPOSITORY_GUARD}`);
  // In another repository no job runs, so no job can fail.
  for (const [name, skipped] of skippedOutsideReleaseRepository(jobs)) {
    assert.equal(skipped, true, `${name} must be skipped outside halv-ai/halv`);
  }
  // Without the guard, the always() of the controls job runs it.
  const unguarded = new Map(jobs);
  unguarded.set("controls", { ...jobs.get("controls")!, if: "always()" });
  assert.equal(skippedOutsideReleaseRepository(unguarded).get("controls"), false);
  // The workflow reads the releases of its own repository only.
  const reads = [...workflow.matchAll(/gh (?:api|release download)\b[^\n]*/g)].map((m) => m[0]);
  assert.equal(reads.length, 6, `release reads:\n${reads.join("\n")}`);
  for (const read of reads) {
    const sources = [...read.matchAll(/--repo\s+"([^"]+)"|"repos\/([^/"]+)\//g)].map((m) => m[1] ?? m[2]);
    assert.deepEqual(sources, ["$GITHUB_REPOSITORY"], read);
  }
});

test("signedByTeam needs the Developer ID Application of the Halv team", () => {
  const output = [
    "Executable=/x/Halv.app/Contents/MacOS/halv",
    "Identifier=ai.halv.app",
    "Authority=Developer ID Application: Pedro Villaca (5M27ARB5C9)",
    "Authority=Developer ID Certification Authority",
    "Authority=Apple Root CA",
    "TeamIdentifier=5M27ARB5C9",
  ].join("\n");
  assert.equal(signedByTeam(output), true);
  assert.equal(signedByTeam(output.replaceAll("5M27ARB5C9", "AAAAAAAAAA")), false);
  assert.equal(signedByTeam(output.replace("Developer ID Application", "Apple Development")), false);
  assert.equal(signedByTeam("Signature=adhoc\nTeamIdentifier=not set"), false);
});
