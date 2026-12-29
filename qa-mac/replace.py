#!/usr/bin/env python3
"""PR 482 in the real app on macOS: the first send outside Plan mode replaces the read-only terminal. Real keys and pointer."""
from plan import *
import plan as B
INIT = "Create or improve the AGENTS.md"
NOID = "Halv cannot continue this read-only terminal outside Plan mode. The terminal stays open. Close it, then send again to start a new session."
BUSY = "The terminal still runs a read-only turn from Plan mode. Wait for it to end or stop it, then send again."
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
TT = lambda agent: P.terminals(H, agent)


# --- what the CLIs saw
def session(agent, p):
    s = P.argv(H, agent, p) or []; k = next((i for i, v in enumerate(s) if v in ("--resume", "--session-id", "resume")), None); hit = re.search(UUID, " ".join(s[k:])) if k is not None else None
    return hit[0] if hit else next((l[8:] for q, _, l in P.lines(H, agent) if q == p and l.startswith("rollout ")), None)
def resumed(agent, p): return any(v in ("--resume", "resume") for v in P.argv(H, agent, p) or [])
def kind(s):
    m = re.search(r"QA464 annotation: (\w+)", s); return "note:" + m[1] if m and "browser annotations on" in s else "init" if s.startswith(INIT) else s[:60]
def texts(agent, p=None): return [(q, kind(s)) for q, s in P.typed(H, agent, p)]
def signals(agent, p): return [s for q, _, s in P.lines(H, agent) if q == p and (s.startswith("signal") or s in ("exit", "terminal closed"))]
def panes(): return sum("xterm-helper-textarea" in r["cls"].split() or "Terminal input" in names(r) for r in tree() if r["role"] == "AXTextArea")
def has(s): return s in " ".join(text().split())
def files(**kw):
    for k, v in kw.items():
        p = "%s/.fake-%s" % (H, k.replace("_", "-"))
        if v is None: os.path.exists(p) and os.remove(p)
        else: open(p, "w").write(str(v))
def report(agent, when):
    info(when, {"terminals": [{"pid": p, "session": session(agent, p), "access": P.access(H, agent, p), "resumed": resumed(agent, p), "alive": P.alive(p), "signals": signals(agent, p), "got": [k for _, k in texts(agent, p)]} for p in TT(agent)], "terminal inputs": panes(), "ui": ui()})
def quiet(fn, t, what):
    try: return wait(fn, t, what)
    except AssertionError as e: log(e)


# --- steps of the user
def open_plan(n, id, agent, turn=True):
    choose("Plan terminal", agent); plan(id, True)
    if turn: fullsend("QA464-T1"); got(agent, "QA464-T1")
    return to_terminal(n, agent, turn)
def to_terminal(n, agent, turn=True):
    """Without a CLI session, "Continue in terminal" opens no process. The next message of the composer opens it."""
    c = len(TT(agent)); click("*", "^Workspace and application menu$"); click("AXButton", "^Continue in terminal$")
    if not turn: time.sleep(3); fullsend("QA464-T1")
    wait(lambda: len(TT(agent)) > c, 60, "terminal"); time.sleep(5); snap(n + "-plan-terminal"); p = TT(agent)[-1]; report(agent, "Plan terminal open")
    check(n + ": the terminal opens read-only in Plan mode", P.access(H, agent, p) == P.READ, P.flags(H, agent, p)); return p
def off(id): palette("plan"); wait(lambda: saved(id)[0] == "default", 15, "Plan off"); time.sleep(1.5)
def browser(note):
    """The browser view with one saved annotation. It covers the terminal panel."""
    palette("browser"); time.sleep(3); page = lambda: max((r for r in tree() if r["role"] == "AXImage" and r["w"] > 200 and any(n.startswith("Browser preview of") for n in names(r))), key=lambda r: r["w"], default=None)
    for i in range(5):  # the first start of the browser can take longer than the app waits
        click("*", "^Browser address$"); key(KA, "cmd"); qax("text", "http://127.0.0.1:8464/"); key(RETURN)
        if quiet(page, 16, "page"): break
        snap("browser-not-up")
    click("*", "^Annotate$"); pointer("click", wait(page, 25, "page image")); time.sleep(2)
    f = wait(lambda: next((r for r in tree() if r["role"] == "AXTextArea" and r["w"] > 60 and not {"Message", "Terminal input"} & set(names(r)) and "xterm-helper-textarea" not in r["cls"]), None), 15, "annotation field")
    pointer("click", f); qax("text", "QA464 annotation: %s make this bigger" % note); click("*", "^Save annotation$"); snap("annotation-saved")
def send_note(): click("*", "^Send annotations to chat$")
def replaced(n, agent, old, want, before=None, seconds=40):
    before = before or [old]; quiet(lambda: len(texts(agent)) >= len(want), seconds, "%d texts at the CLI" % len(want)); time.sleep(6); snap(n + "-after-send"); report(agent, "after the send"); new = [p for p in TT(agent) if p not in before]; q = new[-1] if new else None
    check(n + ": the send opens exactly one new terminal", len(new) == 1, {"before": before, "new": new})
    check(n + ": the read-only terminal ended and got no text", not P.alive(old) and not texts(agent, old), {"alive": P.alive(old), "signals": signals(agent, old), "got": texts(agent, old)})
    check(n + ": the new terminal resumes the same CLI session", q and resumed(agent, q) and session(agent, q) == session(agent, old), [session(agent, old), q and session(agent, q), q and P.flags(H, agent, q)])
    check(n + ": the new terminal has the saved permission", q and P.access(H, agent, q) == "full", q and P.flags(H, agent, q))
    check(n + ": each text arrives one time, in order, in the new terminal", texts(agent) == [(q, w) for w in want], {"want": want, "got": texts(agent)})
    live = [p for p in TT(agent) if P.alive(p)]; u = ui(); check(n + ": one live process and one pane for the CLI session, no queue left", live == [q] and panes() == 1 and not u["queue"], {"alive": live, "terminal inputs": panes(), "queue": u["queue"]})
    return q


# --- the items
def seeded(k, agent): id = P.cid(k); base_([(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); return id
def first(agent):
    n = "1 " + agent; id = seeded(10, agent); p = open_plan(n, id, agent); off(id); time.sleep(3); check(n + ": Plan off alone does not stop the terminal", TT(agent) == [p] and P.alive(p) and not signals(agent, p), [TT(agent), signals(agent, p)])
    palette("init"); q = replaced(n, agent, p, ["init"]); browser("one"); send_note(); time.sleep(10); snap(n + "-annotation"); report(agent, "after the annotation")
    check(n + ": the annotation arrives one time in the same new terminal", q and texts(agent) == [(q, "init"), (q, "note:one")] and P.alive(q) and not signals(agent, q) and TT(agent) == [p, q], [texts(agent), TT(agent)])
def panel(agent, delay):
    n = "2 %s, exit after %d s" % (agent, delay); id = seeded(20, agent); p = open_plan(n, id, agent); off(id); browser("one"); files(tui_exit=delay); info("terminal inputs before the send", panes()); send_note(); replaced(n, agent, p, ["note:one"])
def burst(agent):
    n = "3 " + agent; id = seeded(30, agent); p = open_plan(n, id, agent); off(id); browser("two"); files(tui_exit=9, tui_boot=20); at = []; now = lambda: at.append(time.strftime("%H:%M:%S"))
    palette("init"); now(); key(ESC); send_note(); now(); palette("init"); now(); key(ESC); snap(n + "-third-sent"); q = replaced(n, agent, p, ["init", "note:two", "init"], seconds=90)
    ready = next((t for r, t, s in P.lines(H, agent) if r == q and s == "terminal ready"), None); check(n + ": the three sends were before the new terminal was ready", ready and at[-1] <= ready, {"sent": at, "ready": ready})
def noid():
    n, agent, D = "4 no session id", "codex", "QA464 my unsent draft"; id = P.cid(40); base_([(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); files(codex_norollout=1); p = open_plan(n, id, agent, turn=False); off(id)
    # The composer is on the screen only after a refusal. So one text is refused first and leaves the queue again.
    palette("init"); time.sleep(5); snap(n + "-first-refused"); click("AXButton", "^Remove queued message$"); wait(lambda: not ui()["queue"], 10, "empty queue"); fill(D); time.sleep(2); browser("one"); send_note(); seen = 0
    for _ in range(8): seen += has(NOID); seen == 1 and snap(n + "-notice"); time.sleep(.5)
    time.sleep(3); snap(n + "-refused"); report(agent, "refused"); u = ui()
    check(n + ": the terminal stays open, with no signal and no text", TT(agent) == [p] and P.alive(p) and not signals(agent, p) and not texts(agent), [TT(agent), signals(agent, p), texts(agent)]); check(n + ": the notice is on the screen", seen > 0, seen)
    check(n + ": the annotation waits one time in the queue", len(u["queue"]) == 1, u["queue"]); check(n + ": the text of the composer did not change", u["box"] == D, u["box"]); time.sleep(12); check(n + ": nothing goes out later by itself", TT(agent) == [p] and P.alive(p) and not texts(agent), texts(agent))
def busy(agent):
    n = "5 open turn " + agent; id = seeded(50, agent); p = open_plan(n, id, agent); off(id); files(**{"busy_" + agent: 1}); time.sleep(5); palette("init"); time.sleep(6); snap(n + "-refused"); report(agent, "refused"); u = ui()
    check(n + ": the open turn is not stopped", TT(agent) == [p] and P.alive(p) and not signals(agent, p) and not texts(agent), [TT(agent), signals(agent, p), texts(agent)]); check(n + ": the notice about the open turn is on the screen", has(BUSY)); check(n + ": the text waits one time in the queue", len(u["queue"]) == 1, u["queue"])
    files(**{"busy_" + agent: None}); time.sleep(5); fullsend("QA464 again"); quiet(lambda: len(TT(agent)) > 1 and texts(agent), 40, "text at a new terminal"); time.sleep(10); snap(n + "-sent-again"); report(agent, "sent again"); new = [q for q in TT(agent) if q != p]
    check(n + ": after the turn, the next send replaces the terminal", len(new) == 1 and not P.alive(p) and session(agent, new[0]) == session(agent, p) and P.access(H, agent, new[0]) == "full" and {q for q, _ in texts(agent)} == set(new), [TT(agent), texts(agent)]); info("the texts after the refusal (#4025 is known)", [texts(agent), ui()])
def other():
    n, agent = "5 other pane", "claude"; id = seeded(51, agent); p = open_plan(n, id, agent); click("*", "^Split terminal right$"); snap(n + "-split-menu"); click("AXMenuItem", "^Codex"); wait(lambda: TT("codex"), 60, "Codex pane"); time.sleep(4); c = TT("codex")[-1]; snap(n + "-two-panes"); off(id); palette("init"); quiet(lambda: texts(agent) or texts("codex"), 40, "text at a CLI"); time.sleep(6); snap(n + "-after-send"); report(agent, "claude"); report("codex", "codex"); new = [q for q in TT(agent) if q != p]
    check(n + ": the Claude terminal is replaced one time and gets the text", len(new) == 1 and not P.alive(p) and texts(agent) == [(new[0], "init")] and P.access(H, agent, new[0]) == "full", [TT(agent), texts(agent)]); check(n + ": the Codex pane keeps its process, with no signal and no text", TT("codex") == [c] and P.alive(c) and not signals("codex", c) and not texts("codex"), [TT("codex"), signals("codex", c), texts("codex")])
def reopen(agent, how):
    n = "6 %s %s" % (how, agent); id = seeded(60, agent); p = open_plan(n, id, agent); (quit_ if how == "quit" else kill9)(); c = len(TT(agent)); start(); front(); quiet(lambda: len(TT(agent)) > c, 30, "terminal after the start"); time.sleep(5); snap(n + "-reopened"); report(agent, "reopened"); r = TT(agent)[-1]
    check(n + ": the app opens the terminal again, read-only, in the same session", r != p and P.access(H, agent, r) == P.READ and session(agent, r) == session(agent, p), P.flags(H, agent, r)); b = TT(agent); off(id); palette("init"); replaced(n, agent, r, ["init"], before=b)


def main():
    os.makedirs(O, exist_ok=True)
    try:
        cmd("pkill", "-f", "UserNotificationCenter"); put(DMG); template(); serve()
        for j in ((first, "claude"), (first, "codex"), (panel, "claude", 0), (panel, "codex", 2), (burst, "claude"), (burst, "codex"), (noid,), (busy, "claude"), (busy, "codex"), (other,), (reopen, "claude", "quit"), (reopen, "codex", "kill")): section(" ".join([j[0].__name__, *map(str, j[1:])]), *j)
    except Exception as e: traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    c = crashes(); check("no crash report of Halv", not c, c); sweep(); check("the workspace opened in each case", not B.STUCK)
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
    print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]; print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)


if __name__ == "__main__": main()
