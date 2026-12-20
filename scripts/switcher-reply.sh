#!/bin/bash
# switcher-reply.sh: a long reply runs; open the project switcher and press a real Escape (focus inside it, then on its trigger);
# the reply must keep going and no cancel IPC may go out. Finally one Escape with nothing open (control: that one does stop it). Uses CASE.
D=$(cd "$(dirname "$0")" && pwd); S=/Volumes/SSD/qa-halv-2090/session$CASE
shot() { python3 "$D/native.py" "$CASE" shot "$1" >/dev/null && cp "$S/$1.png" "$D/../shots/$CASE-$1.png"; }
"$D/js.sh" "$(cat "$D/reply.js"); Q.click(/^New (chat|task)/); await Q.sleep(1200); await window.__qaStartReply(); window.__qaReplyMark = window.__qaIpc.length; return ['started', window.__qaReply()]"
for where in inside trigger; do
 "$D/js.sh" "$(cat "$D/reply.js"); const t=document.querySelector('button[aria-controls=halv-project-switcher]'); t.click(); await Q.sleep(700); const box=[...document.querySelectorAll('[role=dialog]')].find(d=>d.getAttribute('aria-label')==='Project switcher'); if ('$where'==='inside') [...box.querySelectorAll('button')].find(x=>/^QA-A/.test(label(x))).focus(); else t.focus(); return ['open ($where)', qaDialogs(), qaFocusInfo(), window.__qaReply()]"
 [ $where = inside ] && shot "reply-switcher-open"
 python3 "$D/native.py" "$CASE" key Escape 0 >/dev/null; sleep 2
 "$D/js.sh" "$(cat "$D/reply.js"); return ['after Escape ($where)', qaDialogs(), qaFocusInfo(), window.__qaReply()]"
done
shot "reply-after-switcher-escapes"
"$D/js.sh" "$(cat "$D/reply.js"); document.activeElement && document.activeElement.blur && document.activeElement.blur(); return ['before control', qaDialogs(), window.__qaReply()]"
python3 "$D/native.py" "$CASE" key Escape 0 >/dev/null; sleep 2.5
"$D/js.sh" "$(cat "$D/reply.js"); return ['control: Escape with nothing open', qaDialogs(), window.__qaReply()]"
