import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../.github/scripts/build-release-macos.sh", import.meta.url));
const unix = { skip: process.platform === "win32" };

function buildDmg({ arch = "aarch64", status = "Accepted", fail = "", notaryExit = 0,
  detachFailures = 0, forceFails = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "halv-dmg-test-"));
  const target = `${arch}-apple-darwin`;
  const bundle = join(root, "src-tauri", "target", target, "release", "bundle", "dmg");
  const log = join(root, "commands");
  const bin = join(root, "bin");
  const stub = `#!/bin/bash
set -eu
command="\${0##*/}"
last="\${!#}"
case "$command:$1:\${2:-}" in
  pnpm:tauri:build)
    printf 'tauri: %s\\n' "$*" >> "$LOG"
    printf 'signed image\\n' > "$DMG"
    ;;
  xcrun:notarytool:submit)
    [[ "$3" -ef "$DMG" && -s "$DMG" && " $* " == *' --wait '* ]]
    printf 'submit: %s\\n' "\${3##*/}" >> "$LOG"
    printf '{"status":"%s","id":"fixture-submission","message":"fixture-detail"}\\n' "$NOTARY_STATUS"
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
  hdiutil:verify:*|codesign:--verify:*)
    printf '%s: %s\\n' "$command" "\${last##*/}" >> "$LOG"
    ;;
  *) exit 99 ;;
esac
`;
  try {
    mkdirSync(bundle, { recursive: true });
    mkdirSync(bin);
    writeFileSync(log, "");
    for (const tool of ["pnpm", "xcrun", "spctl", "syspolicy_check", "hdiutil", "codesign", "sleep"]) {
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
        FORCE_FAILS: String(forceFails),
        FAIL: fail,
      },
    });
    assert.ifError(result.error);
    const calls: string[] = readFileSync(log, "utf8").trim().split("\n");
    return { result, dmg, calls };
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

test("rejects a non-Accepted submission even if notarytool exits zero", unix, () => {
  const { result, dmg, calls } = buildDmg({ status: "Invalid" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not accepted/i);
  assert.equal(calls.at(-1), `submit: ${dmg}`);
});

test("logs only the submission ID and status when notarytool exits nonzero", unix, () => {
  // Even an Accepted response cannot override a failed submit command.
  const { result, dmg, calls } = buildDmg({ notaryExit: 75 });
  assert.equal(result.status, 75);
  assert.match(result.stdout, /^\{"id":"fixture-submission","status":"Accepted"\}$/m);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fixture-detail/);
  assert.equal(calls.at(-1), `submit: ${dmg}`);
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
