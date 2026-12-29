"""Independent QA of PR #511: the cases that terminal_open.py does not have, in the real Linux app.

  after    a new terminal closes right after its shell appears (no lock, and a lock that starts when the tab is saved)
  split    a shell beside a live Claude terminal; the conversation closes at once and opens again
  away     a terminal opens during the lock, the view goes to another tab and returns: focus, size, speed of the tabs
  goon     "Open shell here" after an agent ended
  panes    a Claude pane and a shell beside it return after a restart
  leave    the app quits while a terminal opens
Clicks and keys are X11 events. Another process holds the lock with BEGIN IMMEDIATE. Process checks read /proc.
QA_CONTROL=1 (the build of main) records and does not fail the job."""
import glob, json, os, re, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, locked_draft as ld, refused_send as rs, terminal_open as to
from lib import KEY, OUT, install, say
from early_stop import CONTROL, ONLY, RESULTS, RETURN, ROWS, check, guard, ongoing, tok, x11, x11_focus
from refused_send import alerts, conv, held, show, term
from terminal_open import active, clear, click_new_terminal, make, panes, shell_tabs, shells, tab_point

N = 0


def family(h):
    """Each process of the profile: pid, name, has a terminal, command."""
    out = []; home = ("HOME=" + h.a.home).encode()
    for p in glob.glob("/proc/[0-9]*"):
        try:
            if home not in open(p + "/environ", "rb").read().split(b"\0"): continue
            stat = open(p + "/stat").read(); rest = stat[stat.rindex(")") + 2:].split()
            if rest[0] == "Z": continue
            out.append([int(p.split("/")[-1]), stat[stat.index("(") + 1:stat.rindex(")")], bool(int(rest[4])), open(p + "/cmdline", "rb").read().replace(b"\0", b" ").decode("utf-8", "replace")[:110]])
        except (OSError, ValueError): continue
    return sorted(out)
def terminals(h): return [x for x in family(h) if x[2]]
def is_shell(x): return x[1] == "bash" and x[3].strip().endswith(" -l")
def fresh(h, before): old = {x[0] for x in before}; return [x for x in terminals(h) if x[0] not in old]


def wait(fn, seconds, step=.01):
    end = time.time() + seconds
    while time.time() < end:
        v = fn()
        if v: return v
        time.sleep(step)
    return None


def confirm(h, seconds=1.2):
    """The question of the app before a close. Returns its text and presses its Close button."""
    d = wait(lambda: h.js("const e=[...document.querySelectorAll('[role=dialog][aria-modal=true]')].find(q.shown);return e?[e.innerText.slice(0,200),q.rect([...e.querySelectorAll('button')].find(b=>/^(Close|Stop)/.test(b.innerText.trim()))??e.querySelector('button'))]:null"), seconds, .05)
    if not d: return None
    x11.move(*h.screen(d[1])); time.sleep(.05); x11.click(); return d[0]


def quick_close(h, key, when):
    """The pointer waits on the close button. The click comes when when() returns."""
    p = tab_point(h, key)
    if p: x11.move(*h.screen(p)); time.sleep(.06)
    p = tab_point(h, key, True); assert p, "no close button of " + key
    x11.move(*h.screen(p)); time.sleep(.03); seen = when(); x11.click(); t = time.time(); return seen, t


def run_here(h, seconds=8):
    """Types a command with no click before it. Returns [rows, columns, pid of the shell] of the shell that got it."""
    global N; N += 1; name = "s%03d" % N; f = h.a.home + "/size." + name; x11.type("qasize " + name); x11.key(RETURN)
    if not wait(lambda: os.path.exists(f) and open(f).read().count(" ") >= 2, seconds, .1): return None
    return [int(x) for x in open(f).read().split()]


def look(h):
    return h.js("""const e=[...document.querySelectorAll('.conversation-mode-surface[data-active="true"] .terminal-pane[data-terminal-session-id]')].filter(q.shown),f=document.activeElement;
      return {panes:e.length,host:e.map(p=>{const r=p.querySelector('.terminal-xterm-host').getBoundingClientRect();return [Math.round(r.width),Math.round(r.height)]}),rows:e.map(p=>p.querySelectorAll('.xterm-rows>div').length),
      focus:f?(f.closest('.terminal-pane')?'terminal':f===q.box()?'composer':f.tagName+' '+(f.getAttribute('aria-label')??f.className).slice(0,60)):null,opening:/Opening terminal/.test(document.body.innerText)}""")


def opened(h, cid):
    """clear() closed the tab, so the conversation is not in the sidebar. The search finds it."""
    how = rs.search(h, cid); wait(lambda: tab_point(h, "conversation:" + cid), 5, .1); assert tab_point(h, "conversation:" + cid), "GAP: the conversation did not open: %s" % how; return how


def new_shell(h, before, seconds):
    return wait(lambda: [x for x in fresh(h, before) if is_shell(x)], seconds, .003)


# --- 4. right after
def after(h, state, delay):
    a = h.a; clear(h); before = terminals(h); row, bad, note = make("closed %.2f s after its shell appears, %s" % (delay, state)); ongoing(h); old = shell_tabs(h)
    if state == TEXT: s = tok("s", "p"); x11_focus(h)
    with held(a, state == TEXT) as lock:
        if state == TEXT: x11.type(s + " report"); time.sleep(.45)
        click_new_terminal(h); t0 = time.time(); c = None
        if state == SAVED:
            # The database locks when the tab is in it: the shell can open, and each later write or wait meets the lock.
            saved = wait(lambda: a.db("select tab_key from workspace_tabs where tab_key like 'shell:%'") or None, 5, .002); assert saved, "GAP: the tab was not saved"; c = es.lock_db(a); t1 = time.time(); row["locked_after_save_ms"] = round((time.time() - t0) * 1000)
        try:
            key = wait(lambda: [k for k in shell_tabs(h) if k not in old], 12); assert key, "no new tab"
            seen, t = quick_close(h, key[0], lambda: (new_shell(h, before, 14), time.time(), time.sleep(delay))); row["shell_after_ms"] = round((seen[1] - t0) * 1000); row["closed_after_shell_ms"] = round((t - seen[1]) * 1000); row["shell_seen"] = bool(seen[0]); row["asked"] = confirm(h, .5)
            gone = wait(lambda: key[0] not in shell_tabs(h), 3, .03); row["tab_gone"] = bool(gone); a.shot("after")
            if c: time.sleep(max(0, 8 - (time.time() - t1)))
        finally:
            if c: c.execute("rollback"); c.close(); row["lock_s"] = round(time.time() - t1, 2)
    if not wait(lambda: key[0] not in shell_tabs(h), 6, .1): note("the first click did not close the tab"); quick_close(h, key[0], lambda: None); row["asked_again"] = confirm(h)
    row["at_2_s"] = (time.sleep(2), fresh(h, before))[1]; time.sleep(6); left = row["left"] = fresh(h, before); row["alerts"] = alerts(h); row["saved_tabs"] = a.db("select count(*) from workspace_tabs where tab_key like 'shell:%'")[0][0]
    if not row["shell_seen"]: bad("GAP: no shell before the close")
    if left:
        bad("SHELL LEFT 8 s after the close: %s" % left); a.shot("left"); row["status_bar"] = h.js("return (document.body.innerText.match(/\\d+ terminals?/)??[null])[0]")
        a.quit(); h.start(); time.sleep(10); row["after_a_restart"] = fresh(h, before); note("after a restart of the app: %s" % row["after_a_restart"]); [subprocess.run(["kill", "-HUP", str(x[0])]) for x in left]
    if row["saved_tabs"] or shell_tabs(h): bad("the tab is still there: %s saved, %s" % (row["saved_tabs"], shell_tabs(h)))
    row["result"] = "shell at %s ms, close %s ms later, %d left, alerts %s" % (row["shell_after_ms"], row["closed_after_shell_ms"], len(left), row["alerts"]); ld.done(h, row)


# --- 5. a shell beside a Claude terminal
def launch(h, cid):
    """The message starts the fake Claude in the terminal of the conversation."""
    a = h.a; term(a, None); s = tok("x", "p"); how = opened(h, cid); time.sleep(.5); h.fill("write " + s); time.sleep(.5); x11_focus(h); x11.key(RETURN)
    a.until(lambda: h.prompts(s), 30, "Claude in the terminal"); a.until(lambda: panes(h) == 1, 15, "pane of Claude"); time.sleep(2.5); return s, how
def split_choice(h):
    """Opens the split menu of the pane and leaves the pointer on Terminal."""
    e = h.a.until(lambda: h.js("return [...document.querySelectorAll('summary[aria-label=\"Split terminal right\"]')].filter(q.shown).map(q.rect)[0]??null"), 10, "Split terminal right"); x11.move(*h.screen(e)); time.sleep(.2); x11.click()
    p = h.a.until(lambda: h.js("const e=[...document.querySelectorAll('.terminal-split-menu [role=menuitem]')].find(e=>q.shown(e)&&e.querySelector('strong')?.innerText==='Terminal');return e?q.rect(e):null"), 10, "Terminal in the split menu"); time.sleep(1.2); x11.move(*h.screen(p)); time.sleep(.15)


def split(h, locked, when):
    a = h.a; clear(h); before = terminals(h); cid = rs.TERMINALS.pop(0); row, bad, note = make("shell beside Claude, conversation closed %s, %s" % (when, "lock of 8 s" if locked else "no lock")); s, _ = launch(h, cid); row["claude"] = fresh(h, before); mid = terminals(h); key = "conversation:" + cid; assert tab_point(h, key), "GAP: no tab of the conversation"
    split_choice(h)
    with held(a, locked) as lock:
        x11.click(); t0 = time.time(); time.sleep(.02); delay = {"at once": 0, "when the shell appears": 0, "0.4 s after the shell": .4}[when]
        seen, t = quick_close(h, key, lambda: (None if when == "at once" else new_shell(h, mid, 9), time.time(), time.sleep(delay))); row["close_after_click_ms"] = round((t - t0) * 1000); row["shell_after_ms"] = round((seen[1] - t0) * 1000) if seen[0] else None; row["asked"] = confirm(h)
        t = time.time(); gone = wait(lambda: not tab_point(h, key), 12 if locked else 5, .05); row["tab_gone_after_s"] = round(time.time() - t, 2) if gone else None; a.shot("split-closed"); time.sleep(max(0, 8 - (time.time() - lock["since"])) if locked else 0)
    row["lock_s"] = lock.get("for"); time.sleep(2); row["alerts"] = alerts(h)
    if tab_point(h, key):  # The app refused the close with an error. The user presses it again after the lock.
        note("the tab stayed after the first close, alerts %s" % row["alerts"]); row["left_before_second_close"] = fresh(h, before); a.shot("split-still-open"); quick_close(h, key, lambda: None); row["asked_again"] = confirm(h); wait(lambda: not tab_point(h, key), 8, .1)
    time.sleep(6); left = row["left"] = fresh(h, before); a.shot("split-after")
    if tab_point(h, key): bad("the tab does not close")
    if left: bad("LEFT 8 s after the close: %s" % left)
    row["reopened_by"] = rs.search(h, cid); time.sleep(6); row["reopened"] = look(h); row["after_reopen"] = fresh(h, before); a.shot("split-reopened"); bash = [x for x in row["after_reopen"] if is_shell(x)]; row["shells_after_reopen"] = len(bash)
    row["result"] = "close %s ms after the click, shell at %s ms, left %d (%s), reopened: %d panes, %d shells" % (row["close_after_click_ms"], row["shell_after_ms"], len(left), ",".join(x[1] for x in left), row["reopened"]["panes"], len(bash))
    if bash and row["reopened"]["panes"] < 2: bad("processes with no pane after the reopen: %s" % row["after_reopen"])
    ld.done(h, row); clear(h); rest = fresh(h, before)
    if rest: say("KILLED", rest); [subprocess.run(["kill", "-KILL", str(x[0])]) for x in rest]; time.sleep(1)


# --- 6. away and back
def away(h, state, back):
    a = h.a; clear(h); before = terminals(h); row, bad, note = make("open, other tab, return %s, %s" % (back, state)); ongoing(h); cid = conv(a, "qa3848%sw%03dp" % (es.CLI[1], es.serial)); home = "conversation:" + cid; s = tok("s", "p"); x11_focus(h); old = shell_tabs(h)
    def go(key):
        p = tab_point(h, key); assert p, "GAP: no tab " + key; x11.move(*h.screen(p)); time.sleep(.05); x11.click(); t = time.time(); ok = wait(lambda: active(h) == key, 15, .01); return round((time.time() - t) * 1000) if ok else None
    with held(a, state != "no lock") as lock:
        if "text" in state: x11.type(s + " report"); time.sleep(.45)
        click_new_terminal(h); key = wait(lambda: [k for k in shell_tabs(h) if k not in old], 12); assert key, "no new tab"; key = key[0]; row["tab_after_lock_s"] = round(time.time() - lock["since"], 2); row["to_conversation_ms"] = go(home)
        if back == "during the wait": time.sleep(1.5); row["to_terminal_ms"] = go(key) if tab_point(h, key) else None; row["back_after_lock_s"] = round(time.time() - lock["since"], 2)
        time.sleep(max(0, 8 - (time.time() - lock["since"])) if state != "no lock" else 1.5)
    row["lock_s"] = lock.get("for"); time.sleep(4)
    if back == "after the wait" and tab_point(h, key): row["to_terminal_ms"] = go(key)
    time.sleep(1.5); row["alerts"] = alerts(h); a.shot("away"); v = row["view"] = look(h); there = key in shell_tabs(h); row["shells"] = len([x for x in fresh(h, before) if is_shell(x)]); told = any("could not open" in x for x in row["alerts"])
    slow = [x for x in (row["to_conversation_ms"], row.get("to_terminal_ms")) if x is None or x > 1500]
    if there:
        row["size"] = run_here(h); box = h.ui()["box"] or ""
        if not row["size"]:
            bad("NO FOCUS: the typed command did not run; focus on %s, composer %r" % (v["focus"], box)); p = h.js("const e=[...document.querySelectorAll('.conversation-mode-surface[data-active=\"true\"] .terminal-pane')].find(q.shown);return e?q.rect(e):null")
            if p: x11.move(*h.screen(p)); x11.click(); time.sleep(.4); row["size"] = run_here(h); note("after a click: %s" % row["size"])
        if "qasize" in box: bad("the command went to the composer")
        if v["panes"] != 1 or row["shells"] != 1: bad("%d panes, %d shells" % (v["panes"], row["shells"]))
        if row["size"] and v["rows"] and v["rows"][0] and row["size"][0] != v["rows"][0]: bad("the shell has %d rows and the pane %d" % (row["size"][0], v["rows"][0]))
        a.shot("away-typed")
    elif state == "no lock" or not told: bad("no terminal and no error, alerts %s" % row["alerts"])
    elif row["shells"]: bad("no tab but %d shells" % row["shells"])
    if slow and (row["to_conversation_ms"] is None or there or max(x or 0 for x in slow) > 1500): bad("the window took too long to change the tab: %s ms, %s ms" % (row["to_conversation_ms"], row.get("to_terminal_ms")))
    if "text" in state:
        go(home); time.sleep(1); w, _ = h.where(s); row["text"] = w
        if ld.once(w) != 1 or h.ui()["box"] != s + " report": bad("the text is not there once: %s, composer %r" % (w, h.ui()["box"]))
        h.fill("", clear=True); time.sleep(.8)
    row["result"] = "tabs %s / %s ms, terminal %s, focus %s, stty %s, pane %s %s, alerts %s" % (row["to_conversation_ms"], row.get("to_terminal_ms"), there, v["focus"], row.get("size"), v["rows"], v["host"], row["alerts"]); ld.done(h, row)


# --- 7. what must stay as it was
def goon(h, code):
    a = h.a; clear(h); before = terminals(h); cid = rs.TERMINALS.pop(0); row, bad, note = make("shell after an agent that ends with code %d" % code); opened(h, cid); s = tok("x", "p"); term(a, "2 %d" % code); h.fill("write " + s); time.sleep(.5); x11_focus(h); x11.key(RETURN); a.until(lambda: h.events(s, "terminal refused"), 20, "Claude in the terminal"); time.sleep(6); term(a, None)
    row["card"] = rs.card_buttons(h); row["automatic"] = [x for x in fresh(h, before) if x[1] == "bash"]; a.shot("agent-ended"); b = h.js("return [...document.querySelectorAll('.terminal-exit-card button')].filter(q.shown).find(e=>e.innerText.trim()==='Open shell here')??null")
    if b: a.at(b[KEY]); time.sleep(4)
    elif not row["automatic"]: bad("GAP: no shell and no button, card %s" % row["card"])
    a.shot("shell-after-agent"); row["view"] = look(h); row["typed"] = run_here(h)
    if not row["typed"]: p = h.js("const e=[...document.querySelectorAll('.terminal-xterm-host')].find(q.shown);return e?q.rect(e):null"); p and (x11.move(*h.screen(p)), x11.click(), time.sleep(.4)); row["typed"] = run_here(h); note("the shell needed a click")
    n = len([x for x in fresh(h, before) if x[1] == "bash"]); row["result"] = "%s, stty %s, %d shells, panes %d" % ("button" if b else "automatic", row["typed"], n, row["view"]["panes"])
    if not row["typed"] or n != 1: bad("the shell does not work: %s" % row["result"])
    clear(h); time.sleep(4); left = fresh(h, before)
    if left: bad("left after the close: %s" % left)
    ld.done(h, row)


def pane_list(h): return h.js("return [...document.querySelectorAll('.terminal-pane[data-terminal-session-id]')].filter(q.shown).map(e=>[q.rect(e.querySelector('.terminal-xterm-host')),e.querySelector('.terminal-xterm-host').innerText.trim().slice(0,160),!!e.querySelector('.terminal-exit-card')])")
def use(h, p, what):
    x11.move(*h.screen(p[0])); time.sleep(.15); x11.click(); time.sleep(.5)
    if what == "shell": return run_here(h)
    k = tok("k", "p"); x11.type(k); x11.key(RETURN); return bool(wait(lambda: h.prompts(k), 6, .1))


def restored(h):
    a = h.a; clear(h); before = terminals(h); cid = rs.TERMINALS.pop(0); row, bad, note = make("a Claude pane and a shell beside it, restart"); launch(h, cid); split_choice(h); x11.click(); a.until(lambda: panes(h) == 2, 12, "two panes"); time.sleep(3); two = sorted(pane_list(h), key=lambda p: p[0][0]); a.shot("panes-before"); row["before"] = [use(h, two[0], "claude"), use(h, two[1], "shell")]; time.sleep(2)
    row["quit"] = a.quit(); time.sleep(2); row["after_quit"] = terminals(h); h.start(); time.sleep(4); (show if tab_point(h, "conversation:" + cid) else opened)(h, cid); time.sleep(6); two = sorted(pane_list(h), key=lambda p: p[0][0]); a.shot("panes-after"); row["panes"] = [[p[1], p[2]] for p in two]; row["cards"] = rs.card_buttons(h)
    row["after"] = [use(h, p, k) if not p[2] else "exit card" for p, k in zip(two, ("claude", "shell"))]; a.shot("panes-used"); row["processes"] = [x[1:] for x in terminals(h)]; row["result"] = "before %s, %d panes after the restart: %s, %d processes, alerts %s" % (row["before"], len(two), row["after"], len(row["processes"]), alerts(h))
    if not all(row["before"]) or len(two) != 2 or not all(row["after"]): bad(row["result"])
    if row["after_quit"]: bad("left after the quit: %s" % row["after_quit"])
    clear(h); time.sleep(4); ld.done(h, row)


# --- 8. quit while a terminal opens
def leave(h, state, delay):
    a = h.a; clear(h); row, bad, note = make("quit %.2f s after New Terminal, %s" % (delay, state)); ongoing(h); s = tok("s", "p"); x11_focus(h); row["at_start"] = [x[1:] for x in family(h)]; seen = set(); t0 = 0
    with held(a, state in (BEFORE_SAVE, TEXT)) as lock:
        if "text" in state: x11.type(s + " report"); time.sleep(.45)
        old = shell_tabs(h); click_new_terminal(h); t0 = time.time(); c = None
        if state == SAVED: assert wait(lambda: a.db("select tab_key from workspace_tabs where tab_key like 'shell:%'") or None, 5, .002), "GAP: the tab was not saved"; c = es.lock_db(a); t1 = time.time()
        time.sleep(delay); row["shells_at_quit"] = len(shells(h)); row["ended"] = a.quit(); row["quit_s"] = round(time.time() - t0 - delay, 1); row["right_after"] = family(h)
        time.sleep(max(0, 9 - (time.time() - (t1 if c else lock["since"]))) if state != "no lock" else 3)
        if c: c.execute("rollback"); c.close()
    row["lock_s"] = lock.get("for"); time.sleep(4); left = row["left"] = family(h)
    if not row["ended"]: bad("the app did not end in 20 s"); a.kill()
    # The supervisor and the shells of saved tabs outlive a quit by design (docs/adr/0008-pty-supervisor.md).
    sup = [x for x in left if "supervisor" in x[3]]; kept = [x for x in left if is_shell(x)]; other = [x for x in left if x not in sup + kept]; row["supervisors"], row["kept_shells"] = len(sup), len(kept)
    if len(sup) > 1 or other: bad("processes left after the quit: %s" % (other or sup))
    row["integrity"] = a.db("pragma integrity_check")[0][0]; row["saved_tabs"] = a.db("select count(*) from workspace_tabs where tab_key like 'shell:%'")[0][0]; h.start(); time.sleep(4); tabs = shell_tabs(h); row["alive"] = [to.alive(h, k) for k in tabs]; n = len(shells(h)); row["view"] = look(h); a.shot("after-quit")
    if row["integrity"] != "ok": bad("integrity %s" % row["integrity"])
    if len(tabs) != row["saved_tabs"] or n != len([x for x in row["alive"] if x["command_ran"]]): bad("after the start: %d saved, %s, %d shells" % (row["saved_tabs"], row["alive"], n))
    if len(kept) > row["saved_tabs"]: bad("SHELL LEFT with no saved tab: %s" % kept)
    clear(h); time.sleep(6); rest = row["after_close_of_all"] = terminals(h)
    if rest: bad("SHELL LEFT after each tab closed: %s" % rest); [subprocess.run(["kill", "-HUP", str(x[0])]) for x in rest]
    row["result"] = "%d shells at the quit, app gone in %s s, %d supervisor and %d shells kept, %d saved tabs, after the start %d tabs, %d work, %d shells" % (row["shells_at_quit"], row["quit_s"], len(sup), len(kept), row["saved_tabs"], len(tabs), sum(x["command_ran"] for x in row["alive"]), n); ld.done(h, row)


BEFORE_SAVE, SAVED, TEXT = "lock of 8 s", "lock of 8 s from the save of the tab", "lock of 8 s, text in the message"
def g_split(h):
    rs.make_terminals(h, 10)
    for locked in (True, False): [guard(h, split, locked, w) for w in ("at once", "when the shell appears", "0.4 s after the shell", "when the shell appears", "at once")]
GROUPS = {"after": lambda h: [guard(h, after, s, d) for s, d in [("no lock", 0)] * 8 + [("no lock", .1)] * 2 + [(SAVED, 0)] * 10 + [(SAVED, .05)] * 3 + [(TEXT, 0)] * 3], "split": g_split,
          "away": lambda h: [guard(h, away, s, b) for s in ("no lock", BEFORE_SAVE, TEXT) for b in ("during the wait", "after the wait")],
          "goon": lambda h: (rs.make_terminals(h, 3), [guard(h, goon, c) for c in (0, 1)]), "panes": lambda h: guard(h, restored),
          "leave": lambda h: [guard(h, leave, s, d) for s, d in [("no lock", 0), ("no lock", .1), ("no lock", .5), (BEFORE_SAVE, 0), (BEFORE_SAVE, .5), (TEXT, .1), (TEXT, .5), (SAVED, .5), (SAVED, 4.95), (SAVED, 5.1)]]}

if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a; p = a.home + "/.qa/bin/qasize"
        open(p, "w").write('#!/bin/sh\necho "$(stty size) $PPID" > "$HOME/size.$1"\n'); os.chmod(p, 0o755); say("journal", a.db("pragma journal_mode"))
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); GROUPS[name](h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    lib.sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", lib.DEFAULT)
    for r in ROWS: say("  %-4s %-75s %s | %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result", ""), "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
