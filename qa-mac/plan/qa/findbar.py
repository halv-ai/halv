"""Recheck of the find bar of PR #461 in the real Linux app. Real X11 keys (xdotool). The build before the fix is the control."""
from surfaces_lib import *

MODS = ["alt", "ctrl", "super", "alt+shift", "ctrl+shift", "super+shift", "ctrl+alt", "ctrl+alt+shift"]
PALETTE = VIS + "return [...document.querySelectorAll('[role=dialog]')].filter(vis).some(e=>/Command palette/.test((e.getAttribute('aria-label')||'')+e.innerText)||document.getElementById(e.getAttribute('aria-labelledby'))?.innerText==='Command palette')"


def bar(a): return a.js(FIND)
def count(a): return (bar(a) or {}).get("count")
def hit(a, key, label=None):
    x("key", key, wait=.8); s = bar(a); a.shot(label or key.replace("+", "-")); log(a, key); return s and s["count"]
def open_bar(a, q="fixture answer"):
    if bar(a): x("key", "Escape")
    box(a); x("key", "ctrl+f", wait=1); x("key", "ctrl+a"); x("type", "--delay", "30", q); time.sleep(.6); return bar(a)
def second(a):
    for _ in range(4):
        if count(a) == "2/3": break
        x("key", "Return", wait=.6)
    a.js(LOG); return count(a)


def find():
    a = cases.make("find", [], "a note"); a.start(); cases.ready(a)
    for i, w in enumerate(("one", "two", "three")): a.keys(BOX, "question \u3042 " + w + ENTER); a.until(lambda: a.db("select count(*) from messages where role='assistant'")[0][0] == i + 1 and not cases.ui(a)["running"], 60, "answer"); time.sleep(1.5)
    window(); time.sleep(.5); a.js(LOG)
    s = open_bar(a); a.shot("open"); check("1 Ctrl+F opens the bar with 3 results", s and s["count"] == "1/3" and s["focus"], s)
    c = [hit(a, "Return"), hit(a, "Return")]; check("1 Enter goes forward, from 2/3 to 3/3", c == ["2/3", "3/3"], c)
    c = [hit(a, "shift+Return"), hit(a, "shift+Return")]; check("1 Shift+Enter goes back, from 3/3 to 2/3 to 1/3", c == ["2/3", "1/3"], c)
    c = [hit(a, "KP_Enter"), hit(a, "shift+KP_Enter")]; check("1 the Enter of the number pad goes forward, and back with Shift", c == ["2/3", "1/3"], c)
    for key, label in (("Return", "Enter"), ("KP_Enter", "number pad Enter")):
        for m in MODS if key == "Return" else [m for m in MODS if "super" not in m][:4]:
            b = second(a); c = hit(a, m + "+" + key); s = bar(a); name = "2 %s with %s: the result does not change" % (label, m); ok = b == c == "2/3" and s["value"] == "fixture answer" and not a.js(PALETTE)
            # WebKitGTK does not give Super to the page, the same on main. The key log shows it.
            if "super" in m: say("INFO", name, ok, json.dumps([b, c]))
            else: check(name, ok, [b, c, s])
            second(a); f, r = hit(a, "Return", "after-forward"), hit(a, "shift+Return", "after-back"); check("2 after %s with %s, Enter and Shift+Enter still move" % (label, m), [f, r] == ["3/3", "2/3"], [f, r])
    x("key", "Escape"); check("4 Escape closes the find bar", bar(a) is None, a.js(FOCUS)); a.shot("closed")
    saved(a); composed(a); a.kill()


def saved(a):
    rec = "//*[@data-shortcut-recorder='application.command_menu']"
    box(a); x("key", "ctrl+shift+slash", wait=1.5)
    if not a.find(rec): a.js("[...document.querySelectorAll('button')].find(b=>/^Commands$/.test(b.getAttribute('aria-label')||b.innerText.trim()))?.click()"); time.sleep(1); x("type", "keyboard shortcuts"); time.sleep(1); x("key", "Return", wait=1.5)
    a.shot("panel"); a.click(rec + "[self::button] | " + rec + "//button"); time.sleep(.6); x("key", "ctrl+Return", wait=.8); t = a.js("return document.querySelector('[data-shortcut-recorder=\"application.command_menu\"]')?.innerText"); a.shot("recorded"); check("3 the recorder takes Ctrl+Enter for the command menu", "Ctrl+Enter" in str(t), t)
    a.click("//button[normalize-space(.)='Save shortcuts']"); time.sleep(1.5); a.shot("saved"); a.click("//button[@aria-label='Close keyboard shortcuts']"); time.sleep(1)
    open_bar(a); b = second(a); a.shot("before-ctrl-enter"); x("key", "ctrl+Return", wait=1.5); p = a.js(PALETTE); a.shot("palette"); log(a, "ctrl+Return"); check("3 Ctrl+Enter, saved for the command menu, opens it with the focus in the find bar", b == "2/3" and p, [b, p, a.js(FOCUS)])
    x("key", "Escape", wait=1); s = bar(a); a.shot("palette-closed"); check("3 the find bar is still on 2/3 after the command menu closes", not a.js(PALETTE) and s and s["count"] == "2/3", s)
    if s and not s["focus"]: open_bar(a)
    b = second(a); c = hit(a, "ctrl+shift+Return"); check("3 Ctrl+Shift+Enter still does nothing", b == c == "2/3" and not a.js(PALETTE), [b, c])


def composed(a):
    """GTK's own Unicode input: Ctrl+Shift+U, the code, then Enter confirms the character."""
    a.js("if(!window.__comp){window.__comp=[];for(const t of ['compositionstart','compositionupdate','compositionend'])window.addEventListener(t,e=>window.__comp.push([t,e.data]),true)}")
    open_bar(a); x("key", "ctrl+a"); x("key", "BackSpace"); a.js(LOG); x("key", "ctrl+shift+u"); x("type", "--delay", "80", "3042"); time.sleep(.6); s = bar(a); c0 = a.js("return window.__comp.splice(0)"); a.shot("composing"); a.xshot("composing"); log(a, "composing"); say("INFO 5 while composing", json.dumps([s, c0], ensure_ascii=False))
    if not any(e[0] == "compositionstart" for e in c0): say("GAP 5 no composition started on this runner"); return
    x("key", "Return", wait=1); s = bar(a); c1 = a.js("return window.__comp.splice(0)"); a.shot("confirmed"); log(a, "confirm")
    if not s or s["value"] != "\u3042": say("GAP 5 Enter did not confirm the character", json.dumps([s, c1], ensure_ascii=False)); return
    check("5 Enter that confirms composed text does not move", s["count"].startswith("1/") and s["count"] != "1/1", [s, c1]); n = hit(a, "Return", "after-confirm"); check("5 the next Enter moves", n and n.startswith("2/"), n)


install(lib.DEFAULT); cases.template()
run(find)
finish(lib.DEFAULT == "before")
