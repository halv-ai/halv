#!/usr/bin/env python3
"""Independent check of the focus ring in the real app on macOS. Input: real pointer and key events. Output: pixels of the screen."""
import base
from base import *
from px import frac, whole, none
from PIL import Image
F6 = 97; COLORS = {"light": (168, 72, 47), "dark": (220, 114, 87)}; TOL = 60
WIDTH = float(cmd("osascript", "-l", "JavaScript", "-e", "ObjC.import('AppKit'); $.NSScreen.mainScreen.frame.size.width")[1])
KINDS = (("DIFF", "diff-rail-edge-button"), ("Task routing", "task-board-edge-button"), ("terminal or chat region", "conversation-mode-stack"), ("browser panel", "bg-surface-sunken"), ("composer region", "composer"), ("tab", "workspace-tab"), ("sidebar row", "project-tree-row"), ("sidebar button", None))
clean_image = {}


def boxes(t):
    out = []
    for r in t:
        if r["w"] < 8 or r["h"] < 8: continue
        c = r["cls"].split(); k = next((n for n, x in KINDS if x and x in c), None)
        if not k and r["focused"] and r["role"] not in ("AXWindow", "AXWebArea", "AXApplication"): k = "focused " + r["role"]
        if k: out.append((k, (names(r) or [""])[0][:40], [r["x"], r["y"], r["w"], r["h"]], r["focused"]))
    return out
def last(): return sorted(glob.glob(O + "/%02d-*.png" % base.shots))[0]
def look(label, theme, before=None):
    t = snap(label); img = last(); k = Image.open(img).size[0] / WIDTH; res = []
    for kind, n, b, foc in boxes(t):
        # The accessibility tree gives the Task routing button up to 6 px more than its painted width.
        cand = [b] + ([[b[0] + 6, b[1], b[2] - 6, b[3]], [b[0], b[1], b[2] - 6, b[3]], [b[0] + 3, b[1], b[2] - 6, b[3]]] if kind == "Task routing" else [])
        res.append(dict(kind=kind, name=n, box=b, focused=foc, px=max((frac(img, c, COLORS[theme], TOL, before, k) for c in cand), key=lambda p: min(p.values()))))
    log("LOOK", label, json.dumps([r for r in res if r["focused"] or max(r["px"].values()) > 10], ensure_ascii=False)); return img, res
def click_terminal():
    r = next((r for r in tree() if "terminal-stage" in r["cls"].split() and r["w"] > 100), None) or next(r for r in tree() if "conversation-mode-stack" in r["cls"].split())
    front(); qax("click", r["x"] + r["w"] * .5, r["y"] + r["h"] * .6); time.sleep(.6)
def rest(): w = window(); qax("move", w[0] + w[2] * .5, w[1] + w[3] - 60); time.sleep(.5)
def ringed(res): return [(r["kind"], r["name"]) for r in res if whole(r["px"]) and r["name"] != "Terminal input"]  # the box of the text cursor is no ring


def cycle(label, theme, before, mods, stops):
    seen = {}
    for i in range(stops):
        key(F6, mods); time.sleep(.5); img, res = look("%s-%d" % (label, i), theme, before)
        got = ringed(res); best = sorted(res, key=lambda r: -sum(r["px"].values()))[:2]
        log("STOP", label, i, "whole rings:", got, "best:", [(r["kind"], r["name"], r["px"]) for r in best], "focused:", [(r["kind"], r["name"]) for r in res if r["focused"]])
        if got: seen.setdefault(got[0][0], got)
    return seen


def held(kind, theme, before, label):
    r = next((r for r in tree() if dict(KINDS).get(kind) in r["cls"].split() and r["w"] > 4), None)
    if not r: return check(label + ": the element is on the screen", False)
    x, y = r["x"] + r["w"] * (.4 if kind == "tab" else .5), r["y"] + r["h"] / 2; front(); p = sp.Popen([BIN + "/qax", "drag", *("%.1f" % v for v in (x, y, x + 1, y)), "2500"]); time.sleep(2.2)
    base.shots += 1; img = "%s/%02d-%s.png" % (O, base.shots, label); cmd("screencapture", "-x", img); p.wait()
    k = Image.open(img).size[0] / WIDTH; f = frac(img, [r["x"], r["y"], r["w"], r["h"]], COLORS[theme], TOL, before, k); check(label + ": the pressed button shows no ring", not whole(f), f); time.sleep(1.2)
    snap(label + "-after"); press("AXButton", "^(Close diff rail|Collapse task routing)", 2); time.sleep(.8)


def set_theme(theme):
    how = open_settings(); press("AXButton", "^Preferences", 6); time.sleep(1); ok = press("*", "^(?i)%s$" % theme, 6); time.sleep(1); snap("settings-" + theme); key(ESC); time.sleep(1.2)
    if settings_open(): press("AXButton", "^Close( settings)?$", 3)
    img = snap("theme-" + theme) and last(); c = Image.open(img).convert("L"); w = window(); k = c.size[0] / WIDTH; v = c.getpixel((round((w[0] + w[2] * .5) * k), round((w[1] + w[3] * .7) * k)))
    check("the app has the %s theme" % theme, ok and ((v > 128) == (theme == "light")), {"opened with": how, "gray at the middle": v})


def routes():
    c = sqlite3.connect(DB, timeout=20)
    c.execute("""insert or replace into task_routes(id,session_id,conversation_id,title,brief_chars,complexity,complexity_confidence,needs_reasoning,risky,tier,lane,model,reasons_json,worker_lane,status,provider,provider_model,latency_ms,created_at,updated_at)
      select 'qa-'||id,'qa-session',id,'QA routed task',120,'low',0.9,0.1,0.1,'standard','codex','qa-model','[]','auto','routed','qa','qa-model',12,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now') from conversations""")
    c.commit(); info("task_routes", c.execute("select id,status from task_routes").fetchall()); c.close()


def previews():
    """The Labs command that turns the HTML previews on, through the command palette."""
    front(); must("AXButton", "^Commands$"); time.sleep(1); qax("text", "HTML previews"); time.sleep(1.5); snap("palette-previews"); key(RETURN); time.sleep(1.5); snap("previews-on")


def terminal_part(theme):
    def go():
        click_terminal(); rest(); img, res = look(theme + "-term-click", theme); check(theme + ": no whole ring after a click in the terminal", not ringed(res), ringed(res))
        for mods, n in (("", "F6"), ("shift", "ShiftF6")):
            click_terminal(); rest(); before, _ = look("%s-term-before-%s" % (theme, n), theme); seen = cycle("%s-term-%s" % (theme, n), theme, before, mods, 7); info("%s terminal %s: whole rings seen" % (theme, n), seen)
            for k in ("DIFF", "Task routing", "terminal or chat region", "tab"): check("%s, %s after a click in the terminal: whole ring on %s" % (theme, n, k), k in seen, list(seen))
            check("%s, %s after a click in the terminal: whole ring in the sidebar" % (theme, n), any(k.startswith("sidebar") or k.startswith("focused") for k in seen), list(seen))
        for kind in ("DIFF", "Task routing", "tab", "sidebar row"):
            click_terminal(); rest(); before = snap("%s-press-before" % theme) and last(); held(kind, theme, before, "%s-press-%s-after-click" % (theme, kind.replace(" ", "")))
    section(theme + " terminal", go)


def chat_part(theme):
    def go():
        pointer("click", wait(box, 20, "composer")); rest(); before, _ = look(theme + "-chat-before", theme); seen = cycle(theme + "-chat-F6", theme, before, "", 6); info(theme + " chat F6: whole rings", seen)
        check(theme + ": F6 shows a whole ring on the chat", "terminal or chat region" in seen, list(seen))
    section(theme + " chat", go)


def frame_part(theme):
    """Last, and in one theme: F6 gives the focus back to the element that had it, so later F6 presses go to the frame."""
    def go():
        pointer("click", wait(box, 20, "composer")); rest(); before, _ = look(theme + "-frame-before", theme)
        def to_chat(label):
            """F6 until the chat has the focus. True: the four sides of its ring are in the pixels."""
            for i in range(6):
                key(F6); time.sleep(.4); _, res = look("%s-%s-%d" % (theme, label, i), theme, before)
                if any(r["kind"] == "terminal or chat region" and whole(r["px"]) for r in res): return True
            return False
        def chat_px(res): return [r["px"] for r in res if r["kind"] == "terminal or chat region"]
        def frame():
            w = window(); r = next((r for r in tree() if r["role"] == "AXStaticText" and "QA443 preview" in names(r)), None)
            assert r and w[0] < r["x"] and r["x"] + r["w"] < w[0] + w[2] and w[1] < r["y"] < w[1] + w[3], "the preview is not inside the window: %s %s" % (r, w); return r
        check(theme + ": F6 gives the chat a ring before the click in the frame", to_chat("chat-to")); r = frame(); info("the preview", [r["x"], r["y"], r["w"], r["h"]]); front(); qax("click", r["x"] + r["w"] / 2, r["y"] + r["h"] / 2); time.sleep(.8); rest(); _, res = look(theme + "-chat-frame-click", theme, before)
        check(theme + ": a click in the HTML preview leaves no ring on the chat", all(none(p) for p in chat_px(res)), chat_px(res))
        key(F6); time.sleep(.5); _, res = look(theme + "-chat-frame-F6", theme, before); info(theme + ": F6 while the preview has the focus", {"focused": [(r["kind"], r["name"]) for r in res if r["focused"]], "rings": ringed(res)})
        pointer("click", wait(box, 20, "composer")); rest(); info(theme + ": after the click in the preview, F6 gives the chat a ring again", to_chat("chat-again"))
    section(theme + " chat and preview", go)


def main():
    try:
        put(DMG); profile(); open(H + "/alpha/README.md", "a").write("A changed line.\n"); start(); onboard(); open_item("Antigravity"); wait(tabs, 40, "tab"); time.sleep(4); routes(); time.sleep(6); press("AXButton", "^Keep going without it$", 2); t = snap("start"); info("classes", sorted({c for r in t for c in r["cls"].split()})[:400])
        check("Task routing and DIFF are collapsed on the screen", all(any(x in r["cls"].split() for r in t) for x in ("diff-rail-edge-button", "task-board-edge-button")), titles(t))
        for th in ("light", "dark"): set_theme(th); terminal_part(th)
        open_item("Text conversation"); previews(); send("QA443-HTML show a preview"); wait(lambda: db("select 1 from messages where role='assistant'"), 90, "answer"); time.sleep(5); snap("chat"); press("AXButton", "^(Dismiss|Not now|Got it|Close hint)", 2)
        for th in ("dark", "light"): set_theme(th); chat_part(th)
        frame_part("light")
        alive("the end"); quit_()
    except Exception as e:
        traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    c = crashes(); check("no crash report of Halv", not c, c); sweep()
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
    print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
    print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)


if __name__ == "__main__": main()
