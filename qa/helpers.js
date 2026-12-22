window.__qa = (() => {
  const name = (el) => (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ");
  const all = (sel) => [...document.querySelectorAll(sel)];
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const btn = (re, root = document) => [...root.querySelectorAll('button,[role=button],[role=option],[role=radio],[role=menuitem],[role=tab]')].filter(visible).find((b) => re.test(name(b)));
  const click = (re, root) => { const b = btn(re, root); if (!b) throw new Error("no button " + re); b.click(); return name(b); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = fn(); if (v) return v; } catch {} await sleep(100); } throw new Error("timeout " + fn); };
  const buttons = () => [...document.querySelectorAll('button,[role=button]')].filter(visible).map(name).filter(Boolean);
  const active = () => { const a = document.activeElement; return a ? `${a.tagName}${a.getAttribute("role") ? "[" + a.getAttribute("role") + "]" : ""} "${name(a).slice(0, 60)}"` : "null"; };
  const dialogs = () => all('[role=dialog],[role=alertdialog]').filter(visible).map((d) => name(d).slice(0, 120));
  const attach = (filename) => {
    const input = document.querySelector('input[type="file"]');
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], filename, { type: "image/png" }));
    input.files = dt.files; input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const gate = (holdRe = /^chat_send$/) => {
    if (!window.__qaFetch) window.__qaFetch = window.fetch;
    const orig = window.__qaFetch;
    const state = { sent: [], calls: [], held: null, hold: true, waiters: [] };
    state.release = () => { state.hold = false; state.waiters.splice(0).forEach((w) => w()); };
    const short = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (typeof x === "string" && x.length > 160 ? x.slice(0, 160) + "…" : (k === "images" || k === "data" || k === "bytes") && x ? "[" + (x.length ?? "?") + "]" : x)));
    window.fetch = async function (u, o) {
      const url = String(u);
      if (url.startsWith("ipc://localhost/")) {
        const cmd = decodeURIComponent(url.slice(16).split("?")[0]);
        let args = null; try { args = typeof o?.body === "string" ? JSON.parse(o.body) : null; } catch {}
        if (!/^(plugin(:|%3A)|preferences_get|usage_|agent_status|memory_|terminal_list|app_update|notification_|auth_|savings|headroom)/.test(cmd)) state.calls.push({ cmd, t: Date.now(), args: short(args) });
        if (cmd === "chat_send") { const r = args?.request ?? args; state.sent.push({ projectId: r?.projectId, workspaceId: r?.workspaceId, approvalPolicy: r?.approvalPolicy, agentMode: r?.agentMode, conversationMode: r?.conversationMode, workflowMode: r?.workflowMode }); }
        if (state.hold && !state.held && holdRe.test(cmd)) { state.held = cmd; await new Promise((res) => state.waiters.push(res)); }
      }
      return orig.apply(this, arguments);
    };
    window.__qaGate = state;
    return state;
  };
  const ungate = () => { if (window.__qaFetch) window.fetch = window.__qaFetch; };
  return { name, btn, click, sleep, until, buttons, active, dialogs, attach, gate, ungate, all, visible };
})();
return "ok";
