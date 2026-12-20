#!/bin/bash
# escnew.sh <popover> <enter-target-regex> <space-target-regex>: real Escape from an inner button (popover closes, where does focus go),
# then a new single Enter and a new single Space on inner items (they must still act). Uses CASE.
D=$(cd "$(dirname "$0")" && pwd); p=$1; en=$2; sp=$3
. "$D/popsel.sh" "$p"
open() { "$D/js.sh" "window.__qaTrig=()=>$trig; window.__qaBox=()=>$box; if (!window.__qaBox()) { window.__qaTrig().click(); await Q.sleep(700); } const t=[...window.__qaBox().querySelectorAll('button')].find(x=>new RegExp('$1').test(label(x))); t.focus(); window.__qaDlgWatch(); return {dialogs: qaDialogs(), focus: qaFocusInfo()}" | sed "s/^/open[$1]: /"; }
open "$en"
python3 "$D/native.py" "$CASE" key Escape 0 >/dev/null; sleep 0.8
echo "== $CASE $p Escape"
"$D/js.sh" 'const s=window.__qaDlgState(); s.focusIsTrigger = document.activeElement===window.__qaTrig(); return s'
python3 "$D/native.py" "$CASE" shot "esc-$p" >/dev/null && cp "/Volumes/SSD/qa-halv-2090/session$CASE/esc-$p.png" "$D/../shots/$CASE-esc-$p.png"
for k in Enter Space; do
 [ $k = Enter ] && re=$en || re=$sp
 open "$re"
 python3 "$D/native.py" "$CASE" key $k 0 >/dev/null; sleep 1.2
 echo "== $CASE $p new $k on /$re/"
 "$D/js.sh" "$(cat "$D/where.js")"
 python3 "$D/native.py" "$CASE" shot "new-$p-$k" >/dev/null && cp "/Volumes/SSD/qa-halv-2090/session$CASE/new-$p-$k.png" "$D/../shots/$CASE-new-$p-$k.png"
done
