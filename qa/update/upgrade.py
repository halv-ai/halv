"""A profile made by 1.12.1 through its screens, opened by the release head in the same install place."""
from common import *
import cases

F, R, T = "QA421-FIRST", "QA421-RETRY", "QA421-TAIL"


def upgrade():
    install("old"); a = App("upgrade").fresh(); first_open(a)
    v = a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"); check("the profile is made by 1.12.1", v == "1.12.1", v)
    project_by_app(a)
    a.click("//*[@data-launcher-item='text']"); a.until(lambda: a.find(BOX), 20, "composer"); time.sleep(1)
    a.keys(BOX, "QA421-HELLO keep this history" + ENTER)
    a.until(lambda: a.db("select 1 from messages where role='assistant'"), 40, "answer"); time.sleep(3); a.shot("history")
    # A second conversation: its first message fails while another one waits.
    a.ctl(delay=8, fail=True)
    a.click("//button[@aria-label='New tab']"); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'Text conversation')]"); time.sleep(3)
    a.keys(BOX, F + ENTER); a.until(lambda: F in a.log(), 40, "FIRST at the CLI"); time.sleep(1); a.keys(BOX, T + ENTER); time.sleep(1); a.shot("tail-queued")
    a.until(lambda: "fail #" in a.log() and a.js("return !document.querySelector('button[aria-label=\"Stop response\"]')"), 40, "failure"); time.sleep(3)
    # 1.12.1 puts the failed text back in the composer. Replace it, so that each message has its own text.
    say("composer after the failure", cases.ui(a)["box"]); a.js("const b=document.querySelector('textarea[aria-label=\"Message\"]');b.focus();b.select()"); a.keys(BOX, R); time.sleep(3)
    check("the composer holds only RETRY", cases.ui(a)["box"] == R, cases.ui(a)["box"]); a.shot("held-old"); a.dump("held-old")
    ui0 = cases.ui(a); r0 = rows(a); say("OLD ui", json.dumps(ui0)); say("OLD rows", json.dumps(r0))
    schema0 = {t: [c[1] for c in a.db("pragma table_info(%s)" % t)] for (t,) in a.db("select name from sqlite_master where type='table'")}
    check("1.12.1 leaves a held queue to carry over", bool(r0["held_queues"]), r0["held_queues"])
    check("1.12.1 quits by itself", a.quit()); sweep()
    r1 = rows(a); say("rows after the quit", json.dumps(r1)); old = cases.cli_pids(a); a.ctl(delay=None, fail=None)
    install("head"); a.start(); a.until(lambda: a.find(BOX), 60, "composer"); time.sleep(10); a.shot("opened-new"); a.dump("opened-new")
    v = a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"); check("the same profile opens in 1.13.0", v == "1.13.0", v)
    r2 = rows(a); schema1 = {t: [c[1] for c in a.db("pragma table_info(%s)" % t)] for (t,) in a.db("select name from sqlite_master where type='table'")}
    say("SCHEMA new tables", sorted(set(schema1) - set(schema0)), "new columns", {t: sorted(set(schema1[t]) - set(schema0[t])) for t in schema0 if t in schema1 and set(schema1[t]) != set(schema0[t])})
    for k in r1: check("update keeps %s as they were" % k, r2[k] == r1[k], {"before": r1[k], "after": r2[k]} if r2[k] != r1[k] else r2[k])
    check("the update removes no table", set(schema0) <= set(schema1), sorted(set(schema0) - set(schema1)))
    check("integrity_check and foreign keys", a.db("pragma integrity_check") == [("ok",)] and a.db("pragma foreign_key_check") == [], a.db("pragma integrity_check"))
    check("no automatic send after the update", cases.prompts(a, old) == [], cases.prompts(a, old))
    u = cases.ui(a); check("1.13.0 shows the same queue and draft", (u["queue"], u["box"]) == (ui0["queue"], ui0["box"]), {"old": ui0, "new": u})
    check("1.13.0 shows the project", "alpha" in a.text())
    tab(a, "QA421-HELLO"); a.shot("history-new"); t = a.text()
    check("1.13.0 shows the old message and its answer", "QA421-HELLO keep this history" in t and "QA fixture answer #1" in t)
    a.click("//*[@data-workspace-tab-key='conversation:%s']" % r1["held_queues"][0][0]); time.sleep(3)
    q = u["queue"]; want = [F, u["box"]] + q[1:] if q and q[0] == F else q + [u["box"]]  # A restored queue is older than the new text (#433).
    a.keys(BOX, ENTER)
    cid = r1["held_queues"][0][0]; state = lambda: a.db("select 1 from held_queues where conversation_id=?", cid)
    try: a.until(lambda: len(prompts421(a, old)) >= len(want) and not state(), 60, "queue drained")
    except AssertionError as e: say(e)
    time.sleep(5); a.shot("drained"); check("Retry in 1.13.0 sends the old queue once and in order", prompts421(a, old) == want, {"got": prompts421(a, old), "want": want})
    h = [x[0] for x in a.db("select content from messages where role='user' and conversation_id=? order by rowid", cid)]; say("history", h)
    check("the queue is empty and each message is in the history once", not state() and all(h.count(x) == 1 for x in (F, R, T)), h)
    before = rows(a); a.quit(); sweep(); a.start(); time.sleep(12); a.shot("reopened-new"); check("a second start of 1.13.0 changes nothing", rows(a) == before, "")
    a.quit()


def prompts421(a, skip):
    out = []
    for l in a.log().splitlines():
        m = re.match(r'\S+ pid=(\d+) prompt #\d+ \[[^]]*\] (.*)$', l)
        if m and int(m[1]) not in skip: out.append(re.findall(r"QA421-[A-Z0-9]+", json.loads(m[2]))[-1])
    return out


run(upgrade); finish()
