import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../.github/scripts/build-release-macos.sh", import.meta.url));
const unix = { skip: process.platform === "win32" };
const ID = "2efe2717-52ef-43a5-96dc-0797e4ca1041";
const OTHER_ID = "9b1c3f5e-7a2d-4e8b-b6c0-1d2e3f405162";
const WAIT = `wait: ${ID}`;
const RUNTIME_LIBRARY = "Resources/headroom-runtime/_internal/library.so";
// The script starts its 30-minute limit at this fake time.
const START = 1_000_000;

function buildDmg({ arch = "aarch64", status = "Accepted", fail = "", notaryExit = 0,
  detachFailures = 0, forceFails = false, submitFailures = 0, waitFailures = 0,
  submitExit = 0, submitId = JSON.stringify(ID), waitId = JSON.stringify(ID),
  submitSeconds = 0, waitSeconds = 0, waitHang = 0,
  binaries = {} as Record<string, string | null> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "halv-dmg-test-"));
  const target = `${arch}-apple-darwin`;
  const bundle = join(root, "src-tauri", "target", target, "release", "bundle", "dmg");
  const app = join(root, "src-tauri", "target", target, "release", "bundle", "macos", "Halv.app");
  const native = arch === "aarch64" ? "arm64" : "x86_64";
  const contents: Record<string, string | null> = {
    "MacOS/halv": native,
    "MacOS/halv-supervisor": native,
    "MacOS/rtk": native,
    "MacOS/crux": native,
    [RUNTIME_LIBRARY]: native,
    "Resources/universal.dylib": "x86_64 arm64",
    ...binaries,
  };
  const log = join(root, "commands");
  const clock = join(root, "clock");
  const timeouts = join(root, "timeouts");
  const bin = join(root, "bin");
  const stub = `#!/bin/bash
set -eu
command="\${0##*/}"
last="\${!#}"
advance() { printf '%s\\n' "$(( $(< "$CLOCK") + $1 ))" > "$CLOCK"; }
case "$command:$1:\${2:-}" in
  date:+%s:)
    cat "$CLOCK"
    ;;
  pnpm:tauri:build)
    printf 'tauri: %s\\n' "$*" >> "$LOG"
    printf 'signed image\\n' > "$DMG"
    ;;
  lipo:-archs:*)
    [[ "$(tail -c +5 "$2")" == ' archs '* ]] || exit 1
    tail -c +12 "$2"
    ;;
  xcrun:notarytool:submit)
    [[ "$3" -ef "$DMG" && -s "$DMG" && " $* " == *' --no-wait '* && " $* " != *' --wait '* ]]
    printf 'submit: %s\\n' "\${3##*/}" >> "$LOG"
    advance "$SUBMIT_SECONDS"
    if (( $(grep -c '^submit:' "$LOG") <= SUBMIT_FAILURES )); then
      printf 'Error: The Internet connection appears to be offline. fixture-stderr\\n' >&2
      exit 1
    fi
    printf '{"id":%s,"message":"fixture-detail","path":"%s"}\\n' "$SUBMIT_ID" "$3"
    exit "$SUBMIT_EXIT"
    ;;
  xcrun:notarytool:wait)
    [[ "$3" == "$SUBMISSION" && "$4" == --timeout ]]
    printf 'wait: %s\\n' "$3" >> "$LOG"
    printf '%s\\n' "$5" >> "$TIMEOUTS"
    advance "$WAIT_SECONDS"
    if (( WAIT_HANG > 0 )); then
      exec /bin/sleep "$WAIT_HANG"
    fi
    if (( $(grep -c '^wait:' "$LOG") <= WAIT_FAILURES )); then
      printf 'Error: The Internet connection appears to be offline. fixture-stderr\\n' >&2
      exit 1
    fi
    printf '{"status":"%s","id":%s,"message":"fixture-detail"}\\n' "$NOTARY_STATUS" "$WAIT_ID"
    exit "$NOTARY_EXIT"
    ;;
  xcrun:stapler:staple)
    printf 'staple: %s\\n' "\${last##*/}" >> "$LOG"
    [[ "$last" -ef "$DMG" ]]
    if [[ "$FAIL" != "missing-ticket" ]]; then
      printf 'ticket\\n' >> "$last"
    fi
    ;;
  xcrun:stapler:validate)
    printf 'validate: %s\\n' "\${last##*/}" >> "$LOG"
    if [[ "$last" -ef "$DMG" ]]; then
      [[ "$(< "$last")" == *$'\\nticket' ]] || exit 65
    else
      [[ -d "$last" ]]
    fi
    ;;
  spctl:-a:-t)
    printf 'spctl: %s %s\\n' "$3" "\${last##*/}" >> "$LOG"
    [[ "$FAIL" != "spctl-$3" ]] || exit 3
    ;;
  syspolicy_check:distribution:*)
    printf 'distribution: %s\\n' "\${last##*/}" >> "$LOG"
    [[ "$FAIL" != "policy-\${last##*/}" ]] || exit 70
    ;;
  hdiutil:attach:*)
    while [[ "$1" != '-mountpoint' ]]; do shift; done
    printf 'attach: %s\\n' "\${last##*/}" >> "$LOG"
    mkdir "$2/Halv.app"
    ;;
  hdiutil:detach:*)
    [[ "$2" == "$RUNNER_TEMP"/halv-release-dmg.* ]]
    if [[ "\${3:-}" == "-force" ]]; then
      printf 'detach -force\\n' >> "$LOG"
      [[ "$FORCE_FAILS" != true ]] || exit 16
    else
      printf 'detach\\n' >> "$LOG"
      attempts=$(grep -cx detach "$LOG")
      if (( attempts <= DETACH_FAILURES )); then
        printf 'hdiutil: detach failed - Resource busy\\n' >&2
        exit 16
      fi
    fi
    rmdir "$2/Halv.app"
    ;;
  sleep:1:*) ;;
  sleep:30:*)
    printf 'notary pause\\n' >> "$LOG"
    advance 30
    ;;
  hdiutil:verify:*|codesign:--verify:*)
    printf '%s: %s\\n' "$command" "\${last##*/}" >> "$LOG"
    ;;
  *) exit 99 ;;
esac
`;
  try {
    mkdirSync(bundle, { recursive: true });
    mkdirSync(bin);
    for (const [name, archs] of Object.entries(contents)) {
      if (archs === null) continue;
      mkdirSync(dirname(join(app, "Contents", name)), { recursive: true });
      writeFileSync(join(app, "Contents", name), Buffer.concat([
        Buffer.from(archs.includes(" ") ? "cafebabe" : "cffaedfe", "hex"),
        Buffer.from(` archs ${archs}\n`),
      ]));
    }
    writeFileSync(join(app, "Contents", "Info.plist"), "not a binary\n");
    writeFileSync(join(app, "Contents", "Java.class"), Buffer.from("cafebabe00000041", "hex"));
    writeFileSync(log, "");
    writeFileSync(clock, `${START}\n`);
    writeFileSync(timeouts, "");
    for (const tool of ["pnpm", "lipo", "xcrun", "spctl", "syspolicy_check", "hdiutil", "codesign", "sleep", "date"]) {
      writeFileSync(join(bin, tool), stub, { mode: 0o755 });
    }
    const dmg = `Halv_fixture_${arch === "aarch64" ? "aarch64" : "x64"}.dmg`;
    const result = spawnSync("bash", [script, "build", "--target", target, "--bundles", "app,dmg"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        RUNNER_TEMP: root,
        HALV_RELEASE_TARGET: target,
        APPLE_ID: "fixture",
        APPLE_PASSWORD: "fixture",
        APPLE_TEAM_ID: "fixture",
        DMG: join(bundle, dmg),
        LOG: log,
        NOTARY_STATUS: status,
        NOTARY_EXIT: String(notaryExit),
        DETACH_FAILURES: String(detachFailures),
        SUBMIT_FAILURES: String(submitFailures),
        WAIT_FAILURES: String(waitFailures),
        SUBMIT_EXIT: String(submitExit),
        SUBMIT_ID: submitId,
        SUBMISSION: ID,
        WAIT_ID: waitId,
        SUBMIT_SECONDS: String(submitSeconds),
        WAIT_SECONDS: String(waitSeconds),
        WAIT_HANG: String(waitHang),
        CLOCK: clock,
        TIMEOUTS: timeouts,
        FORCE_FAILS: String(forceFails),
        FAIL: fail,
      },
    });
    assert.ifError(result.error);
    const calls: string[] = readFileSync(log, "utf8").trim().split("\n");
    const waitTimeouts = readFileSync(timeouts, "utf8").split("\n").filter(Boolean);
    return { result, dmg, calls, waitTimeouts };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const arch of ["aarch64", "x86_64"]) {
  test(`finishes the ${arch} DMG and checks the app inside before returning`, unix, () => {
    const { result, dmg, calls } = buildDmg({ arch });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}\n${calls.join("\n")}`);
    assert.deepEqual(calls, [
      `tauri: tauri build --target ${arch}-apple-darwin --bundles app,dmg`,
      `codesign: ${dmg}`,
      `submit: ${dmg}`,
      WAIT,
      `staple: ${dmg}`,
      `hdiutil: ${dmg}`,
      `codesign: ${dmg}`,
      `validate: ${dmg}`,
      `spctl: open ${dmg}`,
      `spctl: install ${dmg}`,
      `attach: ${dmg}`,
      "codesign: Halv.app",
      "validate: Halv.app",
      "spctl: execute Halv.app",
      "distribution: Halv.app",
      "detach",
    ]);
  });
}

for (const [arch, native, foreign] of [["aarch64", "arm64", "x86_64"], ["x86_64", "x86_64", "arm64"]]) {
  for (const name of ["halv", "halv-supervisor", "rtk", "crux"]) {
    test(`does not notarize the ${arch} package when ${name} is ${foreign}`, unix, () => {
      const { result, calls } = buildDmg({ arch, binaries: { [`MacOS/${name}`]: foreign } });
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(`::error::${name} must be ${native}, but it is ${foreign}.`), result.stderr);
      assert.deepEqual(calls, [`tauri: tauri build --target ${arch}-apple-darwin --bundles app,dmg`]);
    });
  }

  test(`does not notarize the ${arch} package when a nested library is ${foreign}`, unix, () => {
    const { result, calls } = buildDmg({ arch, binaries: { [RUNTIME_LIBRARY]: foreign } });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`library.so must contain ${native}, but it is ${foreign}.`), result.stderr);
    assert.equal(calls.length, 1);
  });
}

test("does not notarize a package without one of its binaries", unix, () => {
  const { result, calls } = buildDmg({ binaries: { "MacOS/crux": null } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /crux must be arm64, but it is missing/);
  assert.equal(calls.length, 1);
});

test("rejects a non-Accepted submission even if notarytool exits zero", unix, () => {
  const { result, dmg, calls } = buildDmg({ status: "Invalid" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not accepted/i);
  assert.deepEqual(calls.slice(-2), [`submit: ${dmg}`, WAIT]);
});

test("logs only the submission ID and status when notarytool exits nonzero", unix, () => {
  // Even an Accepted response cannot override a failed submit command.
  const { result, dmg, calls } = buildDmg({ notaryExit: 75 });
  assert.equal(result.status, 75);
  assert.match(result.stdout, new RegExp(`^\\{"id":"${ID}","status":"Accepted"\\}$`, "m"));
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fixture-detail/);
  assert.deepEqual(calls.slice(-2), [`submit: ${dmg}`, WAIT]);
});

test("sends the DMG again when an upload loses the connection", unix, () => {
  const { result, dmg, calls } = buildDmg({ submitFailures: 2 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.deepEqual(calls.slice(1, 7), [
    `codesign: ${dmg}`,
    `submit: ${dmg}`,
    "notary pause",
    `submit: ${dmg}`,
    "notary pause",
    `submit: ${dmg}`,
  ]);
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), [WAIT]);
  assert.equal(calls.filter(call => call.startsWith("tauri:")).length, 1);
  assert.equal((result.stderr.match(/upload failed \(exit 1, attempt \d\/3\)/g) ?? []).length, 2);
});

test("stops after three failed uploads without waiting or stapling", unix, () => {
  const { result, dmg, calls } = buildDmg({ submitFailures: 99 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /::error::DMG notarization upload failed \(exit 1\)/);
  assert.deepEqual(calls.filter(call => call.startsWith("submit:")), Array(3).fill(`submit: ${dmg}`));
  assert.equal(calls.at(-1), `submit: ${dmg}`);
});

test("waits again for the same submission when the wait loses the connection", unix, () => {
  const { result, dmg, calls } = buildDmg({ waitFailures: 2 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.deepEqual(calls.filter(call => call.startsWith("submit:")), [`submit: ${dmg}`]);
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), Array(3).fill(WAIT));
  assert.deepEqual(calls.filter(call => call.startsWith("staple:")), [`staple: ${dmg}`]);
});

test("fails after three dropped waits without stapling", unix, () => {
  const { result, calls } = buildDmg({ waitFailures: 99 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /::error::DMG notarization command failed \(exit 1\)/);
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), Array(3).fill(WAIT));
  assert.equal(calls.filter(call => call.startsWith("staple:")).length, 0);
});

test("does not wait again for a finished Invalid submission", unix, () => {
  const { result, calls } = buildDmg({ status: "Invalid", notaryExit: 1 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, new RegExp(`^\\{"id":"${ID}","status":"Invalid"\\}$`, "m"));
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), [WAIT]);
  assert.equal(calls.filter(call => call.startsWith("staple:")).length, 0);
});

test("a failed upload stays failed even when it printed a submission ID", unix, () => {
  const { result, dmg, calls } = buildDmg({ submitExit: 75 });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /::error::DMG notarization upload failed \(exit 75\)/);
  assert.deepEqual(calls.filter(call => call.startsWith("submit:")), Array(3).fill(`submit: ${dmg}`));
  assert.equal(calls.filter(call => call.startsWith("wait:") || call.startsWith("staple:")).length, 0);
});

for (const submitId of ['"--help"', "12345", '"fixture-submission"']) {
  test(`does not wait for a submission ID that is not a UUID (${submitId})`, unix, () => {
    const { result, calls } = buildDmg({ submitId });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(calls.filter(call => call.startsWith("submit:")).length, 3);
    assert.equal(calls.filter(call => call.startsWith("wait:") || call.startsWith("staple:")).length, 0);
  });
}

test("does not staple when the wait answers Accepted for another submission", unix, () => {
  const { result, calls } = buildDmg({ waitId: JSON.stringify(OTHER_ID) });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /answered for another submission/);
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), [WAIT]);
  assert.equal(calls.filter(call => call.startsWith("staple:")).length, 0);
});

test("stops at a Rejected submission without waiting again", unix, () => {
  const { result, calls } = buildDmg({ status: "Rejected" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /not accepted: Apple reported Rejected/);
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), [WAIT]);
  assert.equal(calls.filter(call => call.startsWith("staple:")).length, 0);
});

test("uploads, pauses and waits share one 30-minute limit", unix, () => {
  // Three uploads of 500 s and two pauses of 30 s leave 1800 - 1560 = 240 s for the wait.
  const { result, calls, waitTimeouts } = buildDmg({ submitFailures: 2, submitSeconds: 500 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(calls.filter(call => call.startsWith("submit:")).length, 3);
  assert.deepEqual(waitTimeouts, ["240s"]);
});

test("stops when the limit runs out instead of pausing for another wait", unix, () => {
  const { result, calls } = buildDmg({ waitFailures: 99, waitSeconds: 1790 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /::error::DMG notarization command failed \(exit 1\): .*leaves no time to try again\./);
  assert.deepEqual(calls.filter(call => call.startsWith("wait:")), [WAIT]);
  assert.equal(calls.filter(call => call === "notary pause" || call.startsWith("staple:")).length, 0);
});

test("stops a notarytool run that outlasts the time left", unix, () => {
  // The upload leaves 3 s. The wait hangs for 10 s and is stopped at 3 s.
  const started = Date.now();
  const { result, calls, waitTimeouts } = buildDmg({ submitSeconds: 1797, waitHang: 10 });
  assert.ok(Date.now() - started < 9_000, "the hung wait was not stopped");
  assert.equal(result.status, 142, result.stderr);
  assert.deepEqual(waitTimeouts, ["3s"]);
  assert.match(result.stderr, /the time limit ran out/);
  assert.equal(calls.filter(call => call.startsWith("staple:")).length, 0);
});

test("logs a fixed description of a notarytool error, not its output", unix, () => {
  const { result } = buildDmg({ submitFailures: 1, waitFailures: 1 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fixture-stderr|fixture-detail|offline/);
  assert.equal((result.stderr.match(/: the connection to Apple failed\./g) ?? []).length, 2);
});

test("fails the build if no ticket is present after stapling", unix, () => {
  const { result, dmg, calls } = buildDmg({ fail: "missing-ticket" });
  assert.equal(result.status, 65, result.stderr);
  assert.equal(calls.at(-1), `validate: ${dmg}`);
});

test("fails the build if Gatekeeper rejects the finished DMG", unix, () => {
  const { result, dmg, calls } = buildDmg({ fail: "spctl-install" });
  assert.equal(result.status, 3, result.stderr);
  assert.equal(calls.at(-1), `spctl: install ${dmg}`);
});

test("uses app distribution policy only on the app, not the disk image", unix, () => {
  const { result, calls } = buildDmg({ fail: "policy-Halv_fixture_aarch64.dmg" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls.filter(call => call.startsWith("distribution:")), ["distribution: Halv.app"]);
});

test("retries a busy detach without repeating submission or stapling", unix, () => {
  const { result, dmg, calls } = buildDmg({ detachFailures: 2 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls.slice(-3), ["detach", "detach", "detach"]);
  assert.equal((result.stderr.match(/Retrying DMG detach/g) ?? []).length, 2);
  assert.deepEqual(calls.filter(call => call.startsWith("submit:")), [`submit: ${dmg}`]);
  assert.deepEqual(calls.filter(call => call.startsWith("staple:")), [`staple: ${dmg}`]);
});

for (const forceFails of [false, true]) {
  test(`forces detach after normal attempts fail (force ${forceFails ? "fails" : "succeeds"})`, unix, () => {
    const { result, calls } = buildDmg({ detachFailures: 99, forceFails });
    assert.deepEqual(calls.slice(-5), ["distribution: Halv.app", "detach", "detach", "detach", "detach -force"]);
    assert.equal(result.status, forceFails ? 16 : 0, result.stderr);
  });
}

test("retries detach during cleanup without masking the app validation failure", unix, () => {
  const { result, calls } = buildDmg({ fail: "policy-Halv.app", detachFailures: 99, forceFails: true });
  assert.equal(result.status, 70, result.stderr);
  assert.deepEqual(calls.slice(-5), ["distribution: Halv.app", "detach", "detach", "detach", "detach -force"]);
});
