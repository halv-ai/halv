"""Recovery after Halv refuses an account. All accounts are simulated: no real login, and the CLIs are fixtures.
`typed`: the account is swapped in the file, then only new messages are typed.
`switch`: two simulated accounts, and everything after the start is done in the window: Settings, Remove, choose, Retry or type."""
import sqlite3
from plan import *

A, B = "a" * 24, "b" * 24
MAIL = {A: "first@halv-qa.invalid", B: "second@halv-qa.invalid"}
ERR = r"could not find this|Open Agent Sessions and sign in|did not confirm an active|folder of (the active|this)|saved subscription route|route was not confirmed|Sign in to this|SQLite error|Invalid column"
ACC = "select subscription_account_id, agent_backend from conversations where id=?"
RETRY = ["//button[normalize-space(.)='Retry']", "//button[normalize-space(.)='Regenerate']"]  # after an error, and on a normal reply
root = lambda a, agent: a.data + "/accounts/" + agent


def fake_cli(a):
    """The fixture also writes which account folder it got."""
    for f in ("claude", "codex"):
        p = a.home + "/.qa/bin/" + f; s = open(p).read(); line = 'note("argv="'; assert s.count(line) == 1
        open(p, "w").write(s.replace(line, 'note("folder=" + str(os.environ.get("%s")))\n' % {"claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME"}[f] + line))
def folder(a, agent, pid):
    s = next((s[7:] for p, _, s in P.lines(a.home, agent) if p == pid and s.startswith("folder=")), None)
    return "first" if s and A in s else "second" if s and B in s else s


def wallet(a, agent, active):
    """Two simulated accounts of `agent`, in the format of the app."""
    now = "2026-12-01T00:00:00+00:00"; reg = {"version": 1, "claude": {"activeId": None, "accounts": []}, "codex": {"activeId": None, "accounts": []}}
    for id in (A, B):
        d = "%s/%s" % (root(a, agent), id); h = d + "/home"; os.makedirs(h)
        json.dump({"version": 1, "provider": agent, "id": id}, open(d + "/account.json", "w"))
        if agent == "claude":
            json.dump({"oauthAccount": {"emailAddress": MAIL[id], "accountUuid": "00000000-0000-4000-8000-%s" % id[:12], "organizationUuid": "00000000-0000-4000-9000-%s" % id[:12]}}, open(h + "/.claude.json", "w"))
            json.dump({"claudeAiOauth": {"accessToken": "qa-fixture-not-a-token", "refreshToken": "qa-fixture-not-a-token", "expiresAt": 4102444800000, "scopes": ["user:inference"], "subscriptionType": "pro"}}, open(h + "/.credentials.json", "w"))
        else:
            j = lambda o: P.base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
            jwt = "e30.%s.signature" % j({"email": MAIL[id], "exp": 4102444800, "https://api.openai.com/auth": {"chatgpt_account_id": "qa-" + id[:4], "chatgpt_plan_type": "pro"}})
            json.dump({"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": {"id_token": jwt, "access_token": jwt, "refresh_token": "qa-fixture-not-a-token", "account_id": "qa-" + id[:4]}, "last_refresh": now}, open(h + "/auth.json", "w"))
        reg[agent]["accounts"].append({"id": id, "email": MAIL[id], "createdAt": now, "updatedAt": now})
    reg[agent]["activeId"] = active; json.dump(reg, open(a.data + "/accounts/wallet.json", "w"))
    for d, _, fs in os.walk(a.data + "/accounts"): os.chmod(d, 0o700); [os.chmod(d + "/" + f, 0o600) for f in fs]
def registry(a, agent):
    r = json.load(open(a.data + "/accounts/wallet.json"))[agent]; return {"active": r.get("activeId"), "accounts": [x["email"] for x in r["accounts"]]}


def errors(a): return [l for l in a.js("return document.body.innerText").splitlines() if re.search(ERR, l)]
def step(a, n, id, agent, name, by):
    """One try. `by`: Retry when the button is there, or a typed message. Returns what the user sees and what the CLI got."""
    hit = next((b for b in RETRY if a.find(b)), None) if by == "Retry" else None; real = "Retry" if hit else "typed"; before = msgs(a, id); last = [x for r, x in before if r == "user"][-1]
    tok = re.findall(r"QA464-[A-Z0-9-]+", last)[-1] if hit else "QA464-" + name.upper(); c = len(P.turn(a.home, agent, tok)); e0 = len(errors(a)); row = a.db(ACC, id)[0]
    if hit: say("button", hit); a.click("(%s)[last()]" % hit)
    else: send(a, tok)
    time.sleep(1.5); a.until(lambda: not cases.ui(a)["running"], 60, "end of the turn"); time.sleep(3); m = msgs(a, id); u = cases.ui(a); t = P.turn(a.home, agent, tok)[c:]; a.shot(name)
    texts = [x for _, x in m]; lost = [x for r, x in before if x not in texts and not (real == "Retry" and r == "assistant" and len(t) == 1)]
    where = "history" if any(tok in x for x in texts) else "field" if tok in (u["box"] or "") else "queue" if any(tok in q for q in u["queue"]) else "nowhere"
    e = errors(a); res = {"asked": by, "by": real, "row": row, "at_cli": len(t), "account_folder": folder(a, agent, t[-1]["pid"]) if t else None, "error": e[-1] if e else None, "errors_shown": [e0, len(e)], "text_in": where, "lost": lost, "answer": len(t) == 1 and "QA fixture answer" in m[-1][1], "queue": u["queue"], "held": u["held"], "history": m}
    say("STEP", n, name, json.dumps(res)); say("RESULT", n, name, "by", real, "->", "ANSWER on " + str(res["account_folder"]) if res["answer"] else "REFUSED: %s" % res["error"] if e else "NOTHING", "| text in", where, "| lost", len(lost))
    if not res["answer"]: check("%s, %s: the refused text is still there and nothing went to the agent" % (n, name), where != "nowhere" and not t, [where, len(t)])
    check("%s, %s: no earlier text or reply is lost" % (n, name), not lost, lost); return res
def tries(a, n, id, agent, label, by, count=3):
    for i in range(1, count + 1):
        if step(a, n, id, agent, "%s-%d" % (label, i), by)["answer"]: return i
    return 0
def reopen(a, title, agent, label):
    say("quit", a.quit()); a.start(); cases.ready(a); window(); choose(a, title, agent); a.shot(label)


def typed(agent, how):
    n = "Typed after a refusal, %s, %s" % (agent.title(), how); id = P.cid(83); a = base("typed-%s-%s" % (agent, how), [(id, "Typed", agent, "ask", {}), P.OTHER]); fake_cli(a)
    def put(v):
        c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None)
        try: c.execute("update conversations set subscription_account_id=? where id=?", (v, id))
        finally: c.close()
    if how == "loaded": put("qa-missing-account")
    a.start(); cases.ready(a); window(); choose(a, "Typed", agent)
    if how == "account": put("qa-missing-account")
    else: put(None)
    r = step(a, n, id, agent, "refused", "typed"); put(None); check(n + ": the first message is refused", not r["answer"] and r["error"], r["error"])
    same = tries(a, n, id, agent, "same-run", "typed"); again = 0
    if not same: reopen(a, "Typed", agent, "reopened"); again = tries(a, n, id, agent, "reopened", "typed")
    say("VERDICT", n, "same run: try %d" % same if same else "same run: no, after a reopen: try %d" % again if again else "never recovers"); check(n + ": it recovers in the same app run", same, same); check(n + ": it recovers, in the same run or after a reopen", same or again, [same, again]); a.kill()


def accounts_page(a):
    a.press([CTRL, ","]); a.until(lambda: a.find("//*[@id='settings-close']"), 15, "Settings"); time.sleep(1); a.click("//nav[@aria-label='Settings categories']//button[.//span[normalize-space(.)='AI connections']]"); time.sleep(3)
def rows_ui(a, agent): return a.js("return [...document.querySelectorAll('fieldset[aria-label$=\" accounts\"]')].map(f=>[f.getAttribute('aria-label'),f.innerText,f.disabled])")
def pick(a, agent, label):
    row = "//input[@name='wallet-%s'][ancestor::label//span[normalize-space(.)='%s']]" % (agent, label)
    a.until(lambda: a.js("return !!arguments[0]&&!arguments[0].matches(':disabled')", {lib.KEY: a.find(row)[0]}), 45, "row " + label); a.click(row); time.sleep(2.5)
def close_settings(a): a.click("//*[@id='settings-close']"); time.sleep(1.5)


def switch(agent, how, by):
    """`folder`: the active account loses its folder. `removed`: the conversation keeps an account that the user removes in Settings."""
    n = "Switch in Settings, %s, %s, by %s" % (agent.title(), how, by); id = P.cid(84); pin = {"subscription_account_id": A} if how == "removed" else {}
    a = base("switch-%s-%s-%s" % (agent, how, by), [(id, "Switch", agent, "ask", pin), P.OTHER]); fake_cli(a); wallet(a, agent, A)
    a.start(); cases.ready(a); window(); choose(a, "Switch", agent); say("wallet", registry(a, agent), a.db(ACC, id))
    # A pinned account needs a subscription that the provider confirms, so a simulated one cannot answer: `removed` starts from the seeded reply.
    if how == "folder": r = step(a, n, id, agent, "works-before", "typed"); check(n + ": before, the first account answers", r["answer"] and r["account_folder"] == "first", [r["answer"], r["account_folder"], r["error"]])
    if how == "folder": os.rename("%s/%s/home" % (root(a, agent), A), a.home + "/moved-home")
    else:
        accounts_page(a); a.shot("settings-before"); a.click("//button[@aria-label='Remove %s']" % MAIL[A]); time.sleep(1); a.shot("remove-asked"); a.click("//*[@role='dialog']//button[@type='submit'][normalize-space(.)='Remove']"); time.sleep(3); a.shot("removed"); say("after Remove", registry(a, agent), rows_ui(a, agent)); check(n + ": Settings removes the account", registry(a, agent)["accounts"] == [MAIL[B]], registry(a, agent)); close_settings(a)
    r = step(a, n, id, agent, "refused", by); refused = not r["answer"]; say("refusal", n, refused, r["error"])
    if not refused:  # the agent process that already runs can answer; a new start needs the account
        reopen(a, "Switch", agent, "restarted"); r = step(a, n, id, agent, "refused-after-restart", by); refused = not r["answer"]; say("refusal after a restart", n, refused, r["error"])
    accounts_page(a); a.shot("settings"); say("rows", rows_ui(a, agent)); pick(a, agent, MAIL[B]); a.shot("settings-chosen"); w = registry(a, agent); check(n + ": Settings selects the second account", w["active"] == B, w); close_settings(a)
    same = tries(a, n, id, agent, "chosen", by); again = 0; out = []
    if not same:
        reopen(a, "Switch", agent, "reopened"); again = tries(a, n, id, agent, "reopened", by)
    if not same and not again:
        # Other ways out that the window has: System default, then another model and back.
        accounts_page(a); pick(a, agent, "System default"); close_settings(a); out.append(("System default", tries(a, n, id, agent, "system", by, 1)))
        if not out[-1][1]:
            try:
                other = "codex" if agent == "claude" else "claude"; model(a, other); out.append(("model of the other agent", bool(step(a, n, id, other, "other-model", "typed")["answer"]))); model(a, agent); out.append(("back to the first model", bool(step(a, n, id, agent, "model-back", "typed")["answer"])))
            except Exception: say("ERROR", n, traceback.format_exc()); a.shot("error-model"); a.dump("error-model")
    say("VERDICT", n, "refused first" if refused else "never refused", "| same run: try %d" % same if same else "| same run: no | after a reopen: %s" % ("try %d" % again if again else "no"), "| other ways", json.dumps(out), "| row", a.db(ACC, id))
    check(n + ": it recovers in the same app run", same, same); check(n + ": it recovers in the window or after a reopen", same or again or any(v for _, v in out), [same, again, out]); a.kill()
def model(a, agent):
    """The model menu of the composer. The list is a native select, so the value is set in the page, with its change event."""
    a.click("//button[starts-with(@aria-label,'Response options')]"); time.sleep(1); a.shot("model-menu")
    got_ = a.js("""const s=document.querySelector('[role=dialog][aria-label="Response options"] select');const o=[...s.options].find(o=>o.text.trim().startsWith(arguments[0]));if(!o)return [...s.options].map(o=>o.text);Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,o.value);s.dispatchEvent(new Event('change',{bubbles:true}));return o.text""", P.MODEL[agent]); say("model", got_); time.sleep(2.5); a.press([ESC]); time.sleep(.5); a.shot("model-chosen")


if __name__ == "__main__":
    JOBS = [(typed, g, h) for g in ("claude", "codex") for h in ("account", "loaded")] + [(switch, g, h, b) for g in ("claude", "codex") for h in ("folder", "removed") for b in ("Retry", "typed")]
    CLI = os.environ.get("QA_CLI", ""); JOBS = [j for j in JOBS if (not ONLY or j[0].__name__ in ONLY) and (not CLI or j[1] == CLI)]
    install(lib.DEFAULT); cases.template(); sweep()
    for j in JOBS: run(*j)
    finish(CONTROL)
