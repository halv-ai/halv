// Drives the real Halv app on Windows through the WebView2 debugging port:
// each terminal program starts, with and without a pane, and gets only typed text.
// Usage: node start.mjs <all|start|continue>. `continue` tries again when a terminal does not start.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const what = process.argv[2] ?? "all", N = what === "all" ? 5 : 3, tries = what === "continue" ? 10 : 1;
const root = process.cwd(), out = path.join(root, "out"), bin = path.join(root, "bin"), home = os.homedir();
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
  app = spawn(path.join(root, "pkg", "halv.exe"), [], { cwd: root, stdio: ["ignore", log, log], env: { ...process.env, HOME: home, PATH: bin + ";" + process.env.PATH, RUST_BACKTRACE: "1" } });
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
async function run(name, f) {
  const problems = [], row = {}, bad = (p) => problems.push(p), mark = sent.length, at = Date.now();
  try { await f({ row, bad, name }); } catch (e) { bad((String(e.message ?? e).match(/^(GAP|BLOCKED)/) ? "" : "GAP ") + String(e.message ?? e).slice(0, 400)); await dump(`${name}-gap`).catch(() => {}); }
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

  if (what !== "continue") {
  for (let i = 1; i <= N; i++) await run(`agent-later-${i}`, async (c) => {
    const title = `Later ${i}.`, other = `Other ${i}.`, target = await conversation(title); await conversation(other);
    await reload(); await openConversation(other); await sleep(1500);
    const from = agent().length, at = Date.now();
    const s = await invoke("agent_terminal_create", { agentKind: "claude", lane: { kind: "claudeSubscription" }, cwd: project.rootPath, projectId: project.id, conversationId: target, conversationTitle: title, model: "claude-sonnet-4-5", cols: 100, rows: 24 });
    let seen = false; while (Date.now() - at < 6000) { seen ||= await shows(s.id); await sleep(200); }
    if (seen) c.bad("GAP the pane was already open");
    const st = starts(from)[0]; c.row.startedMs = st ? st.at - at : null; if (!st) c.bad("the agent did not start without a pane");
    if ((await raw(s.id)).includes("\x1b[6n")) c.bad("the scrollback keeps the cursor request");
    if (i === 1) await shot(`${c.name}-no-pane`);
    await openConversation(title); if (!await until(() => shows(s.id), 8000)) throw new Error("GAP the pane did not open");
    c.row.paneMs = Date.now() - at; await sleep(2000); await shot(`${c.name}-pane`);
    c.row.status = (await list()).find((x) => x.id === s.id)?.status; if (c.row.status !== "running") c.bad("the agent is " + c.row.status);
    await useAgent(s.id, from, "hello later", c);
  });
  for (let i = 1; i <= N; i++) await run(`agent-now-${i}`, async (c) => {
    const from = agent().length, id = await newTab("Claude"); if (!await agentStarted(from, c)) return void await shot(`${c.name}-blocked`);
    await until(() => shows(id), 5000); await sleep(1500); await useAgent(id, from, "hello now", c);
    // The pane mounts again on the live agent and replays its text.
    if (i === 1) { const k = agent().length; await reload(); if (!await until(() => shows(id), 8000)) throw new Error("GAP the pane did not come back"); await sleep(2000); await useAgent(id, k, "hello again", c); }
  });
  for (let i = 1; i <= N; i++) await run(`shell-later-${i}`, async (c) => {
    const s = await invoke("terminal_open", { projectId: project.id, workspaceId: null, conversationId: null, cols: 100, rows: 24, executionProfile: "full_access" });
    await sleep(3000); const early = await shows(s.id); await sleep(3000); if (early || await shows(s.id)) c.bad("GAP the pane was already open");
    if (!(await raw(s.id)).includes("Microsoft Windows")) c.bad("the shell did not start without a pane");
    if (!(await shows(s.id))) await page.keyboard.press("Control+j");
    if (!await until(() => shows(s.id), 8000)) throw new Error("GAP the pane did not open");
    await sleep(2000); await shot(`${c.name}-pane`); await useShell(s.id, "LATER", c);
  });
  for (let i = 1; i <= N; i++) await run(`shell-now-${i}`, async (c) => {
    const id = await newTab("New Terminal"); if (!await until(async () => (await raw(id)).includes("Microsoft Windows"), 8000)) c.bad("the shell did not start");
    await until(() => shows(id), 5000); await sleep(1500); await useShell(id, "NOW", c);
  });
  }
  if (what === "start") return;

  /** An agent ends and a shell goes on in its pane. */
  const goesOn = (end, lines, tall) => async (c) => {
    let from, id, t = 0;
    for (;;) { from = agent().length; id = await newTab("Claude"); if (await until(() => starts(from)[0], 8000)) break; c.row.agentBlocked = ++t; if (t >= tries) { c.bad("the agent did not start"); return; } await closeAll(); }
    await until(() => shows(id), 5000); await sleep(1500);
    for (let k = 1; k <= lines; k++) await type(id, `line${k}`);
    c.row.agentRows = (await list()).find((s) => s.id === id)?.rows;
    await type(id, end); await sleep(3000); await shot(`${c.name}-ended`);
    if (tall) { await page.setViewportSize({ width: 1180, height: 1300 }); await sleep(2000); await shot(`${c.name}-taller`); }
    const next = async () => (await list()).find((s) => s.continuedFrom === id);
    let shell = await next(); c.row.automatic = Boolean(shell);
    if (!shell) { await page.getByRole("button", { name: "Open shell here", exact: true }).first().click({ timeout: 6000 }); shell = await until(next, 8000); }
    if (!shell) throw new Error("GAP no shell after the agent");
    c.row.shellRows = shell.rows; await until(() => shows(shell.id), 6000); await sleep(3000); await shot(`${c.name}-shell`);
    if (!(await raw(shell.id)).includes("Microsoft Windows")) throw new Error("BLOCKED the shell did not start");
    c.row.shellStart = await screen(shell.id);
    await useShell(shell.id, "ON", c);
    await page.keyboard.press("ArrowUp"); await sleep(800); const last = (await screen(shell.id)).filter(Boolean).at(-1); if (!last?.endsWith(">echo ON%OS%")) c.bad("the up arrow shows " + JSON.stringify(last)); await page.keyboard.press("Escape");
    // The whole history, from the top, as a user scrolls it.
    await pane(shell.id).locator(".xterm-screen").hover(); const all = [await screen(shell.id)];
    for (let k = 0, same = 0; k < 80 && same < 3; k++) { await page.mouse.wheel(0, -120); await sleep(150); const now = await screen(shell.id); same = JSON.stringify(now) === JSON.stringify(all.at(-1)) ? same + 1 : 0; if (!same) all.push(now); }
    await shot(`${c.name}-top`); c.row.savedTextKeepsLine1 = (await raw(id).catch(() => "")).includes('GOT LINE "line1"');
    c.row.history = all; const flat = all.flat();
    const lost = ["QA-AGENT-READY", ...Array.from({ length: lines }, (_, k) => `GOT LINE "line${k + 1}"`)].filter((l) => !flat.includes(l)); if (lost.length) c.bad("lost from the history: " + lost.join(", "));
    if (!flat.some((l) => /Microsoft Windows/.test(l))) c.bad("the shell's first line is not in the history");
    if (!flat.some((l) => /^\[Claude Code exited \d · shell\]$/.test(l))) c.bad("the marker line is not in the history");
  };
  if (what === "continue") {
    for (const [name, f] of [["continue-button", goesOn("fail", 3, false)], ["continue-taller-window-long", goesOn("fail", 14, true)]])
      for (let t = 1; t <= 6; t++) { await run(`${name}-${t}`, f); if (!results.at(-1).problems.some((p) => /BLOCKED|did not start/.test(p))) break; }
    return;
  }
  await run("continue-automatic", goesOn("quit", 3, false));
  await run("continue-button", goesOn("fail", 3, false));
  await run("continue-taller-window", goesOn("fail", 3, true));
  await run("continue-taller-window-long", goesOn("fail", 14, true));

  await run("restart", async (c) => {
    const from = agent().length, a = await newTab("Claude"); if (!await agentStarted(from, c)) return; await until(() => shows(a), 5000); await sleep(1500); await useAgent(a, from, "before restart", c);
    const s = await newTab("New Terminal"); await until(() => shows(s), 5000); await sleep(2500); await useShell(s, "BEFORE", c); await sleep(4000);
    const old = new Set((await list()).map((x) => x.id)), k = agent().length;
    // Quit from the tray menu, as a user does.
    const tray = browser.contexts()[0].pages().find((p) => p.url().includes("tray"));
    c.row.quit = await tray?.getByText("Quit Halv").first().click({ timeout: 4000, force: true }).then(() => "tray", (e) => String(e).slice(0, 120)) ?? "no tray page";
    if (!await until(() => app.gone, 8000)) { c.row.quit += "; ended by the driver"; app.kill(); await until(() => app.gone, 5000); }
    await sleep(3000); const mark = sent.length; await launch(); await sleep(12000); await shot(`${c.name}-back`);
    const tabs = page.locator(".workspace-tab:visible"); c.row.tabs = await tabs.allInnerTexts();
    for (let i = 0; i < c.row.tabs.length; i++) { await tabs.nth(i).click({ position: { x: 40, y: 10 }, timeout: 5000 }).catch(() => {}); await sleep(3000); await shot(`${c.name}-tab-${i}`);
      const again = page.getByRole("button", { name: /^(Resume|Restart)$/ }).first(); if (await again.isVisible().catch(() => false)) { c.row.pressed = [...c.row.pressed ?? [], [i, await again.innerText()]]; await again.click(); await sleep(5000); await shot(`${c.name}-tab-${i}-resumed`); } }
    const now = await list(); c.row.terminals = now.map((x) => ({ id: x.id, old: old.has(x.id), agent: x.agentKind ?? null, status: x.status }));
    const isFocus = (x) => /"data":"\\u001b\[[IO]"/.test(x.body), writes = sent.slice(mark).filter((x) => x.cmd === "terminal_write");
    c.row.focusReports = writes.filter(isFocus).length; c.row.writesAfter = writes.filter((x) => !isFocus(x)); if (c.row.writesAfter.length) c.bad("the app wrote to a terminal after the restart: " + JSON.stringify(c.row.writesAfter));
    c.row.restarted = starts(k).length; if (!c.row.restarted) c.bad("GAP the agent did not start again");
    if (keys(k)) c.bad("the new agent read " + JSON.stringify(keys(k)));
    for (const x of now.filter((y) => y.status === "running")) { const isAgent = Boolean(x.agentKind);
      for (let i = 0; i < c.row.tabs.length && !await shows(x.id); i++) { await tabs.nth(i).click({ position: { x: 40, y: 10 } }).catch(() => {}); await sleep(1200); }
      if (!await shows(x.id)) { c.bad(`GAP no pane for the ${isAgent ? "agent" : "shell"} after the restart`); continue; }
      const sub = { row: {}, bad: c.bad, name: `${c.name}-${isAgent ? "agent" : "shell"}` }; if (isAgent) await useAgent(x.id, k, "after restart", sub); else await useShell(x.id, "AFTER", sub); c.row[isAgent ? "agentAfter" : "shellAfter"] = sub.row; }
    if (!c.row.shellAfter) c.bad("GAP no running shell after the restart");
  });
}
let code = 0;
try { await main(); } catch (e) { code = 1; say("FAILED", String(e.stack ?? e).slice(0, 900)); await dump("failed").catch(() => {}); }
try { fs.copyFileSync(path.join(bin, "agent.log"), path.join(out, "agent.log")); } catch {}
say("SUMMARY", os.release()); for (const r of results) say(r.problems.length ? "FAIL" : "PASS", r.name, r.problems.join(" | "));
app?.kill(); await sleep(500); process.exit(code || (results.some((r) => r.problems.length) ? 1 : 0));
