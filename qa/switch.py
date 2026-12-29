"""QA of PR #488 in the real Linux app: two queued messages, then a click on the tab of another conversation right after Enter."""
import json, os, shutil, subprocess, sys, time, traceback
import early_stop as es, lib, pairs, switched
from early_stop import CLI, RESULTS, RETURN, check, ongoing, recover, restarted, tok, x11, x11_focus
from lib import OUT, install, say, sweep
from refused_send import conv, row_at, show, tab_at
MODE = os.environ["QA_ONLY"]  # paced: the click comes once the page has the text and the Enter. fast: 3 ms per key and no wait, so the click can pass keys that WebKit still holds.
ROWS = []


def one(h, kind, delay):
    a = h.a; ongoing(h); cb = conv(a, "qa3848%sw%03dp" % (CLI[1], es.serial)); other = "text of B " + tok("b", "p"); h.fill(other); time.sleep(1.5)
    first, q1, q2 = tok("m", "m"), tok("q", "p"), tok("r", "p"); row = dict(id=first, kind=kind, click_after=delay, problems=[]); ROWS.append(row)
    if kind == "ongoing": restarted(h)
    else: h.new()
    h.fill("write the report " + first, clear=True); time.sleep(.5); x11_focus(h); x11.key(RETURN); a.until(lambda: len(h.events(first, "piece")) > 1, 30, "first words"); ca = conv(a, first); assert ca != cb
    p = tab_at(h, cb) or row_at(h, cb); assert p, "B is not on the screen"
    x11_focus(h); h.js("q.log.length=0"); enters = lambda: h.js("return q.log.filter(e=>e.ev==='keydown'&&e.key==='Enter').length")
    for n, q in enumerate((q1, q2), 1):
        x11.type(pairs.text(q))
        if MODE == "paced": a.until(lambda: q in (h.ui()["box"] or ""), 5, "typed text in the page")
        time.sleep(.15); x11.key(RETURN)
        if MODE == "paced":
            end = time.time() + 5
            while enters() < n: assert time.time() < end, "Enter did not reach the page"
        elif n == 1: time.sleep(.3)
    time.sleep(delay); x11.move(*h.screen(p)); x11.click(); t0 = time.time()
    a.until(lambda: h.js("return (q.box()?.value??'').includes('text of B')"), 5, "B in view"); row["B_in_view_s"] = round(time.time() - t0, 2); time.sleep(2)
    log = h.js("return q.log.filter(e=>e.ev!=='label'&&e.ev!=='rows')"); at_click = next((i for i, e in enumerate(log) if e["ev"] == "click"), len(log)); row["keys_before_click"] = at_click; row["keys_after_click"] = sum(e["ev"] == "keydown" for e in log[at_click:]); row["enter_to_click_ms"] = round(log[at_click]["t"] - log[at_click - 1]["t"]) if 0 < at_click < len(log) else None
    u = h.ui(); queues = {c: [x["text"] for x in json.loads(q)] for c, q in a.db("select conversation_id,queue from held_queues")}; drafts = dict(a.db("select id,draft from conversations")); row["ended"] = bool(h.events(first, "completed"))
    row.update(queue=queues.get(ca), draft_A=drafts.get(ca), box_B=u["box"], draft_B=drafts.get(cb)); row["result"], row["problems"] = switched.judge(ca, cb, q1, q2, other, queues, drafts, u["box"], u["queue"]); a.shot(first + "-view-B")
    if row["ended"]: row.update(result="GAP", why="the first answer had ended"); recover(h); return row
    show(h, ca); u = h.ui(); row["A"] = dict(queue=u["queueText"], box=u["box"]); a.shot(first + "-back-in-A")
    if row["result"] == pairs.LATE: x11_focus(h); x11.key(RETURN)
    h.answered(q2, 60); time.sleep(1.5); said = [x[0] for x in a.db("select content from messages where role='user' and conversation_id=? order by rowid", ca)]; at = next(i for i, x in enumerate(said) if first in x)
    row["history"] = said[at + 1:]; row["problems"] += pairs.delivery(first, (q1, q2), row["history"], [e for e in h.events(None, "prompt") if first not in e.get("tokens", [])])
    show(h, cb); u = h.ui(); a.shot(first + "-B-at-the-end")
    if u["box"] != other: row["problems"].append("B at the end: %r" % u["box"])
    h.fill("", clear=True); time.sleep(1); return row


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); h.new() if not h.js("return !!q.box()") else None; w = "qa3848%swarmp" % CLI[1]; h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for kind, delay in [("new", 0), ("ongoing", 0), ("new", .05), ("ongoing", .05), ("new", 0), ("ongoing", .15)]:
            for again in range(2):
                try: row = one(h, kind, delay)
                except Exception as e:
                    say(traceback.format_exc()[-1500:]); row = ROWS[-1] if ROWS else {}; row.update(result="GAP", why="driver: %s" % e); h.a.shot("gap"); recover(h)
                say("ROW", row["result"], json.dumps(row, ensure_ascii=False)); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False)
                if row["result"] != "GAP": break
        check("the app is still running", bool(h.a.pids())); check("integrity_check", h.a.db("pragma integrity_check") == [("ok",)])
    except Exception: say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); good = [r for r in ROWS if r["result"] != "GAP"]; bad = {r["id"]: r["problems"] for r in good if r["problems"]}
    check("6 changes of conversation", len(good) >= 6, len(good)); (check("B is intact, A keeps both texts, each delivered once in order", not bad, bad) if MODE == "paced" else say("OBSERVED, not judged (fast input):", bad)); say("SUMMARY switch", lib.DEFAULT, MODE, CLI, "keys after the click:", [r.get("keys_after_click") for r in good], len(good), "good rows,", len(bad), "with a problem,", len(ROWS) - len(good), "GAP")
    sys.exit(0 if all(ok for _, ok in RESULTS) else 1)
