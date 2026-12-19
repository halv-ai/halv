#!/usr/bin/python3
# seed2.py <case> <port>: hostile preview without the mXSS vector, so the sanitizer keeps a frame (QA #2181)
import sqlite3, sys, datetime
case, port = sys.argv[1], sys.argv[2]; U = f"http://127.0.0.1:{port}"
db = f"/tmp/hq{case}n/Library/Application Support/ai.halv.qa{case}/halv.sqlite3"
h = f"""<h3>Links and forms</h3>
<p><a id="qa-top" href="{U}/top-link" target="_top">top link</a> <a id="qa-self" href="{U}/self-link">self link</a> <a id="qa-blank" href="{U}/blank-link" target="_blank">blank link</a> <a id="qa-js" href="javascript:top.__qaPwn='js-href'">js link</a></p>
<form action="{U}/form" method="get"><input name="q" value="x"><button id="qa-submit">Submit</button></form>
<img src="{U}/img.png" alt="remote image" width="40" height="40">
<div style="background:url({U}/bg.png);width:40px;height:40px;border:1px solid #888">bg</div>
<svg width="60" height="30"><a href="{U}/svg-link"><text x="0" y="20">svg link</text></a><image href="{U}/svg-image.png" width="10" height="10"/></svg>
<p style="background:#eef">Static content that should render.</p>"""
t = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
con = sqlite3.connect(db)
con.execute("insert into conversations(id,title,model,created_at,updated_at) values('qa2181-hostile2','QA hostile links',?,?,?)", ("gpt-5.5", t, t))
con.execute("insert into messages(id,conversation_id,role,content,created_at,model) values('qa2181-hostile2-0','qa2181-hostile2','user','Links',?,NULL)", (t,))
con.execute("insert into messages(id,conversation_id,role,content,created_at,model) values('qa2181-hostile2-1','qa2181-hostile2','assistant',?,?,'gpt-5.5')", ("Links block:\n\n```html\n" + h + "\n```", t))
con.commit(); print("seeded hostile2")
