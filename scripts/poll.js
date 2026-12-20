// poll.js: sample the last assistant message every 400 ms for up to N s (window.__qaPollMs), stop when no Stop button.
const lastText = () => { const ms = [...document.querySelectorAll('[data-message-id]')]; const m = ms[ms.length - 1]; return m ? m.innerText : ''; };
const samples = []; const t0 = Date.now(); const limit = window.__qaPollMs || 60000; let sawStop = false;
while (Date.now() - t0 < limit) { const stop = !!Q.find('button', /^Stop/); sawStop = sawStop || stop; samples.push([Date.now() - t0, lastText().length, stop ? 1 : 0]); if (sawStop && !stop && Date.now() - t0 > 2000) break; await Q.sleep(400); }
const lens = samples.map((s) => s[1]); const distinct = [...new Set(lens)];
return { ms: Date.now() - t0, distinctLengths: distinct.length, growth: distinct.slice(0, 12), sawStop, final: lastText().slice(-600), alerts: [...document.querySelectorAll('[role=alert]')].filter(visible).map((e) => e.innerText.trim()), ipc: window.__qaIpc.slice(window.__qaIpcMark || 0).map((x) => x[1]).filter((x) => /chat_|agent_/.test(x)) };
