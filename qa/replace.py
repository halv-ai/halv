"""QA of PR #482 in the real Linux app: the first send outside Plan mode replaces the read-only terminal. The main build is the control."""
from common import *
from focus_window import window
import re, threading
import cases, plan as B, plan_lib as P
from plan import choose, palette, plan, saved, value, visible, box
from surfaces_lib import VIS, x

CONTROL = lib.DEFAULT == "main"; ONLY = os.environ.get("QA_ONLY", "").split()
INIT = "Create or improve the AGENTS.md"
NOTICE = {"noid": "Halv cannot continue this read-only terminal outside Plan mode. The terminal stays open. Close it, then send again to start a new session.",
          "busy": "The terminal still runs a read-only turn from Plan mode. Wait for it to end or stop it, then send again.",
          "switch": "This terminal still runs on the account from before the switch. The terminal stays open. Select Restart or Keep old account in its account notice, then send again.",
          "permission": "The saved permission changed after this terminal got its account, so Halv cannot continue it with the new permission. Set the permission back, or close the terminal to start a new session. Then send again."}
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


# --- what the CLIs saw
def T(a, agent): return P.terminals(a.home, agent)
def session(a, agent, pid):
    """The CLI session of a terminal: from its arguments, or for Codex from the file that it saved."""
    s = P.argv(a.home, agent, pid) or []; k = next((i for i, v in enumerate(s) if v in ("--resume", "--session-id", "resume")), None)
    hit = re.search(UUID, " ".join(s[k:])) if k is not None else None
    return hit[0] if hit else next((l[8:] for p, _, l in P.lines(a.home, agent) if p == pid and l.startswith("rollout ")), None)
def resumed(a, agent, pid): return any(v in ("--resume", "resume") for v in P.argv(a.home, agent, pid) or [])
def kind(line):
    m = re.search(r"QA464 annotation: (\w+)", line)
    return "note:" + m[1] if m and "browser annotations on" in line else "init" if line.startswith(INIT) else line[:60]
def texts(a, agent, pid=None): return [(p, kind(s)) for p, s in P.typed(a.home, agent, pid)]
def signals(a, agent, pid): return [s for p, _, s in P.lines(a.home, agent) if p == pid and (s.startswith("signal") or s in ("exit", "terminal closed"))]
def config(a, pid): return next((s[7:] for p, _, s in P.lines(a.home, "claude") if p == pid and s.startswith("config ")), None)
def panes(a): return a.js(VIS + "return [...document.querySelectorAll('.terminal-pane')].filter(vis).map(e=>e.dataset.terminalSessionId||'?')")
def notices(a): return a.js(VIS + "return [...document.querySelectorAll('[role=alert],[role=status],.conversation-terminal-handoff-notice,.terminal-account-chip')].filter(vis).map(e=>e.innerText.trim()).filter(Boolean)")
def on_screen(a, text): return text in " ".join(a.text().split())
def rows_(a):
    cols = [r[1] for r in a.db("pragma table_info(agent_sessions)")]; want = [c for c in ("id", "agent_kind", "status", "cli_session_id", "plan_read_only", "pinned_account_id") if c in cols]
    return [dict(zip(want, r)) for r in a.db("select %s from agent_sessions where mode='terminal_embedded' order by created_at" % ",".join(want))]
def report(a, agent, when):
    say("STATE", when, json.dumps({"terminals": [{"pid": p, "session": session(a, agent, p), "access": P.access(a.home, agent, p), "resumed": resumed(a, agent, p), "alive": P.alive(p), "signals": signals(a, agent, p), "got": [k for _, k in texts(a, agent, p)]} for p in T(a, agent)],
        "panes": panes(a), "rows": rows_(a), "ui": cases.ui(a), "notices": notices(a)}, ensure_ascii=False))


# --- steps of the user
def ctl(a, **kw):
    for k, v in kw.items():
        p = "%s/.fake-%s" % (a.home, k.replace("_", "-"))
        if v is None: os.path.exists(p) and os.remove(p)
        else: open(p, "w").write(str(v))
def begin(name, convs, start=True):
    a = B.base(name, convs)
    if start: a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window()
    return a
def to_terminal(a, agent):
    n = len(T(a, agent)); a.click("//summary[@aria-label='Workspace and application menu']"); time.sleep(1); a.click("//*[@data-continue-in-terminal]")
    a.until(lambda: len(T(a, agent)) > n, 60, "terminal"); time.sleep(4); return T(a, agent)[-1]
def with_message(a, agent):
    """Without a CLI session, "Continue in terminal" opens no process. The next message of the composer opens it."""
    n = len(T(a, agent)); a.click("//summary[@aria-label='Workspace and application menu']"); time.sleep(1); a.click("//*[@data-continue-in-terminal]"); time.sleep(3); B.send(a, "QA464-T1")
    a.until(lambda: len(T(a, agent)) > n, 60, "terminal"); time.sleep(5); return T(a, agent)[-1]
def open_plan(a, id, title, agent, turn=True, access=P.READ):
    """Plan on, one chat turn (so a CLI session exists), then the terminal."""
    choose(a, title, agent); plan(a, id, True)
    if turn: B.send(a, "QA464-T1"); B.got(a, agent, "QA464-T1")
    p = (to_terminal if turn else with_message)(a, agent); a.shot("plan-terminal"); a.xshot("plan-terminal"); report(a, agent, "Plan terminal open")
    if access: check(a.name + ": the terminal opens read-only in Plan mode", P.access(a.home, agent, p) == P.READ, P.flags(a.home, agent, p))
    return p
def off(a, id): palette(a, "plan"); a.until(lambda: saved(a, id)[0] == "default", 15, "Plan off"); time.sleep(1.5)
def browser(a, note):
    """The browser view with one saved annotation. It covers the terminal panel."""
    palette(a, "browser"); time.sleep(3); page = "//img[starts-with(@alt,'Browser preview of')]"; up = lambda: any(a.js(VIS + "return vis(arguments[0])", {lib.KEY: e}) for e in a.find(page))
    for i in range(5):  # the first start of the browser can take longer than the app waits
        window(); a.click("//input[@aria-label='Browser address']"); x("key", "ctrl+a"); x("type", "--delay", "15", "http://127.0.0.1:8464/"); x("key", "Return"); time.sleep(8 if i == 0 else 14)
        if up(): break
        a.shot("browser-not-up")
    a.click("//button[normalize-space(.)='Annotate' or @aria-label='Annotate']"); time.sleep(1.5); a.at(a.until(lambda: a.find(page), 20, "page image")[-1]); time.sleep(2)
    text = "QA464 annotation: %s make this bigger" % note; window(); a.click("//textarea[@placeholder='What should change here?']"); time.sleep(.5); x("type", "--delay", "15", text)
    a.until(lambda: a.js("return document.querySelector('textarea[placeholder^=\"What should change\"]').value") == text, 5, "the comment in its field"); a.click("//button[normalize-space(.)='Save annotation']"); time.sleep(2); a.shot("annotation-saved")
def send_note(a): a.click("//button[normalize-space(.)='Send annotations to chat']")
def replaced(a, agent, old, want, before=None, wait=40, access="full", n=None):
    """The checks of one replacement. `want`: the texts, in order. `before`: the terminals before the send."""
    n = n or a.name; before = before if before is not None else [old]
    try: a.until(lambda: len(texts(a, agent)) >= len(want), wait, "%d texts at the CLI" % len(want))
    except AssertionError as e: say(str(e)[:200])
    time.sleep(6); a.shot("after-send"); a.xshot("after-send"); a.dump("after-send"); report(a, agent, "after the send"); new = [p for p in T(a, agent) if p not in before]; q = new[-1] if new else None
    check(n + ": the send opens exactly one new terminal", len(new) == 1, {"before": before, "new": new})
    check(n + ": the read-only terminal ended and got no text", not P.alive(old) and not texts(a, agent, old), {"alive": P.alive(old), "signals": signals(a, agent, old), "got": texts(a, agent, old)})
    check(n + ": the new terminal resumes the same CLI session", q and resumed(a, agent, q) and session(a, agent, q) == session(a, agent, old), [session(a, agent, old), q and session(a, agent, q), q and P.flags(a.home, agent, q)])
    check(n + ": the new terminal has the saved permission", q and P.access(a.home, agent, q) == access, q and P.flags(a.home, agent, q))
    check(n + ": each text arrives one time, in order, in the new terminal", [t for t in texts(a, agent)] == [(q, w) for w in want], {"want": want, "got": texts(a, agent)})
    alive = [p for p in T(a, agent) if P.alive(p)]; u = cases.ui(a)
    check(n + ": one live process and one pane for the CLI session, no queue left", alive == [q] and len(panes(a)) == 1 and not u["queue"], {"alive": alive, "panes": panes(a), "queue": u["queue"]})
    t = {s: at for p, at, s in P.lines(a.home, agent) if p == old}; end = max((at for s, at in t.items() if s == "exit"), default=None); born = next((at for p, at, s in P.lines(a.home, agent) if p == q and s.startswith("argv")), None)
    if end and born: check(n + ": the old process ended before the new one started", end <= born, [end, born])
    return q


# --- item 1
def first(agent):
    id = P.cid(10); a = begin("1-first-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent); off(a, id); time.sleep(3)
    check(a.name + ": Plan off alone does not stop the terminal", T(a, agent) == [p] and P.alive(p) and not signals(a, agent, p), [T(a, agent), signals(a, agent, p)]); a.shot("plan-off")
    palette(a, "init"); q = replaced(a, agent, p, ["init"]); browser(a, "one"); send_note(a); time.sleep(10); a.shot("annotation"); a.xshot("annotation"); report(a, agent, "after the annotation")
    check(a.name + ": the annotation arrives one time in the same new terminal", texts(a, agent) == [(q, "init"), (q, "note:one")] and q and P.alive(q) and not signals(a, agent, q) and T(a, agent) == [p, q], [texts(a, agent), T(a, agent)]); a.kill()
def fresh(agent):
    """A terminal without an earlier chat turn: Halv learns the session id from the terminal itself."""
    id = P.cid(11); a = begin("1-no-turn-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent, turn=False); off(a, id); palette(a, "init")
    replaced(a, agent, p, ["init"]); a.kill()
def buttons(a, name): return a.js(VIS + "return [...document.querySelectorAll('button')].filter(e=>vis(e)&&e.innerText.trim()===arguments[0]).map(e=>e.closest('.terminal-pane')?.dataset.terminalSessionId||'?')", name)
def leftover(agent):
    """The pane of the old terminal after the send: another tab and back, then its Resume button."""
    id = P.cid(12); a = begin("1-old-pane-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent); off(a, id); palette(a, "init"); a.until(lambda: texts(a, agent), 40, "text at the CLI"); time.sleep(6); a.shot("after-send"); report(a, agent, "after the send")
    check(a.name + ": one pane after the send", len(panes(a)) == 1, panes(a)); B.tab(a, "Other"); time.sleep(2); B.tab(a, "Plan terminal"); time.sleep(5); a.shot("tab-and-back"); a.xshot("tab-and-back"); a.dump("tab-and-back"); report(a, agent, "another tab and back")
    check(a.name + ": one pane after another tab and back", len(panes(a)) == 1, panes(a)); r = buttons(a, "Resume"); say("Resume buttons", r)
    if r:
        a.js(VIS + "[...document.querySelectorAll('button')].filter(e=>vis(e)&&e.innerText.trim()==='Resume')[0].setAttribute('data-qa-resume','1')"); a.click("//*[@data-qa-resume]"); time.sleep(12); a.shot("resumed"); a.xshot("resumed"); report(a, agent, "Resume clicked"); live = [q for q in T(a, agent) if P.alive(q)]
        check(a.name + ": Resume in the old pane does not start a second process of the live CLI session", len(live) == 1, [(q, session(a, agent, q), P.access(a.home, agent, q)) for q in live])
    a.kill()


# --- item 2
def panel(agent, wait):
    id = P.cid(20); a = begin("2-panel-closed-%s-%ds" % (agent, wait), [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent); off(a, id); browser(a, "one"); ctl(a, tui_exit=wait)
    n = panes(a); check(a.name + ": the terminal panel is closed before the send", not n, n); send_note(a); time.sleep(1); a.shot("just-sent"); replaced(a, agent, p, ["note:one"]); a.kill()


# --- item 3
def burst(agent):
    id = P.cid(30); a = begin("3-three-sends-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent); off(a, id); browser(a, "two"); ctl(a, tui_exit=8, tui_boot=12); at = []; now = lambda: at.append(time.strftime("%H:%M:%S"))
    palette(a, "init"); now(); x("key", "Escape"); time.sleep(.4); send_note(a); now(); palette(a, "init"); now(); x("key", "Escape"); a.shot("third-sent"); report(a, agent, "three sends"); q = replaced(a, agent, p, ["init", "note:two", "init"], wait=90)
    ready = next((t for r, t, s in P.lines(a.home, agent) if r == q and s == "terminal ready"), None); check(a.name + ": the three sends were before the new terminal was ready", ready and at[-1] <= ready, {"sent": at, "ready": ready}); a.kill()


# --- item 4
PNG = "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGN44OBAFcQwatCoQaMGjRo0atCoQQNvEAAtwBguo21FBwAAAABJRU5ErkJggg=="
def image(a):
    a.js("""const i=[...document.querySelectorAll('input[type=file]')].find(e=>e.accept.includes('image/png')),b=Uint8Array.from(atob(arguments[0]),c=>c.charCodeAt(0)),d=new DataTransfer();
      d.items.add(new File([b],'qa-image.png',{type:'image/png'}));i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}))""", PNG)
def images(a): return a.js(VIS + "return [...document.querySelectorAll('button[aria-label^=\"Remove qa-image\"]')].filter(vis).length")
def noid():
    agent = "codex"; id = P.cid(40); a = begin("4-no-session-id", [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER], start=False); ctl(a, codex_norollout=1); a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window(); D = "QA464 my unsent draft"
    p = open_plan(a, id, "Plan terminal", agent, turn=False); check(a.name + ": the read-only terminal has no session id", not (rows_(a) and rows_(a)[-1]["cli_session_id"]), rows_(a)); off(a, id)
    # The composer is on the screen only after a refusal. So one text is refused first and leaves the queue again.
    palette(a, "init"); time.sleep(5); a.shot("first-refused"); report(a, agent, "first text refused"); check(a.name + ": the first text is refused and waits one time in the queue", len(cases.ui(a)["queue"]) == 1 and T(a, agent) == [p] and not texts(a, agent), [cases.ui(a), T(a, agent)])
    a.click("//button[@aria-label='Remove queued message']"); a.until(lambda: not cases.ui(a)["queue"], 10, "empty queue"); box(a); x("type", "--delay", "12", D); image(a); a.until(lambda: images(a) == 1, 10, "image in the composer"); time.sleep(2); a.shot("draft-and-image"); browser(a, "one"); send_note(a)
    seen = 0
    for _ in range(20): seen += on_screen(a, NOTICE["noid"]); seen == 1 and a.shot("notice"); time.sleep(.5)
    time.sleep(3); a.shot("refused"); a.xshot("refused"); a.dump("refused"); report(a, agent, "refused"); u = cases.ui(a)
    check(a.name + ": the terminal stays open, with no signal and no text", T(a, agent) == [p] and P.alive(p) and not signals(a, agent, p) and not texts(a, agent), [T(a, agent), signals(a, agent, p), texts(a, agent)])
    check(a.name + ": the notice is on the screen", seen > 0, {"times seen in 10 s": seen, "still there": on_screen(a, NOTICE["noid"]), "notices": notices(a)})
    check(a.name + ": the annotation waits one time in the queue", len(u["queue"]) == 1 and "annotation" in u["queue"][0], u["queue"])
    check(a.name + ": the text and the image of the composer did not change", u["box"] == D and images(a) == 1, [u["box"], images(a)])
    time.sleep(15); report(a, agent, "15 s later"); check(a.name + ": nothing goes out later by itself", T(a, agent) == [p] and P.alive(p) and not texts(a, agent) and cases.ui(a)["queue"] == u["queue"], [T(a, agent), texts(a, agent), cases.ui(a)["queue"]]); a.kill()


# --- item 5
def busy(agent):
    id = P.cid(50); a = begin("5-open-turn-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent); off(a, id); ctl(a, **{"busy_" + agent: 1}); time.sleep(5); a.shot("busy"); palette(a, "init"); time.sleep(6)
    a.shot("refused"); a.xshot("refused"); a.dump("refused"); report(a, agent, "refused"); u = cases.ui(a)
    check(a.name + ": the open turn is not stopped", T(a, agent) == [p] and P.alive(p) and not signals(a, agent, p) and not texts(a, agent), [T(a, agent), signals(a, agent, p), texts(a, agent)])
    check(a.name + ": the notice about the open turn is on the screen", on_screen(a, NOTICE["busy"]), notices(a)); check(a.name + ": the text waits one time in the queue", len(u["queue"]) == 1 and u["queue"][0].startswith(INIT), u["queue"])
    ctl(a, **{"busy_" + agent: None}); time.sleep(5); report(a, agent, "turn ended")
    check(a.name + ": the end of the turn alone sends nothing", T(a, agent) == [p] and P.alive(p) and not texts(a, agent), [T(a, agent), texts(a, agent)])
    B.send(a, "QA464 again"); a.shot("sent-again")
    try: a.until(lambda: len(T(a, agent)) > 1 and texts(a, agent), 40, "text at a new terminal")
    except AssertionError as e: say(str(e)[:200])
    time.sleep(12); a.shot("after-send"); a.xshot("after-send"); report(a, agent, "sent again"); new = [q for q in T(a, agent) if q != p]; got = [k for _, k in texts(a, agent)]
    check(a.name + ": after the turn, the next send replaces the terminal", len(new) == 1 and not P.alive(p) and session(a, agent, new[0]) == session(a, agent, p) and P.access(a.home, agent, new[0]) == "full" and {q for q, _ in texts(a, agent)} == set(new), [T(a, agent), P.alive(p)])
    say("INFO the texts after the refusal (#4025 is known):", got, "queue", cases.ui(a)["queue"], "box", value(a) if a.find(BOX) else None); a.kill()
def other():
    id = P.cid(51); agent = "claude"; a = begin("5-other-agent-pane", [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent)
    a.js(VIS + "[...document.querySelectorAll('summary[aria-label=\"Split terminal right\"]')].filter(vis).at(-1).setAttribute('data-qa-now','1')"); a.click("//*[@data-qa-now]"); time.sleep(1); a.shot("split-menu"); a.click("//*[@role='menuitem' or self::button][starts-with(normalize-space(.),'Codex')]"); a.until(lambda: T(a, "codex"), 60, "Codex pane"); time.sleep(4); c = T(a, "codex")[-1]
    a.shot("two-panes"); a.xshot("two-panes"); say("codex pane", P.flags(a.home, "codex", c)); off(a, id); palette(a, "init")
    try: a.until(lambda: texts(a, agent) or texts(a, "codex"), 40, "text at a CLI")
    except AssertionError as e: say(str(e)[:200])
    time.sleep(6); a.shot("after-send"); a.xshot("after-send"); report(a, agent, "claude"); report(a, "codex", "codex"); new = [q for q in T(a, agent) if q != p]
    check(a.name + ": the Claude terminal is replaced one time and gets the text", len(new) == 1 and not P.alive(p) and texts(a, agent) == [(new[0], "init")] and session(a, agent, new[0]) == session(a, agent, p) and P.access(a.home, agent, new[0]) == "full", [T(a, agent), texts(a, agent)])
    check(a.name + ": the Codex pane keeps its process, with no signal and no text", T(a, "codex") == [c] and P.alive(c) and not signals(a, "codex", c) and not texts(a, "codex"), [T(a, "codex"), signals(a, "codex", c), texts(a, "codex")])
    check(a.name + ": both panes are on the screen", len(panes(a)) == 2, panes(a)); a.kill()


# --- item 6
def again(a, agent, title):
    """Opens the profile again and waits for its terminal."""
    n = len(T(a, agent)); a.start(); time.sleep(6); window(); a.shot("reopened")
    try: a.until(lambda: len(T(a, agent)) > n, 30, "terminal after the start")
    except AssertionError as e: say(str(e)[:200])
    time.sleep(5); a.shot("reopened-terminal"); a.xshot("reopened-terminal"); a.dump("reopened"); report(a, agent, "reopened"); return T(a, agent)[-1]
def reopen(agent, how):
    id = P.cid(60); a = begin("6-reopen-%s-%s" % (how, agent), [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); p = open_plan(a, id, "Plan terminal", agent); getattr(a, how)(); time.sleep(2); say("old terminal after the end of the app", p, "alive", P.alive(p), signals(a, agent, p))
    if P.alive(p): os.kill(p, 9)
    r = again(a, agent, "Plan terminal"); check(a.name + ": the app opens the terminal again, read-only, in the same session", r != p and P.access(a.home, agent, r) == P.READ and session(a, agent, r) == session(a, agent, p), P.flags(a.home, agent, r))
    b = T(a, agent); off(a, id); palette(a, "init"); replaced(a, agent, r, ["init"], before=b); a.kill()
def old(agent):
    """A profile that 1.12.1 made, with a Plan terminal that 1.12.1 opened. Then the PR build opens it."""
    install("old"); id = P.cid(61); a = begin("6-from-1.12.1-" + agent, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER]); say("version", a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')")); cols = lambda: [r[1] for r in a.db("pragma table_info(agent_sessions)")]
    p = open_plan(a, id, "Plan terminal", agent, access=None); check(a.name + ": the profile of 1.12.1 does not have the new column", "plan_read_only" not in cols(), cols()); a.quit(); time.sleep(2); say("old terminal after the end of the app", p, "alive", P.alive(p))
    if P.alive(p): os.kill(p, 9)  # 1.12.1 opens it with write access, and a live one stays as it is
    install("head"); r = again(a, agent, "Plan terminal")
    check(a.name + ": the PR build adds the column to the profile", "plan_read_only" in cols(), cols()); check(a.name + ": the app opens the terminal again, read-only, in the same session", r != p and P.access(a.home, agent, r) == P.READ and session(a, agent, r) == session(a, agent, p), P.flags(a.home, agent, r))
    b = T(a, agent); off(a, id); palette(a, "init"); replaced(a, agent, r, ["init"], before=b); a.kill()


# --- item 7, with a second account that is only a fixture
SECOND = "00000482-0000-4000-8000-000000000002"
def second(a):
    d = "%s/accounts/claude/%s" % (a.data, SECOND); os.makedirs(d + "/home", mode=0o700, exist_ok=True); json.dump({"version": 1, "provider": "claude", "id": SECOND}, open(d + "/account.json", "w"))
    json.dump({"oauthAccount": {"emailAddress": "second@halv-qa.invalid", "accountUuid": SECOND, "organizationUuid": "00000000-0000-4000-8000-000000000002", "organizationName": "Halv QA second"}}, open(d + "/home/.claude.json", "w"))
    # As an account that Halv added: a login (a made-up value, valid for no service) and the conversations of the system folder.
    f = d + "/home/.credentials.json"; json.dump({"claudeAiOauth": {"accessToken": "qa-fixture-not-a-token", "expiresAt": 4102444800000}}, open(f, "w")); os.chmod(f, 0o600)
    shared = a.home + "/.claude/projects"; os.makedirs(shared, exist_ok=True); os.path.lexists(d + "/home/projects") or os.symlink(shared, d + "/home/projects"); return d + "/home"
def account(answer):
    agent = "claude"; id = P.cid(70); a = begin("7-account-switch-" + answer, [(id, "Plan terminal", agent, "skip_all", {}), P.OTHER], start=False); home = second(a); a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window()
    call = lambda cmd, **k: a.ajs("return await window.__TAURI_INTERNALS__.invoke(a[0],a[1])", cmd, k); say("accounts", json.dumps(call("wallet_list"))[:900]); p = open_plan(a, id, "Plan terminal", agent)
    say("switch", json.dumps(call("wallet_select", provider="claude", accountId=SECOND))[:900]); time.sleep(4); a.shot("switched"); a.xshot("switched"); report(a, agent, "switched"); off(a, id); palette(a, "init"); time.sleep(6); a.shot("refused"); a.xshot("refused"); a.dump("refused"); report(a, agent, "refused"); u = cases.ui(a)
    check(a.name + ": the switch without an answer: the terminal stays, and the notice asks for the answer", T(a, agent) == [p] and P.alive(p) and not texts(a, agent) and on_screen(a, NOTICE["switch"]), [T(a, agent), notices(a)]); check(a.name + ": the text waits one time in the queue", len(u["queue"]) == 1 and u["queue"][0].startswith(INIT), u["queue"])
    a.click("//section[contains(@class,'terminal-account-chip')]//button[normalize-space(.)='%s']" % ("Keep old account" if answer == "keep" else "Restart")); time.sleep(8); a.shot("answered"); report(a, agent, "answered"); b = T(a, agent)
    if not texts(a, agent): B.send(a, "QA464 again")
    try: a.until(lambda: texts(a, agent), 40, "text at the CLI")
    except AssertionError as e: say(str(e)[:200])
    time.sleep(12); a.shot("after-send"); a.xshot("after-send"); report(a, agent, "after the send"); alive = [q for q in T(a, agent) if P.alive(q)]; q = alive[-1] if alive else None; want = "system" if answer == "keep" else home
    check(a.name + ": one live terminal, same session, saved permission, on the right account", len(alive) == 1 and q != p and session(a, agent, q) == session(a, agent, p) and P.access(a.home, agent, q) == "full" and config(a, q) == want, {"alive": alive, "config": q and config(a, q), "want": want, "flags": q and P.flags(a.home, agent, q)})
    check(a.name + ": no text reached a read-only terminal", all(P.access(a.home, agent, r) == "full" for r, _ in texts(a, agent)) and texts(a, agent), texts(a, agent)); say("INFO texts", texts(a, agent), "queue", cases.ui(a)["queue"])
    if answer == "keep": pinned(a, id, agent, q)
    a.kill()
def pinned(a, id, agent, t):
    """The kept terminal is pinned to its account and permission. Plan on, the app opens again, the saved permission changes, Plan off, send."""
    n = "7-pinned-permission"; r0 = [{k: r.get(k) for k in ("id", "status", "pinnedAccountId", "cliSessionId")} for r in a.ajs("return await window.__TAURI_INTERNALS__.invoke('agent_session_list')") if r.get("status") == "running"]; say("pinned row", r0)
    if not (r0 and r0[-1].get("pinnedAccountId")): check(n + ": the kept terminal is pinned", False, r0); return
    palette(a, "plan"); a.until(lambda: saved(a, id)[0] == "plan", 15, "Plan on"); a.quit(); time.sleep(2)
    if P.alive(t): os.kill(t, 9)
    c = sqlite3.connect(a.db_path); c.execute("update conversations set approval_policy_override='ask' where id=?", (id,)); c.commit(); c.close()
    r = again(a, agent, "Plan terminal"); b = T(a, agent); say("pinned terminal reopened", P.flags(a.home, agent, r), rows_(a)); count = len(texts(a, agent)); off(a, id); palette(a, "init"); time.sleep(7); a.shot("pinned-refused"); a.xshot("pinned-refused"); a.dump("pinned-refused"); report(a, agent, "pinned, other permission")
    check(n + ": the terminal stays open and gets no text, and the notice names the permission", T(a, agent) == b and P.alive(r) and len(texts(a, agent)) == count and on_screen(a, NOTICE["permission"]), [T(a, agent), notices(a), texts(a, agent)[count:]])
    check(n + ": the text waits in the queue", len(cases.ui(a)["queue"]) == 1, cases.ui(a)["queue"])


JOBS = [(first, "claude"), (first, "codex"), (fresh, "claude"), (fresh, "codex"), (leftover, "claude"), (leftover, "codex"), (panel, "claude", 0), (panel, "claude", 2), (panel, "codex", 0), (panel, "codex", 2), (burst, "claude"), (burst, "codex"), (noid,), (busy, "claude"), (busy, "codex"), (other,),
        (reopen, "claude", "quit"), (reopen, "claude", "kill"), (reopen, "codex", "quit"), (reopen, "codex", "kill"), (old, "claude"), (old, "codex"), (account, "keep"), (account, "restart")]
if __name__ == "__main__":
    install("old" if ONLY == ["old"] else lib.DEFAULT); cases.template(); B.serve()
    for j in JOBS:
        if not ONLY or j[0].__name__ in ONLY: run(*j)
    finish(CONTROL)
