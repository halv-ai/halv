"""Keyboard focus while the reply grows (#415): a walk of several real Tab presses. The old build is the control."""
from common import *
import cases

CONTROL = lib.DEFAULT == "old"
PRESSES = 8
SCROLLER = "[...document.querySelectorAll('div')].find(e=>e.offsetParent&&e.clientHeight>200&&/(auto|scroll)/.test(getComputedStyle(e).overflowY)&&e.querySelector('[data-message-id]'))"
WHERE = "const s=" + SCROLLER + """,c=document.activeElement;if(!s||!s.contains(c)||c===s)return null;const v=s.getBoundingClientRect(),b=c.getBoundingClientRect();
  return {name:(c.getAttribute('aria-label')||c.innerText||c.tagName).slice(0,40),n:[...s.querySelectorAll('*')].indexOf(c),top:Math.round(b.top-v.top),bottom:Math.round(b.bottom-v.top),view:Math.round(v.height),
  visible:b.bottom>v.top&&b.top<v.bottom,height:s.scrollHeight,fromEnd:Math.round(s.scrollHeight-s.scrollTop-s.clientHeight)}"""
# The view is at its end, so the app follows the reply. The focus is on an older control, above the view.
START = "const s=" + SCROLLER + """;const m=[...s.querySelectorAll('button,a[href],summary,[tabindex="0"]')].filter(e=>!e.disabled&&e.offsetParent);const e=m[2];s.scrollTop=s.scrollHeight;e?.focus({preventScroll:true});
  return {controls:m.length,focused:document.activeElement===e,fromEnd:Math.round(s.scrollHeight-s.scrollTop-s.clientHeight)}"""


def press_tab(a, how):
    if how == "webdriver": a.press([TAB])
    else: subprocess.run(["xdotool", "key", "Tab"])


def stream(a, count, ms):
    a.ctl(stream="%d %d" % (count, ms)); n = a.log().count("streaming #"); a.keys(BOX, "QA421-STREAM go" + ENTER)
    a.until(lambda: a.log().count("streaming #") > n and cases.ui(a)["running"], 40, "stream"); time.sleep(max(2, 4 * ms / 1000))


def tabwalk():
    a = cases.make("tabwalk", [], "QA421-LONG please"); a.start(); cases.ready(a); a.keys(BOX, ENTER)
    a.until(lambda: "part-14" in a.text(), 40, "long answer"); time.sleep(3)
    for label, count, ms, how in (("fast-webdriver", 420, 100, "webdriver"), ("fast-x11", 420, 100, "x11"), ("slow-x11", 60, 1000, "x11")):
        stream(a, count, ms)
        if how == "x11":
            w = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Halv"], capture_output=True, text=True).stdout.split(); subprocess.run(["xdotool", "windowfocus", w[-1]]); time.sleep(.5)
        s = a.js(START); say("--", label, json.dumps(s)); check("%s: the walk starts above a view that follows the end" % label, s["focused"] and s["fromEnd"] <= 2, s)
        time.sleep(1); seen = []
        for i in range(1, PRESSES + 1):
            press_tab(a, how); time.sleep(.4); w = a.js(WHERE); seen.append(dict(w or {"visible": None}, press=i)); say("  ", json.dumps(seen[-1]))
            if i in (1, PRESSES): a.shot("%s-%d" % (label, i))
        inside = [x for x in seen if x["visible"] is not None]
        check("%s: each Tab moves to the next control" % label, len(inside) == PRESSES and [x["n"] for x in inside] == sorted({x["n"] for x in inside}), [x.get("n") for x in seen])
        check("%s: the focused control is in view after each Tab" % label, inside and all(x["visible"] for x in inside), {"off screen": [x["press"] for x in inside if not x["visible"]], "of": len(inside)})
        time.sleep(5); later = a.js(WHERE); a.shot(label + "-later"); last = seen[-1]
        check("%s: the same control stays in view for 5 s more" % label, bool(later) and later["visible"] and later["n"] == last.get("n"), [last, later])
        check("%s: the reply grew meanwhile" % label, bool(later) and later["height"] > (seen[0].get("height") or 0) and cases.ui(a)["running"], [seen[0].get("height"), later and later["height"]])
        a.click("//button[@aria-label='Stop response']"); a.until(lambda: not cases.ui(a)["running"], 30, "stop"); time.sleep(2)
    a.kill()


def tabback():
    """The case that fails in 1.11.0: Shift+Tab moves the focus above the view, then Tab. Shift+Tab itself is information only."""
    a = cases.make("tabback", [], "QA421-LONG please"); a.start(); cases.ready(a); a.keys(BOX, ENTER)
    a.until(lambda: "part-14" in a.text(), 40, "long answer"); time.sleep(3); last = START.replace("m[2]", "m.at(-1)")
    for how in ("webdriver", "x11"):
        stream(a, 420, 100)
        if how == "x11":
            w = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Halv"], capture_output=True, text=True).stdout.split(); subprocess.run(["xdotool", "windowfocus", w[-1]]); time.sleep(.5)
        for rep in range(1, 6):
            label = "back-%s-%d" % (how, rep); s = a.js(last); time.sleep(.6)
            for _ in range(4):
                if how == "webdriver": a.press([SHIFT, TAB])
                else: subprocess.run(["xdotool", "key", "shift+Tab"])
                time.sleep(.35)
            b = a.js(WHERE); press_tab(a, how); time.sleep(.5); w = a.js(WHERE); time.sleep(1.5); z = a.js(WHERE)
            if rep in (1, 5): a.shot(label)
            say("INFO", label, "start", json.dumps(s), "after Shift+Tab", json.dumps(b))
            check("%s: after Tab the focused control is in view, also 1.5 s later" % label, bool(w and z and w["visible"] and z["visible"] and w["n"] == z["n"]), [w, z])
            check("%s: the reply still grows" % label, bool(w and z) and z["height"] > w["height"] and cases.ui(a)["running"], [w and w["height"], z and z["height"]])
        a.click("//button[@aria-label='Stop response']"); a.until(lambda: not cases.ui(a)["running"], 30, "stop"); time.sleep(2)
    a.kill()


install(lib.DEFAULT); cases.template(); run(tabback); finish(CONTROL)
