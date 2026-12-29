// Drives the real Halv app on Windows through the WebView2 debugging port:
// a shell goes on after an ended agent, and the window changes its size.
// Usage: node size.mjs <folder of the app> [case ...]
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const [build, ...only] = process.argv.slice(2);
const root = process.cwd(), out = path.join(root, "out", build), bin = path.join(root, "bin"), home = os.homedir();
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), t0 = Date.now();
const say = (...a) => { const l = `QA +${((Date.now() - t0) / 1000).toFixed(1)}s ${a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}`; console.log(l); fs.appendFileSync(path.join(out, "driver.log"), l + "\n"); };
const repo = path.join(root, "alpha");
fs.mkdirSync(repo, { recursive: true }); fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
git("init", "-q", "-b", "main"); git("add", "."); git("-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init");
fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "qa@halv-qa.invalid", organizationUuid: "00000000-0000-4000-8000-000000000000", organizationName: "Halv QA fixture" } }));
/** What the agent program logged: its starts and each byte it read. */
const agent = () => { try { return fs.readFileSync(path.join(bin, "agent.log"), "utf8").trim().split("\n").map((l) => { const [at, pid, ...s] = l.split("\t"); return { at: +at, pid, s: s.join("\t") }; }); } catch { return []; } };
const starts = (from) => agent().slice(from).filter((e) => e.s.startsWith("start"));
const keys = (from) => agent().slice(from).filter((e) => e.s.startsWith("keys ")).map((e) => JSON.parse(e.s.slice(5).replace(/\\u\{([0-9a-f]+)\}/g, (_, h) => "\\u" + h.padStart(4, "0")).replace(/\\0/g, "\\u0000").replace(/\\'/g, "'"))).join("");

let app, browser, page, n = 0;
const sent = [];
async function launch() {
  const log = fs.openSync(path.join(out, "app.log"), "a");
  app = spawn(path.join(root, build, "halv.exe"), [], { cwd: root, stdio: ["ignore", log, log], env: { ...process.env, HOME: home, PATH: bin + ";" + process.env.PATH, RUST_BACKTRACE: "1" } });
  const mine = app; mine.on("exit", (c, s) => { mine.gone = true; say("app exit", c, s); });
  browser = page = undefined;
  for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP("http://127.0.0.1:9222").catch(() => null); }
  if (!browser) throw new Error("GAP no debugging port");
  for (let i = 0; i < 60 && !page; i++) { page = browser.contexts()[0]?.pages().find((p) => /tauri|localhost/.test(p.url()) && !p.url().includes("tray")); if (!page) await sleep(500); }
  // The app's own writes to a terminal, to tell a typed key from an answer of the pane.
  page.on("request", (r) => { const m = r.url().match(/ipc\.localhost\/(terminal_(?:write|resize|continue_shell)|agent_terminal_create|terminal_open)$/); if (m) sent.push({ at: Date.now(), cmd: m[1], body: (r.postData() ?? "").slice(0, 300) }); });
  page.on("console", (m) => fs.appendFileSync(path.join(out, "console.log"), `${m.type()} ${m.text().slice(0, 500)}\n`));
  await page.waitForFunction(() => document.body?.innerText.trim().length > 0, null, { timeout: 60000 });
}
const shot = async (label) => { try { await page.screenshot({ path: path.join(out, `${String(++n).padStart(2, "0")}-${label}.png`), timeout: 10000 }); } catch (e) { say("shot failed", label, String(e).slice(0, 120)); } };
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
async function dump(label) {
  await shot(label);
  const d = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 4000), ctl: [...document.querySelectorAll("button,textarea,input,a,[role]")].filter((e) => e.offsetParent).map((e) => [e.tagName, e.getAttribute("role"), e.getAttribute("aria-label") || (e.innerText || "").slice(0, 60), e.getAttribute("data-tree-key")]) }));
  fs.writeFileSync(path.join(out, `dump-${label}.json`), JSON.stringify(d, null, 1));
}
const list = () => invoke("terminal_list");
const pane = (id) => page.locator(`.terminal-pane[data-terminal-session-id="${id}"]`).first();
const shows = (id) => pane(id).isVisible().catch(() => false);
/** The rows that the pane draws now. */
const screen = (id) => page.evaluate((id) => [...document.querySelectorAll(`.terminal-pane[data-terminal-session-id="${id}"] .xterm-rows > div`)].map((e) => e.textContent.replace(/\u00a0/g, " ").trimEnd()), id);
const raw = async (id) => (await invoke("terminal_attach", { sessionId: id })).scrollback;
const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(100); } };
const type = async (id, text) => { await pane(id).locator(".xterm-screen").click({ timeout: 6000 }); await page.keyboard.type(text, { delay: 25 }); await page.keyboard.press("Enter"); await sleep(1500); };
async function reload() { await page.reload(); await page.waitForSelector(".project-tree-root", { timeout: 30000 }); await sleep(3500); }
async function closeAll() { for (const s of await list().catch(() => [])) { await invoke("terminal_close", { sessionId: s.id }).catch(() => {}); await sleep(300); await invoke("terminal_forget", { sessionId: s.id }).catch(() => {}); } await sleep(500);
  const { rows = [] } = await invoke("workspace_tabs_snapshot").catch(() => ({}));
  if (rows.length) await invoke("workspace_tabs_apply", { ops: rows.map(({ key }) => ({ type: "deleteTab", key })) });
  await page.setViewportSize({ width: 1180, height: 760 }); await reload(); }
async function newTab(item) {
  const before = new Set((await list()).map((s) => s.id));
  await page.getByRole("button", { name: "New tab", exact: true }).first().click({ timeout: 8000 });
  await page.getByRole("menuitem").filter({ hasText: item }).first().click({ timeout: 8000 });
  const id = await until(async () => (await list()).find((s) => !before.has(s.id))?.id, 10000);
  if (!id) throw new Error("GAP no terminal from the New tab menu");
  return id;
}

let project, created = 0;
async function conversation(title) {
  const model = "claude-sonnet-4-5";
  const c = await invoke("storage_set_conversation_goal", { conversationId: null, goal: null, model, projectId: project.id, workspaceId: null });
  await invoke("storage_set_conversation_mode", { conversationId: c.id, mode: "agent" });
  await invoke("storage_set_conversation_agent_backend", { conversationId: c.id, agentBackend: "claude_session", agentSessionModel: model });
  await invoke("storage_set_conversation_title", { conversationId: c.id, title });
  const now = Date.now();
  await invoke("workspace_tabs_apply", { ops: [{ type: "insertTab", row: { key: `conversation:${c.id}`, conversationId: c.id, shellWorkspaceId: null, customTitle: null, defaultTitle: null, position: created++, createdAt: now, activatedAt: now } }] });
  return c.id;
}
const openConversation = (title) => page.locator(".workspace-tab:visible").filter({ hasText: title }).first().click({ position: { x: 40, y: 10 }, timeout: 8000 });

const results = [];
/** The app's warnings of a refused console size. */
const resizeWarnings = () => ["app.log", "console.log"].flatMap((f) => { try { return fs.readFileSync(path.join(out, f), "utf8").split("\n").filter((l) => /failed to resize/i.test(l)).map((l) => l.slice(0, 300)); } catch { return []; } });
async function run(name, f) {
  const problems = [], row = {}, bad = (p) => problems.push(p), mark = sent.length, warned = resizeWarnings().length, at = Date.now();
  try { await f({ row, bad, name }); } catch (e) { bad((String(e.message ?? e).match(/^(GAP|BLOCKED)/) ? "" : "GAP ") + String(e.message ?? e).slice(0, 400)); await dump(`${name}-gap`).catch(() => {}); }
  row.resizeWarnings = resizeWarnings().slice(warned); if (row.resizeWarnings.length) say("resize warnings", name, row.resizeWarnings);
  row.sent = sent.slice(mark).map((x) => ({ ...x, at: x.at - at })); row.agent = agent().filter((e) => e.at >= at).map((e) => ({ ...e, at: e.at - at }));
  fs.writeFileSync(path.join(out, `case-${name}.json`), JSON.stringify({ name, problems, ...row }, null, 1));
  results.push({ name, problems }); say(problems.length ? "FAIL" : "PASS", name, problems, JSON.stringify({ ...row, sent: undefined, agent: undefined }).slice(0, 1500));
  await closeAll().catch(() => {});
}
/** The live agent shows its text, takes typed text, and reads no other byte. */
async function useAgent(id, from, text, { row, bad, name }) {
  const early = keys(from); if (early) bad("the agent read before any typing: " + JSON.stringify(early));
  const drawn = await screen(id); if (!drawn.some((l) => l.includes("QA-AGENT-READY"))) bad("the pane does not show the agent's text: " + JSON.stringify(drawn.filter(Boolean)));
  await type(id, text); await shot(`${name}-typed`);
  const got = keys(from); row.agentRead = got; if (got !== text + "\r") bad(`the agent read ${JSON.stringify(got)}`);
  row.screen = (await screen(id)).filter(Boolean); if (!row.screen.includes(`GOT LINE "${text}"`)) bad("the pane does not show the agent's answer");
}
/** cmd.exe shows its prompt, and the first typed command runs with nothing before it. */
async function useShell(id, tag, { row, bad, name }) {
  const drawn = await screen(id); row.before = drawn.filter(Boolean);
  if (!/^[A-Z]:\\[^>]*>$/.test(row.before.at(-1) ?? "")) bad("the last row before typing is not an empty prompt: " + JSON.stringify(row.before.at(-1)));
  await type(id, `echo ${tag}%OS%`); await shot(`${name}-typed`);
  row.screen = (await screen(id)).filter(Boolean);
  if (!row.screen.some((l) => l.endsWith(`>echo ${tag}%OS%`))) bad("the prompt row is not the typed command");
  if (!row.screen.includes(`${tag}Windows_NT`)) bad("the command gave no answer");
}
const agentStarted = async (from, c) => { const s = await until(() => starts(from)[0], 8000); if (!s) { c.bad("the agent did not start"); return false; } return true; };

async function main() {
  await launch();
  await page.evaluate(() => { for (const [k, v] of Object.entries({ "halv.connectGateDismissed": "1", "halv.welcomeSeen": "1", "halv.consentBannerShown": "1", "halv.cloudInfoSeen": "1", "halv.importSessions.offered.v1": "1", "halv.guidedFirstTask": "dismissed", "halv.agent-terminal-app": "built-in" })) localStorage.setItem(k, v); });
  project = await invoke("project_add_local", { path: repo });
  await invoke("preferences_set_headroom_enabled", { headroomEnabled: false }).catch(() => {});
  await reload(); await dump("ready"); say("lanes", JSON.stringify(await invoke("agent_session_lane_options")).slice(0, 400));

  const LINES = 14, SAME = { width: 1180, height: 760 }, LARGER = { width: 1180, height: 1300 }, SMALLER = { width: 1180, height: 520 };
  const size = async (v) => { await page.setViewportSize(v); await sleep(2000); };
  const rowsOf = async (id) => (await list()).find((s) => s.id === id)?.rows;
  const line = async (id, text) => { await page.keyboard.type(text, { delay: 10 }); await page.keyboard.press("Enter"); await sleep(350); };
  /** The whole history, from the top, as a user scrolls it. */
  async function history(id, wanted, c) {
    await pane(id).locator(".xterm-screen").hover(); const all = [await screen(id)];
    for (let k = 0, same = 0; k < 80 && same < 3; k++) { await page.mouse.wheel(0, -120); await sleep(120); const now = await screen(id); same = JSON.stringify(now) === JSON.stringify(all.at(-1)) ? same + 1 : 0; if (!same) all.push(now); }
    await shot(`${c.name}-top`); c.row.history = all; const flat = all.flat();
    const lost = wanted.filter((w) => !flat.some((l) => w instanceof RegExp ? w.test(l) : l === w)); if (lost.length) c.bad("lost from the history: " + lost.join(", "));
  }
  const wanted = ["QA-AGENT-READY", ...Array.from({ length: LINES }, (_, k) => `GOT LINE "line${k + 1}"`), /^\[Claude Code exited \d · shell\]$/, /Microsoft Windows/];
  const MARKER = /^\[Claude Code exited \d · shell\]$/;
  const firstRow = (c) => { if (!MARKER.test(c.row.shellStart[0] ?? "")) c.bad("the first row of the pane is not the exited line: " + JSON.stringify(c.row.shellStart[0])); };
  /** A message starts the agent, which exits 0 after `ms` without any text. */
  const silent = (ms) => async (c) => {
    const title = `Case ${c.name}.`, text = "write the report"; await conversation(title);
    await reload(); await openConversation(title); await sleep(2000);
    const box = page.locator('textarea[aria-label="Message"]:visible').first(), from = agent().length;
    fs.writeFileSync(path.join(bin, "silent.txt"), String(ms));
    try {
      await box.click({ timeout: 10000 }); await page.keyboard.type(text); await page.keyboard.press("Enter");
      if (!await until(() => agent().slice(from).some((e) => e.s === "exit 0 without text"), 12000 + ms)) return c.bad("BLOCKED the agent did not start");
      const shell = await until(async () => (await list()).find((s) => s.continuedFrom), 10000);
      if (!shell) throw new Error("GAP no shell after the agent");
      if (!await until(() => shows(shell.id), 6000)) throw new Error("GAP no pane for the shell");
      await sleep(3000); await shot(`${c.name}-shell`); c.row.shellRows = shell.rows; c.row.shellStart = await screen(shell.id); c.row.paneRows = c.row.shellStart.length; firstRow(c);
      c.row.composer = await box.inputValue({ timeout: 2000 }).catch(() => null);
      await useShell(shell.id, "ON", c); await history(shell.id, [MARKER, /Microsoft Windows/], c);
    } finally { fs.rmSync(path.join(bin, "silent.txt"), { force: true }); }
  };
  /** An agent ends, the window changes, and a shell goes on in its pane. */
  const goesOn = ({ end, hidden, beforeEnd, atEnd, afterEnd, afterShell }) => async (c) => {
    const from = agent().length, id = await newTab("Claude"); if (!await until(() => starts(from)[0], 8000)) return c.bad("BLOCKED the agent did not start");
    await until(() => shows(id), 5000); await sleep(1500); await pane(id).locator(".xterm-screen").click();
    for (let k = 1; k <= LINES; k++) await line(id, `line${k}`);
    if (hidden) { const other = await newTab("New Terminal"); await until(() => shows(other), 5000); await sleep(1500); if (await shows(id)) c.bad("GAP the agent pane still shows"); }
    if (beforeEnd) await size(beforeEnd);
    c.row.agentRows = await rowsOf(id);
    if (hidden) await invoke("terminal_write", { sessionId: id, data: end + "\r" }); else { await page.keyboard.type(end); await page.keyboard.press("Enter"); }
    if (atEnd) await page.setViewportSize(atEnd);
    await sleep(3000); if (!hidden) await shot(`${c.name}-ended`);
    if (afterEnd) { await size(afterEnd); await shot(`${c.name}-resized`); }
    const next = async () => (await list()).find((s) => s.continuedFrom === id);
    let shell = await next(); c.row.automatic = Boolean(shell); if (c.row.automatic !== (end === "quit")) c.bad("GAP automatic is " + c.row.automatic);
    if (!shell) { await page.getByRole("button", { name: "Open shell here", exact: true }).first().click({ timeout: 6000 }); shell = await until(next, 8000); }
    if (!shell) throw new Error("GAP no shell after the agent");
    c.row.shellRows = shell.rows;
    if (hidden) await page.locator(".workspace-tab:visible").first().click({ position: { x: 40, y: 10 }, timeout: 5000 });
    if (!await until(() => shows(shell.id), 6000)) throw new Error("GAP no pane for the shell");
    await sleep(3000); c.row.paneRows = (await screen(shell.id)).length; await shot(`${c.name}-shell`); c.row.shellStart = await screen(shell.id); firstRow(c);
    if (afterShell) { await size(afterShell); c.row.paneRows = (await screen(shell.id)).length; await shot(`${c.name}-shell-resized`); }
    await useShell(shell.id, "ON", c); await history(shell.id, wanted, c);
  };
  const cases = {
    "button-same": goesOn({ end: "fail" }),
    "button-larger": goesOn({ end: "fail", afterEnd: LARGER }),
    "button-smaller": goesOn({ end: "fail", afterEnd: SMALLER }),
    "automatic-same": goesOn({ end: "quit" }),
    "automatic-larger-before-exit": goesOn({ end: "quit", beforeEnd: LARGER }),
    "automatic-larger-at-exit": goesOn({ end: "quit", atEnd: LARGER }),
    "automatic-smaller-at-exit": goesOn({ end: "quit", atEnd: SMALLER }),
    "silent-exit-after-2s": silent(2000),
    "silent-exit-at-once": silent(0),
    "automatic-hidden-larger": goesOn({ end: "quit", hidden: true, beforeEnd: LARGER }),
    "automatic-then-larger": goesOn({ end: "quit", afterShell: LARGER }),
    // No agent: what a larger window does to any shell.
    "plain-shell-then-larger": async (c) => {
      const id = await newTab("New Terminal"); await until(() => shows(id), 5000); await sleep(2500); await pane(id).locator(".xterm-screen").click();
      for (let k = 1; k <= 30; k++) await line(id, `echo out${k}`);
      await size(LARGER); await shot(`${c.name}-resized`); await useShell(id, "ON", c);
      await history(id, Array.from({ length: 30 }, (_, k) => `out${k + 1}`), c);
    },
  };
  for (const [name, f] of Object.entries(cases)) if (!only.length || only.includes(name)) await run(name, f);
}
let code = 0;
try { await main(); } catch (e) { code = 1; say("FAILED", String(e.stack ?? e).slice(0, 900)); await dump("failed").catch(() => {}); }
try { fs.copyFileSync(path.join(bin, "agent.log"), path.join(out, "agent.log")); } catch {}
say("SUMMARY", os.release()); for (const r of results) say(r.problems.length ? "FAIL" : "PASS", r.name, r.problems.join(" | "));
app?.kill(); await sleep(500); process.exit(code || (results.some((r) => r.problems.length) ? 1 : 0));
