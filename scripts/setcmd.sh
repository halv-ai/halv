#!/bin/bash
# setcmd.sh '<command>': type the ACP agent command in Settings › AI connections, press a real Enter, read the saved preference. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd)
CMD=$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")
bash "$D/js.sh" "try{Q.click(/^×\$/)}catch(e){} if(!document.getElementById('acp-command')){ Q.click(/^Settings\$/); await Q.sleep(1200); Q.click(/^AI connections/); await Q.sleep(2500); } const f=document.getElementById('acp-command'); f.focus(); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(f, $CMD); f.dispatchEvent(new Event('input',{bubbles:true})); await Q.sleep(300); return document.activeElement===f" >/dev/null
python3 "$D/native.py" "$CASE" key Enter 1 >/dev/null; sleep 1.5
bash "$D/js.sh" "const p=await window.__TAURI_INTERNALS__.invoke('preferences_get'); const f=document.getElementById('acp-command'); return {saved:p.acpCommand, focused:document.activeElement===f, alerts:[...document.querySelectorAll('[role=alert]')].filter(visible).map(e=>e.innerText.trim())}"
