#!/bin/bash
# midhold.sh <name> <key> <repeat> <pre-js> <mid-js>: pre-js, then hold key (first press goes where pre-js left focus); ~0.65 s in (after the first repeats) run mid-js; print state, snapshot
D=$(cd "$(dirname "$0")" && pwd); name=$1; key=$2; rep=$3; pre=$4; mid=$5
"$D/js.sh" "$pre; await Q.sleep(150); window.__qaDlgWatch(); return window.__qaDlgState()" | sed 's/^/pre: /' || exit 1
python3 "$D/native.py" "$CASE" key "$key" "$rep" >/dev/null & kp=$!
sleep 0.65
"$D/js.sh" "$mid; return window.__qaDlgState()" | sed 's/^/mid: /'
wait $kp; sleep 0.8
echo "== $CASE $name ($key x$rep, mid-hold)"
"$D/js.sh" 'return window.__qaDlgState()'
python3 "$D/native.py" "$CASE" shot "$name" >/dev/null && cp "/Volumes/SSD/qa-halv-2090/session$CASE/$name.png" "$D/../shots/$CASE-$name.png"
