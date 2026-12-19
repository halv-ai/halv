#!/bin/bash
# tafield.sh: Local environments "Default script" textarea, hold Enter then Space (30 repeats each), count what was typed. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd); R=/Volumes/SSD/qa-halv-2090
"$D/js.sh" "$(cat "$D/panel.js"); (await window.__qaOpenMenu('Local environments')).click(); await Q.sleep(1500); const tas=[...document.querySelectorAll('[role=dialog] textarea')].filter(visible); return {dialogs: qaDialogs(), textareas: tas.map(t=>norm(t.closest('label')?.innerText||t.getAttribute('aria-label')||'').slice(0,40)+(t.disabled?' (disabled)':''))}"
for k in Return Space; do
 "$D/js.sh" "const t=[...document.querySelectorAll('[role=dialog] textarea')].filter(visible).find(t=>!t.disabled); if(!t) throw new Error('no enabled textarea'); t.focus(); const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; set.call(t,'echo qa'); t.dispatchEvent(new Event('input',{bubbles:true})); await Q.sleep(200); t.setSelectionRange(7,7); return qaFocusInfo()" >/dev/null
 python3 "$D/native.py" "$CASE" key $k 30 >/dev/null; sleep 1
 echo "  $CASE held $k: $("$D/js.sh" "$(cat "$D/ta-read.js")")"
done
python3 "$D/native.py" "$CASE" shot "tafield" >/dev/null && cp "$R/session$CASE/tafield.png" "$D/../shots/$CASE-tafield.png"
