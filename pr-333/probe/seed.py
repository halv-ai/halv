#!/usr/bin/python3
# seed.py <case> <port>: disposable conversations with html fences (QA #2181)
import sqlite3, sys, datetime
case, port = sys.argv[1], sys.argv[2]
db = f"/tmp/hq{case}n/Library/Application Support/ai.halv.qa{case}/halv.sqlite3"
U = f"http://127.0.0.1:{port}"
fence = lambda h: "```html\n" + h + "\n```"
filler = ("This paragraph is filler so the transcript is taller than the window. " * 12).strip()

tall = """<style>
  body { margin: 0; background: #f3f7f6; color: #19483e; font: 16px system-ui }
  main { padding: 36px; min-height: 900px }
  h1 { font-size: 28px; margin: 0 0 16px }
</style>
<main><h1>Weekly activity</h1>
<svg width="280" height="130" viewBox="0 0 280 130">
  <path d="M0 120 L55 80 L110 96 L165 40 L220 54 L280 10" fill="none" stroke="#148670" stroke-width="5"/>
</svg><p>Bottom of the tall preview is 900px down.</p></main>"""

reflow = ("<style>body{margin:0;font:16px/24px system-ui;color:#123}p{margin:8px 12px}</style><p>"
          + ("Reflowing words wrap with the window width. " * 14) + "</p>")

hostile = f"""<h3>Hostile</h3>
<script>top.__qaPwn = 'inline script'; parent.document.title = 'PWNED';</script>
<img src="{U}/img.png" onerror="top.__qaPwn='img onerror'">
<svg onload="top.__qaPwn='svg onload'"><circle r="10" cx="10" cy="10"/></svg>
<link rel="stylesheet" href="{U}/style.css"><link rel="prefetch" href="{U}/prefetch">
<meta http-equiv="refresh" content="0;url={U}/refresh">
<a id="qa-top" href="{U}/top-link" target="_top">top link</a>
<a id="qa-self" href="{U}/self-link">self link</a>
<a id="qa-blank" href="{U}/blank-link" target="_blank">blank link</a>
<form action="{U}/form" method="get"><input name="q" value="x"><button id="qa-submit">Submit</button></form>
<iframe srcdoc="<script>top.__qaPwn='nested'</script>"></iframe>
<object data="{U}/object"></object><embed src="{U}/embed">
<div style="background:url({U}/bg.png);width:20px;height:20px"></div>
<math><mtext><table><mglyph><style><meta http-equiv=refresh content="0;url={U}/mxss">"""

convs = {
    "qa2181-empty": ("QA empty fences", [
        ("user", "Show the fences"),
        ("assistant", "Script only:\n\n" + fence('<script>top.__qaPwn = "script-only";</script>')
         + "\n\nStyle only:\n\n" + fence("<style>body { background: red }</style>")
         + "\n\nLink and meta only:\n\n" + fence(f'<link rel="stylesheet" href="{U}/only.css">\n<meta http-equiv="refresh" content="0;url={U}/only-refresh">')
         + "\n\nHello:\n\n" + fence("<p>Hello</p>")),
    ]),
    "qa2181-long": ("QA long preview", sum([[("user", f"Question {i}"), ("assistant", f"Answer {i}. " + filler)] for i in range(1, 7)], [])
        + [("user", "Draw the weekly chart"), ("assistant", "Here it is:\n\n" + fence(tall))]),
    "qa2181-reflow": ("QA reflow preview", [("user", "Question"), ("assistant", "Answer. " + filler),
        ("user", "Wrap some text"), ("assistant", "Wrapped:\n\n" + fence(reflow))]),
    "qa2181-hostile": ("QA hostile preview", [("user", "Hostile"), ("assistant", "Hostile block:\n\n" + fence(hostile))]),
}
con = sqlite3.connect(db)
base = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=30)
k = 0
for n, (cid, (title, msgs)) in enumerate(convs.items()):
    t0 = (base + datetime.timedelta(minutes=n)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    con.execute("insert into conversations(id,title,model,created_at,updated_at) values(?,?,?,?,?)", (cid, title, "gpt-5.5", t0, t0))
    for i, (role, content) in enumerate(msgs):
        k += 1
        t = (base + datetime.timedelta(minutes=n, seconds=i)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        con.execute("insert into messages(id,conversation_id,role,content,created_at,model) values(?,?,?,?,?,?)",
                    (f"{cid}-{i}", cid, role, content, t, "gpt-5.5" if role == "assistant" else None))
con.commit()
print("seeded", len(convs), "conversations,", k, "messages")
