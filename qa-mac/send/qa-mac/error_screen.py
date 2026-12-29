#!/usr/bin/env python3
"""error_screen.py <out> <Halv.app>: repeats "Run in a new worktree" after a refused Send and looks for the error screen of the window.
Each cycle has a new profile. It runs the sequence that showed the error screen once, and then the two worktree cases again with new tokens."""
import json, os, re, shutil, time, traceback
import stop as m, refused as r
from stop import H, RETURN, answered, box, check, db, dismiss, events, fill, info, key, log, must, onboard, open_item, pid, places, pointer, press, profile, quit_, seed_conversation, snap, start, text, tree, ui, wait
MINUTES = float(os.environ.get("QA_MINUTES", "70")); EXTRA = int(os.environ.get("QA_EXTRA", "6")); SCREEN = "could not open this window"
FOUND, ROUNDS = [], []


def look(label, late=None):
    """True when the error screen is there. The window then gets a reload with its own Retry button."""
    s = text()
    if SCREEN not in s: return False
    snap("error-screen"); e = dict(after=label, error=[l[6:] for l in s.splitlines() if l.startswith("QAERR ")]); FOUND.append(e); log("ERROR SCREEN after", label)
    for l in e["error"]: log("  ", l)
    keep = lambda: late and dict(places(late)[0], last_drafts=[(t[:40], (d or "")[:60]) for t, d in db("select title,draft from conversations order by rowid desc limit 4")])
    e["new text before Retry"] = keep(); e["pressed"] = press("AXButton", "^Retry$", 5); time.sleep(8); t = snap("after-retry")
    e["Retry opens the app"] = SCREEN not in text(t) and bool(pid()) and len(t) > 30; e["new text after Retry"] = keep(); e["composer after Retry"] = ui()["box"]; log("AFTER RETRY", json.dumps({k: v for k, v in e.items() if k != "error"}, ensure_ascii=False))
    if not e["Retry opens the app"]: quit_(); r.reopened()
    return True


def worktree(cli, new_text, no, label):
    b = "qa3848%sx%03d%d" % (cli[1], no, new_text); s, late = b + "s", b + "np"; text_ = "write the report " + s; row = dict(label=label, error=False, result="GAP"); ROUNDS.append(row)
    if new_text: seed_conversation(b + "wp")
    else: open_item("Text conversation"); wait(box, 20, "composer")
    fill(text_); time.sleep(.8); r.refuse(s, r.BUSY); pointer("click", box()); key(RETURN)
    wait(lambda: r.SHOWN["workspace"] in text(), 15, "refusal of the busy workspace"); time.sleep(3); r.allow(); row["text is back"] = ui()["box"] == text_
    if new_text: fill("later " + late, clear=True); time.sleep(1.5)
    must("AXButton", "^Run in a new worktree$"); end = time.time() + 60
    while time.time() < end and not any(e["ev"] == "completed" for e in events(s)) and SCREEN not in text(): time.sleep(.5)
    time.sleep(6); row["error"] = look(label, late if new_text else None); w, u = places(s); row["ran once"] = w["history"] == w["cli"] == 1; row["result"] = "ERROR" if row["error"] else "ok"
    if not row["error"]:
        if new_text: row["new text"] = places(late)[0]
        fill("", clear=True); time.sleep(1)
    log("ROUND", json.dumps(row, ensure_ascii=False))


def guard(label, fn, *a):
    try: log("=====", label); r.allow(); fn(*a)
    except Exception as e:
        traceback.print_exc(); info("driver: " + label, str(e)); look(label); snap("driver"); log(text()[:1500])
        if not pid(): check(label + ": the app is still running", False); r.reopened()
        try: fill("", clear=True)
        except Exception as x: log(x)
    r.allow(); look("the end of " + label)


def cycle(cli, c):
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); warm = "qa3848%swarmp" % cli[1]; m.send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); snap("warm-up-%d" % c)
    for fn, *a in ((r.typed, "new"), (r.typed, "ongoing"), (r.accepted, "new"), (r.accepted, "ongoing"), (r.queue, "new", "SIGKILL"), (r.queue, "ongoing", "quit")): guard("cycle %d, %s %s" % (c, fn.__name__, a), fn, cli, *a)
    for i in range(EXTRA):
        for new_text in (0, 1):
            label = "cycle %d, round %d, %s" % (c, i + 1, "new text" if new_text else "no new text"); guard(label, worktree, cli, new_text, len(ROUNDS), label)
    check("cycle %d: integrity_check" % c, db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-%d-cli.jsonl" % (m.O, cli, c)); quit_()


def run(cli):
    end = time.time() + 60 * MINUTES; c = 0
    while time.time() < end:
        c += 1
        try: cycle(cli, c)
        except Exception as e: traceback.print_exc(); info("cycle %d did not finish" % c, str(e)); snap("cycle-error"); m.sweep()
        json.dump(dict(found=FOUND, rounds=ROUNDS), open(m.O + "/error-screens.json", "w"), indent=1, ensure_ascii=False)
    for new_text, name in ((0, "no new text"), (1, "new text")):
        rows = [x for x in ROUNDS if x["label"].endswith(", " + name)]; log("SUMMARY %s, %s: %d error screens, %d without one, %d gaps" % (cli, name, *[sum(x["result"] == k for x in rows) for k in ("ERROR", "ok", "GAP")]))
    log("ERROR SCREENS", cli, len(FOUND), "in", c, "cycles"); [log("  ", e["after"], "|", (e["error"] or ["no detail"])[0][:300]) for e in FOUND]; check(cli + ": no error screen", not FOUND, [e["after"] for e in FOUND])


m.main(run)
