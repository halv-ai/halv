"""Independent QA of PR #511: how often a shell stays alive when its new tab closes in the first moments after the shell starts, with no lock.
Both builds run the same rounds. QA_CONTROL=1 (the build of main) records and does not fail the job."""
import json, os, shutil, subprocess, sys, time, traceback
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "qa"))
import lib, early_stop as es, locked_draft as ld
import pr511 as q
from lib import KEY, OUT, install, say
from early_stop import CONTROL, RESULTS, RETURN, ROWS, check, guard, ongoing, tok, x11
from refused_send import alerts
from terminal_open import clear, click_new_terminal, make, shell_tabs


def race(h, delay):
    before = q.terminals(h); row, bad, note = make("closed %d ms after its shell starts, no lock" % (delay * 1000)); row["delay"] = delay; old = shell_tabs(h)
    click_new_terminal(h); t0 = time.time(); key = q.wait(lambda: [k for k in shell_tabs(h) if k not in old], 12); assert key, "no new tab"
    seen, t = q.quick_close(h, key[0], lambda: (q.new_shell(h, before, 14), time.time(), time.sleep(delay)))
    row["shell_seen"] = bool(seen[0]); row["shell_after_ms"] = round((seen[1] - t0) * 1000); row["closed_after_shell_ms"] = round((t - seen[1]) * 1000)
    q.wait(lambda: key[0] not in shell_tabs(h), 6, .03); time.sleep(4); left = row["left"] = q.fresh(h, before); row["alerts"] = alerts(h); row["tab_there"] = shell_tabs(h)
    if not row["shell_seen"]: bad("GAP: no shell before the close")
    if row["tab_there"]: bad("the tab is still there")
    if left:
        bad("SHELL LEFT 4 s after the close: %s" % left); row["status_bar"] = h.js("return (document.body.innerText.match(/\\d+ terminals?/)??[null])[0]")
        if sum(bool(r.get("left")) for r in ROWS) < 3: h.a.shot("left")
        for x in left: subprocess.run(["kill", "-HUP", str(x[0])])
        time.sleep(1)
    row["result"] = "shell at %s ms, close %s ms later, %d left, alerts %s" % (row["shell_after_ms"], row["closed_after_shell_ms"], len(left), row["alerts"]); ld.done(h, row)


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None
        h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        clear(h); ongoing(h) # one conversation for all rounds: the app runs at most 32 agent sessions
        for _ in range(20):
            for d in (0, 0, .01, 0, .02, 0): guard(h, race, d)
        check("integrity_check", h.a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    lib.sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str); say("TABLE", lib.DEFAULT)
    for d in (0, .01, .02):
        x = [r for r in ROWS if r.get("delay") == d]; say("  COUNT %d ms: %d rounds, %d with a shell before the close, %d left" % (d * 1000, len(x), sum(bool(r.get("shell_seen")) for r in x), sum(bool(r.get("left")) for r in x)))
    for r in ROWS: say("  %-4s %-60s %s | %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], r.get("result", ""), "; ".join(r["problems"])))
    for n, ok in RESULTS: say("  %-4s %s" % ("PASS" if ok else "FAIL", n))
    sys.exit(1 if not CONTROL and (any(r["problems"] for r in ROWS) or not all(ok for _, ok in RESULTS)) else 0)
