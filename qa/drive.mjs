// Drives the real Halv app on Windows through the WebView2 debugging port.
// The user actions are real: a click on the conversation, typed text, Enter.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const build = process.argv[2], only = process.argv[3] ? new Set(process.argv[3].split(",")) : null;
const root = process.cwd(), out = path.join(root, "out"), bin = path.join(root, "bin"), home = os.homedir();
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => { const l = `QA +${((Date.now() - t0) / 1000).toFixed(1)}s ${a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}`; console.log(l); fs.appendFileSync(path.join(out, "driver.log"), l + "\n"); };
const repo = path.join(root, "alpha");
fs.mkdirSync(repo, { recursive: true }); fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
git("init", "-q", "-b", "main"); git("add", "."); git("-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init");
fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "qa@halv-qa.invalid", organizationUuid: "00000000-0000-4000-8000-000000000000", organizationName: "Halv QA fixture" } }));
fs.mkdirSync(path.join(home, ".kimi"), { recursive: true }); fs.writeFileSync(path.join(home, ".kimi", "auth.json"), "{}");

const mode = (m) => fs.writeFileSync(path.join(bin, "mode.txt"), m);
const agent = () => { try { return fs.readFileSync(path.join(bin, "agent.log"), "utf8").trim().split("\n").map((l) => { const [at, cli, pid, ...s] = l.split("\t"); return { at: +at, cli, pid, s: s.join("\t") }; }); } catch { return []; } };
mode("echo");

const log = fs.openSync(path.join(out, "app.log"), "a");
const app = spawn(path.join(root, "pkg", "halv.exe"), [], {
  cwd: root, stdio: ["ignore", log, log],
  env: { ...process.env, HOME: home, PATH: bin + ";" + process.env.PATH, RUST_BACKTRACE: "1" },
});
app.on("exit", (c, s) => say("app exit", c, s));
let browser;
for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP("http://127.0.0.1:9222").catch(() => null); }
if (!browser) {
  const ps = (c) => { try { return execFileSync("powershell", ["-NoProfile", "-Command", c], { encoding: "utf8" }).trim(); } catch (e) { return String(e).slice(0, 300); } };
  say("webview", ps("Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe' or Name='halv.exe'\" | ForEach-Object { $_.Name + ' ' + $_.CommandLine }"));
  say("listening", ps("Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 9222 | Out-String"));
  say("GAP no debugging port"); app.kill(); process.exit(2);
}
let page;
for (let i = 0; i < 60 && !page; i++) { page = browser.contexts()[0]?.pages().find((p) => /tauri|localhost/.test(p.url()) && !p.url().includes("tray")); if (!page) await sleep(500); }
say("page", page.url());
let n = 0;
const shot = async (label) => { try { await page.screenshot({ path: path.join(out, `${String(++n).padStart(2, "0")}-${label}.png`), timeout: 10000 }); } catch (e) { say("shot failed", label, String(e).slice(0, 120)); } };
const invoke = (cmd, args) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
const writes = [];
page.on("request", (r) => { if (/ipc\.localhost\/terminal_write$/.test(r.url())) writes.push({ at: Date.now(), body: (r.postData() ?? "").slice(0, 400) }); });
page.on("console", (m) => fs.appendFileSync(path.join(out, "console.log"), `${m.type()} ${m.text().slice(0, 500)}\n`));

async function dump(label) {
  await shot(label);
  const d = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 4000), ctl: [...document.querySelectorAll("button,textarea,input,a,[role]")].filter((e) => e.offsetParent).map((e) => [e.tagName, e.getAttribute("role"), e.getAttribute("aria-label") || (e.innerText || "").slice(0, 60), e.getAttribute("data-tree-key"), e.disabled === true]) }));
  fs.writeFileSync(path.join(out, `dump-${label}.json`), JSON.stringify(d, null, 1));
}
/** What a user sees now. */
const view = () => page.evaluate(() => {
  const shown = (e) => e.checkVisibility({ visibilityProperty: true }) && !e.closest("[inert]");
  const box = [...document.querySelectorAll('textarea[aria-label="Message"]')].filter(shown);
  return {
    composer: box.length ? box[0].value : null, boxes: box.length,
    queued: [...document.querySelectorAll('button[aria-label="Remove queued message"]')].filter(shown).map((b) => b.parentElement.querySelector("[title]")?.title ?? b.parentElement.innerText),
    alerts: [...document.querySelectorAll("[role=alert]")].filter(shown).map((e) => e.innerText.slice(0, 200)),
    notice: [...document.querySelectorAll(".conversation-terminal-handoff-notice")].filter(shown).map((e) => e.innerText.slice(0, 200)),
    panes: [...document.querySelectorAll(".terminal-pane")].filter(shown).length,
  };
});
const plain = (s) => s.replace(/\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\|(?=\x1b)|$)|\x1b\[[0-?]*[ -\/]*(?:[@-~]|$)|\x1b[ -\/]*(?:[0-~]|$)|[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
const held = async (id) => ((await invoke("storage_list_held_queues")).filter((q) => q.conversationId === id).flatMap((q) => typeof q.queue === "string" ? JSON.parse(q.queue) : q.queue ?? q.messages ?? []));

let project, created = 0;
const KIND = { claude: ["claude_session", "claude-sonnet-4-5"], kimi: ["kimi_session", "kimi-for-coding"] };
async function conversation(cli, title) {
  const [agentBackend, model] = KIND[cli];
  const c = await invoke("storage_set_conversation_goal", { conversationId: null, goal: null, model, projectId: project.id, workspaceId: null });
  await invoke("storage_set_conversation_mode", { conversationId: c.id, mode: "agent" });
  await invoke("storage_set_conversation_agent_backend", { conversationId: c.id, agentBackend, agentSessionModel: model });
  await invoke("storage_set_conversation_title", { conversationId: c.id, title });
  const now = Date.now();
  await invoke("workspace_tabs_apply", { ops: [{ type: "insertTab", row: { key: `conversation:${c.id}`, conversationId: c.id, shellWorkspaceId: null, customTitle: null, defaultTitle: null, position: created, createdAt: now, activatedAt: now } }] });
  created++; return c.id;
}
async function open(id, title) {
  const tab = page.locator(".workspace-tab:visible").filter({ hasText: title }).first();
  const row = page.locator(`.project-tree-root [role=treeitem][data-tree-key="conversation:${id}"]`).first();
  for (let i = 0; i < 16; i++) {
    if (await tab.isVisible().catch(() => false)) return await tab.click({ position: { x: 40, y: 10 }, timeout: 8000 });
    if (await row.isVisible().catch(() => false)) return await row.click({ position: { x: 60, y: 10 }, timeout: 8000 });
    await sleep(250);
  }
  await page.locator('button[title^="Show history"]').first().click({ timeout: 8000, force: true });
  await row.click({ position: { x: 60, y: 10 }, timeout: 8000 });
}
const results = [], blocked = [];
/** Windows can leave the agent waiting for the answer to its cursor request, so
 *  it never starts (another defect). Such a try says nothing about the case: it is counted apart. */
async function run(name, o) {
  if (only && !only.has(name)) return;
  let r;
  for (let i = 1; i <= 6; i++) {
    r = await attempt(name, i === 1 ? "" : ` try ${i}`, o, i > 1);
    if (r.started) break;
    blocked.push(name); say("NOT STARTED", name, "try " + i, r.problems, { request: r.row.request, ...r.row });
  }
  if (!r.started) r.problems.unshift("GAP the agent did not start in 6 tries");
  results.push({ name, problems: r.problems }); say(r.problems.length ? "FAIL" : "PASS", name, r.problems, r.row);
}
/** One message in a new conversation. `leave`: the user opens another conversation before the agent ends. */
async function attempt(name, tryLabel, { cli = "claude", stub, wait, leave = false, check, then }, stopEarly) {
  let didStart = false;
  const problems = [], tok = `qa498${(name + tryLabel).replace(/\W/g, "")}x`, title = `Case ${name}${tryLabel}.`, text = `${tok} write the report`;
  const row = { build, name, cli, stub };
  try {
    const other = leave ? await conversation("claude", `Other ${name}${tryLabel}.`) : null;
    const id = await conversation(cli, title); mode(stub);
    await page.reload(); await page.waitForSelector(".project-tree-root", { timeout: 30000 }); await sleep(3500);
    await open(id, title); await sleep(2000);
    const box = page.locator('textarea[aria-label="Message"]:visible').first();
    await box.click({ timeout: 10000 }); await page.keyboard.type(text); await sleep(400);
    if ((await view()).composer !== text) throw new Error("the composer did not take the text: " + JSON.stringify(await view()));
    await shot(`${name}-typed`);
    const before = new Set((await invoke("terminal_list", {})).map((s) => s.id)), logAt = agent().length, writeAt = writes.length, at = Date.now();
    await page.keyboard.press("Enter");
    let sid, left = false, last = "", errorMs = null, backMs = null; const seen = [];
    while (Date.now() - at < wait) {
      sid ??= (await invoke("terminal_list", {})).find((s) => !before.has(s.id))?.id;
      let term = null;
      if (sid) { const a = await invoke("terminal_attach", { sessionId: sid }).catch((e) => ({ error: String(e) })); term = a.error ? a : { status: a.session.status, exit: a.session.exitCode, seq: a.sequence, bytes: a.scrollback.length, request: a.scrollback.includes("\x1b[6n"), text: plain(a.scrollback).slice(0, 160) }; if (!a.error) { row.raw = a.scrollback.slice(0, 300); row.request ||= a.scrollback.includes("\x1b[6n"); } }
      const v = await view(), key = JSON.stringify([v, term && { ...term, bytes: 0, seq: 0 }]);
      if (key !== last) { last = key; seen.push({ ms: Date.now() - at, ...v, term }); }
      if (errorMs === null && (v.alerts.length || v.notice.some((x) => x.includes("failed")))) { errorMs = Date.now() - at; await shot(`${name}-error`); }
      if (backMs === null && errorMs !== null && (v.composer?.includes(tok) || v.queued.some((q) => q.includes(tok)))) backMs = Date.now() - at;
      if (leave && !left && sid && Date.now() - at > 1200) { await open(other, `Other ${name}${tryLabel}.`); left = true; row.leftMs = Date.now() - at; }
      if (stopEarly && Date.now() - at > 7000 && !agent().slice(logAt).some((e) => e.s.startsWith("start"))) break;
      await sleep(120);
    }
    await shot(`${name}-end`);
    if (leave) { row.other = await view(); if (row.other.composer?.includes(tok) || row.other.queued.length) problems.push("the message shows in the other conversation"); await open(id, title); await sleep(2500); await shot(`${name}-opened-again`); }
    const v = await view(), db = (await held(id)).filter((m) => JSON.stringify(m).includes(tok)).length;
    const ev = agent().slice(logAt).filter((e) => !e.s.startsWith("other")).map((e) => ({ ms: e.at - at, pid: e.pid, s: e.s.slice(0, 160) }));
    const term = seen.at(-1)?.term;
    Object.assign(row, { composer: v.composer, queuedUi: v.queued, queuedDb: db, alerts: v.alerts, notice: v.notice, errorMs, backMs, terminal: term, agent: ev,
      writes: writes.slice(writeAt).filter((w) => w.body.includes(tok) || /"data":"\\r"/.test(w.body)).map((w) => ({ ms: w.at - at, body: w.body.slice(0, 120) })) });
    fs.writeFileSync(path.join(out, `case-${name}${tryLabel.replace(/ /g, "-")}.json`), JSON.stringify({ ...row, seen }, null, 1));
    const started = ev.find((e) => e.s.startsWith("start"));
    didStart = Boolean(started);
    const inBox = v.composer === text ? 1 : v.composer?.includes(tok) ? 2 : 0;
    await check({ row, v, db, inBox, ev, started, term, tok, seen, bad: (p) => problems.push(p) });
    if (then && !problems.length) await then({ id, tok, text, title, row, bad: (p) => problems.push(p) });
  } catch (e) { didStart = true; problems.push("GAP " + String(e.message ?? e).slice(0, 500)); await dump(`${name}-gap`).catch(() => {}); }
  for (const s of await invoke("terminal_list", {}).catch(() => [])) await invoke("terminal_close", { sessionId: s.id }).catch(() => {});
  await sleep(800);
  return { started: didStart, problems, row };
}
const delivered = ({ v, db, inBox, row, bad }) => {
  if (inBox || v.queued.length || db) bad(`the message came back: composer ${inBox}, queue ${v.queued.length}, saved ${db}`);
  if (row.errorMs !== null) bad("an error shows: " + JSON.stringify([v.alerts, v.notice]));
};
const backInComposer = ({ v, db, inBox, row, bad }) => {
  if (inBox !== 1) bad(`the composer has ${JSON.stringify(v.composer)}`);
  if (v.queued.length || db) bad(`the message is also in the queue: ${v.queued.length}, saved ${db}`);
  if (row.errorMs === null) bad("no visible error");
};
const backInQueue = ({ v, db, inBox, bad }) => {
  if (v.queued.length !== 1 || db !== 1) bad(`queue ${v.queued.length}, saved ${db}`);
  if (inBox) bad("the message is also in the composer");
};
const got = (what) => ({ ev, tok, bad }) => { const c = ev.filter((e) => e.s.startsWith(what) && e.s.includes(tok)).length; if (c !== 1) bad(`the agent got the message ${c} times as ${what}`); };
const answered = ({ term, bad }) => { if (!term?.text?.includes("GOT")) bad("no answer of the agent in the terminal: " + JSON.stringify(term)); };

async function main() {
  await page.waitForFunction(() => document.body?.innerText.trim().length > 0, null, { timeout: 60000 });
  await page.evaluate(() => { for (const [k, v] of Object.entries({ "halv.connectGateDismissed": "1", "halv.welcomeSeen": "1", "halv.consentBannerShown": "1", "halv.cloudInfoSeen": "1", "halv.importSessions.offered.v1": "1", "halv.guidedFirstTask": "dismissed", "halv.agent-terminal-app": "built-in" })) localStorage.setItem(k, v); });
  project = await invoke("project_add_local", { path: repo });
  await invoke("preferences_set_headroom_enabled", { headroomEnabled: false }).catch((e) => say("engine off", String(e)));
  await page.reload(); await sleep(6000); await dump("ready");
  say("lanes", JSON.stringify(await invoke("agent_session_lane_options")).slice(0, 900));

  await run("1-claude", { stub: "echo", wait: 9000, check: (c) => { delivered(c); got("start")(c); answered(c); }, then: async ({ row, bad }) => {
    await page.locator(".terminal-pane:visible").first().click(); await page.keyboard.type("qa498typed"); await page.keyboard.press("Enter"); await sleep(2000); await shot("1-claude-typed-in-terminal");
    row.typedInTerminal = agent().filter((e) => e.s.startsWith("line") && e.s.includes("qa498typed")).length; if (row.typedInTerminal !== 1) bad("text typed in the terminal reached the agent " + row.typedInTerminal + " times"); } });
  await run("1-kimi", { cli: "kimi", stub: "echo", wait: 9000, check: (c) => { delivered(c); got("line")(c); answered(c); } });
  const again = async ({ tok, row, bad }) => { mode("echo"); const k = agent().length; await page.locator('textarea[aria-label="Message"]:visible').first().click(); await page.keyboard.press("Enter"); await sleep(8000); await shot(row.name + "-sent-again");
    const c = agent().slice(k).filter((e) => e.s.includes(tok)).length, v = await view(); row.sentAgain = { agent: c, view: v }; if (c !== 1) bad(`after the next Send the agent got the message ${c} times`); if (v.composer?.includes(tok) || v.queued.length) bad("after the next Send the message is still there"); };
  await run("2-exit-at-once", { stub: "exit 0", wait: 9000, check: backInComposer, then: again });
  await run("2-exit-after-2s", { stub: "exit 2000", wait: 10000, check: backInComposer });
  await run("2-exit-other-view", { stub: "exit 5000", wait: 12000, leave: true, check: backInQueue });
  await run("3-text-then-exit", { stub: "text 500", wait: 9000, check: delivered });
  await run("3-text-then-exit-other-view", { stub: "text 4000", wait: 11000, leave: true, check: delivered });
  await run("4-kimi-silent", { cli: "kimi", stub: "silent", wait: 21000, check: (c) => { backInComposer(c); if (!JSON.stringify([c.v.alerts, c.v.notice]).includes("did not become ready")) c.bad("other error text"); if (c.row.errorMs !== null && (c.row.errorMs < 14500 || c.row.errorMs > 18000)) c.bad("the error shows after " + c.row.errorMs + " ms"); if (c.term?.status !== "running") c.bad("the terminal ended"); if (c.row.writes.some((w) => w.body.includes(c.tok)) || c.ev.some((e) => e.s.startsWith("line"))) c.bad("the app typed in the silent terminal"); } });
  await run("4-kimi-text-after-3s", { cli: "kimi", stub: "late 3000", wait: 11000, check: (c) => { delivered(c); got("line")(c); const text = c.ev.find((e) => e.s === "text")?.ms, typed = c.row.writes.find((w) => w.body.includes(c.tok))?.ms; c.row.textMs = text; c.row.typedMs = typed; if (typed === undefined) c.bad("GAP the write of the app was not seen"); else if (!(typed > text)) c.bad(`the app typed at ${typed} ms, before the text at ${text} ms`); } });
  await run("5-claude-silent-live", { stub: "silent", wait: 19000, check: delivered });
}
let code = 0;
try { await main(); } catch (e) { code = 1; say("FAILED", String(e.stack ?? e).slice(0, 900)); await dump("failed").catch(() => {}); }
try { fs.copyFileSync(path.join(bin, "agent.log"), path.join(out, "agent.log")); } catch {}
say("SUMMARY", build, os.release()); say("tries where the agent did not start:", blocked.length, blocked.join(", ")); for (const r of results) say(r.problems.length ? "FAIL" : "PASS", r.name, r.problems.join(" | "));
app.kill(); await sleep(500); process.exit(code || (results.some((r) => r.problems.length) ? 1 : 0));
