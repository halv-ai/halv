"""Forces a render error of the app after "Run in a new worktree" with new text, then presses Retry.

The app is the v1.13.0 tag. The error is forced from the page: a state update of the root component throws while it renders."""
import json, os, shutil, subprocess, sys, time, traceback
import lib, early_stop as es, refused_send as rs
from lib import KEY, OUT, install, say, sweep
from early_stop import CLI, RETURN, ROWS, guard, ongoing, tok, x11, x11_focus

ROUNDS = int(os.environ.get("QA_ROUNDS", "3"))
FORCE = """
const root=document.getElementById('root'),k=Object.keys(root).find(k=>k.startsWith('__reactContainer$'));
let host=root[k];while(host.return)host=host.return;host=host.stateNode.current;
const find=(f,ok)=>{for(;f;f=f.sibling){if(ok(f))return f;const c=find(f.child,ok);if(c)return c}return null};
const edge=find(host.child,f=>f.stateNode&&typeof f.stateNode.retry==='function'&&'failed' in (f.stateNode.state??{}));
if(!edge)return 'no boundary';
const app=find(edge.child,f=>typeof f.type==='function');
for(let s=app?.memoizedState;s;s=s.next){const u=s.queue;
 if(!u||typeof u.dispatch!=='function'||typeof u.lastRenderedReducer!=='function')continue;
 let plain=false;try{plain=u.lastRenderedReducer(1,x=>x+1)===2}catch{}
 if(plain){u.dispatch(()=>{throw new Error('qa forced render error')});return 'forced'}}
return 'no state'
"""
# When the error comes: seconds after the click, or None for 5 s after the end of the answer, as on macOS.
MOMENTS = (("after the answer", None), ("during the answer", 1.0), ("right after the click", 0.0))


def forced(h, kind, name, delay):
    a = h.a; s = tok("w", "s"); n = tok("n", "p"); text = "write the report " + s; late = "later " + n
    row = {"case": "forced error, %s, %s" % (kind, name), "token": s, "problems": []}; bad = row["problems"].append
    ongoing(h); h.fill(text); time.sleep(.6); rs.refuse(a, s, say=rs.BUSY); x11_focus(h); x11.key(RETURN)
    a.until(lambda: rs.error(h, "workspace"), 15, "refusal of the busy workspace"); time.sleep(3); first = rs.conv(a, s); rs.allow(a)
    h.fill(late, clear=True); time.sleep(1.5); assert h.ui()["box"] == late, h.ui()
    b = [e for e in a.find("//button[@data-message-action='run-in-new-worktree']") if h.js("return q.shown(arguments[0])", {KEY: e})]
    assert b, "no button Run in a new worktree"; a.at(b[0])
    if delay is None: a.until(lambda: h.events(s, "completed"), 90, "answer in the new worktree"); time.sleep(5)
    else: time.sleep(delay)
    row["completed_before_error"] = bool(h.events(s, "completed")); row["prompt_before_error"] = len(h.events(s, "prompt"))
    row["forced"] = a.js(FORCE); assert row["forced"] == "forced", row
    a.until(lambda: "Halv could not open this window" in a.text(), 10, "error screen"); a.shot(s + "-error-screen")
    row["error"] = json.loads(a.js("return document.querySelector('#qa-render-error')?.textContent??'{}'")).get("message")
    row["draft_db_at_error"] = a.db("select count(*) from conversations where draft like ?", "%" + n + "%")[0][0]
    pid = a.pids(); r = a.find("//button[normalize-space()='Retry']"); assert r, "no Retry button"; a.at(r[0])
    try: a.until(lambda: a.js("return !!document.querySelector('.project-tree-root')&&!document.querySelector('#qa-render-error')"), 30, "the app after Retry"); row["retry_opens_the_app"] = True
    except AssertionError as e: row["retry_opens_the_app"] = False; bad("Retry did not open the app: " + str(e)[:160]); a.shot(s + "-retry-failed"); ROWS.append(row); say("ROW", "FAIL", json.dumps(row)); a.kill(); h.start(); return
    time.sleep(5); h.hook(); a.shot(s + "-after-retry"); row["same_process"] = pid == a.pids()
    if "Halv could not open this window" in a.text(): bad("the error screen came back")
    try: a.until(lambda: h.events(s, "completed"), 60, "end of the answer")
    except AssertionError as e: row.setdefault("notes", []).append("the answer did not end: " + str(e)[:120])
    time.sleep(3); row["view_after_retry"] = h.ui(); row["message"] = h.where(s)[0]; row["cli_events"] = [e["ev"] for e in h.events(s) if e["ev"] != "piece"]
    row["answers"] = a.db("select m.role,length(m.content) from messages m where m.conversation_id in (select conversation_id from messages where role='user' and content like ?) order by m.rowid", "%" + s + "%")
    row["opened_first_by"] = rs.show(h, first); time.sleep(1); u = h.ui(); row["first_conversation_shows"] = u["box"]; a.shot(s + "-first-conversation")
    if u["box"] != late: bad("the new text is not in the first conversation: %r" % u["box"])
    w = h.where(n)[0]; row["new_text"] = w
    if w["cli"] or w["history"] or w["draft_db"] != 1: bad("the new text: %s" % w)
    m = row["message"]
    if m["cli"] != 1 or m["history"] != 1: bad("the message: %s" % m)
    h.fill("", clear=True); time.sleep(.8); g = tok("g", "p"); h.fill("go on " + g); time.sleep(.3); x11_focus(h); x11.key(RETURN)
    try: h.answered(g, 45); row["next_send_works"] = True
    except AssertionError as e: bad("next Send after Retry: " + str(e)[:160])
    ROWS.append(row); say("ROW", "FAIL" if row["problems"] else "PASS", json.dumps(row, ensure_ascii=False))


install(lib.DEFAULT); h = None; status = 0
try:
    h = es.profile(); a = h.a; w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None
    h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); time.sleep(2)
    for n in range(ROUNDS):
        for name, delay in MOMENTS: say("=====", "round", n + 1, name); rs.allow(a); guard(h, forced, "ongoing", name, delay)
    ok = a.db("pragma integrity_check") == [("ok",)]; say("PASS" if ok else "FAIL", "integrity_check"); status |= not ok
except Exception:
    status = 1; say("ERROR", traceback.format_exc()); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
sweep(); json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False, default=str)
for r in ROWS: say("  %-4s %-62s %s" % ("GAP" if any(p.startswith("GAP") for p in r["problems"]) else "FAIL" if r["problems"] else "PASS", r["case"], "; ".join(r["problems"] + ["note: " + x for x in r.get("notes", [])])))
sys.exit(1 if status or any(r["problems"] for r in ROWS) else 0)
