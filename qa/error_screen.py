"""Repeats "Run in a new worktree" with new text in the composer, and reads the render error when the app shows its error screen.

The app is the v1.13.0 tag. Its only change writes the error of the boundary into a hidden element."""
import json, os, shutil, sys, time, traceback
import lib, early_stop as es, refused_send as rs
from lib import KEY, OUT, install, say, sweep
from early_stop import CLI, RETURN, ROWS, guard, tok, x11

ROUNDS = int(os.environ.get("QA_ROUNDS", "10")); FOUND = []


def failed(h):
    return h.js("return document.querySelector('#qa-render-error')?.textContent ?? null")


def look(h, label):
    """True when the error screen is there. The app then gets a reload with its own Retry button."""
    a = h.a; raw = failed(h)
    if not raw: return False
    a.shot("error-screen"); e = json.loads(raw); e["after"] = label; FOUND.append(e)
    say("ERROR SCREEN after", label); say(e["message"]); say(e["stack"]); say(e["componentStack"])
    drafts = a.db("select id,title,draft from conversations order by rowid desc limit 4"); say("drafts", drafts)
    b = a.find("//button[normalize-space()='Retry']")
    if b: a.at(b[0]); time.sleep(8)
    e["retry_opens_the_app"] = not failed(h) and bool(h.js("return !!document.querySelector('.project-tree-root')")); a.shot("after-retry"); say("Retry opens the app:", e["retry_opens_the_app"])
    if not e["retry_opens_the_app"] or not h.js("return typeof q==='object'"): a.kill(); h.start(); time.sleep(4)
    return True


install(lib.DEFAULT); h = None; status = 0
try:
    h = es.profile(); a = h.a; w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None
    h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
    rs.TITLE[0] = a.db("select title from conversations where title like '%hello%' limit 1")[0][0]
    for n in range(ROUNDS):
        for kind, typed in (("new", "no new text"), ("ongoing", "text after the refusal")):
            label = "round %d, %s, %s" % (n + 1, kind, typed); say("=====", label); rs.allow(a)
            guard(h, rs.worktree, kind, typed); look(h, label)
except Exception:
    status = 1; say("ERROR", traceback.format_exc())
    if h: look(h, "driver error")
if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
sweep(); json.dump({"found": FOUND, "rows": ROWS}, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str)
for r in ROWS: say("  %-4s %-62s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], "; ".join(r["problems"])))
say("ERROR SCREENS", CLI, len(FOUND), "in", ROUNDS, "rounds"); [say("  ", e["after"], "|", e["message"][:300]) for e in FOUND]
sys.exit(1 if FOUND else status)
