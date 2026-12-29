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
BUSY = "Workspace is busy in another conversation (QA). Use a separate worktree for parallel turns."
def refuse(t, say="qa refused: the disk"): allow(); sql("create trigger qa_refuse before insert on messages when new.role='user' and new.content like '%%%s%%' begin select raise(abort,'%s'); end" % (t, say))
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
    if kind == "terminal": show(TERM)
    seed_conversation(bp); fill(other); time.sleep(1.5)
    if kind == "ongoing": show(b + "wp")
    elif kind == "terminal": show(TERM)
    else: open_item("Text conversation"); wait(box, 20, "composer")
    refer(); fill(text_); time.sleep(1); (box() or {}).get("value") == text_ or (fill(text_, clear=True), time.sleep(1)); assert (box() or {}).get("value") == text_, box()
    r = wait(lambda: next((x for x in tabs() if any(bp in v for v in m.names(x))), None) or find("AXRow", bp), 10, "tab or sidebar row of B"); front(); pointer("click", box()); c = None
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
    check(n + ": the text of B did not change", u["box"] == other and not u["queue"] and not u["held"] and "qa refused" not in text(t), got)
    check(n + ": the message is once in the saved queue of A, with its reference", len(q) == 1 and len(list(q.values())[0]) == 1 and s in list(q.values())[0][0][0] and list(q.values())[0][0][1] and not (w["history"] or w["cli"]), got)
    a = list(q)[0] if q else None; title = db("select title from conversations where id=?", a)[0][0] if a else "?"; how = show(TERM if kind == "terminal" else m.re.escape(title[:24])); snap(s + "-view-A"); kind == "terminal" and uncover(n, other); assert (box() or {}).get("value") != other, "the driver did not reach A; saved places: %s" % places(s)[0]; t = snap(s + "-view-A-composer"); w, u = places(s)
    info(n + ": A shows the reason of the refusal", SHOWN["terminal" if kind == "terminal" else "disk"] in text(t)); check(n + ": A shows it once in the held queue", w["queue_ui"] == 1 and u["held"] and not u["box"], {"opened by": how, "ui": u, "alerts": [x for r in t for x in m.names(r) if "refused" in x or "exited" in x][:4]})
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


ERROR = "Halv could not open this window"; SCREENS = []
def error_screen(n, s, late):
    """True when the error screen replaced the app. The driver then reads the disk, presses the Retry button of that screen and looks for the new text."""
    if ERROR not in text(): return False
    drafts = lambda: db("select id,title,draft from conversations where coalesce(draft,'')<>''"); SCREENS.append(n)
    d = {"pid": pid(), "drafts_before_retry": drafts(), "answers": sum(e["ev"] == "completed" for e in events(s))}; must("AXButton", "^Retry$"); time.sleep(10); snap(s + "-after-retry"); back = ERROR not in text() and bool(tabs() or box())
    d.update(retry_opens_the_app=back, drafts_after_retry=drafts(), composer_after_retry=(box() or {}).get("value"))
    first = back and late and db("select title from conversations where draft like ?", "%" + late + "%")
    if first: d["opened_by"] = show(m.re.escape(first[0][0][:30])); snap(s + "-after-retry-first"); d["composer_in_first"] = (box() or {}).get("value")
    check(n + ": ERROR SCREEN", False, d)
    if not back: quit_(); reopened()
    if box() and box().get("value"): fill("", clear=True); time.sleep(1)
    return True


def worktree(cli, new_text, tag=""):
    n = "%s: Run in a new worktree%s" % (cli, ", new text in the composer" if new_text else "") + (" (round %s)" % tag if tag else ""); s = "qa3848%sw%d%ss" % (cli[1], new_text, "r" + tag if tag else ""); text_ = "write the report " + s; late = "later qa3848%sw%d%snp" % (cli[1], new_text, "r" + tag if tag else ""); seed_conversation("qa3848%sw%d%swp" % (cli[1], new_text, "r" + tag if tag else "")) if new_text else (open_item("Text conversation"), wait(box, 20, "composer")); fill(text_); time.sleep(.8); refuse(s, BUSY); pointer("click", box()); key(RETURN)
    wait(lambda: SHOWN["workspace"] in text(), 15, "refusal of the busy workspace"); time.sleep(3); snap(s + "-refused"); w, u = places(s); allow(); check(n + ": the refused text is back once", u["box"] == text_ and not (w["history"] or w["queue_db"]), {"where": w, "ui": u}); first = db("select title from conversations where draft like ?", "%" + s + "%")
    if new_text: fill(late, clear=True); time.sleep(1.5)
    must("AXButton", "^Run in a new worktree$")
    try: wait(lambda: any(e["ev"] == "completed" for e in events(s)), 90, "answer in the new worktree")
    except AssertionError as e: log(e)
    time.sleep(6); snap(s + "-worktree")
    if error_screen(n, s, late if new_text else ""): return
    w, u = places(s); check(n + ": it ran once", w["history"] == w["cli"] == 1 and not (w["composer"] or w["queue_db"] or w["draft_db"]), w)
    if new_text and u["box"] != late and first: info("opened the first conversation by", show(m.re.escape(first[0][0][:30]))); snap(s + "-first-conversation"); u = ui()
    check(n + (": the new text stays" if new_text else ": the composer is empty"), u["box"] == (late if new_text else ""), u); fill("", clear=True); time.sleep(1)


def accepted(cli, kind):
    s = "qa3848%sg%ss" % (cli[1], kind[0]); seed_conversation(s[:-1] + "wp") if kind == "ongoing" else (open_item("Text conversation"), wait(box, 20, "composer")); refer(); fill(s + " write the report"); key(RETURN); once("%s: %s, no refusal: sent once, clean composer" % (cli, kind), s); t = snap(s); check("%s: %s, no refusal: nothing is left in the composer or the queue" % (cli, kind), not refs(t) and not ui()["queue"])


TERM = r"qa3848.termp|^(Claude|Codex)( Code)? \d"
def uncover(n, other=None):
    """The ended terminal covers the composer. The user closes its pane."""
    if box() and box().get("value") != other: return
    press("AXButton", "^Close pane$", 4); time.sleep(2.5); seen = bool(box())
    if not seen: show(TERM)
    info(n + ": the ended terminal covered the composer", {"composer after Close pane": seen, "composer now": bool(box())}); snap("uncovered")


def terminals(cli):
    """A terminal conversation that waits for the next message: a text conversation with an answer, changed on disk while the app is closed."""
    tok = "qa3848%stermp" % cli[1]; seed_conversation(tok); quit_(); sql("update conversations set mode='agent' where id=(select conversation_id from messages where content like '%%%s%%' limit 1)" % tok); reopened(); info("terminal conversation", db("select id,title,mode from conversations"))


def restart(cli, still):
    """The app opens again after the refusal, with the ended pane still there. The CLI works again, or it still fails."""
    n = "%s: restart with the ended pane open, CLI %s" % (cli, "still fails" if still else "works again"); s = "qa3848%sz%ds" % (cli[1], still); text_ = s + " write the report"; flag = H + "/.fake-term-refuse"
    def look(k): t = snap(s + "-" + k); w, u = places(s); b = box(t); return {"where": w, "box": (b or {}).get("value"), "box_at": b and [round(b[x]) for x in "xywh"], "references": refs(t), "error": SHOWN["terminal"] in text(t), "held": u["held"], "refusals": sum(e["ev"] == "terminal refused" for e in events()), "starts": sum(e["ev"] == "start" for e in events())}
    def again(k): quit_(); start("start again"); time.sleep(6); how = show(TERM); time.sleep(6); return dict(look(k), opened_by=how)
    show(TERM); refer(); fill(text_); time.sleep(1); assert (box() or {}).get("value") == text_, box()
    open(flag, "w").write("1"); pointer("click", box()); key(RETURN); wait(lambda: any(e["ev"] == "terminal refused" for e in events(s)), 20, "start of the CLI in the terminal"); time.sleep(7)
    r = look("refused"); check(n + ": the text is back before the restart", r["box"] == text_ and not r["where"]["cli"], r)
    if not still: os.remove(flag)
    r = again("restarted"); kept = check(n + ": after the restart the text is in view once, not sent", r["box"] == text_ and r["where"]["composer"] == 1 and not (r["where"]["queue_db"] or r["where"]["cli"]), r); info(n + ": reference and error after the restart", {"references": r["references"], "error": r["error"]})
    if os.path.exists(flag): os.remove(flag)
    r = again("restarted-twice"); check(n + ": a second restart keeps it", r["box"] == text_ and not r["where"]["cli"], r)
    if not kept or r["box"] != text_: return
    pointer("click", box()); key(RETURN); time.sleep(12); clean = lambda r: r["where"]["cli"] == 1 and not (r["where"]["composer"] or r["where"]["queue_db"] or r["where"]["draft_db"])
    r = look("sent"); check(n + ": one Send delivers it once", clean(r), r)
    r = again("restarted-after-send"); check(n + ": nothing of it is left after the Send and a restart", clean(r), r)


PLAN = [("inview", inview, "new"), ("inview", inview, "ongoing"), ("switch", switch, "ongoing"), ("switch", switch, "new"), ("typed", typed, "new"), ("typed", typed, "ongoing"), ("accepted", accepted, "new"), ("accepted", accepted, "ongoing"),
        ("queue", queue, "new", "SIGKILL"), ("queue", queue, "ongoing", "quit"), ("terminal", switch, "terminal"), ("worktree", worktree, 0), ("worktree", worktree, 1), ("restartworks", restart, False), ("restartfails", restart, True)]
def run(cli):
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); snap(cli + "-composer"); warm = "qa3848%swarmp" % cli[1]; m.send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); snap(cli + "-warm-up")
    rounds = int(os.environ.get("ROUNDS", "0")); extra = [("worktree", worktree, k, str(r)) for r in range(2, rounds + 1) for k in (0, 1)]; deadline = time.time() + 95 * 60
    for name, fn, *a in PLAN + extra:
        if time.time() > deadline: info("stopped by the clock before", [name, *a]); break
        if name not in ONLY: continue
        try:
            log("=====", name, *a); allow()
            if name == "terminal" or name.startswith("restart"): terminals(cli)
            fn(cli, *a)
        except Exception as e:
            traceback.print_exc(); check("%s: GAP, driver: %s %s" % (cli, name, a), False, str(e)); snap(name + "-error"); log(text()[:2500])
            try: error_screen("%s: %s %s, in the driver error" % (cli, name, a), "qa3848", "later qa3848")
            except Exception as x: log("recovery:", x)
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
    info("error screens", {"seen": len(SCREENS), "rounds": rounds, "in": SCREENS})
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (m.O, cli)); m.alive(cli); quit_()


m.main(run)
