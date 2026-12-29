"""QA of PR #510 in the real Linux app with a fake CLI: a new conversation that storage refused.

Another process holds the write lock of the test profile. Keys and clicks are real X11 events. The app is not changed.
Each row compares the screen, the database and the messages that reached the CLI. Rows of main are a record."""
import json, os, shutil, sqlite3, subprocess, sys, time, traceback
import early_stop as es, lib, locked_draft as ld, new_draft as nd
from early_stop import CONTROL, ESCAPE, ONLY, RESULTS, RETURN, ROWS, attach, check, guard, refer, tok, x11, x11_focus
from lib import KEY, OUT, install, say, sweep
from new_draft import FAST, SLOW, options, refused, shut, start
from refused_send import alerts, conv, held, show, tab_at, row_at

MODES = ["sandbox", "on_failure", "ask", "full_access"]
POLICY = {"on_request": "sandbox", "on_failure": "on_failure", "ask": "ask", "skip_all": "full_access"}
RANK = ["chat"] + MODES


def until_held(lock, seconds): time.sleep(max(0, seconds - (time.time() - lock["since"])))
def hit(h, p): x11.move(*h.screen(p)); time.sleep(.12); x11.click()
def spot(h, what, code, *args, seconds=8): return h.a.until(lambda: h.js(code, *args), seconds, what)
def total(a): return a.db("select count(*) from conversations")[0][0]
def empties(a): return a.db("select count(*) from conversations c where coalesce(c.draft,'')='' and not exists(select 1 from messages m where m.conversation_id=c.id)")[0][0]


# --- 4. No lock, Send at once
def again(h, row, bad, s, text, chips=()):
    """The app can refuse a Send with a message. The text and the references must stay, and the next Enter must send them once."""
    time.sleep(5)
    if h.prompts(s): return
    u = h.ui(); row["send_refused"] = {"box": u["box"], "chips": u["chips"], "message": h.js("return (document.body.innerText.match(/[^\\n]*(not confirmed|no longer available|is locked)[^\\n]*/gi)??[])")}; h.a.shot(s + "-send-refused")
    if (u["box"] or "").strip() != text or any(not any(c in x for x in u["chips"]) for c in chips): bad("the refused Send lost something: %r %s" % (u["box"], u["chips"]))
    x11_focus(h); x11.key(RETURN)


def now(h, n):
    """The model changes and Enter follows. n picks the wait between the text and the change, and between the change and Enter."""
    a = h.a; s = tok("n", "p"); text = s + " report"; gap = (0, .4)[n % 2]; pause = (0, .4)[n // 2 % 2]; row, bad, note = start(h, "4 now", "no lock, change %d ms after the text, Enter %d ms after the change (round %d)" % (gap * 1000, pause * 1000, n + 1))
    # A click can overtake X11 keys, so the whole text is in the composer first.
    x11.type(text); a.until(lambda: h.ui()["box"] == text, 8, "typed text"); time.sleep(gap); m = options(h); other = next(o[0] for o in m["all"] if o[0] != m["value"] and o[0] in nd.FAMILIES)
    h.js("const e=document.querySelector('[role=dialog][aria-label=\"Response options\"] select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,arguments[0]);e.dispatchEvent(new Event('change',{bubbles:true}));q.t0=performance.now();q.box().focus()", other); time.sleep(pause); x11.key(RETURN); time.sleep(.3)
    row["models"] = [m["value"], other]; row["enter_after_ms"] = h.js("return q.log.filter(e=>e.ev==='keydown'&&e.key==='Enter').map(e=>Math.round(e.t-performance.timeOrigin-q.t0))"); again(h, row, bad, s, text); model_end(h, row, bad, s, other)
    if "send_refused" in row: note("the first Send was refused: %s" % row["send_refused"]["message"])


def model_end(h, row, bad, s, chosen):
    a = h.a
    try: h.answered(s, 45)
    except AssertionError as e: bad("Send: " + str(e)[:160])
    got = h.events(s, "prompt"); argv = [e["argv"] for e in h.events(None, "start") if got and e["pid"] == got[0]["pid"]]; used = argv[0][argv[0].index("--model") + 1] if argv and "--model" in argv[0] else None
    time.sleep(1); h.js("return !!document.querySelector('[role=dialog][aria-label=\"Response options\"]')") and shut(h); row["screen"] = options(h)["value"]; shut(h); route = a.db("select agent_backend,agent_session_model from conversations where id=?", conv(a, s)); a.shot(s + "-answer")
    a.quit(); h.start(); time.sleep(4); show(h, conv(a, s)); time.sleep(1); row["reopened"] = options(h)["value"]; shut(h); row["storage"] = route; row["cli_model"] = used; row["prompts"] = len(got)
    row["result"] = "screen %s, storage %s, CLI %s, reopened %s, prompts %d" % (row["screen"], route, used, row["reopened"], len(got))
    if len(got) != 1: bad("the message is %d times at the CLI" % len(got))
    if not (row["screen"] == used == row["reopened"] == chosen) or route != [("claude_session", chosen)]: bad("the chosen model is %s" % chosen)
    ld.done(h, row)


# --- 5. Enter several times
def enter(h, extra, hold, after):
    a = h.a; s = tok("e", "p"); text = s + " report"; row, bad, note = start(h, "5 enter", "3 Enter in the lock of %d s, then Enter %s s after it%s" % (hold, after, ", with " + extra if extra else "")); before = total(a)
    title = a.db("select title from conversations where title like '%hello%' limit 1")[0][0] if extra == "reference" else None
    with held(a) as lock:
        if title: refer(h, title); x11_focus(h)
        x11.type(text)
        if extra == "image": row["attached_by"] = attach(h); x11_focus(h)
        refused(h); row["before"] = h.ui()
        for i in range(3): x11_focus(h); x11.key(RETURN); time.sleep(1.3); row["screen_%d" % i] = [h.ui()["box"], h.ui()["chips"], h.label()]
        until_held(lock, hold); row["in_lock"] = ld.look(h, s); a.shot(s + "-locked")
    row["lock_s"] = lock["for"]; time.sleep(after); w, u = ld.look(h, s); row["before_last_enter"] = [w, u]; a.shot(s + "-free"); row["enters"] = h.js("return q.log.filter(e=>e.ev==='keydown'&&e.key==='Enter'&&e.trusted).length")
    if row["enters"] != 3: bad("GAP: the page got Enter %d times in the lock" % row["enters"])
    if extra == "image":
        # Claude Code conversations refuse every image, on main too. The refusal must keep the text and the image once.
        x11_focus(h); x11.key(RETURN); time.sleep(5); w, u = ld.look(h, s); row["image_refused"] = [w, u]; a.shot(s + "-image")
        if u["chips"].count("qa-image.png") != 1 or (u["box"] or "").strip() != text or w[s]["cli"]: bad("text and image are not in the composer once: %r %s %s" % (u["box"], u["chips"], w[s]))
        for b in h.js("return [...document.querySelectorAll('button[aria-label=\"Remove qa-image.png\"]')].filter(q.shown)"): a.at(b[KEY]); time.sleep(.3)
    else:
        kept = [c for c in u["chips"]]
        if title and w[s]["composer"] and not any(title in c for c in kept): bad("the text is in the composer without its reference: %s" % kept)
    x11_focus(h); x11.key(RETURN)
    if extra != "image": again(h, row, bad, s, text, (title,) if title else ())
    if "send_refused" in row: note("the first Send after the lock was refused: %s" % row["send_refused"]["message"])
    try: a.until(lambda: h.events(s, "completed"), 45, "the answer")
    except AssertionError as e: bad(str(e)[:120])
    time.sleep(4); got = h.events(s, "prompt"); row["quoted"] = [e["quoted"] for e in got]; row["new_rows"] = total(a) - before
    if title and not all(row["quoted"]): bad("a prompt has no reference")
    if row["new_rows"] != 1: bad("%d new conversations" % row["new_rows"])
    ld.deliver(h, row, None, (s,), press=False); row["result"] = "%d prompt(s)" % h.prompts(s); old = "after the Send: composer '', error True"
    if old in row["problems"]: row["problems"].remove(old); note("the error of the lock is still on the page after the answer")
    ld.done(h, row)


# --- 6. Access and Fast mode
def access(h): return h.js("const r=[...document.querySelectorAll('[role=radiogroup][aria-label=\"Chat mode\"] [role=radio]')].filter(q.shown).find(e=>e.getAttribute('aria-checked')==='true')?.getAttribute('aria-label'),b=[...document.querySelectorAll('[data-access-mode]')].find(q.shown);return r==='Chat'?'chat':b?.dataset.accessMode??null")
def segment(h, name): hit(h, spot(h, name, "const e=[...document.querySelectorAll('[role=radiogroup][aria-label=\"Chat mode\"] [role=radio]')].find(e=>q.shown(e)&&!e.disabled&&e.getAttribute('aria-label')===arguments[0]);return e?q.rect(e):null", name))
def choose(h, mode, wait=True):
    """Real clicks: Chat, or Agent and its access list. Full access asks first."""
    if mode == "chat": segment(h, "Chat")
    else:
        if access(h) == "chat":
            segment(h, "Agent")
            if wait: h.a.until(lambda: access(h) != "chat", 8, "Agent on the screen")
            else: time.sleep(7)
        if access(h) == "chat": return
        if access(h) != mode:
            hit(h, spot(h, "access button", "const e=[...document.querySelectorAll('button[data-access-mode]')].find(e=>q.shown(e)&&!e.disabled);return e?q.rect(e):null")); time.sleep(.4)
            hit(h, spot(h, "access list", "const e=document.querySelectorAll('[role=listbox][aria-label=\"Agent access\"] [role=option]')[arguments[0]];return e?q.rect(e):null", MODES.index(mode)))
            if mode == "full_access": hit(h, spot(h, "confirm", "const e=[...document.querySelectorAll('[role=dialog][aria-modal=true] button')].filter(q.shown).at(-1);return e?q.rect(e):null")); time.sleep(.3)
    if wait: h.a.until(lambda: access(h) == mode, 10, "access " + mode)
def stored(a, cid): r = a.db("select agent_mode,approval_policy_override,mode from conversations where id=?", cid); return (POLICY.get(r[0][1], r[0][1]) if r[0][0] else "chat") if r else None


def permit(h, base, to, when):
    a = h.a; s = tok("a", "p"); row, bad, note = start(h, "6 access", "%s to %s %s" % (base, to, when)); choose(h, base); time.sleep(1); x11_focus(h); row["base"] = access(h)
    with held(a) as lock:
        x11.type(s + " report"); refused(h) if when == SLOW else time.sleep(1); row["changed_at_s"] = round(time.time() - lock["since"], 1); choose(h, to, wait=False)
        row["seen"] = []
        while time.time() - lock["since"] < 20:
            v = access(h); v == (row["seen"] or [[0, None]])[-1][1] or row["seen"].append([round(time.time() - lock["since"], 1), v]); time.sleep(.2)
        row["alerts"] = alerts(h); a.shot(s + "-locked")
    row["lock_s"] = lock["for"]; time.sleep(8); cid = conv(a, s); screen, base_db = access(h), stored(a, cid); w, u = ld.look(h, s); row["free"] = [w, u]; a.shot(s + "-free")
    compare(bad, "after the lock", screen, base_db)
    if ld.once(w[s]) != 1: bad("the text is not in the app once: %s" % w[s])
    ld.reopen(h, cid); again, db2 = access(h), stored(a, cid); compare(bad, "after the restart", again, db2); a.shot(s + "-reopened")
    if again != screen: bad("the screen had %s and has %s after the restart" % (screen, again))
    x11_focus(h); x11.key(RETURN)
    try: h.answered(s, 45)
    except AssertionError as e: bad("Send: " + str(e)[:120])
    got = h.events(s, "prompt"); argv = [e["argv"] for e in h.events(None, "start") if got and e["pid"] == got[0]["pid"]]; row["cli_flags"] = [x for i, x in enumerate(argv[0]) if "permission" in x or i and "permission" in argv[0][i - 1]] if argv else None
    if len(got) != 1: bad("the message is %d times at the CLI" % len(got))
    # The user can choose again when the lock is over.
    choose(h, to); time.sleep(1.5); row["chosen_again"] = [access(h), stored(a, cid)]; compare(bad, "chosen again", *row["chosen_again"])
    row["result"] = "screen %s, storage %s, reopened %s / %s, CLI %s" % (screen, base_db, again, db2, row["cli_flags"]); choose(h, "chat"); ld.done(h, row)
def compare(bad, when, screen, db):
    if screen != db: bad("%s: the screen has %s, storage has %s%s" % (when, screen, db, " (MORE ACCESS THAN SHOWN)" if db in RANK and screen in RANK and RANK.index(db) > RANK.index(screen) else ""))


def command(h, text): h.fill(text, clear=True); time.sleep(.5); x11_focus(h); x11.key(ESCAPE); time.sleep(.2); x11_focus(h); x11.key(RETURN); time.sleep(1.2)
def status(h):
    command(h, "/fast status"); v = h.js("const m=[...document.body.innerText.matchAll(/Fast mode (on|off)[^\\n]*/gi)];return m.length?m.at(-1)[0]:null"); h.fill("", clear=True) if (h.ui()["box"] or "").startswith("/") else None; return v
def fast(h, when):
    a = h.a; s = tok("f", "p"); row, bad, note = start(h, "6 fast", "/fast %s" % when); row["button"] = h.js("return [...document.querySelectorAll('button')].some(e=>q.shown(e)&&/fast/i.test(e.getAttribute('aria-label')??e.innerText))"); row["first"] = status(h); x11_focus(h); time.sleep(.5)
    turn = "off" if "mode on" in (row["first"] or "").lower() else "on"; row["turn"] = turn
    if when == "before the lock": command(h, "/fast " + turn); row["after_command"] = status(h); h.fill("", clear=True); time.sleep(1); h.new(); x11_focus(h); a.shot(s + "-before")
    with held(a) as lock:
        x11.type(s + " report"); refused(h)
        if when != "before the lock": command(h, "/fast " + turn); time.sleep(6); row["alerts"] = alerts(h); row["during"] = h.ui()["box"]; h.fill(s + " report", clear=True)
        until_held(lock, 20); a.shot(s + "-locked")
    row["lock_s"] = lock["for"]; time.sleep(8); cid = conv(a, s); w, u = ld.look(h, s); row["free"] = [w, u]; db = lambda: a.db("select fast_mode from conversations where id=?", cid)
    row["storage"] = db(); ld.reopen(h, cid); row["box"] = h.ui()["box"]; row["reopened_storage"] = db(); x11_focus(h); x11.key(RETURN); h.answered(s, 45); time.sleep(1); row["status"] = status(h); a.shot(s + "-status"); row["result"] = "screen %r, storage %s" % (row["status"], row["storage"])
    if not row["status"]: bad("GAP: no Fast mode status on the screen")
    elif not row["storage"] or bool(row["storage"][0][0]) != ("mode on" in row["status"].lower()): bad("the screen and storage are different")
    if w[s]["composer"] != 1 or w[s]["draft_db"] != 1: bad("the text is not saved once: %s" % w[s])
    nd.end(h); ld.done(h, row)


# --- 9. Two projects
def beta(a):
    """A second trusted project. The app is closed."""
    r = a.home + "/repos/beta"; subprocess.run(["git", "init", "-q", "-b", "main", r], check=True); open(r + "/README.md", "w").write("# beta\n"); subprocess.run(["git", "-C", r, "add", "."], check=True)
    subprocess.run(["git", "-C", r, "-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init"], check=True)
    c = sqlite3.connect(a.db_path); c.execute("insert into projects(id,name,root_path,created_at,trust_level) values(2,'beta',?,datetime('now'),'trusted')", (r,)); c.commit(); c.close()
def tree(h): return h.js("return [...document.querySelectorAll('.project-tree-root [role=treeitem]')].filter(q.shown).map(e=>[e.dataset.treeKey,e.getAttribute('aria-expanded'),e.innerText.slice(0,40)])")
def project(h, n):
    """Opens the workspace of the project from the sidebar."""
    name = {1: "alpha", 2: "beta"}[n]; keys = tree(h); i = next(i for i, k in enumerate(keys) if k[0] == "project:%d" % n)
    if keys[i][1] == "false": click_row(h, keys[i][0]); time.sleep(1); keys = tree(h)
    k = next(k[0] for k in keys[i + 1:] if k[0].startswith("workspace:")); click_row(h, k); time.sleep(1); return name
def click_row(h, key): hit(h, spot(h, key, "const e=[...document.querySelectorAll('.project-tree-root [role=treeitem]')].find(e=>e.dataset.treeKey===arguments[0]);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return [r.x+r.width*.4,r.y+Math.min(r.height,28)/2]", key))


def two(h, hold, when):
    a = h.a; s, t = tok("x", "p"), tok("y", "p"); row, bad, note = ld.make(h, "9 projects", "cold", "alpha and beta in one lock of %d s, change %s" % (hold, when)); say("tree", tree(h)); project(h, 1); ld.open_kind(h, "cold"); x11_focus(h); before = total(a)
    with held(a) as lock:
        x11.type(s + " report"); refused(h) if when == SLOW else time.sleep(1); project(h, 2); h.new(); row["second_starts_with"] = h.ui()["box"]; row["chip"] = h.js("return document.querySelector('.chat-composer__project')?.innerText??null"); x11_focus(h); x11.type(t + " report"); time.sleep(.5); row["typed"] = h.ui()["box"]
        until_held(lock, hold); a.shot(s + "-locked")
    row["lock_s"] = lock["for"]; time.sleep(9); w, u = ld.look(h, s, t); row["free"] = [w, u]; a.shot(s + "-free"); row["new_rows"] = total(a) - before
    where = {x: a.db("select project_id,draft from conversations where draft like ?", "%" + x + "%") for x in (s, t)}; row["storage"] = where; row["result"] = str(where)
    if row["typed"] != t + " report" or u["box"] != t + " report": bad("the second composer has %r, then %r" % (row["typed"], u["box"]))
    if where != {s: [(1, s + " report")], t: [(2, t + " report")]} or row["new_rows"] != 2: bad("storage has %s, %d new rows" % (where, row["new_rows"]))
    a.quit(); h.start(); time.sleep(4)
    for x in (s, t):
        cid = conv(a, x)
        if not cid: continue
        row["shown_" + x] = show(h, cid); time.sleep(1.2); box = h.ui()["box"]; a.shot(x + "-reopened")
        if box != x + " report": bad("after the restart the composer has %r, not the text of %s" % (box, x)); continue
        ld.deliver(h, row, cid, (x,)); p = a.db("select project_id from conversations where id=?", cid)
        if p != [({s: 1, t: 2}[x],)]: bad("%s was sent in the project %s" % (x, p))
    ld.done(h, row)


# --- 10. Workspace tabs off
def no_tabs(h):
    a = h.a; a.flags(**{"halv.feature-flags.v1": '{"workspaceTabs":false}'}); time.sleep(3); a.quit(); h.start(); time.sleep(3)
    def new():
        hit(h, spot(h, "New chat in the sidebar", "const e=[...document.querySelectorAll('button.sidebar-new-chat:not(.sidebar-new-project)')].find(q.shown);return e?q.rect(e):null")); time.sleep(1); a.until(lambda: h.js("return !!q.box()") and not h.ui()["box"], 10, "empty composer")
    h.new = new; n = h.js("return document.querySelectorAll('[data-workspace-tab-key]').length"); check("workspace tabs are off", n == 0, n); a.shot("tabs-off")


# --- 11. Tab switch during the lock
def active(h): return h.js(ld.VIEW)
def switch(h, chosen, hold, when):
    """An open conversation C with a saved text, a new draft A, and in some rounds a second new draft B."""
    a = h.a; c, s, t = tok("c", "p"), tok("s", "p"), tok("t", "p"); row, bad, note = ld.make(h, "11 switch", "cold", "%s chosen %s, lock of %d s" % (chosen, when, hold))
    for _ in range(12):  # Few tabs, so that the tab of C is on the strip.
        e = h.js("return [...document.querySelectorAll('.workspace-tab-item .workspace-tab-close')].find(q.shown)??null")
        if not e: break
        h.js("arguments[0].click()", e); time.sleep(.4)
    row["tabs_at_start"] = h.js("return document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])').length")
    h.new(); x11_focus(h); x11.type("text of c " + c); a.until(lambda: conv(a, c), 10, "saved C"); time.sleep(1.5); cc = conv(a, c); ld.open_kind(h, "cold"); x11_focus(h); before = total(a); want = {c: "text of c " + c, s: s + " report"}
    with held(a) as lock:
        x11.type(s + " report"); refused(h) if when == SLOW else time.sleep(1)
        if chosen != "saved tab": h.new(); x11_focus(h); x11.type(t + " report"); want[t] = t + " report"; time.sleep(1)
        if chosen != "second draft": hit(h, spot(h, "tab of C", "const e=[...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].find(e=>e.getAttribute('data-workspace-tab-key')==='conversation:'+arguments[0]&&q.shown(e));if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width*.35,r.y+r.height/2]", cc))
        time.sleep(1); row["chosen"] = active(h); box = want[t if chosen == "second draft" else c]; a.shot(s + "-chosen")
        if row["chosen"][1] != box: bad("GAP: the chosen tab has %r" % row["chosen"][1])
        row["views"] = ld.views(h, max(0, hold - (time.time() - lock["since"])), {cc: "C"})
    row["lock_s"] = lock["for"]; row["views"] += ld.views(h, 10, {cc: "C"}); a.shot(s + "-free"); boxes = [v[2] for v in row["views"]]; row["new_rows"] = total(a) - before
    if any(b != box for b in boxes): bad("the view left the chosen tab: %s" % row["views"])
    if chosen != "second draft" and any(v[1] != "C" for v in row["views"]): bad("the selected tab changed: %s" % row["views"])
    if row["new_rows"] != len(want) - 1: bad("%d new rows" % row["new_rows"])
    for turn in ("after the lock", "after the restart"):
        for x, text in want.items():
            cid = conv(a, x); w, _ = ld.look(h, x)
            if not cid or w[x]["draft_db"] != 1 or w[x]["cli"]: bad("%s: %s is not saved once: %s" % (turn, x, w[x])); continue
            show(h, cid); time.sleep(1); got = h.ui()["box"]
            if got != text: bad("%s: the composer has %r, not %r" % (turn, got, text))
        if turn == "after the lock": a.shot(s + "-tabs"); a.quit(); h.start(); time.sleep(4)
    row["result"] = "chosen tab stays: %s" % all(b == box for b in boxes); ld.done(h, row)


# --- 3. Several changes
def several(h, when, hold):
    one = nd.pick
    def pick(h): a = one(h); one(h); return a[0], one(h)[1]
    nd.pick = pick
    try: nd.model(h, when, hold)
    finally: nd.pick = one


def g_now(h): [guard(h, now, n) for n in range(8)]
def g_enter(h): [guard(h, enter, *c) for c in ((None, 14, 4), (None, 14, .1), (None, 25, 4), ("reference", 16, 4), ("reference", 16, .1), ("image", 16, 4))]
def g_access(h): [guard(h, permit, *c) for c in (("chat", "sandbox", FAST), ("chat", "sandbox", SLOW), ("full_access", "sandbox", FAST), ("full_access", "chat", SLOW), ("sandbox", "full_access", SLOW), ("ask", "chat", FAST))]
def g_fast(h): [guard(h, fast, w) for w in ("before the lock", "during the lock")]
def g_two(h):
    a = h.a; a.quit(); beta(a); h.start(); time.sleep(4); a.shot("two-projects"); [guard(h, two, *c) for c in ((14, SLOW), (14, FAST), (25, SLOW))]
def g_off(h): no_tabs(h); [guard(h, nd.saved, *c) for c in ((0, 12, "quit"), (1, 25, "SIGKILL"))]; [guard(h, nd.model, *c) for c in ((FAST, 12), (SLOW, 25))]
def g_switch(h): [guard(h, switch, *c) for c in (("saved tab", 14, SLOW), ("saved tab", 14, FAST), ("second draft", 14, SLOW), ("saved tab after a second draft", 25, SLOW))]
def g_text(h): [guard(h, nd.saved, *c) for c in ((0, 12, "quit"), (0, 25, "SIGKILL"), (1, 16, "quit"))]
def g_model(h): [guard(h, nd.model, *c) for c in ((FAST, 12), (SLOW, 25))]; [guard(h, several, *c) for c in ((FAST, 14), (SLOW, 16))]
def g_tab(h): nd.g_tab(h); guard(h, nd.more)
def g_short(h): guard(h, enter, None, 14, 4)
GROUPS = {k[2:]: v for k, v in list(globals().items()) if k.startswith("g_")}


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); GROUPS[name](h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)]); say("conversations with no text and no message:", empties(a), a.db("select id,title,draft from conversations c where coalesce(draft,'')='' and not exists(select 1 from messages m where m.conversation_id=c.id)"))
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", os.environ["QA_BUILD"])
    for r in ROWS: say("  %-4s %-90s %s | %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result") or "", "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
