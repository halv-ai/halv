#!/bin/bash
# send.sh '<text>': put text in the Message box and press a real Enter. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd)
T=$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")
bash "$D/js.sh" "const ta=[...document.querySelectorAll('textarea')].filter(visible).find(t=>t.getAttribute('aria-label')==='Message'); ta.focus(); const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; set.call(ta,$T); ta.dispatchEvent(new Event('input',{bubbles:true})); await Q.sleep(300); window.__qaIpcMark=window.__qaIpc.length; return document.activeElement===ta" >/dev/null
python3 "$D/native.py" "$CASE" key Enter 1 >/dev/null
