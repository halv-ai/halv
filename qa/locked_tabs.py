"""QA of PR #508: the chosen tab and its text stay on the screen while SQLite is locked, in the real Linux app with a fake CLI.

The app is not changed. The driver is another process. It holds the write lock of the test profile with BEGIN IMMEDIATE.
Clicks, shortcuts, drags and typed text are real X11 events. Each row checks the screen, the database and what reached the CLI.
Rows of main are a record. They do not fail the job."""
import json, os, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, refused_send as rs
from lib import KEY, OUT, install, say, sweep
from early_stop import CLI, CONTROL, ESCAPE, ONLY, RESULTS, RETURN, ROWS, attach, check, guard, ongoing, tok, x11
from refused_send import alerts, conv, held, show, sql, tab_at
from locked_draft import VIEW, after_b, trace, views
import ctypes

CTRL, SHIFT, LEDGER, SHELLS = 0xFFE3, 0xFFE1, "Ledger alpha", []
LONG = "qa-long-history-end"


# --- more of the real pointer and keyboard
def chord(*syms):
    ks = [x11.x.XKeysymToKeycode(x11.d, s) for s in syms]
    for down, order in ((1, ks), (0, ks[::-1])):
        for k in order: x11.t.XTestFakeKeyEvent(x11.d, k, down, ctypes.c_ulong(0)); x11.x.XFlush(x11.d); time.sleep(.01)
def button(n, down): x11.t.XTestFakeButtonEvent(x11.d, n, down, ctypes.c_ulong(0)); x11.x.XFlush(x11.d)
def hit(h, p, n=1): x11.move(*h.screen(p)); time.sleep(.08); button(n, 1); time.sleep(.02); button(n, 0)
def drag(h, p, q):
    x11.move(*h.screen(p)); time.sleep(.15); button(1, 1); time.sleep(.1)
    for i in range(1, 21): x11.move(*h.screen((p[0] + (q[0] - p[0]) * i / 20, p[1] + (q[1] - p[1]) * i / 20))); time.sleep(.03)
    time.sleep(.2); button(1, 0)


def real_at(h):
    """WebDriver refuses a control without pointer events, such as the close button of a tab before the pointer is on the tab.
    A user points first and clicks then, and so does this."""
    def at(a, el, click=True):
        o = {KEY: el}; h.js("arguments[0].scrollIntoView({block:'nearest'})", o); r = lambda: h.js("return q.rect(arguments[0])", o); x11.move(*h.screen(r())); time.sleep(.3)
        if click: hit(h, r())
    return at


# --- the page
def row_at(h, cid): return h.js("const e=[...document.querySelectorAll('[role=tree] [role=treeitem]')].find(e=>(e.dataset.treeKey??'').includes(arguments[0])&&!(e.dataset.treeKey??'').startsWith('more:')&&q.shown(e));if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return [r.x+r.width*.4,r.y+Math.min(r.height,28)/2]", cid)
def spot(h, cid):
    p = tab_at(h, cid) or row_at(h, cid); assert p, "%s is not on the screen" % cid; return p
def box(h):
    """A real click in the composer."""
    hit(h, h.a.until(lambda: h.js("const b=q.box();return b?q.rect(b):null"), 15, "composer")); time.sleep(.1)
def type_in(h, text): box(h); x11.type(text)
def view(h): return h.js(VIEW)
def strip(h): return h.js("return [...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].filter(q.shown).map(e=>e.getAttribute('data-workspace-tab-key').replace('conversation:',''))")
def item(h, name, wait=8):
    p = h.a.until(lambda: h.js("const e=[...document.querySelectorAll('[role=menuitem]')].find(e=>q.shown(e)&&!e.disabled&&e.innerText.trim().startsWith(arguments[0]));return e?q.rect(e):null", name), wait, "menu item " + name); hit(h, p)
def plus(h, name): hit(h, h.js("return [...document.querySelectorAll('button[aria-label=\"New tab\"]')].filter(q.shown).map(q.rect)[0]")); time.sleep(.2); item(h, name)
def close_tab(h, cid):
    b = h.js("const e=[...document.querySelectorAll('[data-workspace-tab-key]')].find(e=>e.getAttribute('data-workspace-tab-key').endsWith(arguments[0])&&q.shown(e));const b=e?.closest('.workspace-tab-item')?.querySelector('.workspace-tab-close');return b??null", cid)
    assert b, "no close button on " + cid; h.a.at(b[KEY])
def tidy(h, *keep):
    """Closes the other tabs with their close button. The strip can hide tabs that do not fit, so it looks again."""
    tried = set()
    while True:
        k = next((k for k in strip(h) if k not in keep and k not in tried), None)
        if k is None: break
        tried.add(k); close_tab(h, k); time.sleep(.7)
    left = [k for k in strip(h) if k not in keep]
    if any(k.startswith("shell:") for k in left): say("NOTE terminal tabs left open", left, alerts(h))
    left = [k for k in left if not k.startswith("shell:")]; assert not left, "tabs left open: %s" % left


# --- rows
def make(case, note=""): row = {"case": case, "problems": [], "notes": []}; return row, row["problems"].append, row["notes"].append
def done(h, row):
    row["alerts"] = alerts(h); ROWS.append(row); say("ROW", "GAP" if any(p.startswith("GAP") for p in row["problems"]) else "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False))
def warm(h): ongoing(h); return conv(h.a, "qa3848%sw%03dp" % (CLI[1], es.serial))
def pair(h):
    """B, then A. Both have one finished answer and a live CLI session. A is on the screen."""
    b, a = warm(h), warm(h); assert a and b and a != b; tidy(h, a, b); return a, b
def at_cli(h, t): return sum(t in (e.get("tokens") or []) for e in h.events(None, "prompt"))
def over(h, t):
    """The CLI finished the answer to the prompt that has the token. A quoted conversation brings its own tokens to the prompt."""
    return any(c["t"] >= p["t"] for p in h.events(None, "prompt") if t in (p.get("tokens") or []) for c in h.events(p["token"], "completed"))
def homes(h, t): return [r[0] for r in h.a.db("select conversation_id from messages where role='user' and content like ?", "%" + t + "%")]
def rest(lock, hold): time.sleep(max(0, hold - (time.time() - lock["since"])))
def left(lock, hold): return max(.1, hold - (time.time() - lock["since"]))


def finish(h, row, cid, *toks):
    """Each message goes out once, in order and in its own conversation. A message that the app gave back is sent again."""
    a = h.a; bad = row["problems"].append; end = time.time() + 45; since = None; sent = lambda: all(over(h, t) for t in toks)
    while time.time() < end and not sent():
        u = h.ui(); back = u["label"] == "Send message" and (any(t in (u["box"] or "") for t in toks) or u["queue"])
        since = (since or time.time()) if back else None
        if since and time.time() - since > 7: break
        time.sleep(.5)
    for _ in range(3):
        if sent(): break
        u = h.ui(); w = {t: h.where(t)[0] for t in toks if not at_cli(h, t)}; row.setdefault("given_back", []).append(w)
        if u["queue"] and not (u["box"] or "").strip(): n = tok("n", "p"); type_in(h, "go on " + n)
        elif not (u["box"] or "").strip(): break
        box(h); x11.key(RETURN)
        try: a.until(lambda: not (h.ui()["box"] or "").strip() and h.label() == "Send message", 40, "the next Send")
        except AssertionError as e: bad("next Send: " + str(e)[:140]); break
    time.sleep(2); u = h.ui(); row["cli_order"] = [t for e in h.events(None, "prompt") for t in e["tokens"] if t in toks]; row["end"] = {t: h.where(t)[0] for t in toks}
    for t in toks:
        w = row["end"][t]
        if at_cli(h, t) != 1 or homes(h, t) != [cid] or w["queue_db"] or w["composer"]: bad("%s: %d times at the CLI, in the history of %s, %s" % (t, at_cli(h, t), ["its own conversation" if c == cid else c for c in homes(h, t)] or "none", w))
    if row["cli_order"] != list(toks): bad("the order at the CLI is %s, not %s" % (row["cli_order"], list(toks)))


def stays(row, vs, text=None):
    """After its first view, B is the only conversation on the screen."""
    row["views"] = vs; away = after_b(vs)
    if not any(v[1] == "B" for v in vs): row["problems"].append("B never came on the screen: %s" % vs[:4])
    elif away: row["problems"].append("BACK: the view left B with no click, at %s s to %s with composer %r" % tuple(away[0][:3]))


# 1. From A to B, with text and Enter
def case1(h, hold, enter):
    a = h.a; row, bad, note = make("1 A to B, lock of %d s, Enter %s" % (hold, enter)); ca, cb = pair(h); names = {ca: "A", cb: "B"}; s = tok("s", "p"); text = "text of b " + s; p = spot(h, cb)
    with held(a) as lock:
        hit(h, p); vs = views(h, 4, names, lambda v: v[0] == "B"); type_in(h, text); vs += views(h, 6.3 - (time.time() - lock["since"]), names); a.shot(s + "-during")
        if enter == "during the lock": x11.key(RETURN)
        vs += views(h, left(lock, hold), names); a.shot(s + "-lock-end")
    row["lock_s"] = lock["for"]; vs += views(h, 6, names); a.shot(s + "-after"); stays(row, vs); u = h.ui()
    if enter == "after the lock":
        if u["box"] != text: bad("the composer has %r, not %r" % (u["box"], text))
        if view(h)[0] != cb: show(h, cb)
        if s in (h.ui()["box"] or ""): box(h); x11.key(RETURN)
    if view(h)[0] != cb: row["sent_in"] = [names.get(c, c) for c in homes(h, s)]; show(h, cb); time.sleep(1)
    finish(h, row, cb, s); show(h, ca); time.sleep(1); u = h.ui()
    if u["box"] or s in " ".join(u["queueText"]): bad("A has %r" % u["box"])
    h.fill("", clear=True); done(h, row)


# 2. Image and reference
def cite(h, wait=30):
    h.fill("@" + LEDGER); e = h.a.until(lambda: h.js("return [...document.querySelectorAll('button')].find(b=>q.shown(b)&&b.innerText.startsWith('@'+arguments[0])&&b.innerText.includes('Conversation'))??null", LEDGER), wait, "mention of the ledger")
    h.a.at(e[KEY]); h.a.until(lambda: any(LEDGER in c for c in h.ui()["chips"]), 10, "reference chip")
def case2(h, hold, when):
    a = h.a; row, bad, note = make("2 image and reference in B %s, %s" % (when, "lock of %d s" % hold if hold else "no lock")); ca, cb = pair(h); names = {ca: "A", cb: "B"}; s, o = tok("s", "p"), tok("o", "p"); text, other, more = "text of b " + s, "text of a " + o, " and more"
    def fill(): cite(h); row["image_by"] = attach(h); h.fill(text)
    if when == "before the lock": show(h, cb); fill(); time.sleep(2); show(h, ca)
    type_in(h, other); time.sleep(2); p = spot(h, cb)
    with held(a, bool(hold)) as lock:
        t0 = time.time(); hit(h, p); vs = views(h, 4, names, lambda v: v[0] == "B")
        if when == "during the lock": fill()
        type_in(h, more) if not when.startswith("during") else (box(h), chord(CTRL, 0xFF57), x11.type(more)); vs += views(h, max(.1, 7 - time.time() + t0), names); a.shot(s + "-during"); vs += views(h, max(.1, (hold or 8) - time.time() + t0), names)
    row["lock_s"] = lock.get("for"); vs += views(h, 6, names); a.shot(s + "-after"); stays(row, vs)
    def same(label, cid, want, chips):
        if view(h)[0] != cid: show(h, cid); time.sleep(1.5)
        u = h.ui(); row[label] = [u["box"], u["chips"]]
        if (u["box"] or "").strip() != want or len(u["chips"]) != chips: bad("%s: composer %r, chips %s" % (label, u["box"], u["chips"]))
    full = text + more; b2 = h.ui()["box"] or ""
    # The end key can be ignored. Then the words are at the pointer, and none is lost.
    if b2 != full and sorted(b2.replace(" ", "")) == sorted(full.replace(" ", "")): note("the added words are in the middle of the text"); full = b2.strip()
    same("B after the lock", cb, full, 2); same("A after the lock", ca, other, 0); a.shot(s + "-A"); same("B again", cb, full, 2); a.shot(s + "-B")
    for e in h.js("return [...document.querySelectorAll('button[aria-label=\"Remove qa-image.png\"]')].filter(q.shown)"): a.at(e[KEY])
    time.sleep(.5); box(h); x11.key(RETURN); finish(h, row, cb, s); e = [x for x in h.events(None, "prompt") if s in x["tokens"]]; row["quoted"] = e[-1]["quoted"] if e else None
    if not row["quoted"]: bad("the reference did not reach the CLI")
    show(h, ca); time.sleep(1); same("A at the end", ca, other, 0); h.fill("", clear=True); time.sleep(1); done(h, row)


# 3. Many changes of the tab
def drafts(h, n):
    """n conversations with a saved text of their own."""
    cs = [warm(h) for _ in range(n)]; tidy(h, *cs); text = {}
    for i, c in enumerate(cs): show(h, c); t = "text %d %s" % (i, tok("d", "p")); type_in(h, t); text[c] = t; time.sleep(1.2)
    return cs, text
def same_drafts(h, row, text, when):
    for c, t in text.items():
        if view(h)[0] != c: row.setdefault("shown_by", []).append(show(h, c)); time.sleep(1.2)
        v = view(h); u = h.ui(); row.setdefault("drafts", {}).setdefault(when, []).append(u["box"])
        if v[0] != c or u["box"] != t: row["problems"].append("%s: %r has composer %r (open: %s)" % (when, t, u["box"], v[0] == c))
def go(h, row, how, want, act):
    """One change of the tab. The wanted conversation shows and stays."""
    t = time.time(); act(); vs = views(h, 1.5, {}, lambda v: v[0] == want); ms = round((time.time() - t) * 1000); ok = vs[-1][1] == want; row["steps"].append([how, ms if ok else None])
    if not ok: row["problems"].append("%s: the view is %s and not the chosen tab" % (how, vs[-1][1:]))
    for v in views(h, .5, {})[0:]:
        if ok and v[1] != want: row["problems"].append("BACK: the view left the tab chosen by %s, to %s" % (how, v[1:3])); break


def case3(h, hold, restart=False):
    a = h.a; row, bad, note = make("3 many changes of the tab, lock of %d s%s" % (hold, ", then a restart" if restart else "")); row["steps"] = []; cs, text = drafts(h, 4); order = strip(h); assert sorted(order) == sorted(cs), order; b = order[1]; n = 0
    with held(a) as lock:
        while time.time() - lock["since"] < hold - 7:
            for how in ("click", "number", "next", "previous", "click", "number"):
                i = order.index(view(h)[0]); n += 1
                if how == "click": j = (i + 2) % 4; go(h, row, how, order[j], lambda: hit(h, tab_at(h, order[j])))
                elif how == "number": j = (i + 1) % 4; go(h, row, how, order[j], lambda: chord(CTRL, ord("1") + j))
                else: j = (i + (1 if how == "next" else -1)) % 4; go(h, row, how, order[j], lambda: chord(CTRL, SHIFT, 0x5D if how == "next" else 0x5B))
                if time.time() - lock["since"] > hold - 6: break
        hit(h, tab_at(h, b)); vs = views(h, 4, {b: "B"}, lambda v: v[0] == "B"); add = " plus " + tok("m", "p"); box(h); chord(CTRL, 0xFF57); x11.type(add); text[b] += add; vs += views(h, left(lock, hold), {b: "B"}); a.shot("many-lock-end")
    row["lock_s"] = lock["for"]; row["changes"] = n; vs += views(h, 8, {b: "B"}); stays(row, vs); a.shot("many-after"); u = h.ui()
    if u["box"] != text[b]: bad("B has %r, not %r" % (u["box"], text[b]))
    if restart: again(h, row, b, text)
    else: same_drafts(h, row, text, "after the lock")
    for c in cs: show(h, c); h.fill("", clear=True); time.sleep(.6)
    done(h, row)


def again(h, row, active, text):
    """9. A restart opens the chosen tab with the saved texts."""
    a = h.a; before = strip(h); time.sleep(2); row["quit"] = a.quit(); h.start(); a.until(lambda: h.js("return !!q.box()"), 25, "composer"); time.sleep(3); a.shot("restarted"); v = view(h); row["after_restart"] = [v[0] == active, v[1], strip(h) == before]
    if v[0] != active: row["problems"].append("RESTART: the open tab is %s, not the chosen one" % v[0])
    if strip(h) != before: row["problems"].append("RESTART: the tabs are %s, not %s" % (strip(h), before))
    if v[0] == active and v[1] != text[active]: row["problems"].append("RESTART: the chosen tab has %r" % v[1])
    same_drafts(h, row, text, "after the restart")


def case9(h, hold):
    a = h.a; row, bad, note = make("9 restart after a lock of %d s" % hold); ca, cb = pair(h); names = {ca: "A", cb: "B"}; text = {ca: "text of a " + tok("o", "p"), cb: "text of b " + tok("s", "p")}; type_in(h, text[ca]); time.sleep(1.5); p = spot(h, cb)
    with held(a) as lock: hit(h, p); vs = views(h, 4, names, lambda v: v[0] == "B"); type_in(h, text[cb]); vs += views(h, left(lock, hold), names)
    row["lock_s"] = lock["for"]; vs += views(h, 6, names); stays(row, vs); x11.type(" after"); text[cb] += " after"; time.sleep(3); again(h, row, cb, text)
    for c in (ca, cb): show(h, c); h.fill("", clear=True); time.sleep(.6)
    done(h, row)


def case13(h, hold):
    """A record, also on main: text typed at the start of a lock, no change of tab, nothing typed after the lock, then a restart."""
    a = h.a; row, bad, note = make("13 text typed during a lock of %d s, same tab, nothing after it, restart" % hold); ca = warm(h); tidy(h, ca); s = tok("s", "p"); text = "text of a " + s; box(h)
    with held(a) as lock: x11.type(text); rest(lock, hold)
    row["lock_s"] = lock["for"]; time.sleep(10); u = h.ui(); row["before"] = [u["box"], a.db("select draft from conversations where id=?", ca)[0][0], alerts(h)]; a.shot(s + "-before-restart")
    if u["box"] != text: bad("the composer has %r before the restart" % u["box"])
    row["quit"] = a.quit(); h.start(); a.until(lambda: h.js("return !!q.box()"), 25, "composer"); time.sleep(3); show(h, ca); time.sleep(1); row["after_restart"] = h.ui()["box"]; a.shot(s + "-restarted")
    row["result"] = "after the restart the text is %s" % ("there" if row["after_restart"] == text else "gone"); h.fill("", clear=True); time.sleep(.6); done(h, row)


# 4. Close, move, open again and delete
def tree(h): return h.js("return [...document.querySelectorAll('[role=tree] [role=treeitem]')].map(e=>(q.shown(e)?'':'hidden ')+e.dataset.treeKey)")
def tree_menu(h, cid, name): p = row_at(h, cid); assert p, "no row of %s in %s" % (cid, tree(h)); hit(h, p, 3); time.sleep(.3); item(h, name)
def delete(h, cid, wait=20):
    a = h.a; title = a.db("select title from conversations where id=?", cid)[0][0]; tree_menu(h, cid, "Archive"); q = "//button[starts-with(normalize-space(.),'Archived (')]"
    a.until(lambda: a.find(q), wait, "the Archived list"); h.js("const e=arguments[0];if(e.getAttribute('aria-expanded')!=='true')e.click()", {KEY: a.find(q)[0]}); time.sleep(.5)
    m = a.until(lambda: h.js("return [...document.querySelectorAll('button[aria-label]')].find(b=>b.getAttribute('aria-label')==='Actions for '+arguments[0]&&b.getAttribute('aria-haspopup')==='menu')??null", title), wait, "actions of the archived row"); a.at(m[KEY]); item(h, "Delete conversation"); time.sleep(.4); item(h, "Confirm delete")
def case4(h, hold):
    a = h.a; row, bad, note = make("4 close, move and open a tab again, lock of %d s" % hold); cs, text = drafts(h, 4); o = strip(h); c0, c1, c2, c3 = o; show(h, c2)
    with held(a) as lock:
        time.sleep(1); close_tab(h, c2); time.sleep(1.2); row["after_close"] = [o.index(x) for x in strip(h)]; v = view(h); row["neighbour"] = o.index(v[0]) if v[0] in o else v[0]
        if c2 in strip(h): bad("the closed tab is still there")
        if v[0] in text and v[1] != text[v[0]]: bad("after the close, the open tab has %r" % v[1])
        time.sleep(6); a.shot("closed")
        if c2 in strip(h) or view(h)[0] != v[0]: bad("BACK: after the first refusal, tabs %s, open %s" % ([o.index(x) for x in strip(h)], view(h)[0]))
        p, q = tab_at(h, c0), tab_at(h, c3); drag(h, p, (q[0] + 60, q[1])); time.sleep(1); moved = strip(h); row["after_move"] = [o.index(x) for x in moved]
        if moved != [c1, c3, c0]: note("the drag gave the order %s" % row["after_move"])
        if moved == [c0, c1, c3]: bad("GAP: the tab did not move")
        time.sleep(6); a.shot("moved")
        if strip(h) != moved: bad("BACK: the moved tab went to %s" % [o.index(x) for x in strip(h)])
        plus(h, "Reopen closed tab"); vs = views(h, 6, {c2: "B"}, lambda v: v[0] == "B" and v[1] == text[c2]); add = " plus " + tok("m", "p"); box(h); chord(CTRL, 0xFF57); x11.type(add); text[c2] += add; vs += views(h, left(lock, hold), {c2: "B"}); final = strip(h); row["at_lock_end"] = [o.index(x) for x in final]; a.shot("opened-again")
    row["lock_s"] = lock["for"]; vs += views(h, 8, {c2: "B"}); stays(row, vs)
    if strip(h) != final: bad("BACK: the order after the lock is %s" % [o.index(x) for x in strip(h)])
    x11.type(" after"); text[c2] += " after"; time.sleep(3); again(h, row, c2, text); show(h, c1); time.sleep(1); order = strip(h)
    for gone, locked in ((c3, 0), (c0, 8)):
        with held(a, bool(locked)) as lock:
            t = time.time()
            try: delete(h, gone)
            except AssertionError as e: (note if locked and any("locked" in x for x in alerts(h)) else bad)("%sdelete%s: %s" % ("" if locked else "GAP: ", " during a lock" if locked else "", str(e)[:120]))
            time.sleep(max(0, locked - time.time() + t))
        time.sleep(7 if locked else 3); rows = a.db("select count(*) from conversations where id=?", gone)[0][0]; row["deleted%s" % (" in a lock of 8 s" if locked else "")] = {"rows": rows, "tab": gone in strip(h), "open": o.index(view(h)[0]) if view(h)[0] in o else view(h)[0], "alerts": alerts(h)}; a.shot("deleted")
        if gone in strip(h): bad("the deleted conversation has a tab")
        if rows and not locked: bad("the conversation is still in the database")
        if rows and locked: note("the delete during the lock was refused, the conversation is still there")
        if [x for x in order if x not in (c3, c0)] != [x for x in strip(h) if x not in (c3, c0)]: bad("the other tabs changed to %s" % [o.index(x) for x in strip(h)])
    same_drafts(h, row, {c: text[c] for c in (c1, c2)}, "after the delete")
    for c in (c1, c2): show(h, c); h.fill("", clear=True); time.sleep(.6)
    done(h, row)


# 5. Send in A, B, back to A, Send again
def case5(h, hold):
    a = h.a; row, bad, note = make("5 Send in A, to B, back, Send again in A, lock of %d s" % hold); ca, cb = pair(h); names = {ca: "A", cb: "B"}; s, n = tok("s", "p"), tok("t", "p"); pa, pb = spot(h, ca), spot(h, cb); box(h)
    with held(a) as lock:
        x11.type("first " + s); time.sleep(.2); x11.key(RETURN); time.sleep(.5); hit(h, pb); vs = views(h, 2.5, names); row["B_composer"] = h.ui()["box"]; hit(h, pa); vs += views(h, 1.5, names); a.shot(s + "-back-in-A"); type_in(h, "second " + n); time.sleep(.3); row["before_second_send"] = h.ui(); x11.key(RETURN); vs += views(h, left(lock, hold), names); a.shot(s + "-lock-end")
    row["lock_s"] = lock["for"]; vs += views(h, 10, names); row["views"] = vs; i = max((k for k, v in enumerate(vs) if v[1] == "B"), default=0)
    if row["B_composer"]: bad("B shows %r" % row["B_composer"])
    if view(h)[0] != ca: bad("BACK: the view left A, to %s" % names.get(view(h)[0], view(h)[0])); show(h, ca)
    w = {t: h.where(t)[0] for t in (s, n)}; row["after_lock"] = w; a.shot(s + "-after")
    for t in (s, n):
        if w[t]["composer"] + max(w[t]["queue_ui"], w[t]["queue_db"]) + w[t]["history"] != 1: bad("after the lock: %s is not in one place: %s" % (t, w[t]))
        if at_cli(h, t) > 1 or cb in homes(h, t): bad("%s: %d times at the CLI, in B: %s" % (t, at_cli(h, t), cb in homes(h, t)))
    row["result"] = "first %s, second %s" % tuple("sent" if at_cli(h, t) else "in the composer" if w[t]["composer"] else "in the queue" for t in (s, n)); finish(h, row, ca, s, n); show(h, cb); time.sleep(1); u = h.ui()
    if u["box"] or u["queue"]: bad("B has %r, queue %s" % (u["box"], u["queue"]))
    done(h, row)


# 6. Stop
def case6(h, hold, when):
    a = h.a; row, bad, note = make("6 Stop %s, lock of %d s" % (when, hold)); ca, cb = pair(h); s = tok("s", "l"); box(h)
    if when == "in an answer": x11.type("write the report " + s); x11.key(RETURN); a.until(lambda: len(h.events(s, "piece")) > 3, 30, "first words"); h.aim()
    with held(a) as lock:
        if when == "in an answer": time.sleep(.6)
        else: x11.type("write the report " + s); time.sleep(.2); x11.key(RETURN); a.until(lambda: h.label() == "Stop response", 15, "Stop"); h.aim(); time.sleep(.3)
        t = time.time(); x11.click(); vs = views(h, left(lock, hold), {ca: "B", cb: "A"}); a.shot(s + "-lock-end")
    row["lock_s"] = lock["for"]; vs += views(h, 8, {ca: "B", cb: "A"}); stays(row, vs); e = h.events(s, "interrupted"); row["interrupted_after_ms"] = round(e[0]["t"] - t * 1000) if e else None; w, u = h.where(s); row["after"] = [w, u]; a.shot(s + "-after")
    if h.events(s, "completed") or (h.prompts(s) and not e): bad("the answer went on after Stop")
    if w["composer"] + max(w["queue_ui"], w["queue_db"]) + w["history"] != 1 or h.prompts(s) > 1: bad("the message is not in one place: %s" % w)
    if when == "in an answer" and "piece 1." not in a.text(): bad("the first words of the stopped answer are not on the screen")
    if w["composer"]: h.fill("", clear=True); time.sleep(.5)
    n = tok("n", "p"); type_in(h, "next " + n); x11.key(RETURN); finish(h, row, ca, n)
    if h.prompts(s) > 1: bad("the stopped message went out again")
    done(h, row)


# 7. A long history
def case7(h, hold):
    a = h.a; row, bad, note = make("7 open a history of 3000 messages, %s" % ("lock of %d s" % hold if hold else "no lock")); cl = a.db("select conversation_id from messages where content=?", LONG)[0][0]; ca = warm(h); show(h, cl); time.sleep(3); tidy(h, ca, cl); show(h, ca); time.sleep(1.5); p = spot(h, cl); names = {cl: "B", ca: "A"}
    end = lambda: h.js("return [...document.querySelectorAll('main *')].some(e=>!e.children.length&&e.textContent.includes(arguments[0]))", LONG); assert not end()
    with held(a, bool(hold)) as lock:
        t = time.time(); hit(h, p); seen = None; vs = []
        while time.time() - t < max(hold, 5) + 25:
            v = view(h); v[0] = names.get(v[0], v[0])
            if not vs or vs[-1][1:] != v: vs.append([round(time.time() - t, 2)] + v)
            if seen is None and end(): seen = round(time.time() - t, 2)
            if hold and time.time() - t > hold: lock["free"]()
            if seen is not None and time.time() - t > hold: break
            time.sleep(.05)
    row["lock_s"] = lock.get("for"); row["history_after_s"] = seen; row["result"] = "history on the screen after %s s" % seen; vs += views(h, 4, names); stays(row, vs); a.shot("long-history")
    if seen is None: bad("the history did not show")
    done(h, row)


# 8, 10, 11, 12. Terminals
PANES = "[...document.querySelectorAll('.terminal-xterm-host,.terminal-pane')].filter(q.shown).length"
FOCUS = "const f=document.activeElement;return f?.closest('.terminal-xterm-host,.terminal-pane')?'terminal':f===q.box()?'composer':f?.tagName??null"
def active(h): return view(h)[0]
def works(h, row, bad):
    """The terminal on the screen takes typed text. The shell writes a file."""
    f = h.a.home + "/" + tok("f", "p"); x11.type("touch " + f); x11.key(RETURN); time.sleep(1.5); row["terminal_types_without_a_click"] = os.path.exists(f)
    if not row["terminal_types_without_a_click"]:
        p = h.js("return [...document.querySelectorAll('.terminal-xterm-host,.terminal-pane')].filter(q.shown).map(q.rect)[0]??null")
        if p: hit(h, p); time.sleep(.3); x11.type("touch " + f); x11.key(RETURN); time.sleep(1.5)
        if not os.path.exists(f): bad("the terminal does not take text")
def gaps(h, seconds, act=None, free=None):
    """The pointer moves each 40 ms and the page records each move. A gap of more than 400 ms is a frozen window."""
    trace(h); t0 = time.time(); i = 0
    if act: act()
    while time.time() - t0 < seconds:
        if free and time.time() - t0 > free[0]: free[1](); free = None
        i += 1; x11.move(900 + i % 40, 700); time.sleep(.04)
    time.sleep(.3); m = [t0 * 1000] + h.js("return q.moves??[]") + [time.time() * 1000]; g = [[round(a / 1000 - t0, 1), round(b - a)] for a, b in zip(m, m[1:]) if b - a > 400]; return {"moves": len(m) - 2, "gaps_at_s_ms": g, "longest_ms": max([x[1] for x in g], default=0), "total_ms": sum(x[1] for x in g)}


def case8(h, hold):
    a = h.a; row, bad, note = make("8 Open in tab on a terminal, %s" % ("lock of %s s" % hold if hold else "no lock")); ca = warm(h); tidy(h, ca); sid = SHELLS.pop(0); before = set(strip(h))
    with held(a, bool(hold)) as lock:
        t = time.time(); tree_menu(h, sid, "Open in tab"); row["freeze"] = gaps(h, max(hold, 4) + 12, None, (max(0, hold - time.time() + t), lock["free"]) if hold else None)
    row["lock_s"] = lock.get("for"); time.sleep(1); a.shot("open-in-tab"); n = [k for k in strip(h) if k.startswith("shell:") and k not in before]; row["tabs"] = len(n); row["active_is_terminal"] = active(h) in n; row["panes"] = h.js("return " + PANES); row["db"] = a.db("select count(*) from workspace_tabs where tab_key in (%s)" % ",".join("?" * len(n)), *n)[0][0] if n else 0; row["result"] = "terminal in a tab: %s" % (len(n) == 1 and row["active_is_terminal"] and bool(row["panes"]))
    if not (len(n) == 1 and row["active_is_terminal"] and row["panes"]): bad("the terminal is not on the screen in one tab: %s" % {k: row[k] for k in ("tabs", "active_is_terminal", "panes")}); row["text"] = a.text()[-600:]
    else:
        works(h, row, bad)
        if not row["terminal_types_without_a_click"]: bad("the terminal is on the screen without the keyboard")
    show(h, ca); done(h, row)


def case10(h, hold, how):
    """10 and 11. A new terminal tab, by shortcut or by a Run action, and the freeze of the window."""
    a = h.a; row, bad, note = make("10+11 %s, %s" % ("Run action" if how == "run" else "new terminal", "lock of %d s" % hold if hold else "no lock")); ca = warm(h); tidy(h, ca); f = a.home + "/qa-run.txt"; os.path.exists(f) and os.remove(f); before = set(strip(h)); box(h)
    run = lambda: h.js("return [...document.querySelectorAll('button[aria-label=\"Run QA\"]')].filter(q.shown).map(q.rect)[0]??null")
    if how == "run": p = run(); assert p, "no Run button"
    with held(a, bool(hold)) as lock:
        time.sleep(.3); row["freeze"] = gaps(h, max(hold, 4) + 12, (lambda: hit(h, p)) if how == "run" else (lambda: chord(CTRL, SHIFT, ord("t"))), (hold, lock["free"]) if hold else None)
    row["lock_s"] = lock.get("for"); time.sleep(1.5); a.shot("terminal-" + how); n = [k for k in strip(h) if k not in before]; ask = lambda: h.js("return [...document.querySelectorAll('button')].filter(b=>q.shown(b)&&b.innerText.trim()==='Open shell').map(q.rect)[0]??null"); row["tabs"] = len(n); row["active_is_terminal"] = active(h) in n; row["panes"] = h.js("return " + PANES); row["asks_open_shell"] = bool(ask()); row["command_ran"] = os.path.exists(f) if how == "run" else None
    row["result"] = "freeze total %d ms, longest %d ms; %s%s" % (row["freeze"]["total_ms"], row["freeze"]["longest_ms"], "terminal on the screen" if row["panes"] else "asks Open shell" if row["asks_open_shell"] else "no terminal", "; command ran: %s" % row["command_ran"] if how == "run" else "")
    if not hold and (not row["panes"] or row["command_ran"] is False): bad("GAP: the terminal does not open without a lock")
    if ask(): hit(h, ask()); time.sleep(3); row["panes_after_open_shell"] = h.js("return " + PANES); a.shot("open-shell"); row["panes_after_open_shell"] or bad("Open shell opens no terminal")
    if h.js("return " + PANES): works(h, row, bad)
    show(h, ca); done(h, row)


def case12(h, hold):
    """Open in tab, then another conversation before the lock ends. The text is typed one letter at a time across the end of the lock."""
    a = h.a; row, bad, note = make("12 Open in tab, then B before the lock of %s s ends" % hold); ca, cb = pair(h); names = {ca: "A", cb: "B"}; sid = SHELLS.pop(0); before = set(strip(h)); s = tok("s", "p"); text = "text of b " + s + " " + "".join("%02d." % i for i in range(90)); p = spot(h, cb); seen = []
    with held(a) as lock:
        tree_menu(h, sid, "Open in tab"); time.sleep(.8); hit(h, p); views(h, 1.2, names, lambda v: v[0] == "B"); box(h); i = 0; t = time.time(); stop = None
        while i < len(text) and (stop is None or time.time() < stop):
            x11.key(ord(text[i])); i += 1; v = view(h); st = [names.get(v[0], "terminal" if str(v[0]).startswith("shell:") else v[0]), h.js(FOCUS)]
            if not seen or seen[-1][1:-1] != st: seen.append([round(time.time() - lock["since"], 2)] + st + [i])
            if stop is None and time.time() - lock["since"] > hold: lock["free"](); stop = time.time() + 6
            time.sleep(.1 if hold < 20 else .22)
    row["lock_s"] = lock["for"]; typed = text[:i]; row["view_and_focus"] = seen; row["typed"] = len(typed); time.sleep(3); a.shot(s + "-after"); n = [k for k in strip(h) if k not in before]; row["terminal_tab"] = len(n); row["open_at_end"] = names.get(active(h), "terminal" if active(h) in n else active(h)); row["terminal_text"] = h.js("return [...document.querySelectorAll('.xterm-rows')].filter(q.shown).map(e=>e.innerText.trim().slice(-300))"); show(h, cb); time.sleep(1.5); got = h.ui()["box"] or ""; a.shot(s + "-B"); row["B_has"] = len(got); row["in_order"] = typed.startswith(got) or got == typed
    late = [x for x in seen if x[1] == "terminal" and x[0] > lock["for"] - .3]; row["result"] = "typed %d, B has %d, %s" % (len(typed), len(got), "the terminal took the view %.1f s after the lock" % (late[0][0] - lock["for"]) if late else "the view stayed on B" if row["open_at_end"] == "B" else "view on %s" % row["open_at_end"])
    if got != typed: note("%d letters did not reach B" % (len(typed) - len(got)))
    if row["open_at_end"] != "B": note("the view left B with no click")
    h.fill("", clear=True); time.sleep(.6); done(h, row)


# Second round: "Open in tab" waits, and the user does something else
def key_of(h, sid):
    """The tab of a terminal, from the terminal list of the app."""
    t = next((t for t in h.a.ajs("return await window.__TAURI_INTERNALS__.invoke('terminal_list',{})") if t["id"] == sid), None); return "shell:" + t["shellTabId"] if t and t.get("shellTabId") else None
def shell_at(h, key): return h.js("const e=[...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].find(e=>e.getAttribute('data-workspace-tab-key')===arguments[0]&&q.shown(e));if(!e)return null;const r=e.getBoundingClientRect();return [r.x+r.width*.35,r.y+r.height/2]", key)
def screen_text(h): return h.js("return [...document.querySelectorAll('.xterm-rows')].filter(q.shown).map(e=>e.innerText).join('\\n')")
def settings(h): return h.js("return [...document.querySelectorAll('[role=dialog]')].some(e=>q.shown(e)&&e.innerText.includes('Settings'))")
def letters(h, lock, hold, text, names, tail=6):
    """One letter at a time, over the end of the lock and `tail` seconds more. Records each change of the view and of the focus."""
    seen = []; i = 0; stop = None
    while i < len(text) and (stop is None or time.time() < stop):
        x11.key(ord(text[i])); i += 1; v = view(h); st = [names.get(v[0], "terminal" if str(v[0]).startswith("shell:") else v[0]), h.js(FOCUS)]
        if not seen or seen[-1][1:-1] != st: seen.append([round(time.time() - lock["since"], 2)] + st + [i])
        if stop is None and time.time() - lock["since"] > hold: lock["free"](); stop = time.time() + tail
        time.sleep(.1 if hold < 20 else .22)
    assert stop, "GAP: the text ended before the lock"; return text[:i], seen
def numbers(s): return "text " + s + " " + "".join("%03d." % i for i in range(90))
def in_strip(h, row, bad, sid, label="terminal_tab", shown=False):
    """The terminal has one tab. It is active only when that is right."""
    k = key_of(h, sid); n = h.a.db("select count(*) from workspace_tabs where tab_key=?", k)[0][0] if k else 0; row[label] = {"key": bool(k), "in_strip": bool(k and shell_at(h, k)), "rows": n, "active": bool(k) and active(h) == k}
    if not (k and shell_at(h, k) and n == 1): bad("%s: the terminal has no tab: %s" % (label, row[label]))
    if row[label]["active"] != shown: bad("%s: the tab is %sactive" % (label, "" if row[label]["active"] else "not "))
    return k
def use(h, row, bad, k, typed=""):
    """A click on the tab opens the terminal. It works, and none of the typed text is at its prompt."""
    if not k or not shell_at(h, k): return
    hit(h, shell_at(h, k)); time.sleep(2.5); t = screen_text(h); row["prompt"] = t.strip()[-200:]; found = [x for x in typed.split(".") if len(x) == 3 and x + "." in t]
    if active(h) != k or not h.js("return " + PANES): bad("a click on its tab does not open the terminal")
    if not t.strip(): bad("GAP: the text of the terminal cannot be read")
    if found: bad("typed text is at the shell prompt: %s" % found[:5])
    chord(CTRL, ord("u")); time.sleep(.3); works(h, row, bad)


def caseA(h, hold):
    a = h.a; row, bad, note = make("A Open in tab, then B and type, lock of %s s" % hold); ca, cb = pair(h); names = {ca: "A", cb: "B"}; sid = SHELLS.pop(0); s = tok("s", "p"); p = spot(h, cb)
    with held(a) as lock:
        tree_menu(h, sid, "Open in tab"); time.sleep(.8); hit(h, p); views(h, 1.2, names, lambda v: v[0] == "B"); box(h); typed, seen = letters(h, lock, hold, numbers(s), names)
    row["lock_s"] = lock["for"]; time.sleep(3); a.shot(s + "-after"); got = h.ui()["box"] or ""; row["view_and_focus"] = seen; row["typed"] = len(typed); row["B_has"] = len(got) if active(h) == cb else None; end = names.get(active(h), active(h)); row["result"] = "typed %d, B has %s, at the end the view is on %s" % (len(typed), row["B_has"], end)
    if [x for x in seen if x[1] != "B" or x[2] != "composer"] or end != "B": bad("the view or the keyboard left B: %s, at the end %s" % (seen, end))
    k = in_strip(h, row, bad, sid)
    if active(h) != cb: show(h, cb); time.sleep(1.5); got = h.ui()["box"] or ""; row["B_has"] = len(got)
    if got != typed: bad("B has %d of %d letters%s" % (len(got), len(typed), "" if len(got) != len(typed) else ", in another order"))
    use(h, row, bad, k, typed); a.shot(s + "-terminal"); show(h, cb); time.sleep(1)
    if (h.ui()["box"] or "") != typed: bad("B lost its text after the terminal was opened: %r" % h.ui()["box"])
    show(h, ca); time.sleep(1)
    if h.ui()["box"]: bad("A has %r" % h.ui()["box"])
    show(h, cb); h.fill("", clear=True); time.sleep(.6); done(h, row)


def caseC(h, hold):
    a = h.a; row, bad, note = make("C Open in tab, to B and back to A, lock of %d s" % hold); ca, cb = pair(h); names = {ca: "A", cb: "B"}; sid = SHELLS.pop(0); s = tok("s", "p"); pa, pb = spot(h, ca), spot(h, cb)
    with held(a) as lock:
        tree_menu(h, sid, "Open in tab"); time.sleep(.8); hit(h, pb); vs = views(h, 1.5, names); hit(h, pa); vs += views(h, 1, names); row["visits"] = [v[1] for v in vs]; back = view(h)[0] == ca; left_s = hold - (time.time() - lock["since"]); box(h); typed, seen = letters(h, lock, hold, numbers(s), names)
    row["lock_s"] = lock["for"]; row["back_in_A_before_the_end_s"] = round(left_s, 1); time.sleep(3); a.shot(s + "-after"); row["view_and_focus"] = seen; end = names.get(active(h), active(h))
    if "B" not in row["visits"] or not back: bad("GAP: the view did not go to B and back")
    if [x for x in seen if x[1] != "A" or x[2] != "composer"] or end != "A": bad("the view or the keyboard left A: %s, at the end %s" % (seen, end))
    k = in_strip(h, row, bad, sid); show(h, ca) if active(h) != ca else None; got = h.ui()["box"] or ""; row["result"] = "typed %d, A has %d, at the end the view is on %s" % (len(typed), len(got), end)
    if got != typed: bad("A has %d of %d letters" % (len(got), len(typed)))
    use(h, row, bad, k, typed); show(h, ca); h.fill("", clear=True); time.sleep(.6); done(h, row)


def caseD(h, hold):
    a = h.a; row, bad, note = make("D Open in tab, then Settings, lock of %d s" % hold); ca = warm(h); tidy(h, ca); sid = SHELLS.pop(0); shut = []
    with held(a) as lock:
        tree_menu(h, sid, "Open in tab"); time.sleep(.8); assert not settings(h); chord(CTRL, ord(",")); a.until(lambda: settings(h), 6, "Settings"); row["settings_open_at_s"] = round(time.time() - lock["since"], 2)
        while time.time() - lock["since"] < hold + 8:
            if time.time() - lock["since"] > hold: lock["free"]()
            if not settings(h) or active(h) != ca: shut.append([round(time.time() - lock["since"], 2), settings(h), active(h) == ca])
            time.sleep(.1)
    row["lock_s"] = lock["for"]; a.shot("settings-after"); row["result"] = "Settings stayed open: %s" % (not shut)
    if shut: bad("Settings closed or the tab behind it changed: %s" % shut[0])
    k = in_strip(h, row, bad, sid); x11.key(ESCAPE); time.sleep(1.2); a.shot("settings-closed"); row["settings_closed"] = not settings(h)
    if settings(h): bad("GAP: Escape did not close Settings")
    if active(h) != ca: bad("after Settings, the open tab is %s" % active(h))
    use(h, row, bad, k); show(h, ca); done(h, row)


def caseE(h, hold):
    a = h.a; row, bad, note = make("E Open in tab on two terminals, lock of %d s" % hold); ca = warm(h); tidy(h, ca); one, two = SHELLS.pop(0), SHELLS.pop(0)
    with held(a) as lock:
        tree_menu(h, one, "Open in tab"); time.sleep(.8); tree_menu(h, two, "Open in tab"); row["second_request_at_s"] = round(time.time() - lock["since"], 2); vs = views(h, left(lock, hold), {ca: "A"})
    assert row["second_request_at_s"] < hold, "GAP: the second request was after the lock"
    row["lock_s"] = lock["for"]; vs += views(h, 8, {ca: "A"}); a.shot("two-terminals"); k2 = in_strip(h, row, bad, two, "last", shown=True); k1 = in_strip(h, row, bad, one, "first"); row["views"] = [{k1: "first", k2: "last"}.get(v[1], v[1]) for v in vs]; row["result"] = "views: %s" % row["views"]
    if "first" in row["views"]: bad("the first terminal came on the screen")
    if active(h) == k2:
        works(h, row, bad)
        if not row["terminal_types_without_a_click"]: bad("the last terminal is on the screen without the keyboard")
    use(h, row, bad, k1); show(h, ca); done(h, row)


def caseF(h, hold):
    """A record for both builds: the user stays in A and types. The terminal takes the keyboard at the end."""
    a = h.a; row, bad, note = make("F Open in tab, stay in A and type, lock of %s s" % hold); ca = warm(h); tidy(h, ca); names = {ca: "A"}; sid = SHELLS.pop(0); s = tok("s", "p")
    with held(a) as lock: tree_menu(h, sid, "Open in tab"); time.sleep(.8); box(h); typed, seen = letters(h, lock, hold, numbers(s), names)
    row["lock_s"] = lock["for"]; time.sleep(3); a.shot(s + "-after"); row["view_and_focus"] = seen; k = key_of(h, sid); end = "terminal" if k and active(h) == k else names.get(active(h), active(h)); t = screen_text(h).replace("\n", "") if end == "terminal" else ""; row["terminal_text"] = t.strip()[-300:]
    if end == "terminal": chord(CTRL, ord("u")); time.sleep(.3); show(h, ca); time.sleep(1.5)
    got = h.ui()["box"] or ""; rest_ = typed[len(got):] if typed.startswith(got) else None; n = next((len(rest_) - i for i in range(len(rest_)) if rest_[i:] in t), 0) if rest_ else 0
    row.update(typed=len(typed), A_has=len(got), shell_has=n, nowhere=len(typed) - len(got) - n); row["result"] = "typed %d: A has %d, the shell %d, nowhere %d; at the end the view is on %s" % (len(typed), len(got), n, row["nowhere"], end)
    if rest_ is None: bad("A has letters in another order")
    if not CONTROL and end != "terminal": bad("the terminal did not come on the screen")
    h.fill("", clear=True); time.sleep(.6); done(h, row)


def caseH(h, hold):
    """Dot covers the terminals as Settings does. The page of Dot is blocked on this machine, so only the panel of the app shows."""
    a = h.a; row, bad, note = make("H Open in tab, then Dot, lock of %d s" % hold); ca = warm(h); tidy(h, ca); sid = SHELLS.pop(0); shut = []; dot = lambda: h.js("const e=document.querySelector('.dot-panel');return !!e&&e.getBoundingClientRect().height>0")
    p = h.js("return [...document.querySelectorAll('.dot-shortcut-button')].filter(q.shown).map(q.rect)[0]??null"); assert p, "GAP: no Dot button"
    with held(a) as lock:
        tree_menu(h, sid, "Open in tab"); time.sleep(.8); hit(h, p); a.until(dot, 6, "Dot"); row["dot_open_at_s"] = round(time.time() - lock["since"], 2)
        while time.time() - lock["since"] < hold + 8:
            if time.time() - lock["since"] > hold: lock["free"]()
            if not dot() or active(h) != ca: shut.append([round(time.time() - lock["since"], 2), dot(), active(h) == ca])
            time.sleep(.1)
    row["lock_s"] = lock["for"]; a.shot("dot-after"); row["focus_under_dot"] = h.js(FOCUS); row["result"] = "Dot stayed open: %s" % (not shut)
    if row["dot_open_at_s"] >= hold: bad("GAP: Dot opened after the lock")
    if shut: bad("Dot closed or the tab behind it changed: %s" % shut[0])
    if row["focus_under_dot"] == "terminal": bad("the terminal has the keyboard under Dot")
    k = key_of(h, sid); hit(h, row_at(h, ca)); time.sleep(2); a.shot("dot-closed"); row["dot_closed"] = not dot()
    if dot(): bad("GAP: a click on the conversation did not close Dot")
    k = in_strip(h, row, bad, sid); use(h, row, bad, k); show(h, ca); done(h, row)


def gH(h): guard(h, caseH, 8)
def gA(h): [guard(h, caseA, t) for t in (3.5, 8, 32) * 2]
def gB(h): [guard(h, case8, t) for t in (3.5, 8, 32) * 2]
def gC(h): guard(h, caseC, 8)
def gD(h): guard(h, caseD, 8)
def gE(h): guard(h, caseE, 8)
def gF(h): [guard(h, caseF, t) for t in (3.5, 8) * 2]
def gG(h): [guard(h, case1, 32, e) for e in ("after the lock", "during the lock")]; guard(h, case2, 32, "during the lock"); guard(h, case5, 32)
def g1(h): [guard(h, case1, t, e) for t, e in ((8, "after the lock"), (8, "during the lock"), (32, "after the lock"), (32, "during the lock"))]
def g2(h): [guard(h, case2, t, w) for t, w in ((0, "before the lock"), (8, "before the lock"), (32, "during the lock"))]
def g3(h): guard(h, case3, 32)
def g4(h): guard(h, case4, 32)
def g5(h): [guard(h, case5, t) for t in (8, 32)]
def g6(h): [guard(h, case6, t, w) for t, w in ((8, "in an answer"), (32, "in an answer"), (32, "in an answer"), (20, "before the prompt"))]
def g7(h): [guard(h, case7, t) for t in (0, 8, 32)]
def g8(h): [guard(h, case8, t) for t in (0, 8, 32)]
def g9(h): guard(h, case9, 8); guard(h, case3, 32, True)
def g10(h): [guard(h, case10, t, w) for w in ("new", "run") for t in (0, 13, 32)]
def g13(h): guard(h, case13, 20)
def g12(h): [guard(h, case12, t) for t in (3.5, 8, 32)]
GROUPS = {"1": g1, "2": g2, "3": g3, "4": g4, "5": g5, "6": g6, "7": g7, "8": g8, "9": g9, "10": g10, "12": g12, "13": g13, "A": gA, "B": gB, "C": gC, "D": gD, "E": gE, "F": gF, "G": gG, "H": gH}


def prepare(h):
    """Setup only: shells without a tab, a Run action and a long history. The terminal tabs are off while the shells open, so the app does not put them in tabs."""
    a = h.a
    if any(x in ONLY for x in ("8", "10", "12", "A", "B", "C", "D", "E", "F", "H")):
        env = a.ajs("const i=window.__TAURI_INTERNALS__.invoke,l=await i('local_environment_list',{projectId:1});const e=l[0];await i('local_environment_approve',{projectId:1,configPath:e.configPath,contentSha256:e.contentSha256});return e"); a.js("localStorage.setItem('halv.localEnvironment.v2.1',arguments[0])", env["configPath"])
        def again(): a.js("setTimeout(()=>location.reload(),50);return 1"); time.sleep(7); a.until(lambda: a.js("return document.body.innerText.length>20"), 30, "page"); h.hook()
        if "H" in ONLY: say("dot", a.ajs("return (await window.__TAURI_INTERNALS__.invoke('preferences_set_show_dot_shortcut',{showDotShortcut:true})).showDotShortcut"))
        FLAGS = "halv.feature-flags.v1"; old = a.js("return localStorage.getItem(arguments[0])", FLAGS); a.js("localStorage.setItem(arguments[0],JSON.stringify({...JSON.parse(arguments[1]??'{}'),shellTabs:false}))", FLAGS, old); again()
        for _ in range(7): SHELLS.append(a.ajs("return (await window.__TAURI_INTERNALS__.invoke('terminal_open',{projectId:1,workspaceId:null,cols:100,rows:24,executionProfile:'full_access'})).id"))
        a.js("localStorage.setItem('halv.tab-adoption.v1',JSON.stringify({version:1,terminals:arguments[0],conversations:[]}))", SHELLS); a.js("arguments[1]===null?localStorage.removeItem(arguments[0]):localStorage.setItem(arguments[0],arguments[1])", FLAGS, old); again()
        say("shells", a.ajs("return (await window.__TAURI_INTERNALS__.invoke('terminal_list',{})).map(t=>[t.id,t.status,t.shellTabId??null,t.cwd])")); say("strip", strip(h), "tree", tree(h)); a.shot("prepared"); a.until(lambda: all(row_at(h, s) for s in SHELLS), 15, "the rows of the shells")
    w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2); c = conv(a, w)
    if "2" in ONLY or "G" in ONLY: a.quit(); sql(a, "update conversations set title='%s' where id='%s'" % (LEDGER, c)); h.start(); time.sleep(2)
    if "7" in ONLY:
        c = warm(h); sql(a, "with recursive n(i) as (select 1 union all select i+1 from n where i<3000) insert into messages(id,conversation_id,role,content,created_at) select 'qa-long-'||i,'%s',case when i%%2 then 'user' else 'assistant' end,case when i=3000 then '%s' else 'Line '||i||' of a long history. '||hex(randomblob(200)) end,strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ','now','+'||(i/1000.0)||' seconds') from n" % (c, LONG))


if __name__ == "__main__":
    install(lib.DEFAULT); h = None; fresh = lib.App.fresh
    def with_action(self):
        fresh(self); r = self.home + "/repos/alpha"; os.makedirs(r + "/.codex/environments"); open(r + "/.codex/environments/environment.toml", "w").write('version = 1\nname = "QA"\n\n[setup]\nscript = ""\n\n[[actions]]\nname = "QA"\ncommand = "echo ran >> $HOME/qa-run.txt"\n')
        subprocess.run(["git", "-C", r, "add", "."], check=True); subprocess.run(["git", "-C", r, "-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "env"], check=True); return self
    lib.App.fresh = with_action
    try:
        h = es.profile(); a = h.a; lib.App.at = real_at(h); prepare(h)
        for name in ONLY: say("=====", name); GROUPS[name](h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str)
    say("TABLE", CLI, lib.DEFAULT)
    for r in ROWS: say("  %-4s %-70s %s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result") or "", "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
