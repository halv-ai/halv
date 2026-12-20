// stop.js: wait for streaming text > 150 chars, click Stop, then sample for 15 s.
const lastText = () => { const ms = [...document.querySelectorAll('[data-message-id]')]; const m = ms[ms.length - 1]; return m ? m.innerText : ''; };
const t0 = Date.now(); while (Date.now() - t0 < 90000 && !(Q.find('button', /^Stop/) && lastText().length > 250)) await Q.sleep(200);
const before = lastText().length; const stopLabel = Q.click(/^Stop/); const tStop = Date.now();
const samples = []; while (Date.now() - tStop < 15000) { samples.push([Date.now() - tStop, lastText().length, Q.find('button', /^Stop/) ? 1 : 0]); await Q.sleep(500); }
return { waitedMs: tStop - t0, stopLabel, lenAtStop: before, samples: samples.filter((s, i) => i % 3 === 0), stopGoneAfterMs: (samples.find((s) => !s[2]) || [null])[0], tail: lastText().slice(-300), cancelIpc: window.__qaIpc.slice(window.__qaIpcMark || 0).map((x) => x[1]).filter((x) => /cancel|interrupt|stop/i.test(x)) };
