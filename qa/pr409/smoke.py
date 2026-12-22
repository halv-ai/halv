import json, os, subprocess, time, traceback
from lib import *

a = App("smoke").fresh()
try:
    a.start(); time.sleep(12)
    a.shot("first-open"); a.xshot("first-open"); d = a.dump("first-open")
    say("title", d["title"], "url", d["url"]); say("TEXT", d["text"][:1500]); say("LS", json.dumps(d["ls"])[:1500])
    say("CONTROLS", json.dumps(d["ctl"])[:4000])
    say("windows", subprocess.run(["wmctrl", "-lp"], capture_output=True, text=True).stdout)
    say("files", subprocess.run(["find", a.home, "-maxdepth", "6", "-not", "-path", "*/.git/*"], capture_output=True, text=True).stdout[:5000])
    say("tables", a.db("select name from sqlite_master where type='table' order by 1"))
    for t in ("conversations", "held_queues", "messages", "workspace_tabs", "projects"):
        say(t, a.db("select sql from sqlite_master where name=?", t)[0][0][:1800], a.db("select count(*) from " + t))
    say("--- second start with onboarding flags")
    for k, v in LS.items(): a.js("localStorage.setItem(arguments[0],arguments[1])", k, v)
    time.sleep(4); a.kill()
    a.start(); time.sleep(12); a.shot("second-open"); d = a.dump("second-open")
    say("TEXT", d["text"][:1500]); say("LS", json.dumps(d["ls"])[:1500]); say("CONTROLS", json.dumps(d["ctl"])[:5000])
    a.keys("//textarea", "QA409 hello"); time.sleep(2); a.shot("typed")
    say("draft", a.db("select id,title,draft,draft_only from conversations"))
    a.click("//button[@aria-label='Send message']"); time.sleep(10); a.shot("sent"); d = a.dump("sent")
    say("TEXT", d["text"][:1500]); say("CONTROLS", json.dumps(d["ctl"])[:5000])
    say("conversations", a.db("select * from conversations")); say("messages", a.db("select role,content from messages"))
    say("LOG", a.log())
except Exception:
    say(traceback.format_exc()); a.xshot("error")
    try: say(json.dumps(a.dump("error"))[:4000])
    except Exception as e: say(e)
    raise
finally:
    a.kill(); say("APPLOG", open(a.out + "/app.log").read()[-6000:]); say("LOG", a.log())
