"""QA of PR #431: a saved "mod+shift+unidentified" works as Ctrl+Shift+Tab. Real X11 keys in the real app.
Builds: v1121 (the release that saves the old value), head, and rejected (the first commit of the PR, the control)."""
import ctypes, glob
from common import *
from focus_window import window
import cases

HEAD = lib.DEFAULT == "head"
OLDVAL = "mod+shift+unidentified"
CHORD = "ctrl+shift+Tab"
x = lambda *k, wait=.4: (subprocess.run(["xdotool", *k], check=True), time.sleep(wait))
VIS = "const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility==='visible'};"
MODE = VIS + "if(![...document.querySelectorAll('textarea[aria-label=Message]')].some(vis))return null;return [...document.querySelectorAll('button[aria-label^=\"Workflow and access\"]')].filter(vis).map(e=>e.getAttribute('aria-label'))[0]??'default'"
SWITCH = "const i=[...document.querySelectorAll('.recent-tab-switcher-item')];return {open:i.length,selected:i.findIndex(e=>e.getAttribute('aria-selected')==='true'),keys:i.map(e=>e.dataset.recentTabKey)}"
ACTIVE = VIS + "return [...document.querySelectorAll('.workspace-tab[data-active=\"true\"]')].filter(vis).map(e=>e.getAttribute('data-workspace-tab-key')||e.closest('[data-workspace-tab-key]')?.getAttribute('data-workspace-tab-key')||e.innerText.trim())"
DIALOGS = VIS + "return [...document.querySelectorAll('[role=dialog]')].filter(vis).map(e=>e.getAttribute('aria-label')||document.getElementById(e.getAttribute('aria-labelledby'))?.innerText||'?')"
FOCUS = "const e=document.activeElement;return [e.tagName,e.className.toString().slice(0,40),(e.getAttribute('aria-label')||e.innerText||'').slice(0,40),document.hasFocus()]"
# Every focus event and every key that reaches the page after the tab switcher.
LOG = """if(window.__log)return window.__log.splice(0);window.__log=[];const n=e=>e===window?'window':(e.className||e.tagName||'').toString().slice(0,30);
  for(const t of ['keydown','keyup'])window.addEventListener(t,e=>window.__log.push([t,e.key,e.code,(e.ctrlKey?'ctrl ':'')+(e.shiftKey?'shift':''),e.isTrusted]),true);
  for(const t of ['focusin','focusout'])document.addEventListener(t,e=>window.__log.push([t,n(e.target)]),true);
  window.addEventListener('blur',e=>{if(e.target===window)window.__log.push(['blur','window'])});return []"""
PLAN = lambda m: "Plan" in str(m)


def prefs(a): return glob.glob(a.home + "/.local/share/ai.halv.app/**/preferences.json", recursive=True) + glob.glob(a.home + "/.config/ai.halv.app/**/preferences.json", recursive=True)
def saved(a): return json.load(open(prefs(a)[0]))["keyboardShortcuts"]
def give(a, value):
    p = prefs(a)[0]; d = json.load(open(p)); d["keyboardShortcuts"] = value; json.dump(d, open(p, "w"), indent=2); say("saved shortcuts", saved(a))
def box(a): a.click("//textarea[@aria-label='Message']"); time.sleep(.5); f = a.js(FOCUS); return f[0] == "TEXTAREA"
def tab(a, n): a.click("(//*[contains(@class,'workspace-tab')][@role='tab'])[%d]" % n); time.sleep(1.2)
def new_terminal(a): a.click("//button[@aria-label='New tab']"); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'New Terminal')]"); time.sleep(5)


def begin(name, value):
    """The chat and two terminals. The program that records its input runs in the second one, which is active."""
    a = cases.make(name, [], "a note"); give(a, value); shutil.copy(lib.QA + "/rawkeys", a.home + "/.qa/bin/rawkeys"); a.raw = a.home + "/raw.bin"
    a.start(); cases.ready(a); new_terminal(a); new_terminal(a); window(); time.sleep(.5); a.js(LOG); term(a)
    x("type", "--delay", "30", "rawkeys %s" % a.raw); x("key", "Return", wait=2)
    check(name + " setup: the program in the terminal runs", os.path.exists(a.raw) and got(a) == b"", got(a).decode("latin1") if os.path.exists(a.raw) else None)
    return a


def term(a): x("mousemove", "800", "400"); x("click", "1", wait=.6); a.js("window.__t=document.activeElement"); return a.js(FOCUS)
def got(a): return open(a.raw, "rb").read()
def in_term(a): return a.js("const e=document.activeElement;return document.hasFocus()&&e===window.__t&&e.classList.contains('xterm-helper-textarea')")


def raw_keys():
    """Physical key codes, in the order that a person presses them."""
    X, T = ctypes.CDLL("libX11.so.6"), ctypes.CDLL("libXtst.so.6"); X.XOpenDisplay.restype = ctypes.c_void_p; d = ctypes.c_void_p(X.XOpenDisplay(None))
    def chord(*codes):
        for c in codes: T.XTestFakeKeyEvent(d, c, 1, 0); X.XSync(d, 0); time.sleep(.08)
        for c in reversed(codes): T.XTestFakeKeyEvent(d, c, 0, 0); X.XSync(d, 0); time.sleep(.08)
        time.sleep(.6)
    return chord


CTRL_L, SHIFT_L, TAB_K = 37, 50, 23


def upgrade():
    """v1.12.1 records the shortcut through its own screen. This is where the old value comes from."""
    global SAVED
    a = cases.make("upgrade", [], "a note"); a.start(); cases.ready(a); window(); time.sleep(.5); box(a)
    x("key", "ctrl+shift+slash", wait=1.5); rec = "//*[@data-shortcut-recorder='application.settings']"; a.click(rec); time.sleep(.5)
    x("key", CHORD, wait=1); label = a.js("return document.querySelector('[data-shortcut-recorder=\"application.settings\"]').innerText"); a.shot("v1121-recorded")
    a.click("//*[@role='dialog']//button[normalize-space(.)='Save shortcuts']"); time.sleep(1.5); a.shot("v1121-saved"); a.quit()
    SAVED = saved(a); check("v1.12.1 records Ctrl+Shift+Tab for Settings as the old value", SAVED == {"application.settings": OLDVAL}, [label, SAVED])
    install(lib.DEFAULT); a.start(); cases.ready(a); window(); time.sleep(.5); box(a)
    x("key", CHORD, wait=1.2); d = a.js(DIALOGS); a.shot("after-update"); check("the same profile after the update: Ctrl+Shift+Tab opens Settings", "Settings" in d, d)
    a.quit(); check("the saved file keeps the old value", saved(a) == SAVED, saved(a))


def composer():
    """Criterion 1, and Shift+Tab alone in the composer (criterion 4)."""
    a = begin("composer", {"application.settings": OLDVAL}); chord = raw_keys(); tab(a, 1); before = got(a)
    ways = (("xdotool", lambda: x("key", CHORD, wait=1.2)), ("Ctrl then Shift", lambda: chord(CTRL_L, SHIFT_L, TAB_K)), ("Shift then Ctrl", lambda: chord(SHIFT_L, CTRL_L, TAB_K)))
    for plan in (False, True):
        for name, press in ways:
            n = "composer, Plan %s, %s" % ("on" if plan else "off", name)
            check(n + ": the composer has the focus", box(a), a.js(FOCUS))
            if PLAN(a.js(MODE)) != plan: x("key", "shift+Tab", wait=.8)
            m0 = a.js(MODE); check(n + ": Plan is %s before the chord" % ("on" if plan else "off"), m0 is not None and PLAN(m0) == plan, m0)
            a.js(LOG); press(); d = a.js(DIALOGS); s = a.js(SWITCH); m1 = a.js(MODE); a.shot("plan-%s-%s-open" % (plan, name.replace(" ", "-")))
            say("KEYS", json.dumps(a.js(LOG)))
            check(n + ": Settings opens, and the tab switcher does not", "Settings" in d and s["open"] == 0, [d, s])
            check(n + ": Plan does not change", m1 in (m0, None), [m0, m1])
            if d: x("key", "Escape", wait=1)
            m2 = a.js(MODE); check(n + ": Settings closes and Plan is the same", a.js(DIALOGS) == [] and m2 == m0, [m0, m2, a.js(DIALOGS)])
        a.shot("plan-%s-after" % plan)
    box(a); seen = [a.js(MODE)]
    for i in range(3): x("key", "shift+Tab", wait=.8); seen.append(a.js(MODE))
    check("composer: Shift+Tab alone changes Plan each time and keeps the focus", all(PLAN(p) != PLAN(q) for p, q in zip(seen, seen[1:])) and a.js(FOCUS)[0] == "TEXTAREA", seen)
    check("composer: nothing reached the program in the other tab", got(a) == before, repr(got(a))); a.kill()


def quiet(a, label, press, times):
    """The chord in the terminal: no byte for the program, no focus event, no dialog, no other tab."""
    act = a.js(ACTIVE); b0 = got(a); a.js(LOG)
    for i in range(times): press()
    time.sleep(.8); log = a.js(LOG); say("KEYS", json.dumps(log)); d, s = a.js(DIALOGS), a.js(SWITCH); a.shot(label.replace(" ", "-"))
    keys = [e for e in log if e[0] == "keydown" and e[2] == "Tab"]
    check("terminal, %s: the page got the chord %d times" % (label, times), len(keys) == times and all(e[3] == "ctrl shift" and e[4] for e in keys), keys)
    check("terminal, %s: nothing reaches the program" % label, got(a) == b0, repr(got(a)[len(b0):]))
    moved = [e for e in log if e[0] in ("focusin", "focusout", "blur")]
    check("terminal, %s: the focus stays in the terminal, with no focus event" % label, in_term(a) and not moved, [a.js(FOCUS), moved])
    check("terminal, %s: no dialog, no switcher, same tab" % label, d == [] and s["open"] == 0 and a.js(ACTIVE) == act, [d, s, a.js(ACTIVE)])
    x("type", "k"); check("terminal, %s: the next letter goes to the program" % label, got(a)[len(b0):] == b"k", repr(got(a)[len(b0):]))


def plain(a, label):
    b0 = got(a); x("key", "shift+Tab"); x("key", "Tab"); x("type", "z", wait=.6); g = got(a)[len(b0):]; a.shot(label.replace(" ", "-") + "-shift-tab")
    check("terminal, %s: Shift+Tab alone sends ESC [ Z, Tab sends a tab, and the focus stays" % label, g == b"\x1b[Z\tz" and in_term(a), repr(g))


def terminal():
    """Criterion 2, and Shift+Tab alone in the terminal (criterion 4)."""
    a = begin("terminal", {"application.settings": OLDVAL}); chord = raw_keys(); check("terminal: the terminal has the focus", in_term(a), a.js(FOCUS)); a.shot("ready")
    quiet(a, "xdotool", lambda: x("key", CHORD, wait=.8), 1)
    quiet(a, "Ctrl then Shift", lambda: chord(CTRL_L, SHIFT_L, TAB_K), 1)
    quiet(a, "Shift then Ctrl", lambda: chord(SHIFT_L, CTRL_L, TAB_K), 1)
    quiet(a, "five times", lambda: x("key", CHORD, wait=.1), 5)
    plain(a, "Settings on the chord")
    opens(a, "terminal, Settings on the chord", False); a.kill()


def opens(a, label, with_shift=True):
    """Ctrl+Tab, and Ctrl+Shift+Tab when no action has it, open the switcher. Shift+Tab in the open list moves up."""
    b0 = got(a); m0 = a.js(MODE); act = a.js(ACTIVE)
    x("keydown", "ctrl"); x("key", "Tab"); s1 = a.js(SWITCH); a.shot(label.replace(" ", "-").replace(",", "") + "-ctrl-tab"); x("key", "shift+Tab"); s2 = a.js(SWITCH); x("keyup", "ctrl", wait=1)
    check(label + ": Ctrl+Tab opens the switcher on the previous tab", s1["open"] == 3 and s1["selected"] == 1, s1)
    check(label + ": Shift+Tab in the open switcher moves up, and the release keeps the tab", s2["selected"] == 0 and a.js(SWITCH)["open"] == 0 and a.js(ACTIVE) == act, [s2, a.js(ACTIVE), act])
    if with_shift:
        x("keydown", "ctrl"); x("key", "shift+Tab"); s = a.js(SWITCH); d = a.js(DIALOGS); a.shot(label.replace(" ", "-").replace(",", "") + "-ctrl-shift-tab"); x("key", "Escape"); x("keyup", "ctrl", wait=1)
        check(label + ": Ctrl+Shift+Tab opens the switcher on the last tab", s["open"] == 3 and s["selected"] == 2 and d == [], [s, d])
        check(label + ": Escape closes it on the same tab", a.js(SWITCH)["open"] == 0 and a.js(ACTIVE) == act, a.js(ACTIVE))
    check(label + ": the program got nothing and Plan did not change", got(a) == b0 and a.js(MODE) == m0, [repr(got(a)[len(b0):]), m0, a.js(MODE)])


def default():
    """Criterion 3 and 4 without a custom shortcut."""
    a = begin("default", {}); opens(a, "no custom shortcut, terminal"); term(a); plain(a, "no custom shortcut")
    tab(a, 1); box(a); opens(a, "no custom shortcut, composer"); box(a); seen = [a.js(MODE)]
    for i in range(2): x("key", "shift+Tab", wait=.8); seen.append(a.js(MODE))
    check("no custom shortcut, composer: Shift+Tab alone turns Plan on, then off", not PLAN(seen[0]) and PLAN(seen[1]) and seen[2] == seen[0], seen)
    x("key", "shift+Tab", wait=.8); opens(a, "no custom shortcut, composer with Plan on"); a.kill()


def strip():
    """An action that does run in a terminal: Previous tab with the old value."""
    a = begin("strip", {"workspace.previous_terminal_tab": OLDVAL}); act = a.js(ACTIVE); x("key", CHORD, wait=1); one = a.js(ACTIVE); a.shot("previous-tab"); s = a.js(SWITCH)
    check("Previous tab with the old value: Ctrl+Shift+Tab in the terminal shows the tab to the left", one != act and s["open"] == 0, [act, one, s])
    x("key", CHORD, wait=1); two = a.js(ACTIVE); check("Previous tab: the second press shows the chat", two not in (act, one) and a.js(MODE) is not None and not PLAN(a.js(MODE)), [two, a.js(MODE)])
    check("Previous tab: nothing reached the program", got(a) == b"", repr(got(a))); a.kill()


def panel():
    """The shortcuts screen: the name of the saved chord, a newer owner, and a new recording."""
    def label(a, i): return a.js("return document.querySelector('[data-shortcut-recorder=\"'+arguments[0]+'\"]')?.innerText??null", i)
    a = cases.make("panel", [], "a note"); give(a, {"application.settings": OLDVAL}); a.start(); cases.ready(a); window(); time.sleep(.5); box(a)
    x("key", "ctrl+shift+slash", wait=1.5); a.shot("shortcuts-screen"); check("the shortcuts screen shows Ctrl+Shift+Tab for Settings", label(a, "application.settings") == "Ctrl+Shift+Tab", label(a, "application.settings"))
    a.click("//*[@data-shortcut-recorder='application.toggle_sidebar']"); time.sleep(.4); x("key", CHORD, wait=.8); t = a.js("return [...document.querySelectorAll('[role=alert]')].map(e=>e.innerText).join(' ')"); a.shot("conflict")
    check("a new recording of the chord for another action is refused, and the message names Settings", "already assigned to Settings" in t, t); a.kill()
    a = cases.make("newer", [], "a note"); give(a, {"application.settings": OLDVAL, "application.toggle_sidebar": "mod+shift+tab"}); a.start(); cases.ready(a); window(); time.sleep(.5); box(a)
    x("key", "ctrl+shift+slash", wait=1.5); a.shot("newer-owner"); v = [label(a, "application.settings"), label(a, "application.toggle_sidebar")]; check("a newer owner keeps the chord", v == ["Unassigned", "Ctrl+Shift+Tab"], v); a.kill()


say("WebKitGTK", subprocess.run("dpkg-query -W libwebkit2gtk-4.1-0", shell=True, capture_output=True, text=True).stdout.strip())
install("v1121"); cases.template(); run(upgrade); install(lib.DEFAULT)
for fn in (composer, terminal, default, strip, panel): run(fn)
finish(not HEAD)
