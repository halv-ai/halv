"""QA of PR #505 in the real Linux app with a fake CLI: each draft keeps its own @conversation references.

Every row checks the fields on the screen and the prompts that reached the CLI: the typed text, the @titles and the
quoted conversations. Keys and clicks are real X11 events. The app is not changed."""
import json, os, shutil, subprocess, sys, time, traceback
import early_stop as es, lib, refused_send as rs
from early_stop import CLI, CONTROL, ESCAPE, ONLY, RESULTS, RETURN, ROWS, check, enqueue, guard, ongoing, tok, x11, x11_focus
from lib import KEY, OUT, install, say, sweep
from refused_send import allow, conv, error, held, refuse, row_at, show, tab_at

REF = {}  # name -> token of its history
RUN = "//button[@data-message-action='run-in-new-worktree']"


def names(u): return sorted(c.split()[0] for c in u["chips"])
def send(h): x11_focus(h); x11.key(RETURN)
def sent(h, t): return [e for e in h.events(None, "prompt") if t in e["body"]]
def last(kind="w"): return "qa3848%s%s%03dp" % (CLI[1], kind, es.serial)


def cite(h, name):
    """Types @Name and takes the entry from the list with the pointer."""
    a = h.a; had = len(h.ui()["chips"]); box = h.ui()["box"] or ""; h.fill(("" if not box or box.endswith(" ") else " ") + "@" + name + " ledger")
    el = a.until(lambda: h.js("return [...document.querySelectorAll('button')].find(b=>q.shown(b)&&b.innerText.startsWith('@'+arguments[0])&&b.innerText.includes('Conversation'))??null", name + " ledger"), 10, "mention of " + name)
    a.at(el[KEY]); a.until(lambda: name in names(h.ui()) and len(h.ui()["chips"]) == had + 1, 10, "chip of " + name)


class Row:
    def __init__(self, h, case, token): self.h, self.d = h, {"case": case, "token": token, "problems": [], "views": {}}; self.t = token
    def bad(self, s): self.d["problems"].append(s)
    def view(self, label, box, refs, cid=None):
        """Opens the conversation, if one is given, and compares its field."""
        h = self.h
        if cid: show(h, cid); time.sleep(.8)
        u = h.ui(); got = (u["box"] or "").strip(); self.d["views"][label] = {"box": got, "refs": names(u), "queue": u["queueText"]}; h.a.shot("%s-%s" % (self.t, label.replace(" ", "-")))
        if got != box: self.bad("%s: the text is %r, not %r" % (label, got, box))
        if names(u) != sorted(refs): self.bad("%s: the references are %s, not %s" % (label, names(u), sorted(refs)))
        return u
    def clean(self): self.h.new(); self.view("new conversation", "", [])
    def got(self, t, refs, steer=False):
        """The CLI got the message once, with these references and their history only."""
        ps = sent(self.h, t); q = [[x["title"].split()[0] for x in e["quotes"]] for e in ps]; r = [[x[1:].split()[0] for x in e["refs"]] for e in ps]; self.d.setdefault("cli", {})[t] = {"times": len(ps), "titles": r, "quoted": q, "steer": [e["steer"] for e in ps], "body": [e["body"] for e in ps]}
        n = self.h.a.db("select count(*) from messages where role='user' and content like ?", "%" + t + "%")[0][0]
        if len(ps) != 1 or n != 1: self.bad("%s reached the CLI %d times, history has it %d times" % (t, len(ps), n))
        for e, a, b in zip(ps, q, r):
            if sorted(a) != sorted(refs) or sorted(b) != sorted(refs): self.bad("%s has the titles %s and the quotes %s, not %s" % (t, b, a, refs))
            for x in e["quotes"]:
                name = x["title"].split()[0]; wrong = [k for k, v in REF.items() if (v in x["tokens"]) != (k == name)]
                if wrong: self.bad("%s: the quote of %s has the wrong history: %s" % (t, name, x["tokens"]))
            if e["steer"] != steer: self.bad("GAP: %s went out as %s" % (t, "a steer" if e["steer"] else "a new turn"))
    def end(self):
        self.d["result"] = "GAP" if any("GAP" in p for p in self.d["problems"]) else "FAIL" if self.d["problems"] else "OK"; ROWS.append(self.d); say("ROW", "FAIL" if self.d["problems"] else "PASS", json.dumps(self.d, ensure_ascii=False))


def wipe(h):
    """Takes the references out, then the text, and waits for the save."""
    for _ in range(4):
        b = h.js("const f=q.box()?.closest('form');return [...(f?.querySelectorAll('button[aria-label^=\"Remove \"]')??[])].filter(e=>q.shown(e)&&e.getAttribute('aria-label')!=='Remove queued message')")
        if not b: break
        h.a.at(b[0][KEY]); time.sleep(.3)
    h.fill("", clear=True); time.sleep(1.8)


def fresh(h, row=None):
    h.new(); u = h.ui()
    if u["chips"] or u["box"]: (row.bad if row else lambda s: say("GAP", s))("a new conversation starts with %s %r" % (names(u), u["box"])); wipe(h)


def draft(h, name, kind="s", existing=False):
    """An unsent text with one reference, in a new or in an answered conversation."""
    if existing: ongoing(h); cid = conv(h.a, last())
    else: fresh(h)
    t = tok("d", kind); text = "unsent text " + t; cite(h, name); h.fill(text); time.sleep(2); u = h.ui(); assert names(u) == [name] and u["box"].strip() == text, u
    return conv(h.a, t), text, t


def pointer(h, cid): p = tab_at(h, cid) or row_at(h, cid); assert p, "the other conversation is not on the screen"; return p
def hit(h, p): x11.move(*h.screen(p)); time.sleep(.03); x11.click()
def entered(h, what="Enter"): h.a.until(lambda: h.js("return q.log.some(e=>e.ev==='keydown'&&e.key===arguments[0])", what), 5, what + " in the page")
def answered(h, t, s=70): h.a.until(lambda: h.events(t, "completed"), s, "answer to " + t); time.sleep(2.5)
def lock_ok(row, lock): row.d["lock_s"] = lock.get("for"); (lock.get("for") or 0) > 4.7 and row.bad("GAP: the lock was held %s s, near the 5 s limit of the app" % lock.get("for"))


# 1. Two drafts
def two(h, view):
    a = h.a; m = tok("m", "m"); b = tok("b", "s"); btext = "text of B " + b; r = Row(h, "1 two drafts, " + view, m); fresh(h, r); cite(h, "Alpha"); h.fill("first of A " + m); time.sleep(.8)
    if view == "B open, @Beta added while A goes out":
        with held(a) as lock: send(h); time.sleep(.3); h.new(); cite(h, "Beta"); lock["free"]()
        lock_ok(r, lock); h.fill(btext)
    else: send(h); a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words"); fresh(h, r); cite(h, "Beta"); h.fill(btext)
    time.sleep(2); ca, cb = conv(a, m), conv(a, b); assert ca and cb and ca != cb, (ca, cb)
    if h.events(m, "completed"): r.bad("GAP: A ended before the check")
    if view == "A open": show(h, ca)
    answered(h, m)
    for label, cid, box, refs in ([("A at the end", ca, "", []), ("B", cb, btext, ["Beta"])] if view == "A open" else [("B at the end", None, btext, ["Beta"]), ("A", ca, "", [])]): r.view(label, box, refs, cid)
    r.got(m, ["Alpha"])
    if view != "A open": show(h, cb)
    if names(h.ui()) == ["Beta"]: send(h); answered(h, b); r.view("B after its send", "", []); r.got(b, ["Beta"])
    else: wipe(h)
    r.clean(); r.end()


# 2 and 3. Run in a new worktree
def busy(h):
    """A shell command of another conversation uses the folder until .git/qa-go exists."""
    a = h.a; f = a.home + "/repos/alpha/.git/qa-go"; os.path.exists(f) and os.remove(f); ongoing(h); h.fill("!while [ ! -e .git/qa-go ]; do sleep 0.3; done"); time.sleep(.5); x11_focus(h); x11.key(RETURN)
    a.until(lambda: a.db("select count(*) from messages where content like '%while [ ! -e .git/qa-go%'")[0][0] and h.label() != "Send message", 20, "running shell command"); time.sleep(1)
def go(a): open(a.home + "/repos/alpha/.git/qa-go", "w").close()
def trees(a): return subprocess.run(["git", "-C", a.home + "/repos/alpha", "worktree", "list"], capture_output=True, text=True).stdout.count("\n")


def retry(h, leave=None, real=True):
    a = h.a; go(a); s = tok("w", "s"); text = "write the report " + s; r = Row(h, "%s Run in a new worktree, %s%s" % ("3" if leave else "2", leave or "A stays open", "" if real else " (busy answer of the disk)"), s); d = draft(h, "Gamma") if leave else None
    if real: busy(h)
    fresh(h, r); cite(h, "Alpha"); h.fill(text); time.sleep(.8)
    if not real: refuse(a, s, say=rs.BUSY)
    send(h); a.until(lambda: error(h, "workspace") and a.find(RUN), 30, "refusal of the busy workspace"); time.sleep(2.5); r.view("refused", text, ["Alpha"]); allow(a); ca = conv(a, s)
    cite(h, "Beta"); time.sleep(1); r.view("Beta added", text, ["Alpha", "Beta"]); n = trees(a); b = next(e for e in a.find(RUN) if h.js("return q.shown(arguments[0])", {KEY: e})); p = pointer(h, d[0]) if leave else None; a.at(b)
    if leave == "new worktree made, then B": a.until(lambda: trees(a) > n, 30, "new worktree")
    if leave == "message at the CLI, then B": a.until(lambda: sent(h, s), 40, "prompt")
    if leave == "message at the CLI, then B": p = a.until(lambda: tab_at(h, d[0]) or row_at(h, d[0]), 10, "B on the screen")  # the new worktree moves the tabs and the rows
    if leave: hit(h, p); r.d["left_after_prompt"] = bool(sent(h, s))
    if leave == "message at the CLI, then B":
        time.sleep(1); r.d["B_opened"] = h.ui()["box"].strip() == d[1]; r.d["answer_running_when_B_opened"] = not h.events(s, "completed")
        if not r.d["B_opened"]: r.bad("GAP: the click did not open B")
    answered(h, s, 90); time.sleep(3)
    if leave: r.view("B", d[1], ["Gamma"])
    ca = conv(a, s); r.view("A at the end", "", ["Beta"], ca if leave else None); r.got(s, ["Alpha"]); r.d["new_worktrees"] = trees(a) - n
    if trees(a) != n + 1: r.bad("%d new worktrees" % (trees(a) - n))
    if names(h.ui()) == ["Beta"]: x = tok("n", "s"); h.fill("next message " + x); time.sleep(.5); send(h); answered(h, x); r.view("A after the next message", "", []); r.got(x, ["Beta"])
    r.clean()
    if leave: r.view("B later", d[1], ["Gamma"], d[0]); wipe(h)
    go(a); time.sleep(1); r.end()


# 4. Queue
def queue(h, view):
    a = h.a; m, q = tok("m", "m"), tok("q", "s"); r = Row(h, "4 queue, " + view, m); d = draft(h, "Gamma") if "B" in view else None; fresh(h, r); cite(h, "Alpha"); h.fill("first " + m); time.sleep(.8); keep = None
    if view == "B open during both sends":
        p = pointer(h, d[0])
        with held(a) as lock: h.js("q.log.length=0"); send(h); entered(h); hit(h, p); time.sleep(1.5); r.d["B_during_send"] = names(h.ui()); lock["free"]()
        lock_ok(r, lock); a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words"); r.view("B while A answers", d[1], ["Gamma"]); show(h, conv(a, m))
    else: send(h); a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words")
    ca = conv(a, m); r.view("A while it answers", "", []); cite(h, "Beta"); enqueue(h, q); time.sleep(.5); u = h.ui(); r.d["queued"] = u["queueText"]
    if u["chips"]: r.bad("the field keeps %s after the message went to the queue" % names(u))
    if view == "A open with new text and @Gamma": keep = "unsent words"; cite(h, "Gamma"); h.fill(keep); time.sleep(.5)
    if d: show(h, d[0])
    if h.events(m, "completed"): r.bad("GAP: the first answer ended too early")
    answered(h, q, 90)
    if d: r.view("B at the end", d[1], ["Gamma"])
    r.view("A at the end", keep or "", ["Gamma"] if keep else [], ca if d else None); r.got(m, ["Alpha"]); r.got(q, ["Beta"]); time.sleep(3); r.got(q, ["Beta"])
    if keep: wipe(h)
    r.clean()
    if d: show(h, d[0]); r.view("B later", d[1], ["Gamma"]); wipe(h)
    r.end()


# 5. Refused first message
def refused(h, view):
    a = h.a; s = tok("t", "s"); text = "write the report " + s; r = Row(h, "5 refused, " + view, s); fresh(h, r); cite(h, "Alpha"); h.fill(text); time.sleep(.8); refuse(a, s); send(h)
    a.until(lambda: error(h, "disk"), 15, "refusal"); time.sleep(2.5); r.view("refused", text, ["Alpha"]); allow(a); d = None
    if view == "another draft before the edit": ca = conv(a, s); d = draft(h, "Beta"); show(h, ca); time.sleep(.5); r.view("A again", text, ["Alpha"])
    h.fill(" with an edit"); time.sleep(1); send(h); answered(h, s); r.view("A at the end", "", []); r.got(s, ["Alpha"]); b = [e["body"].strip() for e in sent(h, s)]
    if b and b[-1] != text + " with an edit": r.bad("the CLI got %r" % b)
    r.clean()
    if d: r.view("B", d[1], ["Beta"], d[0]); wipe(h)
    r.end()


# 6. A message in the middle of an answer
def steer(h, to, slow):
    a = h.a; r = None; d = draft(h, "Beta", existing=to == "answered conversation with @Beta") if "@Beta" in to else None; ongoing(h); ca = conv(a, last()); m, s = tok("m", "m"), tok("s", "s"); r = Row(h, "6 steer, %s%s" % (to, ", slow disk" if slow else ""), s)
    h.fill("first " + m); time.sleep(.5); send(h); a.until(lambda: len(h.events(m, "piece")) > 1, 30, "first words"); cite(h, "Alpha"); h.fill("change of plan " + s); time.sleep(.5); r.d["button"] = h.label(); r.view("A before the steer", "change of plan " + s, ["Alpha"])
    if h.label() != "Steer the current response": r.bad("GAP: the button is %r" % h.label())
    p = pointer(h, d[0]) if d else None; h.js("q.log.length=0"); x11_focus(h)
    with held(a, slow) as lock:
        x11.key(RETURN); entered(h); t0 = time.time()
        if d: hit(h, p); a.until(lambda: h.ui()["box"].strip() == d[1], 5, "B in view"); r.d["B_in_view_s"] = round(time.time() - t0, 2)
        elif to == "new conversation": h.new(); r.d["B_in_view_s"] = round(time.time() - t0, 2); slow and cite(h, "Beta")
        if slow: time.sleep(.8); r.d["during_the_send"] = names(h.ui())
        lock["free"]()
    if slow: lock_ok(r, lock)
    a.until(lambda: sent(h, s), 15, "steer at the CLI"); time.sleep(2); r.d["answer_still_running"] = not h.events(m, "completed"); label = "B after the steer"
    if d: r.view(label, d[1], ["Beta"])
    elif to == "new conversation": r.view(label, "", ["Beta"] if slow else [])
    else: r.view("A after the steer", "", [])
    answered(h, m)
    if d: r.view("B at the end", d[1], ["Beta"])
    if to != "A stays open": show(h, ca)
    r.view("A at the end", "", []); r.got(m, []); r.got(s, ["Alpha"], steer=True); x = tok("n", "s"); cite(h, "Gamma"); h.fill("next message " + x); time.sleep(.5); send(h); answered(h, x); r.view("A after the next message", "", []); r.got(x, ["Gamma"])
    if d: show(h, d[0]); r.view("B later", d[1], ["Beta"]); send(h); answered(h, d[2]); r.got(d[2], ["Beta"]); r.view("B after its send", "", [])
    if to == "new conversation" and slow: h.new(); wipe(h)
    r.clean(); r.end()


# 7. Stop before the agent gets the first message
def stop(h, text):
    a = h.a; s, n = tok("a", "s"), tok("n", "s"); r = Row(h, "7 Stop before the prompt, @Beta %s" % ("with new text" if text else "alone"), s); fresh(h, r); cite(h, "Alpha"); h.fill("write the report " + s); time.sleep(.8); later = "next text " + n if text else ""
    with held(a) as lock:
        send(h); a.until(lambda: h.label() != "Send message", 4, "running send"); cite(h, "Beta"); text and h.fill(later); time.sleep(.15); r.d["before_stop"] = [h.ui()["box"], names(h.ui()), h.label()]; h.js("q.log.length=0"); x11_focus(h)
        if h.label() == "Stop response": h.aim(); x11.click(); r.d["stop_by"] = "button"; a.until(lambda: h.js("return q.log.some(e=>e.ev==='click'&&e.label==='Stop response')"), 3, "click on Stop")
        else: x11.key(ESCAPE); entered(h, "Escape"); r.d["stop_by"] = "Escape"
        time.sleep(.3); lock["free"]()
    lock_ok(r, lock); time.sleep(5); w, u = h.where(s); r.d["where"] = w; r.d["place"] = es.verdict(w, u); a.shot(s + "-stopped"); r.d["after_stop"] = [u["box"], names(u), u["queueText"], u["held"]]
    if sent(h, s): r.bad("GAP: the CLI had the message before the Stop")
    elif r.d["place"] != "BACK": r.bad("the stopped message is " + r.d["place"])
    if "Beta" not in names(u): r.bad("@Beta is gone from the field: %s" % names(u))
    if text:
        if u["box"].strip() != later: r.bad("the field has %r" % u["box"])
        if names(u) != ["Beta"]: r.bad("the field has %s" % names(u))
        send(h); answered(h, n, 60); a.until(lambda: h.events(s, "completed") or sent(h, s), 40, "stopped message"); time.sleep(3); r.got(s, ["Alpha"]); r.got(n, ["Beta"]); r.view("A at the end", "", [])
    else:
        send(h); answered(h, s, 60); e = sent(h, s); r.d["cli"] = [[x["refs"], [y["title"] for y in x["quotes"]]] for x in e]
        if len(e) != 1 or not any("Alpha" in x for x in e[0]["refs"]): r.bad("after the next Send: %s" % r.d["cli"])
        time.sleep(2); u = h.ui(); r.d["A at the end"] = [u["box"], names(u), u["queueText"]]
        if u["box"].strip() or not (("Beta" in names(u)) ^ any("Beta" in x for x in (e[0]["refs"] if e else []))): r.bad("@Beta is not in exactly one place: field %s, CLI %s" % (names(u), r.d["cli"]))
        wipe(h)
    r.clean(); r.end()


# 8. Cleared text
def cleared(h, wait, again=1):
    a = h.a; s = tok("c", "s"); r = Row(h, "8 text cleared, typed again after %s s%s" % (wait, ", twice" if again > 1 else ""), s); fresh(h, r); cite(h, "Beta"); h.fill("old words"); time.sleep(2); r.view("old text", "old words", ["Beta"])
    for _ in range(again):
        h.fill("", clear=True); time.sleep(wait); u = h.ui(); r.d["cleared"] = [u["box"], names(u)]
        if u["box"] or names(u) != ["Beta"]: r.bad("after the text was cleared: %r %s" % (u["box"], names(u)))
        x11_focus(h); x11.type("new words "); time.sleep(.3); h.fill(s); time.sleep(2.5); r.view("typed again", "new words " + s, ["Beta"])
        if again > 1 and _ == 0: pass
    cid = conv(a, s); ongoing(h); r.view("another conversation", "", []); show(h, cid); r.view("back in the draft", "new words " + s, ["Beta"]); send(h); answered(h, s); r.view("after its send", "", []); r.got(s, ["Beta"]); r.clean(); r.end()


CASES = {
    "1": [(two, "A open"), (two, "B open"), (two, "B open, @Beta added while A goes out")],
    # A CLI conversation does not take the workspace lease, so a running shell command does not refuse it. SQLite gives the busy answer.
    "2": [(retry, None, False), (retry, None, False)],
    "3": [(retry, "at once to B", False), (retry, "new worktree made, then B", False), (retry, "message at the CLI, then B", False)],
    "3c": [(retry, "message at the CLI, then B", False)] * 2,
    "4": [(queue, "A open"), (queue, "A open with new text and @Gamma"), (queue, "B open"), (queue, "B open during both sends")],
    "5": [(refused, "edit at once"), (refused, "another draft before the edit")],
    "6": [(steer, "A stays open", False), (steer, "draft with @Beta", False), (steer, "draft with @Beta", True), (steer, "answered conversation with @Beta", False), (steer, "answered conversation with @Beta", True), (steer, "new conversation", False), (steer, "new conversation", True)],
    "7": [(stop, True), (stop, True), (stop, False)],
    "8": [(cleared, 0), (cleared, 3), (cleared, 1, 2)],
}


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); a = h.a; h.new() if not h.js("return !!q.box()") else None
        for name in ("Alpha", "Beta", "Gamma"):
            if REF: h.new()
            REF[name] = tok("r", "p"); h.fill(name + " ledger " + REF[name]); time.sleep(.5); x11.key(RETURN); h.answered(REF[name], 60); time.sleep(1.5)
        say("references", REF, a.db("select id,title from conversations"))
        for part in ONLY:
            for fn, *args in CASES[part]:
                say("=====", part, fn.__name__, args); n = len(ROWS); guard(h, fn, *args); allow(a); go(a); time.sleep(.5)
                if any(r["result"] == "GAP" for r in ROWS[n:]):
                    say("one more try"); wipe(h); guard(h, fn, *args); allow(a); go(a)
        check("the app is still running", bool(a.pids())); check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", CLI, "control" if CONTROL else "head")
    for r in ROWS: say("  %-4s %-70s %s" % ("PASS" if r["result"] == "OK" else r["result"], r["case"], "; ".join(r["problems"])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
