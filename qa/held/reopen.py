"""After a queued message goes to a new worktree and its first turn fails, SIGKILL and reopen: can the user still reach the conversation?"""
import json, time
import cases as c
from cases import BOX, check, ready, run
from lib import say
from pr439 import OWN, RUN, calls, draft, go, refused, sql, tab, template, ui, where

SIDE = "return document.body.innerText"


def rows(a, label):
    cols = [x[1] for x in a.db("pragma table_info(conversations)")]
    keep = [k for k in ("id", "title", "draft", "draft_only", "project_id", "workspace_id", "archived_at", "mode", "agent_backend") if k in cols]
    say(label, "conversations", json.dumps(a.db("select %s from conversations" % ",".join(keep))))
    say(label, "messages", json.dumps(a.db("select conversation_id, role, substr(content,1,80), error from messages order by rowid")))
    say(label, "tabs", json.dumps(a.db("select * from workspace_tabs"), default=str))
    say(label, "queues", json.dumps(a.db("select conversation_id, substr(queue,1,400) from held_queues")))


ROWS = "return [...document.querySelectorAll('[role=treeitem]')].filter(x=>!x.querySelector('[role=treeitem]')).map(x=>x.innerText)"
SEARCH = "//input[@aria-label='Search conversations']"


def reach(a, name, n):
    """The two ways to a conversation without a tab: History of the worktree, and the search field."""
    def opened(): return a.js("return [...document.querySelectorAll('main, [role=main], body')][0].innerText.includes('You') && [...document.querySelectorAll('[role=tab][aria-selected=true]')].some(t=>(t.title+t.innerText).includes(arguments[0]))", n)
    a.js("document.querySelectorAll('.project-tree-history-button:not([data-open])').forEach(b=>b.click())"); time.sleep(2); a.shot("history"); inhist = n in " ".join(a.js(ROWS))
    check(name + ": History of the worktree lists the conversation", inhist, a.js(ROWS))
    a.js("document.querySelectorAll('.project-tree-history-button[data-open]').forEach(b=>b.click())"); time.sleep(1)
    a.keys(SEARCH, n); time.sleep(4); a.shot("search"); hit = "//nav[@aria-label='Conversations']//button[contains(normalize-space(.),'%s')]" % n
    check(name + ": search lists the conversation", bool(a.find(hit)), a.js("return document.querySelector('nav[aria-label=Conversations]')?.innerText"))
    if a.find(hit): a.click(hit); time.sleep(5); a.shot("opened-from-search"); say("window", a.js(SIDE)[:900])
    check(name + ": search opens the conversation, with its message", bool(opened()), a.js("return [...document.querySelectorAll('[role=tab]')].map(t=>[t.title||t.innerText,t.getAttribute('aria-selected')])"))


def probe(name, own, wait):
    a = refused(name, True); N = ui(a)["queue"][0]; say(name, "first in the queue", N); go(a); time.sleep(4)  # 1.12.1 puts TAIL first.
    a.js("window.__qa.pre['chat_send:'+arguments[0]]=8000", N); a.click(RUN); a.until(lambda: len(calls(a, text=N)) > 1, 60, "NEXT in transfer"); new = calls(a, text=N)[-1]["conversationId"]
    time.sleep(1)
    if own: sql(a, ("update conversations set draft=? where id=?", (OWN, new)))
    a.until(lambda: where(a, N), 40, "NEXT stored"); a.until(lambda: calls(a, text=N)[-1]["done"], 40, "end of the turn"); time.sleep(wait)
    a.shot("after-send"); rows(a, "before the kill"); a.kill(); rows(a, "after the kill"); a.start(); time.sleep(20); a.shot("reopened"); a.dump("reopened"); rows(a, "reopened")
    check(name + ": the message is stored once after the reopen", where(a, N) == [new], where(a, N))
    check(name + ": the saved draft is as it was", draft(a, new) == (OWN if own else ""), draft(a, new))
    say(name, "INFO tree lists the conversation by itself:", any(N in r for r in a.js(ROWS)), json.dumps(a.js(ROWS)))
    reach(a, name, N); rows(a, "after the search")
    a.kill(); a.start(); time.sleep(15); a.shot("third-start"); check(name + ": after that the tree keeps the conversation on the next start", any(N in r for r in a.js(ROWS)), a.js(ROWS)); a.kill()


if __name__ == "__main__":
    template()
    for p in (("plain-now", False, 1), ("own-now", True, 1)): run(probe, *p)
    c.finish()
