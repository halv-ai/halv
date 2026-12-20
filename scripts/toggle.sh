#!/bin/bash
# toggle.sh: runs the labs-halv-cli palette command once and prints the flag and the socket. Uses CASE=2235.
D=$(cd "$(dirname "$0")" && pwd); export CASE=2235
"$D/js.sh" 'try{Q.click(/^Close$/)}catch(e){} await Q.sleep(300); Q.click(/^Commands \| /); await Q.sleep(600); const i=document.activeElement; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set; set.call(i,"labs-halv-cli"); i.dispatchEvent(new Event("input",{bubbles:true})); await Q.sleep(500); return 1' >/dev/null || exit 1
python3 "$D/native.py" 2235 key Return 0 >/dev/null; sleep 1
echo "flag: $("$D/js.sh" 'return localStorage.getItem("halv.feature-flags.v1")' | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"])')"
ls -l "/tmp/hq2235n/Library/Application Support/ai.halv.qa2235/cli-dev.sock" 2>&1 | sed 's/^/socket: /'
