"""QA of PR #521 in the real Linux app with a fake CLI: a sent steer leaves only the draft of its own conversation.

A answers while the user sends one more message, and another conversation B can be on the screen when the send ends.
Every row checks the fields, the saved messages and the prompts of the CLI. Keys and clicks are real X11 events. The app is not changed.
`slow disk` holds the write lock of SQLite, so the message is at the CLI but the app still waits to save it."""
import json, os, shutil, subprocess, sys, time, traceback
import early_stop as es, lib, refused_send as rs
from early_stop import CLI, CONTROL, ONLY, RESULTS, RETURN, ROWS, check, guard, ongoing, tok, x11, x11_focus
from lib import KEY, OUT, install, say, sweep
from pr505 import REF, Row, answered, cite, entered, fresh, hit, last, lock_ok, names, pointer, send, wipe
from refused_send import allow, conv, held, refuse, row_at, show, sql

STEER = "Steer the current response"
TAIL = "then run the tests"
B_DRAFT, B_ANSWERED, B_NEW, B_NONE = "draft B", "answered conversation B", "new conversation", "A stays open"


def quiet(h): os.path.exists(h.a.home + "/.fake-steer-refuse") and os.remove(h.a.home + "/.fake-steer-refuse"); h.a.slow(); sql(h.a, "update conversations set workflow_mode='default' where workflow_mode='plan'")
def exact(h, text): return [e for e in h.events(None, "prompt") if e["body"].split("\n")[0].strip() == text]
def box(h): return (h.ui()["box"] or "").strip()


def file(h):
    """Types @READ and takes README.md from the list with the pointer."""
    h.fill("@READ"); el = h.a.until(lambda: h.js("return [...document.querySelectorAll('button')].find(b=>q.shown(b)&&b.innerText.trim().startsWith('README.md')&&b.innerText.includes('Reference this file'))??null"), 15, "README.md in the list")
    h.a.at(el[KEY]); h.a.until(lambda: "@{README.md}" in h.ui()["box"], 5, "file mention")


def other(h, start, answered_one):
    """B: an unsent text that starts with the words of the steer, one conversation reference and one file mention."""
    if answered_one: ongoing(h); cid = conv(h.a, last())
    else: fresh(h); cid = None
    d = tok("d", "s"); cite(h, "Beta"); h.fill(start + " for the summary, read "); file(h); h.fill("and " + d); time.sleep(2)
    text = start + " for the summary, read @{README.md} and " + d; u = h.ui(); assert u["box"].strip() == text and names(u) == ["Beta"], u
    return cid or conv(h.a, d), text, d


def arrived(r, text, cid, refs, during=None, files=None):
    """The CLI has this text once, in the right conversation, and the history has it once in the same one."""
    h = r.h; ps = exact(h, text); rows = [(c, m) for c, t, m in h.a.db("select conversation_id,content,mentions from messages where role='user' and content like ?", text.replace("%", "") + "%") if t.split("\n")[0].strip() == text]
    r.d.setdefault("cli", []).append([{k: e.get(k) for k in ("body", "refs", "steer", "during", "session")} for e in ps]); r.d.setdefault("history", []).append([[c == cid, m] for c, m in rows])
    if len(ps) != 1: r.bad("%r reached the CLI %d times" % (text[-24:], len(ps)))
    if len(rows) != 1: r.bad("%r is %d times in the history" % (text[-24:], len(rows)))
    if any(c != cid for c, _ in rows): r.bad("%r is saved in another conversation" % text[-24:])
    for e in ps:
        got = sorted(x[1:].split()[0] for x in e["refs"])
        if got != sorted(refs): r.bad("%r went out with the references %s, not %s" % (text[-24:], got, refs))
        if e.get("during") != during: r.bad("%r joined the answer %s, not %s" % (text[-24:], e.get("during"), during))
    if files is not None and rows and files not in (rows[0][1] or ""): r.bad("%r lost its file mention: %s" % (text[-24:], rows[0][1]))


def answering(h, r, m):
    h.fill("first " + m); time.sleep(.5); send(h); h.a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words")


def finish(r, ca, m, text, b, keep="", files="README.md"):
    """A on return, its next message, and then B with its own send."""
    h = r.h; a = h.a; answered(h, m)
    if b: r.view("B at the end", b[1], ["Beta"])
    if b or conv(a, m) != ca or r.d.get("left"): show(h, ca)
    r.view("A at the end", keep, [])
    if text: arrived(r, text, ca, ["Alpha"], during=m)
    if box(h) == keep:
        x = tok("n", "s"); h.fill((" " if keep else "") + "next message " + x); time.sleep(.5); send(h); answered(h, x); r.view("A after the next message", "", []); arrived(r, ((keep + " ") if keep else "") + "next message " + x, ca, [])
    else: wipe(h)
    if b:
        r.view("B later", b[1], ["Beta"], b[0])
        if box(h) == b[1]: send(h); answered(h, b[2]); arrived(r, b[1], b[0], ["Beta"], files=files); r.view("B after its send", "", [])
        else: wipe(h)
    r.clean(); r.end()


# 1, 2, 3 and 5. The steer goes to A and the user stays, or opens another conversation
def steer(h, to, slow, typed=False, layout=""):
    a = h.a; m, s = tok("m", "m"), tok("s", "p"); text = "change of plan " + s; r = Row(h, "%ssteer, %s%s%s" % (layout, to, ", slow disk" if slow else "", ", more text typed in A" if typed else ""), s)
    b = other(h, text, to == B_ANSWERED) if to in (B_DRAFT, B_ANSWERED) else None; ongoing(h); ca = conv(a, last()); answering(h, r, m); cite(h, "Alpha"); h.fill(text); time.sleep(.6)
    r.view("A before the steer", text, ["Alpha"]); r.d["button"] = h.label()
    if r.d["button"] != STEER: r.bad("GAP: the button is %r" % r.d["button"])
    p = pointer(h, b[0]) if b else None; h.js("q.log.length=0"); x11_focus(h)
    with held(a, slow) as lock:
        x11.key(RETURN); t0 = time.time()
        if typed: x11.type(" " + TAIL); a.until(lambda: box(h).endswith(TAIL), 4, "more text")
        else: entered(h)
        if b:
            hit(h, p)
            if not (slow and layout): a.until(lambda: box(h) == b[1], 4, "B in view")
        elif to == B_NEW:
            h.new()
            if slow: h.fill(text + " in the new one")
        r.d["B_in_view_s"] = round(time.time() - t0, 2)
        if slow:
            time.sleep(.5); r.d["during_the_send"] = {"box": box(h), "refs": names(h.ui()), "at_the_CLI": len(exact(h, text)), "saved": a.db("select count(*) from messages where content like ?", text + "%")[0][0]}; a.shot(s + "-during")
            if r.d["during_the_send"]["saved"]: r.bad("GAP: the message was saved before the view changed")
        lock["free"]()
        if b and slow and layout: a.until(lambda: box(h) == b[1], 6, "B in view")
    if slow: lock_ok(r, lock)
    a.until(lambda: exact(h, text), 15, "steer at the CLI"); time.sleep(2.2); r.d["answer_still_running"] = not h.events(m, "completed"); keep = TAIL if typed else ""
    if b: r.view("B after the steer", b[1], ["Beta"])
    elif to == B_NEW: r.d["left"] = True; r.view("B after the steer", text + " in the new one" if slow else "", [])
    else: r.view("A after the steer", keep, [])
    if to == B_NEW and slow: wipe(h)
    finish(r, ca, m, text, b, keep)


# 3b. How often a key lands between the end of the send and the redraw of the field
def pace(h, gap, rounds):
    """Several steers in one answer. After each Enter the user goes on typing with `gap` seconds between the keys."""
    a = h.a; r = None; seen = []; m = None
    for i in range(rounds):
        if i % 9 == 0:
            if m: answered(h, m)
            ongoing(h); m = tok("m", "l"); r = r or Row(h, "typing goes on after Enter, %d ms per key, %d steers" % (gap * 1000, rounds), m); answering(h, r, m)
        s = tok("s", "p"); text = "change of plan " + s; h.fill(text); time.sleep(.5); assert h.label() == STEER, h.label(); x11_focus(h); x11.key(RETURN)
        for c in " " + TAIL: time.sleep(gap); x11.key(ord(c))
        a.until(lambda: exact(h, text), 10, "steer at the CLI"); time.sleep(.6); u = box(h); seen.append("clean" if u == TAIL else "sent text stays" if u.startswith(text) else u); len(seen) == 1 + seen.index(seen[-1]) and a.shot(s + "-typed"); h.fill("", clear=True); time.sleep(.3)
        if len(exact(h, text)) != 1: r.bad("%s reached the CLI %d times" % (s, len(exact(h, text))))
    r.d["seen"] = {k: seen.count(k) for k in seen}; say("PACE", CLI, "control" if CONTROL else "head", gap, r.d["seen"])
    if set(seen) != {"clean"}: r.bad("the field: %s" % r.d["seen"])
    answered(h, m); r.clean(); r.end()


# 4. A refused steer
def refused(h, how, to):
    """plan: storage says that the conversation is in Plan mode, so the app refuses before the CLI. disk: SQLite refuses to save, with the text at the CLI. codex: `turn/steer` gives an error after 1.5 s."""
    a = h.a; m, s = tok("m", "m"), tok("s", "p"); text = "change of plan " + s; r = Row(h, "refused steer (%s), %s" % (how, to), s); b = other(h, text, False) if to == B_DRAFT else None; ongoing(h); ca = conv(a, last()); answering(h, r, m); cite(h, "Alpha"); h.fill(text); time.sleep(.6); p = pointer(h, b[0]) if b else None
    if how == "plan": sql(a, "update conversations set workflow_mode='plan' where id='%s'" % ca)
    if how == "disk": refuse(a, s)
    if how == "codex": open(a.home + "/.fake-steer-refuse", "w").close(); a.slow(turn_steer=1.5)
    h.js("q.log.length=0"); x11_focus(h); r.d["button"] = h.label()
    if r.d["button"] != STEER: r.bad("GAP: the button is %r" % r.d["button"])
    with held(a, how == "disk") as lock:
        x11.key(RETURN); entered(h)
        if b: hit(h, p); a.until(lambda: box(h) == b[1], 4, "B in view")
        time.sleep(.5); lock["free"]()
    time.sleep(3); words = {"plan": ["started before plan mode"], "disk": ["qa refused: the disk", "database is locked"], "codex": ["qa refused: the steer"]}[how]; r.d["error_on_screen"] = next((w for w in words if w in a.text().lower()), None); r.d["alerts"] = rs.alerts(h); r.d["at_the_CLI"] = len(exact(h, text)); allow(a); quiet(h)
    if not b and not r.d["error_on_screen"]: r.bad("GAP: the refusal is not on the screen")
    if how != "disk" and r.d["at_the_CLI"]: r.bad("GAP: the CLI had the text")
    if b: r.view("B after the refusal", b[1], ["Beta"]); show(h, ca)
    if how == "codex": return lost(h, r, ca, m, text, b)
    r.view("A after the refusal", text, ["Alpha"])
    if how == "disk":
        wipe(h)
        if b: show(h, b[0])
        finish(r, ca, m, None, b)
    else:
        r.d["answer_still_running"] = not h.events(m, "completed"); send(h); a.until(lambda: exact(h, text), 15, "second try"); time.sleep(1.5); r.view("A after the second try", "", []); r.d["left"] = bool(b)
        if b: show(h, b[0])
        finish(r, ca, m, text, b)


def lost(h, r, ca, m, text, b):
    """Codex answers `turn/steer` with an error. Records where the text is, on the screen and in storage, now, after the answer and after a new visit."""
    a = h.a
    def where(): u = h.ui(); return {"box": box(h), "refs": names(u), "queue": u["queueText"], "transcript": a.text().count(text) - sum(text in q for q in u["queueText"]), "history": a.db("select count(*) from messages where conversation_id=? and content like ?", ca, text + "%")[0][0], "draft": a.db("select draft from conversations where id=?", ca)[0][0], "cli": len(exact(h, text)), "alerts": rs.alerts(h)}
    r.d["refused_by_the_CLI"] = bool([e for e in h.events(m) if e["ev"] == "steer refused"]); r.d["now"] = where(); a.shot(r.t + "-refused-now"); answered(h, m); r.d["after_the_answer"] = where(); a.shot(r.t + "-refused-later"); h.new(); show(h, ca); time.sleep(.8); r.d["after_a_new_visit"] = where(); a.shot(r.t + "-refused-visit")
    if not r.d["refused_by_the_CLI"]: r.bad("GAP: the CLI did not refuse")
    if r.d["now"]["box"] != text and not r.d["now"]["queue"]: r.bad("the refused text is not in the field or in the queue of A")
    wipe(h)
    if b: r.view("B later", b[1], ["Beta"], b[0]); wipe(h)
    r.end()


# 5b. The file mention of the steer itself
def mention(h, to):
    """The steer of A has a file mention. It goes out once, and the next message of A, without a mention, does not carry it."""
    a = h.a; m, s = tok("m", "m"), tok("s", "p"); r = Row(h, "steer with a file mention, %s, slow disk" % to, s); b = other(h, "change of plan " + s, False) if to == B_DRAFT else None; ongoing(h); ca = conv(a, last()); answering(h, r, m); cite(h, "Alpha"); h.fill("change of plan " + s + " in "); file(h); time.sleep(.6); text = box(h); r.d["button"] = h.label(); p = pointer(h, b[0]) if b else None
    if r.d["button"] != STEER: r.bad("GAP: the button is %r" % r.d["button"])
    h.js("q.log.length=0"); x11_focus(h)
    with held(a) as lock:
        x11.key(RETURN); entered(h)
        if b: hit(h, p); a.until(lambda: box(h) == b[1], 4, "B in view")
        time.sleep(.5); lock["free"]()
    lock_ok(r, lock); a.until(lambda: exact(h, text), 15, "steer at the CLI"); time.sleep(2.2)
    if b: r.view("B after the steer", b[1], ["Beta"])
    else: r.view("A after the steer", "", [])
    finish(r, ca, m, None, b); rows = a.db("select mentions from messages where role='user' and content like ?", "change of plan " + s + " in %"); r.d["mentions"] = rows; n = a.db("select content,mentions from messages where conversation_id=? and role='user' and content like 'next message%'", ca); r.d["next"] = n
    if len(rows) != 1 or "README.md" not in (rows[0][0] or ""): r.bad("the steer lost its file mention: %s" % rows)
    if any(x[1] and "README" in x[1] for x in n): r.bad("the next message has the file of the steer: %s" % n)
    r.d["result"] = "GAP" if any("GAP" in x for x in r.d["problems"]) else "FAIL" if r.d["problems"] else "OK"


# 6. Workspace tabs off
def no_tabs(h):
    a = h.a; a.flags(**{"halv.feature-flags.v1": '{"workspaceTabs":false}'}); time.sleep(3); a.quit(); h.start(); time.sleep(3)
    def new():
        p = h.a.until(lambda: h.js("const e=[...document.querySelectorAll('button.sidebar-new-chat:not(.sidebar-new-project)')].find(q.shown);return e?q.rect(e):null"), 10, "New chat"); hit(h, p); time.sleep(1); a.until(lambda: h.js("return !!q.box()"), 10, "composer")
    h.new = new; n = h.js("return document.querySelectorAll('[data-workspace-tab-key]').length"); check("workspace tabs are off", n == 0, n); a.shot("tabs-off")


def loading(h, to):
    """B is chosen but still loads: a save of the draft of A waits for the disk and holds the storage of the app. A is on the screen, and its Send is pressed."""
    a = h.a; m, s = tok("m", "m"), tok("s", "p"); text = "change of plan " + s; r = Row(h, "tabs off: steer while %s loads" % to, s); b = other(h, text, to == B_ANSWERED); ongoing(h); ca = conv(a, last()); answering(h, r, m); cite(h, "Alpha"); h.fill(text[:-3]); time.sleep(1.2); p = pointer(h, b[0]); h.js("q.log.length=0"); x11_focus(h)
    with held(a) as lock:
        x11.type(text[-3:]); time.sleep(.9); hit(h, p); time.sleep(.5); r.d["screen_when_sent"] = [box(h), names(h.ui()), h.label()]; a.shot(s + "-loading"); q = h.js("return q.rect(q.box())"); hit(h, q); time.sleep(.1); x11.key(RETURN); entered(h); r.d["screen_after_Enter"] = box(h); time.sleep(.3); lock["free"]()
    lock_ok(r, lock)
    if r.d["screen_when_sent"][0] != text or r.d["screen_after_Enter"] not in (text, ""): r.bad("GAP: A was not on the screen when Enter arrived")
    if r.d["screen_when_sent"][2] != STEER: r.bad("GAP: the button was %r" % r.d["screen_when_sent"][2])
    time.sleep(4); r.d["at_the_CLI"] = [[e["steer"], e.get("during")] for e in exact(h, text)]; r.d["answer_still_running"] = not h.events(m, "completed"); r.view("B after the load", b[1], ["Beta"])
    if not r.d["at_the_CLI"]: r.bad("the steer did not reach the CLI")
    finish(r, ca, m, text, b)


CASES = {
    "slow": [(steer, B_DRAFT, True), (steer, B_ANSWERED, True), (steer, B_NEW, True)],
    "plain": [(steer, B_DRAFT, False), (steer, B_ANSWERED, False), (steer, B_NEW, False), (steer, B_NONE, False)],
    "typed": [(steer, B_NONE, True, True), (steer, B_NONE, False, True), (steer, B_DRAFT, True, True)],
    "pace": [(pace, .003, 18), (pace, .06, 18), (pace, .12, 9)],
    "repeat": [(steer, B_NONE, False, True)] * 10,
    "mention": [(mention, B_NONE), (mention, B_DRAFT)],
    "refused": [(refused, "plan", B_NONE), (refused, "disk", B_NONE), (refused, "disk", B_DRAFT)] + ([(refused, "codex", B_NONE), (refused, "codex", B_DRAFT)] if CLI == "codex" else []),
    "notabs": [(no_tabs,), (loading, B_ANSWERED), (loading, B_DRAFT), (steer, B_DRAFT, True, False, "tabs off: "), (steer, B_ANSWERED, True, False, "tabs off: "), (steer, B_DRAFT, False, False, "tabs off: "), (steer, B_ANSWERED, False, False, "tabs off: "), (steer, B_NEW, False, False, "tabs off: "), (steer, B_NONE, True, True, "tabs off: "), (steer, B_NONE, False, True, "tabs off: ")],
}


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); a = h.a; h.new() if not h.js("return !!q.box()") else None
        for name in ("Alpha", "Beta", "Gamma"):
            if REF: h.new()
            REF[name] = tok("r", "p"); h.fill(name + " ledger " + REF[name]); time.sleep(.5); x11.key(RETURN); h.answered(REF[name], 60); time.sleep(1.5)
        for part in ONLY:
            for fn, *args in CASES[part]:
                say("=====", part, fn.__name__, args); n = len(ROWS); guard(h, fn, *args); allow(a); quiet(h); time.sleep(.5)
                if any(r["result"] == "GAP" for r in ROWS[n:]) and fn is not no_tabs:
                    say("one more try")
                    try: h.new(); wipe(h)
                    except Exception as e: say("clean:", str(e)[:200])
                    guard(h, fn, *args); allow(a); quiet(h)
        check("the app is still running", bool(a.pids())); check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", CLI, "control" if CONTROL else "head")
    for r in ROWS: say("  %-4s %-70s %s" % ("PASS" if r["result"] == "OK" else r["result"], r["case"], "; ".join(r["problems"])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
