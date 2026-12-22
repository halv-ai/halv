"""Keyboard focus while the reply grows (#415): real Shift+Tab keys in the real app. The old build is the control."""
from common import *
import cases

CONTROL = lib.DEFAULT == "old"
WHERE = """const c=document.activeElement;let s=c?.parentElement;while(s&&!(/(auto|scroll)/.test(getComputedStyle(s).overflowY)&&s.scrollHeight>s.clientHeight+4&&s.clientHeight>200))s=s.parentElement;
  if(!s||!s.querySelector('[data-message-id]'))return null;const v=s.getBoundingClientRect(),b=c.getBoundingClientRect();
  return {name:(c.getAttribute('aria-label')||c.innerText||c.tagName).slice(0,40),top:Math.round(b.top-v.top),bottom:Math.round(b.bottom-v.top),view:Math.round(v.height),visible:b.bottom>v.top&&b.top<v.bottom,fromEnd:Math.round(s.scrollHeight-s.scrollTop-s.clientHeight)}"""


def focus():
    a = cases.make("focus", [], "QA421-LONG please"); a.start(); cases.ready(a); a.keys(BOX, ENTER)
    a.until(lambda: "part-14" in a.text(), 40, "long answer"); time.sleep(3); a.shot("long")
    a.ctl(stream="700 100"); a.keys(BOX, "QA421-STREAM go" + ENTER); a.until(lambda: "word5 " in a.text() or "word5" in a.text(), 40, "stream"); time.sleep(1)
    seen = []
    # In the composer Shift+Tab changes the mode, so the walk starts at the last control of the transcript.
    say("START", a.js("const m=[...document.querySelectorAll('[data-message-id]')].flatMap(e=>[...e.querySelectorAll('button,a[href],summary,[tabindex=\"0\"]')]).filter(e=>!e.disabled&&e.offsetParent);const e=m.at(-1);e?.focus();return [m.length,e&&(e.getAttribute('aria-label')||e.innerText).slice(0,40),document.activeElement===e]"))
    for i in range(1, 41):
        a.press([SHIFT, TAB]); time.sleep(.35); w = a.js(WHERE)
        if w: seen.append(dict(w, press=i))
        elif i < 4: say("no control of the transcript", i, a.js("const c=document.activeElement;return c.tagName+' '+(c.getAttribute('aria-label')||c.innerText||'').slice(0,60)"))
        if w and len(seen) in (3, 12): a.shot("focus-%02d" % len(seen))
    say("FOCUS", json.dumps(seen)); off = [x for x in seen if not x["visible"]]; running = cases.ui(a)["running"]
    check("the reply still grows while the focus moves", running and "stream end" not in a.log(), running)
    check("more than six controls of the transcript get the focus", len(seen) > 6, len(seen)); check("the focused control is in view after each Shift+Tab", not off, off)
    last = a.js(WHERE); time.sleep(6); later = a.js(WHERE); a.shot("focus-later"); check("the focus stays in view when the reply grows for 6 s more", bool(later and later["visible"]) and later["name"] == last["name"], [last, later])
    a.press([TAB]); time.sleep(.5); w = a.js(WHERE); check("Tab forward keeps the focus in view", bool(w and w["visible"]), w)
    a.kill()


install(lib.DEFAULT); cases.template(); run(focus); finish(CONTROL)
