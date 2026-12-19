const frames = [...document.querySelectorAll('.markdown-body iframe')];
let sc = frames[0] || document.querySelector('.markdown-body'); while (sc && getComputedStyle(sc).overflowY !== 'auto') sc = sc.parentElement;
return {
  frames: frames.map((f) => { let d = null; try { d = f.contentDocument; } catch (e) {} return { sandbox: f.getAttribute('sandbox'), h: Math.round(f.getBoundingClientRect().height), w: Math.round(f.getBoundingClientRect().width), styleH: f.style.height, mb: f.style.marginBottom, docAccess: !!d, innerScroll: d ? [d.documentElement.scrollHeight, d.documentElement.clientHeight] : null, text: d && d.body ? d.body.innerText.slice(0, 60) : null }; }),
  codeHtml: [...document.querySelectorAll('.markdown-body pre code')].map((c) => c.innerText.slice(0, 70)),
  toggles: [...document.querySelectorAll('.markdown-body [role=group] button')].map((b) => b.innerText + ':' + b.getAttribute('aria-pressed')),
  transcriptGap: sc ? Math.round(sc.scrollHeight - sc.clientHeight - sc.scrollTop) : null,
  jump: Q.buttons().filter((b) => /Scroll to bottom/.test(b)).length,
  pwn: window.__qaPwn || null, title: document.title, href: location.href, cap: Math.round(Math.min(innerHeight * 0.4, 480)), vw: [innerWidth, innerHeight],
};
