"""What WebKitGTK reports for Tab keys in the real app, and the other listeners that read them."""
from common import *
from focus_window import window
import cases

LOG = """if(window.__keys)return window.__keys.splice(0);window.__keys=[];
  for(const t of ['keydown','keyup'])window.addEventListener(t,e=>window.__keys.push([t,e.key,e.code,e.keyCode,e.which,(e.ctrlKey?'ctrl ':'')+(e.shiftKey?'shift':''),e.isTrusted]),true);return []"""
SELECTED = "return [...document.querySelectorAll('.recent-tab-switcher-item')].findIndex(e=>e.getAttribute('aria-selected')==='true')"
STRIP = "return [...document.querySelectorAll('.workspace-tab')].map(x=>x.innerText.trim())"
x = lambda *k: (subprocess.run(["xdotool", *k]), time.sleep(.4))


def report(a):
    a.js(LOG)
    for name, wd, xk in (("Tab", [TAB], "Tab"), ("Shift+Tab", [SHIFT, TAB], "shift+Tab"), ("Ctrl+Tab", [CTRL, TAB], "ctrl+Tab"), ("Ctrl+Shift+Tab", [CTRL, SHIFT, TAB], "ctrl+shift+Tab")):
        a.press(wd); time.sleep(.4); say("KEYS webdriver", name, json.dumps(a.js(LOG)))
        x("key", xk); got = a.js(LOG); say("KEYS x11", name, json.dumps(got))
        if "Shift" in name:
            tab = [e for e in got if e[0] == "keydown" and e[1] != "Shift" and e[1] != "Control"]
            # The fixed switcher takes Ctrl+Shift+Tab before this listener.
            check("x11 %s: the physical key says Tab" % name, (tab or lib.DEFAULT == "head" and "Ctrl" in name) and all(e[2] == "Tab" and e[3] == 9 for e in tab), tab)


def switcher(a):
    a.click("//button[@aria-label='New tab']"); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'New Terminal')]"); time.sleep(5)
    say("tabs", a.js(STRIP)); a.click("(//*[contains(@class,'workspace-tab')][@role='tab'])[1]"); time.sleep(1); window(); time.sleep(.5)
    x("keydown", "ctrl"); x("key", "Tab"); one = a.js(SELECTED); x("key", "shift+Tab"); two = a.js(SELECTED); a.shot("switcher"); say("KEYS", json.dumps(a.js(LOG)))
    x("keyup", "ctrl"); check("Ctrl+Tab selects the previous tab", one == 1, one); check("Shift+Tab moves the switcher back", two == 0, two)


def dialog(a):
    a.press([CTRL, ","]); time.sleep(2)
    first = a.js("""const d=[...document.querySelectorAll('[role=dialog]')].find(e=>e.offsetParent||e.getClientRects().length);if(!d)return null;
      const c=[...d.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]')].filter(e=>!e.disabled&&e.tabIndex>=0&&e.getClientRects().length&&getComputedStyle(e).visibility==='visible');c[0]?.focus();return [c.length,document.activeElement===c[0]]""")
    x("key", "shift+Tab"); after = a.js("const e=document.activeElement;return [!!e.closest('[role=dialog]'),(e.getAttribute('aria-label')||e.innerText||e.tagName).slice(0,40)]"); a.shot("dialog")
    check("Shift+Tab on the first control stays in the dialog", bool(first and after[0]), [first, after]); a.press([ESC]); time.sleep(1)


def keys():
    a = cases.make("keys", [], "QA421-LONG please"); a.start(); cases.ready(a); window(); time.sleep(.5)
    report(a); dialog(a); switcher(a); a.kill()


install(lib.DEFAULT); cases.template(); run(keys); finish(lib.DEFAULT == "old")
