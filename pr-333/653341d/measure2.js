const f = document.querySelector(".markdown-body iframe"); const d = f.contentDocument; const p = d.querySelector("p");
const need = Math.ceil(p.getBoundingClientRect().height + 16);
const cap = Math.round(Math.min(innerHeight * 0.4, 480)); const h = Math.round(f.getBoundingClientRect().height);
return { vw: [innerWidth, innerHeight], frameW: Math.round(f.getBoundingClientRect().width), frameH: h, styleH: f.style.height, need, expect: Math.min(Math.max(48, need), cap), ok: h === Math.min(Math.max(48, need), cap), whiteBelow: h - need, inner: [d.documentElement.scrollHeight, d.documentElement.clientHeight] };
