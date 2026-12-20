#!/bin/bash
# errcase.sh <slug> '<acp command>' [poll ms]: set the command, open a new ACP chat from "+", send "hello", record the result and a screenshot. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd)
"$D/setcmd.sh" "$2" > /dev/null
bash "$D/js.sh" 'Q.click(/^Close$/); await Q.sleep(400); return 1' >/dev/null
bash "$D/js.sh" "$(cat "$D/plusmenu.js")" >/dev/null
bash "$D/js.sh" 'Q.click(/ACP agent \(experimental\)/, "[role=menuitem]"); await Q.sleep(2500); return 1' >/dev/null
"$D/send.sh" "hello"
bash "$D/js.sh" "window.__qaPollMs=${3:-30000}; $(cat "$D/poll.js")" | tee "$D/../logs/err-$1.json" | python3 -c 'import json,sys;r=json.load(sys.stdin)["result"];print(json.dumps({k:r[k] for k in ("ms","sawStop","final","alerts")}))'
bash "$D/js.sh" 'return {stop:!!Q.find("button",/^Stop/), send:!!Q.find("button",/^Send message/)}'
"$D/shot.sh" "err-$1"
