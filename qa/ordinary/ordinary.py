"""PR for ordinary queues: SIGKILL, Quit, reopen, remove, edit, Stop and delete in the real app."""
import json, re, subprocess, time
import cases as c
from cases import F, N, A, BOX, ENTER, CONTROL, RESULTS, check, draft, drain, history, make, prompts, queue, ready, reopen, run, send, state, ui
from lib import say

L = "QA424-LAST"


def quit_app(a):
    """Click "Quit Halv" of the tray menu over D-Bus. It calls app.exit(0), as Cmd+Q does on macOS."""
    gd = lambda *x: subprocess.run(["gdbus", *x], capture_output=True, text=True).stdout
    names = re.findall(r"'(:[^']+)'", gd("call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.ListNames"))
    old = a.pids()
    for name in names:
        tree = gd("introspect", "--session", "--dest", name, "--object-path", "/", "--recurse", "--only-properties")
        for path in re.findall(r"node (/\S+)", tree):
            if not path.endswith("/Menu"): continue
            layout = gd("call", "--session", "--dest", name, "--object-path", path, "--method", "com.canonical.dbusmenu.GetLayout", "--", "0", "-1", "['label']")
            m = re.search(r"\((?:int32 )?(\d+), \{'label': <'Quit Halv'>", layout)
            if not m: say("menu without Quit", path, layout[:600]); continue
            gd("call", "--session", "--dest", name, "--object-path", path, "--method", "com.canonical.dbusmenu.Event", "--", m[1], "clicked", "<''>", "0")
            end = time.time() + 20
            while a.pids() and time.time() < end: time.sleep(.1)
            say("Quit from the tray menu, before", old, "after", a.pids())
            assert not a.pids(), "the app did not quit"
            a.end(); return
    raise AssertionError("no tray menu found: %s" % names)


def running(name, accepted=True, extra=(L,)):
    """FIRST runs. NEXT, and then the extra messages, wait in the ordinary queue."""
    a = make(name, [], F, **({"hold": 120} if accepted else {"startup": 120})); a.start(); ready(a); send(a)
    a.until(lambda: ("holding" if accepted else "startup delay") in a.log(), 40, "FIRST pending"); time.sleep(2)
    for m in (N, *extra): send(a, m); time.sleep(1.5)
    a.shot("queued"); return a


def restart(how, accepted):
    n = "%s, FIRST %s" % (how, "accepted" if accepted else "not accepted yet")
    a = running("restart-%s-%s" % (how, accepted), accepted)
    st, u = state(a), ui(a)
    check(n + ": both messages are in SQLite, the draft is empty", st == {"history": [F], "queue": [N, L], "draft": ""} and u["queue"] == [N, L], {"state": st, "ui": u})
    a.kill() if how == "SIGKILL" else quit_app(a)
    subprocess.run(["pkill", "-9", "-f", a.home + "/.qa/bin/claude"])
    st = state(a); say("STATE after", how, json.dumps(st))
    old = reopen(a, n, [F, N, L], st)
    if not CONTROL:
        send(a, A); drain(a, n, old, [N, L, A], [F, N, L, A])
        a.kill(); a.start(); ready(a); time.sleep(6); st = state(a); a.shot("last-open")
        check(n + ": nothing comes back later", st == {"history": [F, N, L, A], "queue": [], "draft": ""} and prompts(a, old) == [N, L, A], st)
    a.kill()


def remove():
    n = "remove NEXT"; a = running("remove")
    a.click("(//button[@aria-label='Remove queued message'])[1]"); time.sleep(2); st, u = state(a), ui(a)
    check(n + ": it leaves the screen and SQLite", st["queue"] == [L] == u["queue"], {"state": st, "ui": u})
    a.click("//button[@aria-label='Remove queued message']"); time.sleep(2)
    check(n + ": the last removal deletes the row", a.db("select count(*) from held_queues") == [(0,)], state(a))
    old = c.cli_pids(a); a.kill(); a.ctl(hold=None); a.start(); ready(a); time.sleep(8); st = state(a); a.shot("reopened")
    check(n + ": it stays removed after SIGKILL", st == {"history": [F], "queue": [], "draft": ""} and prompts(a, old) == [], st); a.kill()


def edit():
    n = "edit NEXT"; a = running("edit")
    a.click("(//button[@aria-label='Edit queued message'])[1]"); time.sleep(2); st, u = state(a), ui(a); a.shot("editing")
    check(n + ": it moves from the queue to the draft", st == {"history": [F], "queue": [L], "draft": N} and u["box"] == N and u["queue"] == [L], {"state": st, "ui": u})
    a.keys(BOX, "-EDITED" + ENTER); time.sleep(2); st = state(a)
    check(n + ": the edited message goes to the end, once", st == {"history": [F], "queue": [L, N + "-EDITED"], "draft": ""}, st)
    a.kill(); reopen(a, n, [F, L, N + "-EDITED"], {"history": [F]}); a.kill()


def stop():
    n = "Stop FIRST"; a = running("stop"); a.ctl(hold=None)
    a.click("//button[@aria-label='Stop response']")
    try: a.until(lambda: len(prompts(a)) >= 3 and not ui(a)["running"], 60, "idle after Stop")
    except AssertionError as e: say(e)
    time.sleep(4); st = state(a); a.shot("after-stop")
    check(n + ": the queue goes out once and in order", prompts(a) == [F, N, L] and st == {"history": [F, N, L], "queue": [], "draft": ""}, {"state": st, "prompts": prompts(a)})
    check(n + ": no row is left", a.db("select count(*) from held_queues") == [(0,)], st); a.kill()


def delete():
    n = "delete the conversation"; a = running("delete"); send(a, "/delete"); time.sleep(1.5); a.shot("confirm")
    a.click("//*[@role='dialog' or @role='alertdialog']//button[@type='submit' or normalize-space()='OK' or normalize-space()='Confirm' or normalize-space()='Delete']"); time.sleep(8); a.shot("deleted")
    left = {t: a.db("select count(*) from " + t)[0][0] for t in ("conversations", "messages", "held_queues", "held_queue_receipts")}
    check(n + ": no row is left", not any(left.values()), left); check(n + ": nothing else goes out", prompts(a) == [F], prompts(a)); a.kill()


if __name__ == "__main__":
    c.template()
    plan = [(restart, "SIGKILL", True), (restart, "SIGKILL", False), (restart, "Quit", True), (restart, "Quit", False)]
    if not CONTROL: plan += [(remove,), (edit,), (stop,), (delete,)]
    for p in plan: run(*p)
    c.finish()
