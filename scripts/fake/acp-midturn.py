#!/usr/bin/env python3
# Fake ACP agent: answers initialize and session/new, streams one chunk on the first prompt, then crashes with exit 7.
import json, sys, time
def send(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "initialize": send({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif m.get("method") == "session/new": send({"jsonrpc": "2.0", "id": m["id"], "result": {"sessionId": "qa-midturn"}})
    elif m.get("method") == "session/prompt":
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "qa-midturn", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Starting work... "}}}})
        time.sleep(1.5)
        sys.stderr.write("fake-acp: segfault in worker thread (QA fixture)\nfake-acp: last words\n"); sys.stderr.flush()
        sys.exit(7)
