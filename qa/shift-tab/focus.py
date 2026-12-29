"""Keyboard focus while the reply grows (#415): real Tab keys in the real app. The old build is the control."""
from common import *
from focus_window import window
import cases

CONTROL = lib.DEFAULT == "old"
PRESSES = 9
SCROLLER = "[...document.querySelectorAll('div')].find(e=>e.offsetParent&&e.clientHeight>200&&/(auto|scroll)/.test(getComputedStyle(e).overflowY)&&e.querySelector('[data-message-id]'))"
WHERE = "const s=" + SCROLLER + """,c=document.activeElement;if(!s||!s.contains(c)||c===s)return null;const v=s.getBoundingClientRect(),b=c.getBoundingClientRect();
  return {name:(c.getAttribute('aria-label')||c.innerText||c.tagName).slice(0,40),n:[...s.querySelectorAll('*')].indexOf(c),top:Math.round(b.top-v.top),bottom:Math.round(b.bottom-v.top),view:Math.round(v.height),
  visible:b.bottom>v.top&&b.top<v.bottom,fromEnd:Math.round(s.scrollHeight-s.scrollTop-s.clientHeight)}"""
TRACE = "const s=" + SCROLLER + """;if(window.__qa)window.__qa.off();const t=[],t0=performance.now(),add=(k,x)=>t.push([Math.round(performance.now()-t0),k,Math.round(s.scrollTop),s.scrollHeight].concat(x??[]));
  let top=s.scrollTop,h=s.scrollHeight,on=true;const key=e=>add('keydown',[e.key,e.shiftKey,e.code,e.keyCode]),foc=e=>add('focusin',[(e.target.getAttribute('aria-label')||e.target.innerText||'').slice(0,12)]),scr=()=>add('scroll');
  window.addEventListener('keydown',key,true);s.addEventListener('focusin',foc,true);s.addEventListener('scroll',scr,true);
  const own=s.scrollTo;s.scrollTo=function(...a){add('app scrollTo');return own.apply(s,a)};
  const f=()=>{if(!on)return;if(s.scrollTop!==top||s.scrollHeight!==h){top=s.scrollTop;h=s.scrollHeight;add('frame')}requestAnimationFrame(f)};f();
  window.__qa={t,off(){on=false;window.removeEventListener('keydown',key,true);s.removeEventListener('focusin',foc,true);s.removeEventListener('scroll',scr,true);delete s.scrollTo}};return true"""
LAST = "const s=" + SCROLLER + """;const m=[...s.querySelectorAll('button,a[href],summary,[tabindex="0"]')].filter(e=>!e.disabled&&e.offsetParent);const e=m.at(-1);s.scrollTop=s.scrollHeight;e?.focus({preventScroll:true});return [m.length,document.activeElement===e]"""


OUTSIDE = "const e=document.activeElement;return [e.tagName,e.getAttribute('role'),e.className.slice(0,60),(e.getAttribute('aria-label')||e.innerText||'').slice(0,30)]"


def tab(a, how, back=True):
    if how == "webdriver": a.press([SHIFT, TAB] if back else [TAB])
    else: subprocess.run(["xdotool", "key", "shift+Tab" if back else "Tab"])


def walk(a, label, how):
    """Shift+Tab from the last control of the transcript, with the view at its end."""
    # The window takes the X focus first: a later change can move the focus of the page.
    if how == "x11": window(); time.sleep(.5)
    # The "Scroll to bottom" button goes away at the end, so it must not be the last control.
    a.js("const s=" + SCROLLER + ";s.scrollTop=s.scrollHeight"); time.sleep(1)
    say("--", label, how, a.js(LAST)); time.sleep(1); a.js(TRACE); seen = []
    for i in range(1, PRESSES + 1):
        tab(a, how); time.sleep(.35); w = a.js(WHERE); seen.append(dict(w or {"visible": None, "outside": a.js(OUTSIDE)}, press=i))
        if i in (3, PRESSES): a.shot("%s-%d" % (label, i))
    say("ACTIVE", json.dumps(a.js("const e=document.activeElement;return [document.hasFocus(),e.tagName,e.getAttribute('aria-label')||(e.innerText||'').slice(0,40)]")))
    for x in seen: say("  ", json.dumps(x))
    t = a.js("return window.__qa.t"); json.dump(t, open(a.out + "/trace-%s.json" % label, "w")); say("TRACE", json.dumps(t[:70]))
    inside = [x for x in seen if x["visible"] is not None]; off = [x["press"] for x in inside if not x["visible"]]
    check("%s: Shift+Tab moves over the controls of the transcript" % label, len(set(x["n"] for x in inside)) >= 6, len(inside))
    check("%s: the focused control is in view after each Shift+Tab" % label, not off, {"presses with the focus off screen": off, "of": len(inside)})
    return seen


def stream(a, count, ms):
    a.ctl(stream="%d %d" % (count, ms)); n = a.log().count("streaming #"); a.keys(BOX, "QA421-STREAM go" + ENTER)
    a.until(lambda: a.log().count("streaming #") > n and cases.ui(a)["running"], 40, "stream"); time.sleep(max(2, 4 * ms / 1000))


def growing(a, label):
    ends = a.log().count("stream end"), a.log().count("streaming #"); check("%s: the reply grew during the whole walk" % label, cases.ui(a)["running"] and ends[1] == ends[0] + 1, ends)


def focus():
    a = cases.make("focus", [], "QA421-LONG please"); a.start(); cases.ready(a); a.keys(BOX, ENTER)
    a.until(lambda: "part-14" in a.text(), 40, "long answer"); time.sleep(3); a.shot("long")
    walk(a, "idle-webdriver", "webdriver"); walk(a, "idle-x11", "x11")
    for label, count, ms, how in (("fast-webdriver", 420, 100, "webdriver"), ("fast-x11", 420, 100, "x11"), ("slow-x11", 60, 1000, "x11")):
        stream(a, count, ms); walk(a, label, how); last = a.js(WHERE); time.sleep(5); later = a.js(WHERE); a.shot(label + "-later")
        check("%s: the focus stays in view when the reply grows for 5 s more" % label, bool(last and later and later["visible"]) and later["n"] == last["n"], [last, later])
        tab(a, how, back=False); time.sleep(.5); w = a.js(WHERE); check("%s: Tab forward keeps the focus in view" % label, bool(w and w["visible"]), w); growing(a, label)
        a.click("//button[@aria-label='Stop response']"); a.until(lambda: not cases.ui(a)["running"], 30, "stop"); time.sleep(2)
    a.kill()


install(lib.DEFAULT); cases.template(); run(focus); finish(CONTROL)
