#!/usr/bin/env python3
"""switch.py <out> <Halv.app>: PR #488 on macOS. Two queued messages, then a click on the tab of another conversation right after Enter."""
import json, os, re, shutil, sys, time, traceback
import stop as m
from stop import H, RETURN, ESC, answered, box, check, db, dismiss, events, fill, history, key, log, names, onboard, open_item, press, profile, qax, quit_, seed_conversation, send, snap, start, tree, ui, wait
sys.path.insert(0, os.path.dirname(m.Q) + "/qa")
import pairs, switched
ROWS = []


def row_of(tok):
    """The row of a conversation in the sidebar. The window shows only four tabs."""
    return next(r for r in tree() if r["cls"] == "project-tree-item" and any(tok in x for x in names(r)))
def view(tok): r = row_of(tok); qax("click", r["x"] + r["w"] * .5, r["y"] + r["h"] / 2); time.sleep(2)


def one(cli, n, kind):
    b = "qa3848%sx%02d" % (cli[1], n); first, q1, q2, w = b + "am", b + "bp", b + "cp", b + "wp"; other = "text of B " + b; row = dict(id=b, kind=kind, problems=[]); ROWS.append(row)
    seed_conversation(w); cb = db("select conversation_id from messages where content like ?", "%" + w + "%")[0][0]; fill(other); time.sleep(1.5)
    if kind == "ongoing":
        seed_conversation(b + "vp"); quit_(); start("start again"); wait(lambda: box() or (press("AXButton", "I.ll start with my own question", 2) and None), 60, "composer"); time.sleep(4)
    else: open_item("Text conversation"); wait(box, 20, "composer")
    send("Write the report " + first); wait(lambda: sum(e["ev"] == "piece" for e in events(first)) > 1, 30, "first words", .05); ca = db("select conversation_id from messages where content like ?", "%" + first + "%")[0][0]; assert ca != cb
    p = row_of(w); x, y = p["x"] + p["w"] * .5, p["y"] + p["h"] / 2
    for q in (q1, q2): qax("text", pairs.text(q)); time.sleep(.15); qax("key", RETURN, ""); time.sleep(.3) if q == q1 else None
    qax("click", x, y); time.sleep(2.5)
    u = ui(); queues = {c: [z["text"] for z in json.loads(q)] for c, q in db("select conversation_id,queue from held_queues")}; drafts = dict(db("select id,draft from conversations")); ended = any(e["ev"] == "completed" for e in events(first))
    row.update(queue=queues.get(ca), draft_A=drafts.get(ca), box_B=u["box"], draft_B=drafts.get(cb)); row["result"], row["problems"] = switched.judge(ca, cb, q1, q2, other, queues, drafts, u["box"], u["queue"]); snap(b + "-view-B")
    if ended: row.update(result="GAP", why="the first answer had ended"); return row
    if row["result"] == pairs.LATE: view(b + "vp" if kind == "ongoing" else first); key(RETURN)
    answered(q2, 60); time.sleep(1.5); said = [z["content"] for z in history(ca) if z["role"] == "user"]; at = next(i for i, z in enumerate(said) if first in z); row["history"] = said[at + 1:]
    row["problems"] += pairs.delivery(first, (q1, q2), row["history"], [e for e in events() if e["ev"] == "prompt" and first not in e.get("tokens", [])])
    if row["result"] == pairs.LATE: view(w)
    u = ui(); snap(b + "-B-at-the-end")
    if u["box"] != other: row["problems"].append("B at the end: %r" % u["box"])
    fill("", clear=True); time.sleep(1); return row


def run(cli):
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); warm = "qa3848%swarmp" % cli[1]; send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); n = 0
    for kind in ("new", "ongoing", "new", "ongoing"):
        for again in range(2):
            n += 1
            try: row = one(cli, n, kind)
            except Exception as e:
                traceback.print_exc(); row = ROWS[-1]; row.update(result="GAP", why="driver: %s" % e); snap("error")
                for _ in range(3): key(ESC); time.sleep(1)
            log("ROW", row["result"], json.dumps(row, ensure_ascii=False)); json.dump(ROWS, open(m.O + "/rows.json", "w"), indent=1, ensure_ascii=False)
            if row["result"] != "GAP": break
    good = [r for r in ROWS if r["result"] != "GAP"]; bad = {r["id"]: r["problems"] for r in good if r["problems"]}; log("SUMMARY switch", cli, len(good), "good rows,", len(bad), "with a problem,", len(ROWS) - len(good), "GAP")
    check("4 changes of conversation", len(good) >= 4, len(good)); check("B is intact, A keeps both texts, each delivered once in order", not bad, bad)
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (m.O, cli)); m.alive(cli); quit_()


m.main(run)
