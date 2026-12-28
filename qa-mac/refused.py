#!/usr/bin/env python3
"""refused.py <out> <Halv.app>: a refused Send of PR #474 on macOS, in the app built from the tested commit. It uses the driver of stop.py.
The refusal: a trigger in the SQLite file of the test profile makes the INSERT of the message fail. A short write lock holds the refusal
until the driver changed the view or typed new text. In a terminal, the fake CLI ends before it writes something."""
import json, os, shutil, sqlite3, subprocess as sp, time, traceback
import stop as m
from stop import H, DB, RETURN, ESC, KA, answered, box, check, cmd, convs, db, dismiss, events, fill, find, front, info, key, kill9, log, must, onboard, open_item, places, pid, pointer, press, profile, qax, quit_, refer, refs, seed_conversation, snap, start, state, tab, tabs, text, tree, ui, wait
CONTROL = os.environ.get("CONTROL") == "1"; ONLY = m.ONLY.split(","); SHOWN = {"disk": "qa refused: the disk", "terminal": "exited while opening", "workspace": "Workspace is busy in another"}


def sql(q):
    c = sqlite3.connect(DB, timeout=20, isolation_level=None)
    try: c.execute(q)
    finally: c.close()
def allow(): sql("drop trigger if exists qa_refuse")
def refuse(t): allow(); sql("create trigger qa_refuse before insert on messages when new.role='user' and new.content like '%%%s%%' begin select raise(abort,'qa refused: the disk'); end" % t)
def queues(): return {c: [(x["text"][:80], bool(x.get("referenceIds"))) for x in json.loads(q)] for c, q in db("select conversation_id,queue from held_queues")}
def reopened(): start("start again"); wait(lambda: box() or (press("AXButton", "I.ll start with my own question", 2) and None), 60, "composer"); time.sleep(4)
def show(rx):
    if any(m.re.search(rx, n) for r in tabs() for n in m.names(r)): tab(rx); return "tab"
    r = find("AXRow", rx) or find("AXButton", rx) or find("AXStaticText", rx); assert r, "no conversation " + rx; pointer("click", r, .3); time.sleep(2); return "sidebar"
def once(name, *toks, terminal=False):
    try: wait(lambda: all(any(e["ev"] == ("prompt" if terminal else "completed") for e in events(t)) for t in toks), 60, "answers")
    except AssertionError as e: log(e)
    time.sleep(3); f = {t: places(t)[0] for t in toks}; u = ui()
    check(name, all(w["cli"] == 1 and not w["queue_db"] and not w["composer"] and (terminal or w["history"] == 1) for w in f.values()) and not u["box"], {"places": f, "ui": u, "order": [e["token"] for e in events() if e["ev"] == "prompt" and e["token"] in toks]})


def inview(cli, kind):
    n = "%s: %s, refused in view" % (cli, kind); b = "qa3848%sv%s" % (cli[1], kind[0]); s = b + "s"; text_ = s + " write the report"
    seed_conversation(b + "p") if kind == "ongoing" else (open_item("Text conversation"), wait(box, 20, "composer"))
    refer(); fill(text_); time.sleep(1); before = refs(tree()); refuse(s); pointer("click", box()); key(RETURN); time.sleep(6); t = snap(s + "-refused"); w, u = places(s); allow()
    got = {"where": w, "ui": u, "references": refs(t), "before": before}
    if CONTROL: check(n + ": main loses the message", not (w["composer"] or w["queue_db"] or w["queue_ui"] or w["history"]), got); return
    check(n + ": text and reference are back once in the composer", u["box"] == text_ and refs(t) == before and before and not (w["history"] or w["queue_db"] or w["cli"]), got)
    check(n + ": the error is visible", SHOWN["disk"] in text(t)); pointer("click", box()); key(RETURN); once(n + ": the next Send delivers it once", s)
    p = [e for e in events(s) if e["ev"] == "prompt"]; check(n + ": it went out with the reference", bool(p) and p[-1]["quoted"], p)


def switch(cli, kind):
    n = "%s: Send in A (%s), view on B" % (cli, kind); b = "qa3848%sa%s" % (cli[1], kind[0]); s, bp, nx = b + "s", b + "bp", b + "np"; text_ = s + " write the report"; other = "text of B " + bp
    if kind == "ongoing": seed_conversation(b + "wp")
    if kind == "terminal": show("Terminal case 1")
    seed_conversation(bp); fill(other); time.sleep(1.5)
    if kind == "ongoing": show(b + "wp")
    elif kind == "terminal": show("Terminal case 1")
    else: open_item("Text conversation"); wait(box, 20, "composer")
    refer(); fill(text_); time.sleep(1); assert (box() or {}).get("value") == text_, box()
    r = wait(lambda: next((x for x in tabs() if any(bp in v for v in m.names(x))), None), 10, "tab of B"); front(); pointer("click", box()); c = None
    if kind == "terminal": open(H + "/.fake-term-refuse", "w").write("8")
    else: refuse(s); c = m.busy()
    t0 = time.time(); seen = None
    try:
        qax("key", RETURN, ""); time.sleep(.15); qax("click", r["x"] + r["w"] * .3, r["y"] + r["h"] / 2)
        while time.time() - t0 < (7 if c is None else 3.6):
            if (box() or {}).get("value") == other: seen = round(time.time() - t0, 2); break
    finally:
        if c: m.free(c)
    if kind == "terminal": wait(lambda: any(e["ev"] == "terminal refused" for e in events(s)), 20, "start of the CLI in the terminal"); time.sleep(9)
    time.sleep(5); t = snap(s + "-view-B"); u = ui(); q = queues(); w, _ = places(s); got = {"view on B after s": seen, "B": u, "queues": q, "where": w}
    if seen is None: check(n + ": GAP, B was not in view before the refusal", False, got)
    if CONTROL: info(n + ": main, view on B", got); allow(); check(n + ": main loses the message", not (w["composer"] or w["queue_db"] or w["queue_ui"] or w["history"] or w["draft_db"]), got); return
    check(n + ": the text of B did not change", u["box"] == other and not u["queue"], got)
    check(n + ": the message is once in the saved queue of A, with its reference", len(q) == 1 and len(list(q.values())[0]) == 1 and s in list(q.values())[0][0][0] and list(q.values())[0][0][1] and not (w["history"] or w["cli"]), got)
    a = list(q)[0] if q else None; title = db("select title from conversations where id=?", a)[0][0] if a else "?"; how = show(m.re.escape(title[:24])); t = snap(s + "-view-A"); w, u = places(s)
    check(n + ": A shows it once in the held queue, with the error", w["queue_ui"] == 1 and u["held"] and not u["box"] and SHOWN["terminal" if kind == "terminal" else "disk"] in text(t), {"opened by": how, "ui": u, "alerts": [x for r in t for x in m.names(r) if "refused" in x or "exited" in x][:4]})
    allow(); os.path.exists(H + "/.fake-term-refuse") and os.remove(H + "/.fake-term-refuse"); fill("go on " + nx); key(RETURN)
    if kind == "terminal":
        try: wait(lambda: any(e["ev"] == "prompt" for t_ in (s, nx) for e in events(t_)), 40, "prompt in the terminal")
        except AssertionError as e: log(e)
        time.sleep(6); f = {x: places(x)[0] for x in (s, nx)}; snap(s + "-next"); check(n + ": after the next Send each message is in one place", all(v["cli"] + max(v["queue_db"], v["queue_ui"]) + v["composer"] == 1 for v in f.values()), f)
    else: once(n + ": the next Send delivers each message once", s, nx)
    show(bp); u = ui(); check(n + ": the text of B is there at the end", u["box"] == other, u); fill("", clear=True); time.sleep(1)


def typed(cli, kind):
    n = "%s: typed after Send, %s, refused" % (cli, kind); b = "qa3848%st%s" % (cli[1], kind[0]); s, late = b + "s", b + "np"
    seed_conversation(b + "p") if kind == "ongoing" else (open_item("Text conversation"), wait(box, 20, "composer"))
    fill(s + " write the report"); time.sleep(.8); refuse(s); front(); c = m.busy()
    try: qax("key", RETURN, ""); time.sleep(.15); qax("text", "later " + late); time.sleep(.8)
    finally: m.free(c)
    time.sleep(6); t = snap(s + "-refused"); w, u = places(s); allow(); got = {"where": w, "ui": u}
    if CONTROL: check(n + ": main loses the message", not (w["composer"] or w["queue_db"] or w["queue_ui"] or w["history"]), got); fill("", clear=True); return
    check(n + ": the new text stays", u["box"] == "later " + late, got); check(n + ": the message waits once in the held queue, with the error", w["queue_db"] == w["queue_ui"] == 1 and u["held"] and not (w["history"] or w["cli"]) and SHOWN["disk"] in text(t), got)
    pointer("click", box()); key(RETURN); once(n + ": the next Send delivers each message once", s, late)


def queue(cli, kind, how):
    n = "%s: %s, refused queue message, then %s" % (cli, kind, how); b = "qa3848%sq%s" % (cli[1], kind[0]); first, q1, q2 = m.run_and_queue(kind, b, ("bs", "cp")); refuse(q1); nx = b + "np"
    assert not places(q1)[0]["history"], "the first answer ended before the trigger"; wait(lambda: any(e["ev"] == "completed" for e in events(first)), 70, "end of the first answer"); time.sleep(7)
    def look(when, error):
        t = snap(b + "-" + when); w, u = places(q1); w2, _ = places(q2); check(n + ": %s, it is once at the head of the held queue" % when, w["queue_db"] == w["queue_ui"] == 1 and u["queue"] and q1 in u["queue"][0] and u["held"] and not (w["cli"] or w["history"] or w["composer"]) and w2["queue_db"] == 1 and not w2["cli"], {"refused": w, "waiting": w2, "ui": u})
        if error: check(n + ": the error is visible", SHOWN["disk"] in text(t))
    look("refused", True); allow(); time.sleep(3); sent = sum(e["ev"] == "prompt" for e in events()); kill9() if how == "SIGKILL" else quit_(); reopened(); look("reopened", False)
    check(n + ": nothing went out by itself", sum(e["ev"] == "prompt" for e in events()) == sent); fill("go on " + nx, clear=bool(ui()["box"])); key(RETURN); once(n + ": the next Send delivers each message once", q1, q2, nx)


OWNER = []
def worktree(cli, new_text):
    if not OWNER: open_item("Text conversation"); wait(box, 20, "composer"); fill("!sleep 1500"); key(RETURN); time.sleep(5); snap("owner"); OWNER.append(1)
    n = "%s: Run in a new worktree%s" % (cli, ", new text in the composer" if new_text else ""); s = "qa3848%sw%dx" % (cli[1], new_text); late = "later qa3848%sw%dnp" % (cli[1], new_text); show("sleep 1500"); open_item("Text conversation"); wait(box, 20, "composer"); fill("!echo " + s); key(RETURN)
    wait(lambda: SHOWN["workspace"] in text(), 15, "refusal of the busy workspace"); time.sleep(2); snap(s + "-refused"); w, u = places(s); check(n + ": the refused text is back once", u["box"] == "!echo " + s and not (w["history"] or w["queue_db"]), {"where": w, "ui": u})
    if new_text: fill(late, clear=True); time.sleep(1)
    must("AXButton", "^Run in a new worktree$")
    try: wait(lambda: places(s)[0]["history"], 90, "message in the new worktree")
    except AssertionError as e: log(e)
    time.sleep(6); snap(s + "-worktree"); w, u = places(s); check(n + ": it ran once", w["history"] == 1 and not (w["composer"] or w["queue_db"] or w["draft_db"]), w); check(n + (": the new text stays" if new_text else ": the composer is empty"), u["box"] == (late if new_text else ""), u); fill("", clear=True); time.sleep(1)


def accepted(cli, kind):
    s = "qa3848%sg%ss" % (cli[1], kind[0]); seed_conversation(s[:-1] + "wp") if kind == "ongoing" else (open_item("Text conversation"), wait(box, 20, "composer")); refer(); fill(s + " write the report"); key(RETURN); once("%s: %s, no refusal: sent once, clean composer" % (cli, kind), s); t = snap(s); check("%s: %s, no refusal: nothing is left in the composer or the queue" % (cli, kind), not refs(t) and not ui()["queue"])


def terminals():
    """A terminal conversation that did not start yet: a copy of a text conversation row, written while the app is closed."""
    quit_(); c = sqlite3.connect(DB, timeout=20); cols = [r[1] for r in c.execute("pragma table_info(conversations)")]; r = dict(zip(cols, c.execute("select * from conversations where title like '%Hello%' limit 1").fetchone())); r.update({k: None for k in cols if "session_id" in k}); r.update(id="00000000-0000-4000-8000-000000000010", title="Terminal case 1", mode="agent", draft="")
    c.execute("insert into conversations(%s) values(%s)" % (",".join(cols), ",".join("?" * len(cols))), [r[k] for k in cols]); c.commit(); c.close(); reopened()


PLAN = [("inview", inview, "new"), ("inview", inview, "ongoing"), ("switch", switch, "ongoing"), ("switch", switch, "new"), ("typed", typed, "new"), ("typed", typed, "ongoing"), ("accepted", accepted, "new"), ("accepted", accepted, "ongoing"),
        ("queue", queue, "new", "SIGKILL"), ("queue", queue, "ongoing", "quit"), ("terminal", switch, "terminal"), ("worktree", worktree, 0), ("worktree", worktree, 1)]
def run(cli):
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); snap(cli + "-composer"); warm = "qa3848%swarmp" % cli[1]; m.send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); snap(cli + "-warm-up")
    for name, fn, *a in PLAN:
        if name not in ONLY: continue
        try:
            log("=====", name, *a); allow()
            if name == "terminal": terminals()
            fn(cli, *a)
        except Exception as e:
            traceback.print_exc(); check("%s: GAP, driver: %s %s" % (cli, name, a), False, str(e)); snap(name + "-error"); log(text()[:2500])
            if not pid(): check(name + ": the app is still running", False); reopened()
            try: fill("", clear=True)
            except Exception as x: log(x)
        allow()
    if "stop" in ONLY:
        for kind in ("new", "ongoing"):
            for ms in (0, 60):
                try: row = m.one(cli, kind, ms, True)
                except Exception as e: traceback.print_exc(); row = dict(label="%s %s %d" % (cli, kind, ms), problems=["driver: %s" % e], result="GAP")
                m.table.append(row); log("ROW", row["result"], row["label"], json.dumps({k: v for k, v in row.items() if k not in ("conversations", "messages_at_end", "click")}, ensure_ascii=False))
        m.typed_after_send(cli, "new")
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (m.O, cli)); m.alive(cli); quit_()


m.main(run)
