"""The focus ring after a click in the terminal and F6, in the real app on Linux (both builds)."""
from rail import *

STATE = """const e=document.activeElement,d=e.matches('.project-tree-item')?e.querySelector(':scope > .project-tree-row'):e,s=getComputedStyle(d),r=d.getBoundingClientRect(),o=parseFloat(s.outlineOffset)+parseFloat(s.outlineWidth);
  return {tag:e.tagName,name:e.getAttribute('aria-label')||(e.innerText||'').slice(0,30).replace(/\\n/g,' ')||e.className?.toString().slice(0,40)||'',key:e.getAttribute('data-tree-key'),
  region:e.closest('[data-pane-region]')?.dataset.paneRegion??null,visible:e.matches(':focus-visible'),ring:s.outlineStyle==='solid'&&parseFloat(s.outlineWidth)>0,outline:s.outlineStyle+' '+s.outlineWidth+' '+s.outlineOffset,color:s.outlineColor,
  terminal:!!e.closest('.xterm'),regionRing:(t=>!!t&&getComputedStyle(t).outlineStyle==='solid'&&parseFloat(getComputedStyle(t).outlineWidth)>0)(e.closest('[data-pane-region][data-pane-keyboard-focus]')),whole:r.x-o>=0&&r.y-o>=0&&r.right+o<=innerWidth&&r.bottom+o<=innerHeight,marks:document.querySelectorAll('[data-pane-keyboard-focus]').length}"""


def note(a, case, key):
    f = a.js(STATE); say("FOCUS", case, "|", key, "|", f["region"], "|", f["name"], "| focus-visible", f["visible"], "| ring", f["ring"], "| outline", f["outline"], "| terminal region ring", f["regionRing"], "|", json.dumps(f)); return f


def cycle(a, case, key="F6", n=5):
    seen = {}
    for i in range(n):
        real(a, key); f = note(a, case, key); a.shot("%s-%d-%s" % (case, i, f["region"])); seen[f["region"]] = f
        if f["terminal"]: check("%s: the terminal region shows the ring" % case, f["regionRing"], f["name"])
        else: check("%s: the ring shows on %s (%s)" % (case, f["region"], f["name"]), f["ring"], f["outline"])
        if f["name"] == "Open diff rail":
            check(case + ": the ring of the rail button is whole inside the window", f["ring"] and f["whole"], f["outline"])
            m = a.js(MEASURE); src = "%s/%02d-%s-%d-%s.png" % (a.out, a.shots, case, i, f["region"]); r = m["rail"]
            sh("convert", src, "-crop", "%dx%d+%d+%d" % (r["w"] + 60, r["h"], r["x"] - 60, r["y"]), "+repage", "-filter", "point", "-resize", "200%", "%s/rail-%s.png" % (a.out, case))
    check(case + ": F6 reached the rail, the sidebar and the tabs", {"side", "sidebar", "tabs"} <= set(seen), list(seen)); return seen


def go(a, x, y, *press):
    w = str(int(window(a), 16)); g = dict(l.split("=") for l in sh("xdotool", "getwindowgeometry", "--shell", w).split() if "=" in l)
    sh("xdotool", "windowactivate", "--sync", w); sh("xdotool", "mousemove", str(int(int(g["X"]) + x)), str(int(int(g["Y"]) + y)), *press); time.sleep(.6)


def middle(a, css): return a.js("const r=[...document.querySelectorAll(arguments[0])].find(e=>e.getBoundingClientRect().width>0).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]", css)
def terminal_click(a): go(a, *middle(a, ".terminal-pane .xterm"), "click", "1"); f = note(a, "terminal", "click"); check("a click puts the focus in the terminal, with no ring", f["terminal"] and not f["regionRing"], f["name"]); rest(a)


def until_region(a, region):
    for _ in range(6):
        if a.js(STATE)["region"] == region: return
        real(a, "F6")
    raise AssertionError("F6 does not reach " + region)


def rings():
    a = App("rings").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    with open(a.home + "/repos/alpha/README.md", "a") as f: f.write("\nA changed line for the diff.\n")
    a.start(); time.sleep(5); a.flags()
    a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
    a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); size(a, 1200, 800); rest(a)
    say("user agent", a.js("return navigator.userAgent"))
    # 1. A click in the terminal, then F6 and Shift+F6.
    terminal_click(a); cycle(a, "click-f6")
    terminal_click(a); cycle(a, "click-shift-f6", "shift+F6")
    # 1b. An iframe in the marked terminal region takes the focus from the terminal.
    terminal_click(a); real(a, "F6")
    for _ in range(6):
        if a.js(STATE)["terminal"]: break
        real(a, "F6")
    f = note(a, "iframe", "F6"); check("F6 back to the terminal draws the region ring", f["terminal"] and f["regionRing"], f["name"]); a.shot("terminal-ring")
    ring = a.js("const r=document.activeElement.closest('[data-pane-region]'),i=document.createElement('iframe');i.id='qa-frame';r.append(i);i.focus();return [document.activeElement.id,getComputedStyle(r).outlineStyle]")
    check("the region ring goes away when an iframe takes the focus", ring == ["qa-frame", "none"], ring); a.js("document.getElementById('qa-frame').remove()")
    # 2. Arrow keys in the tree after F6.
    terminal_click(a); until_region(a, "sidebar"); one = note(a, "tree", "F6"); real(a, "Down"); two = note(a, "tree", "Down"); a.shot("tree-down")
    check("an arrow key in the tree moves the ring", two["key"] != one["key"] and two["ring"], [one["key"], two["key"], two["outline"]])
    # 3. Tab and Shift+Tab after F6.
    real(a, "Tab"); f = note(a, "tab", "Tab"); check("Tab after F6 shows a ring", f["ring"] or f["terminal"], f["name"])
    real(a, "shift+Tab"); f = note(a, "tab", "shift+Tab"); check("Shift+Tab after F6 shows a ring", f["ring"] or f["terminal"], f["name"])
    # 4. The mouse shows no ring. The rail button is pressed and then released outside, so it stays on the screen.
    for start in ("click", "F6"):
        terminal_click(a)
        if start == "F6": until_region(a, "side"); f = note(a, "mouse", "F6"); check("the rail button has the ring before the mouse press", f["ring"], f["outline"])
        go(a, *middle(a, ".diff-rail-edge-button"), "mousedown", "1"); f = note(a, "mouse", "press on the rail button after " + start); a.shot("mouse-rail-after-" + start)
        check("a mouse press on the rail button after %s shows no ring" % start, not f["ring"] and not f["marks"], f["outline"]); rest(a); sh("xdotool", "mouseup", "1"); time.sleep(.5)
    terminal_click(a); until_region(a, "tabs"); go(a, *middle(a, "[data-pane-region=tabs] [role=tab][aria-selected=true]"), "click", "1"); f = note(a, "mouse", "click on the tab"); a.shot("mouse-tab")
    check("a click on the tab shows no ring", not f["ring"] and not f["marks"], [f["name"], f["outline"]])
    terminal_click(a); until_region(a, "sidebar"); go(a, *middle(a, "[data-pane-region=sidebar] [role=treeitem] > .project-tree-row"), "click", "1"); f = note(a, "mouse", "click on the tree row"); a.shot("mouse-tree")
    check("a click on a tree row shows no ring", not f["ring"] and not f["marks"], [f["name"], f["outline"]])
    # 5. No mouse since the app started.
    a.quit(); a.start(); time.sleep(8); real(a, "F6"); f = note(a, "no-mouse", "F6"); a.shot("no-mouse"); check("without a mouse the ring shows", f["ring"] or f["regionRing"], f["name"])
    text = open(a.out + "/app.log", errors="replace").read(); check("no panic in the app log", "panicked" not in text); a.kill()


install(lib.DEFAULT); run(rings); finish(CONTROL)
