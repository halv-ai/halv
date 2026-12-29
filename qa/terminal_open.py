"""QA of a new terminal while SQLite is locked, in the real Linux app with a fake CLI.

Another process holds the write lock of the test profile. The clicks are real X11 events.
QA_CONTROL=1 (the build of main) records and does not fail the job."""
import glob, json, os, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, locked_draft as ld
from lib import OUT, install, say, sweep
from early_stop import CONTROL, ONLY, RESULTS, RETURN, ROWS, check, guard, ongoing, x11
from refused_send import alerts, held

FREEZE_MS = 1500
EXPECT_TERMINAL = os.environ["QA_BUILD"] == "both"
serial = 0


def shell_tabs(h): return h.js("return [...document.querySelectorAll('[data-workspace-tab-key^=\"shell:\"]')].map(e=>e.getAttribute('data-workspace-tab-key'))")
def tabs_open(h): return h.js("return [...document.querySelectorAll('[data-workspace-tab-key]')].map(e=>[e.getAttribute('data-workspace-tab-key'),e.hasAttribute('data-overflow')])")
def active(h): return h.js("return document.querySelector('[data-workspace-tab-key][aria-selected=true]')?.getAttribute('data-workspace-tab-key')??null")
def panes(h): return h.js("return [...document.querySelectorAll('.conversation-mode-surface[data-active=\"true\"] .terminal-pane[data-terminal-session-id]')].filter(q.shown).length")


def shells(h):
    """The bash processes of the test profile that have a terminal."""
    out = []
    for p in glob.glob("/proc/[0-9]*"):
        try:
            stat = open(p + "/stat").read(); env = open(p + "/environ", "rb").read()
            comm = stat[stat.index("(") + 1:stat.rindex(")")]; tty = int(stat[stat.rindex(")") + 2:].split()[4])
        except (OSError, ValueError): continue
        if comm == "bash" and tty and ("HOME=" + h.a.home).encode() in env.split(b"\0"): out.append(int(p.split("/")[-1]))
    return sorted(out)


def click_new_terminal(h):
    e = h.a.until(lambda: h.js("return [...document.querySelectorAll('button[aria-label=\"New tab\"]')].filter(q.shown).map(q.rect)[0]??null"), 30, "New tab"); x11.move(*h.screen(e)); time.sleep(.1); x11.click()
    p = h.a.until(lambda: h.js("const e=[...document.querySelectorAll('[role=menuitem]')].find(e=>q.shown(e)&&!e.disabled&&e.innerText.includes('New Terminal'));return e?q.rect(e):null"), 30, "New Terminal")
    x11.move(*h.screen(p)); time.sleep(.1); x11.click()


def tab_point(h, key, close=False):
    return h.js("const e=[...document.querySelectorAll('[data-workspace-tab-key]:not([data-overflow])')].find(e=>e.getAttribute('data-workspace-tab-key')===arguments[0]);if(!e)return null;const n=arguments[1]?e.closest('.workspace-tab-item').querySelector('.workspace-tab-close'):e,r=n.getBoundingClientRect();return arguments[1]?[r.x+r.width/2,r.y+r.height/2]:[r.x+r.width*.35,r.y+r.height/2]", key, close)
def open_tab(h, key): x11.move(*h.screen(tab_point(h, key))); time.sleep(.15); x11.click(); time.sleep(1)
def close_tab(h, key):
    x11.move(*h.screen(tab_point(h, key))); time.sleep(.4); x11.move(*h.screen(tab_point(h, key, True))); time.sleep(.3); x11.click()


def alive(h, key):
    """Opens the tab, types a command in its shell and looks for its result on the disk."""
    global serial; serial += 1; name = "qaterm%03d" % serial
    open_tab(h, key); n = panes(h); p = h.js("const e=[...document.querySelectorAll('.conversation-mode-surface[data-active=\"true\"] .terminal-pane')].find(q.shown);return e?q.rect(e):null")
    if not p: return {"tab": key, "panes": n, "command_ran": False}
    x11.move(*h.screen(p)); x11.click(); time.sleep(.4); x11.type("touch " + name); x11.key(RETURN)
    end = time.time() + 6; found = False
    while time.time() < end and not found: found = any(name in f for _, _, f in os.walk(h.a.home + "/repos")) or os.path.exists(h.a.home + "/" + name); time.sleep(.2)
    return {"tab": key, "panes": n, "command_ran": found}


def clear(h):
    """Closes each tab of the case before, so that no tab goes to the More menu."""
    for _ in range(12):
        left = tabs_open(h)
        if not left: break
        key = next(k for k, more in left if not more); close_tab(h, key)
        try: h.a.until(lambda: key not in [k for k, _ in tabs_open(h)], 8, "closed " + key)
        except AssertionError as e: say(str(e)[:150]); x11.key(es.ESCAPE)
    time.sleep(1.5); left = tabs_open(h); assert not left, "tabs stay open: %s" % left


def make(case):
    row = {"case": case, "problems": []}; return row, row["problems"].append, row.setdefault("notes", []).append


def one(h, state):
    """One terminal. The state says what is in the message field when the database locks."""
    clear(h); before = len(shells(h)); ld.terminal(h, state); row = ROWS[-1]; bad = row["problems"].append
    row["new_shells"] = len(shells(h)) - before; row["result"] += ", new shells %d, alerts %s" % (row["new_shells"], row["alerts"])
    slow = max(row["freeze"]["longest_gap_without_a_move_ms"], row["freeze"]["longest_ping_ms"])
    if slow > FREEZE_MS: bad("the window was frozen for %d ms" % slow)
    told = any("could not open" in x for x in row["alerts"])
    if not row["terminal_shown"] and (EXPECT_TERMINAL or state == "no lock" or not told): bad("no terminal on the screen, alerts %s" % row["alerts"])
    if row["terminal_shown"] and row["new_shells"] != 1: bad("%d new shells" % row["new_shells"])
    say("CHECKED", json.dumps(row["problems"]))


def two(h, locked):
    """Two terminals in sequence."""
    a = h.a; clear(h); before = len(shells(h)); row, bad, note = make("two terminals in sequence, " + ("lock of 8 s" if locked else "no lock")); ongoing(h)
    with held(a, locked) as lock:
        click_new_terminal(h); time.sleep(.5); click_new_terminal(h); row["both_clicked_after_s"] = round(time.time() - lock["since"], 2); row["tabs_during"] = shell_tabs(h); time.sleep(max(0, 8 - (time.time() - lock["since"])) if locked else 1)
    row["lock_s"] = lock.get("for"); time.sleep(5); row["alerts"] = alerts(h); tabs = row["tabs"] = shell_tabs(h); row["new_shells_before_a_visit"] = len(shells(h)) - before; a.shot("two-%s" % ("lock" if locked else "free"))
    row["alive"] = [alive(h, k) for k in tabs]; row["new_shells"] = len(shells(h)) - before; row["result"] = "%d tabs, %d shells, alerts %s" % (len(tabs), row["new_shells"], row["alerts"])
    if row["new_shells"] != len(tabs) or not all(x["command_ran"] and x["panes"] == 1 for x in row["alive"]): bad("not each tab has one working shell: %s, %d shells" % (row["alive"], row["new_shells"]))
    if len(tabs) != 2 and (EXPECT_TERMINAL or not locked or not any("could not open" in x for x in row["alerts"])): bad("%d tabs, alerts %s" % (len(tabs), row["alerts"]))
    ld.done(h, row)


def restored(h):
    """Two terminals, a quit and a start. Each tab returns with a working shell."""
    a = h.a; clear(h); row, bad, note = make("restart with two terminals"); ongoing(h); click_new_terminal(h); time.sleep(2); click_new_terminal(h); time.sleep(3)
    tabs = shell_tabs(h); row["before"] = [alive(h, k) for k in tabs]; at = active(h); a.quit(); h.start(); time.sleep(4); row["active"] = [at, active(h)]; a.shot("restored"); row["panes_at_start"] = panes(h)
    back = shell_tabs(h); row["after"] = [alive(h, k) for k in back]; row["alerts"] = alerts(h); n = len(shells(h)); row["result"] = "%d tabs before, %d after, %d shells" % (len(tabs), len(back), n)
    if len(tabs) != 2 or back != tabs: bad("tabs %s, then %s" % (tabs, back))
    if row["active"][0] != row["active"][1] or row["panes_at_start"] != 1: bad("the open terminal did not return: %s, %d panes" % (row["active"], row["panes_at_start"]))
    if not all(x["command_ran"] and x["panes"] == 1 for x in row["before"] + row["after"]): bad("a shell does not work: %s %s" % (row["before"], row["after"]))
    ld.done(h, row)


def closed(h, locked):
    """The tab closes while its terminal opens."""
    a = h.a; clear(h); before = len(shells(h)); row, bad, note = make("terminal closed while it opens, " + ("lock of 8 s" if locked else "no lock")); ongoing(h)
    with held(a, locked) as lock:
        click_new_terminal(h)
        try: key = a.until(lambda: (shell_tabs(h) or [None])[-1], 12, "the new tab"); row["closed_after_s"] = round(time.time() - lock["since"], 2); close_tab(h, key)
        except (AssertionError, TypeError) as e: note("the tab was not closed: " + str(e)[:120])
        time.sleep(max(0, 8 - (time.time() - lock["since"])) if locked else 1)
    row["lock_s"] = lock.get("for"); time.sleep(7); tabs = shell_tabs(h); left = len(shells(h)) - before; row["alerts"] = alerts(h); row["rows"] = a.db("select count(*) from workspace_tabs where tab_key like 'shell:%'")[0][0]; a.shot("closed-%s" % ("lock" if locked else "free")); row["result"] = "%d tabs, %d saved tabs, %d shells left, alerts %s" % (len(tabs), row["rows"], left, row["alerts"])
    if tabs or left or row["rows"]: bad(row["result"])
    if row["notes"]: bad("GAP: " + row["notes"][0])
    ld.done(h, row); a.quit(); h.start(); time.sleep(3); tabs = shell_tabs(h)
    if tabs: bad("the closed tab is back after a restart: %s" % tabs); say("BACK", tabs)


GROUPS = {"one": lambda h: [guard(h, one, s) for s in ("no lock", "lock", "lock, text not saved yet", "lock, text and Send")],
          "two": lambda h: [guard(h, two, x) for x in (False, True)], "restored": lambda h: guard(h, restored), "closed": lambda h: [guard(h, closed, x) for x in (False, True)]}

if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = es.tok("h", "p"); h.new() if not h.js("return !!q.box()") else None; a = h.a
        say("schema", a.db("select sql from sqlite_master where name='workspace_tabs'"))
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for name in ONLY: say("=====", name); GROUPS[name](h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", lib.DEFAULT)
    for r in ROWS: say("  %-4s %-55s %s | %s" % ("FAIL" if r["problems"] else "PASS", r["case"], r.get("result", ""), "; ".join(r["problems"])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
