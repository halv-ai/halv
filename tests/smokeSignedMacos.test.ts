import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";

import {
  FAILURE_CODES,
  MIN_ALIVE_AFTER_HOOK_SECONDS,
  earlierSessionReopened,
  evaluateRun,
  failedOnlyWith,
  hostsBlockLines,
  newHalvCrashReports,
  parseSha256Sums,
  readCliMarkers,
  revokedAccessLines,
  signedByTeam,
  spctlAcceptsNotarized,
  verifyUpdaterSignature,
} from "../scripts/smoke-signed-macos-lib.mjs";

const PROFILE = "/Users/runner/work/_temp/h-a1";

function passingRun() {
  return {
    expectedVersion: "1.0.5",
    appVersion: "1.0.5",
    signatureChecks: [
      { ok: true, details: "codesign" },
      { ok: true, details: "spctl" },
      { ok: true, details: "stapler" },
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
  run.signatureChecks[1] = { ok: false, details: "spctl: rejected" };
  assert.deepEqual(codes(run), [FAILURE_CODES.signature]);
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
