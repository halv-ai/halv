// QA of the terminal close in the real Windows app, through the WebView2 debugging port.
//   shell   a tab with a shell that runs ping
//   beside  a conversation with a live Claude terminal and a shell that runs ping beside it
// Each case clicks the X of the tab once and answers the question of the app.
// Usage: node close.mjs <folder of the app>
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const build = process.argv[2], here = import.meta.dirname, root = process.cwd(), out = path.join(root, "out", build), bin = path.join(root, "bin"), home = os.homedir();
const db = path.join(process.env.APPDATA, "ai.halv.app", "halv.sqlite3");
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), t0 = Date.now();
const say = (...a) => { const l = `QA +${((Date.now() - t0) / 1000).toFixed(1)}s ${a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}`; console.log(l); fs.appendFileSync(path.join(out, "driver.log"), l + "\n"); };
const repo = path.join(root, "alpha"); fs.mkdirSync(repo, { recursive: true }); fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
const inRepo = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
inRepo("init", "-q", "-b", "main"); inRepo("add", "."); inRepo("-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init");
fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "qa@halv-qa.invalid", organizationUuid: "00000000-0000-4000-8000-000000000000", organizationName: "Halv QA fixture" } }));

let app, page, n = 0; const ipc = [];
async function launch() {
  const log = fs.openSync(path.join(out, "app.log"), "a");
  app = spawn(path.join(root, build, "halv.exe"), [], { cwd: root, stdio: ["ignore", log, log], env: { ...process.env, HOME: home, PATH: bin + ";" + process.env.PATH, RUST_BACKTRACE: "1" } });
  app.on("exit", (c, s) => say("app exit", c, s));
  let browser; page = undefined;
  for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP("http://127.0.0.1:9222").catch(() => null); }
  if (!browser) throw new Error("GAP no debugging port");
  for (let i = 0; i < 60 && !page; i++) { page = browser.contexts()[0]?.pages().find((p) => /tauri|localhost/.test(p.url()) && !p.url().includes("tray")); if (!page) await sleep(500); }
  const cmd = (r) => r.url().match(/ipc\.localhost\/(terminal_\w+|agent_\w+|workspace_tabs_apply)$/)?.[1];
  page.on("request", (r) => { const c = cmd(r); if (c) ipc.push({ at: Date.now(), ask: c }); });
  page.on("response", (r) => { const c = cmd(r.request()); if (c) ipc.push({ at: Date.now(), answer: c }); });
  page.on("console", (m) => fs.appendFileSync(path.join(out, "console.log"), `${m.type()} ${m.text().slice(0, 500)}\n`));
  await page.waitForFunction(() => document.body?.innerText.trim().length > 0, null, { timeout: 60000 });
}
const shot = async (label) => { try { await page.screenshot({ path: path.join(out, `${String(++n).padStart(2, "0")}-${label.replace(/[^\w.]+/g, "-")}.png`), timeout: 10000 }); } catch (e) { say("shot failed", label, String(e).slice(0, 120)); } };
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const until = async (f, ms, step = 100) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(step); } };
const list = () => invoke("terminal_list");
const alerts = () => page.evaluate(() => [...document.querySelectorAll("[role=alert]")].filter((e) => e.getClientRects().length).map((e) => e.innerText.slice(0, 200)));
const panes = () => page.evaluate(() => [...document.querySelectorAll(".terminal-pane[data-terminal-session-id]")].filter((e) => e.offsetParent).map((e) => e.dataset.terminalSessionId));
const text = () => page.evaluate(() => [...document.querySelectorAll('textarea[aria-label="Message"]')].filter((e) => e.offsetParent).map((e) => e.value));
const check = () => JSON.parse(execFileSync("python", [path.join(here, "check.py"), db], { encoding: "utf8" }));
/** The programs that run in a terminal of Halv: the children of the app (on Windows it has no supervisor), and theirs. */
function programs() {
  const all = JSON.parse(execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"], { encoding: "utf8", maxBuffer: 1 << 26 }));
  const inside = new Set(all.filter((p) => /^halv.*\.exe$/i.test(p.Name)).map((p) => p.ProcessId)); const heads = new Set(inside);
  for (let more = true; more;) { more = false; for (const p of all) if (inside.has(p.ParentProcessId) && !inside.has(p.ProcessId)) { inside.add(p.ProcessId); more = true; } }
  return all.filter((p) => inside.has(p.ProcessId) && !heads.has(p.ProcessId) && !/conhost|openconsole|msedgewebview2|^(git|powershell|python|node)\.exe$/i.test(p.Name)).map((p) => [p.ProcessId, p.Name, (p.CommandLine ?? "").slice(0, 100)]);
}
async function lock(seconds) {
  const p = spawn("python", [path.join(here, "lock.py"), db, String(seconds)]), l = { text: "" }; p.stdout.on("data", (d) => l.text += d); p.stderr.on("data", (d) => l.text += d); l.end = new Promise((r) => p.on("exit", r));
  if (!await until(() => l.text.includes("held"), 15000, 5)) throw new Error("GAP no lock: " + l.text); return l;
}
async function watch(ms) {
  const p = spawn(path.join(bin, "win.exe"), ["watch", String(app.pid), String(ms)]), w = { text: "" }; p.stdout.on("data", (d) => w.text += d); w.end = new Promise((r) => p.on("exit", r));
  if (!await until(() => w.text.includes("watching"), 5000, 5)) throw new Error("GAP no window to watch"); w.worst = async () => { await w.end; return Number(w.text.match(/worst=(\d+)/)?.[1]); }; return w;
}
async function reload() { await page.reload(); await page.waitForSelector(".project-tree-root", { timeout: 30000 }); await sleep(3500); }
async function clear() {
  for (const s of await list()) { await invoke("terminal_close", { sessionId: s.id }).catch(() => {}); await sleep(300); await invoke("terminal_forget", { sessionId: s.id }).catch(() => {}); }
  const { rows = [] } = await invoke("workspace_tabs_snapshot"); if (rows.length) await invoke("workspace_tabs_apply", { ops: rows.map(({ key }) => ({ type: "deleteTab", key })) });
  await reload(); const left = programs(); for (const [pid] of left) try { execFileSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore" }); } catch {} return left;
}
let project, created = 0;
async function conversation(title) {
  const model = "claude-sonnet-4-5", c = await invoke("storage_set_conversation_goal", { conversationId: null, goal: null, model, projectId: project.id, workspaceId: null });
  await invoke("storage_set_conversation_mode", { conversationId: c.id, mode: "agent" });
  await invoke("storage_set_conversation_agent_backend", { conversationId: c.id, agentBackend: "claude_session", agentSessionModel: model });
  await invoke("storage_set_conversation_title", { conversationId: c.id, title });
  const now = Date.now(); await invoke("workspace_tabs_apply", { ops: [{ type: "insertTab", row: { key: `conversation:${c.id}`, conversationId: c.id, shellWorkspaceId: null, customTitle: null, defaultTitle: null, position: created++, createdAt: now, activatedAt: now } }] });
  await reload(); await page.locator(".workspace-tab:visible").filter({ hasText: title }).first().click({ position: { x: 40, y: 10 }, timeout: 8000 }); await sleep(2000); return c.id;
}
const tabKeys = () => page.evaluate(() => [...document.querySelectorAll("[data-workspace-tab-key]:not([data-overflow])")].filter((e) => e.offsetParent).map((e) => e.dataset.workspaceTabKey));
const closeAt = (key) => page.evaluate((k) => { const e = [...document.querySelectorAll("[data-workspace-tab-key]:not([data-overflow])")].find((e) => e.dataset.workspaceTabKey === k), r = e?.closest(".workspace-tab-item").querySelector(".workspace-tab-close").getBoundingClientRect(); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; }, key);
/** The question of the app before a close. */
const confirm = async () => { const b = page.locator("[role=dialog][aria-modal=true] button").filter({ hasText: /^(Close|Stop)/ }).first(); if (!await until(() => b.isVisible().catch(() => false), 3000, 30)) return null; const t = await page.locator("[role=dialog][aria-modal=true]").first().innerText(); await b.click({ timeout: 5000 }); return t.slice(0, 160); };

const results = [];
async function run(name, f) {
  const row = {}, mine0 = programs().map((p) => p[1]), problems = [], mark = ipc.length, at = Date.now();
  try { await f(row, (p) => problems.push(p), name); } catch (e) { problems.push("GAP " + String(e.message ?? e).slice(0, 400)); await shot(name + "-gap"); }
  row.ipc = ipc.slice(mark).map((x) => ({ ...x, at: x.at - at })); fs.writeFileSync(path.join(out, `case-${name.replace(/[^\w.]+/g, "-")}.json`), JSON.stringify({ name, problems, ...row }, null, 1));
  results.push({ name, problems }); if (mine0.length) say("programs before", name, mine0); say(problems.length ? "FAIL" : "PASS", name, problems, { ...row, ipc: undefined });
  try { const left = await clear(); if (left.length) say("killed after", name, left); } catch (e) { say("clear failed", String(e).slice(0, 200)); }
}

const alive = (rows) => { const now = JSON.parse(execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,Name | ConvertTo-Json -Compress"], { encoding: "utf8", maxBuffer: 1 << 26 })); return rows.filter(([pid, name]) => now.some((p) => p.ProcessId === pid && p.Name === name)); };
/** The console hosts that the app started. */
const hosts = () => { const all = JSON.parse(execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress"], { encoding: "utf8", maxBuffer: 1 << 26 })), heads = all.filter((p) => /^halv.*\.exe$/i.test(p.Name)).map((p) => p.ProcessId); return all.filter((p) => heads.includes(p.ParentProcessId) && /conhost|openconsole/i.test(p.Name)).map((p) => p.ProcessId); };
const has = (rows, name) => rows.some((p) => p[1].toLowerCase() === name);
async function runPing(mine) {
  await sleep(2500); await page.locator(".terminal-pane:visible .xterm-helper-textarea").last().focus(); await page.keyboard.type("ping -n 600 127.0.0.1"); await page.keyboard.press("Enter");
  if (!await until(() => has(mine(), "ping.exe"), 15000, 500)) throw new Error("GAP ping does not run: " + JSON.stringify(mine())); await sleep(2500);
}
/** One click on the X. The tab must go, with no error and no program left. */
async function closeOnce(row, bad, name, key, mine) {
  row.programs = mine(); row.hosts = hosts(); await shot(name + "-before"); const x = await closeAt(key); if (!x) throw new Error("GAP no close button");
  // The X takes the pointer only after the app sees the pointer on the tab.
  const hit = () => page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest(".workspace-tab-close") !== null && document.elementFromPoint(x, y) !== null, x);
  await page.mouse.move(x[0], x[1], { steps: 5 }); if (!await until(hit, 5000, 50)) throw new Error("GAP the pointer does not reach the X"); await sleep(200);
  const t = Date.now(), gone = async () => !(await tabKeys()).includes(key); await page.mouse.click(x[0], x[1]); row.asked = await confirm();
  row.tabGoneMs = await until(gone, 6000, 30) ? Date.now() - t : null; await sleep(500); row.alerts = await alerts(); await shot(name + "-closed");
  await until(() => !alive(row.programs).length, 8000, 500); row.left = alive(row.programs); await until(() => !hosts().length, 8000, 500); row.hostsLeft = hosts(); say('console hosts', name, row.hosts, 'left', row.hostsLeft); if (row.hostsLeft.length) bad('CONSOLE HOST LEFT ' + row.hostsLeft); row.listed = (await list()).map((s) => s.status);
  if (row.tabGoneMs === null) bad("the first click does not close the tab"); if (row.alerts.length) bad("error: " + row.alerts.join(" | ")); if (row.left.length) bad("LEFT: " + JSON.stringify(row.left));
}
const shell = async (row, bad, name) => {
  await conversation(`Case ${name}.`); const was = await tabKeys(), before = programs().map((p) => p[0]), mine = () => programs().filter((p) => !before.includes(p[0]));
  await page.getByRole("button", { name: "New tab", exact: true }).first().click({ timeout: 8000 }); await page.getByRole("menuitem").filter({ hasText: "New Terminal" }).first().click({ timeout: 8000 });
  if (!await until(async () => (await panes()).length === 1, 15000)) throw new Error("GAP no terminal"); await runPing(mine);
  await closeOnce(row, bad, name, (await tabKeys()).find((k) => !was.includes(k)), mine);
};
const beside = async (row, bad, name) => {
  const title = `Case ${name}.`, id = await conversation(title), before = programs().map((p) => p[0]), mine = () => programs().filter((p) => !before.includes(p[0]));
  await page.locator('textarea[aria-label="Message"]:visible').first().click({ timeout: 8000 }); await page.keyboard.type("write the report"); await page.keyboard.press("Enter");
  if (!await until(async () => (await panes()).length === 1, 20000)) throw new Error("GAP no pane of Claude"); await sleep(3000); if (!has(mine(), "claude.exe")) throw new Error("GAP Claude does not run: " + JSON.stringify(mine()));
  await page.locator('summary[aria-label="Split terminal right"]:visible').first().click({ timeout: 6000 }); await page.getByRole("menuitem").filter({ hasText: /^Terminal/ }).first().click({ timeout: 6000 });
  if (!await until(async () => (await panes()).length === 2, 15000)) throw new Error("GAP no shell beside Claude"); await runPing(mine);
  if (!has(mine(), "claude.exe")) throw new Error("GAP Claude ended before the close"); await closeOnce(row, bad, name, `conversation:${id}`, mine);
};

async function main() {
  await launch();
  await page.evaluate(() => { for (const [k, v] of Object.entries({ "halv.connectGateDismissed": "1", "halv.welcomeSeen": "1", "halv.consentBannerShown": "1", "halv.cloudInfoSeen": "1", "halv.importSessions.offered.v1": "1", "halv.guidedFirstTask": "dismissed", "halv.agent-terminal-app": "built-in" })) localStorage.setItem(k, v); });
  execFileSync(path.join(bin, "win.exe"), ["size", String(app.pid), "1280", "860"]); await sleep(800); say("database", fs.existsSync(db), db);
  project = await invoke("project_add_local", { path: repo }); await invoke("preferences_set_headroom_enabled", { headroomEnabled: false }).catch(() => {}); await reload(); await shot("ready");
  for (let k = 1; k <= 3; k++) { await run(`shell ${k}`, shell); await run(`beside ${k}`, beside); }
}
let code = 0;
try { await main(); } catch (e) { code = 1; say("FAILED", String(e.stack ?? e).slice(0, 900)); await shot("failed"); }
say("SUMMARY", build, os.release()); for (const r of results) say(r.problems.length ? "FAIL" : "PASS", r.name, r.problems.join(" | "));
app?.kill(); await sleep(500); process.exit(code || (results.some((r) => r.problems.length) ? 1 : 0));

// The console host must end too.
