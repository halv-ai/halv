"""QA of a new conversation that storage refused, in the real Linux app with a fake CLI.

Another process holds the write lock of the test profile. Nothing is saved before the lock. Keys and clicks are real X11 events.
QA_CONTROL=1 (the build of main) records and does not fail the job."""
import json, os, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, locked_draft as ld
from lib import OUT, install, say, sweep
from early_stop import CLI, CONTROL, ONLY, RESULTS, RETURN, ROWS, check, guard, tok, x11, x11_focus
from refused_send import alerts, conv, held, show

FAST, SLOW = "during the first save attempt", "after the first error"
FAMILIES = ("haiku", "sonnet")


def start(h, name, what): row, bad, note = ld.make(h, name, "cold", what); ld.open_kind(h, "cold"); x11_focus(h); ld.trace(h); return row, bad, note
def look(h, s): w, u = ld.look(h, s); w[s]["rows"] = h.a.db("select count(*) from conversations where draft like ? or id in (select conversation_id from messages where content like ?)", *["%" + s + "%"] * 2)[0][0]; return w, u
def refused(h, seconds=14): h.a.until(lambda: ld.LOCKED in h.a.text().lower(), seconds, "the refused save")
def end(h): h.fill("", clear=True); time.sleep(1)


def saved(h, send, hold, how):
    """The text is refused, the lock ends, the app closes and opens again."""
    a = h.a; s = tok("s", "p"); text = s + " report"; row, bad, note = start(h, "text", "%s, lock of %d s, then %s" % ("Send refused" if send else "no Send", hold, how))
    with held(a) as lock:
        x11.type(text); time.sleep(.1)
        for _ in range(send): x11.key(RETURN); time.sleep(.6)
        time.sleep(max(0, hold - (time.time() - lock["since"]))); w, u = look(h, s); row["locked"] = [w, u]; a.shot(s + "-locked")
    row["lock_s"] = lock["for"]; time.sleep(8); w, u = look(h, s); row["free"] = [w, u]; row["trace"] = ld.traced(h)[1]; a.shot(s + "-free")
    if not any(e.get("err") for e in row["trace"]): bad("GAP: no refusal seen")
    if ld.once(w[s]) != 1 or w[s]["cli"]: bad("before the restart the text is not in the app once: %s" % w[s])
    if w[s]["rows"] != 1: bad("the text is in %d rows of storage" % w[s]["rows"])
    (a.kill if how == "SIGKILL" else a.quit)(); h.start(); time.sleep(4); row["opened_on"] = h.ui()["box"]; cid = conv(a, s)
    if cid: row["reopened_by"] = show(h, cid); time.sleep(1.5)
    w, u = look(h, s); row["reopened"] = [w, u]; a.shot(s + "-reopened")
    row["result"] = "text back %d time(s)" % ld.once(w[s])
    if ld.once(w[s]) != 1 or w[s]["rows"] != 1 or w[s]["cli"]: bad("after the restart: %s" % w[s])
    if w[s]["composer"]:
        if u["box"] != text: bad("the composer has %r" % u["box"])
        ld.deliver(h, row, cid, (s,))
    elif w[s]["queue_ui"]: n = tok("t", "p"); h.fill("go on " + n); time.sleep(.4); ld.deliver(h, row, cid, (s, n))
    else: end(h)
    ld.done(h, row)


def options(h):
    """Opens the response options with a click. The answer has the model groups and the model on the screen."""
    p = h.a.until(lambda: h.js("const e=[...document.querySelectorAll('button[aria-label^=\"Response options\"]')].find(q.shown);return e?q.rect(e):null"), 10, "Response options"); x11.move(*h.screen(p)); time.sleep(.1); x11.click()
    return h.a.until(lambda: h.js("const e=document.querySelector('[role=dialog][aria-label=\"Response options\"] select');return e?{value:e.value,all:[...e.options].map(o=>[o.value,o.textContent,o.parentElement.label??''])}:null"), 10, "model list")
def shut(h): x11.key(es.ESCAPE); time.sleep(.3); h.a.until(lambda: not h.js("return !!document.querySelector('[role=dialog][aria-label=\"Response options\"]')"), 5, "closed options")
def pick(h):
    """Another Claude model than the one on the screen."""
    now = options(h); other = next(o for o in now["all"] if o[0] != now["value"] and o[0] in FAMILIES)
    h.js("const e=document.querySelector('[role=dialog][aria-label=\"Response options\"] select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,arguments[0]);e.dispatchEvent(new Event('change',{bubbles:true}))", other[0])
    time.sleep(.3); shut(h); return now["value"], other[0]


def model(h, when, hold):
    """The model changes while storage has no row. The model on the screen, in storage and at the CLI must be the same."""
    a = h.a; s = tok("s", "p"); row, bad, note = start(h, "model", "changed %s, lock of %s s" % (when, hold) if hold else "changed with no lock")
    with held(a, bool(hold)) as lock:
        x11.type(s + " report")
        if when == SLOW: refused(h)
        else: time.sleep(1.2)
        row["changed_after_s"] = round(time.time() - lock["since"], 2); row["models"] = pick(h)
        if when == FAST and hold and ld.LOCKED in a.text().lower(): bad("GAP: the first attempt ended before the change")
        time.sleep(max(0, hold - (time.time() - lock["since"])))
    row["lock_s"] = lock.get("for"); time.sleep(8); w, u = look(h, s); row["free"] = [w, u]
    row["screen"] = options(h)["value"]; shut(h); route = lambda: a.db("select agent_backend,agent_session_model from conversations where id=?", conv(a, s)); row["storage"] = route(); a.shot(s + "-free")
    if row["screen"] != row["models"][1]: bad("the screen shows %s, not %s" % (row["screen"], row["models"][1]))
    x11_focus(h); x11.key(RETURN)
    try: h.answered(s, 45)
    except AssertionError as e: bad("Send: " + str(e)[:160])
    got = h.events(s, "prompt"); argv = [e["argv"] for e in h.events(None, "start") if got and e["pid"] == got[0]["pid"]]; row["cli_model"] = argv[0][argv[0].index("--model") + 1] if argv and "--model" in argv[0] else None; row["storage_after"] = route()
    chosen = row["models"][1]; want = [("claude_session", chosen)]
    row["result"] = "screen %s, storage %s, CLI %s" % (row["screen"], row["storage"], row["cli_model"])
    if len(got) != 1: bad("the message is %d times at the CLI" % len(got))
    if row["cli_model"] != chosen: bad("the CLI got the model %s, not %s" % (row["cli_model"], chosen))
    if row["storage"] != want or row["storage_after"] != want: bad("storage has %s, then %s, not %s" % (row["storage"], row["storage_after"], want))
    a.quit(); h.start(); time.sleep(4); show(h, conv(a, s)); time.sleep(1); row["reopened"] = options(h)["value"]; shut(h)
    if row["reopened"] != row["models"][1]: bad("after the restart the screen shows %s" % row["reopened"])
    ld.done(h, row)


def from_history(h, cid):
    """A conversation without a tab is in the History of its workspace in the sidebar."""
    find = "const b=[...document.querySelectorAll('.project-tree-root .project-tree-history-button')][0],e=arguments[0]?b:b?.closest('[role=treeitem]')??b?.parentElement?.parentElement;if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+Math.min(r.height,28)/2,b.hasAttribute('data-open')]"
    p = h.a.until(lambda: h.js(find, False), 8, "workspace with a History"); x11.move(*h.screen(p[:2])); time.sleep(.6)
    if not p[2]: x11.move(*h.screen(h.js(find, True)[:2])); time.sleep(.4); x11.click(); time.sleep(.8)
    h.a.shot("history"); how = show(h, cid); assert how == "sidebar row", how; return "History"


DRAFT = "const e=document.querySelector('.workspace-tab[data-draft=\"true\"]');"
def closed(h, when):
    """The draft tab closes while storage has no row. The text goes to the list, and no tab comes back."""
    a = h.a; s = tok("s", "p"); row, bad, note = start(h, "closed", "draft tab closed " + when); tabs = lambda: h.js("return [...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].map(e=>e.getAttribute('data-workspace-tab-key'))")
    with held(a) as lock:
        x11.type(s + " report")
        if when == SLOW: refused(h)
        else: time.sleep(1.2)
        p = h.js(DRAFT + "return e?q.rect(e):null"); assert p, "no draft tab"; x11.move(*h.screen(p)); time.sleep(.4)
        p = h.js(DRAFT + "return q.rect(e.closest('.workspace-tab-item').querySelector('.workspace-tab-close'))"); x11.move(*h.screen(p)); time.sleep(.2); x11.click(); time.sleep(1); row["closed_after_s"] = round(time.time() - lock["since"], 2)
        if h.js(DRAFT + "return !!e"): bad("GAP: the draft tab is still there")
        row["tabs"] = tabs(); a.shot(s + "-closed"); time.sleep(max(0, 14 - (time.time() - lock["since"])))
    row["lock_s"] = lock["for"]; time.sleep(8); w, _ = ld.look(h, s); cid = conv(a, s); row["tabs_after"] = tabs(); row["where"] = w; a.shot(s + "-free")
    if not cid or w[s]["draft_db"] != 1 or w[s]["cli"]: bad("the closed text is not saved once: %s" % w[s])
    if cid and "conversation:" + cid in row["tabs_after"]: bad("the closed tab came back")
    if cid: row["shown_by"] = from_history(h, cid); time.sleep(1); row["box"] = h.ui()["box"]; end(h)
    if cid and row["box"] != s + " report": bad("the composer has %r" % row["box"])
    row["result"] = "saved %s, tab back %s" % (bool(cid), bool(cid) and "conversation:" + cid in row["tabs_after"]); ld.done(h, row)


def cleared(h, when):
    """The text is removed during the lock. No conversation is created."""
    a = h.a; s = tok("s", "p"); row, bad, note = start(h, "cleared", "text removed " + when); count = lambda: a.db("select count(*) from conversations")[0][0]; before = count()
    with held(a) as lock:
        x11.type(s + " report")
        if when == SLOW: refused(h)
        else: time.sleep(1.2)
        h.fill("", clear=True); row["box"] = h.ui()["box"]; time.sleep(max(0, 14 - (time.time() - lock["since"])))
    row["lock_s"] = lock["for"]; time.sleep(8); row["rows"] = [before, count()]; w, u = ld.look(h, s); row["after"] = [w, u]; a.shot(s + "-free"); row["result"] = "%d new row(s)" % (row["rows"][1] - before)
    if row["box"]: bad("GAP: the text was not removed")
    if ld.once(w[s]) or w[s]["draft_db"]: bad("the removed text is back: %s" % w[s])
    if row["rows"][1] != before: bad("%d empty conversation(s) created" % (row["rows"][1] - before))
    ld.done(h, row)


def g_text(h):
    for c in ((1, 16, "quit"), (1, 16, "SIGKILL"), (0, 12, "quit"), (0, 25, "SIGKILL"), (3, 25, "quit")): guard(h, saved, *c)
def g_model(h): [guard(h, model, *c) for c in ((None, 0), (FAST, 12), (SLOW, 12), (FAST, 25), (SLOW, 25))]
def g_tab(h): [guard(h, closed, w) for w in (FAST, SLOW)]; [guard(h, cleared, w) for w in (FAST, SLOW)]
def more(h):
    """More text after a refused Send. Storage has no row, so the app keeps all the text in the composer."""
    a = h.a; s, n = tok("s", "p"), tok("t", "p"); text = s + " report later " + n; row, bad, note = start(h, "more", "text typed after Send, lock of 17 s, then quit")
    with held(a) as lock: x11.type(s + " report"); time.sleep(.1); x11.key(RETURN); time.sleep(.5); x11.type(" later " + n); time.sleep(16)
    row["lock_s"] = lock["for"]; time.sleep(8); w, u = ld.look(h, s, n); row["free"] = [w, u]; a.shot(s + "-free"); a.quit(); h.start(); time.sleep(4); cid = conv(a, s)
    if cid: show(h, cid); time.sleep(1.5)
    w, u = ld.look(h, s, n); row["reopened"] = [w, u]; a.shot(s + "-reopened"); row["result"] = "composer %r" % u["box"]
    if u["box"] != text or ld.once(w[s]) != 1 or ld.once(w[n]) != 1 or w[s]["cli"]: bad("the text is not in the composer once: %s" % w)
    end(h); ld.done(h, row)


def g_later(h): guard(h, more); guard(h, ld.step2, "cold")
GROUPS = {"text": g_text, "model": g_model, "tab": g_tab, "later": g_later}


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
    say("TABLE", os.environ["QA_BUILD"])
    for r in ROWS: say("  %-4s %-80s %-10s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result") or "", "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
