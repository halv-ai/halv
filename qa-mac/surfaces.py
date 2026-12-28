#!/usr/bin/env python3
"""PR 461 in the real app on macOS: terminal, remapped terminal shortcuts, composer, app menu, find bar, project tree. Real keys and pointer. The before build is the control."""
import signal
from base import *
from PIL import Image
CONTROL = os.environ.get("QA_CONTROL") == "1"
D, FK, J, K, Y, TAB, F10, LEFT, LB, RB = 2, 3, 38, 40, 16, 48, 109, 123, 33, 30
PREFS = DATA + "/preferences.json"


def chord_(mods, code, times=1, t=.9): front(); qax("chord", mods, code, times) if mods else qax("key", code); time.sleep(t)
def section(name, fn):
    log("=====", name)
    try: fn()
    except Exception as e: traceback.print_exc(); check(name + ": finished", False, str(e)); snap("error"); recover()
def recover():
    for _ in range(2): key(ESC); time.sleep(.5)
def on(): return next((titles([r])[0] for r in tabs() if r["value"] == "1"), None)
def inputs(): return sorted((round(r["x"]), round(r["y"])) for r in tree() if r["role"] == "AXTextArea" and "Terminal input" in names(r) and r["w"] >= 0 and r["x"] > 0)
def click_input(i=0):
    x, y = inputs()[i]; front(); qax("click", x + 30, y + 40); time.sleep(.6)
def shell(line, t=1.2): qax("text", line); key(RETURN); time.sleep(t)
def data(f): p = H + "/" + f; return open(p, "rb").read() if os.path.exists(p) else None
def ink():
    """The share of pixels in the terminal that are not background."""
    snap("ink"); f = sorted(glob.glob(O + "/*-ink.png"))[-1]; im = Image.open(f).convert("L"); w = next(r for r in tree() if r["role"] == "AXWindow" and r["w"] > 300); k = im.size[0] / float(qax("screen")[1].split()[0])
    c = im.crop([round(v * k) for v in (w["x"] + w["w"] * .3, w["y"] + w["h"] * .3, w["x"] + w["w"] * .9, w["y"] + w["h"] * .85)]); h = c.histogram(); top = h.index(max(h)); return round(sum(n for i, n in enumerate(h) if abs(i - top) > 25) / (c.size[0] * c.size[1]), 4)
def fill_screen(): shell("clear; for i in {1..60}; do echo \"line $i ########################################################################\"; done", 1.5); return ink()
def palette(): return "Command palette" in text() or bool(find("AXTextField", "^(Command|Search commands)", None) and find("*", "^Command palette", None))
def pick(i): pointer("click", tabs()[i], .3); time.sleep(1.5)
def plan(): return next((names(r)[0] for r in tree() if any(n.startswith("Workflow and access") for n in names(r))), "default")
def value(): return (box() or {}).get("value")
def focus():
    try: return json.loads(qax("focus", pid())[1].splitlines()[-1])
    except (ValueError, IndexError): return {}
def here(): f = focus(); return [f.get("role"), f.get("title") or f.get("desc"), f.get("cls")]


def item1():
    t1 = terminal(); snap("1-terminal"); click_input(); shutil.copy(Q + "/raw.py", H + "/raw.py"); shell("%s ~/raw.py ~/bytes" % sys.executable, 2)
    check("1 terminal: the raw reader runs in the first pane", data("bytes") == b"", data("bytes")); a = inputs(); check("1 terminal: one pane to start", len(a) == 1, a)
    chord_("cmd", D, t=4); b = inputs(); snap("1-cmd-d"); check("1 terminal: Cmd+D splits, the panes are side by side", len(b) == 2 and b[1][0] - b[0][0] > 150 and abs(b[1][1] - b[0][1]) < 60, b)
    shell("echo ok > ~/pane2"); check("1 terminal: the new pane has the focus and a shell", data("pane2") == b"ok\n", here())
    chord_("cmd,shift", D, t=4); c = inputs(); snap("1-cmd-shift-d"); new = [p for p in c if p not in b]; check("1 terminal: Cmd+Shift+D splits, one pane above the other", len(c) == 3 and any(abs(p[0] - q[0]) < 60 and abs(p[1] - q[1]) > 100 for p in c for q in c), {"panes": c, "new": new})
    shell("echo ok > ~/pane3"); check("1 terminal: the third pane has the focus and a shell", data("pane3") == b"ok\n", here())
    check("1 terminal: the program in the first pane got no byte from Cmd+D and Cmd+Shift+D", data("bytes") == b"", data("bytes"))
    click_input(0); chord_("ctrl", D); check("1 terminal: Ctrl+D reaches the program as 0x04", data("bytes") == b"\x04", data("bytes")); check("1 terminal: Ctrl+D splits nothing", len(inputs()) == 3, inputs())
    chord_("shift", TAB); check("1 terminal: Shift+Tab reaches the program as ESC [ Z", data("bytes") == b"\x04\x1b[Z", data("bytes")); qax("text", "q"); time.sleep(.8)
    shell("cat > ~/cat.txt; echo end > ~/cat-ended"); shell("line", .6); chord_("ctrl", D); check("1 terminal: Ctrl+D ends cat at the shell", data("cat-ended") == b"end\n" and data("cat.txt") == b"line\n", [data("cat-ended"), data("cat.txt")]); snap("1-ctrl-d")
    t2 = terminal(); click_input(); check("1 terminal: a second terminal tab is open", on() == t2, [titles(), on()])
    chord_("cmd,shift", LB, t=1.5); p = on(); snap("1-previous-tab"); chord_("cmd,shift", RB, t=1.5); n = on(); snap("1-next-tab"); check("1 terminal: Cmd+Shift+[ shows the previous tab and Cmd+Shift+] the next", [p, n] == [t1, t2], [p, n])
    chord_("ctrl", TAB, t=1.5); p = on(); snap("1-recent-tab"); chord_("ctrl", TAB, t=1.5); n = on(); check("1 terminal: Ctrl+Tab goes to the recent tab and back", [p, n] == [t1, t2], [p, n])
    click_input(); full = fill_screen(); chord_("cmd", K); left = ink(); check("1 terminal: Cmd+K clears the terminal and opens no palette", full > .02 and left < full / 5 and not palette(), {"ink before": full, "ink after": left, "palette": palette()})
    shell("echo ok > ~/after-clear"); check("1 terminal: the shell works after the clear", data("after-clear") == b"ok\n")


def item2():
    panel("Clear the visible integrated terminal buffer"); snap("2-panel"); record("^⌘K$", K, "cmd,shift", "^⌘⇧K$"); snap("2-clear-recorded"); search("Show the next tab of the workspace"); record("^⌘⇧\\]$", J, "cmd,shift", "^⌘⇧J$"); search("Open a shell in a new tab"); record("^⌘T$", Y, "cmd,alt", "^⌘⌥Y$"); save("2-saved"); leave_panel()
    info("2 remap: saved", json.load(open(PREFS)).get("keyboardShortcuts")); t = titles(); terms = [i for i, x in enumerate(t) if x.startswith("Terminal")]; info("2 remap: tabs", t)
    pick(terms[-1]); click_input(); full = fill_screen(); chord_("cmd", K, t=1.5); was = palette(); snap("2-old-cmd-k"); info("2 remap: the old Cmd+K opens the command palette, as outside a terminal", was)
    if was: key(ESC); time.sleep(1)
    left = ink(); check("2 remap: the old Cmd+K does not clear the terminal", left > full * .7, {"before": full, "after": left}); click_input(); chord_("cmd,shift", K); left = ink(); check("2 remap: the new Cmd+Shift+K clears the terminal", left < full / 5 and not palette(), {"before": full, "after": left})
    a, b = t[terms[0]], t[terms[-1]]; pick(terms[0]); click_input(); chord_("cmd,shift", RB, t=1.5); old = on(); snap("2-old-next"); check("2 remap: the old Cmd+Shift+] does not go to the next terminal tab", old != b, {"from": a, "now": old}); pick(terms[0]); click_input(); chord_("cmd,shift", J, t=1.5); new = on(); snap("2-new-next"); check("2 remap: the new Cmd+Shift+J goes to the next tab", new == b, {"from": a, "now": new})
    click_input(); n = titles(); chord_("cmd", 17, t=3); check("2 remap: the old Cmd+T opens no terminal tab", titles() == n, titles()); chord_("cmd,alt", Y, t=4); m = titles(); snap("2-new-terminal"); check("2 remap: the new Cmd+Option+Y opens a terminal tab", len(m) == len(n) + 1, m)
    b0 = len(inputs()); chord_("cmd", D, t=4); check("2 remap: Cmd+D still splits", len(inputs()) == b0 + 1, inputs())


def item3():
    pick(0); pointer("click", wait(box, 15, "composer")); qax("text", "a note"); time.sleep(.5); base = plan()
    for n in (1, 2):
        chord_("shift", TAB); a = plan(); snap("3-plan-on-%d" % n); f = focused(); chord_("shift", TAB); b = plan(); snap("3-plan-off-%d" % n); check("3 composer: Shift+Tab turns Plan mode on, then off, %d" % n, base == "default" and "Plan" in a and b == base, [base, a, b]); check("3 composer: the focus and the text stay, %d" % n, value() == "a note" and "Message" in (f or []) and "Message" in (focused() or []), [value(), focused()])
    key(KA, "cmd"); qax("text", "ab"); key(LEFT); qax("text", "X"); time.sleep(.5); check("3 composer: the arrow moves the caret", value() == "aXb", value())
    key(124); key(RETURN, "shift"); qax("text", "c"); time.sleep(.5); check("3 composer: Shift+Enter gives a new line", value() == "aXb\nc", value())
    key(ESC); time.sleep(.5); check("3 composer: Escape keeps the text and the mode", value() == "aXb\nc" and plan() == "default", [value(), plan(), focused()])
    pointer("click", box()); chord_("shift", TAB); on_ = plan(); key(KA, "cmd"); qax("text", "plan this"); time.sleep(.5); snap("3-plan-before-send"); n = len(cli()); key(RETURN); wait(lambda: "plan this" in cli()[n:], 60, "prompt at the CLI"); time.sleep(4); snap("3-plan-sent")
    argv = [l for l in cli().splitlines() if "argv=" in l and "stream-json" in l][-1]; m = re.search(r'"--permission-mode", "([^"]+)"', argv); check("3 composer: Enter sends, and the CLI starts in plan mode", "Plan" in on_ and bool(m) and m[1] == "plan", [on_, m and m[0]])
    pointer("click", box()); chord_("shift", TAB); check("3 composer: Shift+Tab turns Plan mode off after the send", plan() == "default", plan())


def item4():
    check("4 menu: Settings… shows Cmd+Comma", chord(item()) == (",", 0), chord(item())); menu_photo("4-menu-default"); pointer("click", box()); s = shoot(); snap("4-settings"); check("4 menu: Cmd+Comma opens Settings one time", s == [False, True], s); close_settings()
    panel(); record("^⌘,$", 1, "cmd,shift", "^⌘⇧S$"); save("4-saved"); leave_panel(); check("4 menu: the item shows Cmd+Shift+S", chord(item()) == ("S", 1), chord(item())); menu_photo("4-menu-cmd-shift-s")
    pointer("click", box()); s = shoot(1, "cmd,shift"); snap("4-settings-new"); check("4 menu: Cmd+Shift+S opens Settings one time", s == [False, True], s); close_settings(); s = shoot(); check("4 menu: the old Cmd+Comma does nothing", s == [False], s); close_settings()
    i = next(i for i, x in enumerate(titles()) if x.startswith("Terminal")); pick(i); click_input(); s = shoot(1, "cmd,shift"); check("4 menu: Cmd+Shift+S opens Settings one time from a terminal", s == [False, True], s); close_settings(); pick(0); quit_()
    p = json.load(open(PREFS)); p["keyboardShortcuts"] = {"application.settings": "shift+comma"}; json.dump(p, open(PREFS, "w")); start("saved shift+comma"); check("4 menu: the file still has shift+comma", json.load(open(PREFS))["keyboardShortcuts"] == {"application.settings": "shift+comma"})
    check("4 menu: with shift+comma saved, the item has no key", bool(item()) and not item()["char"], item()); menu_photo("4-menu-shift-comma"); choose(); check("4 menu: the item without a key opens Settings", settings_open()); close_settings()
    pick(0); pointer("click", box()); info("4 menu: with shift+comma saved, Cmd+Comma in the composer", shoot()); close_settings(); info("4 menu: with shift+comma saved, Shift+Comma in the composer", shoot(COMMA, "shift")); snap("4-shift-comma"); close_settings(); quit_()
    p = json.load(open(PREFS)); p["keyboardShortcuts"] = {}; json.dump(p, open(PREFS, "w")); start("defaults"); check("4 menu: with no saved shortcut the item shows Cmd+Comma again", chord(item()) == (",", 0), chord(item())); pick(0)


def item5():
    n = len(db("select 1 from messages where role='assistant'"))
    while n < 3: send("question %d" % n); n += 1; wait(lambda: len(db("select 1 from messages where role='assistant'")) >= n, 60, "answer"); time.sleep(2.5)
    def state():
        t = tree(); f = next((r for r in t if "Find in task" in names(r) and r["role"] == "AXTextField"), None)
        return f and {"count": next((r["value"] or r["title"] for r in t if re.match(r"^\d+/\d+$", r["value"] or r["title"])), None), "focus": f["focused"], "value": f["value"]}
    pointer("click", box()); chord_("cmd", FK); qax("text", "fixture answer"); time.sleep(1); s = state(); snap("5-find"); total = len(db("select 1 from messages where role='assistant'")); check("5 find: Cmd+F opens the bar with the results", s and s["count"] == "1/%d" % total and total >= 3, [s, total])
    def hit(mods, code=RETURN): chord_(mods, code); s = state(); snap("5-find-" + (mods or "plain").replace(",", "-") + "-enter"); return s and s["count"]
    c = [hit("shift"), hit("shift")]; check("5 find: Shift+Enter goes back one result, two times", c == ["%d/%d" % (total, total), "%d/%d" % (total - 1, total)], c); c = hit(""); check("5 find: Enter goes to the next result", c == "%d/%d" % (total, total), c); hit("shift")
    for m in ("ctrl", "alt", "cmd"):
        b = state(); s = hit(m + ",shift"); check("5 find: Shift+Enter with %s does nothing" % m, b and s == b["count"], [b, s]); b = state(); s = hit(m); info("5 find: Enter with %s, no Shift" % m, [b and b["count"], s])
    key(ESC); time.sleep(1); check("5 find: Escape closes the bar", state() is None, state())


def item6():
    def menu(): return [names(r)[0] for r in tree() if "tree-menu-item" in r["cls"].split() and names(r)]
    def focus_row():
        pointer("click", box()); log("axfocus", qax("axfocus", pid(), "project-tree-item")); time.sleep(.5); f = focus()
        for _ in range(8):
            if "project-tree" in " ".join(f.get("up", [])): break
            key(97); time.sleep(.4); f = focus()
        return [f.get("role"), (f.get("title") or f.get("desc") or "")[:60], f.get("cls")]
    f = focus_row(); snap("6-row"); chord_("shift", F10, t=1.2); m = menu(); snap("6-shift-f10"); check("6 tree: Shift+F10 opens the row menu", "project-tree-item" in (f[2] or "") and len(m) > 0, [f, m]); key(ESC); time.sleep(.8); check("6 tree: Escape closes the menu", menu() == [], menu())
    for x in ("ctrl", "alt", "cmd"):
        f = focus_row(); chord_(x + ",shift", F10, t=1.2); m = menu(); snap("6-%s-shift-f10" % x); check("6 tree: Shift+F10 with %s opens no menu" % x, "project-tree-item" in (f[2] or "") and m == [], [f, m])
        if m: key(ESC); time.sleep(.8)
    f = focus_row(); chord_("shift", F10, t=1.2); m = menu(); check("6 tree: Shift+F10 opens the menu again at the end", len(m) > 0, [f, m]); key(ESC)


def main():
    os.makedirs(O, exist_ok=True); film = sp.Popen(["screencapture", "-v", "-x", O + "/screen.mov"], stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        put(DMG); world()
        for name, fn in (("1 terminal", item1), ("2 remap", item2), ("3 composer", item3), ("4 menu", item4), ("5 find", item5), ("6 tree", item6)): section(name, fn)
        alive("the end"); quit_()
    except Exception as e: traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    film.send_signal(signal.SIGINT)
    try: film.wait(60)
    except sp.TimeoutExpired: film.kill()
    log("video", os.path.exists(O + "/screen.mov") and os.path.getsize(O + "/screen.mov")); c = crashes(); check("no crash report of Halv", not c, c); sweep()
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
    print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
    print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad)), "(control build)" if CONTROL else ""); sys.exit(1 if bad and not CONTROL else 0)


if __name__ == "__main__": main()
