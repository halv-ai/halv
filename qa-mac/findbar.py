#!/usr/bin/env python3
"""Recheck of the find bar of PR 461 in the real app on macOS. Real key events. The build before the fix is the control."""
from surfaces import *
KPENTER, QUERY = 76, "fixture answer"
MODS = ["alt", "ctrl", "cmd", "alt,shift", "ctrl,shift", "cmd,shift", "ctrl,alt", "ctrl,cmd", "alt,cmd", "ctrl,alt,shift,cmd"]


def bar():
    t = tree(); f = next((r for r in t if "Find in task" in names(r) and r["role"] == "AXTextField"), None)
    return f and {"count": next((r["value"] or r["title"] for r in t if re.match(r"^\d+/\d+$", r["value"] or r["title"])), None), "focus": bool(f["focused"]), "value": f["value"]}
def count(): return (bar() or {}).get("count")
def hit(mods, code=RETURN): chord_(mods, code); return count()
def open_bar(q=QUERY):
    if bar(): key(ESC); time.sleep(.8)
    pointer("click", box()); chord_("cmd", FK); key(KA, "cmd"); qax("text", q); time.sleep(1); return bar()
def second():
    """The second of the three results, by plain Enter from any result."""
    for _ in range(4):
        if count() == "2/3": return "2/3"
        hit("")
    return count()


def conversation():
    n = lambda: len(db("select 1 from messages where role='assistant'"))
    for w in ("\u3042 one", "\u3042 two"): k = n(); send("question " + w); wait(lambda: n() > k, 60, "answer"); time.sleep(2.5)
    info("the messages", db("select role,content from messages order by rowid"))


def item1():
    s = open_bar(); snap("1-open"); check("1 the bar opens with 3 results", s and s["count"] == "1/3" and s["focus"], s)
    a = hit(""); snap("1-second"); b = hit(""); snap("1-enter"); check("1 Enter goes forward, from 2/3 to 3/3", [a, b] == ["2/3", "3/3"], [a, b])
    a = hit("shift"); b = hit("shift"); snap("1-shift-enter"); check("1 Shift+Enter goes back, from 3/3 to 2/3 to 1/3", [a, b] == ["2/3", "1/3"], [a, b])
    a = hit("", KPENTER); b = hit("shift", KPENTER); check("1 the Enter of the number pad goes forward, and back with Shift", [a, b] == ["2/3", "1/3"], [a, b])


def item2():
    if not bar(): open_bar()
    for code, label in ((RETURN, "Enter"), (KPENTER, "number pad Enter")):
        for m in MODS if code == RETURN else MODS[:6]:
            b = second(); a = hit(m, code); s = bar(); snap("2-%s-%s" % (label.replace(" ", "-"), m.replace(",", "-")))
            check("2 %s with %s: the result does not change" % (label, m), b == a == "2/3" and s["value"] == QUERY and not palette(), [b, a, s])
            # The bar still has the keyboard: the key before was not lost in a menu or another window.
            f, r = hit(""), hit("shift"); check("2 after %s with %s, Enter and Shift+Enter still move" % (label, m), [f, r] == ["3/3", "2/3"] or a != "2/3", [f, r])
            if not (bar() or {}).get("focus"): key(ESC); open_bar()


def item3():
    b = second(); key(ESC); time.sleep(.8)
    panel("Open the command palette"); snap("3-panel"); record("^⌘K$", RETURN, "cmd", "^⌘.*(Enter|↩|⏎|Return)"); save("3-saved"); leave_panel(); info("3 the saved shortcut", json.load(open(PREFS)).get("keyboardShortcuts"))
    open_bar(); second(); snap("3-find"); chord_("cmd", RETURN, t=1.5); p = palette(); snap("3-palette"); check("3 Cmd+Enter, saved for the command menu, opens it with the focus in the find bar", p, focused())
    key(ESC); time.sleep(1); s = bar(); snap("3-palette-closed"); check("3 the find bar is still on 2/3 after the command menu closes", not palette() and s and s["count"] == "2/3", s)
    if s and not s["focus"]: open_bar(); second()
    b, a = second(), hit("cmd,shift"); check("3 Cmd+Shift+Enter still does nothing", b == a == "2/3" and not palette(), [b, a])


def item4():
    if not bar(): open_bar()
    second(); key(ESC); time.sleep(1); snap("4-closed"); check("4 Escape closes the find bar", bar() is None, [bar(), focused()]); s = open_bar(); check("4 the bar opens again", s and s["count"] == "1/3", s)


def item5():
    """The Japanese input source: the key A gives a marked あ, and Enter confirms it."""
    c, out = cmd(BIN + "/ime", "com.apple.inputmethod.Kotoeri.RomajiTyping.Japanese"); info("5 the input source", [c, out])
    if c: info("5 GAP: the runner has no Japanese input source", out); return
    pointer("click", next(r for r in tree() if "Find in task" in names(r))); key(KA, "cmd"); key(51); time.sleep(2); key(KA); time.sleep(1.5); s = bar(); snap("5-composing"); marked = cmd(BIN + "/ime")[1]
    if not s or s["value"] != "\u3042": info("5 GAP: the key A gave no composed text", [s, marked]); cmd(BIN + "/ime", "com.apple.keylayout.ABC"); return
    a = hit(""); s2 = bar(); snap("5-confirmed"); b = hit(""); s3 = bar(); snap("5-next"); info("5 while composing, after the first Enter, after the second Enter", [s, s2, s3])
    check("5 Enter that confirms composed text does not move", s["count"] == a and s2["value"] == "\u3042", [s, s2]); check("5 the next Enter moves", b != a and s3["value"] == "\u3042", [a, b]); cmd(BIN + "/ime", "com.apple.keylayout.ABC")


def main():
    os.makedirs(O, exist_ok=True)
    try:
        put(DMG); world()
        for name, fn in (("0 conversation", conversation), ("1 Enter", item1), ("2 modifiers", item2), ("3 saved shortcut", item3), ("4 Escape", item4), ("5 composition", item5)): section(name, fn)
        alive("the end"); quit_()
    except Exception as e: traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    c = crashes(); check("no crash report of Halv", not c, c); sweep()
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
    print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
    print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad)), "(control build)" if CONTROL else ""); sys.exit(1 if bad and not CONTROL else 0)


if __name__ == "__main__": main()
