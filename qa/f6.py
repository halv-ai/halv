"""F6 after a click in the HTML preview of a chat reply, in the real app on Linux, with real keys and clicks."""
from ring import *

AFTER = lib.DEFAULT == "after"
FRAME = "iframe[title='HTML preview']"
MESSAGE = "textarea[aria-label=Message]"


def at(a): f = a.js(NOW); return (f["active"].split()[0], f["region"])
def click(a, css): go(a, *middle(a, css), "click", "1"); rest(a); say("CLICK", css, at(a))
def step(a, key, label): real(a, key); time.sleep(.4); f = look(a, label); say("KEY", key, label, at(a)); return f


def back(a, label):
    """From the message box to the chat, and out of the chat both ways."""
    click(a, MESSAGE)
    f = step(a, "shift+F6", label + "-1-to-chat")
    check(label + ": Shift+F6 gives focus to the chat, not to the preview", f["region"] == "main" and not f["active"].startswith("IFRAME"), f["active"])
    check(label + ": the chat has a whole ring", whole(f["px"]), f["px"])
    f = step(a, "F6", label + "-2-next"); check(label + ": the next F6 goes to the message box", at(a) == ("TEXTAREA", "composer"), f["active"])
    click(a, MESSAGE); step(a, "shift+F6", label + "-3-to-chat")
    f = step(a, "shift+F6", label + "-4-previous"); check(label + ": the next Shift+F6 goes to the tabs", f["region"] == "tabs", [f["active"], f["region"]])


def f6():
    a = App("f6").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    a.start(); time.sleep(5); a.flags(**{"halv.feature-flags.v1": json.dumps({"visualReplies": True})}); a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
    a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); size(a, 1200, 800); rest(a)
    new_tab(a, "text"); a.click(BOX); a.keys(BOX, "QA443-HTML show a preview"); a.press([ENTER]); a.until(lambda: a.find("//iframe[@title='HTML preview']"), 60, "HTML preview"); time.sleep(4)
    for b in a.find("//*[contains(@class,'header-hint')]//button") or []: a.click("//*[contains(@class,'header-hint')]//button"); break
    say("user agent", a.js("return navigator.userAgent"), "sandbox", a.js("return document.querySelector(arguments[0]).getAttribute('sandbox')", FRAME))
    a.js("""window.__qa=[];for(const t of ['focusin','blur'])window.addEventListener(t,e=>window.__qa.push(t+':'+(e.target.tagName||'window')+' active='+document.activeElement?.tagName),true)""")

    # The chat gives focus back to the element that last had it.
    a.js("[...document.querySelectorAll('[data-pane-region=main] button')].find(b=>b.textContent==='Visual').focus()"); click(a, MESSAGE)
    f = step(a, "shift+F6", "button"); check("the chat gives focus back to its last button", f["active"].startswith("BUTTON") and f["region"] == "main", f["active"])

    a.js("window.__qa.length=0"); click(a, FRAME); say("EVENTS of a click in the preview", a.js("return window.__qa"))
    f = step(a, "F6", "inside-the-preview"); say("NOTE the first F6 with the focus in the preview", at(a))
    back(a, "after-click")

    # A closed dialog gives focus back to the frame with a script.
    a.js("window.__qa.length=0"); a.js("document.querySelector(arguments[0]).focus()", FRAME); time.sleep(.4); say("EVENTS of a script focus", a.js("return window.__qa"))
    back(a, "after-script-focus")

    # Another window takes focus while the preview has it.
    click(a, FRAME); a.js("window.__qa.length=0"); away_and_back(a, "window"); say("EVENTS of a window switch", a.js("return window.__qa"), at(a))
    back(a, "after-window-switch")

    # Only for the report: does a listener of the app get the keys of the static frame here?
    a.js("window.__inner=[];document.querySelector(arguments[0]).contentDocument.addEventListener('keydown',e=>window.__inner.push(e.key),true)", FRAME)
    click(a, FRAME); real(a, "F6"); time.sleep(.4); say("NOTE a parent listener in the frame got", a.js("return window.__inner"))
    text = open(a.out + "/app.log", errors="replace").read(); check("no panic in the app log", "panicked" not in text); a.kill()


install(lib.DEFAULT); run(f6); finish(control=not AFTER)
