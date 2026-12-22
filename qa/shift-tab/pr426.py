"""QA of PR #426: what the author's scripts leave open. Real X11 keys (xdotool) in the real app. The old build is the control."""
import ctypes
from common import *
from focus_window import window
import cases

OLD = lib.DEFAULT == "old"
x = lambda *k, wait=.4: (subprocess.run(["xdotool", *k], check=True), time.sleep(wait))
VIS = "const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility==='visible'};"
# The workflow button shows only in Plan mode. Without a composer on the screen the answer is null.
MODE = VIS + "if(![...document.querySelectorAll('textarea[aria-label=Message]')].some(vis))return null;return [...document.querySelectorAll('button[aria-label^=\"Workflow and access\"]')].filter(vis).map(e=>e.getAttribute('aria-label'))[0]??'default'"
SWITCH = """const i=[...document.querySelectorAll('.recent-tab-switcher-item')];return {open:i.length,selected:i.findIndex(e=>e.getAttribute('aria-selected')==='true'),keys:i.map(e=>e.dataset.recentTabKey)}"""
ACTIVE = VIS + "return [...document.querySelectorAll('.workspace-tab[data-active=\"true\"]')].filter(vis).map(e=>e.getAttribute('data-workspace-tab-key')||e.closest('[data-workspace-tab-key]')?.getAttribute('data-workspace-tab-key')||e.innerText.trim())"
FOCUS = "const e=document.activeElement;return [e.tagName,e.getAttribute('role'),(e.getAttribute('aria-label')||e.innerText||'').slice(0,50)]"
LOG = """if(window.__keys)return window.__keys.splice(0);window.__keys=[];
  for(const t of ['keydown','keyup'])window.addEventListener(t,e=>window.__keys.push([t,e.key,e.code,e.keyCode,(e.ctrlKey?'ctrl ':'')+(e.shiftKey?'shift':''),e.isTrusted]),true);return []"""
# focus.py runs its suite on import, so only its page snippets are read.
SRC = open(lib.QA + "/focus.py").read(); NS = {}
exec(SRC[SRC.index("SCROLLER ="):SRC.index("TRACE =")], NS); SCROLLER, WHERE = NS["SCROLLER"], NS["WHERE"]
END = "const s=" + SCROLLER + ";return Math.round(s.scrollHeight-s.scrollTop-s.clientHeight)"


def box(a):
    a.click("//textarea[@aria-label='Message']"); time.sleep(.5); f = a.js(FOCUS); say("focus", f); return f[0] == "TEXTAREA"


def tabs3(a):
    """The chat and two terminals, with the chat active and the composer focused."""
    for n in (1, 2):
        a.click("//button[@aria-label='New tab']"); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'New Terminal')]"); time.sleep(4)
    a.click("(//*[contains(@class,'workspace-tab')][@role='tab'])[1]"); time.sleep(1); window(); time.sleep(.5)
    check("setup: the composer has the focus", box(a)); a.js(LOG); a.js(LOG)


def composer():
    """Item 5: Shift+Tab without Ctrl in the composer."""
    a = cases.make("composer", [], "a note"); a.start(); cases.ready(a); window(); time.sleep(.5); box(a); a.js(LOG)
    for how in ("x11", "webdriver"):
        seen = [a.js(MODE)]
        for i in range(2):
            if how == "x11": x("key", "shift+Tab")
            else: a.press([SHIFT, TAB])
            time.sleep(.8); seen.append(a.js(MODE)); a.shot("composer-%s-%d" % (how, i + 1))
        check("composer %s: Shift+Tab turns Plan on, then off" % how, "Plan" not in str(seen[0]) and "Plan" in str(seen[1]) and seen[2] == seen[0], seen)
        check("composer %s: the focus stays in the composer" % how, a.js(FOCUS)[0] == "TEXTAREA", a.js(FOCUS))
    say("KEYS", json.dumps(a.js(LOG))); a.kill()


def switcher():
    """Item 4, with the composer focused."""
    a = cases.make("switcher", [], "a note"); a.start(); cases.ready(a); tabs3(a); home = a.js(ACTIVE); before = a.js(MODE)
    x("keydown", "ctrl"); x("key", "Tab"); one = a.js(SWITCH); a.shot("switcher-1-ctrl-tab"); x("key", "shift+Tab"); two = a.js(SWITCH); mode = a.js(MODE); a.shot("switcher-2-shift-tab")
    x("keyup", "ctrl", wait=1.2); after = a.js(SWITCH); act = a.js(ACTIVE); a.shot("switcher-3-released"); say("KEYS", json.dumps(a.js(LOG)))
    check("switcher: Ctrl+Tab opens the list on the previous tab", one["open"] == 3 and one["selected"] == 1, one)
    check("switcher: Shift+Tab goes back one tab", two["selected"] == 0, two)
    check("switcher: the composer does not change its mode", before and mode == before and a.js(MODE) == before, [before, mode, a.js(MODE)])
    check("switcher: the release of Ctrl opens the selected tab", after["open"] == 0 and act == [two["keys"][0]] == home, [act, home])
    # Three tabs: 1, 2, back to 1. The tab that opens is not the one that was open.
    a.click("(//*[contains(@class,'workspace-tab')][@role='tab'])[1]"); time.sleep(1); box(a); before = a.js(MODE)
    x("keydown", "ctrl"); x("key", "Tab"); x("key", "Tab"); s2 = a.js(SWITCH); x("key", "shift+Tab"); s3 = a.js(SWITCH); mode = a.js(MODE); a.shot("switcher-4-back-to-second"); x("keyup", "ctrl", wait=1.2); act = a.js(ACTIVE); a.shot("switcher-5-second-open")
    check("switcher, 3 tabs: 1, 2, then back to 1, and the release opens it", s2["selected"] == 2 and s3["selected"] == 1 and act == [s3["keys"][1]], [s2, s3, act])
    check("switcher, 3 tabs: the composer does not change its mode", before and mode == before, [before, mode])
    # The first key already has Shift: it goes to the last tab.
    a.click("(//*[contains(@class,'workspace-tab')][@role='tab'])[1]"); time.sleep(1); box(a); before = a.js(MODE)
    x("keydown", "ctrl"); x("key", "shift+Tab"); s = a.js(SWITCH); mode = a.js(MODE); x("key", "Escape"); gone = a.js(SWITCH); x("keyup", "ctrl", wait=1); act = a.js(ACTIVE)
    check("switcher: Ctrl+Shift+Tab first opens the list on the last tab", s["open"] == 3 and s["selected"] == 2 and mode == before, [s, before, mode])
    check("switcher: Escape closes it and the tab stays", gone["open"] == 0 and act == home, [gone, act])
    a.kill()


def xkeys():
    """XTEST events by key code. xdotool also presses Control_L itself for a key that has the Control modifier."""
    X, T = ctypes.CDLL("libX11.so.6"), ctypes.CDLL("libXtst.so.6"); X.XOpenDisplay.restype = ctypes.c_void_p; d = ctypes.c_void_p(X.XOpenDisplay(None))
    def send(code, down, wait=.3):
        T.XTestFakeKeyEvent(d, code, int(down), 0); X.XSync(d, 0); time.sleep(wait)
    return send


CTRL_L, SPARE, TAB_K, SHIFT_L = 37, 191, 23, 50


def release():
    """Item 6: the keys go up in the order Ctrl, Tab.
    X11 names the release of Control "Control", and the switcher then commits at once: that is the case with the real Ctrl key.
    For the commit on the Tab keyup, a spare key (F13) gets the Control modifier: the page sees ctrlKey, and no key named Control.
    All the events are real X11 events."""
    subprocess.run(["xset", "r", "off"], check=True)
    subprocess.run(["xmodmap", "-e", "keycode 191 = F13", "-e", "add control = F13"], check=True); k = xkeys()
    try:
        a = cases.make("release", [], "a note"); a.start(); cases.ready(a); tabs3(a)
        for mod, name in ((CTRL_L, "Ctrl"), (SPARE, "spare control key")):
            for shift in (False, True):
                n = "%s up, then Tab up, Shift %s" % (name, "held" if shift else "up")
                a.click("(//*[contains(@class,'workspace-tab')][@role='tab'])[1]"); time.sleep(1); box(a); a.js(LOG)
                k(mod, 1)
                for _ in range(1 if not shift else 2): k(TAB_K, 1); k(TAB_K, 0)
                if shift: k(SHIFT_L, 1)
                k(TAB_K, 1); down = a.js(SWITCH); a.shot("release-%d-%s-1-held" % (mod, shift)); k(mod, 0); mid = a.js(SWITCH); k(TAB_K, 0, 1); up = a.js(SWITCH); act = a.js(ACTIVE)
                a.shot("release-%d-%s-2-up" % (mod, shift))
                if shift: k(SHIFT_L, 0)
                keys = a.js(LOG); say("KEYS", json.dumps(keys))
                want = 1 if shift else 2
                check(n + ": the selected tab before the release", down["open"] == 3 and down["selected"] == want, down)
                check(n + (": the list closes on the Ctrl keyup" if mod == CTRL_L else ": the list is still open after the control key went up"), (mid["open"] == 0) == (mod == CTRL_L), mid)
                if mod == SPARE: check(n + ": no key named Control reached the page", keys and not [e for e in keys if e[1] == "Control"], len(keys))
                check(n + ": the list is closed and its selected tab is open", up["open"] == 0 and act == [down["keys"][down["selected"]]], [up, act])
                if up["open"]: x("key", "Escape", wait=.5)
        a.kill()
    finally:
        subprocess.run(["xmodmap", "-e", "remove control = F13"]); subprocess.run(["xset", "r", "on"])


def acp():
    """Item 6: the mode list of an ACP agent."""
    a = cases.make("acp", [], "a note"); agent = a.home + "/.qa/bin/fake-acp"; shutil.copy(lib.QA + "/fake-acp", agent); os.chmod(agent, 0o755)
    a.start(); cases.ready(a); a.flags(**{"halv.feature-flags.v1": '{"acpProvider":true}'})
    say("preferences", a.ajs("return (await window.__TAURI_INTERNALS__.invoke('preferences_set_acp_command',{acpCommand:a[0]})).acpCommand", agent)); time.sleep(3)
    a.quit(); a.start(); cases.ready(a); window(); time.sleep(.5)
    a.click("//button[@aria-label='New tab']"); time.sleep(1); a.shot("menu"); a.click("//*[@role='menuitem'][contains(.,'ACP agent')]"); time.sleep(4); a.shot("chat"); a.dump("chat")
    box(a); x("type", "--delay", "20", "hello"); x("key", "Return")
    trig = "//button[starts-with(@aria-label,\"The agent's own mode\")]"
    a.until(lambda: a.find(trig), 40, "ACP mode button"); time.sleep(2)
    LIST = VIS + "const l=[...document.querySelectorAll('[role=listbox][aria-label=\"Modes of the ACP agent\"]')].filter(vis);return {open:l.length,mode:document.querySelector('[data-acp-mode]')?.dataset.acpMode,trigger:document.activeElement===document.querySelector('[data-acp-mode] > button')}"
    a.js(LOG)
    def opened(label):
        if not a.js(LIST)["open"]: a.click(trig); time.sleep(.8)
        s = a.js(LIST); check(label + ": the list is open", s["open"] == 1, [s, a.js(FOCUS)]); return s
    base = a.js(MODE)
    # Focus on the button that opens it, set by script: with the list open no key leads there.
    for key, name in (("shift+Tab", "Shift+Tab"), ("Tab", "Tab")):
        opened("ACP trigger, " + name); a.js("document.querySelector('[data-acp-mode] > button').focus()"); time.sleep(.3); f = a.js(LIST); a.shot("acp-trigger-open"); a.js(LOG)
        x("key", key, wait=.8); s = a.js(LIST); a.shot("acp-trigger-" + name); say("KEYS", json.dumps(a.js(LOG)), a.js(FOCUS))
        check("ACP trigger, %s: the list was open with the focus on its button" % name, f["open"] == 1 and f["trigger"], f)
        check("ACP trigger, %s: the list closes and the agent's mode stays" % name, s["open"] == 0 and s["mode"] == "ask", s)
        if s["open"]: x("key", "Escape", wait=.8)
    # By hand only: a click on the text at the top of the list takes the focus off the options.
    opened("ACP heading"); a.click("//*[@role='listbox'][@aria-label='Modes of the ACP agent']/p"); time.sleep(.5); f = a.js(LIST); say("focus after the click", a.js(FOCUS), f)
    x("key", "shift+Tab", wait=.8); s = a.js(LIST); a.shot("acp-heading-shift-tab"); say("focus", a.js(FOCUS))
    check("ACP heading: after a click on the text of the list, Shift+Tab closes it", f["open"] == 1 and s["open"] == 0 and s["mode"] == "ask", [f, s])
    if s["open"]: x("key", "Escape", wait=.8)
    opened("ACP option"); x("key", "shift+Tab", wait=.8); s = a.js(LIST); check("ACP option: Shift+Tab closes the list, focus on the button", s["open"] == 0 and s["trigger"] and s["mode"] == "ask", s)
    check("ACP: the composer mode did not change", a.js(MODE) == base, [base, a.js(MODE)]); a.kill()


def stream(a, count, ms):
    a.ctl(stream="%d %d" % (count, ms)); n = a.log().count("streaming #"); a.keys(BOX, "go" + ENTER); a.until(lambda: a.log().count("streaming #") > n and cases.ui(a)["running"], 40, "stream"); time.sleep(3)


FRAMES = "const s=" + SCROLLER + """,done=arguments[arguments.length-1],ms=arguments[0],t0=performance.now(),h0=s.scrollHeight;let n=0,off=0,least=1,cov=0;const c0=document.activeElement;
  const f=()=>{const c=document.activeElement,v=s.getBoundingClientRect(),b=c.getBoundingClientRect(),shown=Math.max(0,Math.min(b.bottom,v.bottom)-Math.max(b.top,v.top))/Math.max(1,b.height);n++;if(shown<=0||c!==c0)off++;least=Math.min(least,shown);
  const p=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);if(!(p&&(c.contains(p)||p.contains(c))))cov++;
  if(performance.now()-t0<ms)requestAnimationFrame(f);else done({frames:n,offFrames:off,leastShown:Math.round(least*100)/100,coveredFrames:cov,grew:s.scrollHeight-h0,inside:s.contains(c0)&&c0!==s})};f()"""


def reading():
    """Item 1 and 2, on every frame, and the way back to the end of the reply."""
    a = cases.make("reading", [], "QA421-LONG please"); a.start(); cases.ready(a); a.keys(BOX, ENTER); a.until(lambda: "part-14" in a.text(), 40, "long answer"); time.sleep(3)
    window(); time.sleep(.5); stream(a, 900, 100); box(a); e0 = a.js(END); x("key", "shift+Tab"); time.sleep(4); e1 = a.js(END)
    check("reading: Shift+Tab in the composer does not stop the view from following the reply", e0 < 60 and e1 < 60 and cases.ui(a)["running"], [e0, e1])
    # By hand: a click on the reply, then Shift+Tab from there.
    p = a.find("(//p[contains(.,'Paragraph')])[last()]"); a.at(p[0]) if p else say("no paragraph"); time.sleep(.5); seen = []
    for i in range(5):
        x("key", "shift+Tab", wait=.35); seen.append(a.js(WHERE))
    a.shot("click-then-shift-tab"); check("reading: after a click on the reply, the focus is in view after each of 5 Shift+Tab", all(s and s["visible"] for s in seen), seen)
    fr = a.req("POST", a.s("/execute/async"), {"script": FRAMES, "args": [6000]}); a.shot("frames")
    check("reading: the focus is in view in each frame of 6 s while the reply grows", fr["inside"] and fr["offFrames"] == 0 and fr["grew"] > 0, fr)
    a.click("//button[normalize-space(.)='Scroll to bottom' or @aria-label='Scroll to bottom']"); time.sleep(4); e2 = a.js(END); a.shot("back-to-bottom")
    check("reading: Scroll to bottom follows the reply again", e2 < 60 and cases.ui(a)["running"], e2)
    a.click("//button[@aria-label='Stop response']"); a.kill()


def terminal():
    """Shift+Tab without Ctrl still goes to the program in a terminal (ESC [ Z)."""
    a = cases.make("terminal", [], "a note"); a.start(); cases.ready(a); a.click("//button[@aria-label='New tab']"); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'New Terminal')]"); time.sleep(6)
    window(); time.sleep(.5); x("mousemove", "800", "400"); x("click", "1"); f = a.home + "/keys.txt"
    x("type", "--delay", "30", "cat > %s" % f); x("key", "Return", wait=1); x("key", "shift+Tab"); x("key", "Tab"); x("key", "Return"); x("key", "ctrl+d", wait=1); a.shot("terminal")
    got = open(f, "rb").read() if os.path.exists(f) else None; check("terminal: Shift+Tab sends ESC [ Z and Tab sends a tab", got == b"\x1b[Z\t\n", repr(got)); a.kill()


install(lib.DEFAULT); cases.template()
for fn in (composer, switcher, release, acp, reading, terminal): run(fn)
finish(OLD)
