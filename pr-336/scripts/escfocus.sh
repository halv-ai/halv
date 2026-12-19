#!/bin/bash
# escfocus.sh: open each panel with a real Enter on its opener, close with a real Escape, report where focus lands. Uses CASE.
D=$(cd "$(dirname "$0")" && pwd); R=/Volumes/SSD/qa-halv-2090
st='await Q.sleep(400); return {dialogs: qaDialogs(), ...qaFocusInfo()}'
for p in "Agent sessions" "Local environments" "Import sessions…" "Keyboard shortcuts"; do
 slug=$(echo "$p" | LC_ALL=C tr -cd "A-Za-z" | tr A-Z a-z)
 if [ "$p" = "Keyboard shortcuts" ]; then
  pre="const b=[...document.querySelectorAll('button')].find(b=>/Open command palette/.test(label(b))); b.focus(); b.click(); await Q.sleep(700); const o=[...document.querySelectorAll('[role=option],button,li')].filter(visible).find(e=>/^shortcuts/i.test(norm(e.innerText))); if(!o) throw new Error('no shortcuts option'); const inp=document.activeElement; return {opener: qaFocusInfo(), option: norm(o.innerText).slice(0,40)}"
  # type the command into the palette search, then Enter
  pre2="const i=document.activeElement; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(i,'shortcuts'); i.dispatchEvent(new Event('input',{bubbles:true})); await Q.sleep(500); return qaFocusInfo()"
 else
  pre="$(cat "$D/panel.js"); const m=document.querySelector('[aria-label=\"Workspace and application menu\"]'); m.focus(); const it=await window.__qaOpenMenu('$p'); it.focus(); return {opener: qaFocusInfo(), menu: qaLabel(m)}"
  pre2="return qaFocusInfo()"
 fi
 echo "== $CASE $p"
 echo "  opener: $("$D/js.sh" "$pre")"
 "$D/js.sh" "$pre2" >/dev/null
 python3 "$D/native.py" "$CASE" key Return 0 >/dev/null; sleep 1.2
 echo "  open:   $("$D/js.sh" "$st")"
 python3 "$D/native.py" "$CASE" key Escape 0 >/dev/null; sleep 1
 echo "  esc:    $("$D/js.sh" "$st")"
 python3 "$D/native.py" "$CASE" shot "escfocus-$slug" >/dev/null && cp "$R/session$CASE/escfocus-$slug.png" "$D/../shots/$CASE-escfocus-$slug.png"
done
