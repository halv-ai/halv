"""Click and clear terminal banners of the real app on Linux (PR 430 and PR 434)."""
import base64
from common import *

SUITE = os.environ["SUITE"]; CONTROL = lib.DEFAULT != "head"
A, B = "Revisão ação", "Tradução já"
ASK = "Confirmação: posso executar a migração às 15h?"
NEW = "//button[@aria-label='New tab' or @aria-label='Nova aba']"
sh = lambda *c: subprocess.run(c, capture_output=True, text=True).stdout


# --- D-Bus log
FROM = 0  # A new server counts its banners from 1 again, so the log before it does not count.


def bus():
    """The banners and the signals in the log of dbus-monitor."""
    msgs, cur = [], None
    with open(OUT + "/dbus.log", encoding="utf-8", errors="replace") as f:
        for line in f.read()[FROM:].splitlines():
            if re.match(r"(method call|method return|signal|error) ", line):
                cur = {"head": line, "args": []}; msgs.append(cur)
            elif cur and re.match(r"   \S", line): cur["args"].append(line.strip())
    get = lambda m, k: (re.search(r"[ ;]%s=([^ ;]+)" % k, m["head"]) or [None, None])[1]
    text = lambda s: s[s.index('"') + 1:s.rindex('"')]
    calls, banners, signals = {}, {}, []
    for m in msgs:
        h = m["head"]; member = get(m, "member")
        if h.startswith("method call") and member == "Notify" and len(m["args"]) >= 5:
            calls[(get(m, "sender"), get(m, "serial"))] = {"app": text(m["args"][0]), "title": text(m["args"][3]), "body": text(m["args"][4])}
        elif h.startswith("method return"):
            c = calls.get((get(m, "destination"), get(m, "reply_serial")))
            if c and m["args"]: c["id"] = int(m["args"][0].split()[1]); banners[c["id"]] = c
        elif h.startswith("signal") and member in ("ActionInvoked", "NotificationClosed", "ActivationToken"):
            signals.append((member, int(m["args"][0].split()[1])))
    return banners, signals


def pending():
    b, s = bus(); closed = {i for m, i in s if m == "NotificationClosed"}; return sorted(i for i in b if i not in closed)
def clicked(i): return ("ActionInvoked", i) in bus()[1]
def cleared(i): return ("NotificationClosed", i) in bus()[1] and not clicked(i)


# --- the person at the banner
def click(i):
    if SUITE != "dunst": act("click:%d" % i)
    elif pending().index(i): mouse(i, 1)  # dunst 1.5.0 ignores a dunstctl action for a position above 0.
    else: sh("dunstctl", "action")
    time.sleep(.3); check("the server reports the click on banner %d" % i, clicked(i))
def tidy():
    for i in pending(): clear(i)  # dunst 1.5.0 keeps a banner on the screen after its click.
def clear(i):
    if SUITE != "dunst": return act("clear:%d" % i)
    assert pending()[0] == i, "dunstctl closes the first banner only"; sh("dunstctl", "close"); time.sleep(.5)
def act(steps): sh("gdbus", "call", "--session", "--dest", "org.freedesktop.Notifications", "--object-path", "/org/freedesktop/Notifications", "--method", "qa.Control.Act", steps)


def mouse(i, button):
    """A real X11 press on the row of the banner in the dunst window."""
    w = sh("xdotool", "search", "--onlyvisible", "--class", "Dunst").split()[-1]
    g = dict(l.split("=") for l in sh("xdotool", "getwindowgeometry", "--shell", w).split()); rows = pending(); h = int(g["HEIGHT"]) / len(rows)
    sh("xdotool", "mousemove", str(int(g["X"]) + 120), str(round(int(g["Y"]) + h * (rows.index(i) + .5)))); time.sleep(.3); sh("xdotool", "click", str(button)); time.sleep(.3)
    sh("xdotool", "mousemove", "20", "880")


# --- the app
def windows(a): return [l.split()[0] for l in sh("wmctrl", "-lp").splitlines() if int(l.split()[2]) in a.pids()]
def minimized(w): return "Iconic" in sh("xprop", "-id", w, "WM_STATE")
def front(a):
    w = sh("xdotool", "getactivewindow").strip(); return bool(w) and any(int(x, 16) == int(w) for x in windows(a)) and not minimized(w)


def state(a):
    s = a.js("""const id=e=>e?.closest?.('[data-terminal-session-id]')?.dataset.terminalSessionId??null;
      const seen=[...document.querySelectorAll('.terminal-pane[data-terminal-session-id]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'&&id(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))===e.dataset.terminalSessionId});
      const t=document.querySelector('.workspace-tab[data-active=true] .workspace-tab-title')??document.querySelector('.workspace-tab[data-active=true]');
      return {tab:t?.textContent.trim()??null,panes:seen.map(e=>e.dataset.terminalSessionId),focus:id(document.activeElement)}""")
    s["window"] = "none" if not windows(a) else "front" if front(a) else "minimized" if minimized(windows(a)[0]) else "behind"; return s


def hide(a):
    for w in windows(a): sh("wmctrl", "-i", "-c", w)
    a.until(lambda: not windows(a), 10, "hidden window"); time.sleep(1)


class Pane:
    def __init__(self, a, n, name, sid): self.a, self.n, self.name, self.sid = a, n, name, sid

    def send(self, state, msg=None, kind=None):
        p = "%s/.qa/pane-%d/cmd" % (self.a.home, self.n); t = "\033]7501;state=%s" % state + (":kind=" + kind if kind else "") + ":app=antigravity"
        if msg: t += ":msg=" + base64.b64encode(msg.encode()).decode()
        with open(p + ".tmp", "w") as f: f.write(t + "\007")
        os.rename(p + ".tmp", p); time.sleep(.6)

    def banner(self, finish=False):
        """One turn that ends or that asks for an approval. Returns the new banner."""
        old = set(bus()[0]); self.send("working")
        if finish: self.send("done")
        else: self.send("blocked", ASK, "permission")
        new = self.a.until(lambda: [b for i, b in bus()[0].items() if i not in old], 12, "banner of " + self.name)
        time.sleep(.5); return new[0]

    def select(self):
        self.a.click("//*[@role='tab'][@aria-label='%s']" % self.name); self.a.until(lambda: state(self.a)["tab"] == self.name, 8, "tab " + self.name); time.sleep(.5)


def opened(name, a, pane, quiet=False):
    """The window is in front, and only the pane of the banner shows and has the focus."""
    want = {"tab": pane.name, "panes": [pane.sid], "focus": pane.sid, "window": "front"}; end = time.time() + 8
    while time.time() < end and state(a) != want: time.sleep(.2)
    time.sleep(1); s = state(a); return s == want if quiet else check(name, s == want, {"got": s, "want": want})


def still_hidden(name, a, before):
    time.sleep(4); s = state(a); check(name, s["window"] == "none" and s["tab"] == before["tab"], s)


MENU = "//summary[@aria-label='Workspace and application menu']"


def settings_open(a):
    """Settings is on the page, and its middle is not under something else."""
    return a.js("""const d=document.querySelector('[role=dialog][aria-labelledby=settings-title]');if(!d)return false;
      const r=d.getBoundingClientRect();return r.width>300&&r.height>300&&d.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))""")


def top(a):
    """The window of the app is above all other windows."""
    ids = re.findall(r"0x[0-9a-f]+", sh("xprop", "-root", "_NET_CLIENT_LIST_STACKING")); return bool(ids) and int(ids[-1], 16) in [int(w, 16) for w in windows(a)]


def settings_case(a, label, place, active, target):
    """Settings is open, then the user clicks the banner of target. Ctrl+, stays with the shell in a terminal, so the menu opens Settings."""
    name = "Settings open, " + label; file = "6-settings-" + re.sub(r"\W+", "-", label); cover = None
    tidy(); active.select(); a.click(MENU); a.click("//details//button[normalize-space(.)='Configurações' or normalize-space(.)='Settings']")
    a.until(lambda: settings_open(a), 8, "Settings"); time.sleep(.7); s = state(a)
    check(name + ": Settings shows and covers the pane", settings_open(a) and s["panes"] == [] and s["window"] == "front", s); a.shot(file + "-a-open"); a.xshot(file + "-a-open")
    if place == "none": hide(a)
    elif place == "minimized": sh("xdotool", "windowminimize", windows(a)[0]); time.sleep(1.5)
    else:
        cover = subprocess.Popen(["xev", "-geometry", "800x480+560+380", "-name", "Another app"], stdout=subprocess.DEVNULL); time.sleep(1); sh("wmctrl", "-a", "Another app")
        a.until(lambda: not front(a), 8, "another window in front"); time.sleep(.7)
    try:
        b = target.banner(); a.xshot(file + "-b-banner"); time.sleep(1); s = state(a)
        check(name + ": Settings is still open and the window is %s right before the click" % (place if place != "none" else "hidden"), bool(a.js("return !!document.querySelector('[role=dialog][aria-labelledby=settings-title]')")) and s["window"] == place, s)
        check(name + ": the banner names its tab", target.name in b["body"], b["body"]); click(b["id"])
        opened(name + ": the click brings the window forward on the pane of the banner", a, target); check(name + ": Settings is closed after the click", not a.js("return !!document.querySelector('[role=dialog]')"))
        check(name + ": the window is above the others", top(a)); a.shot(file + "-c-after"); a.xshot(file + "-c-after")
        a.press(["q"], ["a"]); time.sleep(.5); s = state(a); check(name + ": the pane keeps the focus after typing", s["focus"] == target.sid, s)
    finally:
        if cover: cover.kill(); cover.wait()
        if settings_open(a): a.press([ESC]); time.sleep(1)


def new_server():
    """The notification server stops with its banners on the screen, and a new one starts."""
    global FROM
    sh("pkill", "-x", "dunst"); time.sleep(1.5)
    with open(OUT + "/dbus.log", encoding="utf-8", errors="replace") as f: FROM = len(f.read())
    subprocess.Popen(["dunst", "-conf", lib.QA + "/dunstrc"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(2)
    say("server processes", sh("pgrep", "-x", "dunst").split())


def setup(name):
    a = App(name).fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    a.start(); time.sleep(5); a.flags(**{"halv.language": "pt-BR"})
    a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    say("version", a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"))
    strip = lambda: a.js("return [...document.querySelectorAll('.workspace-tab')].map(x=>(x.querySelector('.workspace-tab-title')||x).textContent.trim())")
    panes = []
    for n, title in ((1, A), (2, B)):
        if n == 1:
            if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
            a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
        else: a.click(NEW); a.click("//*[@role='menuitem'][contains(.,'Antigravity')]")
        a.until(lambda: len(strip()) == n and os.path.isdir("%s/.qa/pane-%d" % (a.home, n)), 40, "tab %d" % n); time.sleep(3)
        a.js("const o={bubbles:true,cancelable:true,detail:2};document.querySelector('.workspace-tab[data-active=true]').dispatchEvent(new MouseEvent('dblclick',o))")
        a.until(lambda: a.find("//input[@data-tab-rename-input]"), 5, "rename field"); a.press([CTRL, "a"]); a.keys("//input[@data-tab-rename-input]", title); a.press([ENTER]); time.sleep(1.5)
        s = a.until(lambda: (lambda s: s if len(s["panes"]) == 1 and s["tab"] == title else None)(state(a)), 10, "pane %d" % n); panes.append(Pane(a, n, title, s["panes"][0]))
    say("tabs", strip(), [p.sid for p in panes]); a.shot("two-panes")
    check("the two tabs have different panes", panes[0].sid != panes[1].sid); return (a, *panes)


def done(a):
    log = a.data + "/logs/notifications.log"
    if os.path.exists(log): shutil.copy(log, a.out)
    text = open(a.out + "/app.log", errors="replace").read(); bad = [l for l in text.splitlines() if "panicked" in l or "agent status:" in l]
    check("no panic and no banner error in the app log", not bad, bad[:5]); a.kill()


def dunst():
    a, one, two = setup("dunst")
    # 1. The text and one click, with the window hidden and the other tab active.
    before = state(a); hide(a); b = one.banner(); a.xshot("1a-hidden-with-banner")
    check("approval banner: title and body with accents", (b["title"], b["body"]) == ("Antigravity aguarda sua aprovação", A + " · " + ASK), b)
    still_hidden("the banner alone opens nothing", a, before); click(b["id"]); opened("hidden window: a click opens the pane of the banner", a, one); a.xshot("1b-after-click")
    # 2. A finished turn, with a real mouse press.
    hide(a); b = two.banner(finish=True); check("finished banner: title and body", (b["title"], b["body"]) == ("Antigravity terminou", B), b); a.xshot("2a-finished-banner")
    mouse(b["id"], 1); check("the mouse press reached this banner", clicked(b["id"]), bus()[1][-3:]); opened("hidden window: a mouse press opens the pane", a, two); a.xshot("2b-after-mouse")
    # 3. Two banners. First the newer one, then the older one; then the other order.
    for label, active, first, last in (("newer first", one, two, one), ("older first", two, one, two)):
        tidy(); active.select(); hide(a); x = one.banner(); y = two.banner(); ids = {one: x["id"], two: y["id"]}; a.xshot("3-%s-a-two-banners" % label.replace(" ", "-"))
        check("two banners (%s): each one names its tab" % label, x["body"].startswith(A) and y["body"].startswith(B), [x["body"], y["body"]])
        mouse(ids[first], 1) if label == "older first" else click(ids[first]); opened("two banners (%s): the first click opens only its pane" % label, a, first); a.xshot("3-%s-b-first-click" % label.replace(" ", "-"))
        check("two banners (%s): the other banner stays, without a click" % label, ids[last] in pending() and not clicked(ids[last]), pending())
        time.sleep(3); check("two banners (%s): the window stays on that pane" % label, state(a)["tab"] == first.name, state(a))
        hide(a); click(ids[last]); opened("two banners (%s): the second click opens its own pane" % label, a, last); a.xshot("3-%s-c-second-click" % label.replace(" ", "-"))
    # 4. Clear without a click, then a new banner. dunst with its command, then with a right press.
    for how in ("command", "mouse"):
        tidy(); two.select(); before = state(a); hide(a); b = one.banner(); clear(b["id"]) if how == "command" else mouse(b["id"], 3)
        time.sleep(1); check("clear (%s): dunst reports it closed, not clicked" % how, cleared(b["id"]), bus()[1][-3:]); still_hidden("clear (%s): nothing opens" % how, a, before); a.xshot("4-%s-a-cleared" % how)
        b = one.banner(); click(b["id"]); opened("clear (%s): the next banner still answers its click" % how, a, one); a.xshot("4-%s-b-next-click" % how)
    # 5. Clear one of two banners, then click the other.
    tidy(); one.select(); hide(a); x = one.banner(); y = two.banner(); clear(x["id"]); time.sleep(2); check("clear one of two: nothing opens", not windows(a)); click(y["id"]); opened("clear one of two: the other one opens its pane", a, two)
    # 6. Other places of the window: minimized, and on the Settings screen.
    tidy(); one.select(); w = windows(a)[0]; sh("xdotool", "windowminimize", w); time.sleep(1.5); check("the window is minimized", minimized(w)); b = two.banner(); click(b["id"]); opened("minimized window: the click opens the pane", a, two)
    settings_case(a, "hidden window", "none", one, two)
    settings_case(a, "hidden window, banner of the tab under Settings", "none", one, one)
    settings_case(a, "window behind another app", "behind", two, one)
    settings_case(a, "minimized window", "minimized", one, two)
    # 7. PR 434: the server stops with 16 banners on the screen, which is all the places that wait for a click.
    tidy(); one.select(); hide(a)
    for r in range(16): (one, two)[r % 2].banner()
    check("16 banners wait for a click", len(pending()) == 16, len(pending())); a.xshot("7-a-sixteen-banners"); before = state(a); new_server(); still_hidden("the server stops: nothing opens", a, before)
    b = two.banner(); a.xshot("7-b-new-server"); click(b["id"]); opened("after a new server, a click opens the pane of the banner", a, two); a.xshot("7-c-after-click")
    done(a)


def gnome():
    a, one, two = setup("gnome"); good = 0; rounds = 16
    for r in range(rounds):
        p = (one, two)[r % 2]; hide(a); b = p.banner(); click(b["id"]); ok = opened("", a, p, quiet=True); good += ok
        if not ok:
            say("round", r + 1, "failed", state(a))
            if not windows(a): a.ajs("await window.__TAURI_INTERNALS__.invoke('plugin:window|show',{label:'main'})"); time.sleep(1)
            p.select()
    check("GNOME signal order: %d of %d clicks open the right pane" % (rounds, rounds), good == rounds, good)
    # More cleared banners than the 16 places that wait for a click.
    before = state(a); hide(a)
    for r in range(20): clear((one, two)[r % 2].banner()["id"])
    still_hidden("20 cleared banners open nothing", a, before); target = one if before["tab"] == B else two; b = target.banner(); click(b["id"]); opened("after 20 cleared banners, a click opens the right pane", a, target)
    # A clear and a click of two banners in one burst.
    hide(a); x = one.banner(); y = two.banner(); act("clear:%d click:%d" % (x["id"], y["id"])); opened("clear one and click the other in one burst: only the clicked pane opens", a, two)
    hide(a); x = one.banner(); y = two.banner(); act("clear:%d click:%d" % (y["id"], x["id"])); opened("the same burst for the other pane", a, one); a.xshot("gnome-end")
    done(a)


if __name__ == "__main__": install(lib.DEFAULT); run({"dunst": dunst, "gnome": gnome}[SUITE]); finish(CONTROL)
