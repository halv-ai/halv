"""Terminals that stay open across a close and an update, a Retry that is stopped, and a terminal outside Plan mode."""
import sqlite3
from plan import *
from surfaces_lib import new_terminal, typed

NEW = "//button[@aria-label='New tab']"
TABS = "return [...document.querySelectorAll('[data-workspace-tab-key]')].map(e=>[e.getAttribute('data-workspace-tab-key'),(e.getAttribute('aria-label')||e.innerText||'').trim()])"
TERM = VIS + "const t=[...document.querySelectorAll('.terminal-pane')].filter(vis).at(-1)?.querySelector('.xterm-helper-textarea');t?.focus();return !!t"
sh = lambda *c: subprocess.run(c, capture_output=True, text=True).stdout


def line(a, text):
    window(); time.sleep(.4); a.until(lambda: a.js(TERM), 20, "a terminal on the screen"); time.sleep(.3); typed(text); time.sleep(1.5)


def procs(): return [l for l in sh("ps", "-eo", "pid,ppid,args").splitlines() if re.search(r"/usr/bin/halv|/tmp/qa-app/|/tmp/\.mount_|/\.qa/|bash$|bash -", l)]
def read(p): return open(p).read().strip() if os.path.exists(p) else None
def content(a): return {"projects": a.db("select id,name,root_path from projects order by id"), "conversations": a.db("select id,title,project_id,draft from conversations order by id"), "messages": a.db("select conversation_id,role,content from messages order by rowid")}


def again(a, n, tabs, shell, tui, label):
    """Both terminals are back, and each one takes a typed line."""
    new = a.js(TABS); say(label, "tabs", json.dumps(new)); say(label, "processes", json.dumps(procs()))
    check(n + ": the same tabs are back in the same order", [k for k, _ in new] == [k for k, _ in tabs], {"before": tabs, "after": new})
    a.click("//*[@data-workspace-tab-key=%s]" % json.dumps(shell["key"])); time.sleep(4); a.shot(label + "-shell")
    f = a.home + "/" + label + ".txt"; line(a, "echo ${MARK:-new-shell}:$$ > " + f); r = read(f); a.shot(label + "-shell-typed")
    check(n + ": the shell takes a typed command", r is not None, r)
    if shell["lives"]: check(n + ": it is the same shell, with its variables", r == "qa4062:%d" % shell["pid"], [r, shell["pid"]])
    a.click("//*[@data-workspace-tab-key=%s]" % json.dumps(tui["key"])); time.sleep(4); a.shot(label + "-agent"); word = "hello-" + label
    if not tui["lives"]:
        b = "//button[normalize-space()='Resume']"; saved = bool(a.find(b)); check(n + ": a stopped terminal agent says that it is saved and offers Resume", saved, a.js("return document.body.innerText")[-300:])
        if saved: a.click(b); time.sleep(6); a.shot(label + "-agent-resumed")
    line(a, word); g = [(p, s) for p, s in P.typed(a.home, "gemini") if word in s]; a.shot(label + "-agent-typed")
    check(n + ": the terminal agent takes a typed line, once", len(g) == 1, [P.typed(a.home, "gemini"), P.lines(a.home, "gemini")[-4:]])
    if tui["lives"]: check(n + ": it is the same agent process, never stopped", bool(g) and g[0][0] == tui["pid"] and not P.ended(a.home, "gemini", tui["pid"]), [g, tui["pid"], P.ended(a.home, "gemini", tui["pid"])])


def carry(how):
    """1.12.1 closes with two open terminals, then the build under test starts in the same place."""
    n = "terminals across the update, %s" % how; install("old"); cases.template(); sweep()
    a = base("carry-" + how.replace(" ", "-"), [(P.cid(70), "Keep chat", "claude", "ask", {"draft": "QA4062 draft"})]); a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window()
    v = a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"); check(n + ": 1.12.1 opens the terminals", v == "1.12.1", v)
    k0 = {k for k, _ in a.js(TABS)}; new_terminal(a); line(a, "MARK=qa4062; echo $$ > ~/shell.pid"); shell = {"pid": int(a.until(lambda: read(a.home + "/shell.pid"), 15, "pid of the shell"))}
    k1 = {k for k, _ in a.js(TABS)}; shell["key"] = (k1 - k0).pop()
    a.click(NEW); time.sleep(1); a.click("//*[@role='menuitem'][contains(.,'Gemini')]"); a.until(lambda: P.terminals(a.home, "gemini"), 60, "agent terminal"); time.sleep(4)
    tui = {"pid": P.terminals(a.home, "gemini")[-1], "key": ({k for k, _ in a.js(TABS)} - k1).pop()}; line(a, "hello-before"); a.shot("old-agent")
    check(n + ": both take input before the close", any("hello-before" in s for _, s in P.typed(a.home, "gemini")), P.typed(a.home, "gemini"))
    tabs = a.js(TABS); data = content(a); say("tabs", json.dumps(tabs)); time.sleep(2)
    if how == "SIGKILL": a.kill()
    else: check(n + ": 1.12.1 quits by itself", a.quit())
    if how == "restart of the computer": sweep(); [os.kill(p, 9) for p in (shell["pid"], tui["pid"]) if P.alive(p)]; time.sleep(1)
    shell["lives"], tui["lives"] = P.alive(shell["pid"]), P.alive(tui["pid"]); say("after the close", json.dumps(procs()), "shell lives", shell["lives"], "agent lives", tui["lives"])
    install(lib.DEFAULT); a.start(); time.sleep(12); a.shot("opened"); a.xshot("opened"); a.dump("opened")
    v = a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"); check(n + ": the build under test opens the profile", v == ("1.12.1" if CONTROL else "1.13.0"), v)
    check(n + ": project, history and draft are the same", content(a) == data, content(a)); again(a, n, tabs, shell, tui, "first-start")
    # Once more, now from the build under test to itself.
    pid = int(read(a.home + "/first-start.txt").split(":")[1]); shell.update(pid=pid); tui["pid"] = P.terminals(a.home, "gemini")[-1]; tabs = a.js(TABS)
    check(n + ": the build under test quits by itself", a.quit()); mark = (read(a.home + "/first-start.txt") or "").startswith("qa4062"); shell["lives"] = mark and P.alive(pid); tui["lives"] = P.alive(tui["pid"])
    a.start(); time.sleep(12); again(a, n + ", second start", tabs, shell, tui, "second-start")
    bad = [l for l in open(a.out + "/app.log", errors="replace") if "panicked" in l]; check(n + ": no panic", not bad, bad[:3]); a.quit()


def retry(agent):
    """Regenerate that the user stops before the first word keeps the old reply. The next one replaces it."""
    n = "Retry, " + agent.title(); id = P.cid(80); a = base("retry-" + agent, [(id, "Retry", agent, "ask", {}), P.OTHER]); a.start(); cases.ready(a); window(); choose(a, "Retry", agent); before = msgs(a, id); say("before", before)
    slow = a.home + "/" + (".fake-claude-delay" if agent == "claude" else ".fake-codex-delay"); stop = "//button[@aria-label='Stop response']"
    def idle(): a.until(lambda: not cases.ui(a)["running"], 60, "end of the turn"); time.sleep(2)
    for label, wait in (("stopped while the agent thinks", 1.5), ("stopped again", 1.5), ("stopped at once", 0)):
        open(slow, "w").write("25"); c = len(P.turn(a.home, agent, P.SEED + "-0")); regenerate(a); a.until(lambda: a.find(stop), 15, "Stop")
        if wait: a.until(lambda: len(P.turn(a.home, agent, P.SEED + "-0")) > c, 40, "the prompt at the CLI"); time.sleep(wait)
        a.shot(label.replace(" ", "-") + "-running"); a.click(stop); idle(); a.shot(label.replace(" ", "-"))
        check("%s %s: the old reply is back in the history and on the screen" % (n, label), msgs(a, id) == before and visible(a, "Old answer 0"), [msgs(a, id), visible(a, "Old answer 0")])
    os.remove(slow); a.quit(); a.start(); cases.ready(a); window(); choose(a, "Retry", agent); a.shot("reopened"); check(n + ": the old reply is there after a reopen", msgs(a, id) == before and visible(a, "Old answer 0"), msgs(a, id))
    regenerate(a); time.sleep(1); a.until(lambda: "QA fixture answer" in msgs(a, id)[-1][1], 60, "new reply"); idle(); m = msgs(a, id); a.shot("new-reply")
    check(n + ": the next Retry gives one new reply in the place of the old one", [r for r, _ in m] == ["user", "assistant"] and "QA fixture answer" in m[1][1] and not visible(a, "Old answer 0"), m)
    send(a, "QA464-AFTER"); got(a, agent, "QA464-AFTER"); m = msgs(a, id); check(n + ": a message after it gets its reply", [r for r, _ in m] == ["user", "assistant"] * 2, m); a.kill()


def refused(agent):
    """A Retry that Halv refuses keeps the old reply in the history and on the screen, without a reload."""
    n = "Refused Retry, " + agent.title(); id = P.cid(81); a = base("refused-" + agent, [(id, "Retry", agent, "ask", {}), P.OTHER]); a.start(); cases.ready(a); window(); choose(a, "Retry", agent); before = msgs(a, id); say("before", before)
    def put(col, value):
        c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None)
        try:
            old = c.execute("select %s from conversations where id=?" % col, (id,)).fetchone()[0]; c.execute("update conversations set %s=? where id=?" % col, (value, id)); return old
        finally: c.close()
    def idle(): time.sleep(1); a.until(lambda: not cases.ui(a)["running"], 60, "end of the turn"); time.sleep(2)
    for label, col, value in (("conversation that cannot be read", "title", b"\xff"), ("account that does not exist", "subscription_account_id", "qa-missing-account")):
        c = len(P.turn(a.home, agent, P.SEED + "-0")); old = put(col, value)
        try: regenerate(a); idle()
        finally: put(col, old)
        slug = label.replace(" ", "-"); a.shot(slug); m = msgs(a, id); sent = len(P.turn(a.home, agent, P.SEED + "-0")) - c
        al = a.js("return [...document.querySelectorAll('[role=alert]')].filter(e=>e.offsetParent).map(e=>e.innerText.slice(0,300))"); say(slug, "sent", sent, "alerts", json.dumps(al), "history", m)
        check("%s, %s: Halv refuses it, nothing goes to the agent" % (n, label), sent == 0 and bool(al), [sent, al])
        check("%s, %s: the old reply is in the history and on the screen" % (n, label), m == before and visible(a, "Old answer 0"), [m, visible(a, "Old answer 0")])
        if m != before: break
    else:
        regenerate(a); time.sleep(1); a.until(lambda: "QA fixture answer" in msgs(a, id)[-1][1], 60, "new reply"); idle(); m = msgs(a, id); a.shot("new-reply")
        check(n + ": the next Retry works and replaces the old reply", [r for r, _ in m] == ["user", "assistant"] and not visible(a, "Old answer 0"), m)
    a.kill()


ERR = r"Invalid column type|could not find this|saved subscription route|SQLite error"


def after_refusal(agent, how):
    """Which Retry works after a refusal. `title`: the row cannot be read. `account`: the pinned account is not there.
    `loaded`: the app opens with that account, and only the file is corrected, so the app still holds the old value."""
    n = "After a refusal, %s, %s" % (agent.title(), how); id = P.cid(82); a = base("after-%s-%s" % (agent, how), [(id, "Retry", agent, "ask", {}), P.OTHER]); button = "//button[normalize-space(.)='Regenerate']"
    col, value = ("title", b"\xff") if how == "title" else ("subscription_account_id", "qa-missing-account")
    def put(v):
        c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None)
        try: old = c.execute("select %s from conversations where id=?" % col, (id,)).fetchone()[0]; c.execute("update conversations set %s=? where id=?" % col, (v, id)); return old
        finally: c.close()
    def act(name):
        """Retry, or a typed message when no Retry button is left. Returns what the user sees."""
        b = bool(a.find(button)); tok = P.SEED + "-0" if b else "QA464-" + name.upper(); c = len(P.turn(a.home, agent, tok)); account = a.db("select subscription_account_id from conversations where id=?", id)[0][0]
        if b: regenerate(a)
        else: send(a, tok)
        time.sleep(1); a.until(lambda: not cases.ui(a)["running"], 60, "end of the turn"); time.sleep(2.5); m = msgs(a, id); a.shot(name)
        err = [l for l in a.js("return document.body.innerText").splitlines() if re.search(ERR, l)]; r = {"by": "Retry" if b else "typed message", "account_in_file": account, "at_cli": len(P.turn(a.home, agent, tok)) - c, "error": err, "old_reply": [x for _, x in m].count("Old answer 0 of the fixture"), "old_reply_shown": visible(a, "Old answer 0"), "answer": "QA fixture answer" in m[-1][1], "history": m}
        say("STEP", n, name, json.dumps(r)); return r
    old = put(value) if how == "loaded" else None
    a.start(); cases.ready(a); window(); choose(a, "Retry", agent); steps = []
    if how == "loaded": put(old)
    else:
        old = put(value)
        try: r = act("refused")
        finally: put(old)
        check(n + ": the refusal is on the screen, nothing goes to the agent", r["at_cli"] == 0 and bool(r["error"]), r); check(n + ": the old reply stays", r["old_reply"] == 1 and r["old_reply_shown"], r)
    for i in (1, 2, 3):
        r = act("next-%d" % i); steps.append("answer" if r["answer"] and r["at_cli"] == 1 else "refused: %s" % r["error"] if r["error"] else "nothing"); say("RESULT", n, "try", i, "by", r["by"], steps[-1])
        if steps[-1] == "answer": break
    check(n + ": a later try gets the answer, in the same app run", steps[-1] == "answer", steps); a.kill()


def outside(agent, policy):
    """"Continue in terminal" without Plan mode has the access of the conversation."""
    n = "%s terminal outside Plan, %s" % (agent.title(), P.NAME[policy]); id = P.cid(90); a = base("outside-%s-%s" % (agent, policy), [(id, "Normal terminal", agent, policy, {}), P.OTHER]); a.start(); a.flags(**{"halv.agent-terminal-app": "built-in"}); cases.ready(a); window(); choose(a, "Normal terminal", agent)
    send(a, "QA464-N1"); t = got(a, agent, "QA464-N1"); say("chat turn", P.access(a.home, agent, t["pid"])); check(n + ": the chat turn has the saved access", P.access(a.home, agent, t["pid"]) == P.SAVED[policy], P.flags(a.home, agent, t["pid"]))
    a.click(MENU); time.sleep(1); a.click("//*[@data-continue-in-terminal]"); a.until(lambda: P.terminals(a.home, agent), 60, "terminal"); time.sleep(4); a.shot("terminal"); pid = P.terminals(a.home, agent)[-1]; acc = P.access(a.home, agent, pid)
    check(n + ": the terminal is not read-only, it has the saved access", acc == P.SAVED[policy] or (policy == "ask" and acc == "no flag"), [acc, P.argv(a.home, agent, pid)])
    line(a, "hello-normal"); check(n + ": the terminal takes a typed line", any("hello-normal" in s for p, s in P.typed(a.home, agent) if p == pid), P.typed(a.home, agent)); a.kill()


MENU = "//summary[@aria-label='Workspace and application menu']"
if __name__ == "__main__":
    JOBS = [(carry, "quit"), (carry, "SIGKILL"), (carry, "restart of the computer"), (retry, "claude"), (retry, "codex"), (refused, "claude"), (refused, "codex"), *[(after_refusal, g, h) for g in ("claude", "codex") for h in ("title", "account", "loaded")], (outside, "claude", "ask"), (outside, "claude", "skip_all"), (outside, "codex", "ask"), (outside, "codex", "skip_all")]
    JOBS = [j for j in JOBS if not ONLY or j[0].__name__ in ONLY]
    if any(j[0] is not carry for j in JOBS): install(lib.DEFAULT); cases.template(); sweep()
    for j in JOBS: run(*j)
    finish(CONTROL)
