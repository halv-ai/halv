"""QA of PR #474: a refused message goes back to the composer or to the queue. Real Linux app, fake CLI, real SQLite.

A refusal comes from SQLite itself: a trigger refuses one user message, or another process holds the write lock for
more than the busy timeout of the app. The terminal refusals come from a CLI that ends. Nothing in the page is replaced."""
import early_stop as E
from early_stop import *

BUSY = "Workspace is busy in another conversation (QA). Use a separate worktree for parallel turns."
PLAIN = "QA storage refused this message"
RUN = "//*[@data-message-action='run-in-new-worktree']"
TITLES = {}


def refuse(a, token, why=PLAIN):
    c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None); c.execute("drop trigger if exists qa_refuse")
    c.execute("create trigger qa_refuse before insert on messages when new.role='user' and new.content like '%%%s%%' begin select raise(abort,'%s'); end" % (token, why)); c.close()


def allow(a): c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None); c.execute("drop trigger if exists qa_refuse"); c.close()


def errors(h):
    """Visible lines that tell the user about the refusal."""
    return h.js("""const rx=/QA storage refused|database is locked|workspace is busy|terminal exited|not become ready|could not be delivered|failed to open|do not support|Process exited/i,w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT),r=[];
      while(w.nextNode()){const n=w.currentNode,e=n.parentElement;if(rx.test(n.data)&&q.shown(e)&&!['SCRIPT','STYLE','TEXTAREA'].includes(e.tagName))r.push(n.data.trim().slice(0,240))} return [...new Set(r)]""")


def tui(a, mode): open(a.home + "/.fake-tui", "w").write(mode)
def order(h, *toks): return [e["token"] for e in h.events(None, "prompt") if e["token"] in toks]
def once(w): return w["cli"] == 1 and w["history"] == 1 and not (w["composer"] or w["queue_ui"] or w["queue_db"] or w["draft_db"])
def start(h, kind): ongoing(h) if kind == "ongoing" else h.new()
def enter(h): x11_focus(h); x11.key(RETURN)
def wait_error(h, seconds=25): h.a.until(lambda: errors(h), seconds, "a visible error")


def save(name, ok, d, h, shot): check(name, ok, d); h.a.shot(shot)


def resend(h, name, s, quoted):
    enter(h); h.answered(s, 40); time.sleep(1); w, u = h.where(s); p = h.events(s, "prompt")
    check(name + ": the resend goes out once and the field is clean", once(w) and u["box"] == "" and not u["chips"] and not u["queue"], {"where": w, "ui": u})
    if quoted: check(name + ": the resend has the reference", bool(p) and p[-1]["quoted"], p[-1:])


# --- 1
def normal(h):
    for kind in ("new", "ongoing"):
        for ref in (False, True): guard(h, send_ok, kind, ref)


def send_ok(h, kind, ref):
    s = tok("o", "s"); name = "1 normal send, %s%s" % (kind, " + reference" if ref else ""); start(h, kind)
    if ref: refer(h, TITLES["A"])
    h.fill("write the report " + s, clear=not ref); time.sleep(.5); enter(h); h.a.until(lambda: h.events(s, "piece"), 30, "first words"); w, u = h.where(s)
    check(name + ": the field is clean while the answer runs", u["box"] == "" and not u["chips"] and not u["queue"], u)
    h.answered(s); time.sleep(1.2); w, u = h.where(s); save(name + ": one message at the CLI and in the history, clean field, no error", once(w) and u["box"] == "" and not u["chips"] and not errors(h), {"where": w, "ui": u, "errors": errors(h)}, h, "normal-" + s)
    if ref: check(name + ": it has the reference", h.events(s, "prompt")[-1]["quoted"], h.events(s, "prompt")[-1])


# --- 2
def refused(h):
    for kind in ("new", "ongoing"):
        for how, extra in (("trigger", ""), ("trigger", "reference"), ("lock", "reference")): guard(h, back, kind, how, extra)


def image(h):
    for kind in ("new", "ongoing"): guard(h, back, kind, "image", "image")


def back(h, kind, how, extra):
    a = h.a; s = tok("r", "s"); text = "write the report " + s; name = "2 refused (%s), %s%s" % (how, kind, ", with %s" % extra if extra else ""); start(h, kind)
    if extra: refer(h, TITLES["A"])
    if extra == "image": say("image by", attach(h))
    h.fill(text, clear=not extra); time.sleep(.8); before = h.ui(); a.shot("before-" + s); c = None
    if how == "trigger": refuse(a, s)
    if how == "lock": c = lock_db(a)
    try:
        t = time.time(); enter(h); wait_error(h, 30)
        say(name, "error after %.1f s" % (time.time() - t))
        if c: time.sleep(1)
    finally:
        if c: c.execute("rollback"); c.close()
    h.idle(); time.sleep(2.5); w, u = h.where(s); err = errors(h); d = {"before": before["chips"], "where": w, "ui": u, "errors": err}
    save(name + ": the text is back in the field, one time", u["box"] == text and w["composer"] == 1 and not w["queue_ui"] and not w["queue_db"] and not w["cli"] and not w["history"], d, h, "refused-" + s)
    if extra: check(name + ": the attachment and the reference are back", sorted(u["chips"]) == sorted(before["chips"]), [before["chips"], u["chips"]])
    check(name + ": the error is visible", bool(err), err); allow(a)
    if u["box"] != text: return
    if extra == "image":  # These CLIs refuse every image, so the user takes it out.
        for b in h.js("return [...document.querySelectorAll('button[aria-label=\"Remove qa-image.png\"]')].filter(q.shown)"): h.a.at(b[KEY])
        time.sleep(.5)
    resend(h, name, s, bool(extra))


# --- 3
def newer(h):
    for kind in ("new", "ongoing"):
        for how in ("trigger", "lock"): guard(h, typed_after, kind, how)


def typed_after(h, kind, how):
    """The disk is slow, the user types the next message, then storage refuses the first one."""
    a = h.a; s, n = tok("t", "s"), tok("u", "p"); name = "3 new text after a send that is refused (%s), %s" % (how, kind); start(h, kind)
    refer(h, TITLES["A"]); h.fill("write the report " + s); time.sleep(.8); x11_focus(h); armed = h.arm("l!=='Send message'")
    if how == "trigger": refuse(a, s)
    c = lock_db(a)
    try:
        x11.key(RETURN); h.seen(armed); x11.type("later " + n); a.shot("typed-" + s)
        if how == "trigger": time.sleep(1)
        else: wait_error(h, 30); time.sleep(.5)
    finally: c.execute("rollback"); c.close()
    wait_error(h, 30); time.sleep(4); w, u = h.where(s); wn, _ = h.where(n); err = errors(h); d = {"refused": w, "new": wn, "ui": u, "errors": err}
    save(name + ": the new text stays in the field", u["box"] == "later " + n and not wn["cli"] and not wn["history"], d, h, "newer-" + s)
    check(name + ": the refused message is in the queue, one time", w["queue_ui"] == w["queue_db"] == 1 and not (w["composer"] or w["history"] or w["cli"] or w["draft_db"]), w)
    check(name + ": the error is visible", bool(err), err); allow(a); enter(h)
    try: h.answered(s, 40); h.answered(n, 40); a.until(lambda: not h.ui()["queue"], 20, "empty queue"); h.idle()
    except AssertionError as e: say(str(e)[:200])
    time.sleep(1); w, u = h.where(s); wn, _ = h.where(n); p = h.events(s, "prompt")
    save(name + ": the next Send delivers both, one time each, the refused one first", once(w) and once(wn) and order(h, s, n) == [s, n], {"order": order(h, s, n), "refused": w, "new": wn, "ui": u}, h, "newer-sent-" + s)
    check(name + ": the refused message still has its reference", bool(p) and p[-1]["quoted"], p[-1:])


# --- 4
def queue(h):
    for kind in ("new", "ongoing"):
        for ref in (False, True): guard(h, queue_refused, kind, ref)


def queue_refused(h, kind, ref):
    a = h.a; m, q1, q2, n = tok("a", "w"), tok("b", "s"), tok("c", "p"), tok("d", "p"); name = "4 refused queue message, %s%s" % (kind, ", with reference" if ref else "")
    restarted(h) if kind == "ongoing" else h.new()
    h.fill("first " + m); x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words")
    if ref: refer(h, TITLES["A"])
    enqueue(h, q1); enqueue(h, q2); refuse(a, q1); u0 = h.ui(); a.shot("queue-before-" + q1)
    h_done = lambda: h.events(m, "completed"); a.until(h_done, 60, "end of the first answer"); wait_error(h, 30); time.sleep(4)
    w1, u = h.where(q1); w2, _ = h.where(q2); err = errors(h); rows = [x["text"] for r in a.db("select queue from held_queues") for x in json.loads(r[0])]; d = {"queue before": u0["queue"], "refused": w1, "waiting": w2, "saved queue": rows, "ui": u, "errors": err}
    save(name + ": it stays first in the queue, with no copy", len(u["queueText"]) == 2 and q1 in u["queueText"][0] and q2 in u["queueText"][1] and w1["queue_db"] == w2["queue_db"] == 1 and not any(w[k] for w in (w1, w2) for k in ("composer", "history", "cli", "draft_db")) and len(rows) == 2 and q1 in rows[0], d, h, "queue-refused-" + q1)
    check(name + ": the error is visible", bool(err), err); allow(a); h.fill("go on " + n, clear=True); time.sleep(.3); enter(h)
    try:
        for x in (q1, q2, n): h.answered(x, 60)
        a.until(lambda: not h.ui()["queue"], 20, "empty queue"); h.idle()
    except AssertionError as e: say(str(e)[:200])
    time.sleep(1); f = {x: h.where(x)[0] for x in (q1, q2, n)}; o = order(h, q1, q2, n)
    save(name + ": the resend delivers each message once, the refused one first", all(once(w) for w in f.values()) and o[:1] == [q1] and len(o) == 3, {"order": o, "names": {q1: "refused", q2: "waiting", n: "new"}, "places": f}, h, "queue-sent-" + q1)
    if ref: p = h.events(q1, "prompt"); check(name + ": it still has its reference", bool(p) and p[-1]["quoted"], p[-1:])


# --- 5
def as_agent(h, **columns):
    """The conversation on the screen becomes an agent conversation, as after Continue in terminal and the end of that terminal."""
    a = h.a; id = a.db("select id from conversations order by created_at desc, rowid desc limit 1")[0][0]; a.quit()
    c = sqlite3.connect(a.db_path); v = dict(mode="agent", **columns); c.execute("update conversations set %s where id=?" % ",".join(k + "=?" for k in v), [*v.values(), id]); c.commit(); c.close()
    h.start(); a.until(lambda: h.js("return !!q.box()"), 20, "composer"); time.sleep(2); say("agent conversation", a.db("select id,title,mode,agent_backend from conversations where id=?", id)); return id


def terminal(h):
    for ref in (False, True): guard(h, no_terminal, ref)
    if CLI == "claude": guard(h, enter_fails)


def ended(h, s, name, before):
    """The CLI ended. What the user sees first, and after Close pane."""
    a = h.a; time.sleep(3); w0, u0 = h.where(s); e0 = errors(h); a.shot("terminal-ended-" + s)
    say("INFO", name, "before Close pane", json.dumps({"composer visible": u0["box"] is not None, "where": w0, "errors": e0}, ensure_ascii=False))
    if u0["box"] is None: a.click("//button[normalize-space(.)='Close pane']"); a.until(lambda: h.js("return !!q.box()"), 15, "composer after Close pane"); time.sleep(1.5)
    w, u = h.where(s); e1 = errors(h); d = {"where": w, "ui": u, "chips before": before["chips"], "errors before": e0, "errors after": e1}; a.dump("terminal-" + s)
    a.shot("terminal-back-" + s); return w, u, e0, e1, d


def no_terminal(h, ref):
    a = h.a; s = tok("x", "s"); text = "write the report " + s; name = "5 terminal that does not open%s" % (", with reference" if ref else ""); ongoing(h); as_agent(h); tui(a, "exit")
    if ref: refer(h, TITLES["A"])
    h.fill(text, clear=not ref); time.sleep(.8); before = h.ui(); a.shot("terminal-before-" + s); enter(h); a.until(lambda: errors(h), 25, "error"); w, u, e0, e1, d = ended(h, s, name, before)
    check(name + ": the error is visible", any("failed to open" in e for e in e0), e0)
    check(name + ": the message is back in the field, one time", u["box"] == text and w["composer"] == 1 and not (w["queue_ui"] or w["queue_db"] or w["history"]), d); check(name + ": the reference is back", u["chips"] == before["chips"], u["chips"]); tui(a, "ok")
    if u["box"] != text: return
    enter(h); a.until(lambda: h.prompts(s), 30, "message in the terminal"); time.sleep(4); w, u = h.where(s); p = h.events(s, "prompt")
    save(name + ": the resend opens the terminal with the message, one time", w["cli"] == 1 and not (w["composer"] or w["queue_ui"] or w["queue_db"] or w["draft_db"]) and p[-1]["quoted"] == ref, {"where": w, "ui": u, "prompt": p[-1]}, h, "terminal-sent-" + s)


def enter_fails(h):
    """Observation: Kimi gets the text as typed input. The CLI ends after the text and before Enter."""
    a = h.a; s = tok("y", "s"); text = "write the report " + s; name = "observation, the terminal gets the text and ends before Enter"; b = a.home + "/.qa/bin/"
    shutil.copy(b + "claude", b + "kimi"); os.makedirs(a.home + "/.kimi", exist_ok=True)
    for f in ("auth.json", "credentials.json"): open(a.home + "/.kimi/" + f, "w").write("{}")
    ongoing(h); as_agent(h, agent_backend="kimi_session", model="kimi-cli/kimi-for-coding", agent_session_model="kimi-for-coding"); tui(a, "die")
    h.fill(text, clear=True); time.sleep(.8); before = h.ui(); enter(h); a.until(lambda: errors(h), 25, "error"); w, u, e0, e1, d = ended(h, s, name, before); typed = h.events(s, "typed")
    check(name + ": the message is back, one time", len(typed) == 1 and u["box"] == text and w["composer"] == 1, d); check(name + ": an error is visible", bool(e0 + e1), [e0, e1]); tui(a, "ok")
    if u["box"] != text: return
    enter(h); time.sleep(12); w, u = h.where(s); say("INFO", name, "after the resend", json.dumps({"where": w, "ui": u, "typed": len(h.events(s, "typed")), "prompts": h.prompts(s)})); a.shot("enter-fails-resend-" + s)


# --- 6: the cases of PR #467 on this head
def stop(h):
    for n in range(2):
        for kind in ("new", "ongoing"):
            for ms in (0, 60, 150): guard(h, one, kind, ms)
    for kind in ("new", "ongoing"): guard(h, later, kind, 0, True); guard(h, one, kind, 60, "reference", TITLES["A"])


# --- extra: steer and new worktree
def steer(h):
    guard(h, steer_refused)


def steer_refused(h):
    a = h.a; m, s = tok("e", "w"), tok("f", "p"); ongoing(h); h.fill("first " + m); x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words"); refuse(a, s); h.fill("steer " + s); time.sleep(.4); l = h.label(); enter(h); time.sleep(3); w, u = h.where(s); err = errors(h); a.shot("steer-" + s); allow(a)
    d = {"button": l, "where": w, "ui": u, "errors": err}
    if w["cli"]: say("INFO steer: the CLI got it before storage refused it", json.dumps(d)); time.sleep(3); return
    check("refused steer: the text stays in the field", u["box"] == "steer " + s and w["composer"] == 1 and bool(err), d); h.a.until(lambda: h.events(m, "completed"), 60, "end"); time.sleep(1)


def worktree(h):
    for case in ("reference B", "new text", "new text, refused again", "nothing"): guard(h, new_worktree, case)


def new_worktree(h, case):
    a = h.a; s, n = tok("k", "s"), tok("n", "p"); text = "write the report " + s; name = "worktree retry, " + case; h.new(); refer(h, TITLES["A"]); h.fill(text); time.sleep(.8); refuse(a, s, BUSY); enter(h); wait_error(h); time.sleep(2.5); w, u = h.where(s); err = errors(h)
    save(name + ": the text and reference A are back, with the error", u["box"] == text and len(u["chips"]) == 1 and TITLES["A"] in u["chips"][0] and w["composer"] == 1 and bool(err), {"where": w, "ui": u, "errors": err}, h, "busy-" + s)
    refuse(a, s) if case.endswith("again") else allow(a)
    if case == "reference B": x11_focus(h); h.fill(" "); refer(h, TITLES["B"]); h.fill(text, clear=True); time.sleep(.8)
    if case.startswith("new text"): h.fill("newer " + n, clear=True); time.sleep(.8)
    u0 = h.ui(); say(name, "before the click", json.dumps(u0, ensure_ascii=False), "text unchanged:", u0["box"] == text); a.shot("busy-ready-" + s); a.click(RUN)
    if case.endswith("again"): time.sleep(12)
    else: h.answered(s, 60)
    time.sleep(3); w, u = h.where(s); wn, _ = h.where(n); p = h.events(s, "prompt"); refs = {k: bool(p) and t in p[-1]["tokens"] for k, t in (("A", TITLES["tokA"]), ("B", TITLES["tokB"]))}
    d = {"where": w, "new": wn, "ui": u, "references sent": refs, "errors": errors(h), "projects": a.db("select id,title,workspace_id from conversations order by rowid desc limit 1")}; a.shot("busy-after-" + s)
    if case == "reference B":
        check(name + ": the message goes out once with A", w["cli"] == 1 and w["history"] == 1 and refs["A"], d)
        say("INFO", name, "B in the field:", any(TITLES["B"] in c for c in u["chips"]), "B sent:", refs["B"], "message still in the field:", w["composer"])
    elif case == "new text": check(name + ": the message goes out once and the new text stays", w["cli"] == 1 and w["history"] == 1 and u["box"] == "newer " + n and not wn["cli"], d)
    elif case == "nothing": check(name + ": the message goes out once with A, clean field", once(w) and refs["A"] and u["box"] == "" and not u["chips"], d)
    else:
        check(name + ": the new text stays in the field", u["box"] == "newer " + n and not wn["cli"], d)
        check(name + ": the refused message is in one place, with an error", w["composer"] + max(w["queue_ui"], w["queue_db"]) == 1 and not w["cli"] and not w["history"] and bool(d["errors"]), d); allow(a)
    if u["box"]: h.fill("", clear=True)
    for b in h.js("return [...(q.box().closest('form')??document).querySelectorAll('button[aria-label^=\"Remove \"]')].filter(q.shown)"): h.a.at(b[KEY]); time.sleep(.3)


_recover = E.recover
def recover(h): allow(h.a); tui(h.a, "ok"); _recover(h)
E.recover = recover

if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = profile(); a = h.a
        for k in "AB":
            w = tok("h", "p"); h.new() if k == "B" or not h.js("return !!q.box()") else None
            h.fill("hello %s " % k + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(1); TITLES[k] = a.db("select title from conversations where title like ?", "%" + w + "%")[0][0]; TITLES["tok" + k] = w
        a.shot("warm-up"); say("titles", TITLES, a.db("select id,title,project_id,mode,agent_backend from conversations"))
        for fn in (normal, refused, image, newer, queue, terminal, steer, worktree, stop):
            if ONLY and fn.__name__ not in ONLY: continue
            say("=====", fn.__name__); fn(h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); table(); bad = [n for n, ok in RESULTS if not ok] + [r["case"] + ": " + "; ".join(r["problems"]) for r in ROWS if r["problems"]]
    say("SUMMARY", CLI, "control" if CONTROL else "head", "checks", sum(ok for _, ok in RESULTS), "of", len(RESULTS), "rows", sum(not r["problems"] for r in ROWS), "of", len(ROWS))
    for b in bad: say("  FAILED:", b)
    sys.exit(1 if bad and not CONTROL else 0)
