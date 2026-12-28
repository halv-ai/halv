#!/usr/bin/env python3
"""PR 464 in the real app on macOS: Plan mode opens the CLI agents read-only. Real keys and pointer. The main build is the control."""
from base import *
import functools, http.server, socketserver, threading
sys.path.insert(0, os.path.join(os.path.dirname(Q), "qa")); import plan_lib as P
CONTROL = os.environ.get("QA_CONTROL") == "1"; ONLY = os.environ.get("QA_ONLY", "").split() or None
BASE, TPL = None, T + "/template-home"


def section(name, fn, *a):
    if STUCK or ONLY and fn.__name__ not in ONLY: return
    log("=====", name)
    try: fn(*a)
    except Exception as e: traceback.print_exc(); check(name + ": finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:2500])
    finally:
        d = "%s/logs-%s" % (O, re.sub(r"\W+", "-", name)); os.makedirs(d, exist_ok=True)
        for f in glob.glob(H + "/*-fixture.log") + glob.glob(H + "/agy.log") + glob.glob(H + "/.qa/agy.log"): shutil.copy(f, d)
        sweep()
def template():
    global BASE
    profile(); P.fixtures(H); start(); onboard(); open_item("Text conversation"); send(F); wait(lambda: db("select 1 from messages where role='assistant'"), 90, "answer"); time.sleep(4); quit_(); sweep()
    BASE = db("select id from conversations order by rowid desc limit 1")[0][0]; cols = [r[1] for r in db("pragma table_info(conversations)")]; info("template row", dict(zip(cols, db("select * from conversations where id=?", BASE)[0])))
    shutil.rmtree(TPL, ignore_errors=True); shutil.copytree(H, TPL, symlinks=True, ignore=lambda d, n: [x for x in n if x.endswith((".sock", ".lock"))])
def base_(convs, **ctl_):
    sweep(); shutil.rmtree(H, ignore_errors=True); shutil.copytree(TPL, H, symlinks=True); P.fixtures(H)
    for f in glob.glob(H + "/*-fixture.log"): os.remove(f)
    P.seed(DB, BASE, convs)
    for k, v in ctl_.items(): open(H + "/.fake-" + k, "w").write(str(v))
    facts("before the start"); start(); front(); opened(convs)
def facts(when):
    """What the profile on disk holds: the seeded rows and the types of their columns."""
    try:
        cols = [r[1] for r in db("pragma table_info(conversations)")]
        info("database " + when, {"conversations": db("select id,title,archived_at,project_id,workspace_id,(select count(*) from messages m where m.conversation_id=c.id) from conversations c"), "tabs": db("select * from workspace_tabs"), "types": dict(zip(cols, (db("select %s from conversations where archived_at is null limit 1" % ",".join("typeof(%s)" % c for c in cols)) or [[]])[0]))})
    except Exception as e: info("database " + when, str(e))
def opened(convs):
    """The web storage of the copied profile can lose the answer to the guided first task. Answer it again, like a user."""
    for n in range(3):
        try: wait(lambda: tabs() or box(), 15, "workspace"); time.sleep(3); return
        except AssertionError: snap("no-workspace"); facts("without a workspace"); log("text:\n" + text()[:2500])
        if find("AXButton", "^I.ll start with my own question$"): press("AXButton", "^I.ll start with my own question$", 5); time.sleep(6); snap("guide-closed"); log("text:\n" + text()[:2500])
        if tabs() or box(): continue
        for x in ("", "-wal"): os.path.exists(DB + x) and shutil.copy(DB + x, "%s/profile-%d.sqlite3%s" % (O, n, x))
        quit_(); P.seed(DB, BASE, convs) if len(db("select 1 from conversations where archived_at is null")) < len(convs) else None; facts("after the quit"); start(); front()
    global STUCK; STUCK = True; raise AssertionError("no workspace after 3 starts")
STUCK = False
class Site(http.server.ThreadingHTTPServer):
    def server_bind(self): socketserver.TCPServer.server_bind(self); self.server_name, self.server_port = "127.0.0.1", self.server_address[1]  # no name lookup: it opens the local network prompt
def choose(title, agent):
    """Goes to another tab and back when the model catalog is ready, then looks at the model of the composer."""
    tab("^Other"); tab("^" + re.escape(title)); shown("*", "^(Response options: )?" + re.escape(P.MODEL[agent]))
def label(): return next((names(r)[0] for r in tree() if any(n.startswith(("Workflow and access", "Agent access")) for n in names(r))), "")
def saved(id): return db("select workflow_mode, approval_policy_override from conversations where id=?", id)[0]
def plan(id, on):
    """Shift+Tab in the composer, like a user."""
    pointer("click", wait(box, 20, "composer")); key(48, "shift"); wait(lambda: saved(id)[0] == ("plan" if on else "default"), 15, "Plan mode %s" % on); time.sleep(.8); return label()
def got(agent, token, seconds=60):
    wait(lambda: P.turn(H, agent, token), seconds, "prompt %s at the %s CLI" % (token, agent)); time.sleep(1); wait(lambda: not ui()["running"], 60, "end of the turn"); time.sleep(1); t = P.turn(H, agent, token); t[-1]["times"] = len(t); return t[-1]
def value(): return (box() or {}).get("value")
def msgs(id): return db("select role,content from messages where conversation_id=? order by rowid", id)
def shown(role, rx, seconds=20): return wait(lambda: next((r for r in tree() if role in ("*", r["role"]) and r["w"] > 0 and any(re.search(rx, x) for x in names(r))), None), seconds, "%s /%s/" % (role, rx))
def click(role, rx, seconds=20): pointer("click", shown(role, rx, seconds)); time.sleep(1)
def regenerate(): click("AXButton", "^Regenerate$")
def palette(name): click("AXButton", "^Commands$"); qax("text", name); time.sleep(1.2); snap("palette-" + name); key(RETURN); time.sleep(1.5)
def fullsend(s): send(s, True)


# --- items 1 and 2
def chat(only):  # one agent per start: more tabs do not fit in the tab bar
    convs = [(P.cid(i + 1), "%s %s" % (g.title(), P.NAME[p]), g, p, {}) for i, (g, p) in enumerate((g, p) for g in (only,) for p in P.SAVED)]
    base_(convs + [P.OTHER]); snap("open")
    for i, (id, title, agent, policy, _) in enumerate(convs):
        try: one(i, id, title, agent, policy)
        except Exception as e: traceback.print_exc(); snap("error-" + title); check("1/2 %s: finished" % title, False, str(e)[:300])
def one(i, id, n, agent, policy):
    want = P.SAVED[policy]; acc = lambda t: P.access(H, agent, t["pid"]); f = lambda t: P.flags(H, agent, t["pid"])
    choose(n, agent); info("composer before Plan", [label(), saved(id)]); on = plan(id, True)
    check("1 %s: the composer shows Plan mode, the saved access does not change" % n, "Plan" in on and saved(id) == ("plan", policy), [on, saved(id)])
    regenerate(); t0 = got(agent, "%s-%d" % (P.SEED, i)); snap(n + "-retry"); check("1 %s, Plan on: Retry runs read-only" % n, acc(t0) == P.READ, [acc(t0), f(t0), t0])
    S = "QA464-%s%d-" % (agent.upper(), i)
    fullsend(S + "A"); t1 = got(agent, S + "A"); snap(n + "-plan-send"); check("1 %s, Plan on: a send runs read-only" % n, acc(t1) == P.READ, [acc(t1), f(t1), t1])
    off = plan(id, False); fullsend(S + "B"); t2 = got(agent, S + "B"); snap(n + "-plan-off"); check("2 %s, Plan off: the next send has the saved access" % n, acc(t2) == want and "Plan" not in off, [acc(t2), f(t2), t2, off])
    check("2 %s, Plan off: it is a new process with the same history, and the Plan process ended" % n, t2["pid"] != t1["pid"] and t2["session"] == t1["session"] and not P.alive(t1["pid"]), [t1, t2, P.ended(H, agent, t1["pid"])])
    plan(id, True); fullsend(S + "C"); t3 = got(agent, S + "C"); check("2 %s, Plan on again: the next send runs read-only" % n, acc(t3) == P.READ, [acc(t3), f(t3), t3])
    check("2 %s, Plan on again: a new process with the same history, and the one with write access ended" % n, t3["pid"] != t2["pid"] and t3["session"] == t2["session"] and not P.alive(t2["pid"]), [t2, t3])
    check("2 %s: each message reached the CLI one time" % n, [t["times"] for t in (t0, t1, t2, t3)] == [1] * 4, [t["times"] for t in (t0, t1, t2, t3)])


# --- item 3
def kimi():
    id = P.cid(30); base_([(id, "Kimi chat", "kimi", "skip_all", {}), P.OTHER]); choose("Kimi chat", "kimi"); before = msgs(id); plan(id, True); W = "QA464-K1 keep this text"; fullsend(W); time.sleep(5); snap("3-refused")
    check("3 Kimi, Plan on: the refusal is on the screen", P.REFUSAL in text(), [x for x in text().splitlines() if "Kimi" in x][:8]); check("3 Kimi: the message returns to the field", value() == W, value())
    check("3 Kimi: the message is not in the history", msgs(id) == before, msgs(id)); check("3 Kimi: the CLI got no prompt", not P.turn(H, "kimi", "QA464-K1"), P.turn(H, "kimi", "QA464-K1"))
    if msgs(id) != before: return
    fill("", True); regenerate(); time.sleep(5); snap("3-retry-refused"); s = text()
    check("3 Kimi, Retry in Plan: refused, and the old answer stays in the history and on the screen", msgs(id) == before and "Old answer 0" in s and P.REFUSAL in s, [msgs(id), P.REFUSAL in s]); check("3 Kimi, Retry in Plan: the CLI got no prompt", not P.turn(H, "kimi", P.SEED + "-0"), P.turn(H, "kimi", P.SEED + "-0"))
    plan(id, False); fullsend("QA464-K2"); t = got("kimi", "QA464-K2"); snap("3-plan-off"); check("3 Kimi, Plan off: the send works with the saved access", P.access(H, "kimi", t["pid"]) == "full", P.flags(H, "kimi", t["pid"]))


# --- item 4
def serve():
    d = T + "/site"; os.makedirs(d, exist_ok=True); open(d + "/index.html", "w").write("<!doctype html><title>QA page</title><body style='font:32px sans-serif;background:#fff'><h1>QA464 page</h1><button style='font-size:40px;padding:30px'>Save order</button></body>")
    s = Site(("127.0.0.1", 8464), functools.partial(http.server.SimpleHTTPRequestHandler, directory=d)); threading.Thread(target=s.serve_forever, daemon=True).start()
def terminal_(agent):
    n = "4 %s terminal" % agent.title(); id = P.cid(40 if agent == "claude" else 41); base_([(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); choose("Plan terminal", agent); TT = lambda: P.terminals(H, agent)
    plan(id, True); fullsend("QA464-T1"); t = got(agent, "QA464-T1"); info("chat turn", [P.access(H, agent, t["pid"]), t])
    click("*", "^Workspace and application menu$"); snap("4-menu"); click("AXButton", "^Continue in terminal$"); wait(TT, 60, "terminal"); time.sleep(5); snap("4-%s-terminal-plan" % agent); p = TT()[-1]; info("terminal", [p, P.flags(H, agent, p), saved(id), db("select mode from conversations where id=?", id)])
    check(n + ", Plan on: it opens read-only", P.access(H, agent, p) == P.READ, [P.access(H, agent, p), P.flags(H, agent, p)])
    palette("plan"); wait(lambda: saved(id)[0] == "default", 15, "Plan off"); time.sleep(3); snap("4-plan-off")
    check(n + ", Plan off: the terminal stays open and is not replaced", TT() == [p] and P.alive(p) and not P.ended(H, agent, p), [TT(), P.ended(H, agent, p)])
    palette("init"); time.sleep(8); snap("4-%s-init" % agent); g = P.typed(H, agent)
    check(n + ", Plan off: /init reaches that terminal one time", len(g) == 1 and g[0][0] == p and g[0][1].startswith("Create or improve the AGENTS.md"), [(q, s[:80]) for q, s in g])
    annotate(); time.sleep(8); snap("4-%s-annotation-sent" % agent); g = P.typed(H, agent)
    check(n + ", Plan off: the browser annotation reaches that terminal one time", len([s for q, s in g if q == p and "browser annotations on" in s and "QA464 annotation" in s]) == 1 and {q for q, _ in g} == {p}, [(q, s[:400]) for q, s in g])
    check(n + ": still one terminal process, never stopped", TT() == [p] and P.alive(p) and not P.ended(H, agent, p), [TT(), P.ended(H, agent, p)])
def annotate():
    palette("browser"); time.sleep(3); snap("4-browser"); click("*", "^Browser address$"); key(KA, "cmd"); qax("text", "http://127.0.0.1:8464/"); snap("4-browser-address"); key(RETURN); time.sleep(8)
    page = lambda: max((r for r in tree() if r["role"] == "AXImage" and r["w"] > 200 and any(n.startswith("Browser preview of") for n in names(r))), key=lambda r: r["w"], default=None)
    for _ in range(4):  # the first start of the browser can take longer than the 12 seconds that the app waits
        if page(): break
        snap("4-browser-not-up"); log("the page is not up, once more"); click("*", "^Browser address$"); key(KA, "cmd"); qax("text", "http://127.0.0.1:8464/"); key(RETURN); time.sleep(16)
    snap("4-browser-page")
    click("*", "^Annotate$"); img = wait(page, 25, "page image"); pointer("click", img); time.sleep(2); snap("4-annotate-click")
    note = wait(lambda: next((r for r in tree() if r["role"] == "AXTextArea" and r["w"] > 60 and not {"Message", "Terminal input"} & set(names(r)) and "xterm-helper-textarea" not in r["cls"]), None), 15, "annotation field"); pointer("click", note); qax("text", "QA464 annotation: make this bigger"); click("*", "^Save annotation$"); snap("4-annotation-saved"); click("*", "^Send annotations to chat$")


# --- item 5
def queued(agent):
    n = "5 %s Full access" % agent.title(); id = P.cid(50); base_([(id, "Queued", agent, "skip_all", {}), P.OTHER], **{agent + "-hold": 60}); choose("Queued", agent); fullsend("QA464-Q1"); wait(lambda: P.turn(H, agent, "QA464-Q1"), 60, "first turn"); time.sleep(3)
    fullsend("QA464-Q2"); time.sleep(2); u = ui(); snap("5-queued"); check(n + ": the second message waits in the queue", u["queue"] == ["QA464-Q2"] and u["running"], u); palette("plan"); wait(lambda: saved(id)[0] == "plan", 15, "Plan on"); snap("5-queued-plan-on"); early_ = P.turn(H, agent, "QA464-Q2"); os.remove(H + "/.fake-%s-hold" % agent); t1 = P.turn(H, agent, "QA464-Q1")[-1]
    check(n + ": the message was still in the queue when Plan went on", not early_, early_)
    if agent == "kimi":
        wait(lambda: not ui()["running"], 90, "end of the first turn"); time.sleep(8); snap("5-queued-refused"); u = ui(); s = text(); check(n + ": the queued message, sent after Plan went on, is refused with the text, and it is not lost", P.REFUSAL in s and not P.turn(H, agent, "QA464-Q2") and (u["queue"] == ["QA464-Q2"] or value() == "QA464-Q2"), [u, value(), P.REFUSAL in s, P.turn(H, agent, "QA464-Q2")]); return
    wait(lambda: P.turn(H, agent, "QA464-Q2"), 90, "queued message at the CLI"); time.sleep(4); snap("5-queued-sent"); t2 = P.turn(H, agent, "QA464-Q2"); acc = P.access(H, agent, t2[-1]["pid"])
    check(n + ": the first turn had full access", P.access(H, agent, t1["pid"]) == "full", P.flags(H, agent, t1["pid"])); check(n + ": the queued message, sent after Plan went on, runs read-only and one time", acc == P.READ and len(t2) == 1 and t2[-1]["pid"] != t1["pid"], [acc, P.flags(H, agent, t2[-1]["pid"]), t1, t2])


# --- item 6
def google(only):  # one app start for each agent, as on Linux
    base_([(P.cid(60), "Start", "claude", "ask", {})])
    def agy():
        p = H + "/.qa/agy.log"; return [l for l in (open(p).read().splitlines() if os.path.exists(p) else []) if " terminal " in l]
    for name, count, last in (("Gemini", lambda: len(P.terminals(H, "gemini")), lambda: P.flags(H, "gemini", P.terminals(H, "gemini")[-1])), ("Antigravity", lambda: len(agy()), lambda: agy()[-1])):
        if name != only: continue
        try:
            open_item(name); wait(count, 60, name + " terminal"); time.sleep(4); info(name + " before Plan", last()); palette("plan"); info("rows", db("select title, mode, workflow_mode from conversations")); click("*", "^Split terminal right$"); snap("6-split-menu"); c = count()
            click("AXMenuItem", "^" + name); wait(lambda: count() > c, 60, "second terminal"); time.sleep(4); snap("6-%s-plan" % name); check("6 %s, Plan on: a new terminal opens in plan mode" % name, re.search(r"--approval-mode[ =]plan|--mode=plan", last()), last())
        except Exception as e: traceback.print_exc(); snap("error-" + name); check("6 %s: finished" % name, False, str(e)[:300])


def main():
    os.makedirs(O, exist_ok=True)
    try:
        cmd("pkill", "-f", "UserNotificationCenter"); put(DMG); template(); serve()  # a prompt that an earlier round left on the screen
        cases = (("3 Kimi", kimi), ("4 Claude terminal", terminal_, "claude"), ("4 Codex terminal", terminal_, "codex"), ("5 Claude queue", queued, "claude"), ("5 Codex queue", queued, "codex"), ("5 Kimi queue", queued, "kimi"), ("6 Gemini", google, "Gemini"), ("6 Antigravity", google, "Antigravity"), ("1 and 2 Claude chat", chat, "claude"), ("1 and 2 Codex chat", chat, "codex"))
        for name, fn, *a in (cases[-2:] + cases[:-2] if CONTROL else cases): section(name, fn, *a)  # item 1 first in the control
    except Exception as e: traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    c = crashes(); check("no crash report of Halv", not c, c); sweep()
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
    print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
    print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad)), "(control build)" if CONTROL else ""); sys.exit(1 if bad and not CONTROL else 0)


if __name__ == "__main__": main()
