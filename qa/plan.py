"""QA of PR #464 in the real Linux app: Plan mode opens the CLI agents read-only. The main build is the control."""
from common import *
from focus_window import window
import threading, http.server, functools
import cases, plan_lib as P
from surfaces_lib import MODE, VIS, x

CONTROL = lib.DEFAULT == "main"
fresh0 = App.fresh
def fresh(self): fresh0(self); P.fixtures(self.home); return self
App.fresh = fresh
ONLY = os.environ.get("QA_ONLY", "").split() or None


def base(name, convs, **ctl):
    a = cases.make(name, [], "", **ctl); P.fixtures(a.home); P.seed(a.db_path, cases.CID, convs); return a
def tab(a, title): a.click("//*[@role='tab'][contains(.,%s)]" % json.dumps(title)); time.sleep(2)
def box(a): a.click(BOX); time.sleep(.3)
def choose(a, title, agent):
    """Goes to another tab and back when the model catalog is ready, then looks at the model of the composer."""
    names = lambda: a.js(VIS + "return [...document.querySelectorAll('button')].filter(vis).map(e=>e.innerText.trim())")
    tab(a, "Other"); tab(a, title); a.until(lambda: any(n.startswith(P.MODEL[agent]) for n in names()), 20, "model %s in the composer" % P.MODEL[agent])
def label(a): return a.js(MODE)
def saved(a, id): return a.db("select workflow_mode, approval_policy_override from conversations where id=?", id)[0]
def plan(a, id, on):
    """Shift+Tab in the composer, like a user."""
    box(a); x("key", "shift+Tab"); a.until(lambda: saved(a, id)[0] == ("plan" if on else "default"), 15, "Plan mode %s" % on); time.sleep(.6); return label(a)
def value(a): return a.js("return document.querySelector('textarea[aria-label=Message]').value")
def send(a, text): window(); box(a); x("key", "ctrl+a"); x("type", "--delay", "12", text); x("key", "Return")
def got(a, agent, token, seconds=60):
    a.until(lambda: P.turn(a.home, agent, token), seconds, "prompt %s at the %s CLI" % (token, agent)); a.until(lambda: not cases.ui(a)["running"], 60, "end of the turn"); time.sleep(1.2)
    t = P.turn(a.home, agent, token); t[-1]["times"] = len(t); return t[-1]
def visible(a, text): return a.js(VIS + "return [...document.querySelectorAll('body *')].some(e=>vis(e)&&e.children.length===0&&(e.textContent||'').includes(arguments[0]))", text)
def regenerate(a): b = "//button[normalize-space(.)='Regenerate']"; a.until(lambda: a.find(b), 15, "Regenerate"); a.click(b)
def msgs(a, id): return a.db("select role,content from messages where conversation_id=? order by rowid", id)
def palette(a, name):
    a.click("//button[@aria-label='Commands']"); time.sleep(1); x("type", "--delay", "30", name); time.sleep(1); a.shot("palette-" + name); x("key", "Return", wait=1.5)


# --- items 1 and 2
def chat(only):  # one agent per start: more tabs do not fit in the tab bar
    convs = [(P.cid(i + 1), "%s %s" % (g.title(), P.NAME[p]), g, p, {}) for i, (g, p) in enumerate((g, p) for g in (only,) for p in P.SAVED)]
    a = base("chat-" + only, convs + [P.OTHER]); a.start(); cases.ready(a); window(); a.shot("open"); a.dump("open"); say("models", [m for m in a.db("select distinct model, agent_backend from conversations")])
    for i, (id, title, agent, policy, _) in enumerate(convs):
        try: one(a, i, id, title, agent, policy)
        except Exception as e: say("ERROR", title, traceback.format_exc()); a.shot("error-" + title.replace(" ", "-")); check("1/2 %s: finished" % title, False, str(e)[:300])
    a.kill()


def one(a, i, id, title, agent, policy):
    n = title; want = P.SAVED[policy]; acc = lambda t: P.access(a.home, agent, t["pid"]); f = lambda t: P.flags(a.home, agent, t["pid"])
    choose(a, title, agent); say("composer before Plan:", label(a), saved(a, id)); on = plan(a, id, True)
    check("1 %s: the composer shows Plan mode, the saved access does not change" % n, "Plan" in str(on) and saved(a, id) == ("plan", policy), [on, saved(a, id)])
    regenerate(a); t0 = got(a, agent, "%s-%d" % (P.SEED, i)); a.shot(n.replace(" ", "-") + "-retry"); check("1 %s, Plan on: Retry runs read-only" % n, acc(t0) == P.READ, [acc(t0), f(t0), t0])
    S = "QA464-%s%d-" % (agent.upper(), i)
    send(a, S + "A"); t1 = got(a, agent, S + "A"); a.shot(n.replace(" ", "-") + "-plan-send"); check("1 %s, Plan on: a send runs read-only" % n, acc(t1) == P.READ, [acc(t1), f(t1), t1])
    off = plan(a, id, False); send(a, S + "B"); t2 = got(a, agent, S + "B"); a.shot(n.replace(" ", "-") + "-plan-off"); check("2 %s, Plan off: the next send has the saved access" % n, acc(t2) == want and "Plan" not in str(off), [acc(t2), f(t2), t2, off])
    check("2 %s, Plan off: it is a new process with the same history, and the Plan process ended" % n, t2["pid"] != t1["pid"] and t2["session"] == t1["session"] and not P.alive(t1["pid"]), [t1, t2, P.ended(a.home, agent, t1["pid"])])
    plan(a, id, True); send(a, S + "C"); t3 = got(a, agent, S + "C"); check("2 %s, Plan on again: the next send runs read-only" % n, acc(t3) == P.READ, [acc(t3), f(t3), t3])
    check("2 %s, Plan on again: a new process with the same history, and the one with write access ended" % n, t3["pid"] != t2["pid"] and t3["session"] == t2["session"] and not P.alive(t2["pid"]), [t2, t3])
    check("2 %s: each message reached the CLI one time" % n, [t["times"] for t in (t0, t1, t2, t3)] == [1] * 4, [t["times"] for t in (t0, t1, t2, t3)])


# --- item 3
def kimi():
    id = P.cid(30); a = base("kimi", [(id, "Kimi chat", "kimi", "skip_all", {}), P.OTHER]); a.start(); cases.ready(a); window(); choose(a, "Kimi chat", "kimi"); before = msgs(a, id); plan(a, id, True); T = "QA464-K1 keep this text"; send(a, T); time.sleep(5); a.shot("refused"); a.xshot("refused"); a.dump("refused")
    check("3 Kimi, Plan on: the refusal is on the screen", visible(a, P.REFUSAL), a.js("return [...document.querySelectorAll('[role=alert],[role=status]')].map(e=>e.innerText).filter(Boolean)"))
    check("3 Kimi: the message returns to the field", value(a) == T, value(a)); check("3 Kimi: the message is not in the history", msgs(a, id) == before and a.js("return document.querySelectorAll('article[data-message-id]').length") == 2, [msgs(a, id), a.js("return document.querySelectorAll('article[data-message-id]').length")])
    check("3 Kimi: the CLI got no prompt", not P.turn(a.home, "kimi", "QA464-K1"), P.turn(a.home, "kimi", "QA464-K1"))
    if msgs(a, id) != before: a.kill(); return
    box(a); x("key", "ctrl+a"); x("key", "Delete"); regenerate(a); time.sleep(5); a.shot("retry-refused")
    check("3 Kimi, Retry in Plan: refused, and the old answer stays in the history and on the screen", msgs(a, id) == before and visible(a, "Old answer 0") and visible(a, P.REFUSAL), [msgs(a, id), visible(a, P.REFUSAL)]); check("3 Kimi, Retry in Plan: the CLI got no prompt", not P.turn(a.home, "kimi", P.SEED + "-0"), P.turn(a.home, "kimi", P.SEED + "-0"))
    plan(a, id, False); send(a, "QA464-K2"); t = got(a, "kimi", "QA464-K2"); a.shot("plan-off"); check("3 Kimi, Plan off: the send works with the saved access", P.access(a.home, "kimi", t["pid"]) == "full", P.flags(a.home, "kimi", t["pid"])); a.kill()


# --- item 4
def serve():
    d = "/tmp/h409/site"; os.makedirs(d, exist_ok=True); open(d + "/index.html", "w").write("<!doctype html><title>QA page</title><body style='font:32px sans-serif;background:#fff'><h1>QA464 page</h1><button style='font-size:40px;padding:30px'>Save order</button></body>")
    s = http.server.ThreadingHTTPServer(("127.0.0.1", 8464), functools.partial(http.server.SimpleHTTPRequestHandler, directory=d)); threading.Thread(target=s.serve_forever, daemon=True).start()
def terminal(agent):
    n = "4 %s terminal" % agent.title(); id = P.cid(40 if agent == "claude" else 41); a = base("terminal-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window(); T = lambda: P.terminals(a.home, agent); choose(a, "Plan terminal", agent)
    plan(a, id, True); send(a, "QA464-T1"); t = got(a, agent, "QA464-T1"); say("chat turn", P.access(a.home, agent, t["pid"]), t)
    a.click("//summary[@aria-label='Workspace and application menu']"); time.sleep(1); a.shot("menu"); a.click("//*[@data-continue-in-terminal]"); time.sleep(2); a.shot("continue")
    a.until(T, 60, "terminal"); time.sleep(4); a.shot("terminal-plan"); a.xshot("terminal-plan"); a.dump("terminal-plan"); pid = T()[-1]; say("terminal", pid, P.flags(a.home, agent, pid), "db", saved(a, id), a.db("select mode from conversations where id=?", id))
    check(n + ", Plan on: it opens read-only", P.access(a.home, agent, pid) == P.READ, [P.access(a.home, agent, pid), P.flags(a.home, agent, pid)])
    palette(a, "plan"); a.until(lambda: saved(a, id)[0] == "default", 15, "Plan off"); a.shot("plan-off"); time.sleep(3)
    check(n + ", Plan off: the terminal stays open and is not replaced", T() == [pid] and P.alive(pid) and not P.ended(a.home, agent, pid), [T(), P.ended(a.home, agent, pid)])
    palette(a, "init"); time.sleep(8); a.shot("init"); a.xshot("init"); got_ = P.typed(a.home, agent)
    check(n + ", Plan off: /init reaches that terminal one time", len(got_) == 1 and got_[0][0] == pid and got_[0][1].startswith("Create or improve the AGENTS.md"), [(p, s[:80]) for p, s in got_])
    annotate(a); time.sleep(8); a.shot("annotation-sent"); a.xshot("annotation-sent"); got_ = P.typed(a.home, agent)
    check(n + ", Plan off: the browser annotation reaches that terminal one time", len([s for p, s in got_ if p == pid and "browser annotations on" in s and "QA464 annotation" in s]) == 1 and {p for p, _ in got_} == {pid}, [(p, s[:400]) for p, s in got_])
    check(n + ": still one terminal process, never stopped", T() == [pid] and P.alive(pid) and not P.ended(a.home, agent, pid), [T(), P.ended(a.home, agent, pid)]); say("chat prompts", [s[:120] for _, _, s in P.lines(a.home, agent) if s.startswith("prompt")]); a.kill()
def annotate(a):
    palette(a, "browser"); time.sleep(3); a.shot("browser"); a.click("//input[@aria-label='Browser address']"); x("key", "ctrl+a"); x("type", "--delay", "15", "http://127.0.0.1:8464/"); a.shot("browser-address"); x("key", "Return"); time.sleep(8)
    page = "//img[starts-with(@alt,'Browser preview of')]"; up = lambda: any(a.js(VIS + "return vis(arguments[0])", {lib.KEY: e}) for e in a.find(page))
    for _ in range(4):  # the first start of the browser can take longer than the 12 seconds that the app waits
        if up(): break
        a.shot("browser-not-up"); say("the page is not up, once more", a.js("return [...document.querySelectorAll('[role=alert]')].map(e=>e.innerText)")); window(); a.click("//input[@aria-label='Browser address']"); x("key", "ctrl+a"); x("type", "--delay", "15", "http://127.0.0.1:8464/"); x("key", "Return"); time.sleep(16)
    a.shot("browser-page"); a.dump("browser-page")
    a.click("//button[normalize-space(.)='Annotate' or @aria-label='Annotate']"); time.sleep(1.5); img = a.until(lambda: a.find(page), 20, "page image")[-1]; a.at(img); time.sleep(2); a.shot("annotate-click"); a.dump("annotate-click")
    NOTE = "QA464 annotation: make this bigger"; window(); a.click("//textarea[@placeholder='What should change here?']"); time.sleep(.5); x("type", "--delay", "15", NOTE); a.until(lambda: a.js("return document.querySelector('textarea[placeholder^=\"What should change\"]').value") == NOTE, 5, "the comment in its field"); a.click("//button[normalize-space(.)='Save annotation']"); time.sleep(2); a.shot("annotation-saved"); a.click("//button[normalize-space(.)='Send annotations to chat']")


# --- item 5
def queued(agent):
    n = "5 %s Full access" % agent.title(); id = P.cid(50); a = base("queued-" + agent, [(id, "Queued", agent, "skip_all", {}), P.OTHER]); open(a.home + "/.fake-%s-hold" % agent, "w").write("40"); a.start(); cases.ready(a); window(); choose(a, "Queued", agent)
    send(a, "QA464-Q1"); a.until(lambda: P.turn(a.home, agent, "QA464-Q1"), 60, "first turn"); time.sleep(3); send(a, "QA464-Q2"); time.sleep(2); u = cases.ui(a); a.shot("queued"); check(n + ": the second message waits in the queue", u["queue"] == ["QA464-Q2"] and u["running"], u)
    palette(a, "plan"); a.until(lambda: saved(a, id)[0] == "plan", 15, "Plan on"); a.shot("queued-plan-on"); early = P.turn(a.home, agent, "QA464-Q2"); check(n + ": the message was still in the queue when Plan went on", not early, early); os.remove(a.home + "/.fake-%s-hold" % agent); t1 = P.turn(a.home, agent, "QA464-Q1")[-1]
    if agent == "kimi":
        a.until(lambda: not cases.ui(a)["running"], 60, "end of the first turn"); time.sleep(8); a.shot("queued-refused"); u = cases.ui(a); check(n + ": the queued message, sent after Plan went on, is refused with the text, and it is not lost", visible(a, P.REFUSAL) and not P.turn(a.home, agent, "QA464-Q2") and (u["queue"] == ["QA464-Q2"] or value(a) == "QA464-Q2"), [u, value(a), visible(a, P.REFUSAL), P.turn(a.home, agent, "QA464-Q2")]); a.kill(); return
    a.until(lambda: P.turn(a.home, agent, "QA464-Q2"), 90, "queued message at the CLI"); time.sleep(4); a.shot("queued-sent"); t2 = P.turn(a.home, agent, "QA464-Q2"); acc = P.access(a.home, agent, t2[-1]["pid"])
    check(n + ": the first turn had full access", P.access(a.home, agent, t1["pid"]) == "full", P.flags(a.home, agent, t1["pid"])); check(n + ": the queued message, sent after Plan went on, runs read-only and one time", acc == P.READ and len(t2) == 1 and t2[-1]["pid"] != t1["pid"], [acc, P.flags(a.home, agent, t2[-1]["pid"]), t1, t2]); a.kill()


# --- item 6
def google(only):  # one app start for each agent: a hidden split pane keeps its menu in the page
    a = base("google-" + only.lower(), [(P.cid(60), "Start", "claude", "ask", {})]); a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window()
    agy = lambda: [l for l in (open(a.home + "/.qa/agy.log").read().splitlines() if os.path.exists(a.home + "/.qa/agy.log") else []) if " terminal " in l]
    for name, count, last in (("Gemini", lambda: len(P.terminals(a.home, "gemini")), lambda: P.flags(a.home, "gemini", P.terminals(a.home, "gemini")[-1])), ("Antigravity", lambda: len(agy()), lambda: agy()[-1])):
        if name != only: continue
        try:
            a.click("//button[@aria-label='New tab']"); time.sleep(1); a.shot("new-tab-menu"); a.click("//*[@role='menuitem'][contains(.,%s)]" % json.dumps(name)); a.until(count, 60, name + " terminal"); time.sleep(4); say(name, "before Plan:", last())
            palette(a, "plan"); time.sleep(1.5); say("plan rows", a.db("select title, mode, workflow_mode from conversations")); a.js(VIS + "document.querySelectorAll('[data-qa-now]').forEach(e=>e.removeAttribute('data-qa-now'));[...document.querySelectorAll('summary[aria-label=\"Split terminal right\"]')].filter(vis).at(-1).setAttribute('data-qa-now','1')"); a.click("//*[@data-qa-now]"); time.sleep(1); a.shot(name + "-split-menu"); c = count(); a.click("//*[@role='menuitem' or self::button][starts-with(normalize-space(.),%s)]" % json.dumps(name)); a.until(lambda: count() > c, 60, "second terminal"); time.sleep(4); a.shot(name + "-plan"); a.xshot(name + "-plan")
            check("6 %s, Plan on: a new terminal opens in plan mode" % name, re.search(r"--approval-mode[ =]plan|--mode=plan", last()), last())
        except Exception as e: say("ERROR", name, traceback.format_exc()); a.shot("error-" + name); a.dump("error-" + name); check("6 %s: finished" % name, False, str(e)[:300])
    a.kill()


if __name__ == "__main__":
    install(lib.DEFAULT); t = cases.template(); say("TEMPLATE", dict(zip([r[1] for r in t.db("pragma table_info(conversations)")], t.db("select * from conversations")[0]))); serve()
    JOBS = [(chat, "claude"), (chat, "codex"), (kimi,), (terminal, "claude"), (terminal, "codex"), (queued, "claude"), (queued, "codex"), (queued, "kimi"), (google, "Gemini"), (google, "Antigravity")]
    for j in JOBS:
        if not ONLY or j[0].__name__ in ONLY: run(*j)
    finish(CONTROL)
