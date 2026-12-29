#!/usr/bin/env python3
"""pair.py <out> <Halv.app>: PR #488 on macOS, in the app built from the tested commit. An answer runs, and two messages are queued one right
after the other, with the key timing of the run that showed the defect. SQLite says what each queued message holds."""
import json, os, shutil, sys, time, traceback
import stop as m
from stop import H, RETURN, ESC, answered, box, check, db, dismiss, events, fill, history, info, key, log, onboard, open_item, pid, profile, qax, quit_, restarted, send, snap, start, tree, ui, wait
sys.path.insert(0, os.path.dirname(m.Q) + "/qa")
import pairs
CONTROL = os.environ.get("CONTROL") == "1"; ROWS = []; count = 0
PLAN = [tuple(x.split(":")) for x in os.environ["ROUNDS"].split(",")]  # group:kind:setups


def queue(b): return [x["text"] for (q,) in db("select queue from held_queues") for x in json.loads(q) if b in x["text"]]
def early(first): return [e["token"] for e in events() if e["ev"] == "prompt" and first[:-2] in e["token"] and e["token"] != first]


def one(cli, group, kind, gap):
    global count
    count += 1; b = "qa3848%s%s%02d" % (cli[1], kind[0], count); first, q1, q2 = b + "am", b + "bp", b + "cp"; row = dict(id=b, group=group, kind=kind, enter_after=gap, problems=[]); ROWS.append(row)
    if kind == "ongoing": restarted(b + "wp")
    else: open_item("Text conversation"); wait(box, 20, "composer")
    send("Write the report " + first); wait(lambda: sum(e["ev"] == "piece" for e in events(first)) > 1, 30, "first words", .05)
    t0 = time.time()
    for q in (q1, q2): qax("text", pairs.text(q)); time.sleep(gap); key(RETURN)
    row["typed_in"] = round(time.time() - t0, 2); time.sleep(.8)
    end = time.time() + 3
    while len(queue(b)) < 2 and time.time() < end: time.sleep(.2)
    u = ui(); row.update(queue=queue(b), screen=u["queue"], box=u["box"], early=early(first)); row["ended"] = any(e["ev"] == "completed" for e in events(first))
    r = row["result"] = pairs.judge(q1, q2, row["queue"], u["box"], row["early"]); snap("%s-%s" % (b, r))
    if row["ended"] or r == pairs.STEERED:
        row["result"] = "GAP"; row["why"] = "steered" if r == pairs.STEERED else "the first answer had ended"
        for _ in range(3): key(ESC); time.sleep(1)
        fill("", clear=True); return row
    if r == pairs.OK and u["queue"] != row["queue"]: row["problems"].append("the screen shows another queue: %s" % u["queue"])
    if r == pairs.LATE: key(RETURN); time.sleep(1); row["queue_after_second_enter"] = queue(b)
    try: answered(q2, 60)
    except AssertionError as e: row["problems"].append(str(e))
    time.sleep(1.5); conv = [r_[0] for r_ in db("select distinct conversation_id from messages where content like ?", "%" + first + "%")]; row["conversations"] = len(conv)
    said = [x["content"] for x in history(conv[0]) if x["role"] == "user"] if conv else []; at = next((i for i, x in enumerate(said) if first in x), len(said))
    row["history"] = said[at + 1:]; row["prompts"] = [(e["token"], e.get("text", "")[-120:]) for e in events() if e["ev"] == "prompt" and b in e.get("text", "")]
    row["delivery"] = pairs.delivery(first, (q1, q2), row["history"], [e for e in events() if e["ev"] == "prompt" and first not in e.get("tokens", [])]); u = ui()
    row["left"] = dict(queue=queue(b), box=u["box"])
    if len(conv) != 1: row["delivery"].append("conversations: %d" % len(conv))
    if row["left"]["queue"] or u["box"]: row["delivery"].append("left over: %s" % row["left"])
    if u["box"]: fill("", clear=True)
    return row


def run(cli):
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); warm = "qa3848%swarmp" % cli[1]; send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); snap(cli + "-warm-up")
    for group, kind, want in PLAN:
        gaps = (0, .05, .1) if group.startswith("sweep") else (.15,); done = tries = 0
        while done < int(want) and tries < int(want) + 6:
            tries += 1
            try: row = one(cli, group, kind, gaps[tries % len(gaps)])
            except Exception as e:
                traceback.print_exc(); row = ROWS[-1]; row.update(result="GAP", why="driver: %s" % e); snap("error")
                if not pid(): check("the app is still running", False); start("start after an error"); wait(box, 60, "composer")
                for _ in range(3): key(ESC); time.sleep(1)
                try: fill("", clear=True)
                except Exception as x: log(x)
            done += row["result"] != "GAP"; log("ROW", row["result"], json.dumps(row, ensure_ascii=False)); json.dump(ROWS, open(m.O + "/rows.json", "w"), indent=1, ensure_ascii=False)
        check("%s: %s setups with a running answer" % (group, want), done >= int(want), done)
    log("SUMMARY", "main" if CONTROL else "head", cli, json.dumps(pairs.summary(ROWS)))
    good = [r for r in ROWS if r["result"] != "GAP"]; bad = [r["id"] for r in good if r["result"] not in (pairs.OK, pairs.LATE)]; late = [r["id"] for r in good if r["result"] == pairs.LATE]; wrong = {r["id"]: r["delivery"] + r["problems"] for r in good if r.get("delivery") or r["problems"]}
    info("Enter during the save, the text waits whole in the composer", late)
    if CONTROL: info("main: setups with the defect", bad); info("main: wrong delivery", wrong)
    else: check("each queued message holds only its own text", not bad, bad); check("the two messages are delivered once each, in order", not wrong, wrong)
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (m.O, cli)); m.alive(cli); quit_()


m.main(run)
