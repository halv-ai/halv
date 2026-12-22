"""Regression of the PR 409 QA, cases 1 to 3: the real app, a disposable profile and the fake Claude CLI."""
import json, os, re, shutil, sqlite3, subprocess, sys, threading, time, traceback
import lib
from lib import App, LS, say, OUT

CONTROL = os.environ.get("QA_CONTROL") == "1"
CID = None
F, R, T, N, A = "QA439-FIRST", "QA439-RETRY", "QA439-TAIL", "QA439-NEXT", "QA439-AFTER"
BOX = "//textarea[@aria-label='Message']"
ENTER = "\ue007"; ESC = "\ue00c"
RESULTS = []


def seed(a, queue, draft):
    """With the app closed: a trusted project, a held queue and a composer draft."""
    c = sqlite3.connect(a.db_path)
    c.execute("delete from held_queues")
    c.execute("update projects set root_path=?", (a.home + "/repos/alpha",))
    if queue:
        q = [dict(conversationId=CID, id="00000000-0000-4000-8000-%012d" % i, origin="user", text=t, **({"failedFirstSend": True} if i == 0 else {})) for i, t in enumerate(queue)]
        c.execute("insert into held_queues values(?,?)", (CID, json.dumps(q)))
    c.execute("update conversations set draft=? where id=?", (draft, CID))
    c.commit(); c.close()


def template():
    global CID
    a = App("template").fresh(); a.start(); time.sleep(5)
    for k, v in LS.items(): a.js("localStorage.setItem(arguments[0],arguments[1])", k, v)
    time.sleep(3); a.kill(); a.start(); time.sleep(5)
    a.keys(BOX, R); a.until(lambda: a.db("select 1 from conversations where draft=?", R), 20, "saved draft")
    time.sleep(1.5); a.shot("draft"); a.kill()
    CID = a.db("select id from conversations")[0][0]
    c = sqlite3.connect(a.db_path)
    c.execute("insert into projects(id,name,root_path,created_at,trust_level) values(1,'alpha',?,datetime('now'),'trusted')", (a.home + "/repos/alpha",))
    c.execute("update conversations set project_id=1 where id=?", (CID,))
    c.execute("insert or ignore into workspace_tabs(tab_key,conversation_id,position,created_at,activated_at) values(?,?,0,1,1)", ("conversation:" + CID, CID))
    c.commit(); c.close()
    subprocess.run(["pkill", "-9", "-f", a.home + "/.qa/bin/claude"])
    return a


def make(name, queue, draft, **ctl):
    a = App(name); shutil.rmtree(a.home, ignore_errors=True)
    shutil.copytree("/tmp/h424/template", a.home, symlinks=True, ignore=lambda d, n: [x for x in n if x.endswith((".sock", ".lock"))])
    for rc in (".profile", ".bash_profile", ".bashrc", ".zshenv"):
        with open(a.home + "/" + rc, "w") as f: f.write('export PATH="%s/.qa/bin:$PATH"\n' % a.home)
    open(a.home + "/claude-fixture.log", "w").close()
    seed(a, queue, draft); a.ctl(**ctl)
    return a


def queue(a):
    r = a.db("select queue from held_queues where conversation_id=?", CID)
    return [x["text"] for x in json.loads(r[0][0])] if r else []


def history(a): return [x[0] for x in a.db("select content from messages where role='user' and conversation_id=? order by rowid", CID)]
def draft(a):
    r = a.db("select draft from conversations where id=?", CID)
    return r[0][0] if r else None
def state(a): return {"history": history(a), "queue": queue(a), "draft": draft(a)}


def ui(a):
    return a.js("""return {queue:[...document.querySelectorAll('button[aria-label="Remove queued message"]')].map(b=>b.parentElement.querySelector('span.truncate').textContent),
      box:document.querySelector('textarea[aria-label="Message"]')?.value??null,
      note:document.querySelector('button[aria-label="Remove queued message"]')?.parentElement.parentElement.parentElement.lastElementChild.textContent??null,
      running:!!document.querySelector('button[aria-label="Stop response"]')}""")


HELD_NOTES = ("The first message did not send. The queue waits until you send again.", "The queue waits until you send again.")


def prompts(a, skip=()):
    """What each CLI process read, in order: (pid, last QA token of the prompt)."""
    out = []
    for l in a.log().splitlines():
        m = re.match(r'\S+ pid=(\d+) prompt #\d+ \[[^]]*\] (.*)$', l)
        if m and int(m[1]) not in skip:
            t = re.findall(r"QA439-[A-Z0-9]+", json.loads(m[2])); out.append(t[-1] if t else m[2][:80])
    return out


def cli_pids(a): return {int(x) for x in re.findall(r"pid=(\d+) ", a.log())}


def check(name, ok, detail):
    RESULTS.append((name, bool(ok))); say("PASS" if ok else "FAIL", name, json.dumps(detail, ensure_ascii=False)); return ok


def order_ok(st, want):
    """Each message once in history, queue and draft together. History and queue keep the order."""
    seq = st["history"] + st["queue"]; allm = seq + ([st["draft"]] if st["draft"] else [])
    return sorted(allm) == sorted(want) and [x for x in want if x in seq] == seq


def ready(a):
    a.until(lambda: a.find(BOX), 60, "composer"); time.sleep(3)


def send(a, text=""): a.keys(BOX, text + ENTER)


def reopen(a, name, want, before):
    """Open the same profile again. Nothing may go out until the user sends."""
    old = cli_pids(a); a.ctl(startup=None, delay=None, hold=None)
    a.start(); ready(a); time.sleep(9)
    st, u = state(a), ui(a); a.shot("reopened"); a.dump("reopened")
    check(name + ": nothing lost or doubled, in order", order_ok(st, want), st)
    check(name + ": the reopened app shows the same queue and draft", u["queue"] == st["queue"] and u["box"] == st["draft"], u)
    if st["queue"]: check(name + ": the queue is held, with the correct note", u["note"] == HELD_NOTES[1 if st["history"] else 0], u["note"])
    check(name + ": no automatic send", prompts(a, old) == [] and not u["running"] and st["history"] == before["history"], {"new prompts": prompts(a, old), "before": before})
    check(name + ": integrity_check", a.db("pragma integrity_check") == [("ok",)], a.db("pragma integrity_check"))
    return old


def drain(a, name, old, want_cli, want_hist):
    """After the new Send, wait until the CLI is idle and compare both lists."""
    try: a.until(lambda: len(prompts(a, old)) >= len(want_cli) and not queue(a) and not ui(a)["running"], 60, "queue drained")
    except AssertionError as e: say(e)
    time.sleep(5); st = state(a); a.shot("drained")
    check(name + ": new Send, each message reaches the CLI once and in order", prompts(a, old) == want_cli, prompts(a, old))
    check(name + ": history after the new Send", st == {"history": want_hist, "queue": [], "draft": ""}, st)


def after_send(a, name, old, st):
    if st["draft"]:
        q = st["queue"]; d = st["draft"]; send(a)
        i = 1 if q and q[0] == F else 0; cli = q[:i] + [d] + q[i:]
    else:
        q = st["queue"]; send(a, A)
        i = 1 if q and q[0] == F else 0; cli = q[:i] + [A] + q[i:]
    drain(a, name, old, cli, st["history"] + cli)


def lock(a):
    c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None); c.execute("begin immediate"); return c


# --- Case 1
def case1():
    n = "1 kill during the CLI start"
    a = make("case1", [F, T], R, startup=120); a.start(); ready(a)
    a.shot("held"); u = ui(a); check(n + ": held before the send", u["queue"] == [F, T] and u["box"] == R and u["note"] == HELD_NOTES[0], u)
    check(n + ": nothing sent on open", prompts(a) == [] and history(a) == [], state(a))
    send(a); a.until(lambda: "startup delay" in a.log(), 40, "CLI start"); time.sleep(4)
    a.shot("retry-sent"); live = state(a); u = ui(a)
    say("STATE before SIGKILL", json.dumps(live), json.dumps(u), "prompts", prompts(a))
    check(n + ": the CLI did not accept a prompt before SIGKILL", prompts(a) == [], a.log().splitlines()[-3:])
    a.kill(); st = state(a); say("STATE after SIGKILL", json.dumps(st))
    old = reopen(a, n, [F, R, T], st)
    if not CONTROL: after_send(a, n, old, state(a))
    a.kill()


def case1_sweep():
    """SIGKILL at other moments of the same Send."""
    def point(label, killer, resend=False):
        n = "1 kill " + label; a = make("sweep-" + re.sub(r"\W+", "-", label), [F, T], R, startup=120); a.start(); ready(a)
        c = killer(a); st = state(a)
        if c: c.close()
        say("STATE after SIGKILL", label, json.dumps(st))
        old = reopen(a, n, [F, R, T], st)
        if resend: after_send(a, n, old, state(a))
        a.kill(); subprocess.run(["pkill", "-9", "-f", a.home + "/.qa/bin/claude"])

    def locked(a):
        c = lock(a); send(a); time.sleep(1.2); a.kill(); c.execute("rollback"); return c

    def after(ms):
        def k(a):
            t = threading.Thread(target=lambda: send_quiet(a)); t0 = time.time(); t.start(); time.sleep(ms / 1000)
            for p in a.pids(): os.kill(p, 9)
            say("killed at +%d ms" % ((time.time() - t0) * 1000)); t.join(20); a.end()
        return k

    def moved(a):
        c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None); p = a.pids(); t = threading.Thread(target=lambda: send_quiet(a)); t.start(); end = time.time() + 20
        while time.time() < end:
            r = c.execute("select queue from held_queues").fetchone()
            if r and R in r[0]: break
        for x in p: os.kill(x, 9)
        c.close(); t.join(20); a.end()

    point("before the draft moves (locked database)", locked, True)
    point("when the queue first has RETRY", moved, True)
    for ms in (40, 80, 120, 180, 260, 400, 700): point("%d ms after Enter" % ms, after(ms))


def send_quiet(a):
    try: send(a)
    except Exception as e: say("send ended:", type(e).__name__)


# --- Case 2
def case2(accepted):
    n = "2 NEXT, kill %s FIRST is accepted" % ("after" if accepted else "before")
    a = make("case2-" + ("after" if accepted else "before"), [F, T], R, **({"hold": 120} if accepted else {"startup": 120}))
    a.start(); ready(a); send(a)
    a.until(lambda: ("holding" if accepted else "startup delay") in a.log(), 40, "FIRST pending"); time.sleep(2)
    send(a, N)
    if not CONTROL: a.until(lambda: N in queue(a), 15, "NEXT in SQLite")
    time.sleep(2); a.shot("next-queued"); say("STATE before SIGKILL", json.dumps(state(a)), json.dumps(ui(a)), "prompts", prompts(a))
    check(n + ": the CLI state is the intended one", prompts(a) == ([F] if accepted else []), prompts(a))
    a.kill(); st = state(a); say("STATE after SIGKILL", json.dumps(st))
    old = reopen(a, n, [F, R, T, N], st)
    st = state(a); check(n + ": NEXT once in the queue, empty draft", st["queue"].count(N) == 1 and st["draft"] == "", st)
    if not CONTROL: after_send(a, n, old, st)
    a.kill()


def case2_moment():
    n = "2 NEXT, kill when the queue first has NEXT"
    a = make("case2-moment", [F, T], R, startup=120); a.start(); ready(a); send(a)
    a.until(lambda: "startup delay" in a.log(), 40, "FIRST pending"); time.sleep(2); a.keys(BOX, N); time.sleep(1.5)
    say("NEXT typed", json.dumps(state(a))); c = sqlite3.connect(a.db_path, timeout=20); p = a.pids()
    t = threading.Thread(target=lambda: send_quiet(a)); t.start(); end = time.time() + 20
    while time.time() < end:
        r = c.execute("select queue from held_queues").fetchone()
        if r and N in r[0]: break
    for x in p: os.kill(x, 9)
    c.close(); t.join(20); a.end(); st = state(a); say("STATE after SIGKILL", json.dumps(st))
    old = reopen(a, n, [F, R, T, N], st); after_send(a, n, old, state(a)); a.kill()


def probe_plain():
    """Information only: NEXT behind a first send that is not a Retry."""
    a = make("plain", [], F, startup=120); a.start(); ready(a); send(a)
    a.until(lambda: "startup delay" in a.log(), 40, "FIRST pending"); time.sleep(2); send(a, N); time.sleep(3)
    say("INFO plain queue before SIGKILL", json.dumps(state(a)), json.dumps(ui(a))); a.shot("plain-queued"); a.kill()
    say("INFO plain queue after SIGKILL", json.dumps(state(a))); a.ctl(startup=None); a.start(); ready(a)
    say("INFO plain queue reopened", json.dumps(state(a)), json.dumps(ui(a))); a.shot("plain-reopened"); a.kill()


# --- Case 3
def quiet_restart(a, name, want):
    old = cli_pids(a); a.kill(); a.ctl(startup=None, delay=None, hold=None); a.start(); ready(a); time.sleep(8)
    st, u = state(a), ui(a); a.shot("restarted")
    check(name + ": the same state after a restart, no send", st == want and prompts(a, old) == [], {"state": st, "ui": u, "prompts": prompts(a, old)})
    a.kill()


def case3_order():
    n = "3 no crash, Retry and NEXT"
    a = make("case3-order", [F, T], R, delay=6); a.start(); ready(a); send(a)
    a.until(lambda: prompts(a) == [F], 40, "FIRST at the CLI"); send(a, N)
    a.until(lambda: N in queue(a), 15, "NEXT in SQLite"); a.shot("running"); say(json.dumps(state(a)), json.dumps(ui(a)))
    drain(a, n, set(), [F, R, T, N], [F, R, T, N]); quiet_restart(a, n, {"history": [F, R, T, N], "queue": [], "draft": ""})


def case3_plain():
    n = "3 no crash, plain queue"
    a = make("case3-plain", [], "QA439-A1", delay=5); a.start(); ready(a); send(a)
    a.until(lambda: prompts(a) == ["QA439-A1"], 40, "A1 at the CLI"); send(a, "QA439-B2"); time.sleep(1); send(a, "QA439-C3"); time.sleep(1); a.shot("running")
    w = ["QA439-A1", "QA439-B2", "QA439-C3"]; drain(a, n, set(), w, w); quiet_restart(a, n, {"history": w, "queue": [], "draft": ""})


def case3_remove():
    n = "3 remove TAIL while FIRST waits"
    a = make("case3-remove", [F, T], R, startup=25); a.start(); ready(a); send(a)
    a.until(lambda: "startup delay" in a.log(), 40, "FIRST pending"); time.sleep(2)
    a.click("(//button[@aria-label='Remove queued message'])[2]"); time.sleep(2); a.shot("tail-removed")
    st, u = state(a), ui(a); check(n + ": TAIL leaves the screen and SQLite", u["queue"] == [R] and st["queue"] == [R], {"state": st, "ui": u})
    a.ctl(startup=None); drain(a, n, set(), [F, R], [F, R]); quiet_restart(a, n, {"history": [F, R], "queue": [], "draft": ""})


def case3_stop():
    n = "3 stop FIRST while it waits"
    a = make("case3-stop", [F, T], R, startup=25); a.start(); ready(a); send(a)
    a.until(lambda: "startup delay" in a.log(), 40, "FIRST pending"); time.sleep(2)
    a.ctl(startup=None); a.click("//button[@aria-label='Stop response']"); time.sleep(2); a.shot("stopped"); say("after Stop", json.dumps(state(a)), json.dumps(ui(a)))
    try: a.until(lambda: not queue(a) and not ui(a)["running"], 60, "idle after Stop")
    except AssertionError as e: say(e)
    time.sleep(5); st, u = state(a), ui(a); p = prompts(a); a.shot("after-stop")
    al = st["history"] + st["queue"] + ([st["draft"]] if st["draft"] else [])
    check(n + ": no message is doubled or lost", all(al.count(x) == 1 for x in (F, R, T)) and all(p.count(x) <= 1 for x in (F, R, T)), {"state": st, "ui": u, "prompts": p})
    quiet_restart(a, n, st)


def case3_delete():
    n = "3 delete the conversation while FIRST waits"
    a = make("case3-delete", [F, T], R, startup=25); a.start(); ready(a); send(a)
    a.until(lambda: "startup delay" in a.log(), 40, "FIRST pending"); time.sleep(2); a.shot("before-delete")
    send(a, "/delete"); time.sleep(1.5); a.shot("confirm")
    a.click("//*[@role='dialog' or @role='alertdialog']//button[@type='submit' or normalize-space()='OK' or normalize-space()='Confirm' or normalize-space()='Delete']"); time.sleep(3)
    old = cli_pids(a); time.sleep(27); a.shot("deleted")
    left = lambda: {t: a.db("select count(*) from " + t)[0][0] for t in ("conversations", "messages", "held_queues", "held_queue_receipts")}
    check(n + ": no row comes back", all(v == 0 for v in left().values()), left())
    check(n + ": no queued message reaches the CLI", not set(prompts(a)) & {R, T}, a.log().splitlines()[-6:])
    a.kill(); a.ctl(startup=None); a.start()
    # No conversation is left, so the app opens the project launcher, which has no composer.
    a.until(lambda: a.js("return document.body.innerText.includes('Text conversation')"), 60, "launcher"); time.sleep(8); a.shot("restarted"); u = ui(a)
    check(n + ": no message after a restart", all(v == 0 for v in left().values()) and u["queue"] == [] and not u["box"] and prompts(a, old) == [], {"rows": left(), "ui": u})
    a.kill()


def run(fn, *args):
    label = fn.__name__ + (str(args) if args else "")
    say("=====", label)
    try: fn(*args)
    except Exception:
        say("ERROR", label, traceback.format_exc()); RESULTS.append((label + " did not finish", False))
    finally:
        subprocess.run(["pkill", "-9", "-x", "halv"]); subprocess.run(["pkill", "-9", "WebKitWebDriver"]); subprocess.run(["pkill", "-9", "-f", "/.qa/bin/claude"]); time.sleep(1)


def main():
    template()
    plan = [(case1,), (case2, False), (probe_plain,)] if CONTROL else [(case1,), (case2, False), (case2, True), (case2_moment,), (case3_order,), (case3_plain,), (case3_remove,), (case3_stop,), (case3_delete,), (probe_plain,), (case1_sweep,)]
    for p in plan: run(*p)
    finish()


def finish():
    for d in os.listdir("/tmp/h424"):
        p = "/tmp/h424/%s/claude-fixture.log" % d
        if os.path.exists(p): shutil.copy(p, os.path.join(OUT, d, "claude-fixture.log"))
    say("SUMMARY", sum(ok for _, ok in RESULTS), "of", len(RESULTS), "checks passed", "(control build)" if CONTROL else "")
    for n, ok in RESULTS:
        if not ok: say("  FAILED:", n)
    sys.exit(0 if CONTROL or all(ok for _, ok in RESULTS) else 1)


if __name__ == "__main__": main()
