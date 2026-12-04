// Pure helpers of scripts/smoke-signed-macos.mjs. They have no side effects,
// so tests/smokeSignedMacos.test.ts can test the pass or fail decision with
// fixtures.

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

/** A pass needs the same app process alive this long after the first hook. */
export const MIN_ALIVE_AFTER_HOOK_SECONDS = 20;

/** Production hosts of Halv. The smoke test points them to 0.0.0.0. */
export const PRODUCTION_HOSTS = Object.freeze([
  "halv.ai",
  "www.halv.ai",
  "api.halv.ai",
  "relay.halv.ai",
]);

/**
 * Download hosts of GitHub release assets. The app updater reads latest.json
 * and the update archive there. The smoke test blocks them while the app
 * runs, so the tested app cannot update itself to another version. The
 * packages are downloaded before.
 */
export const UPDATE_DOWNLOAD_HOSTS = Object.freeze([
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);

/** The Apple team that signs Halv (Developer ID Application). */
export const EXPECTED_TEAM_ID = "5M27ARB5C9";

/** The text of the app error boundary. */
export const WINDOW_ERROR_TEXT = "Halv could not open this window";

/**
 * Failure codes, in the order that the report shows them. A failed run can
 * have more than one.
 */
export const FAILURE_CODES = Object.freeze({
  signature: "signature",
  version: "version-mismatch",
  hook: "hook-not-run",
  prompt: "prompt-not-received",
  exited: "app-exited",
  crash: "crash-report",
  revoked: "revoked-access",
  windowError: "window-error",
  ui: "ui-not-reached",
  history: "history-missing",
});

/**
 * The note of an update run when the stable version did not give its agent
 * session the prompt (it crashed, or the prompt did not arrive). The update
 * leg then cannot check the history, and it does not fail for it: a release
 * that fixes a broken stable version must not be blocked by that version.
 */
export const HISTORY_NOT_CHECKED_NOTE =
  "history not checked: the stable version did not create an agent session";

/**
 * Signature checks that an update run records but that do not fail it. The
 * updater installs the bundle of the `.app.tar.gz` without quarantine, so it
 * needs no stapled ticket (shipped bundles have none). codesign, the team and
 * spctl still fail the run. The DMG legs keep every check.
 */
export const UPDATER_BUNDLE_RECORDED_CHECKS = Object.freeze(["stapler"]);

/**
 * Decides whether one app run passed.
 *
 * @param {object} run
 * @param {string} run.expectedVersion  version from the release tag (X.Y.Z)
 * @param {string|null} run.appVersion  CFBundleShortVersionString
 * @param {{name?: string, ok: boolean, details: string}[]} [run.signatureChecks]
 * @param {boolean} [run.updaterBundle]  the app is the bundle of the updater
 *   archive: a failed check of UPDATER_BUNDLE_RECORDED_CHECKS is a note, not a
 *   failure
 * @param {boolean} run.sendDone         the driver pressed Send
 * @param {boolean} run.hookRan          a SessionStart hook command ended
 * @param {boolean} run.promptReceived   the CLI read the smoke prompt
 * @param {number|null} run.aliveAfterHookSeconds  seconds that the same app
 *   PID stayed alive after the hook; null when the hook never ran
 * @param {string[]} run.crashReports    new .ips files of Halv
 * @param {string[]} run.revokedAccessLines  `revoked access` lines about the
 *   profile
 * @param {boolean} run.windowErrorSeen  the error boundary text was on screen
 * @param {boolean|null} [run.historyPresent]  update run: the app started
 *   the agent session of the earlier version again; null when not checked
 * @param {string|null} [run.historyNote]  why the history was not checked
 * @param {string[]} [run.notes]  other facts to record; they never fail a run
 * @returns {{passed: boolean, failures: {code: string, message: string}[],
 *   notes: string[]}}
 */
export function evaluateRun(run) {
  const failures = [];
  const notes = [];
  const add = (code, message) => failures.push({ code, message });

  for (const check of run.signatureChecks ?? []) {
    if (check.ok) {
      continue;
    }
    if (run.updaterBundle === true && UPDATER_BUNDLE_RECORDED_CHECKS.includes(check.name)) {
      notes.push(`recorded, not gating on the updater bundle: ${check.details}`);
    } else {
      add(FAILURE_CODES.signature, check.details);
    }
  }
  if (!run.appVersion || run.appVersion !== run.expectedVersion) {
    add(
      FAILURE_CODES.version,
      `Info.plist version is ${run.appVersion ?? "missing"}, expected ${run.expectedVersion}.`,
    );
  }
  if (!run.sendDone) {
    add(FAILURE_CODES.ui, "The driver did not reach the first Send.");
  }
  if (!run.hookRan) {
    add(FAILURE_CODES.hook, "The test CLI did not run a SessionStart hook.");
  }
  if (!run.promptReceived) {
    add(FAILURE_CODES.prompt, "The smoke prompt did not reach the test CLI.");
  }
  if (
    run.hookRan &&
    (run.aliveAfterHookSeconds === null ||
      run.aliveAfterHookSeconds < MIN_ALIVE_AFTER_HOOK_SECONDS)
  ) {
    add(
      FAILURE_CODES.exited,
      `The app process ended ${run.aliveAfterHookSeconds ?? 0} s after the hook (needs ${MIN_ALIVE_AFTER_HOOK_SECONDS} s).`,
    );
  }
  if (!run.hookRan && run.appExited) {
    add(FAILURE_CODES.exited, "The app process ended before the hook ran.");
  }
  if (run.crashReports.length > 0) {
    add(FAILURE_CODES.crash, `New crash reports: ${run.crashReports.join(", ")}`);
  }
  if (run.revokedAccessLines.length > 0) {
    add(
      FAILURE_CODES.revoked,
      `${run.revokedAccessLines.length} "revoked access" log lines about profile files.`,
    );
  }
  if (run.windowErrorSeen) {
    add(FAILURE_CODES.windowError, `The window showed "${WINDOW_ERROR_TEXT}".`);
  }
  if (run.historyPresent === false) {
    add(FAILURE_CODES.history, "The app did not reopen the agent session of the earlier version.");
  }
  if (run.historyPresent === null && run.historyNote) {
    notes.push(run.historyNote);
  }
  notes.push(...(run.notes ?? []));
  return { passed: failures.length === 0, failures, notes };
}

/**
 * Returns the `revoked access` lines of `log show` output that the kernel
 * sandbox or syspolicyd wrote about files below the profile folder.
 */
export function revokedAccessLines(logText, profileRoot) {
  const roots = profileRootVariants(profileRoot);
  return logText
    .split("\n")
    .filter((line) => line.includes("revoked access"))
    .filter((line) => /kernel|syspolicyd/.test(line))
    .filter((line) => roots.some((root) => line.includes(root)));
}

function profileRootVariants(profileRoot) {
  const root = profileRoot.replace(/\/+$/, "");
  const variants = new Set([root]);
  if (root.startsWith("/private/")) {
    variants.add(root.slice("/private".length));
  } else if (/^\/(var|tmp)\//.test(root)) {
    variants.add(`/private${root}`);
  }
  return [...variants];
}

/**
 * Reads the markers of the test CLI log (scripts/smoke-signed-macos/
 * fake-claude.sh).
 */
export function readCliMarkers(logText, prompt) {
  const lines = logText.split("\n");
  const hookLine = lines.find((line) => /\bhook SessionStart exit=\d+/.test(line));
  const promptLine = lines.find((line) => /\bprompt \[/.test(line) && line.includes(prompt));
  const sessions = lines.flatMap((line) => {
    const match = /\bsession=(\S+) mode=(new|resume)\b/.exec(line);
    return match ? [{ id: match[1], mode: match[2] }] : [];
  });
  return {
    hookRan: Boolean(hookLine),
    hookTime: hookLine ? hookLine.slice(0, 8) : null,
    promptReceived: Boolean(promptLine),
    promptSessionId: promptLine ? (/\bprompt \[(\S*)\]/.exec(promptLine)?.[1] ?? "") || null : null,
    sessions,
  };
}

/**
 * Update run: the reopened app must start the agent session that got the
 * prompt of the earlier version again (`--resume`, or `--session-id` with the
 * same id).
 *
 * @param {{id: string, mode: string}[]} sessions  sessions started after the update
 * @param {string|null} earlierSessionId
 */
export function earlierSessionReopened(sessions, earlierSessionId) {
  if (!earlierSessionId) {
    return false;
  }
  return sessions.some((session) => session.id === earlierSessionId);
}

/**
 * Update run: checks the history only when the stable version gave the
 * prompt to an agent session. Without that session (the stable version
 * crashed or the prompt did not arrive), the history is not checked:
 * historyPresent is null and the note says why. With it, the reopened app
 * must start that session again, or the run fails with history-missing.
 *
 * @param {{id: string, mode: string}[]} sessions  sessions started after the update
 * @param {string|null} earlierSessionId  session that got the stable prompt
 * @returns {{historyPresent: boolean|null, historyNote: string|null}}
 */
export function updateHistoryCheck(sessions, earlierSessionId) {
  if (!earlierSessionId) {
    return { historyPresent: null, historyNote: HISTORY_NOT_CHECKED_NOTE };
  }
  return { historyPresent: earlierSessionReopened(sessions, earlierSessionId), historyNote: null };
}

/**
 * The app version that a crash report names in its first line, or null.
 * The update run uses it to tell a late report of the stable version from a
 * crash of the candidate: the updated bundle has the candidate version.
 */
export function crashReportAppVersion(header) {
  return /"app_version"\s*:\s*"([^"]*)"/.exec(header ?? "")?.[1] ?? null;
}

/**
 * Picks the new crash reports of Halv, its supervisor and its hook helper.
 *
 * @param {{name: string, mtimeMs: number, header: string}[]} reports
 * @param {number} sinceMs
 */
export function newHalvCrashReports(reports, sinceMs) {
  return reports
    .filter((report) => report.name.endsWith(".ips"))
    .filter((report) => report.mtimeMs >= sinceMs)
    .filter(
      (report) =>
        /^halv/i.test(report.name) ||
        /"bundleID"\s*:\s*"ai\.halv\./.test(report.header) ||
        /"(app_name|name)"\s*:\s*"halv/i.test(report.header),
    )
    .map((report) => report.name)
    .sort();
}

/** `spctl -a -vv -t exec` must accept the app as a notarized Developer ID app. */
export function spctlAcceptsNotarized(output) {
  return /: accepted\b/.test(output) && /source=Notarized Developer ID/.test(output);
}

/** Parses a SHA256SUMS file (`<hex>  <name>` lines). */
export function parseSha256Sums(text) {
  const sums = new Map();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match) {
      sums.set(match[2], match[1]);
    }
  }
  return sums;
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Checks a Tauri updater signature (minisign, prehashed Ed25519) against the
 * public key of tauri.conf.json. Both strings are base64, as Tauri stores
 * them.
 *
 * @returns {{ok: boolean, reason: string}}
 */
export function verifyUpdaterSignature(fileBytes, signatureBase64, publicKeyBase64) {
  let keyLines;
  let sigLines;
  try {
    keyLines = Buffer.from(publicKeyBase64.trim(), "base64").toString("utf8").split("\n");
    sigLines = Buffer.from(signatureBase64.trim(), "base64").toString("utf8").split("\n");
  } catch (error) {
    return { ok: false, reason: `cannot decode: ${error.message}` };
  }
  const keyBytes = Buffer.from((keyLines[1] ?? "").trim(), "base64");
  const sigBytes = Buffer.from((sigLines[1] ?? "").trim(), "base64");
  const trustedLine = sigLines[2] ?? "";
  const globalSig = Buffer.from((sigLines[3] ?? "").trim(), "base64");
  if (keyBytes.length !== 42 || keyBytes.subarray(0, 2).toString() !== "Ed") {
    return { ok: false, reason: "public key is not a minisign Ed25519 key" };
  }
  if (sigBytes.length !== 74) {
    return { ok: false, reason: "signature has the wrong length" };
  }
  const algorithm = sigBytes.subarray(0, 2).toString();
  if (algorithm !== "ED" && algorithm !== "Ed") {
    return { ok: false, reason: `unknown signature algorithm ${algorithm}` };
  }
  if (!sigBytes.subarray(2, 10).equals(keyBytes.subarray(2, 10))) {
    return { ok: false, reason: "signature key id does not match the public key" };
  }
  if (!trustedLine.startsWith("trusted comment: ") || globalSig.length !== 64) {
    return { ok: false, reason: "signature has no trusted comment" };
  }
  const publicKey = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: keyBytes.subarray(10).toString("base64url") },
    format: "jwk",
  });
  const message =
    algorithm === "ED" ? createHash("blake2b512").update(fileBytes).digest() : fileBytes;
  const signature = sigBytes.subarray(10);
  if (!verifySignature(null, message, publicKey, signature)) {
    return { ok: false, reason: "file signature does not verify" };
  }
  const trustedComment = Buffer.from(trustedLine.slice("trusted comment: ".length));
  if (!verifySignature(null, Buffer.concat([signature, trustedComment]), publicKey, globalSig)) {
    return { ok: false, reason: "trusted comment signature does not verify" };
  }
  return { ok: true, reason: "signature verifies" };
}

/** The lines of /etc/hosts that point the blocked hosts to nowhere. */
export function hostsBlockLines() {
  return [...PRODUCTION_HOSTS, ...UPDATE_DOWNLOAD_HOSTS].flatMap((host) => [
    `0.0.0.0 ${host}`,
    `:: ${host}`,
  ]);
}

/**
 * Reads `codesign -dv --verbose=2` output. A pass needs a Developer ID
 * Application signature of the expected team.
 */
export function signedByTeam(output, teamId = EXPECTED_TEAM_ID) {
  return (
    new RegExp(`^TeamIdentifier=${teamId}$`, "m").test(output) &&
    new RegExp(`^Authority=Developer ID Application: .*\\(${teamId}\\)$`, "m").test(output)
  );
}

/**
 * Checks that a failed run failed for exactly the expected reasons. A
 * control that feeds the smoke test one known defect uses it: any other
 * failure (driver, install, package identity, runner) does not count.
 *
 * @param {object} verdict          verdict.json of the smoke test
 * @param {string[]} expectedCodes  the failure codes that must be found
 * @returns {{ok: boolean, reason: string}}
 */
export function failedOnlyWith(verdict, expectedCodes) {
  const runs = verdict?.runs ?? [];
  if (runs.length === 0) {
    return { ok: false, reason: "the report has no run" };
  }
  if (verdict.passed || runs.every((run) => run.passed)) {
    return { ok: false, reason: "the smoke test passed" };
  }
  const expected = [...new Set(expectedCodes)].sort();
  const found = [...new Set(runs.flatMap((run) => run.failures.map((failure) => failure.code)))].sort();
  if (found.join(",") !== expected.join(",")) {
    return {
      ok: false,
      reason: `failure codes are ${found.join(", ") || "none"}, expected ${expected.join(", ")}`,
    };
  }
  return { ok: true, reason: `failed only with ${expected.join(", ")}` };
}

/** The text of the job summary for one run. */
export function formatVerdict(label, verdict) {
  const head = `${label}: ${verdict.passed ? "PASS" : "FAIL"}`;
  return [
    head,
    ...verdict.failures.map((failure) => `- ${failure.code}: ${failure.message}`),
    ...(verdict.notes ?? []).map((note) => `- note: ${note}`),
  ].join("\n");
}
