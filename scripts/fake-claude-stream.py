#!/usr/bin/python3
# QA fixture of the Claude Code CLI (stream-json). No network, no credentials.
# A turn streams one assistant text block every 1.5 s for ~45 s. A control_request
# "interrupt" ends the turn like the real CLI: control_response + error result
# "Request interrupted by user". Prompts containing "fail" end with a real error.
import json, os, sys, threading, time, uuid

LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "stream-fixture.log")
def note(s):
    with open(LOG, "a") as f: f.write(time.strftime("%H:%M:%S ") + s + "\n")

args = sys.argv[1:]
note("argv=" + json.dumps(args)[:300])
j = " ".join(args)
if args[:1] == ["--version"]: print("2.1.100 (Claude Code)"); sys.exit(0)
if args[:2] == ["auth", "status"]: print("Logged in (Halv QA fixture)"); sys.exit(0)
if "--input-format" not in args: print("Halv QA fixture"); sys.exit(0)

sid = str(uuid.uuid4())
for i, a in enumerate(args):
    if a in ("--session-id", "--resume") and i + 1 < len(args): sid = args[i + 1]
model = "fable"
lock = threading.Lock()
def out(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()

state = {"turn": None, "deaf": False}
def run_turn(text, stop):
    out({"type": "system", "subtype": "init", "session_id": sid, "model": model, "permissionMode": "default"})
    if "fail" in text.lower():
        time.sleep(1.0)
        out({"type": "assistant", "error": "server_error", "message": {"role": "assistant", "content": [{"type": "text", "text": "API Error: 500 QA fixture failure"}]}, "session_id": sid})
        out({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "API Error: 500 QA fixture failure", "session_id": sid})
        return
    blocks = 2 if "quick" in text.lower() else 30
    for n in range(1, blocks + 1):
        if stop.wait(1.5):
            note("turn stopped at block %d" % n)
            return
        out({"type": "assistant", "message": {"id": "msg_%s_%d" % (sid[:8], n), "role": "assistant", "content": [{"type": "text", "text": "Block %d of the QA reply.\n" % n}]}, "session_id": sid})
    out({"type": "result", "subtype": "success", "is_error": False, "result": "done", "session_id": sid, "total_cost_usd": 0.0, "usage": {"input_tokens": 1, "output_tokens": 30}})

for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: msg = json.loads(line)
    except Exception: continue
    t = msg.get("type")
    if t == "control_request":
        sub = msg.get("request", {}).get("subtype")
        rid = msg.get("request_id")
        note("control_request " + str(sub))
        if sub == "interrupt" and state["deaf"]:
            note("interrupt ignored (deaf prompt)")
        elif sub == "interrupt":
            turn = state["turn"]
            if turn: turn[1].set(); turn[0].join()
            out({"type": "control_response", "response": {"subtype": "success", "request_id": rid}})
            out({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "Request interrupted by user", "session_id": sid})
            state["turn"] = None
        else:
            out({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": {"models": [{"value": "fable", "displayName": "Fable 5.1"}]}}})
    elif t == "user":
        content = msg.get("message", {}).get("content", [])
        text = " ".join(c.get("text", "") for c in content if isinstance(c, dict))
        note("prompt " + text[:120])
        state["deaf"] = "deaf" in text.lower()
        out(msg)  # --replay-user-messages
        stop = threading.Event()
        th = threading.Thread(target=run_turn, args=(text, stop), daemon=True)
        state["turn"] = (th, stop); th.start()
