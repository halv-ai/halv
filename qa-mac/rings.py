#!/usr/bin/env python3
"""Independent check of the focus ring in the real app on macOS. Input: real pointer and key events. Output: pixels of the screen."""
import base
from base import *
from px import frac, whole, none
from PIL import Image
F6 = 97; COLORS = {"light": (168, 72, 47), "dark": (220, 114, 87)}; TOL = 60
WIDTH = float(cmd("osascript", "-l", "JavaScript", "-e", "ObjC.import('AppKit'); $.NSScreen.mainScreen.frame.size.width")[1])
KINDS = (("DIFF", "diff-rail-edge-button"), ("Task routing", "task-board-edge-button"), ("terminal or chat region", "conversation-mode-stack"), ("composer region", "composer"), ("tab", "workspace-tab"), ("sidebar row", "project-tree-row"), ("sidebar button", None))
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
    for kind, n, b, foc in boxes(t): res.append(dict(kind=kind, name=n, box=b, focused=foc, px=frac(img, b, COLORS[theme], TOL, before, k)))
    log("LOOK", label, json.dumps([r for r in res if r["focused"] or max(r["px"].values()) > 10], ensure_ascii=False)); return img, res
def click_terminal():
    r = next((r for r in tree() if "terminal-stage" in r["cls"].split() and r["w"] > 100), None) or next(r for r in tree() if "conversation-mode-stack" in r["cls"].split())
    front(); qax("click", r["x"] + r["w"] * .5, r["y"] + r["h"] * .6); time.sleep(.6)
def rest(): w = window(); qax("move", w[0] + w[2] * .5, w[1] + w[3] - 60); time.sleep(.5)
def ringed(res): return [(r["kind"], r["name"]) for r in res if whole(r["px"])]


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
    snap(label + "-after"); press("AXButton", "^(Close diff rail|Close task routing)", 2); time.sleep(.8)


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
        # F6 until the chat has the ring, then a click in the frame.
        for i in range(8):
            key(F6); time.sleep(.4); _, res = look("%s-chat-to-%d" % (theme, i), theme, before)
            if any(k == "terminal or chat region" for k, _ in ringed(res)): break
        r = find("*", "^QA443 preview$"); check(theme + ": the preview is on the screen", bool(r), r and [r["x"], r["y"]]); front(); qax("click", r["x"] + 5, r["y"] + r["h"] / 2); time.sleep(.8); rest(); _, res = look(theme + "-chat-frame-click", theme, before)
        check(theme + ": a click in the HTML preview leaves no ring on the chat", not any(k == "terminal or chat region" for k, _ in ringed(res)), [(r["kind"], r["px"]) for r in res if r["kind"] == "terminal or chat region"])
    section(theme + " chat", go)


try:
    put(DMG); profile(); d = H + "/alpha/README.md"; start(); onboard(); term = terminal(); routes(); time.sleep(5); t = snap("start"); info("classes", sorted({c for r in t for c in r["cls"].split()})[:400])
    check("Task routing and DIFF are collapsed on the screen", all(any(x in r["cls"].split() for r in t) for x in ("diff-rail-edge-button", "task-board-edge-button")), titles(t))
    for th in ("light", "dark"): set_theme(th); terminal_part(th)
    open_item("Text conversation"); send("QA443-HTML show a preview"); wait(lambda: db("select 1 from messages where role='assistant'"), 90, "answer"); time.sleep(5); snap("chat")
    for th in ("dark", "light"): set_theme(th); chat_part(th)
    alive("the end"); quit_()
except Exception as e:
    traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
c = crashes(); check("no crash report of Halv", not c, c); sweep()
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)
