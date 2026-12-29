"""QA of PR #502: the draft and the queue after Stop before the CLI has the prompt, in the real Linux app with a fake CLI.

The app is not changed. In each row the person sends FIRST, types TYPED and stops with Escape before the CLI has FIRST.
Typing, Send, Stop and Remove are real input events. The fake CLI is slow, so that Stop is first.
A refused save of the queue is a trigger in the SQLite file of the test profile. A busy database is a write lock of this process.
Rows of main are the control. They do not fail the job.

  1  the queue save is refused, then works, and TYPED is sent
  2  the queue save is refused, TYPED is edited, and the app opens again
  3  Enter while the answer to Stop waits for the database
  4  FIRST is removed from the queue
  5  nothing fails
  x  near cases: no edit, FIRST removed after a refused save, and another conversation in view"""
import json, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, locked_draft as ld
from lib import KEY, OUT, install, say, sweep
from early_stop import CLI, CONTROL, ONLY, RESULTS, RETURN, ESCAPE, ROWS, check, guard, ongoing, tok, x11, x11_focus
from refused_send import alerts, conv, held, show, sql
from stopped_message import TooLate, restarted

END = 0xFF57
REFUSE = "CREATE TRIGGER qa_queue BEFORE INSERT ON held_queues BEGIN SELECT RAISE(ABORT, 'qa refused: the queue'); END"
KINDS = {"new": lambda h: h.new(), "live": ongoing, "reopened": restarted}
# Codex keeps its process: in a live conversation the prompt goes to it at once, so Stop is not before delivery there.
if CLI == "codex": del KINDS["live"]


def refuse(a): allow(a); sql(a, REFUSE)
def allow(a): sql(a, "DROP TRIGGER IF EXISTS qa_queue")
def triggers(a): return [r[0] for r in a.db("select name from sqlite_master where type='trigger' and name='qa_queue'")]


def at_cli(h, t): return sum(e["tokens"].count(t) for e in h.events(None, "prompt"))


def look(h, cid, *toks):
    """Each place with the message now: the screen, the profile and the log of the CLI."""
    a = h.a; out = {}
    for t in toks:
        w = h.where(t)[0]; w["cli"] = at_cli(h, t); like = "%" + t + "%"
        w["elsewhere"] = sum(a.db("select count(*) from %s where %s like ? and %s<>?" % x, like, cid or "")[0][0] for x in (("messages", "content", "conversation_id"), ("conversations", "draft", "id"), ("held_queues", "queue", "conversation_id")))
        out[t] = w
    u = h.ui(); u["alerts"] = alerts(h); return out, u


def kept(w): return w["composer"] + max(w["queue_ui"], w["queue_db"]) + w["history"]


def begin(h, step, kind, what):
    s, n = tok("s", "p"), tok("t", "p"); row = {"case": "%s %s, %s" % (step, kind, what), "first": s, "typed": n, "problems": []}
    KINDS[kind](h); return s, n, row, row["problems"].append, row.setdefault("notes", []).append


def send_and_type(h, s, n, seconds, wait=.5):
    """FIRST goes out with Enter. TYPED is in the composer, and its draft is saved."""
    a = h.a; late = "later " + n; h.fill("write the report " + s, clear=True); time.sleep(.8); x11_focus(h)
    a.slow(auth=seconds) if CLI == "claude" else a.slow(main=seconds, turn_start=seconds)
    x11.key(RETURN); a.until(lambda: h.label() == "Stop response", 5, "Stop"); x11.type(late); time.sleep(wait)
    if at_cli(h, s): a.slow(); raise TooLate("the CLI had the prompt before Stop")
    # The id comes before Stop: a build that loses FIRST has it nowhere in the profile after Stop.
    a.until(lambda: conv(a, s), 5, "FIRST in the conversation"); return late, conv(a, s)


def stop(h, row):
    row["stop_buttons"] = h.js("return [...document.querySelectorAll('button[aria-label*=Stop]')].filter(q.shown).map(e=>e.getAttribute('aria-label'))")
    x11.key(ESCAPE); return time.time()


def taken_back(h, s, since, row, seconds=12):
    """The time from Stop until storage took FIRST out of the history."""
    a = h.a
    try: a.until(lambda: at_cli(h, s) or not a.db("select count(*) from messages where content like ?", "%" + s + "%")[0][0], seconds, "FIRST out of the history"); row["taken_back_s"] = round(time.time() - since, 2)
    finally: time.sleep(3); a.slow()
    if at_cli(h, s): raise TooLate("the CLI had the prompt")


def again(fn):
    def run(h, *args):
        for _ in range(4):
            try: return fn(h, *args)
            except TooLate as e: say("NOT COUNTED", fn.__name__, args, e); allow(h.a); es.recover(h); time.sleep(4)
        raise AssertionError("Stop was too late in 4 tries")
    run.__name__ = fn.__name__; return run


def done(h, row):
    allow(h.a); ROWS.append(row); say("ROW", "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False))
    if h.ui()["box"]: h.fill("", clear=True); time.sleep(1)


def deliver(h, row, cid, toks, never=()):
    """The next Send. Each message is at the CLI and in the history once. A restart shows an empty composer."""
    a = h.a; bad = row["problems"].append; x11_focus(h); x11.key(RETURN)
    try: a.until(lambda: all(at_cli(h, t) for t in toks) and not h.ui()["queue"], 45, "the messages at the CLI"); time.sleep(1); h.idle()
    except AssertionError as e: bad("next Send: " + str(e)[:160])
    time.sleep(2); ld.reopen(h, cid); w, u = look(h, cid, *toks, *never); a.shot(row["first"] + "-end"); row["end"] = [w, u]
    for t in toks:
        if w[t]["cli"] != 1 or w[t]["history"] != 1 or kept(w[t]) != 1 or w[t]["draft_db"] or w[t]["elsewhere"]: bad("after the next Send: %s" % w[t])
    for t in never:
        if w[t]["cli"] or kept(w[t]) or w[t]["draft_db"]: bad("a removed message is back or was sent: %s" % w[t])
    if u["box"] or u["queue"]: bad("DELIVERED TEXT IS BACK: composer %r, queue %s" % (u["box"], u["queue"]))


def in_queue_and_box(bad, when, w, u, s, n, late):
    if not (w[s]["queue_db"] == w[s]["queue_ui"] == 1) or w[s]["composer"] or w[s]["history"] or w[s]["cli"] or w[s]["draft_db"] or w[s]["elsewhere"]: bad("%s: FIRST is not once in the queue: %s" % (when, w[s]))
    if u["box"] != late or kept(w[n]) != 1 or w[n]["cli"] or w[n]["draft_db"] != 1 or w[n]["elsewhere"]: bad("%s: TYPED: composer %r, %s" % (when, u["box"], w[n]))


def refused(h, s, n, row, bad):
    """Stop while the database refuses the queue."""
    a = h.a; refuse(a); late, cid = send_and_type(h, s, n, 6); t = stop(h, row); taken_back(h, s, t, row); w, u = look(h, cid, s, n); a.shot(s + "-stopped"); row["stopped"] = [w, u]; row["saved_draft"] = a.db("select draft from conversations where id=?", cid)[0][0]
    if w[s]["queue_db"] or not triggers(a): bad("GAP: the queue was saved")
    if w[s]["queue_ui"] != 1 or u["box"] != late: bad("GAP: after Stop FIRST is not in the queue on the screen: %s, composer %r" % (w[s], u["box"]))
    return cid, late


@again
def case1(h, kind):
    a = h.a; s, n, row, bad, note = begin(h, "1", kind, "queue save refused, then TYPED sent"); cid, late = refused(h, s, n, row, bad)
    allow(a); x11_focus(h); x11.key(RETURN); time.sleep(2); w, u = look(h, cid, s, n); a.shot(s + "-sent"); row["sent"] = [w, u]
    row["reopened_by"] = ld.reopen(h, cid); w, u = look(h, cid, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    if u["box"]: bad("the composer has %r" % u["box"])
    for x, t in (("FIRST", s), ("TYPED", n)):
        if w[t]["history"] + w[t]["queue_db"] != 1 or w[t]["cli"] > 1 or w[t]["draft_db"] or w[t]["elsewhere"]: bad("%s is not once in the conversation or the queue: %s" % (x, w[t]))
    row["result"] = "IN THE COMPOSER AGAIN" if w[s]["composer"] or w[n]["composer"] else "ONCE" if not row["problems"] else "PROBLEM"; done(h, row)


@again
def case2(h, kind, edit=True):
    a = h.a; s, n, row, bad, note = begin(h, "2" if edit else "x", kind, "queue save refused, %s, app opened again" % ("TYPED edited" if edit else "no edit")); cid, late = refused(h, s, n, row, bad)
    if edit: x11_focus(h); x11.key(END); x11.type(" more"); late += " more"
    time.sleep(2); w, u = look(h, cid, s, n); row["edited"] = [w, u]; row["saved_draft_after"] = a.db("select draft from conversations where id=?", cid)[0][0]
    if u["box"] != late: bad("GAP: the composer has %r" % u["box"])
    row["trigger_at_quit"] = triggers(a); row["reopened_by"] = ld.reopen(h, cid); w, u = look(h, cid, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]; allow(a)
    if kept(w[s]) != 1 or w[s]["cli"] or w[s]["elsewhere"]: bad(("LOST: " if not kept(w[s]) else "") + "FIRST is %d times there: %s" % (kept(w[s]), w[s]))
    if kept(w[n]) != 1 or late not in (u["box"] or ""): bad("TYPED: composer %r, %s" % (u["box"], w[n]))
    row["result"] = "LOST" if not kept(w[s]) else "KEPT"
    if not row["problems"]: deliver(h, row, cid, (s, n))
    done(h, row)


@again
def case3(h, kind, seconds, wait, hold):
    """The lock starts before Stop and ends `hold` s after it. Enter is `wait` s after Stop."""
    a = h.a; s, n, row, bad, note = begin(h, "3", kind, "Enter %d ms after Stop, lock ends %d ms after Stop, CLI slow for %s s" % (wait * 1000, hold * 1000, seconds)); late, cid = send_and_type(h, s, n, seconds)
    row["draft_before"] = a.db("select draft from conversations where id=?", cid); ld.trace(h)
    with held(a) as lock:
        t = stop(h, row); time.sleep(max(0, wait - (time.time() - t))); x11.key(RETURN); row["enter_s"] = round(time.time() - t, 2)
        time.sleep(max(0, hold - .25 - (time.time() - t))); row["locked"] = look(h, cid, s, n); lock["free"](); row["free_s"] = round(time.time() - t, 2)
    row["lock_s"] = lock["for"]; taken_back(h, s, t, row); time.sleep(3); log, _ = h.js("return [q.log,q.tr]"); row["keys"] = [[e["key"], round(e["t"] - t * 1000)] for e in log if e["ev"] == "keydown"]; row["trace"] = ld.traced(h)[1]
    w, u = look(h, cid, s, n); a.shot(s + "-settled"); row["settled"] = [w, u]; row["saved_draft"] = a.db("select draft from conversations where id=?", cid)[0][0]
    if lock["for"] > 4.6: bad("GAP: the lock was too long: %s s" % lock["for"])
    if [k for k, _ in row["keys"]][:2] != ["Escape", "Enter"]: bad("GAP: the page got the keys %s" % row["keys"])
    other = w[s]["composer"] and not w[s]["queue_ui"]; row["result"] = "OTHER CASE" if other else "BOTH QUEUED" if w[s]["queue_ui"] and w[n]["queue_ui"] and not u["box"] else "MIXED"
    row["reopened_by"] = ld.reopen(h, cid); w, u = look(h, cid, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    for x, t in (("FIRST", s), ("TYPED", n)):
        if kept(w[t]) != 1 or w[t]["cli"] > 1 or w[t]["elsewhere"]: bad("%s is %d times there after the restart: %s" % (x, kept(w[t]), w[t]))
    if other: note("not the window of case 3: FIRST went back to the composer, only TYPED is in the queue")
    elif u["box"]: bad("the composer has %r after the restart" % u["box"])
    if not row["problems"]:
        toks = (s, n)
        if not u["box"]: g = tok("g", "p"); h.fill("go on " + g); time.sleep(.5); toks += (g,)
        deliver(h, row, cid, toks)
    done(h, row); return row


def case3_all(h):
    """Different times, because the window is short. A row that shows the other case is not a row of case 3.
    Claude: storage takes FIRST back when the slow start of the CLI ends, and Enter queues TYPED until then.
    Codex: the button is Send again about 40 ms after Stop, so Enter goes with Stop. A later Enter sends TYPED at once, which is not case 3."""
    times = ((1.4, .2, 1.8), (1.4, .4, 2.5), (1.4, .8, 3)) if CLI == "claude" else ((6, 0, 1.5), (6, 0, 2.5), (1.4, 0, 1.8), (1.4, .01, 3))
    for kind in ("new", "reopened"):
        for seconds, wait, hold in times: guard(h, case3, kind, seconds, wait, hold)


@again
def case4(h, kind, broken=False):
    a = h.a; s, n, row, bad, note = begin(h, "x" if broken else "4", kind, "FIRST removed from the queue" + (" after a refused save, the database works again" if broken else ""))
    if broken: cid, late = refused(h, s, n, row, bad); allow(a)
    else:
        late, cid = send_and_type(h, s, n, 6); t = stop(h, row); taken_back(h, s, t, row); w, u = look(h, cid, s, n); a.shot(s + "-stopped"); row["stopped"] = [w, u]; in_queue_and_box(bad, "after Stop", w, u, s, n, late)
    b = h.js("return q.rows()"); assert len(b) == 1, b; a.at(b[0][KEY]); time.sleep(2); w, u = look(h, cid, s, n); a.shot(s + "-removed"); row["removed"] = [w, u]
    if u["queue"] or u["box"] != late: bad("GAP: after Remove: queue %s, composer %r" % (u["queue"], u["box"]))
    row["reopened_by"] = ld.reopen(h, cid); w, u = look(h, cid, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    if u["box"] != late or u["queue"]: bad("the composer has %r, queue %s" % (u["box"], u["queue"]))
    if kept(w[s]) or w[s]["draft_db"] or w[s]["cli"]: bad("the removed FIRST is back: %s" % w[s])
    row["result"] = "FIRST BACK" if kept(w[s]) else "ONLY TYPED"
    if not row["problems"]: deliver(h, row, cid, (n,), (s,))
    done(h, row)


@again
def case5(h, kind):
    a = h.a; s, n, row, bad, note = begin(h, "5", kind, "nothing fails"); late, cid = send_and_type(h, s, n, 6); t = stop(h, row); taken_back(h, s, t, row)
    w, u = look(h, cid, s, n); a.shot(s + "-stopped"); row["stopped"] = [w, u]; in_queue_and_box(bad, "after Stop", w, u, s, n, late)
    row["reopened_by"] = ld.reopen(h, cid); w, u = look(h, cid, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]; in_queue_and_box(bad, "reopened", w, u, s, n, late)
    if not u["held"]: bad("no notice that the queue waits")
    deliver(h, row, cid, (s, n)); row["order"] = [x for e in h.events(None, "prompt") for x in e["tokens"] if x in (s, n)]; row["result"] = "ONCE" if not row["problems"] else "PROBLEM"; done(h, row)


@again
def away(h, kind):
    """The queue save is refused and the person writes in another conversation."""
    a = h.a; s, n, row, bad, note = begin(h, "x", kind, "queue save refused, text in another conversation, app opened again"); cid, late = refused(h, s, n, row, bad)
    b = tok("b", "p"); other = "text of b " + b; ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); x11_focus(h); x11.type(other); time.sleep(1.5); show(h, cid); u = h.ui()
    if u["box"] != late: bad("back in A: the composer has %r" % u["box"])
    x11_focus(h); x11.key(END); x11.type(" more"); late += " more"; time.sleep(2); ld.reopen(h, cid); w, u = look(h, cid, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]; allow(a)
    if kept(w[s]) != 1 or w[s]["elsewhere"]: bad(("LOST: " if not kept(w[s]) else "") + "FIRST: %s" % w[s])
    if kept(w[n]) != 1 or w[n]["elsewhere"] or late not in (u["box"] or ""): bad("TYPED: composer %r, %s" % (u["box"], w[n]))
    show(h, cb); v = h.ui(); row["B"] = v; row["same_conversation"] = cb == cid
    if v["box"] != other or cb == cid: bad("B has %r" % v["box"])
    h.fill("", clear=True); time.sleep(1); show(h, cid); row["result"] = "LOST" if not kept(w[s]) else "KEPT"
    if not row["problems"]: deliver(h, row, cid, (s, n))
    done(h, row)


def g1(h): [guard(h, case1, k) for k in [*KINDS, "new", "reopened"]]
def g2(h): [guard(h, case2, k) for k in [*KINDS, "new", "reopened"]]
def g4(h): [guard(h, case4, k) for k in KINDS]
def g5(h): [guard(h, case5, k) for k in KINDS]
def gx(h): guard(h, case2, "new", False); guard(h, case4, "new", True); guard(h, case4, "reopened", True); guard(h, away, "new")
GROUPS = {"1": g1, "2": g2, "3": case3_all, "4": g4, "5": g5, "x": gx}


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); allow(a); a.slow(); GROUPS[name](h); allow(a); a.slow()
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", CLI, lib.DEFAULT)
    for r in ROWS: say("  %-4s %-100s %-22s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result", ""), "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
