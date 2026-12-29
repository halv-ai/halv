// Drives the real Halv app on Windows through the WebView2 debugging port.
// Usage: node drive.mjs <shell|agent> <now|later>
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const [kind, pane] = process.argv.slice(2);
const root = process.cwd(), out = path.join(root, "out"), home = os.homedir();
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a) => { const l = `QA +${((Date.now() - t0) / 1000).toFixed(1)}s ${a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}`; console.log(l); fs.appendFileSync(path.join(out, "driver.log"), l + "\n"); };
const repo = path.join(root, "alpha");
fs.mkdirSync(repo, { recursive: true }); fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
git("init", "-q", "-b", "main"); git("add", "."); git("-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init");
fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "qa@halv-qa.invalid", organizationUuid: "00000000-0000-4000-8000-000000000000", organizationName: "Halv QA fixture" } }));

const log = fs.openSync(path.join(out, "app.log"), "a");
const app = spawn(path.join(root, "pkg", "halv.exe"), [], {
  cwd: root, stdio: ["ignore", log, log],
  env: { ...process.env, PATH: path.join(root, "bin") + ";" + process.env.PATH, QA_AGENT_LOG: path.join(out, "agent.log"), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9222", RUST_BACKTRACE: "1" },
});
app.on("exit", (c, s) => say("app exit", c, s));
let browser;
for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP("http://127.0.0.1:9222").catch(() => null); }
if (!browser) { say("no debugging port"); process.exit(2); }
let page;
for (let i = 0; i < 60 && !page; i++) { page = browser.contexts()[0]?.pages().find((p) => /tauri|localhost/.test(p.url())); if (!page) await sleep(500); }
say("page", page.url());
let n = 0;
const shot = async (label) => { try { await page.screenshot({ path: path.join(out, `${String(++n).padStart(2, "0")}-${label}.png`), timeout: 10000 }); } catch (e) { say("shot failed", label, String(e).slice(0, 120)); } };
const invoke = (cmd, args) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
// Commands that the app itself sends. The polls of this driver carry `qa`.
const sent = [];
page.on("request", (r) => {
  const m = r.url().match(/ipc\.localhost\/(terminal_(?:write|resize|attach|open|open_shell))$/);
  if (!m) return; const body = r.postData() ?? ""; if (body.includes('"qa"')) return;
  sent.push({ at: Date.now(), cmd: m[1], body: body.slice(0, 300) });
});
page.on("console", (m) => fs.appendFileSync(path.join(out, "console.log"), `${m.type()} ${m.text().slice(0, 500)}\n`));

async function dump(label) {
  await shot(label);
  const d = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 3000), ctl: [...document.querySelectorAll("button,textarea,input,a,[role]")].filter((e) => e.offsetParent).map((e) => [e.tagName, e.getAttribute("role"), e.getAttribute("aria-label") || (e.innerText || "").slice(0, 60), e.disabled === true]) }));
  fs.writeFileSync(path.join(out, `dump-${label}.json`), JSON.stringify(d, null, 1));
  return d;
}
async function main() {
  await page.waitForFunction(() => document.body?.innerText.trim().length > 0, null, { timeout: 60000 });
  await page.evaluate(() => { for (const [k, v] of Object.entries({ "halv.connectGateDismissed": "1", "halv.welcomeSeen": "1", "halv.consentBannerShown": "1", "halv.cloudInfoSeen": "1", "halv.importSessions.offered.v1": "1", "halv.guidedFirstTask": "dismissed" })) localStorage.setItem(k, v); });
  const project = await invoke("project_add_local", { path: repo });
  say("project", project.id, project.rootPath);
  await page.reload(); await sleep(6000);
  await dump("ready");
  const list = async () => (await invoke("terminal_list", {})).map((s) => s.id);
  const ready = kind === "shell" ? "Microsoft Windows" : "QA-AGENT-READY";
  const watch = (id) => page.evaluate(([id, ready]) => {
    const w = (window.qaWatch ??= {}); const rec = (w[id] = { start: Date.now(), rows: [], stop: false });
    (async () => { let last = "";
      while (!rec.stop) {
        try { const a = await window.__TAURI_INTERNALS__.invoke("terminal_attach", { sessionId: id, qa: true });
          const s = a.scrollback, key = `${a.session.status}|${s.length}`;
          if (key !== last) { last = key; rec.rows.push({ at: Date.now(), status: a.session.status, bytes: s.length, request: s.includes("\x1b[6n"), ready: s.includes(ready), head: rec.rows.length < 3 ? s.slice(0, 120) : undefined, tail: s.slice(-60) }); }
        } catch (e) { rec.rows.push({ at: Date.now(), error: String(e) }); break; }
        await new Promise((r) => setTimeout(r, 20)); } })();
  }, [id, ready]);
  const rows = (id) => page.evaluate((id) => window.qaWatch[id].rows, id);
  const shows = (id) => page.locator(`.terminal-pane[data-terminal-session-id="${id}"]`).isVisible().catch(() => false);
  const newTab = async () => {
    await page.getByRole("button", { name: "New tab", exact: true }).first().click();
    if (kind === "shell") await page.getByRole("menuitem").filter({ hasText: "New Terminal" }).click();
    else await page.getByRole("menuitem").filter({ hasText: "Claude" }).first().click();
  };
  const probe = kind === "agent" ? await invoke("agent_session_probe") : null; if (probe) say("probe", JSON.stringify(probe).slice(0, 300));
  const lanes = kind === "agent" ? await invoke("agent_session_lane_options") : null; if (lanes) say("lanes", JSON.stringify(lanes).slice(0, 400));
  for (const action of ["none", "focus", "resize", "key", "focus", "resize", "key"]) {
    const before = await list(), mark = sent.length, at = Date.now();
    let id;
    if (pane === "now") {
      await newTab();
      for (let i = 0; i < 200 && !id; i++) { id = (await list()).find((x) => !before.includes(x)); if (!id) await sleep(25); }
    } else {
      const ws = null;
      const s = kind === "shell"
        ? await invoke("terminal_open", { projectId: project.id, workspaceId: ws, conversationId: null, cols: 100, rows: 24, executionProfile: "full_access" })
        : await invoke("agent_terminal_create", { agentKind: "claude", lane: { kind: "claudeSubscription" }, cwd: project.rootPath, projectId: project.id, cols: 100, rows: 24 });
      id = s.id;
    }
    if (!id) { say("CASE", action, "no terminal"); await dump(`no-terminal-${action}`); continue; }
    await watch(id);
    if (pane === "later") {
      await sleep(6000);
      const r = await rows(id); say("CASE", action, "before the pane: ready=" + r.some((x) => x.ready), "request=" + r.some((x) => x.request));
      if (!(await shows(id))) await page.keyboard.press("Control+j");
      for (let i = 0; i < 80 && !(await shows(id)); i++) await sleep(50);
    }
    const shown = await shows(id); const paneAt = Date.now();
    await sleep(action === "none" ? 20000 : 5000);
    const pre = (await rows(id)).find((x) => x.ready)?.at;
    await shot(`${action}-before`);
    const acted = Date.now(); const box = page.locator(`.terminal-pane[data-terminal-session-id="${id}"]`);
    try {
      if (action === "focus") { await page.evaluate(() => document.activeElement?.blur()); await sleep(200); await box.click({ timeout: 5000 }); }
      if (action === "resize") { await page.setViewportSize({ width: 1000, height: 700 }); await sleep(1500); await page.setViewportSize({ width: 1180, height: 760 }); }
      if (action === "key") { await box.click({ timeout: 5000 }); await sleep(1500); await page.keyboard.press("x"); await sleep(1500); await page.keyboard.press("Enter"); }
    } catch (e) { say("action failed", String(e).slice(0, 200)); }
    await sleep(3000);
    await shot(`${action}-after`);
    const r = await rows(id), got = r.find((x) => x.ready)?.at, req = r.find((x) => x.request)?.at;
    say("CASE", { os: os.release(), kind, pane, action, shown, requestMs: req && req - at, readyBeforeAction: pre ? pre - at : null, readyAfterActionMs: !pre && got ? got - acted : null, ready: Boolean(got), actedMs: acted - at, paneMs: paneAt - at });
    for (const x of r.slice(0, 8)) say("   scrollback", { ...x, at: x.at - at });
    for (const x of sent.slice(mark)) say("   app sent", x.at - at, x.cmd, x.body);
    await page.evaluate((id) => { window.qaWatch[id].stop = true; }, id);
    await invoke("terminal_close", { sessionId: id }).catch((e) => say("close", String(e).slice(0, 120)));
    await sleep(700);
    await invoke("terminal_forget", { sessionId: id }).catch(() => {});
    if (pane === "later") { await page.reload(); await sleep(4000); }
  }
}
let code = 0;
try { await main(); } catch (e) { code = 1; say("FAILED", String(e.stack ?? e).slice(0, 900)); await dump("failed").catch(() => {}); }
try { say("agent.log", fs.readFileSync(path.join(out, "agent.log"), "utf8").slice(0, 2500)); } catch {}
app.kill(); await sleep(500); process.exit(code);
