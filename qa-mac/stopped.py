#!/usr/bin/env python3
"""stopped.py <out> <Halv.app>: Stop before the CLI has the prompt (PR #492) on macOS, in the app built from the tested commit.
It uses the driver of stop.py. Stop is before the prompt because a short write lock on the SQLite file of the test profile holds the app from
Send to Stop, or, in the rows of the storage failure, because the fake CLI waits (the app cannot queue TAIL with a lock). A row with a prompt of the stopped message in the CLI log does not count and starts again."""
import json, os, shutil, sqlite3, time, traceback
import stop as m
from stop import BIN, DB, ESC, H, RETURN, box, busy, button, check, cmd, db, events, fill, free, front, info, key, kill9, log, onboard, open_item, pid, places, pointer, press, profile, qax, quit_, seed_conversation, snap, start, text, tree, ui, wait
CONTROL = os.environ.get("CONTROL") == "1"
TRIGGER = "CREATE TRIGGER fail_take_back BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'delete failed'); END;"
SAY = "The agent did not get the message. Halv could not remove it from the conversation: "


class TooLate(Exception): pass
def sql(q):
    c = sqlite3.connect(DB, timeout=20, isolation_level=None)
    try: c.execute(q)
    finally: c.close()
def repair(): sql("drop trigger if exists fail_take_back")
def error(t): return next((x for x in text(t).splitlines() if SAY.strip() in x), None)
def reopened(): start("start again"); wait(lambda: box() or (press("AXButton", "I.ll start with my own question", 2) and None), 60, "composer"); time.sleep(4)


def slow(**kw):
    with open(H + "/.fake-slow", "w") as f: json.dump({k.replace("_", "/"): v for k, v in kw.items()}, f)


def early_slow(cli, first, tail):
    """Send, queue TAIL, Stop, all while the fake CLI waits."""
    front(); pointer("click", box()); slow(**(dict(auth=9) if cli == "claude" else dict(main=9, turn_start=9))); t0 = time.time()
    try:
        qax("key", RETURN, ""); time.sleep(.6); qax("text", "queued " + tail); time.sleep(.3); qax("key", RETURN, "")
        wait(lambda: places(tail)[0]["queue_db"] == 1, 5, "TAIL in the queue"); front(); qax("key", ESC, ""); log("Stop %.2f s after Send" % (time.time() - t0)); time.sleep(12)
    finally: slow()
    if places(first)[0]["cli"]: snap(first + "-not-counted"); raise TooLate("prompts at the CLI")


def early(first, typed=None, tail=None):
    front(); pointer("click", box()); c = busy(); t0 = time.time()
    try:
        if typed or tail:
            qax("key", RETURN, ""); time.sleep(.5)
            if tail: qax("text", "queued " + tail); time.sleep(.25); qax("key", RETURN, ""); time.sleep(.5)
            if typed: qax("text", typed); time.sleep(.3)
            qax("key", ESC, ""); time.sleep(.4)
        else: log("stopclick", cmd(BIN + "/stopclick", str(pid()), "60", "300", t=40)[1])
    finally: free(c); held = time.time() - t0; log("lock held for %.2f s" % held)
    time.sleep(6)
    if held > 4.6 or places(first)[0]["cli"]: snap(first + "-not-counted"); raise TooLate("lock %.2f s, prompts at the CLI %d" % (held, places(first)[0]["cli"]))


def normal(cli, kind, typed, how, x):
    """A1, A2, A3, each with A4."""
    b = "qa3848%s%s%s%s%s" % (cli[1], kind[0], "t" if typed else "b", how[0].lower(), x); s, late = b + "sp", b + "np"; text_ = "Write the report " + s; n = "%s: %s %s, then %s" % (cli, "A3" if typed else "A1" if kind == "new" else "A2", kind, how)
    seed_conversation(b + "wp") if kind == "ongoing" else (open_item("Text conversation"), wait(box, 20, "composer"))
    fill(text_); time.sleep(1); early(s, typed="later " + late if typed else None)
    def judge(when):
        t = snap(b + "-" + when); w, u = places(s); wl, _ = places(late); got = {"stopped": w, "typed": wl, "ui": u, "error": error(t)}
        if typed: check("%s: %s, the new text is in the composer and the stopped message is once in the held queue" % (n, when), u["box"] == "later " + late and not (wl["cli"] or wl["history"] or wl["queue_db"]) and w["queue_db"] == w["queue_ui"] == 1 and u["held"] and not (w["composer"] or w["history"] or w["cli"] or w["draft_db"]), got)
        else: check("%s: %s, the text is once in the composer" % (n, when), u["box"] == text_ and w["draft_db"] == 1 and not (w["history"] or w["queue_db"] or w["cli"]), got)
        check("%s: %s, no error" % (n, when), not got["error"])
    judge("stopped"); kill9() if how == "SIGKILL" else quit_(); reopened(); judge("reopened"); pointer("click", box()); key(RETURN); toks = [s, late] if typed else [s]
    try: wait(lambda: all(any(e["ev"] == "completed" for e in events(t)) for t in toks), 60, "answers")
    except AssertionError as e: log(e)
    time.sleep(3); f = {t: places(t)[0] for t in toks}; u = ui(); check(n + ": the next Send delivers each message once", all(w["cli"] == w["history"] == 1 and not (w["queue_db"] or w["composer"]) for w in f.values()) and not u["box"], {"places": f, "ui": u})


def failure(cli, kind, _t, _h, x):
    """B1 (ongoing) or B2 (new), then B3."""
    b = "qa3848%sf%s%s" % (cli[1], kind[0], x); s, q, g = b + "sp", b + "qp", b + "gp"; text_ = "Write the report " + s; n = "%s: %s %s, storage failure" % (cli, "B1" if kind == "ongoing" else "B2", kind); repair()
    m.restarted(b + "wp") if kind == "ongoing" else (open_item("Text conversation"), wait(box, 20, "composer"))
    fill(text_); time.sleep(1); sql(TRIGGER); early_slow(cli, s, q)
    for when in ("failed", "15 s later"):
        time.sleep(0 if when == "failed" else 15); t = snap(b + "-" + when); w, u = places(s); wq, _ = places(q); e = error(t); got = {"error": e, "stopped": w, "tail": wq, "ui": u}
        if CONTROL: info(n + ": main, " + when + (": ERROR SHOWN" if e else ": ERROR HIDDEN"), got); continue
        check("%s: %s, the error shows with its reason" % (n, when), bool(e) and "delete failed" in e, e)
        check("%s: %s, the message is in the history%s" % (n, when, " and the composer" if kind == "ongoing" else " only"), w["history"] == 1 and not (w["cli"] or w["queue_db"]) and u["box"] == (text_ if kind == "ongoing" else ""), got)
        check("%s: %s, TAIL waits" % (n, when), wq["queue_db"] == wq["queue_ui"] == 1 and u["held"] and not (wq["cli"] or wq["history"]), wq)
    repair()
    if CONTROL: fill("", clear=True); return
    before = sum(e["ev"] == "prompt" for e in events()); sent = [s, q]
    if kind == "new": fill("go on " + g); sent = [g, q]
    pointer("click", box()); key(RETURN)
    try: wait(lambda: all(any(e["ev"] == "completed" for e in events(t)) for t in sent), 60, "answers")
    except AssertionError as e: log(e)
    time.sleep(3); t = snap(b + "-sent"); got = [e["token"] for e in events() if e["ev"] == "prompt"][before:]; u = ui(); check(n + ": B3, the message goes first, then TAIL, and the error is gone", got == sent and not u["queue"] and not u["box"] and not error(t), {"order": got, "ui": u, "error": error(t)})


PLAN = [(failure, "ongoing", 0, ""), (failure, "new", 0, "")] if CONTROL else [(normal, "new", 0, "quit"), (normal, "new", 0, "SIGKILL"), (normal, "ongoing", 0, "quit"), (normal, "new", 1, "quit"), (normal, "ongoing", 1, "SIGKILL"), (failure, "ongoing", 0, ""), (failure, "new", 0, "")]
def run(cli):
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); snap(cli + "-composer"); warm = "qa3848%swarmp" % cli[1]; m.send("Hello " + warm); m.answered(warm, 60); time.sleep(3); m.dismiss()
    for fn, *a in PLAN:
        name = "%s: %s %s" % (cli, fn.__name__, a)
        for x in "xyz":
            try: log("=====", name, x); fn(cli, *a, x); break
            except TooLate as e: log("NOT COUNTED", name, e)
            except Exception as e:
                traceback.print_exc(); check(name + ": GAP, driver", False, str(e)); snap(fn.__name__ + "-error"); log(text()[:2500])
                if not pid(): reopened()
                break
            finally:
                repair()
                if pid():
                    for _ in range(2): key(ESC)
        else: check(name + ": GAP, Stop was too late 3 times", False)
        try: wait(lambda: button(tree()) in ("Send message", None), 20, "idle composer"); (box() or {}).get("value") and fill("", clear=True)
        except Exception as e: log(e)
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (m.O, cli)); m.alive(cli); quit_()


m.main(run)
