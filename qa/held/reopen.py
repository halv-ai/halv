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


def probe(name, own, wait):
    a = refused(name, True); N = ui(a)["queue"][0]; say(name, "first in the queue", N); go(a); time.sleep(4)  # 1.12.1 puts TAIL first.
    a.js("window.__qa.pre['chat_send:'+arguments[0]]=8000", N); a.click(RUN); a.until(lambda: len(calls(a, text=N)) > 1, 60, "NEXT in transfer"); new = calls(a, text=N)[-1]["conversationId"]
    time.sleep(1)
    if own: sql(a, ("update conversations set draft=? where id=?", (OWN, new)))
    a.until(lambda: where(a, N), 40, "NEXT stored"); a.until(lambda: calls(a, text=N)[-1]["done"], 40, "end of the turn"); time.sleep(wait)
    a.shot("after-send"); rows(a, "before the kill"); a.kill(); rows(a, "after the kill"); a.start(); time.sleep(20); a.shot("reopened"); a.dump("reopened"); rows(a, "reopened")
    check(name + ": the message is stored once after the reopen", where(a, N) == [new], where(a, N))
    check(name + ": the saved draft is as it was", draft(a, new) == (OWN if own else ""), draft(a, new))
    check(name + ": the reopened window shows the conversation by itself", N in a.js(SIDE), a.js(SIDE)[:600])
    if a.find("//*[normalize-space()='QA-A']"):
        a.click("//*[normalize-space()='QA-A']"); time.sleep(4); a.shot("other-conversation"); say("window with QA-A open", a.js(SIDE)[:600])
    check(name + ": the user can find the conversation in the sidebar", N in a.js(SIDE), a.js(SIDE)[:600])
    a.kill(); a.start(); time.sleep(20); a.shot("third-start"); check(name + ": the conversation is there on the next start", N in a.js(SIDE), a.js(SIDE)[:600]); a.kill()


if __name__ == "__main__":
    template()
    for p in (("plain-now", False, 1), ("plain-later", False, 25), ("own-now", True, 1), ("own-later", True, 25)): run(probe, *p)
    c.finish()
