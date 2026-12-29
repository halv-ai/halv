"""QA of PR #488 in the real Linux app: two messages queued one right after the other. Text and Enter are real X11 events."""
import json, os, shutil, subprocess, sys, time, traceback
import early_stop as es, lib, pairs
from early_stop import CLI, CONTROL, RESULTS, RETURN, check, recover, restarted, x11, x11_focus
from lib import OUT, install, say, sweep
ROWS = []; count = 0; PLAN = [tuple(x.split(":")) for x in os.environ["QA_ONLY"].split(",")]


def one(h, group, kind, gap):
    global count
    a = h.a; count += 1; b = "qa3848%s%s%02d" % (CLI[1], kind[0], count); first, q1, q2 = b + "am", b + "bp", b + "cp"; row = dict(id=b, group=group, kind=kind, enter_after=gap, problems=[]); ROWS.append(row)
    queue = lambda: [x["text"] for (q,) in a.db("select queue from held_queues") for x in json.loads(q) if b in x["text"]]
    if kind == "ongoing": restarted(h)
    else: h.new()
    h.fill("write the report " + first); time.sleep(.5); x11_focus(h); x11.key(RETURN); a.until(lambda: len(h.events(first, "piece")) > 1, 30, "first words")
    t0 = time.time()
    for q in (q1, q2): x11.type(pairs.text(q)); time.sleep(gap); x11.key(RETURN); time.sleep(.3)
    row["typed_in"] = round(time.time() - t0, 2); time.sleep(.8); end = time.time() + 3
    while len(queue()) < 2 and time.time() < end: time.sleep(.2)
    u = h.ui(); row.update(queue=queue(), screen=u["queueText"], box=u["box"], early=[e["token"] for e in h.events(None, "prompt") if e["token"] in (q1, q2)], ended=bool(h.events(first, "completed")))
    r = row["result"] = pairs.judge(q1, q2, row["queue"], u["box"], row["early"]); a.shot("%s-%s" % (b, r.replace(" ", "-")))
    if row["ended"] or r == pairs.STEERED: row.update(result="GAP", why="steered" if r == pairs.STEERED else "the first answer had ended"); recover(h); return row
    if r == pairs.LATE: x11_focus(h); x11.key(RETURN); time.sleep(1); row["queue_after_second_enter"] = queue()
    try: h.answered(q2, 60)
    except AssertionError as e: row["problems"].append(str(e)[:200])
    time.sleep(1.5); conv = [x[0] for x in a.db("select distinct conversation_id from messages where content like ?", "%" + first + "%")]
    said = [x[0] for x in a.db("select content from messages where role='user' and conversation_id=? order by rowid", conv[0])] if conv else []; at = next((i for i, x in enumerate(said) if first in x), len(said)); row["history"] = said[at + 1:]
    row["delivery"] = pairs.delivery(first, (q1, q2), row["history"], [e for e in h.events(None, "prompt") if first not in e.get("tokens", [])]); u = h.ui(); row["left"] = dict(queue=queue(), box=u["box"])
    if len(conv) != 1: row["delivery"].append("conversations: %d" % len(conv))
    if row["left"]["queue"] or u["box"]: row["delivery"].append("left over: %s" % row["left"]); h.fill("", clear=True)
    return row


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = es.profile(); h.new() if not h.js("return !!q.box()") else None; w = "qa3848%swarmp" % CLI[1]; h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
        for group, kind, want in PLAN:
            done = tries = 0
            while done < int(want) and tries < int(want) + 6:
                tries += 1
                try: row = one(h, group, kind, .15)
                except Exception as e:
                    say(traceback.format_exc()[-1500:]); row = ROWS[-1]; row.update(result="GAP", why="driver: %s" % e); h.a.shot("gap")
                    if not h.a.pids(): check("the app is still running", False); h.start()
                    else: recover(h)
                done += row["result"] != "GAP"; say("ROW", row["result"], json.dumps(row, ensure_ascii=False)); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False)
            check("%s: %s setups with a running answer" % (group, want), done >= int(want), done)
        check("integrity_check", h.a.db("pragma integrity_check") == [("ok",)])
    except Exception: say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); good = [r for r in ROWS if r["result"] != "GAP"]; bad = [r["id"] for r in good if r["result"] not in (pairs.OK, pairs.LATE)]; wrong = {r["id"]: r["delivery"] + r["problems"] for r in good if r.get("delivery") or r["problems"]}
    say("SUMMARY", "main" if CONTROL else "head", CLI, json.dumps(pairs.summary(ROWS)))
    if CONTROL: say("INFO main: setups with the defect", bad, "wrong delivery", json.dumps(wrong))
    else: check("each queued message holds only its own text", not bad, bad); check("the two messages are delivered once each, in order", not wrong, wrong)
    sys.exit(0 if all(ok for _, ok in RESULTS) else 1)
