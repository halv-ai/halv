"""Independent check of the focus ring in the real app on Linux. Every ring is measured in the pixels of the screen."""
from rail import *
from px import frac, whole, none

NOW = """const e=document.activeElement,reg=e.closest('[data-pane-region]'),xt=!!e.closest('.xterm');
  const d=xt?reg:e.matches('.project-tree-item')?e.querySelector(':scope > .project-tree-row'):e,r=d.getBoundingClientRect(),s=getComputedStyle(d);
  const id=x=>(x.getAttribute('aria-label')||x.dataset?.paneRegion||(x.innerText||'').slice(0,30)||x.className||x.tagName).toString().replace(/\\n/g,' ');
  const rings=[...document.querySelectorAll('body *')].filter(x=>{if(x.matches('.terminal-pane')||x.closest('.xterm'))return false;const c=getComputedStyle(x);const l=getComputedStyle(x,'::after'),layer=x.matches('[data-pane-region]')&&l.content!=='none'&&l.borderTopStyle==='solid'&&parseFloat(l.borderTopWidth)>0;return (layer||c.outlineStyle==='solid'&&parseFloat(c.outlineWidth)>0)&&x.getBoundingClientRect().width>0}).map(id);
  const v=getComputedStyle(d).getPropertyValue('--focus-ring').trim()||getComputedStyle(d).getPropertyValue('--accent').trim();
  return {active:e.tagName+' '+id(e),region:reg?.dataset.paneRegion??null,sideKind:e.className?.toString().slice(0,40),terminal:xt,box:[r.x,r.y,r.width,r.height],style:s.outlineStyle+' '+s.outlineWidth+' '+s.outlineOffset,
    color:v.split(/[ ,]+/).map(Number),rings,marks:document.querySelectorAll('[data-pane-keyboard-focus]').length,hasFocus:document.hasFocus(),theme:document.documentElement.dataset.theme}"""
BOXES = """return [...document.querySelectorAll('.diff-rail-edge-button,.task-board-edge-button,[data-pane-region=tabs] [role=tab],.project-tree-row,[data-pane-region]')].map(e=>{const r=e.getBoundingClientRect();return [(e.dataset.paneRegion?'region '+e.dataset.paneRegion:e.className.toString().slice(0,40)),[r.x,r.y,r.width,r.height]]}).filter(x=>x[1][2]>0)"""


def pic(a, label): a.shot(label); return "%s/%02d-%s.png" % (a.out, a.shots, label)
def look(a, label):
    f = a.js(NOW); src = pic(a, label); f["px"] = frac(src, f["box"], f["color"], 24); say("LOOK", label, json.dumps(f, ensure_ascii=False)); return f
def clean(a, label, color=None):
    """No ring in the page and no ring in the pixels, for every button, tab, row and region."""
    f = look(a, label); src = "%s/%02d-%s.png" % (a.out, a.shots, label)
    bad = [(n, p) for n, b in a.js(BOXES) for p in [frac(src, b, f["color"], 24)] if whole(p)]
    return check(label + ": no ring anywhere", not f["rings"] and not bad, {"rings": f["rings"], "pixels": bad, "active": f["active"], "marks": f["marks"]})
def go(a, x, y, *press):
    w = str(int(window(a), 16)); g = dict(l.split("=") for l in sh("xdotool", "getwindowgeometry", "--shell", w).split() if "=" in l)
    sh("xdotool", "windowactivate", "--sync", w); sh("xdotool", "mousemove", str(int(int(g["X"]) + x)), str(int(int(g["Y"]) + y)), *press); time.sleep(.6)
def middle(a, css): return a.js("const r=[...document.querySelectorAll(arguments[0])].find(e=>e.getBoundingClientRect().width>0).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]", css)
def term_click(a): go(a, *middle(a, ".terminal-pane .xterm"), "click", "1"); rest(a)
def name(f): return "Task routing" if "task-board" in f["sideKind"] else "DIFF" if "diff-rail" in f["sideKind"] else "terminal" if f["terminal"] else f["region"]


def cycle(a, label, key, want, stops=9):
    seen = {}
    for i in range(stops):
        real(a, key); f = look(a, "%s-%d" % (label, i)); n = name(f)
        if n in seen: break
        seen[n] = f
        check("%s: %s has a whole ring in the pixels" % (label, n), whole(f["px"]), {"percent of each side": f["px"], "style": f["style"], "active": f["active"]})
        check("%s: %s is the only ring" % (label, n), len(f["rings"]) == 1, f["rings"])
    check(label + ": stops", set(want) <= set(seen), list(seen)); return seen
def to(a, want):
    for _ in range(9):
        real(a, "F6"); f = a.js(NOW)
        if name(f) == want: return f
    raise AssertionError("F6 does not reach " + want)


def through(a, label, want, back):
    """The ring is on, and the page still gives the content under the pointer, not the region that owns the layer."""
    back(); to(a, want); f = look(a, label + "-hit")
    hits = a.js("""const e=document.activeElement.closest('[data-pane-region]'),r=e.getBoundingClientRect(),n=x=>x?x.tagName+'.'+x.className.toString().slice(0,40):null;
      return [[.5,.5],[.3,.3],[.5,.9]].map(([x,y])=>{const h=document.elementFromPoint(r.x+r.width*x,r.y+r.height*y);return [n(h),h!==e&&e.contains(h)]})""")
    check(label + ": the ring layer gives the pointer to the content", whole(f["px"]) and all(ok for _, ok in hits), {"px": f["px"], "hits": hits})
def tab_ring(a, t):
    css = "[data-pane-region=tabs] [role=tab][aria-selected=true]"
    for k in ("F6", "shift+F6"):
        a.js("document.querySelector(arguments[0]).focus()", css); term_click(a)
        for _ in range(9):
            real(a, k); f = a.js(NOW)
            if f["region"] == "tabs": break
        f = look(a, "%s-tab-%s" % (t, k.replace("+", "-"))); check("%s, %s: the selected tab has a whole ring" % (t, k), "workspace-tab" in f["sideKind"] and whole(f["px"]), {"active": f["active"], "px": f["px"], "class": f["sideKind"]})


def routes(a):
    c = sqlite3.connect(a.db_path, timeout=20)
    c.execute("""insert or replace into task_routes(id,session_id,conversation_id,title,brief_chars,complexity,complexity_confidence,needs_reasoning,risky,tier,lane,model,reasons_json,worker_lane,status,provider,provider_model,latency_ms,created_at,updated_at)
      select 'qa-'||id,'qa-session',id,'QA routed task',120,'low',0.9,0.1,0.1,'standard','codex','qa-model','[]','auto','routed','qa','qa-model',12,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now') from conversations""")
    c.commit(); say("task_routes", c.execute("select id,conversation_id,status from task_routes").fetchall()); c.close()


def away_and_back(a, label):
    """Another window takes the focus, then the app window gets it back."""
    z = subprocess.Popen(["zenity", "--info", "--text=QA window", "--title=QA443"], stderr=subprocess.DEVNULL); time.sleep(2.5); f = look(a, label + "-other-window"); subprocess.run(["import", "-window", "root", "%s/x11-%s.png" % (a.out, label)])
    z.terminate(); time.sleep(1); sh("xdotool", "windowactivate", "--sync", str(int(window(a), 16))); time.sleep(1); g = look(a, label + "-back"); say("NOTE", label, "other window:", f["hasFocus"], f["rings"], f["px"], "back:", g["hasFocus"], g["rings"], g["px"]); return f, g


def terminal_part(a, t):
    term_click(a); clean(a, t + "-term-click")
    cycle(a, t + "-term-F6", "F6", {"DIFF", "Task routing", "sidebar", "tabs", "terminal"})
    term_click(a); clean(a, t + "-term-click-again")
    cycle(a, t + "-term-shiftF6", "shift+F6", {"DIFF", "Task routing", "sidebar", "tabs", "terminal"})
    # The terminal keeps its ring only while it has the focus.
    term_click(a); to(a, "terminal"); a.js("document.activeElement.blur()"); time.sleep(.5); clean(a, t + "-term-blur")
    term_click(a); to(a, "terminal"); term_click(a); clean(a, t + "-term-mouse-after-F6")
    to(a, "terminal"); away_and_back(a, t + "-term")
    # Pressed and held, so the button is still on the screen and has the focus of the mouse.
    for css, n in ((".diff-rail-edge-button", "DIFF"), (".task-board-edge-button", "Task routing"), ("[data-pane-region=tabs] [role=tab]", "tabs"), ("[data-pane-region=sidebar] [role=treeitem] [role=treeitem] > .project-tree-row", "sidebar"), ("[data-launcher-item], [data-pane-region=sidebar] button", "sidebar")):
        for first in ("click", "F6"):
            term_click(a)
            if first == "F6":
                if n not in ("tabs", "sidebar", "DIFF", "Task routing"): continue
                f = to(a, n)
            label = "%s-mouse-%s-%s-after-%s" % (t, n.replace(" ", ""), re.sub(r"\W+", "", css)[-8:], first)
            go(a, *middle(a, css), "mousedown", "1"); clean(a, label); rest(a); sh("xdotool", "mouseup", "1"); time.sleep(.6); a.press([ESC]) if a.find("//*[@role='menu' or @role='dialog']") else None


def new_tab(a, item):
    if not a.find("//*[@data-launcher-item='%s']" % item):
        a.click("//button[@aria-label='New tab'] | //summary[@aria-label='New tab']"); time.sleep(1); a.shot("new-tab-menu")
        a.click("//*[@role='menuitem'][contains(.,'%s')]" % {"text": "Text conversation"}[item])
    else: a.click("//*[@data-launcher-item='%s']" % item)
    time.sleep(2)


def chat_part(a, t):
    go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"); rest(a); f = look(a, t + "-chat-start"); say("NOTE a click in the message box", f["rings"])
    cycle(a, t + "-chat-F6", "F6", {"main", "composer", "sidebar", "tabs"})


def frame_part(a, t):
    """Last, and in one theme: F6 gives the focus back to the element that had it, so later F6 presses go to the frame."""
    go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"); rest(a); fr = "iframe[title='HTML preview']"
    to(a, "main"); f = look(a, t + "-chat-before-frame"); check(t + ": the chat has a whole ring after F6", whole(f["px"]), f["px"])
    go(a, *middle(a, fr), "click", "1"); rest(a); clean(a, t + "-chat-frame-click")
    go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"); rest(a); to(a, "main"); a.js("document.querySelector(\"iframe[title='HTML preview']\").focus()"); time.sleep(.5); clean(a, t + "-chat-frame-script-focus")
    go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"); rest(a); to(a, "main"); a.js("document.activeElement.blur()"); time.sleep(.5); clean(a, t + "-chat-blur")
    go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"); rest(a); to(a, "main"); away_and_back(a, t + "-chat"); go(a, *middle(a, fr), "click", "1"); rest(a); clean(a, t + "-chat-frame-click-after-window")


def rings():
    a = App("ring").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    with open(a.home + "/repos/alpha/README.md", "a") as f: f.write("\nA changed line for the diff.\n")
    a.start(); time.sleep(5); a.flags(**{"halv.feature-flags.v1": json.dumps({"visualReplies": True})}); a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
    a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); size(a, 1200, 800); rest(a); routes(a)
    a.until(lambda: a.find("//button[contains(@class,'task-board-edge-button')]"), 20, "collapsed Task routing"); a.shot("start"); say("user agent", a.js("return navigator.userAgent"), "boxes", a.js(BOXES))
    for t in ("light", "dark"): theme(a, t); terminal_part(a, t); tab_ring(a, t); through(a, t + "-term", "terminal", lambda: term_click(a))
    new_tab(a, "text"); a.click(BOX); a.keys(BOX, "QA443-HTML show a preview"); a.press([ENTER]); a.until(lambda: a.find("//iframe[@title='HTML preview']"), 60, "HTML preview"); time.sleep(4)
    for b in a.find("//*[contains(@class,'header-hint')]//button") or []: a.click("//*[contains(@class,'header-hint')]//button"); break
    for t in ("dark", "light"): go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"); theme(a, t); chat_part(a, t); through(a, t + "-chat", "main", lambda: (go(a, *middle(a, "textarea[aria-label=Message]"), "click", "1"), rest(a)))
    frame_part(a, "light")
    text = open(a.out + "/app.log", errors="replace").read(); check("no panic in the app log", "panicked" not in text); a.kill()


if __name__ == "__main__": install(lib.DEFAULT); run(rings); finish()
