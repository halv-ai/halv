"""The collapsed diff rail of the real app on Linux: label, click, keyboard, themes and window sizes (PR 437)."""
from common import *

CONTROL = lib.DEFAULT == "before"
BUTTON = "//button[contains(@class,'diff-rail-edge-button')]"
CLOSE = "//button[@aria-label='Close diff rail']"
MENU = "//summary[@aria-label='Workspace and application menu']"
THEMES = {"dark": "escuro", "light": "claro"}
SIZES = ((1200, 800), (900, 640), (1600, 940))
sh = lambda *c: subprocess.run(c, capture_output=True, text=True).stdout
MEASURE = """const b=document.querySelector('.diff-rail-edge-button');if(!b)return null;
  const box=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom}};
  const leaf=[...b.querySelectorAll('span')].filter(e=>!e.children.length),icon=leaf.find(e=>e.textContent==='◧'),label=leaf.find(e=>e.textContent==='DIFF');
  const pane=[...document.querySelectorAll('.terminal-pane')].find(e=>e.getBoundingClientRect().width>0);
  const hit=e=>{const r=e.getBoundingClientRect();return [[r.x+1,r.y+1],[r.right-1,r.y+1],[r.x+1,r.bottom-1],[r.right-1,r.bottom-1]].every(([x,y])=>b.contains(document.elementFromPoint(x,y)))};
  const rail=b.closest('aside'),r=rail.getBoundingClientRect(),i=icon.getBoundingClientRect();
  return {window:[innerWidth,innerHeight],theme:document.documentElement.dataset.theme,font:getComputedStyle(document.documentElement).fontSize,
    rail:box(rail),button:box(b),icon:box(icon),label:box(label),labelMode:getComputedStyle(label).writingMode,
    pane:pane?box(pane):null,onTop:hit(icon)&&hit(label),besideRailIsPane:!!document.elementFromPoint(r.x-3,i.y+i.height/2)?.closest('.terminal-pane'),
    color:getComputedStyle(b).color,background:getComputedStyle(b).backgroundColor,railBackground:getComputedStyle(rail).backgroundColor}"""
FOCUS = """const e=document.activeElement,s=getComputedStyle(e);return {tag:e.tagName,name:e.getAttribute('aria-label')||e.className?.toString().slice(0,60)||'',
  region:e.closest('[data-pane-region]')?.dataset.paneRegion??null,visible:e.matches(':focus-visible'),outline:[s.outlineStyle,s.outlineWidth,s.outlineColor,s.outlineOffset],shadow:s.boxShadow}"""


def window(a): return [l.split()[0] for l in sh("wmctrl", "-lp").splitlines() if int(l.split()[2]) in a.pids()][0]
def real(a, *keys): sh("xdotool", "windowactivate", "--sync", str(int(window(a), 16))); [(sh("xdotool", "key", "--clearmodifiers", k), time.sleep(.5)) for k in keys]
def rest(a): sh("xdotool", "mousemove", "20", "1010"); time.sleep(.5)
def is_open(a): return bool(a.js("return !!document.querySelector('aside.diff-rail-open')"))


def crop(a, m, file):
    """The rail with 90 px of the pane beside it, four times larger."""
    src = "%s/%02d-%s.png" % (a.out, a.shots, file); r = m["rail"]; mid = (m["label"]["y"] + m["label"]["bottom"]) / 2
    sh("convert", src, "-crop", "%dx180+%d+%d" % (r["w"] + 90, r["x"] - 90, mid - 90), "+repage", "-filter", "point", "-resize", "400%", "%s/crop-%s.png" % (a.out, file))
    # The ink on the button: its box must not touch the edge of the rail.
    b = m["button"]; w, h = round(b["w"]) - 1, 180
    g = sh("convert", src, "-crop", "%dx%d+%d+%d" % (w, h, round(b["x"]) + 1, mid - 90), "+repage", "-bordercolor", "none", "-fuzz", "12%", "-format", "%@", "info:").strip()
    n = [int(x) for x in re.findall(r"\d+", g)]; return {"w": n[0], "h": n[1], "left": n[2], "top": n[3], "right": w - n[2] - n[0], "area": w}


def label_ok(a, name, file, ink=True):
    m = a.until(lambda: a.js(MEASURE), 10, "collapsed rail"); a.shot(file); r, i, l, p = m["rail"], m["icon"], m["label"], m["pane"]; k = crop(a, m, file); say("measure", name, json.dumps(m, ensure_ascii=False), "ink", k)
    check(name + ": the word is vertical", m["labelMode"] == "vertical-rl" and l["h"] > l["w"], [l["w"], l["h"]])
    check(name + ": the icon and the word are whole inside the rail and the window", all(e["x"] >= r["x"] and e["right"] <= min(r["right"], m["window"][0]) and e["y"] >= r["y"] and e["bottom"] <= min(r["bottom"], m["window"][1]) for e in (i, l)), {"icon": [i["x"], i["right"]], "word": [l["x"], l["right"]], "rail": [r["x"], r["right"]]})
    check(name + ": the icon is above the word and does not touch it", i["bottom"] <= l["y"], [i["bottom"], l["y"]])
    check(name + ": the label is in the middle of the button", abs((l["x"] + l["right"]) / 2 - (m["button"]["x"] + m["button"]["right"]) / 2) <= 1 and abs((i["y"] + l["bottom"]) / 2 - (r["y"] + r["bottom"]) / 2) <= 2, None)
    check(name + ": the pane ends where the rail starts, and nothing covers the label", bool(p) and i["x"] >= p["right"] and abs(p["right"] - r["x"]) < 1 and m["onTop"] and m["besideRailIsPane"], [p and p["right"], r["x"], m["onTop"], m["besideRailIsPane"]])
    if ink: check(name + ": the pixels of the label do not touch the edges of the rail", k["left"] > 2 and k["right"] > 2 and k["h"] > k["w"], k)
    return m


def same(x, y): return all(abs(x[e][k] - y[e][k]) < .6 for e in ("rail", "icon", "label", "pane") for k in ("x", "y", "w", "h"))


def theme(a, t):
    a.click(MENU); a.click("//details//button[normalize-space(.)='Configurações' or normalize-space(.)='Settings']")
    a.until(lambda: a.find("//*[@role='dialog'][@aria-labelledby='settings-title']"), 8, "Settings")
    a.click("//*[@role='dialog']//nav//button[contains(.,'Preferências') or contains(.,'Preferences')]"); time.sleep(.5)
    a.click("//*[@role='dialog']//button[@aria-pressed][normalize-space(.)='%s' or normalize-space(.)='%s']" % (THEMES[t], t)); time.sleep(.7); a.shot("settings-" + t)
    a.press([ESC]); a.until(lambda: not a.find("//*[@role='dialog']"), 8, "Settings closed"); time.sleep(.7)
    check("Settings sets the %s theme" % t, a.js("return document.documentElement.dataset.theme") == t)


def size(a, w, h):
    sh("xdotool", "windowsize", str(int(window(a), 16)), str(w), str(h)); time.sleep(1.5); got = a.js("return [innerWidth,innerHeight]")
    check("the window has the size %dx%d" % (w, h), got == [w, h], got)


def region(a):
    """F6 from the terminal moves the focus from region to region until the rail button has it."""
    a.js("document.querySelector('.terminal-pane textarea')?.focus()"); time.sleep(.4); path = [a.js(FOCUS)]
    for _ in range(8):
        real(a, "F6"); f = a.js(FOCUS); path.append(f)
        if f["region"] == "side": break
    if a.js("return document.activeElement?.className") != "diff-rail-edge-button": real(a, "Tab"); path.append(a.js(FOCUS))
    say("keyboard path", [(f["tag"], f["name"], f["region"]) for f in path]); return path[-1]


def flow(a, t):
    base = a.js(MEASURE)
    # Hover, then a real pointer click.
    a.at(a.find(BUTTON)[0], click=False); time.sleep(.6); label_ok(a, t + ", hover", t + "-hover", ink=False); rest(a)
    a.at(a.find(BUTTON)[0]); a.until(lambda: is_open(a), 8, "open rail"); time.sleep(1.5); rest(a); a.shot(t + "-open")
    o = a.js("""const r=document.querySelector('aside.diff-rail-open').getBoundingClientRect(),p=[...document.querySelectorAll('.terminal-pane')].find(e=>e.getBoundingClientRect().width>0).getBoundingClientRect();
      return {rail:[r.x,r.right],pane:[p.x,p.right],window:innerWidth,edge:!!document.querySelector('.diff-rail-edge-button'),text:document.querySelector('aside.diff-rail-open').innerText.slice(0,400)}""")
    check(t + ": a click opens the diff panel beside the pane, inside the window", not o["edge"] and o["rail"][1] <= o["window"] and o["pane"][1] <= o["rail"][0] + 1 and o["rail"][1] - o["rail"][0] > 200, o)
    check(t + ": the panel shows the changed file", "README.md" in o["text"], o["text"])
    a.at(a.find(CLOSE)[0]); a.until(lambda: not is_open(a), 8, "collapsed rail"); time.sleep(1); rest(a)
    m = label_ok(a, t + ", collapsed again", t + "-collapsed-again"); check(t + ": the label returns to the same place", same(base, m), None)
    # Keyboard.
    for key in ("Return", "space"):
        f = region(a); a.shot("%s-focus-%s" % (t, key)); m = a.js(MEASURE); crop(a, m, "%s-focus-%s" % (t, key))
        check("%s: the keyboard puts the focus on the rail button (%s)" % (t, key), f["name"] == "Open diff rail" and f["visible"], f)
        check("%s: the focus does not move the label (%s)" % (t, key), same(base, m), None)
        real(a, key); time.sleep(1); check("%s: %s opens the diff panel" % (t, key), is_open(a), a.js(FOCUS)); a.shot("%s-open-%s" % (t, key))
        # Close it with the keyboard too: the button of the panel, then the same key.
        a.js("document.querySelector('[aria-label=\"Close diff rail\"]')?.focus()"); real(a, key); time.sleep(1); check("%s: %s on the close button collapses the panel" % (t, key), not is_open(a), a.js(FOCUS))
    rest(a); m = a.js(MEASURE); check(t + ": after the keyboard the label is at the same place", same(base, m), None)


def rail():
    a = App("rail").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    with open(a.home + "/repos/alpha/README.md", "a") as f: f.write("\nA changed line for the diff.\n")
    a.start(); time.sleep(5); a.flags(**{"halv.language": "pt-BR"})
    a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    say("version", a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"), "user agent", a.js("return navigator.userAgent"))
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
    a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); rest(a)
    for t in THEMES:
        theme(a, t); rest(a); first = None
        for w, h in SIZES:
            size(a, w, h); m = label_ok(a, "%s %dx%d" % (t, w, h), "%s-%dx%d" % (t, w, h)); first = first or m
        size(a, *SIZES[0]); check(t + ": back at 1200x800 the label is at the same place", same(first, a.js(MEASURE)), None)
        flow(a, t)
    # The text size of the app.
    before = a.js("return getComputedStyle(document.documentElement).fontSize"); a.js("document.activeElement?.blur()"); real(a, "ctrl+plus", "ctrl+plus", "ctrl+plus"); time.sleep(1); after = a.js("return getComputedStyle(document.documentElement).fontSize")
    check("the app text is larger", float(after[:-2]) > float(before[:-2]), [before, after]); label_ok(a, "larger text", "larger-text"); real(a, "ctrl+minus", "ctrl+minus", "ctrl+minus")
    # A new start of the app keeps the collapsed rail.
    a.quit(); a.start(); time.sleep(7); rest(a); a.shot("after-restart")
    if a.js(MEASURE): label_ok(a, "after a restart", "after-restart-rail")
    else: say("NOTE the start screen has no rail")
    text = open(a.out + "/app.log", errors="replace").read(); bad = [l for l in text.splitlines() if "panicked" in l]
    check("no panic in the app log", not bad, bad[:5]); a.kill()


if __name__ == "__main__": install(lib.DEFAULT); run(rail); finish(CONTROL)
