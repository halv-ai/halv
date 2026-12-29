#!/usr/bin/python3 -I
# QA fixture of two CLIs, by file name: claude (stream-json) and codex (app-server). No network, no credentials.
# The last QA token of the prompt picks the answer: ...s streams 30 pieces in about 4 s, ...l 200 pieces in about 40 s, ...m 90 pieces in about 18 s, any other one 4 pieces at once.
import sys, os, json, time, uuid, select, re
KIND = "codex" if "codex" in os.path.basename(sys.argv[0]) else "claude"; HOME = os.environ.get("HOME", "/tmp"); a = sys.argv[1:]
def note(ev, **k):
    with open(HOME + "/cli.jsonl", "a") as f: f.write(json.dumps(dict(t=round(time.time() * 1000, 1), cli=KIND, pid=os.getpid(), ev=ev, **k)) + "\n")
def slow(k):
    try: s = json.load(open(HOME + "/.fake-slow")).get(k, 0)
    except (OSError, ValueError): s = 0
    if s: note("slow", what=k, seconds=s); time.sleep(s)
def out(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
note("start", argv=[x[:160] for x in a][:60])
if "--version" in a: print("2.1.100 (Claude Code)" if KIND == "claude" else "codex-cli 0.174.0"); sys.exit(0)
if a[:2] in (["auth", "status"], ["login", "status"]): print("Logged in (Halv QA fixture)" if KIND == "claude" else "Logged in using ChatGPT"); sys.exit(0)
if not ("stream-json" in a if KIND == "claude" else "app-server" in a):
    if not (sys.stdin.isatty() and sys.stdout.isatty()): print("QA fixture"); sys.exit(0)
    # The terminal CLI. The message is the positional argument, or typed text. HOME/.fake-term-refuse holds the seconds of silence before it exits with code 1. With a second value, it writes a line first and exits with that code. A third value is the silence before that line.
    found = re.findall(r"qa3848[a-z0-9]+", " ".join(a)); arg = ([x for x in found if x.endswith(("s", "l"))] or found or [None])[-1]
    if os.path.exists(HOME + "/.fake-term-refuse"): 
        end = open(HOME + "/.fake-term-refuse").read().split(); note("terminal refused", token=arg, output=len(end) > 1)
        if len(end) > 2: time.sleep(float(end[2]))
        if len(end) > 1: os.write(1, b"QA terminal output\r\n"); note("terminal output", token=arg)
        time.sleep(float(end[0])); sys.exit(int(end[1]) if len(end) > 1 else 1)
    import tty; tty.setraw(0); os.write(1, b"\x1b[?2004hQA terminal fixture\r\n> ")
    if arg: note("prompt", token=arg, tokens=found, quoted="Quoted conversation" in " ".join(a), images=0, terminal="argument"); os.write(1, b"got " + arg.encode() + b"\r\n> ")
    typed = b""
    while True:
        c = os.read(0, 65536)
        if not c or c == b"\x03": sys.exit(0)
        typed += c; os.write(1, c)
        if b"\r" in typed:
            for t in re.findall(r"qa3848[a-z0-9]+", typed.decode("utf-8", "replace")): note("prompt", token=t, quoted=b"Quoted conversation" in typed, images=0, terminal="typed")
            typed = b""; os.write(1, b"\r\n> ")
slow("main"); buf = b""; job = None; n = 0
sid = a[a.index("--resume") + 1] if "--resume" in a else str(uuid.uuid4()); model = a[a.index("--model") + 1] if "--model" in a else "claude-sonnet-4-5"
def parts(text):
    """The typed text, the @titles under it, and the quoted conversations that the app adds."""
    head, *blocks = re.split(r'Quoted conversation \(context only\): ', text); lines = head.strip().split("\n")
    return dict(body="\n".join(l for l in lines if not l.startswith("@")), refs=[l for l in lines if l.startswith("@")], quotes=[dict(title=b.split("\n")[0].strip('"'), tokens=sorted(set(re.findall(r"qa3848[a-z0-9]+", b)))) for b in blocks])
def begin(text, **k):
    global job, n
    n += 1; part = parts(text); found = re.findall(r"qa3848[a-z0-9]+", part["body"]) or re.findall(r"qa3848[a-z0-9]+", text); tok = ([x for x in found if x.endswith(("s", "l", "m"))] or found or ["?"])[-1]; long = tok.endswith(("s", "l", "m")); note("prompt", token=tok, tokens=found, chars=len(text), text=text[:4000], steer=False, **part, images=k.pop("images", 0), quoted="Quoted conversation" in text, session=k.get("thread") or sid)
    job = dict(k, token=tok, i=0, count=200 if tok.endswith("l") else 90 if tok.endswith("m") else 30 if long else 4, gap=.2 if tok.endswith(("l", "m")) else .12 if long else .03, due=time.time() + (.2 if long else .05), text="", n=n)
def steered(text):
    """A message in the middle of an answer joins the running turn."""
    part = parts(text); found = re.findall(r"qa3848[a-z0-9]+", part["body"]); note("prompt", token=(found or ["?"])[-1], tokens=found, chars=len(text), text=text[:4000], steer=True, during=job["token"], session=job.get("thread") or sid, images=0, quoted="Quoted conversation" in text, **part)
def piece():
    global job
    j = job; j["i"] += 1; end = j["i"] == j["count"]
    s = "%s piece %d. " % (j["token"], j["i"]) + ("END-%s" % j["token"] if end else ""); j["text"] += s; j["due"] = time.time() + j["gap"]
    if KIND == "claude": out({"type": "assistant", "session_id": sid, "message": {"id": "msg_" + uuid.uuid4().hex[:12], "role": "assistant", "model": model, "content": [{"type": "text", "text": s}], "usage": {"input_tokens": 10, "output_tokens": 5}}})
    else:
        ids = {"threadId": j["thread"], "turnId": j["turn"]}
        if j["i"] == 1: out({"method": "item/started", "params": dict(ids, item={"type": "agentMessage", "id": "msg-%d" % j["n"], "text": ""})})
        out({"method": "item/agentMessage/delta", "params": dict(ids, itemId="msg-%d" % j["n"], delta=s)})
    note("piece", token=j["token"], i=j["i"])
    if end: finish("completed")
def finish(status):
    global job
    j, job = job, None; note(status, token=j["token"], pieces=j["i"]); done = status == "completed"
    if KIND == "claude": out({"type": "result", "subtype": "success" if done else "error_during_execution", "is_error": False, "result": j["text"] if done else "", "session_id": sid, "num_turns": 1, "duration_ms": 1, "total_cost_usd": 0.0, "usage": {"input_tokens": 10, "output_tokens": 5}}); return
    ids = {"threadId": j["thread"], "turnId": j["turn"]}; u = {"inputTokens": 10, "cachedInputTokens": 0, "outputTokens": 5, "reasoningOutputTokens": 0, "totalTokens": 15}
    if done: out({"method": "item/completed", "params": dict(ids, item={"type": "agentMessage", "id": "msg-%d" % j["n"], "text": j["text"]})}); out({"method": "thread/tokenUsage/updated", "params": dict(ids, tokenUsage={"last": u, "total": u})})
    out({"method": "turn/completed", "params": {"threadId": j["thread"], "turn": {"id": j["turn"], "items": [], "status": status, "error": None}}})
def claude(m):
    if m.get("type") == "control_request":
        kind = (m.get("request") or {}).get("subtype"); note("control", kind=kind, token=job and job["token"]); out({"type": "control_response", "response": {"subtype": "success", "request_id": m.get("request_id"), "response": {}}})
        if kind == "interrupt" and job: finish("interrupted")
    elif m.get("type") == "user":
        c = (m.get("message") or {}).get("content"); text = c if isinstance(c, str) else " ".join(x.get("text", "") for x in c or [])
        if "--replay-user-messages" in a: out(dict(m, session_id=sid))
        if job: steered(text); return
        begin(text, images=0 if isinstance(c, str) else sum(x.get("type") == "image" for x in c or []))
def codex(m):
    mid, meth, p = m.get("id"), m.get("method"), m.get("params") or {}
    if meth and meth != "initialized": note("rpc", method=meth)
    if mid is None or meth is None: return
    slow(meth); r = {}
    if meth == "initialize": r = {"userAgent": "codex_cli_rs/0.174.0 (QA fixture)", "codexHome": HOME + "/.codex"}
    elif meth == "account/read": r = {"requiresOpenaiAuth": True, "account": {"type": "chatgpt", "email": "qa@halv-qa.invalid", "planType": "plus"}}
    elif meth == "account/rateLimits/read": r = {"rateLimits": {"primary": None, "secondary": None, "credits": {"hasCredits": True, "unlimited": False, "balance": None}}}
    elif meth == "model/list": r = {"data": [{"id": "gpt-5.5-codex", "model": "gpt-5.5-codex", "displayName": "GPT-5.5 Codex", "description": "QA fixture", "hidden": False, "isDefault": True, "supportedReasoningEfforts": [{"reasoningEffort": "medium", "description": ""}], "defaultReasoningEffort": "medium"}], "nextCursor": None}
    elif meth in ("thread/start", "thread/resume"): r = {"thread": {"id": p.get("threadId") or str(uuid.uuid4()), "modelProvider": "openai"}, "model": p.get("model") or "gpt-5.5-codex"}
    elif meth == "turn/start":
        turn = "turn-" + uuid.uuid4().hex[:8]; t = {"id": turn, "items": [], "status": "inProgress", "error": None}
        out({"id": mid, "result": {"turn": t}}); out({"method": "turn/started", "params": {"threadId": p.get("threadId"), "turn": t}})
        begin(" ".join(x.get("text", "") for x in p.get("input") or []), thread=p.get("threadId"), turn=turn, images=sum("mage" in (x.get("type") or "") for x in p.get("input") or [])); return
    elif meth == "turn/steer":
        if not job: out({"id": mid, "error": {"code": -32600, "message": "no active turn"}}); return
        if os.path.exists(HOME + "/.fake-steer-refuse"): note("steer refused", token=job["token"]); out({"id": mid, "error": {"code": -32600, "message": "qa refused: the steer"}}); return
        steered(" ".join(x.get("text", "") for x in p.get("input") or [])); out({"id": mid, "result": {"turnId": job["turn"]}}); return
    elif meth == "turn/interrupt":
        note("control", kind="interrupt", token=job and job["token"]); out({"id": mid, "result": {}})
        if job: finish("interrupted")
        return
    out({"id": mid, "result": r})
if KIND == "claude": out({"type": "system", "subtype": "init", "session_id": sid, "model": model, "permissionMode": "default", "cwd": os.getcwd(), "tools": []})
while True:
    if job and time.time() >= job["due"]: piece()
    if select.select([sys.stdin], [], [], max(0, job["due"] - time.time()) if job else None)[0]:
        c = os.read(0, 65536)
        if not c: note("stdin closed", token=job and job["token"]); sys.exit(0)
        buf += c
        while b"\n" in buf:
            l, buf = buf.split(b"\n", 1)
            try: m = json.loads(l)
            except ValueError: continue
            (claude if KIND == "claude" else codex)(m)
