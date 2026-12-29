"""QA of PR #512: a message that is still being saved when Stop fails, in the real Linux app with a fake CLI.

The app is not changed. FIRST is the message that Stop ends. TAIL is the message that is still being saved.
Typing, Send, Stop and Backspace are real X11 events. The busy database is a write lock of this process (BEGIN IMMEDIATE).
Enter for TAIL counts only while the button is "Queue message after the current response". Later it is a direct send.
A row counts only if the page showed the error of the case, or TAIL went out in its place, and TAIL was in the state that the case needs.
In the rows with a late save, two triggers in the SQLite file of the test profile stand for the bad disk: one refuses to delete FIRST, one makes the write of the queue slow (or slow and refused).
Rows of main are the control. They do not fail the job.

  a  Stop fails, and the save of TAIL ends after or before the end of the turn. Then NEXT is sent, or the app opens again first
  b  Stop fails, and TAIL cannot be saved
  c  the field is cleared while TAIL is being saved, with Stop and with a refused Send. Then a turn in another conversation ends
  n  no lock: the queue with Stop, during a reply and before the CLI has the prompt"""
import ctypes, json, shutil, sqlite3, subprocess, sys, time, traceback
import lib, early_stop as es, locked_draft as ld, stopped_draft as sd
from lib import OUT, install, say, sweep
from early_stop import CLI, CONTROL, ONLY, RESULTS, RETURN, ESCAPE, ROWS, check, enqueue, guard, tok, x11, x11_focus
from refused_send import conv, held, refuse, allow, show, sql
from stopped_message import TooLate, restarted
from stopped_draft import at_cli, look

BACKSPACE = 0xFF08
QUEUE = "Queue message after the current response"
TAKE_BACK = "create trigger qa_take_back before delete on messages begin select raise(abort,'delete failed'); end"
STOPPED = "could not remove it from the conversation"
LOCKED = "database is locked"
KINDS = {"new": lambda h: h.new(), "reopened": restarted}
SLOW, NOTES = [0], []


def cleanup(a): sql(a, "drop trigger if exists qa_slow", "drop trigger if exists qa_slow_draft", "drop view if exists qa_steps", "drop trigger if exists qa_refuse", "drop trigger if exists qa_take_back"); a.slow()


def slow_queue_save(a, t, seconds=1.5, refused=False, draft=False):
    """SQLite itself needs time to write the queue that has TAIL. The count comes from the speed of this machine.
    With `draft`, the last save of the draft of TAIL is slow too. The read after the failed Stop then comes before the write of the queue."""
    q = "with recursive c(n) as (select 1 union all select n+1 from c where n<%d) select n from c"
    if not SLOW[0]:
        c = sqlite3.connect(":memory:"); b = time.time(); c.execute("select count(*) from (%s)" % (q % 1000000)).fetchall(); SLOW[0] = 1000000 / (time.time() - b); say("SQLite steps in a second", round(SLOW[0]))
    sql(a, "create view qa_steps as " + q % int(SLOW[0] * seconds), "create trigger qa_slow before insert on held_queues when new.queue like '%%%s%%' begin select count(*) from qa_steps; %s end" % (t, "select raise(abort,'qa refused: the queue');" if refused else ""))
    if draft: sql(a, "create trigger qa_slow_draft before update of draft on conversations when new.draft like '%%%s more%%' begin select count(*) from (select n from qa_steps limit %d); end" % (t, int(SLOW[0] * .5)))


def again(fn):
    """A row in which the case did not happen does not count. It starts again with new tokens."""
    def run(h, *args):
        for _ in range(4):
            try: return fn(h, *args)
            except TooLate as e: say("NOT COUNTED", fn.__name__, args, e); h.a.shot("not-counted"); cleanup(h.a); es.recover(h); time.sleep(4)
        raise AssertionError("the case did not happen in 4 tries")
    run.__name__ = fn.__name__; return run


def poll(fn, seconds, step=.03):
    end = time.time() + seconds
    while time.time() < end:
        v = fn()
        if v: return v
        time.sleep(step)


def at(t): d = t - time.time(); d > 0 and time.sleep(d)


def see(h, row, name, cid, *toks, shot=True):
    w, u = look(h, cid, *toks); body = h.a.text(); u["stop_error"] = STOPPED in body; u["locked_error"] = LOCKED in body.lower(); row[name] = [w, u]
    if shot: h.a.shot(row["first"] + "-" + name.replace(" ", "-"))
    return w, u


def begin(h, step, kind, what):
    s, n = tok("s", "p"), tok("t", "p"); row = {"case": "%s %s, %s" % (step, kind, what), "first": s, "tail": n, "problems": []}
    NOTES.clear(); cleanup(h.a); KINDS[kind](h); return s, n, row, row["problems"].append


def done(h, row):
    if NOTES: row.setdefault("notes", []).extend(NOTES)
    cleanup(h.a); ROWS.append(row); say("ROW", "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False)); u = h.ui()
    if CONTROL and (u["queue"] or u["box"]): es.recover(h)
    if h.ui()["box"]: h.fill("", clear=True); time.sleep(1)


def send_first(h, s, seconds):
    """FIRST goes out and is in the conversation. Returns its conversation and the time at which the slow start of the CLI ends."""
    a = h.a; h.fill("write the report " + s, clear=True); time.sleep(.8); x11_focus(h); a.slow(auth=seconds) if CLI == "claude" else a.slow(main=seconds, turn_start=seconds)
    n = len(h.events(None, "slow")); ld.trace(h); x11.key(RETURN)
    if not poll(lambda: a.db("select 1 from messages where role='user' and content like ?", "%" + s + "%"), 5): raise TooLate("FIRST is not in the conversation")
    e = poll(lambda: h.events(None, "slow")[n:], 5)
    if not e: raise TooLate("the CLI did not start")
    return conv(a, s), e[0]["t"] / 1000 + seconds


def stop(h, s, since):
    x11.key(ESCAPE); t = time.time()
    if at_cli(h, s): raise TooLate("the CLI had the prompt before Stop")
    return t


def wait_error(h, row, text, t, what, seconds=16):
    """The error on the screen is the signal, not a fixed time."""
    if not poll(lambda: text in h.a.text().lower(), seconds, .08): row["page"] = ld.traced(h)[1]; say("NO ERROR", json.dumps(row, ensure_ascii=False)[:3000]); raise TooLate("no error on the screen: " + what)
    now = time.time(); row["error_after_stop_s"] = round(now - t, 2); return now


def tail_waits(bad, when, w, u, s, n, first_in):
    f, l = w[s], w[n]
    if l["cli"] or l["history"]: bad("%s: TAIL WENT TO THE CLI: %s" % (when, l))
    elif not (l["queue_db"] == l["queue_ui"] == 1) or l["composer"] or l["elsewhere"]: bad("%s: TAIL is not once in the queue: %s" % (when, l))
    elif not u["held"]: bad("%s: no notice that the queue waits" % when)
    if l["draft_db"]: NOTES.append("%s: the saved draft still has TAIL" % when)
    if f["cli"] or f["elsewhere"] or f["queue_db"] or f["queue_ui"]: bad("%s: FIRST: %s" % (when, f))
    if first_in == "history" and (f["history"] != 1 or f["composer"] or u["box"]): bad("%s: FIRST is not once in the conversation, composer %r: %s" % (when, u["box"], f))
    # An ongoing conversation keeps the stopped message in the history and offers it in the composer too (#492).
    if first_in == "both" and (f["history"] != 1 or f["composer"] != 1 or u["box"] != "write the report " + s): bad("%s: FIRST is not once in the conversation and once in the composer, composer %r: %s" % (when, u["box"], f))
    if first_in == "composer" and (f["composer"] != 1 or f["history"] or u["box"] != "write the report " + s): bad("%s: FIRST is not once in the composer, composer %r: %s" % (when, u["box"], f))


def deliver(h, row, cid, order, first=None):
    """Enter in the composer. Each message is at the CLI and in the history once, in this order, also after a restart. `first` stays in the history and never goes out."""
    a = h.a; bad = row["problems"].append; x11_focus(h); x11.key(RETURN)
    try: a.until(lambda: all(at_cli(h, t) for t in order) and not h.ui()["queue"], 45, "the messages at the CLI"); time.sleep(1); h.idle()
    except AssertionError as e: bad("next Send: " + str(e)[:160])
    time.sleep(2); toks = list(order) + ([first] if first else []); see(h, row, "sent", cid, *toks); ld.reopen(h, cid); time.sleep(2); w, u = see(h, row, "end", cid, *toks); row["order"] = [t for e in h.events(None, "prompt") for t in e["tokens"] if t in toks]
    if row["order"] != list(order): bad("the CLI got %s, not %s" % (row["order"], list(order)))
    for t in order:
        if w[t]["cli"] != 1 or w[t]["history"] != 1 or w[t]["composer"] or w[t]["queue_db"] or w[t]["queue_ui"] or w[t]["draft_db"] or w[t]["elsewhere"]: bad("after the next Send: %s" % w[t])
    if first and (w[first]["cli"] or w[first]["history"] != 1 or w[first]["draft_db"] or w[first]["queue_db"]): bad("FIRST after the next Send: %s" % w[first])
    if u["box"] or u["queue"]: bad("DELIVERED TEXT IS BACK: composer %r, queue %s" % (u["box"], u["queue"]))


def fresh(h, word): g = tok("g", "p"); h.fill(word + " " + g, clear=True); time.sleep(.6); return g


def clear_field(h):
    """Ctrl+A and Backspace."""
    c = x11.x.XKeysymToKeycode(x11.d, 0xFFE3)
    for _ in range(3):
        x11.t.XTestFakeKeyEvent(x11.d, c, 1, ctypes.c_ulong(0)); x11.key(ord("a")); x11.t.XTestFakeKeyEvent(x11.d, c, 0, ctypes.c_ulong(0)); x11.x.XFlush(x11.d); time.sleep(.05); x11.key(BACKSPACE); time.sleep(.2)
        left = h.ui()["box"]
        if not left: break
    return left


def enter_queues(h, row, t):
    """Enter, only while it puts the text in the queue."""
    row["button_at_enter"] = h.label()
    if row["button_at_enter"] != QUEUE: raise TooLate("the button was %r before Enter" % row["button_at_enter"])
    x11.key(RETURN); row["enter_after_stop_s"] = round(time.time() - t, 2)


def enter_during_stop(h, row, s, n, cid, end, lock):
    """The save of a part of TAIL waits for the lock, then Enter. The lock ends after the start of the CLI: storage refuses to delete FIRST, and the queue with TAIL is still being written."""
    a = h.a; t = stop(h, s, end); time.sleep(.15); x11.type("tail " + n)
    if not poll(lambda: h.ui()["box"] == "tail " + n, 2.5): raise TooLate("TAIL is not in the field: %r" % h.ui()["box"])
    time.sleep(.45); x11.type(" more"); time.sleep(.04); enter_queues(h, row, t)
    if time.time() > end - .2: raise TooLate("the start of the CLI ended too early")
    at(end + .4)
    if h.where(n)[0]["queue_db"]: raise TooLate("TAIL was saved during the lock")
    lock["free"](); r = time.time(); row["free_after_stop_s"] = round(r - t, 2); saw = row["seconds_after_unlock"] = {}
    while time.time() < r + 9:
        w = h.where(n)[0]; now = round(time.time() - r, 2)
        for k, v in (("error on the screen", STOPPED in a.text()), ("TAIL in the saved queue", w["queue_db"]), ("TAIL at the CLI", at_cli(h, n))):
            if v and k not in saw: saw[k] = now; a.shot(row["first"] + "-" + k.replace(" ", "-"))
        time.sleep(.03)
    row["page"] = ld.traced(h)[1]; row["error_was_on_the_screen"] = "error on the screen" in saw or any(e.get("err") for e in row["page"])
    if at_cli(h, s): raise TooLate("the CLI had FIRST")
    if a.db("select count(*) from messages where role='user' and content like ?", "%" + s + "%")[0][0] != 1: raise TooLate("Stop did not fail")
    if not saw.get("error on the screen", 99) < saw.get("TAIL in the saved queue", 2): raise TooLate("the save of TAIL did not end after the error: %s" % saw)
    if not row["error_was_on_the_screen"] and "TAIL at the CLI" not in saw: raise TooLate("no error on the screen: %s" % json.dumps(row["page"])[:1500])
    return t


@again
def case_a(h, kind, save, reopen):
    a = h.a; s, n, row, bad = begin(h, "a", kind, "TAIL saved %s Stop fails%s" % (save, ", app opened again" if reopen else "")); where = "both" if kind == "reopened" else "history"
    if save == "after": slow_queue_save(a, n, draft=True); sql(a, TAKE_BACK)
    cid, end = send_first(h, s, 4)
    with held(a) as lock:
        if save == "after": enter_during_stop(h, row, s, n, cid, end, lock); row["lock_s"] = lock["for"]
        else:
            t = stop(h, s, end); time.sleep(.2); x11.type("tail " + n); time.sleep(.05); enter_queues(h, row, t); time.sleep(.5); lock["free"]()
            if not poll(lambda: h.where(n)[0]["queue_db"], 2): raise TooLate("TAIL was not saved")
            row["tail_saved_after_stop_s"] = round(time.time() - t, 2)
            if time.time() > end - .3: raise TooLate("the start of the CLI ended too early")
            with held(a) as second: e = wait_error(h, row, STOPPED, t, "Stop did not fail"); see(h, row, "error", cid, s, n); at(e + 1.3)
            row["lock_s"] = [lock["for"], second["for"]]; time.sleep(8); row["page"] = ld.traced(h)[1]
    cleanup(a); time.sleep(1); w, u = see(h, row, "settled", cid, s, n)
    if not w[n]["cli"] and not w[n]["queue_db"]: raise TooLate("TAIL was not saved: %s" % w[n])
    if save == "after" and row["seconds_after_unlock"].get("TAIL in the saved queue", row["seconds_after_unlock"].get("TAIL at the CLI", 0)) < 1: raise TooLate("the save of TAIL was not slow: %s" % row["seconds_after_unlock"])
    tail_waits(bad, "after Stop", w, u, s, n, where)
    if not u["stop_error"]: bad("the error is not on the screen any more")
    row["result"] = "TAIL SENT AT ONCE" if w[n]["cli"] else "TAIL WAITS"
    if reopen and not row["problems"]:
        ld.reopen(h, cid); time.sleep(5); w, u = see(h, row, "reopened", cid, s, n); tail_waits(bad, "reopened", w, u, s, n, where)
    if not row["problems"]:
        g = fresh(h, "next"); deliver(h, row, cid, (n, g) if reopen else (g, n), s)  # A queue that came back after a restart is older than the next message (#424).
    done(h, row)


@again
def case_b(h, kind, fails, reopen):
    a = h.a; s, n, row, bad = begin(h, "b", kind, "TAIL cannot be saved, refused %s Stop fails%s" % (fails, ", app opened again" if reopen else "")); tail = "tail " + n
    if fails == "after": tail += " more"; slow_queue_save(a, n, refused=True, draft=True); sql(a, TAKE_BACK)
    cid, end = send_first(h, s, 4)
    if fails == "after":
        with held(a) as lock: enter_during_stop(h, row, s, n, cid, end, lock)
        if h.where(n)[0]["queue_db"]: raise TooLate("TAIL was saved")
    else:
        x11.type(tail)
        if not poll(lambda: a.db("select 1 from conversations where draft=?", tail), 2): raise TooLate("the draft of TAIL was not saved")
        time.sleep(.2)
        with held(a) as lock: t = stop(h, s, end); time.sleep(.2); enter_queues(h, row, t); e = wait_error(h, row, STOPPED, t, "Stop did not fail"); see(h, row, "error", cid, s, n); at(e + 2)
        time.sleep(6); row["page"] = ld.traced(h)[1]
    row["lock_s"] = lock["for"]; cleanup(a); time.sleep(1); w, u = see(h, row, "settled", cid, s, n)
    def in_box(when, w, u):
        if u["box"] != tail or w[n]["draft_db"] != 1 or w[n]["queue_db"] or w[n]["queue_ui"] or w[n]["cli"] or w[n]["history"] or w[n]["elsewhere"]: bad("%s: TAIL is not only in the composer: %r, %s" % (when, u["box"], w[n]))
        if u["queue"] or u["held"]: bad("%s: a queue shows: %s held=%s" % (when, u["queue"], u["held"]))
        if w[s]["history"] != 1 or w[s]["cli"] or w[s]["composer"] or w[s]["queue_db"]: bad("%s: FIRST: %s" % (when, w[s]))
    in_box("after Stop", w, u); row["result"] = "IN THE COMPOSER" if not row["problems"] else "OTHER"
    if not u["stop_error"]: row.setdefault("notes", []).append("the error of Stop is not on the screen at the end; alerts %s" % u["alerts"])
    if reopen and not row["problems"]: ld.reopen(h, cid); time.sleep(5); in_box("reopened", *see(h, row, "reopened", cid, s, n))
    if not row["problems"]:
        x11_focus(h); x11.key(RETURN)
        try: h.answered(n, 40)
        except AssertionError as x: bad("Send of TAIL: " + str(x)[:160])
        g = fresh(h, "next"); deliver(h, row, cid, (n, g), s)
    done(h, row)


@again
def case_c(h, kind, how):
    """FIRST comes back to the empty composer while TAIL is being saved."""
    a = h.a; s, n, row, bad = begin(h, "c", kind, "field cleared, " + how); tail = "tail " + n; first = "write the report " + s
    def queue_and_clear(): x11.type(tail); time.sleep(.05); enter_queues(h, row, t); time.sleep(.12); row["left_in_field"] = clear_field(h)
    if how == "Stop":
        slow_queue_save(a, n); cid, end = send_first(h, s, 4)
        with held(a) as lock:
            t = stop(h, s, end); time.sleep(.2); queue_and_clear()
            if time.time() > end - .1: raise TooLate("the start of the CLI ended too early")
            at(end + .4); lock["free"]()
    else:
        busy = how == "Send refused by the lock"; h.fill(first, clear=True); cid = poll(lambda: a.db("select id from conversations where draft=?", first), 4); time.sleep(.8)
        if not cid: raise TooLate("the draft of FIRST was not saved")
        cid = cid[0][0]
        if not busy: slow_queue_save(a, n); refuse(a, s)
        x11_focus(h); ld.trace(h)
        with held(a) as lock:
            t = time.time(); x11.key(RETURN)
            if not poll(lambda: h.label() == "Stop response", 3): raise TooLate("no turn on the screen")
            time.sleep(.3); queue_and_clear()
            if busy: e = wait_error(h, row, LOCKED, t, "the Send was not refused"); see(h, row, "error", cid, s, n); at(e + 1.2)
            else: time.sleep(.8)
            lock["free"]()
    row["lock_s"] = lock["for"]
    if row["left_in_field"]: raise TooLate("the field was not cleared: %r" % row["left_in_field"])
    seen = poll(lambda: h.ui()["box"] == first and not a.db("select 1 from held_queues where queue like ?", "%" + n + "%"), 5); row["first_back_before_tail_saved"] = bool(seen)
    if not seen and how != "Send refused by the lock": raise TooLate("TAIL was saved before FIRST came back")
    time.sleep(9); a.slow(); allow(a); row["page"] = ld.traced(h)[1]; w, u = see(h, row, "settled", cid, s, n)
    if w[n]["cli"] + w[n]["queue_db"] == 0: raise TooLate("TAIL was not saved: %s %s" % (w[n], json.dumps(row["page"])[:1500]))
    if at_cli(h, s): raise TooLate("the CLI had FIRST")
    tail_waits(bad, "settled", w, u, s, n, "composer")
    if how != "Stop" and not u["alerts"]: row.setdefault("notes", []).append("no alert after the refused Send")
    row["result"] = "TAIL SENT AT ONCE" if w[n]["cli"] else "TAIL WAITS" if w[n]["queue_db"] else "OTHER"
    if not row["problems"] or not w[n]["cli"]:
        b = tok("b", "p"); sql(a, "drop trigger if exists qa_slow"); h.new(); h.fill("other conversation " + b); time.sleep(.5); x11_focus(h); x11.key(RETURN); h.answered(b); time.sleep(4); row["shown_by"] = show(h, cid); time.sleep(1); w, u = see(h, row, "other turn ended", cid, s, n); tail_waits(bad, "after a turn in another conversation", w, u, s, n, "composer"); row["other_is_other"] = conv(a, b) != cid
        if w[n]["cli"]: row["result"] = "TAIL SENT BY OTHER TURN"
        if not row["other_is_other"]: bad("GAP: the other turn was in the same conversation")
    if not row["problems"]: deliver(h, row, cid, (s, n))
    done(h, row)


@again
def case_n(h, kind, when):
    a = h.a; s, n, row, bad = begin(h, "n", kind, "no lock, Stop " + when)
    if when == "during a reply":
        s = row["first"] = tok("l", "l"); q = tok("q", "p"); h.fill("write the report " + s, clear=True); time.sleep(.6); x11_focus(h); x11.key(RETURN); a.until(lambda: len(h.events(s, "piece")) > 4, 30, "first words"); cid = conv(a, s)
        for x in (n, q): enqueue(h, x)
        time.sleep(.8); w, u = see(h, row, "queued", cid, s, n, q)
        if len(u["queue"]) != 2: bad("GAP: queue %s" % u["queue"])
        h.aim(); x11.click()
        try: a.until(lambda: h.events(q, "completed") and not h.ui()["queue"], 45, "the queue goes on"); time.sleep(1); h.idle()
        except AssertionError as e: bad(str(e)[:160])
        w, u = see(h, row, "settled", cid, s, n, q); toks = (s, n, q); row["interrupted"] = len(h.events(s, "interrupted")); g = fresh(h, "next"); row["result"] = "QUEUE GOES ON"
        if h.events(s, "completed"): bad("GAP: the answer of FIRST ended before Stop")
        deliver(h, row, cid, (*toks, g))
    else:
        cid, end = send_first(h, s, 5); enqueue(h, n); time.sleep(1); w, u = see(h, row, "queued", cid, s, n)
        if w[n]["queue_db"] != 1: bad("GAP: TAIL is not saved: %s" % w[n])
        if time.time() > end - .5: raise TooLate("the start of the CLI ended too early")
        x11_focus(h); stop(h, s, end); at(end + 5); a.slow(); w, u = see(h, row, "settled", cid, s, n)
        if at_cli(h, s): raise TooLate("the CLI had FIRST")
        tail_waits(bad, "after Stop", w, u, s, n, "composer"); row["result"] = "TAIL WAITS" if not row["problems"] else "OTHER"
        if u["stop_error"] or u["alerts"]: bad("an error shows: %s" % u["alerts"])
        if not row["problems"]: deliver(h, row, cid, (s, n))
    done(h, row)


def ga(h):
    for save in ("after", "before"):
        for kind in ("reopened", "new"):
            for again_ in (False, True): guard(h, case_a, kind, save, again_)
def gb(h):
    for kind in ("reopened", "new"): guard(h, case_b, kind, "before", False); guard(h, case_b, kind, "after", False); guard(h, case_b, kind, "after", True)
def gl(h):
    for kind in ("reopened", "new"):
        for again_ in (False, True): guard(h, case_a, kind, "after", again_)
    for kind in ("reopened", "new"): guard(h, case_b, kind, "after", False)
    guard(h, case_b, "new", "after", True); guard(h, case_a, "reopened", "after", False)
    for kind in ("reopened", "new"):
        for how in ("Stop", "Send refused by a trigger"): guard(h, case_c, kind, how)
def gc(h):
    for kind in ("reopened", "new"):
        for how in ("Stop", "Send refused by the lock", "Send refused by a trigger"): guard(h, case_c, kind, how)
def gn(h): [guard(h, case_n, k, w) for k in ("reopened", "new") for w in ("during a reply", "before the prompt")]
GROUPS = {"a": ga, "b": gb, "c": gc, "n": gn, "late": gl}


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); cleanup(a); GROUPS[name](h); cleanup(a)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", CLI, lib.DEFAULT)
    for r in ROWS: say("  %-4s %-86s %-18s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result", ""), "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
