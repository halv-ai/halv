"""QA of PR #492: Stop before the CLI has the prompt, in the real Linux app with a fake CLI.

The app is not changed. A counted row has no prompt of the stopped message in the log of the fake CLI at the time of the checks.
Stop is before the prompt for sure in one of two ways:
  lock  another process holds the write lock of SQLite from Send to Stop, for less than the 5 s that the app waits
  slow  the fake CLI waits 6 s: Codex before it takes a turn, Claude in the sign-in check that the app runs after it stored the message
With a lock the app cannot queue TAIL, so the rows of the storage failure use only `slow`.
The storage failure is the trigger `fail_take_back` in the SQLite file of the test profile."""
import json, os, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, refused_send as rs
from lib import OUT, install, say, sweep
from early_stop import CLI, CONTROL, ONLY, RESULTS, RETURN, ESCAPE, ROWS, check, enqueue, guard, ongoing, tok, x11, x11_focus
from refused_send import conv, held, show, sql

TRIGGER = "CREATE TRIGGER fail_take_back BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'delete failed'); END;"
SAY = {"en": "The agent did not get the message. Halv could not remove it from the conversation: ", "pt-BR": "O agente não recebeu a mensagem. O Halv não conseguiu removê-la da conversa: "}
HOLDS = ("lock", "slow")


class TooLate(Exception): pass


def look(h, *toks):
    """The screen, the profile and the CLI log at one time."""
    out = {t: h.where(t)[0] for t in toks}; u = h.ui()
    for t in toks: out[t]["history_ui"] = h.js("return [...document.querySelectorAll('[data-message-id]')].filter(e=>q.shown(e)&&e.innerText.includes(arguments[0])&&!e.innerText.includes(' piece ')).length", t)
    body = h.a.text(); u["held"] = "The queue waits until you send again" in body or "A fila espera até você enviar de novo" in body
    u["alerts"] = h.js("return [...document.querySelectorAll('[role=alert]')].filter(q.shown).map(e=>e.innerText)")
    u["error"] = next((l.strip() for l in body.splitlines() if any(s.strip() in l for s in SAY.values())), None)
    return out, u


def early(h, first, hold, typed=None, tail=None, click=False):
    """Send, then Stop before the prompt. Real pointer and key events."""
    a = h.a; r = {"hold": hold}; x11_focus(h)
    if click: h.aim()
    h.js("q.log.length=0")
    if hold == "slow": a.slow(auth=6) if CLI == "claude" else a.slow(main=6, turn_start=6)
    try:
        with held(a, hold == "lock") as lock:
            x11.click() if click else x11.key(RETURN); a.until(lambda: h.label() == "Stop response", 5, "Stop")
            if tail: enqueue(h, tail)
            if typed: x11_focus(h); x11.type(typed); time.sleep(.3); x11.key(ESCAPE); a.until(lambda: h.js("return q.log.some(e=>e.ev==='keydown'&&e.key==='Escape')"), 4, "Escape in the page")
            else: h.aim(); x11.click(); a.until(lambda: h.js("return q.log.some(e=>e.ev==='click'&&e.label==='Stop response')"), 4, "click on Stop")
            time.sleep(.3); lock["free"]()
    finally: r["lock_s"] = lock.get("for")
    if hold == "lock" and r["lock_s"] > 4.5: a.slow(); raise TooLate("the lock was held for %s s, near the limit of the app" % r["lock_s"])
    r["freed"] = time.time(); return r


def settled(h, first, hold):
    time.sleep(9 if hold == "slow" else 5); h.a.slow()
    if h.prompts(first): raise TooLate("the CLI had the prompt")


def again(fn):
    """A Stop that was too late does not count: the row starts again with new tokens."""
    def run(h, *args):
        for n in range(4):
            try: return fn(h, *args)
            except TooLate as e: say("NOT COUNTED", fn.__name__, args, e); sql(h.a, "drop trigger if exists fail_take_back"); es.recover(h); time.sleep(4)
        raise AssertionError("Stop was too late in 4 tries")
    run.__name__ = fn.__name__; return run


def done(h, row): row.pop("freed", None); ROWS.append(row); say("ROW", "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False))
def end(h, how): (h.a.kill if how == "SIGKILL" else h.a.quit)(); h.start(); time.sleep(5)
def restarted(h, lang=None):
    ongoing(h)
    if lang: h.a.flags(**{"halv.language": lang}); time.sleep(.5)
    h.a.quit(); h.start(); h.a.until(lambda: h.js("return !!q.box()"), 20, "composer"); time.sleep(2)


@again
def normal(h, kind, typed, hold, how):
    """A1 to A4."""
    a = h.a; s, n = tok("s", "p"), tok("t", "p"); text = "write the report " + s; late = "later " + n; toks = (s, n) if typed else (s,)
    row = {"case": "%s %s%s, %s, then %s" % ("A3" if typed else "A1" if kind == "new" else "A2", kind, ", new text before Stop" if typed else "", hold, how), "token": s, "problems": []}; bad = row["problems"].append
    {"new": lambda h: h.new(), "live": ongoing, "reopened": restarted}[kind](h)
    h.fill(text, clear=True); time.sleep(.6); row.update(early(h, s, hold, typed=late if typed else None, click=not typed))
    if how == "SIGKILL at once":
        # The app ends as soon as storage has the message back. The page had no time for a save of its own.
        a.until(lambda: a.db("select count(*) from conversations where draft like ?", "%" + s + "%")[0][0] or h.prompts(s), 15, "the stopped message in the draft"); row["kill_after_unlock_s"] = round(time.time() - row["freed"], 2); a.kill(); a.slow()
        if h.prompts(s): h.start(); time.sleep(4); raise TooLate("the CLI had the prompt")
        cid = conv(a, s)
    else:
        settled(h, s, hold); w, u = look(h, *toks); a.shot(s + "-stopped"); row["stopped"] = [w, u]; cid = conv(a, s)
        places(bad, "after Stop", w, u, s, n, text, late, typed); how == "SIGKILL" and a.kill() or how == "quit" and a.quit()
    h.start(); time.sleep(5)
    if not a.db("select count(*) from conversations where id=?", cid)[0][0]: bad("the conversation is gone after the app opened again")
    if s not in json.dumps(h.ui()): row["opened_by"] = show(h, cid); time.sleep(1.5)
    w, u = look(h, *toks); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    if how == "SIGKILL at once" and typed:
        # The new text can be in the draft with the message, or not saved yet. The stopped message must be there once.
        if w[s]["composer"] + w[s]["queue_ui"] != 1 or w[s]["history"] or w[s]["cli"]: bad("reopened: the stopped message: %s" % w[s])
        if w[n]["composer"] != 1: row.setdefault("notes", []).append("the text typed in the last moment before the kill: %s" % w[n])
    else: places(bad, "reopened", w, u, s, n, text, late, typed)
    x11_focus(h); x11.key(RETURN); joined = (u["box"] or "").count("qa3848") > 1
    try: a.until(lambda: all(h.events(t, "completed") for t in toks[1 if joined else 0:]) and not h.ui()["queue"], 45, "answers"); h.idle()
    except AssertionError as e: bad("next Send: " + str(e)[:160])
    time.sleep(2); w, u = look(h, *toks); row["sent"] = [w, u]; got = [t for e in h.events(None, "prompt") for t in e["tokens"]]
    for t in toks:
        if (got.count(t) != 1 and not (how == "SIGKILL at once" and typed)) or w[t]["history"] > 1 or w[t]["queue_db"] or w[t]["composer"]: bad("after the next Send: %s, %d times in prompts, %s" % (t, got.count(t), w[t]))
    if u["box"] or u["alerts"]: bad("after the next Send: composer %r, alerts %s" % (u["box"], u["alerts"]))
    end(h, "quit"); show(h, cid); time.sleep(2); w, u = look(h, *toks); row["sent_and_reopened"] = [w, u]
    if u["box"] or u["queue"] or any(x["draft_db"] for x in w.values()): bad("DELIVERED TEXT IS BACK after a restart: composer %r, queue %s" % (u["box"], u["queue"])); h.fill("", clear=True)
    done(h, row)


def places(bad, when, w, u, s, n, text, late, typed):
    f = w[s]
    if f["history"] or f["history_ui"] or f["cli"]: bad("%s: the message is in the conversation or at the CLI: %s" % (when, f))
    if u["error"] or u["alerts"]: bad("%s: an error shows: %s" % (when, u["alerts"] or u["error"]))
    if not typed:
        if u["box"] != text or f["draft_db"] != 1 or f["queue_db"] or f["queue_ui"]: bad("%s: not once in the composer: %r %s" % (when, u["box"], f))
    else:
        if u["box"] != late or w[n]["cli"] or w[n]["history"] or w[n]["queue_db"] or w[n]["draft_db"] != 1: bad("%s: the new text: %r %s" % (when, u["box"], w[n]))
        if not (f["queue_db"] == f["queue_ui"] == 1) or f["draft_db"] or not u["held"]: bad("%s: the stopped message is not once in the held queue: %s held=%s" % (when, f, u["held"]))


@again
def failure(h, kind, lang, hold, reopen=False):
    """B1 to B4: storage cannot take the message back."""
    a = h.a; s, q, n = tok("f", "p"), tok("q", "p"), tok("n", "p"); text = "write the report " + s
    row = {"case": "%s %s, storage failure, %s, %s%s" % ("B4" if lang != "en" else "B1" if kind == "ongoing" else "B2", kind, lang, hold, ", app opened again before the repair" if reopen else ""), "token": s, "problems": []}; bad = row["problems"].append; note = row.setdefault("notes", []).append
    if lang != "en" or kind == "ongoing": restarted(h, lang if lang != "en" else None)
    else: h.new()
    h.fill(text, clear=True); time.sleep(.6); sql(a, TRIGGER); row["trigger"] = a.db("select sql from sqlite_master where name='fail_take_back'")[0][0]
    row.update(early(h, s, hold, tail=q)); settled(h, s, hold); cid = conv(a, s); want = SAY[lang]
    def judge(when):
        w, u = look(h, s, q); a.shot("%s-%s" % (s, when)); row[when] = [w, u]
        if CONTROL: row["result"] = "ERROR SHOWN" if u["error"] else "ERROR HIDDEN"; return
        if not (u["error"] or "").startswith(want) or "delete failed" not in (u["error"] or ""): bad("%s: the error is %r, alerts %s" % (when, u["error"], u["alerts"]))
        f = w[s]; box = text if kind == "ongoing" else ""
        if f["history"] != 1 or f["history_ui"] != 1 or f["cli"] or f["queue_db"] or f["queue_ui"]: bad("%s: the stopped message: %s" % (when, f))
        if u["box"] != box: bad("%s: the composer has %r" % (when, u["box"]))
        if w[q]["cli"] or not (w[q]["queue_db"] == w[q]["queue_ui"] == 1) or w[q]["history"] or not u["held"]: bad("%s: TAIL does not wait: %s held=%s" % (when, w[q], u["held"]))
    judge("failed"); time.sleep(15); judge("failed-15s-later")
    if CONTROL and not reopen: sql(a, "DROP TRIGGER fail_take_back"); note("queue after Stop: %s" % row["failed"][0][q]); done(h, row); es.recover(h); return
    if reopen:
        end(h, "quit"); s in json.dumps(h.ui()) or show(h, cid); time.sleep(2); w, u = look(h, s, q); a.shot(s + "-reopened"); row["reopened"] = [w, u]
        if w[s]["history"] != 1 or w[s]["cli"] or w[q]["queue_db"] != 1 or w[q]["cli"]: bad("reopened: %s %s" % (w[s], w[q]))
        if u["box"] != (text if kind == "ongoing" else ""): bad("reopened: the composer has %r" % u["box"])
    sql(a, "DROP TRIGGER fail_take_back"); sent = [s, q]
    if kind != "ongoing": h.fill("go on " + n); time.sleep(.4); sent = [n, q]
    if reopen: sent.reverse()  # A queue that came back after a restart is older than the next message: restoredQueueAppends in src/heldQueue.ts.
    before = len(h.events(None, "prompt")); x11_focus(h); x11.key(RETURN)
    try: a.until(lambda: all(h.events(t, "completed") for t in sent) and not h.ui()["queue"], 45, "answers"); h.idle()
    except AssertionError as e: bad("B3: " + str(e)[:160])
    time.sleep(2); w, u = look(h, s, q, n); a.shot(s + "-sent"); row["sent"] = [w, u]; row["prompts"] = [e["tokens"] for e in h.events(None, "prompt")[before:]]
    if [e["token"] for e in h.events(None, "prompt")[before:]] != sent: bad("B3: the order at the CLI is %s, not %s" % (row["prompts"], sent))
    if w[s]["history"] != (2 if kind == "ongoing" else 1) or w[q]["history"] != 1 or w[n]["history"] != (kind != "ongoing") or u["box"] or u["queue"]: bad("B3: %s, composer %r" % (w, u["box"]))
    if u["error"]: bad("B3: the error is still on the screen")
    if lang != "en": h.a.flags(**{"halv.language": "en"})
    end(h, "quit"); show(h, cid); time.sleep(2); w, u = look(h, s, q, n); row["sent_and_reopened"] = [w, u]
    if u["box"] or u["queue"] or any(x["draft_db"] for x in w.values()): bad("DELIVERED TEXT IS BACK after a restart: composer %r, queue %s" % (u["box"], u["queue"])); h.fill("", clear=True)
    row["result"] = "ERROR HIDDEN" if CONTROL else "ERROR SHOWN"; done(h, row)


def ordinary(h, kind, trigger=False):
    """C: Stop during a reply."""
    a = h.a; m, n = tok("c", "l"), tok("n", "p"); row = {"case": "C %s, Stop during a reply%s" % (kind, ", with the trigger" if trigger else ""), "token": m, "problems": []}; bad = row["problems"].append
    restarted(h) if kind == "ongoing" else h.new()
    if trigger: sql(a, TRIGGER)
    h.fill("first " + m, clear=True); time.sleep(.4); x11_focus(h); x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 4, 30, "first words"); h.aim(); h.js("q.log.length=0"); x11.click(); h.idle(); a.shot(m + "-stopped")
    for when in ("stopped", "stopped 10 s later"):
        time.sleep(1 if when == "stopped" else 10); w, u = look(h, m); row[when] = [w, u]
        if u["error"] or u["alerts"] or "delete failed" in a.text(): bad("%s: an error shows: %s" % (when, u["alerts"] or u["error"]))
        if w[m]["history"] != 1 or w[m]["history_ui"] != 1 or w[m]["cli"] != 1 or u["box"] or u["queue"]: bad("%s: %s composer %r" % (when, w[m], u["box"]))
    row["interrupted"] = len(h.events(m, "interrupted")); row["stop_in_page"] = h.js("return q.log.some(e=>e.ev==='click'&&e.label==='Stop response'&&e.trusted)")
    if h.events(m, "completed") or not row["stop_in_page"]: bad("GAP: the answer ended, or no click on Stop")
    if trigger: sql(a, "DROP TRIGGER fail_take_back")
    h.fill("next " + n); time.sleep(.3); x11.key(RETURN)
    try: h.answered(n)
    except AssertionError as e: bad("next Send: " + str(e)[:160])
    row["result"] = "NO ERROR" if not row["problems"] else "PROBLEM"; done(h, row)


def group_normal_slow(h, holds=("slow",)):
    for hold in holds:
        for kind in ("new", "live", "reopened"):
            for typed in (False, True): guard(h, normal, kind, typed, hold, "quit" if kind != "live" else "SIGKILL")
def group_normal(h):
    group_normal_slow(h, HOLDS)
    for kind in ("new", "reopened"):
        for typed in (False, True): guard(h, normal, kind, typed, "lock", "SIGKILL at once") if not typed else guard(h, normal, kind, typed, "lock", "SIGKILL")
def group_failure(h):
    hold = HOLDS[-1]; clean = lambda: sql(h.a, "drop trigger if exists fail_take_back")
    plan = [("ongoing", "en", hold), ("new", "en", hold), ("new", "en", hold, True)] if CONTROL else [("ongoing", "en", hold), ("new", "en", hold), ("ongoing", "pt-BR", hold), ("ongoing", "en", hold, True), ("new", "en", hold, True)]
    for c in plan:
        clean(); guard(h, failure, *c); clean(); h.a.slow()
        if ROWS[-1].get("result") == "GAP": h.a.flags(**{"halv.language": "en"}); time.sleep(.5); h.a.quit(); h.start(); time.sleep(3)
def group_ordinary(h): [guard(h, ordinary, *c) for c in (("new",), ("ongoing",), ("ongoing", True))]
def group_natural(h):
    """No lock and no wait: a click on Stop as soon as the page shows it. The CLI can have the prompt by then."""
    for _ in range(3): [guard(h, es.one, k, 0) for k in ("new", "ongoing")]
GROUPS = dict({"normal-slow": group_normal_slow}, normal=group_normal, failure=group_failure, ordinary=group_ordinary, natural=group_natural)


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); GROUPS[name](h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str)
    say("TABLE", CLI, "main" if CONTROL else "head")
    for r in ROWS: say("  %-4s %-78s %-14s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result", ""), "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS) else 0)
