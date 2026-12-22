"""PR 443: the focus ring as painted, with Task routing, the chat and both themes, in the real app on Linux."""
import math, sqlite3
from rail import *

TARGET = """const e=document.activeElement,g=e.closest('[data-pane-region]'),term=!!e.closest('.xterm'),d=term&&g?g:e.matches('.project-tree-item')?e.querySelector(':scope > .project-tree-row'):e,s=getComputedStyle(d),r=d.getBoundingClientRect();
  const p=document.createElement('span');p.style.color='rgb(var(--accent))';document.body.append(p);const accent=getComputedStyle(p).color;p.remove();
  return {tag:e.tagName,cls:e.className?.toString().slice(0,60)||'',name:(d===g?'region ':'')+(d.getAttribute('aria-label')||(d.innerText||'').slice(0,30).replace(/\\n/g,' ')),region:g?.dataset.paneRegion??null,terminal:term,
  computed:s.outlineStyle==='solid'&&parseFloat(s.outlineWidth)>0,off:s.outlineStyle==='solid'?parseFloat(s.outlineOffset):-2,w:s.outlineStyle==='solid'?parseFloat(s.outlineWidth):2,color:s.outlineStyle==='solid'?s.outlineColor:accent,
  rect:[r.x,r.y,r.right,r.bottom],marks:document.querySelectorAll('[data-pane-keyboard-focus]').length,win:[innerWidth,innerHeight]}"""
RECT = "const r=[...document.querySelectorAll(arguments[0])].find(e=>e.getBoundingClientRect().width>0).getBoundingClientRect();return [r.x,r.y,r.right,r.bottom]"
EDGE, DIFF = ".task-board-edge-button", ".diff-rail-edge-button"
OVERLAY = """const s=document.createElement('style');s.id='qa-overlay';s.textContent=`[data-pane-region][data-pane-keyboard-focus]:has(.xterm :focus)::after,[data-pane-region="main"][data-pane-keyboard-focus]:focus::after{content:"";position:absolute;inset:0;z-index:99999;pointer-events:none;outline:2px solid rgb(var(--accent));outline-offset:-2px}`;document.head.append(s)"""


def painted(png, m):
    """The share of each side of the outline band that has the colour of the ring in the screenshot."""
    W, H = (int(x) for x in sh("identify", "-format", "%w %h", png).split())
    raw = subprocess.run(["convert", png, "-alpha", "off", "-depth", "8", "rgb:-"], capture_output=True).stdout; assert len(raw) == W * H * 3, len(raw)
    want = [float(x) for x in re.findall(r"[\d.]+", m["color"])[:3]]; x0, y0, x1, y1 = m["rect"]; o, w = m["off"], m["w"]
    def hit(x, y): return 0 <= x < W and 0 <= y < H and all(abs(raw[(y * W + x) * 3 + i] - want[i]) <= 36 for i in range(3))
    band = lambda a: range(math.floor(a + .01), math.ceil(a + w - .01))
    xs, ys = range(round(x0) + 8, round(x1) - 8), range(round(y0) + 8, round(y1) - 8)
    if not len(xs) or not len(ys): return dict.fromkeys(("top", "bottom", "left", "right"), 0.0)
    part = lambda n: round(n, 2)
    return {"top": part(sum(any(hit(x, y) for y in band(y0 - o - w)) for x in xs) / len(xs)), "bottom": part(sum(any(hit(x, y) for y in band(y1 + o)) for x in xs) / len(xs)),
            "left": part(sum(any(hit(x, y) for x in band(x0 - o - w)) for y in ys) / len(ys)), "right": part(sum(any(hit(x, y) for x in band(x1 + o)) for y in ys) / len(ys))}


def look(a, label, css=None):
    m = a.js(TARGET); a.shot(label); png = "%s/%02d-%s.png" % (a.out, a.shots, label)
    if css: m.update(rect=a.js(RECT, css), off=-2, w=2)
    m["painted"] = painted(png, m); say("LOOK", label, json.dumps(m, ensure_ascii=False)); return m


def shown(m): return m["computed"] and min(m["painted"].values()) >= .9
def absent(m): return not m["marks"] and max(m["painted"].values()) < .2
def brief(m): return {"on": m["name"], "computed": m["computed"], "marks": m["marks"], "painted": m["painted"]}
def ring(name, m): return check(name + ": the ring is painted whole on " + (m["name"] or m["tag"]), shown(m), brief(m))
def bare(name, m): return check(name + ": no ring", absent(m), brief(m))


def go(a, x, y, *press):
    w = str(int(window(a), 16)); g = dict(l.split("=") for l in sh("xdotool", "getwindowgeometry", "--shell", w).split() if "=" in l)
    sh("xdotool", "windowactivate", "--sync", w); sh("xdotool", "mousemove", str(int(int(g["X"]) + x)), str(int(int(g["Y"]) + y)), *press); time.sleep(.6)


def middle(a, css): r = a.js(RECT, css); return (r[0] + r[2]) / 2, (r[1] + r[3]) / 2
def click_terminal(a): go(a, *middle(a, ".terminal-pane .xterm"), "click", "1"); rest(a); assert a.js(TARGET)["terminal"], "the click did not focus the terminal"
def f6_to(a, css):
    for _ in range(8):
        real(a, "F6")
        if a.js("return !!document.activeElement.closest(arguments[0])", css): return
    raise AssertionError("F6 does not reach " + css)


def cycle(a, case, key, n):
    seen = []
    for i in range(n):
        real(a, key); m = look(a, "%s-%d" % (case, i)); seen.append((m["region"], m["cls"].split(" ")[0])); ring("%s, step %d" % (case, i + 1), m)
    say("path", case, seen); return seen


def terminal_setup(a):
    d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    with open(a.home + "/repos/alpha/README.md", "a") as f: f.write("\nA changed line for the diff.\n")
    a.start(); time.sleep(5); a.flags()
    a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
    a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); size(a, 1200, 800); rest(a)


def seed(a):
    ids = [r[0] for r in a.db("select id from conversations order by created_at desc")]; say("conversations", ids); now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()); c = sqlite3.connect(a.db_path, timeout=15)
    for i, status in ((1, "routed"), (2, "passed")):
        c.execute("INSERT INTO task_routes (id, session_id, conversation_id, title, brief_chars, complexity, complexity_confidence, needs_reasoning, risky, tier, lane, reasons_json, status, provider, provider_model, latency_ms, created_at, updated_at) VALUES (?, 'qa-session', ?, ?, 3, 'standard', 0.8, 0.1, 0.0, 'cheap', 'claude', '[]', ?, 'jev', 'jev-1', 1, ?, ?)", ("qa-%d" % i, ids[0], "QA route %d" % i, status, now, now))
    c.commit(); c.close(); a.until(lambda: a.js("return !!document.querySelector(arguments[0])", EDGE), 20, "Task routing button"); time.sleep(1)


def mouse(a, t):
    for start in ("click", "F6"):
        name = "%s, mouse press on Task routing after %s" % (t, start); click_terminal(a)
        if start == "F6": f6_to(a, EDGE); ring(t + ", before the mouse press", look(a, t + "-routing-before-press"))
        go(a, *middle(a, EDGE), "mousedown", "1"); bare(name, look(a, "%s-routing-press-after-%s" % (t, start), EDGE)); rest(a); sh("xdotool", "mouseup", "1"); time.sleep(.5)
        bare(name + ", released outside", look(a, "%s-routing-release-after-%s" % (t, start), EDGE))
    # A full click opens the panel, then F6 enters it and a click closes it.
    click_terminal(a); f6_to(a, EDGE); go(a, *middle(a, EDGE), "click", "1"); rest(a)
    check(t + ": a click opens Task routing", a.js("return !!document.querySelector('.task-board-open')")); m = look(a, t + "-routing-open"); check(t + ": no mark after the click that opens Task routing", not m["marks"], brief(m))
    click_terminal(a); f6_to(a, ".task-board-open"); ring(t + ", F6 to the open Task routing panel", look(a, t + "-routing-open-f6"))
    go(a, *middle(a, ".task-board-close-button"), "click", "1"); rest(a); bare(t + ", after the click that closes Task routing", look(a, t + "-routing-closed", EDGE))
    # Keyboard: Enter on the button.
    click_terminal(a); f6_to(a, EDGE); real(a, "Return"); m = look(a, t + "-routing-enter"); check(t + ": Enter opens Task routing", a.js("return !!document.querySelector('.task-board-open')"), brief(m))
    go(a, *middle(a, ".task-board-close-button"), "click", "1"); rest(a)
    # The other mouse targets after F6.
    click_terminal(a); f6_to(a, DIFF); go(a, *middle(a, DIFF), "mousedown", "1"); bare(t + ", mouse press on DIFF after F6", look(a, t + "-diff-press", DIFF)); rest(a); sh("xdotool", "mouseup", "1"); time.sleep(.4)
    tab = "[data-pane-region=tabs] [role=tab][aria-selected=true]"; click_terminal(a); f6_to(a, tab); go(a, *middle(a, tab), "mousedown", "1"); bare(t + ", mouse press on the tab after F6", look(a, t + "-tab-press", tab)); sh("xdotool", "mouseup", "1"); time.sleep(.6); rest(a)
    row = "[data-pane-region=sidebar] [role=treeitem] > .project-tree-row"; click_terminal(a); f6_to(a, "[data-pane-region=sidebar]"); go(a, *middle(a, row), "mousedown", "1"); bare(t + ", mouse press on the tree row after F6", look(a, t + "-row-press", row)); rest(a); sh("xdotool", "mouseup", "1"); time.sleep(.6)
    # A click in the terminal after F6 brought the focus to it.
    click_terminal(a); f6_to(a, ".xterm"); click_terminal(a); bare(t + ", click in the terminal after F6", look(a, t + "-terminal-click-after-f6"))


def overlay(a, t, where, css):
    """Not a check of the PR: the same ring on an overlay above the children shows if they cover the outline."""
    f6_to(a, css); a.js(OVERLAY); time.sleep(.4); m = look(a, "%s-%s-overlay" % (t, where)); say("DIAGNOSIS", t, where, "ring on an overlay above the children:", m["painted"]); a.js("document.getElementById('qa-overlay').remove()")


def terminal():
    a = App("terminal").fresh(); terminal_setup(a); seed(a); say("user agent", a.js("return navigator.userAgent"))
    for t in ("dark", "light"):
        theme(a, t); rest(a); click_terminal(a); bare(t + ", click in the terminal", look(a, t + "-terminal-click"))
        for case, key in (("f6", "F6"), ("shift-f6", "shift+F6")):
            click_terminal(a); seen = cycle(a, t + "-" + case, key, 6); names = [c for _, c in seen]
            check("%s-%s: the cycle has Task routing, DIFF, sidebar, tabs and terminal" % (t, case), EDGE[1:] in names and DIFF[1:] in names and {"sidebar", "tabs", "main"} <= {r for r, _ in seen}, seen)
        size(a, 900, 640); click_terminal(a); cycle(a, t + "-900x640-f6", "F6", 5); size(a, 1200, 800)
        mouse(a, t); click_terminal(a); overlay(a, t, "terminal", ".xterm")
    text = open(a.out + "/app.log", errors="replace").read(); check("no panic in the app log", "panicked" not in text); a.kill()


def chat():
    a = App("chat").fresh(); a.start(); time.sleep(5); a.flags(); time.sleep(2); a.quit(); a.start(); time.sleep(5)
    a.keys(BOX, "QA draft"); a.until(lambda: a.db("select 1 from conversations where draft='QA draft'"), 20, "saved draft"); time.sleep(1.5); a.kill()
    cid = a.db("select id from conversations")[0][0]; c = sqlite3.connect(a.db_path)
    c.execute("insert into projects(id,name,root_path,created_at,trust_level) values(1,'alpha',?,datetime('now'),'trusted')", (a.home + "/repos/alpha",)); c.execute("update conversations set project_id=1 where id=?", (cid,))
    c.execute("insert or ignore into workspace_tabs(tab_key,conversation_id,position,created_at,activated_at) values(?,?,0,1,1)", ("conversation:" + cid, cid)); c.commit(); c.close()
    a.start(); time.sleep(7); size(a, 1200, 800); rest(a); region = "[data-pane-region=main]"
    def to_chat():
        for _ in range(9):
            real(a, "F6")
            if a.js("return document.activeElement.matches(arguments[0])", region): return
        raise AssertionError("F6 does not reach the chat")
    def click_chat(): r = a.js(RECT, region); go(a, r[0] + 60, r[1] + 60, "click", "1"); rest(a)
    for t in ("dark", "light"):
        theme(a, t); rest(a); click_chat(); bare(t + ", click in the chat", look(a, t + "-chat-click", region)); cycle(a, t + "-chat-f6", "F6", 6)
        to_chat(); ring(t + ", F6 to the chat", look(a, t + "-chat"))
        click_chat(); bare(t + ", click in the chat after F6", look(a, t + "-chat-click-after-f6", region))
        to_chat(); a.js("const i=document.createElement('iframe');i.id='qa-frame';i.style.cssText='position:absolute;left:100px;top:100px;width:200px;height:120px;z-index:99999;background:#888';document.querySelector(arguments[0]).append(i)", region); time.sleep(.4)
        go(a, *middle(a, "#qa-frame"), "click", "1"); rest(a); m = look(a, t + "-chat-iframe", region); check(t + ", click in an iframe after F6: the ring leaves the chat", a.js("return document.activeElement.id") == "qa-frame" and max(m["painted"].values()) < .2 and a.js("return getComputedStyle(document.querySelector(arguments[0])).outlineStyle", region) == "none", brief(m)); a.js("document.getElementById('qa-frame').remove()")
        to_chat(); a.js("document.activeElement.blur()"); time.sleep(.3); m = look(a, t + "-chat-blur", region); check(t + ", focus lost: the ring leaves the chat", max(m["painted"].values()) < .2 and a.js("return getComputedStyle(document.querySelector(arguments[0])).outlineStyle", region) == "none", brief(m))
        overlay(a, t, "chat", region)
    text = open(a.out + "/app.log", errors="replace").read(); check("no panic in the app log (chat)", "panicked" not in text); a.kill()


def compositing():
    """The terminal ring on the X11 screen, with the compositing of WebKitGTK left on as in a normal start."""
    lib.GFX = {"LIBGL_ALWAYS_SOFTWARE": "1"}
    try:
        a = App("compositing").fresh(); terminal_setup(a); click_terminal(a); f6_to(a, DIFF); f6_to(a, ".xterm"); time.sleep(.5); m = a.js(TARGET); png = a.out + "/screen-terminal.png"
        sh("import", "-window", str(int(window(a), 16)), png); m["painted"] = painted(png, m); say("DIAGNOSIS compositing on, X11 screen, terminal:", json.dumps(brief(m))); f6_to(a, DIFF); m = a.js(TARGET); png = a.out + "/screen-diff.png"
        sh("import", "-window", str(int(window(a), 16)), png); m["painted"] = painted(png, m); say("DIAGNOSIS compositing on, X11 screen, DIFF:", json.dumps(brief(m))); a.kill()
    except Exception: say("NOTE the compositing run did not finish", traceback.format_exc())
    finally: sweep()


install(lib.DEFAULT); run(terminal); run(chat); compositing(); finish(CONTROL)
