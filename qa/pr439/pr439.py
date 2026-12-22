"""PR 439 QA: a queued message that goes to a new worktree conversation leaves no copy behind."""
import json, os, re, shutil, sqlite3, subprocess, time
import cases as c
from cases import BOX, ENTER, CONTROL, RESULTS, check, prompts, ready, run
from lib import App, LS, OUT, say

OLD, N, T, LATER, OWN = "QA439-OLD", "QA439-NEXT", "QA439-TAIL", "QA439-LATER", "QA439-OWN"
B = "22222222-2222-4222-8222-222222222222"
SECOND = "qa-second"
NATIVE = "gpt-5.6-sol"
RUN = "//button[@data-message-action='run-in-new-worktree']"
GONE = "The failed message is no longer available to retry."

# Webview only. This head does not have the fix of PR 438, so chat_send refuses a native model
# when it gets dispatchId. The profile has no API key, so the credential status is a fixture.
SHIM = r"""
const q=window.__qa={calls:[],pre:{},post:{},status:0};const real=window.fetch.bind(window);
const nap=ms=>new Promise(r=>setTimeout(r,ms));
window.fetch=async(url,init)=>{const u=String(url&&url.url||url);if(!u.startsWith('ipc://localhost/'))return real(url,init);
 const cmd=decodeURIComponent(u.slice(16));
 if(cmd==='auth_credential_status'){q.status++;return new Response(JSON.stringify({apiKey:{masked:'qa'}}),{status:200,headers:{'Content-Type':'application/json','Tauri-Response':'ok'}})}
 if(!['chat_send','chat_run_shell','workspace_create_worktree','workspace_bind_conversation','storage_create_conversation_draft'].includes(cmd))return real(url,init);
 let b={};try{b=JSON.parse(init.body)}catch(e){b={unread:String(e)}}
 const e={cmd,t:Date.now(),text:b.text??b.command??b.draft??null,conversationId:b.conversationId??null,heldQueueId:b.heldQueueId??null,heldQueueConversationId:b.heldQueueConversationId??null,
  agentBackend:b.agentBackend??null,model:b.model??null,workspaceId:b.workspaceId??null,accountId:b.accountId??null,subscriptionOnly:b.subscriptionOnly??null,mode:b.conversationMode??null,stripped:false,done:null};
 if(cmd==='chat_send'&&!b.agentBackend&&'dispatchId' in b){delete b.dispatchId;e.stripped=true;init={...init,body:JSON.stringify(b)}}
 q.calls.push(e);const k=cmd+':'+(e.text??'');
 const pre=q.pre[k]??q.pre[cmd];if(pre)await nap(pre);
 const r=await real(url,init);const post=q.post[k]??q.post[cmd];if(post)await nap(post);
 e.done=r.headers.get('Tauri-Response');if(e.done!=='ok')e.error=(await r.clone().text()).slice(0,300);return r};
return true"""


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
def convs(a): return [r[0] for r in a.db("select id from conversations")]
def others(a): return [x for x in convs(a) if x not in (c.CID, B)]
def trees(a): return subprocess.run(["git", "-C", a.home + "/repos/alpha", "worktree", "list"], capture_output=True, text=True).stdout.strip().splitlines()
def calls(a, cmd="chat_send", text=None): return [x for x in a.js("return window.__qa.calls") if x["cmd"] == cmd and (text is None or x["text"] == text)]


def ui(a):
    return a.js("""return {queue:[...document.querySelectorAll('button[aria-label="Remove queued message"]')].map(b=>b.parentElement.querySelector('span.truncate').textContent),
      box:document.querySelector('textarea[aria-label="Message"]')?.value??null,
      tab:document.querySelector('[role=tab][aria-selected=true]')?.title??null,
      run:document.querySelector('[data-message-action="run-in-new-worktree"]')?.innerText??null}""")


def invoke(a, cmd, args):
    return a.req("POST", a.s("/execute/async"), {"script": "const [c,p,d]=arguments;window.__TAURI_INTERNALS__.invoke(c,p).then(r=>d({ok:r}),e=>d({error:String(e.message??e)}))", "args": [cmd, args]})


def set_ls(a, k, v): a.js("localStorage.setItem(arguments[0],arguments[1])", k, v)


def template():
    """A trusted project with conversation A (native model, history) and conversation B. New conversations use Claude Code."""
    a = c.template(); a.start(); time.sleep(5)
    models = invoke(a, "chat_list_models", {}); say("models", json.dumps(models)[:900])
    r = invoke(a, "preferences_set_conversation_defaults", dict(defaultModel="sonnet", defaultEffort="high", defaultAgentMode=True, defaultApprovalPolicy=None, defaultFastMode=False))
    say("defaults", json.dumps(r)[:900]); a.dump("template"); time.sleep(2); a.kill()
    d = sqlite3.connect(a.db_path); d.row_factory = sqlite3.Row
    d.execute("update conversations set title='QA-A',model=?,agent_backend=null,agent_session_model=null,draft='',draft_only=0 where id=?", (NATIVE, c.CID))
    row = dict(d.execute("select * from conversations where id=?", (c.CID,)).fetchone()); say("conversation row", json.dumps(row, default=str))
    row.update(id=B, title="QA-B")
    d.execute("insert into conversations(%s) values(%s)" % (",".join(row), ",".join("?" * len(row))), list(row.values()))
    for i, (cid, role, text) in enumerate([(c.CID, "user", OLD), (c.CID, "assistant", "old answer"), (B, "user", "QA439-B"), (B, "assistant", "old answer")]):
        d.execute("insert into messages(id,conversation_id,role,content,created_at,model) values(?,?,?,?,?,?)", ("33333333-3333-4333-8333-%012d" % i, cid, role, text, "2026-12-22T00:00:%02dZ" % i, NATIVE))
    d.execute("delete from workspace_tabs")
    for i, cid in enumerate((B, c.CID)): d.execute("insert into workspace_tabs(tab_key,conversation_id,position,created_at,activated_at) values(?,?,?,1,?)", ("conversation:" + cid, cid, i, i + 1))
    d.commit(); d.close(); return a


def wallet(a):
    """A second Claude account with invented data. The workflow blocks api.anthropic.com."""
    now = "2026-12-22T00:00:00Z"; root = a.data + "/accounts"; home = "%s/claude/%s/home" % (root, SECOND); os.makedirs(home, mode=0o700)
    acc = dict(id=SECOND, email="second@halv-qa.invalid", organizationId="00000000-0000-4000-8000-000000000002", organizationName="Halv QA second", plan="max", createdAt=now, updatedAt=now)
    def put(p, v):
        with open(p, "w") as f: json.dump(v, f)
        os.chmod(p, 0o600)
    put(root + "/wallet.json", {"version": 1, "claude": {"activeId": None, "accounts": [acc]}, "codex": {"activeId": None, "accounts": []}})
    put("%s/claude/%s/account.json" % (root, SECOND), {"version": 1, "provider": "claude", "id": SECOND})
    put(home + "/.claude.json", {"oauthAccount": {"emailAddress": acc["email"], "accountUuid": "00000000-0000-4000-8000-000000000003", "organizationUuid": acc["organizationId"], "organizationName": acc["organizationName"]}})
    put(home + "/.credentials.json", {"claudeAiOauth": {"accessToken": "qa-fixture-not-a-token", "refreshToken": "qa-fixture-not-a-token", "expiresAt": int(time.time() * 1000) + 86400000, "scopes": ["user:inference", "user:profile"], "subscriptionType": "max"}})


def tab(a, title):
    """Open a conversation by its tab, or in the sidebar when its tab is in another worktree."""
    strip = "//*[@role='tab'][@title='%s' or contains(.,'%s')]" % (title, title); row = "//*[@role='treeitem'][not(.//*[@role='treeitem'])][contains(.,'%s')]" % title
    # A conversation without a tab is in the History of its worktree. The mouse shows the button of that list.
    if not a.find(strip) and not a.find(row): a.js("document.querySelectorAll('.project-tree-history-button:not([data-open])').forEach(b=>b.click())"); time.sleep(1); a.shot("history")
    a.click(strip if a.find(strip) else row); a.until(lambda: title in (ui(a)["tab"] or ""), 15, "tab " + title); time.sleep(1.5)


def go(a):
    """End the shell command of B, so its workspace is free."""
    open(a.home + "/repos/alpha/.git/qa-go", "w").close()


def refused(name, limited):
    """The real refusal: B uses the workspace, NEXT leads the queue of A and TAIL is behind it."""
    a = App(name); shutil.rmtree(a.home, ignore_errors=True)
    shutil.copytree("/tmp/h424/template", a.home, symlinks=True, ignore=lambda d, n: [x for x in n if x.endswith((".sock", ".lock"))])
    for rc in (".profile", ".bash_profile", ".bashrc", ".zshenv"):
        with open(a.home + "/" + rc, "w") as f: f.write('export PATH="%s/.qa/bin:$PATH"\n' % a.home)
    open(a.home + "/claude-fixture.log", "w").close()
    q = [dict(conversationId=c.CID, id="00000000-0000-4000-8000-000000000001", origin="user", text=N, editableText=N)]
    sql(a, ("update projects set root_path=?", (a.home + "/repos/alpha",)), "delete from held_queues", ("insert into held_queues values(?,?)", (c.CID, json.dumps(q))))
    if limited:
        wallet(a); a.start(); ready(a)
        set_ls(a, "halv.feature-flags.v1", '{"agentChat":true}'); set_ls(a, "halv.agent-auto-continue.v1", '{"enabled":true,"offered":true}')
        set_ls(a, "halv.agent-limit-resets.v1", json.dumps([{"agent": "claude", "id": None, "resetsAt": int(time.time() * 1000) + 7200000}]))
        time.sleep(4); a.kill()
    a.start(); a.js(SHIM); ready(a); a.js("window.dispatchEvent(new Event('focus'))"); time.sleep(6)
    if limited:
        w = invoke(a, "wallet_list", {}); say("wallet", json.dumps(w)[:700]); say("limits", a.js("return localStorage.getItem('halv.agent-limit-resets.v1')"))
    a.dump("opened"); tab(a, "QA-B")
    a.keys(BOX, "!while [ ! -e .git/qa-go ]; do sleep 0.3; done" + ENTER)
    a.until(lambda: any(t.startswith("!while") for t in history(a, B)), 30, "shell command of B"); time.sleep(1); a.shot("b-uses-workspace")
    tab(a, "QA-A"); a.keys(BOX, T + ENTER)
    try: a.until(lambda: a.find(RUN), 40, "Run in a new worktree")
    finally: a.dump("refused"); say("calls", json.dumps(a.js("return window.__qa.calls")))
    time.sleep(5); u = ui(a); a.shot("refused")
    check(name + ": setup, NEXT is refused as busy and leads the queue, TAIL is behind it", u["queue"] == [N, T] and queue(a) == [N, T] and not where(a, N), {"ui": u, "sqlite": queue(a)})
    return a


def open_conv(a, cid):
    title = a.db("select title from conversations where id=?", cid)[0][0]; say("open", cid, title)
    tab(a, title); time.sleep(1)


def reroute_check(a, name, limited):
    x = calls(a, text=N)[-1]; say("send of NEXT", json.dumps(x))
    want = (SECOND, True) if limited else (None, None)
    check(name + (": the send used the automatic continue to the second subscription" if limited else ": the send used the new conversation's own route"),
          (x["accountId"], x["subscriptionOnly"]) == want and x["agentBackend"] == "claude_session" and x["heldQueueConversationId"] == c.CID, x)


def final(a, name, new, tail=(T,), own="", hist=None):
    """The end state in SQLite and on screen, then again after a SIGKILL and a new start."""
    hist = hist or [OLD]
    def look(label):
        check("%s: %s, NEXT is stored once, in the new conversation" % (name, label), where(a, N) == [new], where(a, N))
        check("%s: %s, the queue of A does not have NEXT" % (name, label), queue(a) == list(tail), queue(a))
        check("%s: %s, the saved draft of the new conversation is %s" % (name, label, own or "empty"), draft(a, new) == own, draft(a, new))
        check("%s: %s, the new conversation has no queue" % (name, label), queue(a, new) == [], queue(a, new))
        tab(a, "QA-A"); u = ui(a); a.shot(label.replace(" ", "-") + "-A")
        check("%s: %s, A shows the same queue and an empty field" % (name, label), u["queue"] == list(tail) and u["box"] == "", u)
        open_conv(a, new); u = ui(a); a.shot(label.replace(" ", "-") + "-new"); a.dump(label.replace(" ", "-") + "-new")
        text = a.js("return document.body.innerText")
        check("%s: %s, the new conversation shows NEXT and its field is %s" % (name, label, own or "empty"), N in text and u["box"] == own and u["queue"] == [], u)
    look("live"); before = users(a); say("prompts", prompts(a)); a.kill()
    a.start(); ready(a); time.sleep(6); look("reopened")
    check(name + ": the new start sends nothing", users(a) == before, users(a)); a.kill()


def worktree(limited):
    name = "2-limit" if limited else "1-worktree"; a = refused(name, limited); n0 = len(trees(a))
    a.click(RUN); time.sleep(.3); a.shot("clicked"); a.until(lambda: where(a, N), 60, "NEXT stored"); time.sleep(8); a.shot("after-click"); go(a)
    say("calls", json.dumps(a.js("return window.__qa.calls"))); reroute_check(a, name, limited); new = where(a, N)[0]
    say("roles in the new conversation", a.db("select role, substr(content,1,200), error from messages where conversation_id=? order by rowid", new))
    check(name + ": one new worktree and one new conversation", len(trees(a)) == n0 + 1 and others(a) == [new], {"trees": trees(a), "others": others(a)})
    if not limited: check(name + ": the CLI gets NEXT once", prompts(a).count(N) == 1, prompts(a))
    final(a, name, new)


def later(limited):
    name = "3-later-" + ("limit" if limited else "worktree"); a = refused(name, limited); go(a); time.sleep(4)
    a.js("window.__qa.pre['chat_send:'+arguments[0]]=14000", N); a.click(RUN); a.until(lambda: len(calls(a, text=N)) > 1, 60, "NEXT in transfer")
    tab(a, "QA-A"); u = ui(a); a.shot("next-in-transfer"); check(name + ": NEXT is in transfer and is not in the queue on screen", u["queue"] == [T] and not where(a, N), u)
    a.keys(BOX, LATER + ENTER); seen = []; end = time.time() + 26; shot = False
    while time.time() < end:
        q = ui(a)["queue"]; seen += [q] if not seen or seen[-1] != q else []
        if not shot and time.time() > end - 24: shot = True; a.shot("later-sent")
        time.sleep(.2)
    a.shot("after-later"); say("queue on screen over time", json.dumps(seen)); say("calls", json.dumps(a.js("return window.__qa.calls"))); say("users", json.dumps(users(a)), "queue", queue(a))
    check(name + ": NEXT never comes back on screen", all(N not in q for q in seen), seen)
    check(name + ": LATER is kept once, in the history or in the queue of A", (queue(a) + history(a, c.CID)).count(LATER) == 1 and len(where(a, LATER)) < 2, {"queue": queue(a), "stored": where(a, LATER)}); reroute_check(a, name, limited)
    check(name + ": NEXT goes out once", len(calls(a, text=N)) == 2 and len(where(a, N)) == 1, [x["conversationId"] for x in calls(a, text=N)])
    left = queue(a); check(name + ": TAIL is kept once", (left + history(a, c.CID)).count(T) == 1, {"queue": left, "history": history(a, c.CID)})
    if LATER in left:
        # The fixture account ends the turn of NEXT with an error, so the queue waits. The user sends LATER with Edit.
        a.click("(//button[@aria-label='Edit queued message'])[1]"); time.sleep(1); a.keys(BOX, ENTER); a.until(lambda: where(a, LATER), 40, "LATER stored"); time.sleep(5); a.shot("later-stored"); left = queue(a)
        check(name + ": LATER is sent from the queue and stored once", where(a, LATER) == [c.CID] and left == [T], {"queue": left, "history": history(a, c.CID)})
    final(a, name, where(a, N)[0], tail=left if N not in left else (T,))


def refuses(limited):
    name = "4-refused-" + ("limit" if limited else "worktree"); a = refused(name, limited); go(a); time.sleep(4)
    sql(a, "create trigger qa_refuse before insert on messages when new.content='%s' begin select raise(abort,'QA storage error'); end" % N)
    a.click(RUN); a.until(lambda: [x for x in calls(a, text=N) if x["done"]][1:], 60, "second refusal"); time.sleep(6); a.shot("after-click"); say("calls", json.dumps(calls(a)))
    reroute_check(a, name, limited); tab(a, "QA-A"); u = ui(a); a.shot("back-in-queue")
    check(name + ": NEXT is first in the queue again, before TAIL", u["queue"] == [N, T] and queue(a) == [N, T], {"ui": u, "sqlite": queue(a)})
    check(name + ": nothing is stored", not where(a, N) and not where(a, T), users(a)); say("drafts of the new conversations", {x: draft(a, x) for x in others(a)})
    a.click("(//button[@aria-label='Edit queued message'])[1]"); time.sleep(2); u = ui(a); a.shot("edit")
    check(name + ": Edit moves NEXT to the field", u["box"] == N and u["queue"] == [T], u)
    sql(a, "drop trigger qa_refuse"); a.keys(BOX, " edited" + ENTER); time.sleep(12); a.shot("edited-sent"); say("calls", json.dumps(calls(a)))
    e = [t for _, t in users(a) if t.startswith(N)]; check(name + ": the edited text is stored once and the old text never", e == [N + " edited"], users(a))
    check(name + ": the edited text is not in the queue", not [t for t in queue(a) if t.startswith(N)], queue(a)); a.kill()


def removed():
    name = "5-removed"; a = refused(name, False); n0 = len(trees(a)); sent = len(calls(a, text=N))
    a.js("window.__qa.post['workspace_create_worktree']=9000"); a.click(RUN); a.until(lambda: calls(a, "workspace_create_worktree"), 30, "worktree request"); time.sleep(2)
    u = ui(a); a.shot("creating"); check(name + ": the button shows the creation", u["run"] == "Creating worktree..." and u["queue"] == [N, T], u)
    a.click("(//button[@aria-label='Remove queued message'])[1]"); time.sleep(1); a.shot("removed"); time.sleep(14); u = ui(a); a.shot("after-creation"); go(a)
    check(name + ": nothing is sent", len(calls(a, text=N)) == sent and not where(a, N) and others(a) == [], {"calls": calls(a), "users": users(a), "others": others(a)})
    check(name + ": only TAIL is in the queue", u["queue"] == [T] and queue(a) == [T], {"ui": u, "sqlite": queue(a)})
    check(name + ": the app gives the reason", GONE in a.js("return document.body.innerText"), u); say("worktrees", n0, trees(a))
    a.kill(); a.start(); ready(a); time.sleep(6); a.shot("reopened"); u = ui(a)
    check(name + ": the reopened app does not have NEXT", u["queue"] == [T] and not where(a, N) and prompts(a) == [], u); a.kill()


def own_draft():
    name = "6-own-draft"; a = refused(name, True); go(a); time.sleep(4)
    a.js("window.__qa.pre['chat_send:'+arguments[0]]=8000", N); a.click(RUN); a.until(lambda: len(calls(a, text=N)) > 1, 60, "NEXT in transfer"); new = calls(a, text=N)[-1]["conversationId"]
    time.sleep(1); check(name + ": the reserved conversation has the text of NEXT as its draft", draft(a, new) == N, draft(a, new))
    sql(a, ("update conversations set draft=? where id=?", (OWN, new))); a.until(lambda: where(a, N), 40, "NEXT stored"); time.sleep(6); a.shot("after-click")
    reroute_check(a, name, True); check(name + ": the other draft stays after the message is stored", draft(a, new) == OWN, draft(a, new))
    a.kill(); a.start(); ready(a); time.sleep(6); open_conv(a, new); u = ui(a); a.shot("reopened-new")
    check(name + ": the reopened app shows the other draft", u["box"] == OWN and where(a, N) == [new], u); a.kill()


if __name__ == "__main__":
    template()
    only = os.environ.get("ONLY")
    for p in [(worktree, False), (worktree, True), (later, False), (later, True), (refuses, False), (refuses, True), (removed,), (own_draft,)]:
        if not only or re.search(only, p[0].__name__ + str(p[1:])): run(*p)
    c.finish()
