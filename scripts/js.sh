#!/bin/bash
# js.sh '<async body using Q>' : runs prelude + body in the QA app WebView
D=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp /tmp/qa2197js.XXXXXX)
{ cat "$D/prelude.js" "$D/remote.js"; printf '\n%s\n' "$1"; } > "$T"
python3 "$D/native.py" "${CASE:-2197}" file "$T"; rc=$?; rm -f "$T"; exit $rc
