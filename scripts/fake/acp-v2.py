#!/usr/bin/env python3
# Fake ACP agent: answers initialize with protocol version 2.
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "initialize": print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": 2}}), flush=True)
