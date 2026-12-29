"""QA of PR #496: the message and the draft while SQLite is locked during Send, in the real Linux app with a fake CLI.

The app is not changed. The driver is another process. It holds the write lock of the test profile with BEGIN IMMEDIATE.
Typing, Send and the change of conversation are real X11 events. The page records when its composer, its main button and its error change.
A new conversation is tested in two ways:
  new   its first word was saved before the lock, so its row exists
  cold  nothing was typed before the lock, so storage has no row for it
Rows of main are a record. They do not fail the job."""
import json, os, shutil, subprocess, sys, threading, time, traceback
import lib, early_stop as es, refused_send as rs
from lib import KEY, OUT, install, say, sweep
from early_stop import CLI, CONTROL, ONLY, RESULTS, RETURN, ROWS, check, guard, ongoing, tok, x11, x11_focus
from refused_send import alerts, allow, conv, held, refuse, show, sql, tab_at, row_at

BACKSPACE = 0xFF08
LOCKED = "database is locked"
TRACE = """
if(!q.tr){q.tr=[];let last='',n=performance.now();const now=()=>performance.timeOrigin+performance.now();
 setInterval(()=>{const g=performance.now()-n;n=performance.now();if(g>400)q.tr.push({t:now(),gap:Math.round(g)});
  const s={box:q.box()?.value??null,label:q.button()?.getAttribute('aria-label')??null,err:/database is locked|could not remove it from the conversation/.test(document.body.textContent||''),queue:q.rows().length},k=JSON.stringify(s);
  if(k!==last){last=k;q.tr.push(Object.assign({t:now()},s))}},40);
 window.addEventListener('mousemove',()=>{(q.moves??=[]).push(now())},true)}
q.tr.length=0;q.moves=[];q.log.length=0;return 1"""


def trace(h): h.js(TRACE)
def traced(h):
    """The changes in the page, in ms after the first Enter."""
    log, tr = h.js("return [q.log,q.tr]"); send = next((e["t"] for e in log if e["ev"] == "keydown" and e["key"] == "Enter"), None)
    return send, [dict(e, t=round(e["t"] - (send or e["t"]))) for e in tr]
def refusal(tr, s):
    """The last time after Send that the text was in the composer or the queue again with the error, after a different state."""
    out = None; was = None
    for e in tr:
        if "gap" in e: continue
        on = bool(e["err"] and e["label"] == "Send message" and (s in (e["box"] or "") or e["queue"]))
        if on and not was and e["t"] > 0: out = e["t"]
        was = on
    return out


def done(h, row): ROWS.append(row); say("ROW", "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False))
def make(h, step, kind, what):
    row = {"case": "%s %s, %s" % (step, kind, what), "problems": []}; return row, row["problems"].append, row.setdefault("notes", []).append
def look(h, *toks):
    out = {t: h.where(t)[0] for t in toks}; u = h.ui(); u["alerts"] = alerts(h); u["error"] = LOCKED in h.a.text().lower(); return out, u
def once(w): return w["composer"] + max(w["queue_db"], w["queue_ui"]) + w["history"]


def open_kind(h, kind, saved=""):
    """An empty composer of the kind. `saved` is typed and saved before the lock."""
    ongoing(h) if kind == "ongoing" else h.new()
    if kind == "cold": assert not saved
    x11_focus(h); pre = saved or ("draft " if kind == "new" else "")
    if pre: x11.type(pre); h.a.until(lambda: h.a.db("select 1 from conversations where draft=?", pre.strip()) or h.a.db("select 1 from conversations where draft=?", pre), 10, "saved draft %r" % pre); time.sleep(.6)
    assert (h.ui()["box"] or "") == pre, h.ui(); return pre


def reopen(h, cid, *toks):
    h.a.quit(); h.start(); time.sleep(4); how = show(h, cid) if cid and h.a.db("select 1 from conversations where id=?", cid) else None; time.sleep(1.5); return how


def deliver(h, row, cid, sent, expect=None, press=True):
    """The next Send. Each message is at the CLI and in the history once, and a restart shows an empty composer."""
    a = h.a; bad = row["problems"].append
    if press: x11_focus(h); x11.key(RETURN)
    try: a.until(lambda: all(h.events(t, "completed") for t in sent) and not h.ui()["queue"], 45, "answers to %s" % (sent,)); h.idle()
    except AssertionError as e: bad("next Send: " + str(e)[:160])
    time.sleep(2); w, u = look(h, *sent); row["delivered"] = [w, u]; got = [t for e in h.events(None, "prompt") for t in e["tokens"]]; row["order"] = [t for t in got if t in sent]
    for t in sent:
        if got.count(t) != 1 or w[t]["history"] != 1 or w[t]["queue_db"] or w[t]["composer"]: bad("after the Send: %s is %d times in the prompts, %s" % (t, got.count(t), w[t]))
    if row["order"] != list(sent): bad("the order at the CLI is %s, not %s" % (row["order"], list(sent)))
    if u["box"] or u["error"]: bad("after the Send: composer %r, error %s" % (u["box"], u["error"]))
    cid = cid or conv(a, sent[0]); row["saved_draft"] = a.db("select draft from conversations where id=?", cid); reopen(h, cid); w, u = look(h, *sent); a.shot(sent[0] + "-end"); row["end"] = [w, u]
    if u["box"] or u["queue"] or any(x["draft_db"] or x["queue_db"] for x in w.values()): bad("DELIVERED TEXT IS BACK after a restart: composer %r, queue %s" % (u["box"], u["queue"])); h.fill("", clear=True); time.sleep(1)
    got = [t for e in h.events(None, "prompt") for t in e["tokens"]]
    for t in sent:
        if got.count(t) != 1: bad("after the restart: %s is %d times in the prompts" % (t, got.count(t)))


def in_queue_and_box(bad, when, w, u, s, n, late):
    if not (w[s]["queue_db"] == w[s]["queue_ui"] == 1) or w[s]["composer"] or w[s]["cli"] or w[s]["history"]: bad("%s: the first message is not once in the queue: %s" % (when, w[s]))
    # The space before the later text is a typed character: it stays if the composer was already empty.
    if (u["box"] or "").lstrip() != late or w[n]["queue_db"] or w[n]["cli"] or w[n]["history"]: bad("%s: the later text: composer %r, %s" % (when, u["box"], w[n]))


def step1(h, kind, hold):
    """The original defect. FIRST is saved, the database locks, Send is refused, SECOND is typed during the lock."""
    a = h.a; s, n = tok("s", "p"), tok("t", "p"); text = s + " write the report"; late = "later " + n; row, bad, note = make(h, "1", kind, "refused Send, second text, lock of %s s, then Send" % hold)
    open_kind(h, kind, saved=text); x11_focus(h); trace(h)
    with held(a) as lock: x11.key(RETURN); time.sleep(.6); x11.type(" " + late); time.sleep(max(0, hold - (time.time() - lock["since"])))
    row["lock_s"] = lock["for"]; time.sleep(4); w, u = look(h, s, n); a.shot(s + "-refused"); row["refused"] = [w, u]; row["trace"] = traced(h)[1]; cid = conv(a, s); row["draft_before_send"] = a.db("select draft from conversations where id=?", cid)
    if CONTROL and u["box"] != late: note("composer %r after the refusal" % u["box"])
    in_queue_and_box(bad, "refused", w, u, s, n, late); deliver(h, row, cid, (s, n)); done(h, row)


def step2(h, kind):
    """More text during the wait. The lock ends before the limit. The app closes when the turn answers."""
    a = h.a; s, n = tok("s", "s"), tok("t", "p"); late = "later " + n; row, bad, note = make(h, "2", kind, "text typed after Send, lock ends in time")
    pre = open_kind(h, kind); x11_focus(h); trace(h)
    with held(a) as lock: x11.type(s + " report"); time.sleep(.1); x11.key(RETURN); time.sleep(.4); x11.type(" " + late); time.sleep(1); row["wait"] = h.js("return q.box().value"); lock["free"]()
    row["lock_s"] = lock["for"]
    try: a.until(lambda: len(h.events(s, "piece")) > 2, 15, "first words")
    except AssertionError as e: bad("the message did not go out: " + str(e)[:120])
    time.sleep(1.3); w, u = look(h, s, n); a.shot(s + "-answering"); row["answering"] = [w, u]; row["trace"] = traced(h)[1]; cid = conv(a, s); row["running_at_quit"] = not h.events(s, "completed")
    if u["box"] != late: bad("the later text is not in the composer: %r" % u["box"])
    if w[s]["cli"] != 1 or w[s]["history"] != 1 or w[s]["composer"] or w[s]["queue_db"] or u["error"]: bad("the first message: %s, error %s" % (w[s], u["error"]))
    if w[n]["draft_db"] != 1: bad("the later text is not saved: %s" % w[n])
    if not row["running_at_quit"]: note("the answer ended before the quit")
    row["reopened_by"] = reopen(h, cid); w, u = look(h, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    if u["box"] != late: bad("reopened: the composer has %r" % u["box"])
    if once(w[s]) != 1 or w[s]["cli"] != 1: bad("reopened: the first message: %s" % w[s])
    if u["box"] == late: deliver(h, row, cid, (n,))
    if h.prompts(s) != 1: bad("the first message is %d times at the CLI" % h.prompts(s))
    h.fill("", clear=True); time.sleep(.8); done(h, row)


def step3(h, kind):
    """Send twice during the wait."""
    a = h.a; s = tok("s", "s"); row, bad, note = make(h, "3", kind, "Send pressed twice, lock ends in time"); open_kind(h, kind); x11_focus(h); trace(h)
    with held(a) as lock: x11.type(s + " report"); time.sleep(.1); x11.key(RETURN); time.sleep(.7); x11.key(RETURN); time.sleep(1); row["wait"] = h.ui(); lock["free"]()
    row["lock_s"] = lock["for"]; row["enters"] = h.js("return q.log.filter(e=>e.ev==='keydown'&&e.key==='Enter'&&e.trusted).length")
    try: a.until(lambda: len(h.events(s, "piece")) > 4, 15, "first words")
    except AssertionError as e: bad("the message did not go out: " + str(e)[:120])
    w, u = look(h, s); a.shot(s + "-answering"); row["answering"] = [w, u]; row["running"] = not h.events(s, "completed"); row["trace"] = traced(h)[1]
    if row["enters"] != 2: bad("GAP: the page got Enter %d times" % row["enters"])
    if u["label"] != "Stop response" or not row["running"]: bad("the button is %r while the turn runs (%s)" % (u["label"], row["running"]))
    if u["box"] or u["queue"] or u["error"] or u["alerts"] or any(e.get("err") for e in row["trace"]): bad("composer %r, queue %s, alerts %s" % (u["box"], u["queue"], u["alerts"]))
    deliver(h, row, conv(a, s), (s,), press=False); done(h, row)


def step4(h, kind, when):
    """The lock is longer than the limit."""
    a = h.a; s = tok("s", "p"); row, bad, note = make(h, "4", kind, "long lock, Send %s" % when); pre = open_kind(h, kind); text = pre + s + " report"; x11_focus(h); trace(h)
    with held(a) as lock:
        x11.type(s + " report")
        if when == "after the refused save":
            t = time.time()
            try: a.until(lambda: LOCKED in a.text().lower(), 12, "the refused draft save"); row["save_refused_after_s"] = round(time.time() - t, 1); time.sleep(1)
            except AssertionError: note("no error for the draft save in 12 s")
        else: time.sleep(.1)
        a.shot(s + "-before-send"); x11_focus(h); x11.key(RETURN); time.sleep(21)
    row["lock_s"] = lock["for"]; send, row["trace"] = traced(h); row["refused_after_ms"] = refusal(row["trace"], s); time.sleep(3); w, u = look(h, s); a.shot(s + "-refused"); row["refused"] = [w, u]
    # Two times: when the error shows, and when the text is in the composer again. An error of the earlier save is still on the page at Send.
    on = [e for e in row["trace"] if "gap" not in e and e["t"] >= 0]; was = when == "after the refused save"; row["error_after_ms"] = None
    for e in on:
        if e["err"] and not was: row["error_after_ms"] = e["t"]; break
        was = e["err"]
    row["result"] = "error %s ms, text back %s ms" % (row["error_after_ms"], row["refused_after_ms"])
    limit = 7000 if when == "after the refused save" else 12500
    if row["error_after_ms"] is None and row["refused_after_ms"] is None: bad("GAP: no refusal seen")
    elif (row["error_after_ms"] or row["refused_after_ms"]) > limit: bad("the error took %s ms" % (row["error_after_ms"] or row["refused_after_ms"]))
    if u["box"] != text or once(w[s]) != 1 or w[s]["cli"]: bad("the text is not once in the composer: %r %s" % (u["box"], w[s]))
    if w[s]["composer"] or w[s]["queue_db"]: deliver(h, row, conv(a, s), (s,))
    done(h, row)


VIEW = """const e=[...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].find(e=>e.getAttribute('aria-selected')==='true'||e.querySelector('[aria-selected=true]')||e.closest('[aria-selected=true]'));
return [e?.getAttribute('data-workspace-tab-key')?.replace('conversation:','')??null,q.box()?.value??null,q.button()?.getAttribute('aria-label')??null]"""


def views(h, seconds, names, until=None):
    """Each change of the open conversation, its composer and its button, with the time in seconds."""
    out = []; t = time.time()
    while time.time() - t < seconds:
        v = h.js(VIEW); v[0] = names.get(v[0], v[0])
        if not out or out[-1][1:] != v: out.append([round(time.time() - t, 2)] + v)
        if until and until(v): break
        time.sleep(.05)
    return out


def after_b(vs):
    """The views that are not B, after the first view of B."""
    i = next((i for i, v in enumerate(vs) if v[1] == "B"), len(vs)); return [v for v in vs[i:] if v[1] != "B"]


def step5(h, kind, end):
    """Send in A, then the view goes to B during the lock."""
    a = h.a; hold = {"lock ends in time": .6, "lock of 14 s": 13, "lock of 27 s": 26}[end]; quick = hold < 1
    b, s = tok("b", "p"), tok("s", "s" if quick else "p"); other = "text of b " + b; row, bad, note = make(h, "5", kind, "view changes to B during the wait, %s" % end)
    ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); x11_focus(h); x11.type(other); time.sleep(1.5); open_kind(h, kind); p = tab_at(h, cb) or row_at(h, cb); assert p, "B is not on the screen"
    x11_focus(h); trace(h); first = h.js(VIEW)[0]
    with held(a) as lock:
        x11.type(s + " report"); time.sleep(.1); x11.key(RETURN); time.sleep(.3); x11.move(*h.screen(p)); time.sleep(.1); x11.click()
        row["views"] = views(h, 2, {cb: "B", first: "A"}, lambda v: v[1] == other); seen = row["views"][-1][2] == other; row["views"] += views(h, hold, {cb: "B", first: "A"})
    row["lock_s"] = lock["for"]
    if not seen: bad("GAP: B was not in view during the lock")
    if quick:
        try: a.until(lambda: h.events(s, "completed"), 25, "answer in A")
        except AssertionError as e: bad("the message of A did not go out: " + str(e)[:120])
    row["views_after"] = views(h, 4, {cb: "B", first: "A"}); w, u = look(h, s, b); a.shot(s + "-view-B"); row["B"] = [w, u]
    away = after_b(row["views"] + row["views_after"])
    if away: bad("VIEW: the open conversation changed with no click, first at %s s to %s with composer %r" % tuple(away[0][:3]))
    elif u["box"] != other or u["queue"] or u["error"]: bad("B changed: composer %r, queue %s, alerts %s" % (u["box"], u["queue"], u["alerts"]))
    ca = conv(a, s); row["same_conversation"] = ca == cb
    if ca == cb: bad("the message went to B")
    if quick and (not ca or w[s]["cli"] != 1 or w[s]["history"] != 1 or w[s]["queue_db"] or w[s]["draft_db"]): bad("the message of A: %s" % w[s])
    if not ca: note("storage has no row with the message of A")
    try: row["A_opened_by"] = show(h, ca or first)
    except Exception as e: note("A was not opened: " + repr(e)[:120]); h.new()
    time.sleep(1.5); w, u = look(h, s, b); a.shot(s + "-view-A"); row["A"] = [w, u]
    if once(w[s]) != 1 or w[s]["cli"] > 1 or w[b]["composer"]: bad("A shows: %s, composer %r" % (w[s], u["box"]))
    if w[s]["cli"]:
        row["result"] = "WENT OUT"
        if u["box"] or u["queue"]: bad("the composer of A has %r, queue %s" % (u["box"], u["queue"]))
    elif w[s]["composer"]: row["result"] = "IN THE COMPOSER"; deliver(h, row, ca, (s,))
    elif w[s]["queue_ui"]: row["result"] = "IN THE QUEUE"; n = tok("t", "p"); h.fill("go on " + n); time.sleep(.4); deliver(h, row, ca, (s, n))
    show(h, cb); time.sleep(1); u = h.ui(); row["B_at_end"] = u["box"]
    if u["box"] != other: bad("the text of B is not there at the end: %r" % u["box"])
    h.fill("", clear=True); time.sleep(.8); done(h, row)


def switch(h, press):
    """No Send in A. The view goes from A to B during a lock. A record: does the view stay on B, and where does a Send go after that?"""
    a = h.a; b = tok("b", "p"); other = "text of b " + b; row, bad, note = make(h, "view", "no Send", "A to B during a lock of 13 s" + (", Send as soon as the view is back on A" if press else ""))
    ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); x11_focus(h); x11.type(other); time.sleep(1.5); ongoing(h); ca = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); names = {ca: "A", cb: "B"}; p = tab_at(h, cb) or row_at(h, cb); assert p and ca != cb
    with held(a) as lock:
        t = time.time(); x11.move(*h.screen(p)); time.sleep(.1); x11.click(); views(h, 2, names, lambda v: v[0] == "B")
        row["views"] = views(h, 11, names, lambda v: v[0] != "B"); back = row["views"][-1][1] != "B"; a.shot(b + "-during")
        if back and press: x11.key(RETURN)
        row["views"] += views(h, 13 - (time.time() - t), names)
    row["lock_s"] = lock["for"]; row["views_after"] = views(h, 8, names); w, u = look(h, b); a.shot(b + "-after"); row["after"] = [w, u]
    where = a.db("select distinct conversation_id from messages where content like ?", "%" + b + "%"); row["result"] = "view %s, text of B sent in %s" % ("BACK ON A" if back else "stays on B", [names.get(x[0], x[0]) for x in where] or "none")
    away = after_b(row["views"])
    if away: bad("VIEW: the open conversation changed with no click, first at %s s to %s with composer %r" % tuple(away[0][:3]))
    if any(names.get(x[0]) == "A" for x in where): bad("VIEW: the text of B was sent in A")
    h.idle(); show(h, cb); time.sleep(1); row["B_at_end"] = h.ui()["box"]; h.fill("", clear=True); time.sleep(.8); done(h, row)


def frozen(h, seconds, act=None, free=None):
    """The pointer moves each 50 ms. The page records each move and a thread pings the window. The longest silence is the freeze."""
    a = h.a; pings = []; stop = threading.Event()
    def ping():
        while not stop.is_set():
            t = time.time()
            try: a.js("return 1")
            except Exception as e: pings.append((t, 99)); return
            pings.append((t, time.time() - t)); time.sleep(.05)
    h.js("q.moves=[]"); th = threading.Thread(target=ping); t0 = time.time(); i = 0
    if act: act()
    th.start()
    while time.time() - t0 < seconds:
        if free and time.time() - t0 > free[0]: free[1](); free = None
        i += 1; x11.move(900 + i % 40, 640); time.sleep(.05)
    stop.set(); th.join(30); m = h.js("return q.moves??[]"); gaps = [b - a for a, b in zip([t0 * 1000] + m, m + [time.time() * 1000])]
    return {"moves": len(m), "longest_gap_without_a_move_ms": round(max(gaps)), "longest_ping_ms": round(max(p[1] for p in pings) * 1000)}


def terminal(h, state):
    """Open a terminal. A long silence is a frozen window. It is a record, and does not fail the PR."""
    a = h.a; s = tok("s", "p"); row, bad, note = make(h, "5", "terminal", state); ongoing(h); cid = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); assert cid; x11_focus(h); trace(h); n = lambda: h.js("return [...document.querySelectorAll('.terminal-xterm-host,.terminal-pane')].filter(q.shown).length"); lock = None
    with held(a, state != "no lock") as lock:
        if "text" in state: x11.type(s + " report"); time.sleep(.45)
        if "Send" in state: x11.key(RETURN); time.sleep(.2)
        e = h.js("return [...document.querySelectorAll('button[aria-label=\"New tab\"]')].filter(q.shown).map(q.rect)[0]"); x11.move(*h.screen(e)); time.sleep(.1); x11.click()
        try: p = a.until(lambda: h.js("const e=[...document.querySelectorAll('[role=menuitem]')].find(e=>q.shown(e)&&!e.disabled&&e.innerText.includes('New Terminal'));return e?q.rect(e):null"), 12, "New Terminal")
        except AssertionError as x: bad("GAP: " + str(x)[:120]); lock["free"](); done(h, row); return
        x11.move(*h.screen(p)); time.sleep(.1); row["clicked_after_lock_s"] = round(time.time() - lock["since"], 2)
        row["freeze"] = frozen(h, 12, x11.click, (8, lock["free"]))
    row["lock_s"] = lock.get("for"); time.sleep(2); row["terminal_shown"] = n(); a.shot(s + "-terminal"); w, u = look(h, s); row["text"] = w[s]; row["alerts"] = u["alerts"]; row["result"] = "silence %d ms, ping %d ms, terminal %s" % (row["freeze"]["longest_gap_without_a_move_ms"], row["freeze"]["longest_ping_ms"], bool(row["terminal_shown"]))
    if not row["terminal_shown"]: note("no terminal on the screen")
    if state != "no lock":
        time.sleep(3); row["shown_by"] = show(h, cid); time.sleep(1.5); w, u = look(h, s); row["back"] = [w, u]; a.shot(s + "-back")
        if ("text" in state) and once(w[s]) != 1: bad("the text is not there once: %s" % w[s])
        h.fill("", clear=True); time.sleep(.8)
    done(h, row)


def step6(h, kind, saved):
    """Quit during the lock. A record of the text that returns."""
    a = h.a; s = tok("s", "p"); text = s + " report"; row, bad, note = make(h, "6", kind, "quit during the lock, text typed %s the lock" % ("before" if saved else "during")); pre = open_kind(h, kind, saved=text if saved else ""); x11_focus(h); trace(h)
    with held(a) as lock:
        if not saved: x11.type(text); time.sleep(.1)
        x11.key(RETURN); time.sleep(1.2); a.shot(s + "-waiting"); t = time.time(); row["ended"] = a.quit(); row["quit_took_s"] = round(time.time() - t, 1)
        if not row["ended"]: note("the app was still there 20 s after the quit"); a.kill()
    row["lock_s"] = lock["for"]; h.start(); time.sleep(4); cid = conv(a, s)
    if cid: show(h, cid); time.sleep(1.5)
    w, u = look(h, s); a.shot(s + "-reopened"); row["reopened"] = [w, u]; row["drafts"] = a.db("select draft from conversations where draft<>''"); row["result"] = "BACK" if w[s]["composer"] else "QUEUE" if w[s]["queue_db"] else "HISTORY" if w[s]["history"] else "NOT SAVED"
    if once(w[s]) > 1 or w[s]["cli"] > 1: bad("the message is there twice: %s" % w[s])
    if saved and row["result"] != "BACK": bad("the saved text did not return: %s" % w[s])
    if w[s]["composer"]: deliver(h, row, cid, (s,))
    else: h.fill("", clear=True)
    time.sleep(.6); done(h, row)


def step7(h, kind):
    """More text during the wait, and the lock lasts until the refusal. Then a restart."""
    a = h.a; s, n = tok("s", "p"), tok("t", "p"); late = "later " + n; row, bad, note = make(h, "7", kind, "text typed after Send, long lock, then a restart"); open_kind(h, kind); x11_focus(h); trace(h)
    with held(a) as lock: x11.type(s + " report"); time.sleep(.1); x11.key(RETURN); time.sleep(.5); x11.type(" " + late); time.sleep(16); w, u = look(h, s, n); row["locked"] = [w, u]; a.shot(s + "-locked")
    row["lock_s"] = lock["for"]; time.sleep(7); w, u = look(h, s, n); a.shot(s + "-refused"); row["refused"] = [w, u]; row["trace"] = traced(h)[1]; in_queue_and_box(bad, "refused", w, u, s, n, late); cid = conv(a, s) or conv(a, n)
    if w[n]["draft_db"] != 1: bad("the later text is not saved: %s" % w[n])
    row["reopened_by"] = reopen(h, cid); w, u = look(h, s, n); a.shot(s + "-reopened"); row["reopened"] = [w, u]; in_queue_and_box(bad, "reopened", w, u, s, n, late)
    if not cid: note("storage has no row for it")
    if (u["box"] or "").lstrip() == late: deliver(h, row, cid, (s, n))
    else: h.fill("", clear=True); time.sleep(.8)
    done(h, row)


def step8(h, edit):
    """A trigger refuses the message. FIRST is edited and restored during the wait, and the lock ends before the limit."""
    a = h.a; s = tok("s", "p"); text = s + " first"; row, bad, note = make(h, "8", "ongoing", "text edited and restored %s, refused by a trigger" % edit); open_kind(h, "ongoing"); cid = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); assert cid; refuse(a, s); row["trigger"] = a.db("select sql from sqlite_master where name='qa_refuse'")[0][0]; x11_focus(h); trace(h)
    with held(a) as lock:
        x11.type(text); time.sleep(.1); x11.key(RETURN); time.sleep(.5 if edit == "early in the wait" else 2.2); x11.type("x"); time.sleep(.15); row["edited"] = h.js("return q.box().value"); x11.key(BACKSPACE); time.sleep(1.6 if edit == "early in the wait" else .05); row["restored"] = h.js("return q.box().value"); lock["free"]()
    row["lock_s"] = lock["for"]; time.sleep(2); w, u = look(h, s); a.shot(s + "-refused"); row["refused"] = [w, u]; row["trace"] = traced(h)[1]; row["refused_by_trigger"] = "qa refused" in a.text().lower()
    if row["edited"] != text + "x" or row["restored"] != text or lock["for"] > 4.5 or not row["refused_by_trigger"]: bad("GAP: edited %r, restored %r, lock %s s, trigger %s" % (row["edited"], row["restored"], lock["for"], row["refused_by_trigger"]))
    if any(e.get("err") for e in row["trace"]): note("a save was refused by the lock too")
    if u["box"] != text or once(w[s]) != 1: bad("refused: the composer has %r, %s" % (u["box"], w[s]))
    if w[s]["draft_db"] != 1: bad("the saved draft is empty: %s" % w[s])
    a.quit(); allow(a); h.start(); time.sleep(4); show(h, cid); time.sleep(1.5)
    w, u = look(h, s); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    if u["box"] != text: bad("LOST: the composer has %r after the restart, %s" % (u["box"], w[s]))
    else: deliver(h, row, cid, (s,))
    done(h, row)


KINDS = ("new", "ongoing"); ALL = ("new", "cold", "ongoing"); FAST, SLOW = "within 1 s of typing", "after the refused save"
def g1(h): [guard(h, step1, k, t) for t in (7.5, 14) for k in KINDS]
def g2(h): [guard(h, step2, k) for k in ALL]
def g3(h): [guard(h, step3, k) for k in ALL]
def g4(h): [guard(h, step4, k, w) for w in (FAST, SLOW) for k in ALL]
def g5(h): [guard(h, step5, k, e) for e in ("lock ends in time", "lock of 14 s", "lock of 27 s") for k in KINDS]; guard(h, step5, "cold", "lock ends in time")
def gv(h): [guard(h, switch, x) for x in (False, True)]
def gt(h): [guard(h, terminal, s) for s in ("no lock", "lock", "lock, text not saved yet", "lock, text and Send")]
def g6(h): [guard(h, step6, k, s) for s in (True, False) for k in KINDS]; guard(h, step6, "cold", False)
def g7(h): [guard(h, step7, k) for k in ALL]
def g8(h): [guard(h, step8, e) for e in ("early in the wait", "at the end of the wait") * 2]
GROUPS = {"1": g1, "2": g2, "3": g3, "4": g4, "5": g5, "view": gv, "terminal": gt, "6": g6, "7": g7, "8": g8}


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); allow(a); GROUPS[name](h); allow(a)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str)
    say("TABLE", CLI, lib.DEFAULT)
    for r in ROWS: say("  %-4s %-80s %-10s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result") or ("refused after %s ms" % r["refused_after_ms"] if "refused_after_ms" in r else ""), "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
