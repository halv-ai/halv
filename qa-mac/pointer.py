#!/usr/bin/env python3
"""PR 449 in the real app on macOS: with the F6 ring on, real pointer events drag, scroll and click. The browser panel too."""
import http.server, threading
import base
from rings import *

PAGE = b"""<!doctype html><title>QA449 page</title><style>body{margin:0;font:24px sans-serif;background:#fff;color:#111}button{position:absolute;left:40%;top:200px;width:20%;height:120px;font-size:28px}</style>
<h1>QA449 local page</h1><button onclick="document.title='QA449 clicked';this.textContent='clicked'">Page button</button>"""
class S(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE)
    def log_message(self, *a): pass
KC, KB, KK = 8, 11, 40


def region(kind):
    c = "bg-surface-sunken" if kind == "browser panel" else "conversation-mode-stack"
    return next(r for r in tree() if c in r["cls"].split() and r["w"] > 200)
def px(kind, theme, label, before=None):
    r = region(kind); snap(label); img = last(); k = Image.open(img).size[0] / WIDTH; return frac(img, [r["x"], r["y"], r["w"], r["h"]], COLORS[theme], TOL, before, k), r
def ring(kind, theme, label):
    """F6 until the region has the ring."""
    for _ in range(9):
        key(F6); time.sleep(.45); r = region(kind); img = "%s/probe.png" % O; cmd("screencapture", "-x", img); f = frac(img, [r["x"], r["y"], r["w"], r["h"]], COLORS[theme], TOL, None, Image.open(img).size[0] / WIDTH)
        if whole(f): break
    f, r = px(kind, theme, label); check(label + ": F6 gives a whole ring", whole(f), f); return r
def copied(): cmd("/bin/sh", "-c", "printf none | pbcopy"); key(KC, "cmd"); time.sleep(.4); return cmd("pbpaste")[1]
def nums(s): return [int(x) for x in re.findall(r"QA449 line (\d+)", s)]
def composer(): pointer("click", wait(box, 20, "composer")); rest()


def terminal(theme):
    def go():
        n = "conversation-mode-stack"; click_terminal(); rest(); ring(n, theme, theme + "-terminal-ring"); front()
        s = next((x for x in tree() if "xterm-screen" in x["cls"].split() and x["w"] > 100), None) or next(x for x in tree() if "terminal-stage" in x["cls"].split() and x["w"] > 100); info("screen of the terminal", [s["x"], s["y"], s["w"], s["h"]])
        y0, y1 = s["y"] + s["h"] * .45, s["y"] + s["h"] * .45 + 80
        def drag(label, hold=900):
            p = sp.Popen([BIN + "/qax", "drag", *("%.1f" % v for v in (s["x"] + 3, y0, s["x"] + s["w"] - 30, y1)), str(hold)]); time.sleep(1.9); snap(label + "-held"); p.wait(); time.sleep(.4); f, _ = px(n, theme, label); check(label + ": the ring is gone after the press", not whole(f), f); return copied()
        a = drag(theme + "-terminal-drag"); na = nums(a); check(theme + ": a drag with the ring on selects whole lines in order", len(na) >= 5 and na == list(range(na[0], na[-1] + 1)) and a.count("of the history of the terminal") >= len(na) - 1, a)
        click_terminal(); rest(); ring(n, theme, theme + "-terminal-ring-2"); qax("wheel", s["x"] + s["w"] / 2, y0, 3, 12); time.sleep(1); f, _ = px(n, theme, theme + "-terminal-scrolled"); check(theme + ": the ring stays whole while the wheel scrolls the history", whole(f), f)
        b = drag(theme + "-terminal-drag-in-history"); nb = nums(b); check(theme + ": the wheel moved the history, and the drag selects there", len(nb) >= 5 and bool(na) and nb[0] < na[0] - 5 and nb == list(range(nb[0], nb[-1] + 1)), {"before": na, "after": nb})
        rest(); ring(n, theme, theme + "-terminal-ring-over-selection"); check(theme + ": F6 keeps the selection", nums(copied()) == nb)
        click_terminal(); qax("wheel", s["x"] + s["w"] / 2, y0, -5, 60); time.sleep(1); rest()
    section(theme + " terminal pointer", go)


def chat(theme):
    def go():
        n = "conversation-mode-stack"; composer(); r = ring(n, theme, theme + "-chat-ring"); part = lambda: [(int(m[1]), x) for x in tree() if x["role"] == "AXStaticText" for m in [re.match(r"Part (\d+) of", x["value"])] if m and r["y"] + 60 < x["y"] < r["y"] + r["h"] - 90]
        p0 = part(); qax("wheel", r["x"] + r["w"] / 2, r["y"] + r["h"] / 2, 5, 12); time.sleep(1.2); f, _ = px(n, theme, theme + "-chat-scrolled"); p1 = part(); check(theme + ": the wheel scrolls the chat with the ring on", bool(p1) and (not p0 or p1[0][0] < p0[0][0]), [[i for i, _ in p0], [i for i, _ in p1]]); check(theme + ": the ring stays whole while the chat scrolls", whole(f), f)
        x = p1[0][1]; qax("drag", x["x"] + 1, x["y"] + 9, x["x"] + 230, x["y"] + 9, 300); time.sleep(.4); f, _ = px(n, theme, theme + "-chat-selected"); check(theme + ": the ring is gone after the drag", not whole(f), f); c = copied(); check(theme + ": the drag selects the text of the answer", len(c) > 12 and x["value"].startswith(c.strip()), c); qax("wheel", r["x"] + r["w"] / 2, r["y"] + r["h"] / 2, -8, 60)
    section(theme + " chat pointer", go)


def panel(): return any("Shared browser" in names(r) for r in tree())
def close_panel():
    r = region("browser panel"); b = [x for x in tree() if x["role"] == "AXButton" and "×" in names(x) and r["y"] <= x["y"] < r["y"] + 120]; pointer("click", max(b, key=lambda x: x["x"])); wait(lambda: not panel(), 10, "chat")
def open_panel():
    composer(); key(KB, "cmd,shift"); wait(panel, 20, "browser panel"); time.sleep(3)
def image(): return next((x for x in tree() if x["role"] == "AXImage" and any("Browser preview of" in n for n in names(x))), None)
def toggle(name):
    b = find("*", "^%s" % name); info(name, [b["role"], b["value"], b["x"], b["y"], b["w"], b["h"]]); pointer("click", b); time.sleep(.5); rest(); b2 = find("*", "^%s" % name); return b["value"], b2["value"]
def browser(theme):
    def go():
        k = "browser panel"; close_panel(); open_panel(); wait(image, 40, "page"); ring(k, theme, theme + "-browser-ring"); v = toggle("Annotate"); f, _ = px(k, theme, theme + "-browser-annotate-on"); check(theme + ": a click on Annotate works with the ring on, and the ring goes away", v[0] != v[1] and not whole(f), {"value": v, "px": f})
        i = image(); front(); qax("click", i["x"] + i["w"] / 2, i["y"] + i["w"] * 260 / 1280); time.sleep(3); snap(theme + "-browser-note"); check(theme + ": a click on the page opens the note", "Page annotation" in text())
        close_panel(); open_panel(); wait(image, 40, "page"); ring(k, theme, theme + "-browser-ring-2"); v = toggle("Browser settings"); snap(theme + "-browser-settings"); check(theme + ": a click on Browser settings works with the ring on", v[0] != v[1], v)
        close_panel(); open_panel(); wait(image, 40, "page"); ring(k, theme, theme + "-browser-ring-3"); key(KK, "cmd"); time.sleep(1.2); t = snap(theme + "-browser-palette"); check(theme + ": the palette opens over the panel", "Command palette" in text(t)); key(ESC); time.sleep(1); f, _ = px(k, theme, theme + "-browser-palette-closed"); info(theme + ": the ring after the palette closes", f)
    section(theme + " browser pointer", go)


try:
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), S); threading.Thread(target=srv.serve_forever, daemon=True).start(); port = srv.server_address[1]
    put(DMG); profile(); start(); onboard(); open_item("Antigravity"); wait(tabs, 40, "tab"); time.sleep(6); press("AXButton", "^Keep going without it$", 2)
    d = H + "/.qa/pane-1"; wait(lambda: os.path.isdir(d), 40, "terminal pane"); f = open(d + "/tmp", "w"); f.write("\r\n" + "".join("QA449 line %04d of the history of the terminal\r\n" % i for i in range(1, 301))); f.close(); os.rename(d + "/tmp", d + "/cmd"); time.sleep(3); snap("history")
    for th in ("light", "dark"): set_theme(th); terminal(th)
    open_item("Text conversation"); send("QA421-LONG answer"); wait(lambda: db("select 1 from messages where role='assistant'"), 90, "answer"); time.sleep(5); press("AXButton", "^(Dismiss|Not now|Got it|Close hint)", 2)
    for th in ("dark", "light"): set_theme(th); chat(th)
    open_panel(); snap("browser-first"); wait(lambda: "Starting dedicated browser" not in text(), 60, "dedicated browser"); b = next(x for x in tree() if x["role"] in ("AXTextField", "AXTextArea") and "Browser address" in names(x)); pointer("click", b); key(KA, "cmd"); qax("text", "http://127.0.0.1:%d/" % port); key(RETURN); wait(image, 60, "page in the panel"); time.sleep(3); snap("browser-page")
    for th in ("light", "dark"): set_theme(th); browser(th)
    alive("the end"); quit_()
except Exception as e:
    traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
c = crashes(); check("no crash report of Halv", not c, c); sweep()
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)
