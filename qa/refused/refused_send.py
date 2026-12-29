"""QA of PR #474: a refused Send keeps the message, in the real Linux app with a fake CLI.

The app is not changed. A Send is refused in one of these ways:
  disk      a trigger in the SQLite file of the test profile makes the INSERT of the message fail
  busy      another process holds the write lock of SQLite for more than the 5 s that the app waits
  image     Claude Code and Codex conversations refuse each image
  workspace the trigger answers with the text of a busy workspace, which is what the app looks for
  terminal  the CLI in the terminal ends before it writes something
For `disk`, a short write lock holds the refusal until the driver changed the view or typed new text."""
import contextlib, json, os, shutil, sqlite3, subprocess, sys, time, traceback
import lib, early_stop as es
from lib import KEY, OUT, install, say, sweep
from early_stop import CLI, CONTROL, ESCAPE, ONLY, RESULTS, RETURN, ROWS, attach, check, guard, lock_db, ongoing, refer, restarted, enqueue, tok, verdict, x11, x11_focus

ERRORS = {"disk": "qa refused: the disk", "busy": "database is locked", "image": "do not support image", "workspace": "Workspace is busy in another", "terminal": "exited while opening"}
TITLE = [None]


def sql(a, *lines):
    c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None)
    try: [c.execute(l) for l in lines]
    finally: c.close()
BUSY = "Workspace is busy in another conversation (QA). Use a separate worktree for parallel turns."
def refuse(a, *toks, say="qa refused: the disk"):
    allow(a); sql(a, "create trigger qa_refuse before insert on messages when new.role='user' and (%s) begin select raise(abort,'%s'); end" % (" or ".join("new.content like '%%%s%%'" % t for t in toks), say))
def allow(a): sql(a, "drop trigger if exists qa_refuse")


@contextlib.contextmanager
def held(a, on=True):
    c = lock_db(a) if on else None; h = {"since": time.time()}
    def free():
        nonlocal c
        if c: c.execute("rollback"); c.close(); c = None; h["for"] = round(time.time() - h["since"], 2)
    h["free"] = free
    try: yield h
    finally: free()


def queues(a, cid=None): return {c: json.loads(q) for c, q in a.db("select conversation_id,queue from held_queues") if cid in (None, c)}
def conv(a, t):
    """The conversation of a token: by its messages, its title, its queue or its draft."""
    k = "%" + t + "%"; r = a.db("select c.id from conversations c where c.title like ? or c.draft like ? or exists(select 1 from messages m where m.conversation_id=c.id and m.content like ?) or exists(select 1 from held_queues q where q.conversation_id=c.id and q.queue like ?) order by c.rowid desc", k, k, k, k)
    return r[0][0] if r else None
def error(h, how): return ERRORS[how].lower() in h.a.text().lower()
def alerts(h): return h.js("return [...document.querySelectorAll('[role=alert]')].filter(q.shown).map(e=>e.innerText.slice(0,200))")


def tab_at(h, cid): return h.js("const e=[...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].find(e=>e.getAttribute('data-workspace-tab-key')==='conversation:'+arguments[0]&&q.shown(e));if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width*.35,r.y+r.height/2]", cid)
def row_at(h, cid): return h.js("const e=[...document.querySelectorAll('.project-tree-root [role=treeitem]')].find(e=>(e.dataset.treeKey??'').includes(arguments[0])&&!(e.dataset.treeKey??'').startsWith('more:')&&q.shown(e));if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return [r.x+r.width*.4,r.y+Math.min(r.height,28)/2]", cid)
def show(h, cid):
    """Opens a conversation with the pointer: by its tab, the More menu or the sidebar."""
    a = h.a; p = tab_at(h, cid)
    if p: x11.move(*h.screen(p)); time.sleep(.15); x11.click(); time.sleep(1.2); return "tab"
    p = row_at(h, cid)
    if p: x11.move(*h.screen(p)); time.sleep(.2); x11.click(); time.sleep(1.5); return "sidebar row"
    m = a.find("//*[@data-workspace-tab-more][not(@disabled)]")
    if m:
        a.at(m[0]); time.sleep(.5); e = a.find("//*[@data-more-tab-key='conversation:%s']" % cid)
        if e: a.at(e[0]); time.sleep(1.2); return "More menu"
        x11.key(es.ESCAPE); time.sleep(.3)
    title = a.db("select title from conversations where id=?", cid)[0][0]
    e = h.js("const t=arguments[0];return [...document.querySelectorAll('span,div,p,button')].filter(e=>q.shown(e)&&!e.closest('[data-workspace-tab-strip]')&&!e.closest('main form')&&!e.children.length&&(e.textContent.trim()===t||(e.textContent.trim().length>8&&t.startsWith(e.textContent.trim().replace('…','')))))[0]??null", title)
    assert e, "the conversation %r is not on the screen" % title; a.at(e[KEY]); time.sleep(1.5); return "sidebar"


def settle(h, s, text, row, chips, how, box_text="", in_queue=False, away=False):
    """The checks of one refused message in the view of its conversation."""
    w, u = h.where(s); row.update(where=w, ui=u, result=verdict(w, u), error=error(h, how), alerts=alerts(h)); p = row["problems"]
    if row["result"] != "BACK": p.append(row["result"])
    if not row["error"]: row.setdefault("notes", []).append("A has no reason of the refusal, only the notice of the queue") if away else p.append("no visible error")
    if in_queue:
        if not (w["queue_db"] == w["queue_ui"] == 1 and not w["composer"]): p.append("not once in the queue: %s" % w)
        if not u["held"]: p.append("no notice that the queue waits")
        if u["box"] != box_text: p.append("the composer has %r" % u["box"])
    else:
        if u["box"] != text or w["queue_db"]: p.append("the composer has %r" % u["box"])
        if sorted(u["chips"]) != sorted(chips): p.append("chips came back as %s, not %s" % (u["chips"], chips))
    return w, u


def done(h, row):
    ROWS.append(row); say("ROW", "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False))


def after(h, row, *toks, terminal=False):
    """After the next Send each message reached the CLI and the history once."""
    a = h.a
    try: a.until(lambda: all(h.events(t, "prompt" if terminal else "completed") for t in toks), 45, "answers to %s" % (toks,))
    except AssertionError as e: row["problems"].append("next Send: " + str(e)[:160])
    time.sleep(1.5); f = {t: h.where(t)[0] for t in toks}; u = h.ui(); row["after"] = f; row["order"] = [e["token"] for e in h.events(None, "prompt") if e["token"] in toks]
    for t, w in f.items():
        if w["cli"] != 1 or w["queue_db"] or w["composer"] or (not terminal and w["history"] != 1): row["problems"].append("after the next Send: %s %s" % (t, w))
    if u["box"]: row["problems"].append("the composer is not empty after the next Send: %r" % u["box"])


def inview(h, kind, how):
    a = h.a; s = tok("v", "s"); text = s + " write the report"; row = {"case": "%s, refused by %s, same view" % (kind, how), "token": s, "problems": []}
    ongoing(h) if kind == "ongoing" else h.new()
    refer(h, TITLE[0])
    if how == "image": attach(h)
    h.fill(text); time.sleep(.6); before = h.ui(); row["before"] = before["chips"]; assert before["box"] == text and before["chips"], before
    if how == "disk": refuse(a, s)
    x11_focus(h)
    with held(a, how == "busy") as lock:
        x11.key(RETURN); time.sleep(.3); a.shot(s + "-sent"); time.sleep(6.5 if how == "busy" else 0); lock["free"]()
    time.sleep(4); settle(h, s, text, row, before["chips"], how); a.shot(s + "-refused"); allow(a)
    if CONTROL: done(h, row); return
    if how == "image":
        for b in h.js("return [...document.querySelectorAll('button[aria-label=\"Remove qa-image.png\"]')].filter(q.shown)"): a.at(b[KEY])
        time.sleep(.5)
    x11_focus(h); x11.key(RETURN); after(h, row, s); p = h.events(s, "prompt")
    if p and not p[-1]["quoted"]: row["problems"].append("sent again without the reference")
    if error(h, how): row["problems"].append("the error is still on the screen after the next Send")
    done(h, row)


TERMINALS = []
def make_terminals(h, n):
    """Terminal conversations that wait for the next message: text conversations with an answer, changed on disk while the app is closed."""
    a = h.a
    for _ in range(n): ongoing(h); TERMINALS.append(conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)))
    a.quit(); c = sqlite3.connect(a.db_path, timeout=20); [c.execute("update conversations set mode='agent' where id=?", (i,)) for i in TERMINALS]; c.commit(); c.close(); h.start(); time.sleep(4); say("terminal conversations", a.db("select id,title,mode,agent_backend from conversations"))
def term(a, seconds):
    p = a.home + "/.fake-term-refuse"
    if seconds is None:
        if os.path.exists(p): os.remove(p)
    else: open(p, "w").write(str(seconds))


def close_pane(h):
    b = h.js("return [...document.querySelectorAll('button')].find(b=>q.shown(b)&&b.innerText.trim()==='Close pane')??[...document.querySelectorAll('.terminal-pane button')].find(b=>q.shown(b)&&/^(Stop and close|Close) pane/.test(b.getAttribute('aria-label')||b.title||''))??null")
    if b: h.a.at(b[KEY]); time.sleep(3)
    return bool(b)
def search(h, cid):
    """Opens a conversation without a tab: the user types its title in the search of the sidebar."""
    a = h.a; title = a.db("select title from conversations where id=?", cid)[0][0]; e = h.js("return document.querySelector('input[aria-label=\"Search conversations\"]')"); a.at(e[KEY]); time.sleep(.3); x11.type(title); time.sleep(2.5); a.shot(cid[:8] + "-search")
    how = None
    try: how = show(h, cid)
    except AssertionError as x: how = "not found: " + str(x)[:120]
    e = h.js("return document.querySelector('input[aria-label=\"Search conversations\"]')")
    if e and h.js("return arguments[0].value", {KEY: e[KEY]}): a.at(e[KEY]); x11.key(es.ESCAPE); time.sleep(.5)
    if e and h.js("return document.querySelector('input[aria-label=\"Search conversations\"]')?.value"): h.js("const e=arguments[0];Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'');e.dispatchEvent(new Event('input',{bubbles:true}))", {KEY: e[KEY]}); time.sleep(.5)
    time.sleep(2); return how


def uncover(h, cid, row):
    """The terminal covers the composer. The user waits for its end, closes its pane and opens the conversation again."""
    a = h.a; steps = row.setdefault("way_back", [])
    for _ in range(2):
        if h.ui()["box"] is not None: return
        time.sleep(7); c = close_pane(h); steps.append(["Close pane", c, "composer" if h.ui()["box"] is not None else "no composer"]); a.shot(row["token"] + "-pane-closed")
        cur = h.js("return document.querySelector('[data-workspace-tab-key][aria-selected=true]')?.getAttribute('data-workspace-tab-key')??null"); steps.append(["tab in view", cur])
        steps.append(["open again", search(h, cid), "composer" if h.ui()["box"] is not None else "no composer"]); a.shot(row["token"] + "-opened-again")


def terminal_inview(h, delay=3):
    a = h.a; cid = TERMINALS.pop(0); s = tok("x", "s"); text = s + " write the report"; row = {"case": "terminal, the CLI ends after %s s, same view" % delay, "token": s, "problems": []}
    show(h, cid); refer(h, TITLE[0]); h.fill(text); time.sleep(.6); chips = h.ui()["chips"]; term(a, delay); x11_focus(h); x11.key(RETURN); time.sleep(1.2); a.shot(s + "-opening")
    try: a.until(lambda: h.events(s, "terminal refused"), 15, "start of the CLI in the terminal")
    except AssertionError as e: row["problems"].append("GAP: " + str(e)[:200])
    time.sleep(8); w, _ = h.where(s); a.shot(s + "-refused"); a.dump(s + "-refused"); row.update(where_covered=w, alerts=alerts(h), error=error(h, "terminal"), before=chips)
    uncover(h, cid, row); w, u = h.where(s); a.shot(s + "-composer"); a.dump(s + "-composer"); row.update(where=w, ui=u, result=verdict(w, u))
    if not CONTROL and u["box"] != text: row["problems"].append("the composer has %r" % u["box"])
    if row["result"] != "BACK": row["problems"].append(row["result"])
    if not row["error"]: row["problems"].append("no visible error")
    if u["box"] == text and sorted(u["chips"]) != sorted(chips): row["problems"].append("chips came back as %s" % u["chips"])
    if u["box"] == text and not row.get("way_back"):
        # The composer shows under the ended terminal. The user closes the pane and opens the conversation again.
        c = close_pane(h); row["way_back"] = [["Close pane", c], ["open again", search(h, cid)]]; w, u1 = h.where(s); row["pane_closed"] = [w, u1]; a.shot(s + "-pane-closed")
        if not c: row["problems"].append("GAP: no Close pane button")
        if u1["box"] != text or verdict(w, u1) != "BACK": row["problems"].append("after Close pane: %s, the composer has %r" % (w, u1["box"]))
        if u1["box"] == text and sorted(u1["chips"]) != sorted(chips): row.setdefault("notes", []).append("the reference is gone after Close pane: %s" % u1["chips"])
    a.quit(); h.start(); time.sleep(5); row["reopened_by"] = show(h, cid); time.sleep(1); uncover(h, cid, row); w, u2 = h.where(s); row["reopened"] = [w, u2]; a.shot(s + "-reopened")
    if u2["box"] != text or verdict(w, u2) != "BACK": row["problems"].append("after the app opened again: %s, the composer has %r" % (w, u2["box"]))
    if u2["box"] == text and sorted(u2["chips"]) != sorted(chips): row.setdefault("notes", []).append("the reference is gone after the app opened again: %s" % u2["chips"])
    term(a, None)
    if CONTROL or not u2["box"]: done(h, row); return
    x11_focus(h); x11.key(RETURN)
    try: a.until(lambda: h.prompts(s), 25, "prompt in the terminal")
    except AssertionError as e: row["problems"].append("next Send: " + str(e)[:160])
    time.sleep(4); w, _ = h.where(s); row["after"] = w; a.shot(s + "-next")
    if w["cli"] != 1 or w["queue_db"] or w["draft_db"]: row["problems"].append("after the next Send: %s" % w)
    done(h, row)


def terminal_output(h, delay, code, silence=0):
    """The CLI writes a line and then exits. Live output counts as a delivery. An exit at once can also return the message, with an error."""
    a = h.a; cid = TERMINALS.pop(0); s = tok("y", "s"); text = s + " write the report"; row = {"case": "terminal, the CLI is silent for %s s, writes, and exits with %d after %s s" % (silence, code, delay), "token": s, "problems": []}; bad = row["problems"].append
    show(h, cid); refer(h, TITLE[0]); h.fill(text); time.sleep(.6); term(a, "%s %s %s" % (delay, code, silence)); x11_focus(h); x11.key(RETURN)
    try: a.until(lambda: h.events(s, "terminal refused"), 15, "start of the CLI in the terminal")
    except AssertionError as e: bad("GAP: " + str(e)[:200])
    time.sleep(silence + delay + 6); w, u = h.where(s); err = error(h, "terminal"); a.shot(s + "-ended"); row.update(where=w, ui=u, error=err, alerts=alerts(h), starts=len(h.events(s, "terminal refused")))
    back = u["box"] == text; row["result"] = "BACK" if back else "DELIVERED"
    if back and (not err or w["queue_db"]): bad("returned without an error, or twice: %s" % w)
    if not back and (err or u["box"] or w["composer"] or w["queue_db"] or w["draft_db"]): bad("not returned, but it left something: %s, error %s" % (w, err))
    if code and not delay and not back: bad("the CLI failed right after its output, and the message did not come back")
    if back and delay >= 1: bad("returned after the live terminal wrote output")
    if row["starts"] != 1: bad("the CLI started %d times with it" % row["starts"])
    term(a, None); (h.fill("", clear=True), recover_chips(h)) if back else None; time.sleep(.5); done(h, row)


def card_buttons(h): return h.js("return [...document.querySelectorAll('.terminal-exit-card button')].filter(q.shown).map(e=>e.innerText.trim())")
LIVE = [False]
def restart(h, still, edited=False):
    """The app opens again after the refusal, with the pane still there. The CLI works again, or it still fails (still=True)."""
    a = h.a; cid = TERMINALS.pop(0); s = tok("z", "s"); text = s + " write the report"; row = {"case": "refused message, app restart without closing the pane, CLI %s" % (("still fails" if still else "works again") + (", text edited after the refusal" if edited else "")), "token": s, "problems": []}; bad = row["problems"].append
    show(h, cid); refer(h, TITLE[0]); h.fill(text); time.sleep(.6); term(a, 1); x11_focus(h); x11.key(RETURN); a.until(lambda: h.events(s, "terminal refused"), 15, "start of the CLI in the terminal"); time.sleep(6)
    def look(k):
        w, u = h.where(s); row[k] = {"where": w, "box": u["box"], "chips": u["chips"], "error": error(h, "terminal"), "card": card_buttons(h), "dialog": h.js("return [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(q.shown).map(e=>e.innerText.slice(0,300))")}; a.shot(s + "-" + k); return row[k]
    if look("refused")["box"] != text: bad("not returned before the restart")
    if edited and row["refused"]["box"] == text:
        text = s + " write the edited report"; h.fill(text, clear=True); time.sleep(2)
        if look("edited")["box"] != text: bad("GAP: the edit did not reach the composer")
    if not still: term(a, None)
    a.quit(); h.start(); time.sleep(5); row["back"] = show(h, cid); time.sleep(5); r = look("restarted"); row["result"] = "IN VIEW" if r["box"] == text else "NOT IN VIEW"
    if r["box"] != text: bad("after the restart the composer has %r, saved draft %s" % (r["box"], r["where"]["draft_db"]))
    if r["box"] is None:
        row["closed"] = close_pane(h); d = look("closing")
        if d["dialog"]:
            b = h.js("return [...document.querySelectorAll('[role=dialog] button,[role=alertdialog] button')].filter(q.shown).find(e=>/close|stop/i.test(e.innerText)&&!/cancel|keep/i.test(e.innerText))??null"); b and a.at(b[KEY]); time.sleep(3)
        row["opened"] = search(h, cid); time.sleep(2); e = look("opened-again"); row["result"] += ", THEN " + ("IN VIEW" if e["box"] == text else "NOT IN VIEW") + " AFTER CLOSE AND OPEN"
    term(a, None)
    if r["box"] == text:
        # The text is back: once, not sent by itself. A second restart keeps it. Then one Send delivers it, and a third restart shows no rest of it.
        note = row.setdefault("notes", []).append; w = r["where"]
        if w["composer"] != 1 or w["queue_db"] or w["cli"]: bad("not once in the composer after the restart: %s" % w)
        if not r["chips"]: note("the reference did not come back")
        if not r["error"]: note("no error text after the restart")
        a.quit(); h.start(); time.sleep(5); show(h, cid); time.sleep(5); r2 = look("restarted-twice")
        if r2["box"] != text or r2["where"]["cli"]: bad("after the second restart: %s, composer %r" % (r2["where"], r2["box"]))
        else:
            x11_focus(h); x11.key(RETURN); time.sleep(10); d = look("sent")
            if d["where"]["cli"] != 1 or d["where"]["composer"] or d["where"]["queue_db"] or d["where"]["draft_db"]: bad("after the Send: %s" % d["where"])
            a.quit(); h.start(); time.sleep(5); show(h, cid); time.sleep(5); e = look("restarted-after-send")
            if e["where"]["cli"] != 1 or e["where"]["composer"] or e["where"]["queue_db"] or e["where"]["draft_db"]: bad("after the Send and a restart: %s" % e["where"])
            if e["box"] is not None: note("a composer is still on the screen after the Send and a restart: %r" % e["box"])
    done(h, row)


def live_terminal(h, row, cid, s, text, r, look, n):
    """The terminal started again by itself. The user types in it, finds the returned text and sends it."""
    a = h.a; bad = row["problems"].append; note = row.setdefault("notes", []).append; row["starts"] = len(h.events(None, "start")) - n
    row["result"] = "LIVE, TEXT IN VIEW" if r["box"] == text else "LIVE, TEXT NOT IN VIEW"
    note("live terminal; error on the screen: %s; composer %r" % (r["error"], r["box"]))
    if h.prompts(s): bad("the message went out by itself")
    k = tok("k", "p"); p = h.js("const e=[...document.querySelectorAll('.terminal-xterm-host')].find(q.shown);if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]")
    if p: x11.move(*h.screen(p)); time.sleep(.2); x11.click(); time.sleep(.5); x11.type(k); time.sleep(.5); x11.key(RETURN); time.sleep(3)
    row["typed_in_terminal"] = [e.get("terminal") for e in h.events(k, "prompt")]; now = look("typed")
    if not row["typed_in_terminal"]: note("the text typed in the terminal did not reach the CLI")
    if k in (now["box"] or ""): bad("the text typed in the terminal went to the composer")
    if now["box"] != text:
        # The live terminal covers the composer. The user closes its pane and opens the conversation again.
        row["way_back"] = [["Close pane", close_pane(h)], ["open again", search(h, cid)]]; time.sleep(3); now = look("opened-again")
        note("after Close pane and open again: composer %r, saved draft %s" % (now["box"], now["where"]["draft_db"]))
        if now["box"] != text or now["where"]["queue_db"] or now["where"]["cli"]: bad("the text is not in the composer once after Close pane: %s, composer %r" % (now["where"], now["box"])); done(h, row); return
    x11_focus(h); x11.key(RETURN); time.sleep(9); r = look("sent"); row["prompts"] = h.prompts(s)
    if h.prompts(s) != 1 or r["where"]["composer"] or r["where"]["queue_db"]: bad("Send after the return: %s prompts, %s" % (h.prompts(s), r["where"]))
    if r["error"] or r["failed_to_open"]: note("the error is still on the screen after the Send")
    done(h, row)


def terminal_resume(h, delay, way):
    """The CLI refuses the message, then the user presses Resume (or Open shell here) on the exit card. A live pane that ended has no Resume, so the user goes to another conversation and back, or opens the app again, to get the saved pane. What stays on the screen is recorded, not judged."""
    a = h.a; cid = TERMINALS.pop(0); s = tok("z", "s"); text = s + " write the report"; row = {"case": "terminal, the CLI ends after %s s, then %s" % (delay, way), "token": s, "problems": []}; bad = row["problems"].append
    show(h, cid); refer(h, TITLE[0]); h.fill(text); time.sleep(.6); term(a, delay); x11_focus(h); x11.key(RETURN)
    a.until(lambda: h.events(s, "terminal refused"), 15, "start of the CLI in the terminal"); time.sleep(delay + 6)
    def look(k):
        w, u = h.where(s); row[k] = {"where": w, "box": u["box"], "chips": u["chips"], "queue": u["queueText"], "alerts": alerts(h), "error": error(h, "terminal"), "failed_to_open": "failed to open" in a.text().lower(), "card": card_buttons(h), "pane": h.js("return [...document.querySelectorAll('.terminal-pane')].filter(q.shown).length")}
        a.shot(s + "-" + k); a.dump(s + "-" + k); return row[k]
    r = look("refused"); term(a, None); n = len(h.events(None, "start")); t = time.time()
    if way == "Resume after another conversation": row["other"] = show(h, a.db("select id from conversations where title=? and id<>?", TITLE[0], cid)[0][0]); time.sleep(3); row["back"] = show(h, cid); time.sleep(4); r = look("back-in-view")
    if way == "Resume after an app restart": a.quit(); h.start(); time.sleep(5); row["back"] = show(h, cid); time.sleep(4); r = look("back-in-view")
    if LIVE[0] and way != "Open shell here" and not r["card"]: live_terminal(h, row, cid, s, text, r, look, n); return
    if way != "Open shell here" and not r["card"]: row["result"] = "NO CARD"; row["starts"] = [e["argv"] for e in h.events(None, "start")[n:]]; row.setdefault("notes", []).append("no exit card after the way back, box %r, error %s" % (r["box"], r["error"])); done(h, row); return
    b = h.js("return [...document.querySelectorAll('.terminal-exit-card button')].filter(q.shown).find(e=>e.innerText.trim()===arguments[0])??null", "Open shell here" if way == "Open shell here" else "Resume")
    if not b: row["result"] = "NO BUTTON"; row.setdefault("notes", []).append("the card has only %s" % r["card"]); done(h, row); return
    row["pressed"] = h.js("return arguments[0].innerText.trim()", {KEY: b[KEY]}); a.at(b[KEY])
    try: way == "Open shell here" or a.until(lambda: [e for e in h.events(None, "start") if e["t"] / 1000 > t and "--version" not in e["argv"] and "status" not in e["argv"]], 20, "new start of the CLI")
    except AssertionError as e: bad("GAP: " + str(e)[:200])
    time.sleep(5); r = look("resumed"); row["starts"] = [e["argv"] for e in h.events(None, "start")[n:]]
    row["result"] = "LEFT ON THE SCREEN" if r["error"] or r["failed_to_open"] else "CLEAN"
    if r["card"]: bad("GAP: the exit card is still there: %s" % r["card"])
    sent = h.prompts(s); row["sent_by_resume"] = sent
    if not CONTROL and sent + r["where"]["composer"] + r["where"]["queue_db"] != 1: bad("the message is not once in one place after Resume: %s" % r["where"])
    if way != "Open shell here":
        # The user clicks the terminal that came back and types in it. The returned message must stay where it is.
        k = tok("k", "p"); p = h.js("const e=[...document.querySelectorAll('.terminal-xterm-host')].find(q.shown);if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]")
        if p: x11.move(*h.screen(p)); time.sleep(.2); x11.click(); time.sleep(.5); x11.type(k); time.sleep(.5); x11.key(RETURN); time.sleep(3)
        row["typed_in_terminal"] = [e.get("terminal") for e in h.events(k, "prompt")]; now = look("typed")
        if row["typed_in_terminal"] != ["typed"]: bad("the text typed in the resumed terminal reached the CLI as %s, pane at %s" % (row["typed_in_terminal"], p))
        if k in (now["box"] or ""): bad("the text typed in the terminal went to the composer")
        if now["where"] != r["where"] or now["box"] != r["box"]: bad("typing in the terminal changed the returned message: %s, then %s" % (r["where"], now["where"]))
    if r["box"] == text and way != "Open shell here":
        x11_focus(h); x11.key(RETURN); time.sleep(8); r = look("sent"); row["starts_after_send"] = len(h.events(None, "start")) - n
        if r["where"]["cli"] != 1 or r["where"]["composer"] or r["where"]["queue_db"]: bad("Send with the live terminal: %s" % r["where"])
        if r["error"] or r["failed_to_open"]: row.setdefault("notes", []).append("the error is still on the screen after the Send")
    done(h, row)


def switch(h, kind, how, delay=5):
    """Send in A, then the view changes to B, then the refusal."""
    a = h.a; b = tok("b", "p"); s = tok("a", "s"); n = tok("n", "p"); text = s + " write the report"; other = "text of B " + b; row = {"case": "Send in A (%s), view on B, refused by %s%s" % (kind, how, " after %s s" % delay if how == "terminal" else ""), "token": s, "problems": []}; bad = row["problems"].append
    ca = None
    if kind == "ongoing": ongoing(h); ca = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial))
    if kind == "terminal": ca = TERMINALS.pop(0); show(h, ca)
    ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); h.fill(other); time.sleep(1.5)
    if ca: show(h, ca)
    else: h.new()
    refer(h, TITLE[0]); h.fill(text); time.sleep(1); u = h.ui(); chips = u["chips"]; assert u["box"] == text and chips, u
    row["B_opened_by"] = "tab" if tab_at(h, cb) else "sidebar row"; p = tab_at(h, cb) or row_at(h, cb); assert p, "B is not on the screen"
    if how == "disk": refuse(a, s)
    if how == "terminal": term(a, delay)
    x11_focus(h); t0 = time.time(); seen = None
    with held(a, how != "terminal") as lock:
        x11.key(RETURN); time.sleep(.2); x11.move(*h.screen(p)); time.sleep(.04); x11.click()
        while time.time() - t0 < 3.4:
            if h.js("return q.box()?.value??null") == other: seen = round(time.time() - t0, 2); break
            time.sleep(.08)
        if how == "busy": time.sleep(max(0, 6.8 - (time.time() - t0)))
        lock["free"]()
    row["view_on_B_after_s"] = seen; row["lock_s"] = lock.get("for")
    if seen is None: bad("GAP: B was not in view before the refusal")
    if how == "terminal":
        row["refused_after_s"] = None
        try: a.until(lambda: h.events(s, "terminal refused"), 15, "start of the CLI in the terminal"); row["refused_after_s"] = round(h.events(s, "terminal refused")[0]["t"] / 1000 + delay - t0, 2)
        except AssertionError as e: bad("GAP: " + str(e)[:160])
        time.sleep(6)
    # A refusal while A was still in view returns the message to its composer. After the change of view it goes to the queue.
    back = how == "terminal" and row["refused_after_s"] is not None and seen is not None and row["refused_after_s"] < seen; row["expected_in"] = "composer of A" if back else "queue of A"
    time.sleep(4); ub = h.ui(); a.shot(s + "-view-B"); row["B"] = ub; row["B_alerts"] = alerts(h)
    if ub["box"] != other: bad("the text of B changed: %r" % ub["box"])
    if ub["queue"] or ub["chips"] or ub["held"] or error(h, how): bad("B has something of A: %s %s" % (ub, row["B_alerts"]))
    ca = ca or conv(a, s); row["A"] = ca; q = {c: [(x["text"][:80], x.get("referenceIds"), x.get("failedFirstSend")) for x in v] for c, v in queues(a).items()}; row["queues"] = q
    # The app sees the exit up to one poll later, so a close race can end in either place. Once in one place is right.
    if back and s in json.dumps(q): back = False; row["expected_in"] = "queue of A (the view changed before the app saw the exit)"
    w, _ = h.where(s)
    if CONTROL: row.update(where=w, result=verdict(w, ub)); bad(row["result"]); allow(a); term(a, None); ca and show(h, ca); a.shot(s + "-view-A"); row["A_ui"] = h.ui(); w, u = h.where(s); row["result"] = verdict(w, u); done(h, row); return
    if ca:
        if back:
            if q: bad("the message is in a queue too: %s" % q)
        elif s not in json.dumps(q.get(ca)) or json.dumps(q).count(s) != 1: bad("the message is not once in the saved queue of A: %s" % q)
        elif not [x for x in q[ca] if s in x[0]][0][1]: bad("the queue item has no reference")
        row["opened_by"] = show(h, ca)
    else: row["note"] = "no row for A: the message waits for the new conversation"; h.new()
    time.sleep(1.5); a.shot(s + "-view-A")
    if kind == "terminal": uncover(h, ca, row); a.shot(s + "-view-A-composer"); a.dump(s + "-view-A")
    w, u = settle(h, s, text, row, chips, how, in_queue=not back, away=not back)
    allow(a)
    sent = h.prompts(s); time.sleep(3)
    if h.prompts(s) != sent or sent: bad("the message went out by itself")
    if kind != "ongoing" and ca:
        a.quit(); h.start(); time.sleep(5)
        if s not in json.dumps(h.ui()): row["reopened_by"] = show(h, ca); time.sleep(1); uncover(h, ca, row)
        w, _ = h.where(s); row["reopened"] = w; a.shot(s + "-reopened")
        if back:
            u = h.ui()
            if u["box"] != text or verdict(w, u) != "BACK": bad("after the app opened again: %s, the composer has %r" % (w, u["box"]))
            if sorted(u["chips"]) != sorted(chips): row.setdefault("notes", []).append("the reference is gone after the app opened again: %s" % u["chips"])
        elif w["queue_db"] != 1 or w["queue_ui"] != 1 or w["cli"] or w["composer"]: bad("after the app opened again: %s" % w)
    term(a, None)
    # The returned text goes out again as it is. New text would join it in one prompt, and the fake CLI logs one token of a prompt.
    if not back: h.fill("go on " + n)
    time.sleep(.3); x11_focus(h); x11.key(RETURN)
    if kind == "terminal":
        # The second message of a terminal queue stays there on main too (earlier QA), so one of the two is enough here.
        try: a.until(lambda: h.prompts(s) or h.prompts(n), 30, "a prompt in the terminal")
        except AssertionError as e: bad("next Send: " + str(e)[:160])
        time.sleep(5); f = {t: h.where(t)[0] for t in ((s,) if back else (s, n))}; row["after"] = f; a.shot(s + "-next")
        if back and f[s]["cli"] != 1: bad("the returned message did not go out once: %s" % f[s])
        for t, x in f.items():
            if x["cli"] + max(x["queue_db"], x["queue_ui"]) + x["composer"] != 1: bad("after the next Send: %s %s" % (t, x))
    else:
        after(h, row, s, n); p = h.events(s, "prompt")
        if p and not p[-1]["quoted"]: bad("sent again without the reference")
    show(h, cb); u = h.ui(); row["B_at_end"] = u["box"]
    if u["box"] != other: bad("the text of B is not there at the end: %r" % u["box"])
    h.fill("", clear=True); time.sleep(.8); done(h, row)


def queue_case(h, kind, how, on_b):
    """The first message runs and two wait. The first of them is refused when it leaves the queue."""
    a = h.a; b = tok("b", "p"); m, q1, q2, n = tok("m", "s"), tok("q", "s"), tok("r", "p"), tok("n", "p"); other = "text of B " + b; row = {"case": "queue message, %s%s, then %s" % (kind, ", view on B" if on_b else "", how), "token": q1, "problems": []}; bad = row["problems"].append
    if on_b: ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); h.fill(other); time.sleep(1.5)
    restarted(h) if kind == "ongoing" else h.new()
    refuse(a, q1); h.fill(m + " first"); x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 2, 30, "first words")
    for q in (q1, q2): enqueue(h, q)
    u = h.ui(); assert len(u["queue"]) == 2, u; ca = conv(a, m)
    if on_b: row["view_on_B"] = show(h, cb); row["running_when_B_opened"] = not h.events(m, "completed")
    a.until(lambda: h.events(m, "completed"), 40, "end of the first answer"); time.sleep(7)
    if on_b:
        u = h.ui(); row["B"] = u; a.shot(q1 + "-view-B")
        if u["box"] != other or u["queue"]: bad("B changed: %s" % u)
        show(h, ca)
    def look(when):
        w, u = h.where(q1); w2, _ = h.where(q2); a.shot(q1 + "-" + when); row[when] = {"refused": w, "waiting": w2, "queue": u["queueText"], "box": u["box"], "held": u["held"], "error": error(h, "disk"), "alerts": alerts(h)}
        if not (w["queue_db"] == w["queue_ui"] == 1 and not w["composer"] and not w["cli"] and not w["history"]): bad("%s: the refused message is not once in the queue: %s" % (when, w))
        elif q1 not in u["queueText"][0]: bad(when + ": it lost its place")
        if w2["queue_db"] != 1 or w2["cli"]: bad("%s: the message behind it: %s" % (when, w2))
        if not u["held"]: bad(when + ": no notice that the queue waits")
        return w
    w = look("refused"); row["result"] = verdict(w, h.ui())
    if not row["refused"]["error"]: row.setdefault("notes", []).append("A has no reason of the refusal, only the notice of the queue") if on_b else bad("no visible error")
    if CONTROL: allow(a); done(h, row); return
    allow(a); time.sleep(3); sent = len(h.events(None, "prompt")); (a.kill if how == "SIGKILL" else a.quit)(); h.start(); time.sleep(5)
    if q1 not in json.dumps(h.ui()): row["reopened_by"] = show(h, ca)
    look("reopened")
    if len(h.events(None, "prompt")) != sent: bad("a message went out by itself")
    h.fill("go on " + n, clear=True); time.sleep(.3); x11_focus(h); x11.key(RETURN); after(h, row, q1, q2, n)
    if on_b:
        show(h, cb); u = h.ui()
        if u["box"] != other: bad("the text of B is not there at the end: %r" % u["box"])
        h.fill("", clear=True); time.sleep(.5)
    done(h, row)


def typed_case(h, kind, how):
    a = h.a; s = tok("t", "s"); n = tok("n", "p"); late = "later " + n; row = {"case": "typed after Send, %s, refused by %s" % (kind, how), "token": s, "problems": []}; bad = row["problems"].append
    ongoing(h) if kind == "ongoing" else h.new()
    refer(h, TITLE[0]); h.fill(s + " write the report"); time.sleep(.6)
    if how == "disk": refuse(a, s)
    x11_focus(h)
    with held(a) as lock: x11.key(RETURN); time.sleep(.15); x11.type(late); time.sleep(1.2); row["box_before_refusal"] = h.ui()["box"]; time.sleep(6.2 if how == "busy" else 0); lock["free"]()
    time.sleep(4); a.shot(s + "-refused"); settle(h, s, "", row, [], how, box_text=late, in_queue=True); allow(a)
    if row["box_before_refusal"] != late: bad("GAP: the text was not in the composer before the refusal: %r" % row["box_before_refusal"])
    if CONTROL: done(h, row); h.fill("", clear=True); return
    q = [x for v in queues(a).values() for x in v if s in x["text"]]; row["reference_in_queue"] = [x.get("referenceIds") for x in q]
    x11_focus(h); x11.key(RETURN); after(h, row, s, n); p = h.events(s, "prompt")
    if p and not p[-1]["quoted"]: bad("sent again without the reference")
    # Both messages are delivered. Nothing of them can come back as a draft when the app opens again.
    cid = conv(a, s); time.sleep(3); q = "select draft from conversations where id=?"; row["saved_draft"] = a.db(q, cid)[0][0]
    a.quit(); h.start(); time.sleep(5); show(h, cid); time.sleep(4); w, u = h.where(s); a.shot(s + "-reopened"); row["reopened"] = {"where": w, "box": u["box"], "chips": u["chips"], "queue": u["queue"], "saved_draft": a.db(q, cid)[0][0]}
    if u["box"] or w["composer"]: bad("DELIVERED TEXT IS BACK in the composer after a restart: %r" % u["box"])
    if u["box"]: h.fill("", clear=True); time.sleep(1.5)
    done(h, row)


def worktree(h, kind, typed):
    a = h.a; s = tok("w", "s"); n = tok("n", "p"); text = "write the report " + s; late = "later " + n; row = {"case": "Run in a new worktree, %s, %s" % (kind, typed), "token": s, "problems": []}; bad = row["problems"].append; second = None
    if typed == "second reference": ongoing(h); second = a.db("select title from conversations where id=?", conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)))[0][0]
    ongoing(h) if kind == "ongoing" else h.new()
    refer(h, TITLE[0]); h.fill(text); time.sleep(.6); chips = h.ui()["chips"]; refuse(a, s, say=BUSY); x11_focus(h)
    with held(a, typed == "text during the Send") as lock:
        x11.key(RETURN)
        if typed == "text during the Send": time.sleep(.15); x11.type(late); time.sleep(.4); lock["free"]()
    try: a.until(lambda: error(h, "workspace"), 15, "refusal of the busy workspace")
    except AssertionError as e: bad("GAP: " + str(e)[:200]); done(h, row); h.fill("", clear=True); return
    time.sleep(3); w, u = h.where(s); row.update(where=w, ui=u, result=verdict(w, u)); a.shot(s + "-refused"); first = conv(a, s); allow(a)
    if row["result"] != "BACK": bad(row["result"])
    if typed != "text during the Send" and (u["box"] != text or u["chips"] != chips): bad("the composer has %r %s" % (u["box"], u["chips"]))
    if typed == "text during the Send" and u["box"] != late: bad("the new text is not in the composer: %r" % u["box"])
    if typed == "text after the refusal": h.fill(late, clear=True); time.sleep(1.5)
    if second: h.fill(" "); refer(h, second); time.sleep(1); row["before_click"] = h.ui(); a.shot(s + "-second-reference")
    b = [e for e in a.find("//button[@data-message-action='run-in-new-worktree']") if h.js("return q.shown(arguments[0])", {KEY: e})]
    if not b: (row.setdefault("notes", []).append("the button is gone after the edit, on main too") if kind == "new" and typed == "text after the refusal" else bad("no button Run in a new worktree")); h.fill("", clear=True); recover_chips(h); done(h, row); return
    a.at(b[0])
    try: a.until(lambda: h.events(s, "completed"), 90, "answer in the new worktree")
    except AssertionError as e: bad("GAP: " + str(e)[:200])
    time.sleep(5); w, u = h.where(s); wn, _ = h.where(n); a.shot(s + "-worktree"); q = h.events(s, "prompt"); row.update(after=w, new_text=wn, end=u, quoted=[e["quoted"] for e in q], root=a.db("select w.root_path from messages m join conversations c on c.id=m.conversation_id left join workspaces w on w.id=c.workspace_id where m.role='user' and m.content like ?", "%" + s + "%"), worktrees=subprocess.run(["git", "-C", a.home + "/repos/alpha", "worktree", "list"], capture_output=True, text=True).stdout.count("\n"))
    known = int(kind == "ongoing" and typed in ("no new text", "second reference"))
    if w["history"] != 1 or w["cli"] != 1 or w["composer"] or w["queue_db"] or w["draft_db"] > known: bad("after the run: %s" % w)
    if known and w["draft_db"]: row.setdefault("notes", []).append("the first conversation keeps the sent text as its draft, on main too (earlier QA)")
    if q and not q[-1]["quoted"]: bad("sent without the reference")
    if typed in ("no new text", "second reference"):
        if u["box"]: bad("the composer is not empty: %r" % u["box"])
        if kind == "ongoing" and first and not second: row["opened_first"] = show(h, first); time.sleep(1); u = h.ui(); row["first_conversation_shows"] = u["box"]; a.shot(s + "-first-conversation"); h.fill("", clear=True)
        if second:
            if not any(second in c for c in u["chips"]) and first: row["opened_first"] = show(h, first); u = h.ui(); row["chips_of_first"] = u["chips"]; a.shot(s + "-first-conversation")
            row.setdefault("notes", []).append("the second reference is %s after the run (earlier QA)" % ("there" if any(second in c for c in u["chips"]) else "gone"))
    else:
        if u["box"] != late and first:
            show(h, first); u = h.ui(); row["box_of_first_conversation"] = u["box"]; a.shot(s + "-first-conversation")
        if u["box"] != late or wn["cli"] or wn["history"]: bad("the new text: composer %r, %s" % (u["box"], wn))
        h.fill("", clear=True); time.sleep(.8)
    recover_chips(h); done(h, row)
def recover_chips(h):
    for b in h.js("const f=q.box()?.closest('form');return [...(f?.querySelectorAll('button[aria-label^=\"Remove \"]')??[])].filter(q.shown)"): h.a.at(b[KEY]); time.sleep(.3)


def stop_switch(h, kind, when):
    """Stop in A with one more message in the queue, then the view goes to B, then the queue message of A is refused."""
    a = h.a; b = tok("b", "p"); m, q1, n = tok("m", "s"), tok("q", "s"), tok("n", "p"); other = "text of B " + b; row = {"case": "Stop %s in A (%s), queue message refused, view on B" % (when, kind), "token": q1, "problems": []}; bad = row["problems"].append
    ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); h.fill(other); time.sleep(1.5)
    restarted(h) if kind == "ongoing" else h.new()
    h.fill(m + " first", clear=True); time.sleep(.4); x11_focus(h); refuse(a, q1)
    if when == "before the prompt":
        # Claude gets the prompt on its stdin at once, so a slow CLI does not delay it. The write lock holds the app itself, for less than its 5 s limit.
        lockit = CLI == "claude"
        if not lockit: a.slow(main=6, turn_start=6)
        with held(a, lockit) as lock:
            x11.key(RETURN); a.until(lambda: h.label() == "Stop response", 5, "Stop")
            if lockit:
                # A queued message shows only after it is saved, so it cannot show while the lock is held. Escape stops the turn while the second message is on its way.
                x11.type("queued " + q1); time.sleep(.2); x11.key(RETURN); time.sleep(.5); h.js("q.log.length=0"); x11.key(ESCAPE); seen = "e.ev==='keydown'&&e.key==='Escape'"
            else: enqueue(h, q1); h.aim(); h.js("q.log.length=0"); x11.click(); seen = "e.ev==='click'&&e.label==='Stop response'"
            a.until(lambda: h.js("return q.log.some(e=>%s)" % seen), 4, "Stop in the page"); row["stop_at"] = h.js("return q.log.find(e=>%s).t" % seen); time.sleep(.4); lock["free"]()
        row["lock_s"] = lock.get("for"); time.sleep(9); a.slow(); row["prompt_minus_stop_ms"] = [round(e["t"] - row["stop_at"]) for e in h.events(m, "prompt")]
        if lockit and row["lock_s"] > 4.5: bad("GAP: the lock was held for %s s, near the limit of the app" % row["lock_s"])
        wq, uq = h.where(q1); row["queue_after_stop"] = [wq, uq]
        if wq["cli"] or wq["queue_db"] != 1 or not uq["held"]: bad("the queue did not wait behind the stopped message: %s held=%s" % (wq, uq["held"]))
        w, u = h.where(m); row["stopped"] = [w, u]; a.shot(q1 + "-stopped"); assert not w["cli"], "the CLI had the first message, %s ms after the Stop: %s" % (row["prompt_minus_stop_ms"], w)
        ca = conv(a, m)
        if m not in (u["box"] or ""): h.fill("go on " + n, clear=True); time.sleep(.3)
        x11_focus(h); x11.key(RETURN); a.until(lambda: h.events(m, "prompt"), 20, "the first message goes out again"); row["view_on_B"] = show(h, cb); row["running_when_B_opened"] = not h.events(m, "completed")
        a.until(lambda: h.events(m, "completed"), 40, "end of the first answer"); time.sleep(7)
    else:
        x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 2, 30, "first words"); enqueue(h, q1); time.sleep(.4); ca = conv(a, m); p = tab_at(h, cb) or row_at(h, cb); assert p, "B is not on the screen"; h.aim()
        with held(a) as lock: x11.click(); time.sleep(.25); x11.move(*h.screen(p)); time.sleep(.05); x11.click(); time.sleep(2); row["B_before_refusal"] = h.ui()["box"]; lock["free"]()
        time.sleep(7)
        if row["B_before_refusal"] != other: bad("GAP: B was not in view before the refusal")
    ub = h.ui(); row["B"] = ub; row["B_alerts"] = alerts(h); a.shot(q1 + "-view-B")
    if ub["box"] != other or ub["queue"] or ub["chips"] or ub["held"] or error(h, "disk"): bad("B has something of A: %s %s" % (ub, row["B_alerts"]))
    row["opened_by"] = show(h, ca); w, u = h.where(q1); row.update(where=w, ui=u, result=verdict(w, u), A_alerts=alerts(h), error=error(h, "disk")); a.shot(q1 + "-view-A")
    if not (w["queue_db"] == w["queue_ui"] == 1 and not w["composer"] and not w["cli"] and not w["history"]): bad("the message is not once in the queue of A: %s" % w)
    if not u["held"]: bad("no notice that the queue waits")
    allow(a); a.quit(); h.start(); time.sleep(5)
    if q1 not in json.dumps(h.ui()): row["reopened_by"] = show(h, ca)
    w, _ = h.where(q1); row["reopened"] = w; a.shot(q1 + "-reopened")
    if w["queue_db"] != 1 or w["queue_ui"] != 1 or w["cli"]: bad("after the app opened again: %s" % w)
    if CONTROL: done(h, row); return
    g = tok("n", "p"); h.fill("go on " + g, clear=True); time.sleep(.3); x11_focus(h); x11.key(RETURN); after(h, row, q1, g); show(h, cb); u = h.ui()
    if u["box"] != other: bad("the text of B is not there at the end: %r" % u["box"])
    h.fill("", clear=True); time.sleep(.5); done(h, row)


def accepted(h, kind):
    """No refusal: the message goes out once and the composer is clean."""
    a = h.a; s = tok("g", "s"); row = {"case": "no refusal, " + kind, "token": s, "problems": [], "result": "SENT"}
    if kind == "terminal": show(h, TERMINALS.pop(0))
    elif kind == "ongoing": ongoing(h)
    else: h.new()
    refer(h, TITLE[0]); h.fill(s + " write the report"); time.sleep(.6); x11_focus(h); x11.key(RETURN); after(h, row, s, terminal=kind == "terminal"); a.shot(s); u = h.ui()
    if u["chips"] or u["queue"] or alerts(h): row["problems"].append("left: %s %s" % (u, alerts(h)))
    done(h, row)


def group_view(h): [guard(h, inview, k, how) for k in ("new", "ongoing") for how in ("disk", "busy", "image")]
def group_switch(h): [guard(h, switch, k, how) for k in ("ongoing", "new") for how in ("disk", "busy")]
def group_terminal(h): make_terminals(h, 9); guard(h, accepted, "terminal"); [guard(h, terminal_inview, d) for d in (0, 1, 3)]; [guard(h, terminal_output, *c) for c in ((0, 0), (0, 1), (3, 1))]; [guard(h, switch, "terminal", "terminal", d) for d in (0, 5)]
def group_resume(h): make_terminals(h, 11); [guard(h, terminal_resume, *c) for c in ((3, "Resume in the same view"), (3, "Resume after another conversation"), (0, "Resume after another conversation"), (3, "Resume after an app restart"), (3, "Open shell here"))]; [guard(h, terminal_output, *c) for c in ((0, 1, 1), (0, 1, 1), (.1, 1, 1), (.5, 1, 1), (3, 1, 1), (0, 0, 1))]
def group_restart(h): make_terminals(h, 3); [guard(h, restart, *c) for c in ((False, True), (True, True))]
def group_live(h): LIVE[0] = True; make_terminals(h, 5); [guard(h, terminal_resume, *c) for c in ((3, "Resume after another conversation"), (0, "Resume after another conversation"), (3, "Resume after an app restart"), (0, "Resume after an app restart"))]
def group_away(h): make_terminals(h, 5); [guard(h, switch, "terminal", "terminal", d) for d in (0, 0, 1, 5)]
def group_queue(h): [guard(h, queue_case, *c) for c in (("new", "quit", False), ("new", "SIGKILL", True), ("ongoing", "SIGKILL", False), ("ongoing", "quit", True))]
def group_typed(h): [guard(h, typed_case, k, how) for k in ("new", "ongoing") for how in ("disk", "busy")]
def group_worktree(h): [guard(h, worktree, k, t) for k in ("new", "ongoing") for t in ("no new text", "text after the refusal", "text during the Send")]; guard(h, worktree, "ongoing", "second reference")
def group_stopswitch(h): [guard(h, stop_switch, k, w) for k in ("ongoing", "new") for w in ("after the first words", "before the prompt")]
def group_stopbefore(h): [guard(h, stop_switch, k, "before the prompt") for k in ("ongoing", "new")]
def group_accepted(h): [guard(h, accepted, k) for k in ("new", "ongoing")]
def group_stop(h):
    for kind in ("new", "ongoing"):
        for ms in (0, 60): guard(h, es.one, kind, ms, "reference", TITLE[0])
        guard(h, es.later, kind, 0, True)
def group_stoptime(h): [guard(h, es.later, k, 0, True) for _ in range(4) for k in ("new", "ongoing")]
GROUPS = dict(stoptime=group_stoptime, view=group_view, switch=group_switch, terminal=group_terminal, resume=group_resume, live=group_live, restart=group_restart, away=group_away, queue=group_queue, typed=group_typed, worktree=group_worktree, accepted=group_accepted, stop=group_stop, stopswitch=group_stopswitch, stopbefore=group_stopbefore)


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2); TITLE[0] = a.db("select title from conversations where title like '%hello%' limit 1")[0][0]; say("reference title", TITLE[0])
        for name in ONLY: say("=====", name); allow(a); term(a, None); GROUPS[name](h); allow(a); term(a, None)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str)
    say("TABLE", CLI, "control" if CONTROL else "head")
    for r in ROWS: say("  %-4s %-62s %-14s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result"), "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
