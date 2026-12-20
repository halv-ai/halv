const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
const label = (el) => norm([el.getAttribute("aria-label"), el.innerText || el.textContent, el.getAttribute("title"), el.getAttribute("placeholder")].filter(Boolean).join(" | "));
const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const Q = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  text: () => norm(document.body.innerText),
  find(sel, re) { const rx = re instanceof RegExp ? re : new RegExp(re, "i"); return [...document.querySelectorAll(sel)].filter(visible).find((el) => rx.test(label(el))) || null; },
  buttons: () => [...document.querySelectorAll("button,[role=button],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=checkbox]")].filter(visible).map(label),
  click(re, sel = "button,[role=button],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],a,summary") { const el = Q.find(sel, re); if (!el) throw new Error("no element for " + re); el.click(); return label(el); },
  async waitText(re, ms = 15000) { const rx = re instanceof RegExp ? re : new RegExp(re, "i"); const end = Date.now() + ms; while (Date.now() < end) { if (rx.test(Q.text())) return true; await Q.sleep(250); } throw new Error("timeout waiting for " + re); },
};
if (!window.__qaFetch) {
  window.__qaFetch = window.fetch; window.__qaIpc = [];
  window.fetch = function (url, init) {
    const u = String(url);
    if (u.startsWith("ipc://")) {
      const cmd = decodeURIComponent(u.replace(/^ipc:\/\/localhost\//, ""));
      const body = init && init.body;
      window.__qaIpc.push([Date.now(), cmd, typeof body === "string" ? body.slice(0, 600) : ""]);
      const slow = window.__qaSlow && window.__qaSlow[cmd];
      if (slow) return new Promise((r) => setTimeout(r, slow.ms)).then(() => new Response(JSON.stringify(slow.ok ? slow.value : (slow.error || "QA fixture: publish failed")), { headers: { "Tauri-Response": slow.ok ? "ok" : "error", "content-type": "application/json" } }));
      const fake = window.__qaFake && window.__qaFake[cmd];
      if (fake !== undefined) return Promise.resolve(new Response(JSON.stringify(typeof fake === "function" ? fake(body) : fake), { headers: { "Tauri-Response": "ok", "content-type": "application/json" } }));
      const patch = window.__qaPatch && window.__qaPatch[cmd];
      if (patch) return window.__qaFetch.apply(this, arguments).then(async (res) => { const h = new Headers(res.headers); if (h.get("Tauri-Response") !== "ok") return res; const j = patch(await res.json()); return new Response(JSON.stringify(j), { status: res.status, headers: h }); });
      if (cmd === "plugin:dialog|open" && window.__qaPickPath) return Promise.resolve(new Response(JSON.stringify(window.__qaPickPath), { headers: { "Tauri-Response": "ok", "content-type": "application/json" } }));
    }
    return window.__qaFetch.apply(this, arguments);
  };
}
const qaLabel = (el) => !el ? "none" : (el === document.body ? "BODY" : label(el).slice(0, 50) || el.tagName);
const enlarge = () => document.querySelector('button[aria-label^="Enlarge"]');
const dlg = () => document.querySelector('[role=dialog] [data-enlarged-image]');
window.__qaState = () => ({ open: !!dlg(), active: qaLabel(document.activeElement), activeIsEnlarge: document.activeElement === enlarge(), activeInDialog: !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('[role=dialog]')), stop: Q.buttons().filter((b) => /^Stop/.test(b)), approval: [...document.querySelectorAll("[data-approval-card='current'] [data-approval-action]")].map((b) => b.getAttribute('data-approval-action') + (b.disabled ? ':disabled' : ':enabled')), decisions: window.__qaIpc.filter((x) => /chat_tool_decision|chat_cancel/.test(x[1])).map((x) => x[1] + ' ' + x[2].slice(0, 120)) });
window.__qaWatch = () => { window.__qaOpens = 0; window.__qaCloses = 0; let was = !!dlg(); if (window.__qaObs) window.__qaObs.disconnect(); window.__qaObs = new MutationObserver(() => { const now = !!dlg(); if (now && !was) window.__qaOpens++; if (!now && was) window.__qaCloses++; was = now; }); window.__qaObs.observe(document.body, { childList: true, subtree: true }); window.__qaKeys = []; if (!window.__qaKeyLog) { window.__qaKeyLog = true; window.addEventListener('keydown', (e) => window.__qaKeys && window.__qaKeys.push(e.key + (e.repeat ? '*' : '') + '@' + qaLabel(e.target).slice(0, 12)), true); } return 1; };
window.__qaCounts = () => ({ opens: window.__qaOpens, closes: window.__qaCloses, keydowns: (window.__qaKeys || []).length, repeats: (window.__qaKeys || []).filter((k) => k.includes('*')).length, firstKeys: (window.__qaKeys || []).slice(0, 3) });

const qaFocusInfo = () => { const a = document.activeElement; const d = a && a.closest ? a.closest('[role=dialog],[role=alertdialog]') : null; return { active: qaLabel(a), inDialog: !!d }; };
const qaDialogs = () => [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(visible).map((d) => (d.getAttribute('aria-label') || (document.getElementById(d.getAttribute('aria-labelledby') || '') || {}).innerText || d.innerText.slice(0, 40)).trim());
window.__qaDlgWatch = () => { window.__qaDOpens = 0; window.__qaDCloses = 0; let was = qaDialogs().length; if (window.__qaDObs) window.__qaDObs.disconnect(); window.__qaDObs = new MutationObserver(() => { const now = qaDialogs().length; if (now > was) window.__qaDOpens++; if (now < was) window.__qaDCloses++; was = now; }); window.__qaDObs.observe(document.body, { childList: true, subtree: true, attributes: true }); window.__qaKeys = []; window.__qaIpcMark = window.__qaIpc.length; if (!window.__qaKeyLog) { window.__qaKeyLog = true; window.addEventListener('keydown', (e) => window.__qaKeys && window.__qaKeys.push(e.key + (e.repeat ? '*' : '') + (e.defaultPrevented ? '!' : '') + '@' + qaLabel(e.target).slice(0, 14)), true); window.addEventListener('click', (e) => window.__qaKeys && window.__qaKeys.push('click@' + qaLabel(e.target).slice(0, 14)), true); } return 1; };
window.__qaDlgState = () => ({ dialogs: qaDialogs(), ...qaFocusInfo(), opens: window.__qaDOpens, closes: window.__qaDCloses, keydowns: (window.__qaKeys || []).filter((k) => !k.startsWith('click')).length, repeats: (window.__qaKeys || []).filter((k) => k.includes('*')).length, clicks: (window.__qaKeys || []).filter((k) => k.startsWith('click')), firstKeys: (window.__qaKeys || []).slice(0, 3), ipc: window.__qaIpc.slice(window.__qaIpcMark || 0).map((x) => x[1] + ' ' + x[2].slice(0, 100)).filter((x) => /remote|brief|preferences_set|agent_terminal|receipt|copy|clipboard|save/i.test(x)) });
// Rig only: the QA window is occluded on the headless Mac mini (visibilityState "hidden"), so WebKit never runs animation frames. Run them on a 16 ms timer instead.
if (!window.__qaRaf) { window.__qaRaf = window.requestAnimationFrame; window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16); window.cancelAnimationFrame = (id) => clearTimeout(id); }
