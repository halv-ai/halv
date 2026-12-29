"""PR #464: what the Linux and the macOS scripts share. The fixtures, the seeded conversations and the reading of the fixture logs."""
import base64, json, os, re, shutil, sqlite3, time, uuid
Q = os.path.dirname(os.path.abspath(__file__))
SEED = "QA464-SEED"


def fixtures(home):
    """The CLI fixtures and placeholder sign-in markers. No real credential."""
    b = home + "/.qa/bin/"; os.makedirs(b, exist_ok=True)
    for src, names in (("fake-claude", ["claude"]), ("fake-agy", ["agy"]), ("fake-agent", ["codex", "kimi", "gemini"])):
        for n in names: shutil.copy(Q + "/" + src, b + n); os.chmod(b + n, 0o755)
    shutil.copy(Q + "/tui.py", home + "/.qa/tui.py")
    j = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
    jwt = "e30.%s.signature" % j({"email": "qa@halv-qa.invalid", "exp": 4102444800, "https://api.openai.com/auth": {"chatgpt_account_id": "qa-fixture", "chatgpt_plan_type": "pro"}})
    for f, v in {".codex/auth.json": {"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": {"id_token": jwt, "access_token": jwt, "refresh_token": "qa-fixture-not-a-token", "account_id": "qa-fixture"}, "last_refresh": time.strftime("%Y-%m-%dT%H:%M:%SZ")},
                 ".kimi/auth.json": {}, ".kimi/credentials.json": {}, ".gemini/settings.json": {"security": {"auth": {"selectedType": "oauth-personal"}}},
                 ".gemini/oauth_creds.json": {"refresh_token": "qa-fixture-not-a-token"}, ".gemini/antigravity-cli/settings.json": {}}.items():
        os.makedirs(os.path.dirname(home + "/" + f), exist_ok=True)
        with open(home + "/" + f, "w") as h: json.dump(v, h)


# --- the conversations
AGENTS = {"claude": ("claude_session", "claude-cli/claude-sonnet-4-5", "claude-sonnet-4-5"), "codex": ("codex_session", "codex-cli/gpt-5.6-sol", "gpt-5.6-sol"), "kimi": ("kimi_session", "kimi-cli/kimi-for-coding", "kimi-for-coding")}
MODEL = {"claude": "Sonnet 4.5", "codex": "GPT-5.6 Sol", "kimi": "Kimi for Coding"}  # the names in the model picker
OTHER = ("00000464-0000-4000-8000-000000000099", "Other", "codex", "ask", {})
def cid(n): return "00000464-0000-4000-8000-%012d" % n
def seed(path, base, convs):
    """With the app closed: replaces the conversations with clones of `base`. convs: (id, title, agent, policy, extra columns)."""
    c = sqlite3.connect(path); c.row_factory = sqlite3.Row; row = dict(c.execute("select * from conversations where id=?", (base,)).fetchone())
    c.execute("delete from workspace_tabs"); c.execute("update conversations set archived_at=cast(strftime('%s','now') as integer) where id=?", (base,))
    for i, (id, title, agent, policy, extra) in enumerate(convs):
        be, model, session = AGENTS[agent]; now = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime())
        r = dict(row, id=id, title=title, title_source="manual", agent_backend=be, model=model, agent_session_model=session, approval_policy_override=policy, workflow_mode="default", agent_mode=1, mode="chat", draft="", draft_only=0, archived_at=None, created_at=now, updated_at=now)
        r.update(extra); r = {k: v for k, v in r.items() if k in row}
        c.execute("insert into conversations(%s) values(%s)" % (",".join(r), ",".join("?" * len(r))), list(r.values()))
        for role, text in (("user", "%s-%d question" % (SEED, i)), ("assistant", "Old answer %d of the fixture" % i)):
            c.execute("insert into messages(id,conversation_id,role,content,created_at,model) values(?,?,?,?,?,?)", (str(uuid.uuid4()), id, role, text, now, model if role == "assistant" else None))
        c.execute("insert into workspace_tabs(tab_key,conversation_id,position,created_at,activated_at) values(?,?,?,1,?)", ("conversation:" + id, id, i, 100 - i))
    c.commit(); c.close()


# --- the logs
def lines(home, agent):
    try: raw = open(home + ("/claude-fixture.log" if agent == "claude" else "/%s-fixture.log" % agent)).read()
    except FileNotFoundError: return []
    return [(int(m[2]), m[1], m[3]) for m in re.finditer(r"^(\S+) pid=(\d+) (.*)$", raw, re.M)]
def argv(home, agent, pid): return next((json.loads(s[5:]) for p, _, s in lines(home, agent) if p == pid and s.startswith("argv=")), None)
def access(home, agent, pid):
    """The access that one CLI process got from its arguments, and for Codex also from the thread request."""
    a = argv(home, agent, pid) or []; get = lambda k: a[a.index(k) + 1] if k in a else None
    if agent == "claude":
        if "--dangerously-skip-permissions" in a: return "full"
        m = get("--permission-mode")
        return {"plan": "read-only" if "--disallowedTools=ExitPlanMode" in a else "plan, ExitPlanMode allowed", "default": "ask", "auto": "auto", None: "no flag"}.get(m, m)
    if agent == "codex":
        args = "full" if "--yolo" in a or "--dangerously-bypass-approvals-and-sandbox" in a else "read-only" if (get("--sandbox"), get("--ask-for-approval")) == ("read-only", "never") else ("auto" if any("auto_review" in x for x in a) else "ask") if (get("--sandbox"), get("--ask-for-approval")) == ("workspace-write", "on-request") else "%s/%s" % (get("--sandbox"), get("--ask-for-approval"))
        th = [json.loads(s[8:]) for p, _, s in lines(home, agent) if p == pid and s.startswith('request {') and '"thread/' in s]
        if th:
            t = th[-1]["params"]; t = (t.get("sandbox"), t.get("approvalPolicy")); want = {"read-only": ("read-only", "never"), "full": ("danger-full-access", "never"), "ask": ("workspace-write", "on-request"), "auto": ("workspace-write", "on-request")}.get(args)
            if t != want: return "arguments %s, thread %s" % (args, t)
        return args
    if agent == "kimi": return "read-only" if "--plan" in a else "full" if "--yolo" in a else "no flag"
    if agent == "gemini": return "read-only" if get("--approval-mode") == "plan" or "--approval-mode=plan" in a else "full" if "yolo" in str(a) else "no flag"
def flags(home, agent, pid):
    """The arguments about access and history, for the report."""
    a = argv(home, agent, pid) or []; out = []
    for i, x in enumerate(a):
        if re.search(r"^--(permission-mode|sandbox|ask-for-approval|approval-mode|resume|session-id)$", x): out += a[i:i + 2]
        elif re.search(r"^--(disallowed|dangerously|yolo|plan)|auto_review|^app-server$|^resume$", x): out.append(x)
    return " ".join(out)
def turn(home, agent, token):
    """The process that got the message as a prompt: the last QA token of the prompt is this one."""
    hits = []
    for p, t, s in lines(home, agent):
        m = re.match(r"prompt #\d+ \[([^]]*)\] (.*)$", s)
        if m:
            tk = re.findall(r"QA464-[A-Z0-9-]+", json.loads(m[2]))
            if tk and tk[-1] == token: hits.append({"pid": p, "session": m[1], "at": t})
    return hits
def terminals(home, agent): return [p for p, _, s in lines(home, agent) if s == "terminal ready"]
def typed(home, agent, pid=None): return [(p, json.loads(s.split(" ", 3)[3])) for p, _, s in lines(home, agent) if s.startswith("terminal line") and pid in (None, p)]
def ended(home, agent, pid): return [s for p, _, s in lines(home, agent) if p == pid and (s.startswith("signal") or s in ("stdin closed", "terminal closed"))]
def alive(pid):
    try: os.kill(pid, 0); return True
    except OSError: return False


READ = "read-only"
SAVED = {"ask": "ask", "on_request": "auto", "skip_all": "full"}
NAME = {"ask": "Ask", "on_request": "Auto", "skip_all": "Full access"}
REFUSAL = "Kimi Code cannot run read-only in chat. Turn off Plan mode or choose another agent."
