"""QA of PR #461 in the real Linux app: terminal, composer, find bar and project tree. Real X11 keys (xdotool). The before build is the control."""
from common import *
from focus_window import window
import cases

OLD = lib.DEFAULT == "before"
META = "\ue03d"
x = lambda *k, wait=.5: (subprocess.run(["xdotool", *k], check=True), time.sleep(wait))
VIS = "const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility==='visible'};"
MODE = VIS + "if(![...document.querySelectorAll('textarea[aria-label=Message]')].some(vis))return null;return [...document.querySelectorAll('button[aria-label^=\"Workflow and access\"]')].filter(vis).map(e=>e.getAttribute('aria-label'))[0]??'default'"
FOCUS = "const e=document.activeElement;return [e.tagName,e.getAttribute('role'),(e.getAttribute('aria-label')||e.innerText||'').slice(0,50)]"
LOG = """if(window.__keys)return window.__keys.splice(0);window.__keys=[];
  window.addEventListener('keydown',e=>window.__keys.push([e.key,e.code,['ctrl','shift','alt','meta'].filter(m=>e[m+'Key']).join('+'),e.isTrusted]),true);
  window.addEventListener('submit',()=>window.__keys.push(['form submit']),true);return []"""
PANES = VIS + "return {panes:[...document.querySelectorAll('.terminal-pane')].filter(vis).length,splits:[...document.querySelectorAll('.terminal-split')].filter(vis).map(e=>e.className)}"
FIND = """const i=document.querySelector('input[aria-label="Find in task"]');if(!i)return null;const c=document.querySelector('[data-task-find-current]');
  return {count:i.closest('form').querySelector('span.font-mono').textContent,current:c?c.innerText.replace(/\\s+/g,' ').slice(0,90):null,focus:document.activeElement===i,value:i.value}"""
MENU = VIS + "const m=[...document.querySelectorAll('.tree-menu')].filter(vis);return {menus:m.length,items:m.flatMap(e=>[...e.querySelectorAll('[role=menuitem]')].map(i=>i.innerText.trim()))}"


def log(a, label): say("KEYS", label, json.dumps(a.js(LOG), ensure_ascii=False))
def box(a): a.click("//textarea[@aria-label='Message']"); time.sleep(.5); return a.js(FOCUS)[0] == "TEXTAREA"
def value(a): return a.js("return document.querySelector('textarea[aria-label=Message]').value")
def prompt(a):
    for rc in (".bashrc", ".bash_profile", ".profile"): open(a.home + "/" + rc, "a").write("PS1='$ '\n")
def new_terminal(a):
    a.click("//button[@aria-label='New tab']"); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'New Terminal')]"); time.sleep(6); window(); time.sleep(.5); x("mousemove", "800", "400"); x("click", "1")
def typed(text): x("type", "--delay", "30", text); x("key", "Return", wait=1)


def terminal():
    """Item 7."""
    a = cases.make("terminal", [], "a note"); prompt(a); shutil.copy(lib.QA + "/raw.py", a.home + "/raw.py"); a.start(); cases.ready(a); a.js(LOG); new_terminal(a)
    f = a.home + "/bytes"; typed("python3 ~/raw.py ~/bytes"); a.shot("reader"); size = lambda: os.path.getsize(f) if os.path.exists(f) else -1
    check("terminal: the raw reader runs", size() == 0, size()); start = a.js(PANES); say("panes", start); log(a, "typing"); got = {}
    def hit(label, act):
        n = size(); act(); time.sleep(1.2); b = open(f, "rb").read()[n:]; p = a.js(PANES); a.shot("terminal-" + label); log(a, label); say("BYTES", label, repr(b), json.dumps(p)); got[label] = (b, p); return b, p
    b, p = hit("ctrl-d", lambda: x("key", "ctrl+d")); check("terminal: Ctrl+D reaches the program as 0x04 and splits nothing", b == b"\x04" and p == start, [repr(b), p])
    b, p = hit("super-d", lambda: x("key", "super+d")); check("terminal: Super+D (X11) splits nothing", p == start, [repr(b), p])
    b, p = hit("super-shift-d", lambda: x("key", "super+shift+d")); check("terminal: Super+Shift+D (X11) splits nothing", p == start, [repr(b), p])
    b, p = hit("shift-tab", lambda: x("key", "shift+Tab")); check("terminal: Shift+Tab reaches the program as ESC [ Z", b == b"\x1b[Z", repr(b))
    b, p = hit("ctrl-shift-d", lambda: x("key", "ctrl+shift+d", wait=1.5)); check("terminal: Ctrl+Shift+D splits nothing, and the program gets what main sends (no byte)", b == b"" and p == start, [repr(b), p, focused(a)])
    b, p = hit("ctrl-d-again", lambda: x("key", "ctrl+d")); check("terminal: the program still reads Ctrl+D after it", b == b"\x04", repr(b))
    b, p = hit("webdriver-meta-d", lambda: a.press([META, "d"])); check("terminal: Meta+D (WebDriver) splits nothing", p == start, [repr(b), p])
    if p != start: window(); x("mousemove", "500", "400"); x("click", "1")
    n = size(); a.js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'d',code:'KeyD',keyCode:68,which:68,metaKey:true,bubbles:true,cancelable:true}))"); time.sleep(1.2); p2 = a.js(PANES); a.shot("terminal-page-meta-d")
    check("terminal: a key event with metaKey and D splits nothing", p2["panes"] == p["panes"], [focused(a), p, p2, repr(open(f, "rb").read()[n:])])
    if p2 != start: window(); x("mousemove", "450", "400"); x("click", "1")
    typed("q"); a.shot("after-the-reader")
    typed("cat > ~/cat.txt; echo end > ~/cat-ended"); x("type", "line"); x("key", "Return"); x("key", "ctrl+d", wait=1.5)
    check("terminal: Ctrl+D ends cat at the shell", os.path.exists(a.home + "/cat-ended") and open(a.home + "/cat.txt").read() == "line\n", os.path.exists(a.home + "/cat-ended")); a.shot("cat-ended"); a.kill()


def focused(a): return a.js(FOCUS)


def composer():
    """Item 8."""
    a = cases.make("composer", [], "a note"); a.start(); cases.ready(a); window(); time.sleep(.5); box(a); a.js(LOG)
    for how in ("x11", "webdriver", "x11 again"):
        seen = [a.js(MODE)]
        for i in range(2):
            if how != "webdriver": x("key", "shift+Tab")
            else: a.press([SHIFT, TAB])
            time.sleep(.8); seen.append(a.js(MODE)); a.shot("composer-%s-%d" % (how.replace(" ", "-"), i + 1)); log(a, how)
        check("composer, %s: Shift+Tab turns Plan mode on, then off" % how, seen[0] == "default" and "Plan" in str(seen[1]) and seen[2] == seen[0], seen)
        check("composer, %s: the focus and the text stay in the composer" % how, a.js(FOCUS)[0] == "TEXTAREA" and value(a) == "a note", [a.js(FOCUS), value(a)])
    x("key", "ctrl+a"); x("type", "ab"); x("key", "Left"); x("type", "X"); check("composer: the arrow moves the caret", value(a) == "aXb", value(a))
    x("key", "End"); x("key", "shift+Return"); x("type", "c"); check("composer: Shift+Enter gives a new line", value(a) == "aXb\nc", value(a))
    x("key", "Escape"); check("composer: Escape keeps the text and the mode", value(a) == "aXb\nc" and a.js(MODE) == "default", [value(a), a.js(MODE), a.js(FOCUS)])
    box(a); x("key", "shift+Tab"); check("composer: Plan mode is on before the send", "Plan" in str(a.js(MODE)), a.js(MODE)); n = len(a.log()); x("key", "ctrl+a"); x("type", "plan this"); a.shot("plan-before-send"); x("key", "Return")
    a.until(lambda: "plan this" in a.log()[n:], 60, "prompt at the CLI"); time.sleep(3); a.shot("plan-sent"); argv = [l for l in a.log().splitlines() if "argv=" in l and "stream-json" in l][-1]; m = re.search(r'"--permission-mode", "([^"]+)"', argv); w = a.db("select workflow_mode from conversations")
    check("composer: Enter sends one message, and the saved conversation is in Plan mode", "plan" in [r[0] for r in w] and a.log()[n:].count('"plan this"') == 1, w); say("INFO composer: the permission mode that the CLI gets", m and m[0]); a.kill()


def find():
    """Item 9, the find bar."""
    a = cases.make("find", [], "a note"); a.start(); cases.ready(a)
    for i, w in enumerate(("one", "two", "three")): a.keys(BOX, "question " + w + ENTER); a.until(lambda: a.db("select count(*) from messages where role='assistant'")[0][0] == i + 1 and not cases.ui(a)["running"], 60, "answer"); time.sleep(1.5)
    window(); time.sleep(.5); box(a); a.js(LOG); x("key", "ctrl+f", wait=1); x("type", "--delay", "30", "fixture answer"); time.sleep(.6); s = a.js(FIND); a.shot("find-open"); check("find: Ctrl+F opens the bar with 3 results", s and s["count"] == "1/3" and s["focus"], s); log(a, "open")
    def hit(key): x("key", key, wait=.8); s = a.js(FIND); a.shot("find-" + key.replace("+", "-")); log(a, key); say("FIND", key, json.dumps(s, ensure_ascii=False)); return s
    s = [hit("shift+Return"), hit("shift+Return")]; check("find: Shift+Enter goes back one result, two times", [z["count"] for z in s] == ["3/3", "2/3"] and "#3" in s[0]["current"] and "#2" in s[1]["current"], s)
    s = hit("Return"); check("find: Enter goes to the next result", s["count"] == "3/3", s); hit("shift+Return")
    for mod in ("ctrl", "alt", "super"):
        b = a.js(FIND); s = hit(mod + "+shift+Return"); check("find: Shift+Enter with %s does nothing" % mod, s and s["count"] == b["count"], [b and b["count"], s and s["count"]])
        b = a.js(FIND); s = hit(mod + "+Return"); say("INFO find: Enter with %s, no Shift" % mod, b and b["count"], "->", s and s["count"])
    x("key", "Escape"); check("find: Escape closes the bar", a.js(FIND) is None, a.js(FIND)); a.kill()


def tree():
    """Item 9, the project tree."""
    a = cases.make("tree", [], "a note"); a.start(); cases.ready(a); window(); time.sleep(.5); a.js(LOG)
    rows = a.js(VIS + "return [...document.querySelectorAll('[role=treeitem]')].filter(vis).map(e=>[e.dataset.treeKey,e.tabIndex])"); say("rows", rows); check("tree: the project row is there", rows, rows)
    def focus(): a.js("document.querySelector('.project-tree-root [role=treeitem]').focus()"); time.sleep(.3); return a.js(FOCUS)
    for how in ("x11", "webdriver"):
        f = focus()
        if how == "x11": x("key", "shift+F10", wait=1)
        else: a.press([SHIFT, "\ue03a"]); time.sleep(1)
        m = a.js(MENU); a.shot("tree-shift-f10-" + how); a.xshot("tree-shift-f10-" + how); log(a, how); check("tree, %s: Shift+F10 opens the row menu" % how, m["menus"] == 1 and m["items"], [f, m])
        x("key", "Escape", wait=.8); check("tree, %s: Escape closes the menu" % how, a.js(MENU)["menus"] == 0, a.js(FOCUS))
    for mod in ("ctrl", "alt", "super"):
        f = focus(); x("key", mod + "+shift+F10", wait=1); m = a.js(MENU); a.shot("tree-%s-shift-f10" % mod); a.xshot("tree-%s-shift-f10" % mod); log(a, mod); check("tree: Shift+F10 with %s opens no menu" % mod, m["menus"] == 0 and f[1] == "treeitem", [f, m])
        if m["menus"]: x("key", "Escape", wait=.8)
    f = focus(); x("key", "F10", wait=1); m = a.js(MENU); check("tree: F10 alone opens no menu", m["menus"] == 0, [f, m]); a.kill()


install(lib.DEFAULT); cases.template()
for fn in (terminal, composer, find, tree): run(fn)
finish(OLD)
