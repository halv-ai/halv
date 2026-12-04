#!/usr/bin/env node
// Smoke test of a signed macOS package of Halv: first launch and first agent
// Send on a new profile, like a user who downloads the DMG.
//
// Usage:
//   node scripts/smoke-signed-macos.mjs fresh --dmg <Halv.dmg> --version X.Y.Z
//       --home <new folder> --out <report folder> [--sha256sums <SHA256SUMS>]
//       [--ci]
//   node scripts/smoke-signed-macos.mjs update --from-dmg <stable.dmg>
//       --from-version A.B.C --tarball <Halv.app.tar.gz> --version X.Y.Z
//       --home <new folder> --out <report folder>
//       [--from-sha256sums <SHA256SUMS of the stable release>]
//       [--sha256sums <SHA256SUMS of the tarball>] [--ci]
//   node scripts/smoke-signed-macos.mjs expect-failure --verdict <verdict.json>
//       --codes <code,...>
//
// `fresh` installs the DMG like a user: the DMG gets the quarantine
// attribute, the app is copied out of the mounted image and LaunchServices
// opens it (`open`), with HOME in a new folder. The driver answers the
// Gatekeeper prompt, declines usage events, and goes through the first
// screens to the first agent Send. The Claude Code CLI is a test fixture
// (scripts/smoke-signed-macos/fake-claude.sh) without network access.
//
// `update` makes the profile with the stable DMG, then replaces the app with
// the bundle of the updater archive (the file that the updater installs) and
// opens it on the same profile. The run of the stable version is recorded
// and never fails the leg; only the updated app is judged.
//
// `expect-failure` checks that a failed run failed with exactly the given
// failure codes (a control with one known defect).
//
// --ci also enables Gatekeeper and points the production hosts of Halv to
// 0.0.0.0 in /etc/hosts. It needs passwordless sudo (GitHub runners).
//
// The report folder gets verdict.json, the accessibility tree and a screen
// capture of each step, the test CLI log, the `log show` excerpt and new
// crash reports. Exit code 0 means pass.
//
// The app gets no test flag: only HOME, TMPDIR and PATH change, and the
// fixture CLI is the first `claude` on PATH.

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
  appendFileSync,
  chmodSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import {
  EXPECTED_TEAM_ID,
  MIN_ALIVE_AFTER_HOOK_SECONDS,
  PRODUCTION_HOSTS,
  UPDATE_DOWNLOAD_HOSTS,
  WINDOW_ERROR_TEXT,
  crashReportAppVersion,
  evaluateRun,
  formatVerdict,
  hostsBlockLines,
  failedOnlyWith,
  newHalvCrashReports,
  parseSha256Sums,
  readCliMarkers,
  revokedAccessLines,
  sha256Hex,
  signedByTeam,
  spctlAcceptsNotarized,
  updateHistoryCheck,
  verifyUpdaterSignature,
} from "./smoke-signed-macos-lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const DRIVER = join(HERE, "smoke-signed-macos", "driver.js");
const FAKE_CLAUDE = join(HERE, "smoke-signed-macos", "fake-claude.sh");
const APP_EXEC_PATTERN = "Halv\\.app/Contents/MacOS/halv$";
// HOME + "/Library/Application Support/ai.halv.app/agent-status/hooks/wake.sock"
// must fit in sockaddr_un.sun_path (104 bytes).
const MAX_HOME_LENGTH = 34;
const UI_TIMEOUT_MS = 480_000;
const HOOK_TIMEOUT_MS = 120_000;
const WATCH_AFTER_HOOK_SECONDS = MIN_ALIVE_AFTER_HOOK_SECONDS + 5;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const options = { mode, sha256sums: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (key === "--ci") {
      options.ci = true;
      continue;
    }
    const value = rest[i + 1];
    if (!key.startsWith("--") || value === undefined) {
      throw new Error(`bad argument: ${key}`);
    }
    i += 1;
    const name = key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (name === "sha256sums") {
      options.sha256sums.push(value);
    } else {
      options[name] = value;
    }
  }
  return options;
}

class Report {
  constructor(out) {
    this.out = out;
    mkdirSync(join(out, "steps"), { recursive: true });
    this.logPath = join(out, "smoke.log");
    this.step = 0;
  }

  log(message) {
    const line = `${new Date().toISOString()} ${message}`;
    console.log(line);
    appendFileSync(this.logPath, `${line}\n`);
  }

  write(name, text) {
    writeFileSync(join(this.out, name), text);
  }
}

function run(report, command, args, { input, allowFail = true, quiet = false, timeout } = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    input,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (!quiet) {
    report.log(`$ ${command} ${args.join(" ")} -> ${result.status}${output ? `\n${output}` : ""}`);
  }
  if (!allowFail && result.status !== 0) {
    throw new Error(`${command} failed with ${result.status}: ${output}`);
  }
  return { ok: result.status === 0, status: result.status, output, stdout: result.stdout ?? "" };
}

// Failed driver calls go to the log, so a report shows why a step was not
// taken (no element, no permission, no process).
function driver(report, ...args) {
  const result = run(report, "osascript", ["-l", "JavaScript", DRIVER, ...args], {
    quiet: true,
    timeout: 120_000,
  });
  if (!result.ok && !["gatekeeper", "find"].includes(args[0])) {
    report.log(`driver ${args.slice(0, 3).join(" ")} failed (${result.status}): ${result.output.slice(0, 500)}`);
  }
  return result;
}

function logTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function checkSha256(report, file, sumsFiles) {
  if (sumsFiles.length === 0) {
    return;
  }
  const actual = sha256Hex(readFileSync(file));
  const name = basename(file);
  for (const sumsFile of sumsFiles) {
    const expected = parseSha256Sums(readFileSync(sumsFile, "utf8")).get(name);
    if (expected) {
      if (expected !== actual) {
        throw new Error(`${name}: sha256 ${actual} does not match ${sumsFile}`);
      }
      report.log(`${name}: sha256 ${actual} matches ${sumsFile}`);
      return;
    }
  }
  throw new Error(`${name} is not listed in ${sumsFiles.join(", ")}`);
}

function prepareMachine(report) {
  const status = run(report, "spctl", ["--status"]);
  report.machine.gatekeeperBefore = status.output;
  if (!/assessments enabled/.test(status.output)) {
    run(report, "sudo", ["-n", "spctl", "--global-enable"]);
    run(report, "sudo", ["-n", "spctl", "--master-enable"]);
    report.machine.gatekeeperAfter = run(report, "spctl", ["--status"]).output;
  } else {
    report.machine.gatekeeperAfter = status.output;
  }
  const hosts = readFileSync("/etc/hosts", "utf8");
  const missing = hostsBlockLines().filter((line) => !hosts.split("\n").includes(line));
  if (missing.length > 0) {
    run(report, "sudo", ["-n", "tee", "-a", "/etc/hosts"], {
      input: `\n# Halv package smoke test: no production services\n${missing.join("\n")}\n`,
      allowFail: false,
    });
    run(report, "sudo", ["-n", "dscacheutil", "-flushcache"]);
    run(report, "sudo", ["-n", "killall", "-HUP", "mDNSResponder"]);
  }
  report.machine.blockedHosts = {};
  for (const host of [...PRODUCTION_HOSTS, ...UPDATE_DOWNLOAD_HOSTS]) {
    const lookup = run(report, "dscacheutil", ["-q", "host", "-a", "name", host], { quiet: true });
    const addresses = [...lookup.output.matchAll(/address: (\S+)/g)].map((m) => m[1]);
    report.machine.blockedHosts[host] = addresses;
    if (addresses.some((address) => address !== "0.0.0.0" && address !== "::")) {
      throw new Error(`${host} still resolves to ${addresses.join(", ")}`);
    }
  }
}

function prepareHome(report, home) {
  if (home.length > MAX_HOME_LENGTH) {
    throw new Error(`--home must be at most ${MAX_HOME_LENGTH} characters for the app sockets`);
  }
  if (existsSync(home) && readdirSync(home).length > 0) {
    throw new Error(`${home} is not a new folder`);
  }
  for (const dir of ["Library/Application Support", "Applications", "tmp", ".smoke/bin", "project"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  writeFileSync(join(home, "project", "README.md"), "# Halv smoke test project\n");
  const claude = join(home, ".smoke", "bin", "claude");
  copyFileSync(FAKE_CLAUDE, claude);
  chmodSync(claude, 0o755);
  // Like a user with Claude Code installed and signed in: the CLI is on the
  // login shell PATH and ~/.claude.json names an account. No credentials.
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        emailAddress: "smoke@halv-smoke.invalid",
        organizationUuid: "00000000-0000-4000-8000-000000000000",
        organizationName: "Halv smoke fixture",
      },
    }),
  );
  const pathLine = `export PATH="${join(home, ".smoke", "bin")}:$PATH"\n`;
  for (const rc of [".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".profile"]) {
    writeFileSync(join(home, rc), pathLine);
  }
  report.log(`profile folder ${home}`);
}

function appleScriptString(value) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function quarantineValue() {
  const seconds = Math.floor(Date.now() / 1000).toString(16);
  return `0083;${seconds};Safari;${randomUUID().toUpperCase()}`;
}

function installFromDmg(report, dmg, home, installDir) {
  const mount = join(home, ".smoke", "mnt");
  mkdirSync(mount, { recursive: true });
  run(report, "xattr", ["-w", "com.apple.quarantine", quarantineValue(), dmg], { allowFail: false });
  run(report, "xcrun", ["stapler", "validate", dmg]);
  run(
    report,
    "hdiutil",
    ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount, dmg],
    { allowFail: false },
  );
  try {
    const apps = readdirSync(mount).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) {
      throw new Error(`expected one app in the DMG, found ${apps.join(", ") || "none"}`);
    }
    const app = join(installDir, apps[0]);
    if (existsSync(app)) {
      throw new Error(`${app} already exists; the smoke test never replaces an installed app`);
    }
    // Like a user who drags the app out of the DMG: Finder copies it with
    // the quarantine of the image. macOS still runs this first launch from
    // App Translocation (the CI legs report translocated: true), as it does
    // for a user. ditto is the fallback when Finder does not answer.
    const finder = run(
      report,
      "osascript",
      [
        "-e",
        `tell application "Finder" to duplicate (POSIX file ${appleScriptString(join(mount, apps[0]))} as alias) to (POSIX file ${appleScriptString(installDir)} as alias)`,
      ],
      { timeout: 120_000 },
    );
    report.install.copiedBy = finder.ok && existsSync(app) ? "Finder" : "ditto";
    if (report.install.copiedBy === "ditto") {
      run(report, "rm", ["-rf", app]);
      run(report, "ditto", [join(mount, apps[0]), app], { allowFail: false });
    }
    const quarantine = run(report, "xattr", ["-p", "com.apple.quarantine", app]);
    report.install.quarantineFromDmg = quarantine.ok;
    if (!quarantine.ok) {
      // Finder copies the quarantine of the image to the app. ditto keeps
      // the attributes of the mounted files; set it if the image had none.
      run(report, "xattr", ["-w", "com.apple.quarantine", quarantineValue(), app], {
        allowFail: false,
      });
    }
    return app;
  } finally {
    run(report, "hdiutil", ["detach", mount, "-force"]);
  }
}

function appVersion(report, app) {
  const result = run(report, "plutil", [
    "-extract",
    "CFBundleShortVersionString",
    "raw",
    join(app, "Contents", "Info.plist"),
  ]);
  return result.ok ? result.stdout.trim() : null;
}

function signatureChecks(report, app) {
  const codesign = run(report, "codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  const spctl = run(report, "spctl", ["-a", "-vv", "-t", "exec", app]);
  const stapler = run(report, "xcrun", ["stapler", "validate", app]);
  const identity = run(report, "codesign", ["-dv", "--verbose=2", app]);
  return [
    { name: "codesign", ok: codesign.ok, details: `codesign --verify --deep --strict: ${codesign.output}` },
    {
      name: "team",
      ok: identity.ok && signedByTeam(identity.output),
      details: `codesign -dv: Developer ID Application of team ${EXPECTED_TEAM_ID} expected: ${identity.output
        .split("\n")
        .filter((line) => /^(Authority|TeamIdentifier|Identifier)=/.test(line))
        .join("; ")}`,
    },
    {
      name: "spctl",
      ok: spctl.ok && spctlAcceptsNotarized(spctl.output),
      details: `spctl -a -vv -t exec: ${spctl.output}`,
    },
    { name: "stapler", ok: stapler.ok, details: `stapler validate: ${stapler.output}` },
  ];
}

function halvPids(report) {
  const result = run(report, "pgrep", ["-f", APP_EXEC_PATTERN], { quiet: true });
  return result.stdout
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => pid > 0);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function launch(report, app, home) {
  const before = new Set(halvPids(report));
  const env = [
    `HOME=${home}`,
    `CFFIXED_USER_HOME=${home}`,
    `TMPDIR=${join(home, "tmp")}/`,
    `PATH=${join(home, ".smoke", "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
    "LANG=en_US.UTF-8",
  ].flatMap((value) => ["--env", value]);
  const args = ["-n", "-F", ...env, "-a", app];
  report.log(`$ open ${args.join(" ")}`);
  // `open` can wait for the Gatekeeper prompt, so it runs in the background.
  const opener = spawn("open", args, { stdio: "ignore" });
  opener.on("exit", (code) => report.log(`open exited with ${code}`));
  // The app process starts while Gatekeeper still verifies it, and its
  // window shows only after the user answers the prompt. Answer the prompt
  // until the app has a window.
  const deadline = Date.now() + 180_000;
  let pid = null;
  while (Date.now() < deadline) {
    const prompt = driver(report, "gatekeeper", "^Open$");
    if (prompt.ok) {
      report.facts.gatekeeperPrompt = true;
      report.log(`Gatekeeper prompt answered: ${prompt.output}`);
      capture(report, "gatekeeper-answered");
    }
    if (pid === null) {
      const fresh = halvPids(report).filter((other) => !before.has(other));
      if (fresh.length > 0) {
        pid = fresh[0];
        const path = run(report, "ps", ["-o", "comm=", "-p", String(pid)], { quiet: true }).output;
        report.log(`app pid ${pid} at ${path}`);
        report.facts.runningPath = path;
        report.facts.translocated = path.includes("/AppTranslocation/");
      }
    }
    if (pid !== null) {
      if (!alive(pid)) {
        throw new Error(`the app process ${pid} ended before its first window`);
      }
      const windows = driver(report, "windows", String(pid));
      if (windows.ok && windows.stdout.trim() !== "") {
        report.log(`app window: ${windows.stdout.trim()}`);
        return pid;
      }
    }
    await sleep(1000);
  }
  capture(report, "launch-timeout");
  throw new Error(
    pid === null ? "the app did not start within 180 s" : "the app showed no window within 180 s",
  );
}

function capture(report, label) {
  report.step += 1;
  const name = `${String(report.step).padStart(2, "0")}-${label}`;
  run(report, "screencapture", ["-x", join(report.out, "steps", `${name}.png`)], { quiet: true });
  return name;
}

function readTree(report, pid, label) {
  const name = capture(report, label);
  const tree = driver(report, "tree", String(pid));
  writeFileSync(join(report.out, "steps", `${name}.ax.jsonl`), tree.output);
  return tree.output
    .split("\n")
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function has(nodes, role, regex) {
  return nodes.some(
    (node) =>
      (role === "*" || node.role === role) &&
      node.enabled !== false &&
      node.label.split(" | ").some((part) => regex.test(part)),
  );
}

async function press(report, pid, role, pattern, what) {
  const result = driver(report, "press", String(pid), role, pattern);
  report.log(`press ${what}: ${result.ok ? result.output : `failed: ${result.output}`}`);
  await sleep(1500);
  return result.ok;
}

async function typeInto(report, pid, role, pattern, text) {
  const focus = driver(report, "focus", String(pid), role, pattern);
  report.log(`focus /${pattern}/: ${focus.output}`);
  if (!focus.ok) {
    return false;
  }
  await sleep(500);
  driver(report, "type", String(pid), "a", "command");
  driver(report, "type", String(pid), text);
  await sleep(800);
  return true;
}

// The text box must hold the smoke prompt before Send. Otherwise the run
// fails with prompt-not-received, because the test CLI looks for this text.
function checkTypedPrompt(report, nodes, labelRegex, prompt) {
  const box = nodes.find(
    (node) => node.role === "AXTextArea" && node.label.split(" | ").some((part) => labelRegex.test(part)),
  );
  report.facts.promptTyped = Boolean(box && box.label.includes(prompt));
  report.log(`smoke prompt in the text box before Send: ${report.facts.promptTyped}`);
}

// Chooses the project folder in the open panel: Go to Folder, the path,
// Return, then Open.
async function chooseFolder(report, pid, folder) {
  await sleep(2500);
  capture(report, "open-panel");
  driver(report, "type", String(pid), "g", "command,shift");
  await sleep(1500);
  driver(report, "type", String(pid), folder);
  await sleep(800);
  driver(report, "key", String(pid), "36");
  await sleep(1500);
  capture(report, "open-panel-folder");
  if (await press(report, pid, "AXButton", "^Open$", "Open (folder panel)")) {
    return true;
  }
  // Open is the default button of the panel.
  driver(report, "key", String(pid), "36");
  report.log("pressed Return in the folder panel");
  await sleep(2000);
  return true;
}

// Goes from the first screen to the first agent Send. Each loop reads the
// accessibility tree and takes the first matching step.
async function driveToFirstSend(report, pid, home, prompt) {
  const deadline = Date.now() + UI_TIMEOUT_MS;
  const done = new Set();
  let idle = 0;
  while (Date.now() < deadline) {
    if (!alive(pid)) {
      report.log("the app ended before the first Send");
      return false;
    }
    const nodes = readTree(report, pid, "screen");
    if (nodes.some((node) => node.label.includes(WINDOW_ERROR_TEXT))) {
      report.facts.windowErrorSeen = true;
      report.log(`the window shows "${WINDOW_ERROR_TEXT}"`);
      return false;
    }
    if (has(nodes, "AXButton", /^No thanks$/)) {
      report.facts.consentDeclined = true;
      await press(report, pid, "AXButton", "^No thanks$", "No thanks (usage events)");
      continue;
    }
    if (has(nodes, "AXButton", /Let.s try it on my project/)) {
      await press(report, pid, "AXButton", "Let.s try it on my project", "Let's try it on my project");
      continue;
    }
    if (has(nodes, "AXButton", /Choose my first task/)) {
      await press(report, pid, "AXButton", "Choose my first task", "Choose my first task");
      continue;
    }
    if (!done.has("folder") && has(nodes, "AXButton", /^Choose a project folder$/)) {
      done.add("folder");
      await press(report, pid, "AXButton", "^Choose a project folder$", "Choose a project folder");
      await chooseFolder(report, pid, join(home, "project"));
      continue;
    }
    if (has(nodes, "*", /^Your first task$/) && has(nodes, "AXButton", /Run my first task/)) {
      await typeInto(report, pid, "AXTextArea", "^Your first task$", prompt);
      checkTypedPrompt(report, readTree(report, pid, "first-task-ready"), /^Your first task$/, prompt);
      if (await press(report, pid, "AXButton", "Run my first task", "Run my first task")) {
        report.facts.sendPath = "guided first task";
        return true;
      }
      continue;
    }
    if (has(nodes, "*", /^Message$/) && has(nodes, "AXButton", /^Send message$/)) {
      if (has(nodes, "AXRadioButton", /^Agent$/)) {
        await press(report, pid, "AXRadioButton", "^Agent$", "Agent mode");
      }
      await typeInto(report, pid, "AXTextArea", "^Message$", prompt);
      checkTypedPrompt(report, readTree(report, pid, "composer-ready"), /^Message$/, prompt);
      if (await press(report, pid, "AXButton", "^Send message$", "Send message")) {
        report.facts.sendPath = "composer";
        return true;
      }
      continue;
    }
    // A Pro mode conversation that the app reopened: the agent runs in the
    // terminal pane, and a prompt line with Return is the Send.
    if (has(nodes, "*", /^Claude embedded terminal$/) && has(nodes, "AXTextArea", /^Terminal input$/)) {
      const focus = driver(report, "focus", String(pid), "AXTextArea", "^Terminal input$");
      report.log(`focus /^Terminal input$/: ${focus.output}`);
      if (focus.ok) {
        await sleep(500);
        driver(report, "type", String(pid), prompt);
        await sleep(500);
        driver(report, "key", String(pid), "36");
        report.log("typed the smoke prompt and Return in the agent terminal");
        report.facts.sendPath = "agent terminal";
        return true;
      }
    }
    if (done.has("folder") && has(nodes, "AXButton", /I.ll start with my own question/)) {
      await press(report, pid, "AXButton", "I.ll start with my own question", "own question");
      continue;
    }
    idle += 1;
    report.log(`no known step on screen (${idle})`);
    await sleep(3000);
  }
  report.log("the driver did not reach the first Send in time");
  return false;
}

async function watchAfterSend(report, pid, home, prompt, logOffset) {
  const cliLog = join(home, ".smoke", "claude-fixture.log");
  const readLog = () => (existsSync(cliLog) ? readFileSync(cliLog, "utf8").slice(logOffset) : "");
  const start = Date.now();
  let hookSeenAt = null;
  let diedAt = null;
  while (true) {
    const markers = readCliMarkers(readLog(), prompt);
    if (markers.hookRan && hookSeenAt === null) {
      hookSeenAt = Date.now();
      report.log("SessionStart hook ran");
    }
    if (!alive(pid)) {
      diedAt = Date.now();
      report.log("the app process ended");
      break;
    }
    if (hookSeenAt !== null && Date.now() - hookSeenAt >= WATCH_AFTER_HOOK_SECONDS * 1000) {
      break;
    }
    if (hookSeenAt === null && Date.now() - start > HOOK_TIMEOUT_MS) {
      report.log("no hook within the time limit");
      break;
    }
    await sleep(1000);
  }
  const markers = readCliMarkers(readLog(), prompt);
  const aliveAfterHookSeconds =
    hookSeenAt === null ? null : Math.round(((diedAt ?? Date.now()) - hookSeenAt) / 1000);
  return {
    hookRan: markers.hookRan,
    promptReceived: markers.promptReceived,
    promptSessionId: markers.promptSessionId,
    aliveAfterHookSeconds,
    appExited: diedAt !== null,
  };
}

function readHeader(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

// New crash reports of Halv since sinceMs. With earlierVersion (update
// run), a report that names that version is a late report of the stable
// version, which the updated app replaced: it is kept in the report folder
// and returned in `earlier`, but it does not count for the updated app.
function crashReports(report, sinceMs, earlierVersion = null) {
  const dirs = [
    join(userInfo().homedir, "Library", "Logs", "DiagnosticReports"),
    "/Library/Logs/DiagnosticReports",
  ];
  const found = [];
  const earlier = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      continue;
    }
    const entries = [];
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try {
        entries.push({ name, path, mtimeMs: statSync(path).mtimeMs, header: readHeader(path) });
      } catch {
        // A report that ReportCrash is still writing.
      }
    }
    for (const name of newHalvCrashReports(entries, sinceMs)) {
      const entry = entries.find((item) => item.name === name);
      mkdirSync(join(report.out, "crash"), { recursive: true });
      copyFileSync(entry.path, join(report.out, "crash", name));
      if (earlierVersion && crashReportAppVersion(entry.header) === earlierVersion) {
        earlier.push(name);
      } else {
        found.push(name);
      }
    }
  }
  return { found, earlier };
}

function collectLogs(report, startStamp, home) {
  const realHome = realpathSync(home);
  const revoked = run(
    report,
    "log",
    ["show", "--start", startStamp, "--style", "compact", "--predicate", 'eventMessage CONTAINS "revoked access"'],
    { quiet: true },
  );
  const lines = [...new Set([...revokedAccessLines(revoked.stdout, realHome), ...revokedAccessLines(revoked.stdout, home)])];
  report.write("log-revoked-access.txt", lines.join("\n"));
  const gatekeeper = run(
    report,
    "log",
    [
      "show",
      "--start",
      startStamp,
      "--style",
      "compact",
      "--predicate",
      'process == "syspolicyd" OR process == "amfid" OR process == "XprotectService" OR eventMessage CONTAINS "revoked access" OR eventMessage CONTAINS "halv"',
    ],
    { quiet: true },
  );
  report.write("log-gatekeeper.txt", gatekeeper.stdout.split("\n").slice(-4000).join("\n"));
  return lines;
}

// A process can end between alive() and kill(), for example an app that
// crashes. That must not stop the smoke test.
function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

async function stopApp(report, pid, app, home) {
  if (alive(pid)) {
    signal(pid, "SIGTERM");
    for (let i = 0; i < 20 && alive(pid); i += 1) {
      await sleep(500);
    }
    if (alive(pid)) {
      signal(pid, "SIGKILL");
    }
  }
  // The supervisor and the agent terminals of this profile. pgrep also
  // matches this script, whose arguments name the profile folder.
  const own = new Set([process.pid, process.ppid]);
  const patterns = [home];
  if (report.facts.runningPath) {
    // The supervisor of this app copy only, never of another Halv.
    patterns.push(`${dirname(report.facts.runningPath)}/halv-supervisor`);
  }
  for (const pattern of patterns) {
    const pids = run(report, "pgrep", ["-f", pattern], { quiet: true })
      .stdout.split("\n")
      .map((line) => Number(line.trim()))
      .filter((other) => other > 0 && !own.has(other));
    for (const other of pids) {
      signal(other, "SIGKILL");
    }
  }
  await sleep(2000);
}

// One launch of an installed app on the profile, up to the end of the watch.
async function runOnce(report, { label, app, home, expectedVersion, prompt, checks, afterUpdate }) {
  report.log(`=== ${label}`);
  report.facts = { label };
  const version = appVersion(report, app);
  const startMs = Date.now();
  const startStamp = logTimestamp(new Date(startMs - 2000));
  const cliLog = join(home, ".smoke", "claude-fixture.log");
  const logOffset = existsSync(cliLog) ? readFileSync(cliLog, "utf8").length : 0;
  let pid = null;
  let sendDone = false;
  let watch = {
    hookRan: false,
    promptReceived: false,
    promptSessionId: null,
    aliveAfterHookSeconds: null,
    appExited: false,
  };
  try {
    pid = await launch(report, app, home);
    await sleep(5000);
    if (afterUpdate) {
      readTree(report, pid, "reopened");
    }
    sendDone = await driveToFirstSend(report, pid, home, prompt);
    if (sendDone) {
      readTree(report, pid, "after-send");
      watch = await watchAfterSend(report, pid, home, prompt, logOffset);
    } else {
      watch.appExited = !alive(pid);
    }
    if (alive(pid)) {
      const nodes = readTree(report, pid, "end");
      if (nodes.some((node) => node.label.includes(WINDOW_ERROR_TEXT))) {
        report.facts.windowErrorSeen = true;
      }
    } else {
      capture(report, "end-app-gone");
    }
  } catch (error) {
    report.log(`error: ${error.stack ?? error}`);
    report.facts.error = String(error.message ?? error);
  }
  if (pid !== null && !alive(pid)) {
    // ReportCrash writes the report a few seconds after the crash.
    await sleep(15_000);
  }
  // A report of the stable version can only be told apart when the versions
  // differ; otherwise every report counts.
  const earlierVersion =
    afterUpdate?.earlierVersion && afterUpdate.earlierVersion !== expectedVersion
      ? afterUpdate.earlierVersion
      : null;
  const crashes = crashReports(report, startMs - 1000, earlierVersion);
  const notes = [];
  if (crashes.earlier.length > 0) {
    report.facts.earlierVersionCrashReports = crashes.earlier;
    notes.push(
      `crash reports of the stable version ${earlierVersion}, recorded, not gating: ${crashes.earlier.join(", ")}`,
    );
  }
  const revoked = collectLogs(report, startStamp, home);
  let history = { historyPresent: null, historyNote: null };
  if (existsSync(cliLog)) {
    copyFileSync(cliLog, join(report.out, "claude-fixture.log"));
  }
  if (afterUpdate) {
    const logSince = existsSync(cliLog) ? readFileSync(cliLog, "utf8").slice(logOffset) : "";
    const { sessions } = readCliMarkers(logSince, prompt);
    report.facts.sessionsAfterUpdate = sessions;
    history = updateHistoryCheck(sessions, afterUpdate.earlierSessionId);
    report.log(
      history.historyPresent === null
        ? history.historyNote
        : `agent session ${afterUpdate.earlierSessionId} of the earlier version reopened: ${history.historyPresent} (${JSON.stringify(sessions)})`,
    );
  }
  if (pid !== null) {
    await stopApp(report, pid, app, home);
  }
  const observations = {
    expectedVersion,
    appVersion: version,
    signatureChecks: checks,
    updaterBundle: Boolean(afterUpdate),
    sendDone,
    ...watch,
    crashReports: crashes.found,
    revokedAccessLines: revoked,
    windowErrorSeen: Boolean(report.facts.windowErrorSeen),
    historyPresent: history.historyPresent,
    historyNote: history.historyNote,
    notes,
  };
  const verdict = evaluateRun(observations);
  report.log(formatVerdict(label, verdict));
  return { label, ...verdict, observations, facts: report.facts };
}

function summarize(report, result) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const lines = [`### ${result.title}`, "", "```text"];
  if (result.stableRun) {
    lines.push(formatVerdict(result.stableRun.label, result.stableRun));
  }
  for (const runResult of result.runs) {
    lines.push(formatVerdict(runResult.label, runResult));
  }
  lines.push(`overall: ${result.passed ? "PASS" : "FAIL"}`, "```", "");
  if (summary) {
    appendFileSync(summary, `${lines.join("\n")}\n`);
  }
  report.write("verdict.json", `${JSON.stringify(result, null, 2)}\n`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "expect-failure") {
    // A control that gives the smoke test one known defect passes only when
    // the run failed for that reason, not for any other.
    if (!options.verdict || !options.codes) {
      throw new Error("--verdict and --codes are required");
    }
    const check = failedOnlyWith(
      JSON.parse(readFileSync(resolve(options.verdict), "utf8")),
      options.codes.split(","),
    );
    console.log(`expected failure: ${check.ok ? "yes" : "NO"} (${check.reason})`);
    process.exitCode = check.ok ? 0 : 1;
    return;
  }
  if (!["fresh", "update"].includes(options.mode)) {
    throw new Error("usage: smoke-signed-macos.mjs fresh|update|expect-failure ...");
  }
  for (const required of ["version", "home", "out"]) {
    if (!options[required]) {
      throw new Error(`--${required} is required`);
    }
  }
  const home = resolve(options.home);
  const report = new Report(resolve(options.out));
  report.machine = {};
  report.install = {};
  report.facts = {};
  report.log(`mode ${options.mode}, macOS ${run(report, "sw_vers", ["-productVersion"], { quiet: true }).output}, ${process.arch}`);
  if (options.ci) {
    prepareMachine(report);
  } else {
    report.machine.gatekeeperAfter = run(report, "spctl", ["--status"]).output;
  }
  const access = driver(report, "check");
  report.machine.accessibility = access.ok ? access.output : `denied: ${access.output}`;
  if (!access.ok) {
    throw new Error(`osascript cannot read the accessibility tree: ${access.output}`);
  }
  prepareHome(report, home);
  // The folder that gets the app. A user drags it to /Applications; on a
  // shared Mac the default keeps it in the test profile.
  const installDir = resolve(options.installDir ?? join(home, "Applications"));
  mkdirSync(installDir, { recursive: true });
  const prompt = `Halv smoke prompt ${randomUUID().slice(0, 8)}`;
  const result = {
    title: "",
    mode: options.mode,
    machine: report.machine,
    install: report.install,
    runs: [],
  };

  if (options.mode === "fresh") {
    if (!options.dmg) {
      throw new Error("--dmg is required");
    }
    checkSha256(report, resolve(options.dmg), options.sha256sums);
    result.title = `Fresh profile: ${basename(options.dmg)}`;
    result.testedFiles = { [basename(options.dmg)]: sha256Hex(readFileSync(resolve(options.dmg))) };
    const app = installFromDmg(report, resolve(options.dmg), home, installDir);
    const checks = signatureChecks(report, app);
    result.runs.push(
      await runOnce(report, {
        label: `first launch and first agent Send (${options.version})`,
        app,
        home,
        expectedVersion: options.version,
        prompt,
        checks,
      }),
    );
  } else {
    for (const required of ["fromDmg", "fromVersion", "tarball"]) {
      if (!options[required]) {
        throw new Error(`--${required.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`);
      }
    }
    const fromDmg = resolve(options.fromDmg);
    const tarball = resolve(options.tarball);
    checkSha256(report, fromDmg, options.fromSha256sums ? [options.fromSha256sums] : []);
    checkSha256(report, tarball, options.sha256sums);
    result.title = `Update ${options.fromVersion} -> ${options.version} on one profile`;
    result.testedFiles = { [basename(tarball)]: sha256Hex(readFileSync(tarball)) };
    const app = installFromDmg(report, fromDmg, home, installDir);
    const stable = await runOnce(report, {
      label: `profile made by the stable version ${options.fromVersion} (recorded, not gating)`,
      app,
      home,
      expectedVersion: options.fromVersion,
      prompt,
      checks: signatureChecks(report, app),
    });
    result.stableRun = stable;

    const signaturePath = options.signature ?? `${tarball}.sig`;
    const publicKey = JSON.parse(readFileSync(join(REPO, "src-tauri", "tauri.conf.json"), "utf8"))
      .plugins.updater.pubkey;
    const updaterSignature = verifyUpdaterSignature(
      readFileSync(tarball),
      readFileSync(signaturePath, "utf8"),
      publicKey,
    );
    report.log(`updater signature of ${basename(tarball)}: ${updaterSignature.reason}`);
    const extract = join(home, ".smoke", "update");
    mkdirSync(extract, { recursive: true });
    run(report, "tar", ["-xzf", tarball, "-C", extract], { allowFail: false });
    const bundle = readdirSync(extract).find((name) => name.endsWith(".app"));
    if (!bundle) {
      throw new Error("the updater archive has no app bundle");
    }
    // The updater replaces the bundle with the archive content. The app
    // downloads the archive itself, so it has no quarantine attribute.
    run(report, "rm", ["-rf", app], { allowFail: false });
    run(report, "ditto", [join(extract, bundle), app], { allowFail: false });
    const checks = [
      ...signatureChecks(report, app),
      { name: "updater-signature", ok: updaterSignature.ok, details: `updater signature: ${updaterSignature.reason}` },
    ];
    const nextPrompt = `Halv smoke prompt after update ${randomUUID().slice(0, 8)}`;
    result.runs.push(
      await runOnce(report, {
        label: `update to ${options.version}: same profile, earlier agent session, agent Send`,
        app,
        home,
        expectedVersion: options.version,
        prompt: nextPrompt,
        checks,
        afterUpdate: {
          earlierSessionId: stable.observations.promptSessionId,
          earlierVersion: options.fromVersion,
        },
      }),
    );
  }
  result.passed = result.runs.every((runResult) => runResult.passed);
  summarize(report, result);
  report.log(`overall: ${result.passed ? "PASS" : "FAIL"}`);
  process.exitCode = result.passed ? 0 : 1;
}

main().catch((error) => {
  console.error(error.stack ?? String(error));
  process.exitCode = 2;
});
