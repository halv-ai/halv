"""PR 507 QA: a new conversation whose first reply fails on the second subscription opens as a normal tab.

Real app, disposable profiles, invented accounts and fake CLIs. The workflow blocks the provider hosts.
"""
import base64, json, os, re, shutil, socket, sqlite3, struct, subprocess, threading, time, zlib
import cases as c
from cases import BOX, ENTER, CONTROL, check, prompts, ready, run
from lib import App, LS, OUT, say

OLD, N, T = "QA439-OLD", "QA439-NEXT", "QA439-TAIL"
DRAFT, OWN, KEPT, MINE, LATER, GONE = "QA439-DRAFT", "QA439-OWN", "QA439-KEPT", "QA439-MINE", "QA439-LATER", "QA439-GONE"
B = "22222222-2222-4222-8222-222222222222"
SECOND = "qa-second"
NATIVE = "gpt-5.6-sol"
RUN = "//button[@data-message-action='run-in-new-worktree']"
RETRY = "(//button[@data-message-action='retry'])[last()]"
HELD = "The subscription route was not confirmed. Choose a model before sending again."
CLAUDE_ERROR = "Claude did not confirm an active subscription"
CODEX_ERROR = "Codex did not confirm that paid credits are unavailable"
CLEAR = "\ue009a\ue000\ue003"
BUSY = "Workspace is busy in another conversation (%s). Use a separate worktree for parallel turns." % B

# Webview only. The profile has no API key, so the credential status is a fixture for the native model of A.
# pre: wait before the real request. gate: fail the request. fail: answer one send with this error, without the real request.
SHIM = r"""
const q=window.__qa={calls:[],pre:{},fail:{},gate:{},gated:0};const real=window.fetch.bind(window);
const nap=ms=>new Promise(r=>setTimeout(r,ms));
window.fetch=async(url,init)=>{const u=String(url&&url.url||url);if(!u.startsWith('ipc://localhost/'))return real(url,init);
 const cmd=decodeURIComponent(u.slice(16));
 if(cmd==='auth_credential_status')return new Response(JSON.stringify({apiKey:{masked:'qa'}}),{status:200,headers:{'Content-Type':'application/json','Tauri-Response':'ok'}});
 if(q.gate[cmd]){q.gated++;return new Response(JSON.stringify('QA: this read failed'),{status:200,headers:{'Content-Type':'application/json','Tauri-Response':'error'}})}
 if(!['chat_send','chat_run_shell','workspace_create_worktree','workspace_bind_conversation','storage_create_conversation_draft'].includes(cmd))return real(url,init);
 let b={};try{b=JSON.parse(init.body)}catch(e){b={unread:String(e)}}
 const e={cmd,t:Date.now(),text:b.text??b.command??b.draft??null,conversationId:b.conversationId??null,heldQueueConversationId:b.heldQueueConversationId??null,
  agentBackend:b.agentBackend??null,model:b.model??null,workspaceId:b.workspaceId??null,accountId:b.accountId??null,subscriptionOnly:b.subscriptionOnly??null,attachments:(b.attachments||[]).length,keys:Object.keys(b).join(),done:null};
 q.calls.push(e);const k=cmd+':'+(e.text??'');
 const f=q.fail[k];if(f){delete q.fail[k];await nap(4000);e.injected=true;e.done='error';e.error=f;return new Response(JSON.stringify(f),{status:200,headers:{'Content-Type':'application/json','Tauri-Response':'error'}})}
 const pre=q.pre[k]??q.pre[cmd];if(pre)await nap(pre);
 const r=await real(url,init);
 e.done=r.headers.get('Tauri-Response');if(e.done!=='ok')e.error=(await r.clone().text()).slice(0,300);return r};
return true"""

VIEW = r"""
const id=arguments[0];const strip=document.querySelector('[data-workspace-tab-strip]');
const act=strip&&strip.querySelector('.workspace-tab[data-active="true"]');
const row=id&&document.querySelector('[role=tree] [data-tree-key="conversation:'+id+'"]');
const ws=row&&row.closest('[data-tree-key^="workspace:"]');
const box=document.querySelector('textarea[aria-label="Message"]');
const body=document.body.innerText;
return {tab:act&&{key:act.getAttribute('data-workspace-tab-key'),provisional:act.getAttribute('data-draft')==='true',text:act.innerText.trim()},
 provisionalTabs:strip?strip.querySelectorAll('.workspace-tab[data-draft="true"]').length:null,
 header:document.querySelector('.chat-console-trail strong')?.textContent??null,
 tree:row&&{workspace:ws&&ws.getAttribute('data-tree-key'),text:row.innerText.replace(/\s+/g,' ').trim()},
 articles:[...document.querySelectorAll('article[data-message-id]')].map(x=>x.innerText.replace(/\s+/g,' ').slice(0,160)),
 box:box?box.value:null,
 images:[...document.querySelectorAll('button[aria-label="Remove qa.png"]')].length,
 references:[...document.querySelectorAll('button.chat-composer__chip')].map(x=>x.textContent.trim()).filter(x=>x.endsWith('×')),
 queue:[...document.querySelectorAll('button[aria-label="Remove queued message"]')].map(b=>b.parentElement.querySelector('span.truncate').textContent),
 running:!!document.querySelector('button[aria-label="Stop response"]'),
 retry:!!document.querySelector('[data-message-action="retry"]'),
 attention:[...document.querySelectorAll('[data-attention-list="dock"] li')].map(x=>x.innerText.replace(/\s+/g,' ').trim()),
 errors:arguments[1].filter(x=>body.includes(x)),
 hold:id?localStorage.getItem('halv.chatSubscriptionRouteHold.v1:'+id):null}"""


class Late:
    """A local port 443 that accepts the account check of the second subscription and never answers. The reply is then really pending.
    fail() closes the connections, so the check fails at once. The app itself stops waiting after 10 s. Nothing leaves the machine."""
    last = None
    def __init__(self):
        if Late.last: Late.last.stop()
        Late.last = self; self.open = []; self.s = socket.socket(socket.AF_INET6); self.s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); self.s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        self.s.bind(("::", 443)); self.s.listen(64); threading.Thread(target=self.run, daemon=True).start()
    def run(self):
        while True:
            try: self.open.append(self.s.accept()[0])
            except OSError: return
    def fail(self):
        say("the account check fails now, connections", self.stop())
    def stop(self):
        n = len(self.open); Late.last = None; self.s.shutdown(socket.SHUT_RDWR); self.s.close()
        for x in self.open: x.close()
        return n


def view(a, cid=None): return a.js(VIEW, cid, [CLAUDE_ERROR, CODEX_ERROR, HELD])
def sql(a, *stmts):
    d = sqlite3.connect(a.db_path, timeout=20)
    for s in stmts: d.execute(*(s if isinstance(s, tuple) else (s,)))
    d.commit(); d.close()


def queue(a, cid=None):
    r = a.db("select queue from held_queues where conversation_id=?", cid or c.CID)
    return [x["text"] for x in json.loads(r[0][0])] if r else []


def users(a): return [tuple(r) for r in a.db("select conversation_id, content from messages where role='user' order by rowid")]
def where(a, text): return [cid for cid, t in users(a) if t == text]
def history(a, cid): return [t for i, t in users(a) if i == cid]
def draft(a, cid):
    r = a.db("select draft from conversations where id=?", cid); return r[0][0] if r else None
def new_drafts(a): return {i: d for i, d in drafts(a).items() if i != c.CID}
def pending(a): return not calls(a, text=N)[-1]['done']
def drafts(a): return {i: d for i, d in a.db("select id, draft from conversations") if d}
def others(a): return [r[0] for r in a.db("select id from conversations") if r[0] not in (c.CID, B)]
def trees(a): return subprocess.run(["git", "-C", a.home + "/repos/alpha", "worktree", "list"], capture_output=True, text=True).stdout.strip().splitlines()
def calls(a, cmd="chat_send", text=None): return [x for x in a.js("return window.__qa.calls") if x["cmd"] == cmd and (text is None or x["text"] == text)]
def key(cid): return "conversation:" + cid
def home_of(a, cid):
    r = a.db("select workspace_id, model, agent_backend, title from conversations where id=?", cid); return dict(zip(("workspace", "model", "backend", "title"), r[0])) if r else None


def invoke(a, cmd, args):
    return a.req("POST", a.s("/execute/async"), {"script": "const [c,p,d]=arguments;window.__TAURI_INTERNALS__.invoke(c,p).then(r=>d({ok:r}),e=>d({error:String(e.message??e)}))", "args": [cmd, args]})


def set_ls(a, k, v): a.js("localStorage.setItem(arguments[0],arguments[1])", k, v)


def template():
    """A trusted project with conversation A (native model, history) and conversation B. New conversations use Claude Code."""
    a = c.template(); a.start(); time.sleep(5)
    r = invoke(a, "preferences_set_conversation_defaults", dict(defaultModel="sonnet", defaultEffort="high", defaultAgentMode=True, defaultApprovalPolicy=None, defaultFastMode=False))
    say("defaults", json.dumps(r)[:600]); time.sleep(2); a.kill()
    d = sqlite3.connect(a.db_path); d.row_factory = sqlite3.Row
    d.execute("update conversations set title='QA-A',model=?,agent_backend=null,agent_session_model=null,draft='',draft_only=0 where id=?", (NATIVE, c.CID))
    row = dict(d.execute("select * from conversations where id=?", (c.CID,)).fetchone()); row.update(id=B, title="QA-B")
    d.execute("insert into conversations(%s) values(%s)" % (",".join(row), ",".join("?" * len(row))), list(row.values()))
    for i, (cid, role, text) in enumerate([(c.CID, "user", OLD), (c.CID, "assistant", "old answer"), (B, "user", "QA439-B"), (B, "assistant", "old answer")]):
        d.execute("insert into messages(id,conversation_id,role,content,created_at,model) values(?,?,?,?,?,?)", ("33333333-3333-4333-8333-%012d" % i, cid, role, text, "2026-12-22T00:00:%02dZ" % i, NATIVE))
    d.execute("delete from workspace_tabs")
    for i, cid in enumerate((B, c.CID)): d.execute("insert into workspace_tabs(tab_key,conversation_id,position,created_at,activated_at) values(?,?,?,1,?)", (key(cid), cid, i, i + 1))
    d.commit(); d.close(); return a


def put(p, v):
    os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
    with open(p, "w") as f: json.dump(v, f)
    os.chmod(p, 0o600)


def wallet(a):
    """A second Claude account with invented data. It cannot answer: its first reply fails."""
    now = "2026-12-22T00:00:00Z"; root = a.data + "/accounts"; home = "%s/claude/%s/home" % (root, SECOND)
    acc = dict(id=SECOND, email="second@halv-qa.invalid", organizationId="00000000-0000-4000-8000-000000000002", organizationName="Halv QA second", plan="max", createdAt=now, updatedAt=now)
    put(root + "/wallet.json", {"version": 1, "claude": {"activeId": None, "accounts": [acc]}, "codex": {"activeId": None, "accounts": []}})
    put("%s/claude/%s/account.json" % (root, SECOND), {"version": 1, "provider": "claude", "id": SECOND})
    put(home + "/.claude.json", {"oauthAccount": {"emailAddress": acc["email"], "accountUuid": "00000000-0000-4000-8000-000000000003", "organizationUuid": acc["organizationId"], "organizationName": acc["organizationName"]}})
    put(home + "/.credentials.json", {"claudeAiOauth": {"accessToken": "qa-fixture-not-a-token", "refreshToken": "qa-fixture-not-a-token", "expiresAt": int(time.time() * 1000) + 86400000, "scopes": ["user:inference", "user:profile"], "subscriptionType": "max"}})


def codex_login(a, answers):
    """An invented ChatGPT login and the fake Codex CLI. With answers=False the CLI reports paid credits, so the turn fails."""
    part = lambda v: base64.urlsafe_b64encode(json.dumps(v).encode()).decode().rstrip("=")
    token = "%s.%s.qa" % (part({"alg": "none"}), part({"email": "codex@halv-qa.invalid", "https://api.openai.com/auth": {"chatgpt_account_id": "qa-codex", "chatgpt_plan_type": "plus"}}))
    put(a.home + "/.codex/auth.json", {"auth_mode": "chatgpt", "tokens": {"id_token": token, "access_token": "qa-fixture-not-a-token", "refresh_token": "qa-fixture-not-a-token", "account_id": "qa-codex"}})
    shutil.copy(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake-codex"), a.home + "/.qa/bin/codex"); os.chmod(a.home + "/.qa/bin/codex", 0o755)
    if answers: open(a.home + "/.fake-codex-ok", "w").close()


def opened(name, codex=None, held=()):
    """The first subscription is at its limit, and the automatic continue is on. codex: None, 'fails' or 'answers'."""
    a = App(name); shutil.rmtree(a.home, ignore_errors=True)
    shutil.copytree("/tmp/h424/template", a.home, symlinks=True, ignore=lambda d, n: [x for x in n if x.endswith((".sock", ".lock"))])
    for rc in (".profile", ".bash_profile", ".bashrc", ".zshenv"):
        with open(a.home + "/" + rc, "w") as f: f.write('export PATH="%s/.qa/bin:$PATH"\n' % a.home)
    open(a.home + "/claude-fixture.log", "w").close()
    sql(a, ("update projects set root_path=?", (a.home + "/repos/alpha",)), "delete from held_queues")
    if held: sql(a, ("insert into held_queues values(?,?)", (c.CID, json.dumps([dict(conversationId=c.CID, id="00000000-0000-4000-8000-%012d" % i, origin="user", text=t, editableText=t) for i, t in enumerate(held)]))))
    codex_login(a, codex == "answers") if codex else wallet(a)
    a.start(); ready(a)
    set_ls(a, "halv.feature-flags.v1", '{"agentChat":true}'); set_ls(a, "halv.agent-auto-continue.v1", '{"enabled":true,"offered":true}')
    set_ls(a, "halv.agent-limit-resets.v1", json.dumps([{"agent": "claude", "id": None, "resetsAt": int(time.time() * 1000) + 7200000}]))
    time.sleep(4); a.kill(); start(a)
    w = invoke(a, "wallet_list", {}); say("wallet", json.dumps(w)[:900])
    if codex: say("codex models", json.dumps([m for m in invoke(a, "chat_list_models", {}).get("ok") or [] if m.get("agentBackend") == "codex_session"])[:600])
    return a


def start(a):
    a.start(); a.js(SHIM); ready(a); a.js("window.dispatchEvent(new Event('focus'))"); time.sleep(6)


def show(a, cid, title):
    """Open A or B by its tab, or by its sidebar row when its tab is in another workspace. One click."""
    strip = "//*[@data-workspace-tab-strip]//*[@data-workspace-tab-key='%s']" % key(cid); row = "//*[@role='tree']//*[@data-tree-key='%s']" % key(cid)
    a.click(strip if a.find(strip) else row); a.until(lambda: (view(a)["tab"] or {}).get("key") == key(cid), 15, "tab " + title); time.sleep(1.5)


def busy(a):
    """B runs a shell command, so its workspace is busy."""
    show(a, B, "QA-B"); a.keys(BOX, "!while [ ! -e .git/qa-go ]; do sleep 0.3; done" + ENTER)
    a.until(lambda: any(t.startswith("!while") for t in history(a, B)), 30, "shell command of B"); time.sleep(1)


def go(a): open(a.home + "/repos/alpha/.git/qa-go", "w").close()


def refused(name, codex=None, queued=False):
    """A sends NEXT while B uses the workspace. queued: NEXT was in the queue of A and TAIL is behind it."""
    a = opened(name, codex, (N,) if queued else ())
    if codex: a.js("window.__qa.fail['chat_send:'+arguments[0]]=arguments[1]", N, BUSY)  # With a Codex login A is not a native conversation, so the refusal is injected.
    else: busy(a)
    show(a, c.CID, "QA-A")
    a.keys(BOX, (T if queued else N) + ENTER)
    try: a.until(lambda: a.find(RUN), 40, "Run in a new worktree")
    finally: say("calls", json.dumps(a.js("return window.__qa.calls")))
    time.sleep(4); v = view(a); a.shot("refused")
    check(name + ": setup, NEXT is refused as busy in A and is not stored", not where(a, N) and v["queue"] == ([N, T] if queued else []) and len(calls(a, text=N)) == 1, {"ui": v, "sqlite": queue(a)})
    return a


def new_chat(a, text, wait=True):
    """An ordinary new conversation: New task, Text conversation, text, Enter."""
    a.click("//button[starts-with(normalize-space(.),'New task')]"); a.click("//button[contains(.,'Text conversation')]")
    a.until(lambda: a.find(BOX) and (view(a)["tab"] or {}).get("key") not in (key(c.CID), key(B)), 20, "new composer"); time.sleep(1); a.keys(BOX, text)
    if wait: a.until(lambda: a.db("select 1 from conversations where draft=?", text), 15, "draft row"); time.sleep(1)
    a.keys(BOX, ENTER)


def sent(a, name, codex=None, skip=1):
    """The request that goes to the second subscription."""
    a.until(lambda: len(calls(a, text=N)) > skip, 60, "send of NEXT"); x = calls(a, text=N)[-1]; say("send of NEXT", json.dumps(x))
    want = ("codex_session", "system") if codex else ("claude_session", SECOND)
    check(name + ": NEXT goes to the second subscription (%s)" % ("Codex" if codex else "Claude"), (x["agentBackend"], x["accountId"]) == want and x["subscriptionOnly"] is True, x)
    return x["conversationId"]


def settled(a, n=1):
    a.until(lambda: len([x for x in calls(a, text=N) if x["done"]]) > n, 90, "end of the send of NEXT"); time.sleep(5)


def once(a, name, new, sends, label=""):
    x = calls(a, text=N)
    check("%s: %sNEXT goes out once and is stored once, in the new conversation" % (name, label), len(x) == sends and where(a, N) == [new] and x[-1]["conversationId"] == new and history(a, new)[:1] == [N], {"sends": [(i["conversationId"], i["accountId"], i["done"]) for i in x], "stored": where(a, N)})


def normal_tab(a, name, new, error, label, box=""):
    """The conversation on screen is a normal tab with the message, the error, its sidebar row and the expected field."""
    v = view(a, new); h = home_of(a, new); say(label, json.dumps(v), json.dumps(h)); p = "%s: %s, " % (name, label)
    check(p + "the active tab is the new conversation, not a provisional tab", v["tab"] and v["tab"]["key"] == key(new) and not v["tab"]["provisional"] and v["provisionalTabs"] == 0, {"tab": v["tab"], "provisional tabs": v["provisionalTabs"]})
    check(p + "the tab and the header have the title of the conversation", v["tab"] and N in v["tab"]["text"] and N in (v["header"] or ""), {"tab": v["tab"], "header": v["header"]})
    check(p + "the sidebar has its row under its workspace", bool(v["tree"]) and v["tree"]["workspace"] == "workspace:" + str(h["workspace"]), {"row": v["tree"], "workspace": h["workspace"]})
    check(p + "the message is on screen once, with the error", sum(N in x for x in v["articles"]) == 1 and error in v["errors"], {"articles": v["articles"], "errors": v["errors"]})
    if box is not None: check(p + "the field has %s" % (box or "no text"), v["box"] == box, v["box"])
    return v


def roles(a, cid): return a.db("select role, substr(content,1,160), error from messages where conversation_id=? order by rowid", cid)


def reopen(a, name, new, error, box):
    """SIGKILL and a new start. Nothing is clicked before the first look."""
    before = users(a); a.kill(); start(a); v = view(a, new); a.shot("reopened"); a.dump("reopened")
    if (v["tab"] or {}).get("key") != key(new):
        say("INFO the new conversation is not the active tab after the start", json.dumps(v))
        try: show(a, new, "NEXT"); a.shot("reopened-one-click")
        except AssertionError as e: say(e)
    normal_tab(a, name, new, error, "reopened", box); time.sleep(4)
    check(name + ": the new start sends nothing", users(a) == before and not calls(a), {"calls": calls(a), "users": users(a)})


# --- Case 1
def worktree(codex=None, queued=False):
    name = "1-worktree" + ("-codex" if codex else "") + ("-queued" if queued else ""); error = CODEX_ERROR if codex else CLAUDE_ERROR
    a = refused(name, codex, queued); n0 = len(trees(a)); a.click(RUN); new = sent(a, name, codex); a.shot("sending"); settled(a); go(a)
    a.shot("after-failure"); a.dump("after-failure"); say("calls", json.dumps(a.js("return window.__qa.calls"))); say("rows", roles(a, new))
    once(a, name, new, 2); v = normal_tab(a, name, new, error, "after the failure")
    check(name + ": one new worktree and one new conversation", len(trees(a)) == n0 + 1 and others(a) == [new], {"trees": len(trees(a)), "others": others(a)})
    check(name + ": the route hold is released after the list confirms the route", v["hold"] is None, v["hold"])
    check(name + ": A keeps only its own messages", history(a, c.CID) == [OLD] and queue(a) == ([T] if queued else []), {"history": history(a, c.CID), "queue": queue(a), "draft": draft(a, c.CID)})
    a.keys(BOX, DRAFT); time.sleep(2); a.shot("draft"); v = view(a, new); say("draft typed", json.dumps(v), json.dumps(drafts(a)))
    check(name + ": the draft is saved in the new conversation, and in no other", new_drafts(a) == {new: DRAFT}, drafts(a)); say("INFO refused text still in the field of A:", json.dumps(draft(a, c.CID)))
    reopen(a, name, new, error, DRAFT); once_after = where(a, N); check(name + ": reopened, NEXT is stored once", once_after == [new], once_after); a.kill()


def own_draft():
    """The reserved conversation gets a draft of its own (as another window does) while the send waits."""
    name = "1-own-draft"; a = refused(name, None, True); go(a); time.sleep(3)
    a.js("window.__qa.pre['chat_send:'+arguments[0]]=8000", N); a.click(RUN); new = sent(a, name); time.sleep(1); say("draft of the reserved conversation", draft(a, new))
    sql(a, ("update conversations set draft=? where id=?", (OWN, new))); settled(a); a.shot("after-failure"); once(a, name, new, 2)
    check(name + ": the other draft stays stored", draft(a, new) == OWN, draft(a, new)); normal_tab(a, name, new, CLAUDE_ERROR, "after the failure", OWN)
    reopen(a, name, new, CLAUDE_ERROR, OWN); a.kill()


# --- Case 2
def ordinary(wait):
    name = "2-ordinary" + ("" if wait else "-fast"); a = opened(name); n0 = len(trees(a)); late = Late(); new_chat(a, N, wait); new = sent(a, name, skip=0); a.until(lambda: where(a, N), 60, "NEXT stored"); time.sleep(1); v = view(a, new); late_ok = pending(a); a.shot("sending"); say("pending", json.dumps(v)); late.fail()
    check(name + ": while the reply is pending the route is held and the button is Stop, not Send", late_ok and v["hold"] == "1" and v["running"], {"pending": late_ok, "hold": v["hold"], "running": v["running"]})
    settled(a, 0); a.shot("after-failure"); a.dump("after-failure"); say("rows", roles(a, new)); once(a, name, new, 1)
    v = normal_tab(a, name, new, CLAUDE_ERROR, "after the failure", None); say("INFO field after the failure", json.dumps(v["box"]), "drafts", json.dumps(drafts(a)))
    check(name + ": the route hold is released after the list confirms the route", v["hold"] is None, v["hold"])
    time.sleep(12); once(a, name, new, 1, "12 s later, "); check(name + ": no worktree and no other conversation", len(trees(a)) == n0 and others(a) == [new], others(a))
    a.keys(BOX, CLEAR); a.keys(BOX, DRAFT); time.sleep(2); reopen(a, name, new, CLAUDE_ERROR, DRAFT); a.kill()


def held_route():
    """The list of conversations cannot be read when the send fails, so the app cannot confirm the route."""
    name = "2-held"; a = opened(name); late = Late(); new_chat(a, N); new = sent(a, name, skip=0)
    a.until(lambda: where(a, N), 60, "NEXT stored"); a.js("window.__qa.gate['storage_list_conversations']=true"); say("pending when the list stops", pending(a)); late.fail(); settled(a, 0); v = view(a, new); a.shot("not-confirmed"); say("not confirmed", json.dumps(v), "failed reads", a.js("return window.__qa.gated"))
    check(name + ": the route stays held while the list is not read", v["hold"] == "1" and a.js("return window.__qa.gated") > 0, v["hold"])
    total = len(calls(a)); a.click(RETRY); time.sleep(3); v = view(a, new); a.shot("retry"); say("retry", json.dumps(v))
    check(name + ": Retry sends nothing and gives the reason", len(calls(a)) == total and HELD in v["errors"], {"calls": len(calls(a)), "errors": v["errors"]})
    a.keys(BOX, CLEAR); a.keys(BOX, LATER); time.sleep(1); a.keys(BOX, ENTER); time.sleep(3); v = view(a, new); a.shot("send"); say("send", json.dumps(v))
    check(name + ": Send sends nothing, gives the reason and keeps the text", len(calls(a)) == total and HELD in v["errors"] and v["box"] == LATER and v["queue"] == [] and v["hold"] == "1", {"calls": len(calls(a)), "box": v["box"], "queue": v["queue"], "hold": v["hold"]})
    a.js("window.__qa.gate={}"); show(a, B, "QA-B"); a.keys(BOX, "!true" + ENTER); time.sleep(5); h = view(a, new)["hold"]; a.shot("list-read"); check(name + ": the next list read (after a command in B) releases the hold and sends nothing", h is None and len(calls(a)) == total, {"hold": h, "calls": len(calls(a))})
    show(a, new, "NEXT"); v = view(a, new); check(name + ": the text is still in the field", v["box"] == LATER, v["box"]); a.keys(BOX, ENTER); a.until(lambda: where(a, LATER), 60, "LATER stored"); time.sleep(6); a.shot("sent-after-release")
    x = calls(a, text=LATER); check(name + ": then Send works once, in the same conversation and route", len(x) == 1 and where(a, LATER) == [new] and x[0]["accountId"] == SECOND and where(a, N) == [new], {"sends": x, "stored": where(a, LATER)}); a.kill()


def queued_later():
    """A second message waits in the queue while the first reply is pending."""
    name = "2-queued"; a = opened(name); late = Late(); new_chat(a, N); new = sent(a, name, skip=0); a.until(lambda: where(a, N), 60, "NEXT stored")
    a.keys(BOX, LATER + ENTER); time.sleep(2); a.shot("queued"); v = view(a, new); say("pending", json.dumps(v)); check(name + ": the second message waits in the queue while the reply is pending", pending(a) and v["queue"] == [LATER] and v["hold"] == "1", {"queue": v["queue"], "hold": v["hold"]}); late.fail(); settled(a, 0); time.sleep(12); v = view(a, new); a.shot("after-failure"); say("after the failure", json.dumps(v), json.dumps(drafts(a)), queue(a, new)); once(a, name, new, 1)
    check(name + ": the queued message does not go out by itself and is kept once", not calls(a, text=LATER) and not where(a, LATER) and v["queue"].count(LATER) + (v["box"] or "").count(LATER) == 1, {"queue": v["queue"], "box": v["box"], "stored queue": queue(a, new)}); a.kill()


# --- Case 3
def png():
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 32, 32, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress((b"\0" + b"\xe0\x40\x40" * 32) * 32)) + chunk(b"IEND", b"")


def attach(a):
    a.js("""const i=document.querySelector('input[type=file][accept^="image/png"]');const u=Uint8Array.from(atob(arguments[0]),x=>x.charCodeAt(0));
      const d=new DataTransfer();d.items.add(new File([u],'qa.png',{type:'image/png'}));i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));return true""", base64.b64encode(png()).decode())


def reference(a):
    a.keys(BOX, "@QA-B"); time.sleep(1.5); a.shot("mention-list"); a.keys(BOX, ENTER); time.sleep(1)


def field(how, codex=None):
    """The state of the field when the reply fails. The account check stays open while the field is edited."""
    name = "3-" + how + ("-codex-" + codex if codex else ""); a = refused(name, codex); late = None if codex else Late()
    if codex == "answers":
        with open(a.home + "/.fake-slow", "w") as f: json.dump({"turn/start": 8}, f)
    a.click(RUN); new = sent(a, name, codex); a.until(lambda: where(a, N), 60, "NEXT stored"); time.sleep(.7); say("before the edit", json.dumps(view(a, new)))
    if how == "image": attach(a)
    if how == "reference": reference(a)
    if how == "text": a.keys(BOX, KEPT)
    if how == "deleted": a.keys(BOX, GONE); time.sleep(1); a.keys(BOX, CLEAR)
    time.sleep(.7); v = view(a, new); wait = pending(a); a.shot("pending"); say("pending", json.dumps(v), json.dumps(drafts(a)))
    if late: late.fail()
    want = {"box": KEPT if how == "text" else "", "images": int(how == "image"), "references": int(how == "reference")}
    got = lambda v: {"box": v["box"], "images": v["images"], "references": len(v["references"])}
    check(name + ": setup, the field is as intended while the reply is pending", got(v) == want and wait, dict(got(v), pending=wait))
    settled(a); a.shot("after"); a.dump("after"); v = view(a, new); say("after", json.dumps(v), json.dumps(drafts(a)), "others", others(a)); go(a)
    once(a, name, new, 2); check(name + ": NEXT is not in the field", N not in (v["box"] or ""), v["box"])
    if codex != "answers": normal_tab(a, name, new, CODEX_ERROR if codex else CLAUDE_ERROR, "after the failure", None)
    if how == "reference": say("INFO reference in the conversation on screen:", json.dumps(v["references"]))
    else: check(name + ": the text and the attachment in the field stay", got(v) == want, got(v))
    check(name + ": no draft has NEXT or deleted text, and there is no extra conversation", others(a) == [new] and set(new_drafts(a).values()) <= ({KEPT} if how == "text" else set()), {"drafts": drafts(a), "others": others(a)})
    if how == "text":
        reopen(a, name, new, CLAUDE_ERROR, KEPT)
    else:
        a.click("//button[starts-with(normalize-space(.),'New task')]"); a.click("//button[contains(.,'Text conversation')]"); time.sleep(3); v2 = view(a); a.shot("next-new-conversation"); say("INFO next new conversation of the project:", json.dumps(got(v2)), json.dumps(v2["references"]), json.dumps(v2["tab"]))
        if how == "reference": check(name + ": INFO the reference is in the conversation that opened", len(v["references"]) == 1, {"opened": v["references"], "next new conversation": v2["references"]})
        show(a, new, "NEXT"); v3 = view(a, new); a.shot("back"); say("INFO back in the conversation", json.dumps(got(v3)))
        if how == "image": check(name + ": the attachment is still there after another conversation was open", v3["images"] == 1, got(v3))
    a.kill()


# --- Case 4
def left(ordinary):
    """The person opens A before the failure and writes there."""
    name = "4-left" + ("-ordinary" if ordinary else ""); a = opened(name) if ordinary else refused(name)
    late = Late()
    if ordinary: new_chat(a, N)
    else: a.click(RUN)
    new = sent(a, name, skip=0 if ordinary else 1); a.until(lambda: where(a, N), 60, "NEXT stored"); show(a, c.CID, "QA-A"); say("INFO field of A when it opens:", json.dumps(view(a)["box"])); a.keys(BOX, CLEAR); a.keys(BOX, MINE); time.sleep(1); v0 = view(a, c.CID); wait = pending(a); a.shot("A-before"); say("A before", json.dumps(v0))
    check(name + ": setup, A is on screen with its draft before the failure", v0["tab"]["key"] == key(c.CID) and v0["box"] == MINE and wait, {"tab": v0["tab"], "box": v0["box"], "pending": wait}); late.fail()
    settled(a, 0 if ordinary else 1); time.sleep(2); v = view(a, c.CID); a.shot("A-after"); a.dump("A-after"); say("A after", json.dumps(v)); go(a)
    same = ("tab", "header", "articles", "box", "images", "references", "queue"); check(name + ": the tab, the messages and the draft of A do not change", all(v[k] == v0[k] for k in same) and v["errors"] == [], {k: v[k] for k in same + ("errors",)})
    check(name + ": the draft of A is saved in A only", draft(a, c.CID) == MINE and drafts(a).keys() <= {c.CID, new}, drafts(a)); once(a, name, new, 1 if ordinary else 2)
    row = "//*[@data-attention-list='dock']//button[contains(.,'%s')]" % N; found = bool(a.find(row)); say("INFO attention list", json.dumps(v["attention"]), found)
    a.click(row if found else "//*[@role='tree']//*[@data-tree-key='%s']" % key(new)); time.sleep(4); a.shot("opened-with-one-click"); normal_tab(a, name, new, CLAUDE_ERROR, "opened with one click", None)
    check(name + ": the field does not have the draft of A", MINE not in (view(a)["box"] or ""), view(a)["box"]); show(a, c.CID, "QA-A"); v = view(a, c.CID); check(name + ": A still has its draft", v["box"] == MINE, v["box"]); a.kill()


# --- Case 5
def busy_second():
    """The second subscription refuses a new conversation as busy. Then the person runs it in a new worktree.
    The app never gives this refusal to a subscription turn, so the text of the real refusal is injected once. The next send is real."""
    name = "5-busy"; a = opened(name); n0 = len(trees(a)); busy(a); a.js("window.__qa.fail['chat_send:'+arguments[0]]=arguments[1]", N, BUSY); new_chat(a, N); first = sent(a, name, skip=0); home = home_of(a, first)["workspace"]
    # The backend writes the route of the conversation before it can refuse the turn. The app is waiting for the answer now.
    sql(a, ("update conversations set agent_backend='claude_session', agent_session_model='sonnet', subscription_account_id=? where id=?", (SECOND, first))); check(name + ": setup, the refusal is still pending when the route is written", not calls(a, text=N)[0]["done"], calls(a, text=N)[0]["done"])
    a.until(lambda: a.find(RUN), 40, "Run in a new worktree"); time.sleep(4); v = view(a, first); a.shot("refused"); say("refused", json.dumps(v), json.dumps(drafts(a)))
    x = calls(a, text=N); check(name + ": the second subscription refuses NEXT as busy and nothing is stored", len(x) == 1 and "busy" in (x[0].get("error") or "").lower() and not where(a, N), {"calls": x, "stored": where(a, N)})
    a.click(RUN); new = sent(a, name); settled(a); go(a); a.shot("after-failure"); a.dump("after-failure"); say("calls", json.dumps(a.js("return window.__qa.calls")))
    x = calls(a, text=N); check(name + ": the accepted send is the only one, in the conversation that the person sees", len(x) == 2 and where(a, N) == [new] and others(a) == [new], {"sends": [(i["conversationId"], i["done"], i.get("error")) for i in x], "stored": where(a, N), "others": others(a), "first": first})
    v = normal_tab(a, name, new, CLAUDE_ERROR, "after the failure", None); say("INFO field after the failure", json.dumps(v["box"]), json.dumps(drafts(a)), "hold", v["hold"])
    check(name + ": one new worktree, and the conversation is in it", len(trees(a)) == n0 + 1 and v["tree"] and v["tree"]["text"] and home_of(a, new)["workspace"] not in (None, home), {"trees": len(trees(a)), "from": home, "row": home_of(a, new)})
    time.sleep(10); check(name + ": nothing goes out by itself", len(calls(a, text=N)) == 2 and where(a, N) == [new], len(calls(a, text=N))); check(name + ": A and B do not change", history(a, c.CID) == [OLD] and draft(a, c.CID) == "" and draft(a, B) == "" and len(history(a, B)) == 2, {"A": history(a, c.CID), "B": history(a, B)}); a.kill()


# --- Case 3, recovery
def recover(how, restart):
    """Text is typed while the first reply is pending, which hides the new conversation. Is there a way back to it?
    Each way is first only looked at. Then the history of the workspace opens it (before a restart) or the search does (after it)."""
    name = "6-%s-%s" % (how, "restarted" if restart else "running"); a = refused(name); late = Late(); a.click(RUN); new = sent(a, name)
    a.until(lambda: where(a, N), 60, "NEXT stored"); time.sleep(.7); a.keys(BOX, KEPT if how == "text" else GONE); time.sleep(1)
    if how == "deleted": a.keys(BOX, CLEAR); time.sleep(.7)
    late.fail(); settled(a); go(a); a.shot("after"); say("after", json.dumps(view(a, new)), "drafts", json.dumps(drafts(a)))
    if restart:  # With no saved draft the app opens with no tab, so there is no composer to wait for.
        a.kill(); a.start(); a.js(SHIM); a.until(lambda: a.find("//*[@role='tree']//*[@data-tree-key='%s']" % key(c.CID)), 60, "sidebar"); time.sleep(6); a.shot("reopened")
    v = view(a, new); w = home_of(a, new)["workspace"]; button = "//*[@role='tree']//*[@data-tree-key='workspace:%s']//button[contains(@class,'project-tree-history-button')]" % w
    row = "//*[@role='tree']//*[@data-tree-key='%s']" % key(new); search = "//input[@aria-label='Search conversations']"; hit = "//button[@title and contains(@class,'block w-full')][contains(.,'%s')]" % N
    say("INFO on screen:", json.dumps(v)); say("INFO stored:", json.dumps(roles(a, new)), json.dumps(home_of(a, new)))
    say("INFO history buttons:", json.dumps(a.js("return [...document.querySelectorAll('.project-tree-history-button')].map(b=>[b.closest('[data-tree-key]').getAttribute('data-tree-key'),b.title])")), "workspace", w)
    check(name + ": INFO it is in the sidebar list", bool(v["tree"]), v["tree"]); check(name + ": INFO it is in Needs you", any(N in x for x in v["attention"]), v["attention"])
    has_history = bool(a.find(button)); a.keys(search, N); time.sleep(3); found = bool(a.find(hit)); a.shot("search")
    check(name + ": INFO the search finds it", found, a.js("return [...document.querySelectorAll('aside button[title]')].map(b=>b.innerText).filter(x=>x.includes('QA439')).slice(0,5)"))
    if restart and found: a.click(hit); time.sleep(4); a.keys(search, CLEAR); way = "opened by the search"
    else:
        a.keys(search, CLEAR); time.sleep(1)
        if has_history: a.js("document.querySelector('[data-tree-key=\"workspace:'+arguments[0]+'\"] .project-tree-history-button').click()", w); time.sleep(1.5); a.shot("history")
        check(name + ": INFO the history of its workspace has it", has_history and bool(a.find(row)), {"button": has_history})
        if a.find(row): a.click(row); way = "opened from the history"
        else: a.keys(search, N); time.sleep(3); a.click(hit); way = "opened by the search"
    time.sleep(5); a.shot("opened"); normal_tab(a, name, new, CLAUDE_ERROR, way, None); check(name + ": NEXT is stored once", where(a, N) == [new], where(a, N)); a.kill()


PLAN = [("1", worktree), ("1", worktree, None, True), ("1", worktree, "fails"), ("1", own_draft),
        ("2", ordinary, True), ("2", ordinary, False), ("2", held_route), ("2", queued_later),
        ("3", field, "empty"), ("3", field, "image"), ("3", field, "reference"), ("3", field, "deleted"), ("3", field, "text"), ("3", field, "reference", "answers"),
        ("4", left, False), ("4", left, True), ("5", busy_second),
        ("6", recover, "deleted", False), ("6", recover, "text", False), ("7", recover, "deleted", True), ("7", recover, "text", True)]

if __name__ == "__main__":
    say("blocked hosts", subprocess.run("getent ahosts api.anthropic.com claude.ai api.openai.com chatgpt.com api.halv.ai | sort -u", shell=True, capture_output=True, text=True).stdout.split("\n"))
    template(); only = os.environ.get("QA_ONLY", "").split(",")
    for group, fn, *args in PLAN:
        if only != [""] and group not in only and fn.__name__ not in only: continue
        run(fn, *args); subprocess.run(["pkill", "-9", "-f", "/.qa/bin/codex"])
        for f in ("cli.jsonl",):
            for d in os.listdir("/tmp/h424"):
                p = "/tmp/h424/%s/%s" % (d, f)
                if os.path.exists(p): shutil.copy(p, os.path.join(OUT, d, f))
    c.finish()
