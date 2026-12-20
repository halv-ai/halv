#!/bin/bash
# cli.sh <label> <runs> <halv args...> : runs the halv command N times, logs rc, time, stdout, stderr.
# HALV defaults to the installed shim; else the app binary with --cli --data-dir.
label=$1; n=$2; shift 2
DD="/tmp/hq2235n/Library/Application Support/ai.halv.qa2235"
if [ -n "$SHIM" ]; then cmd=("$SHIM"); else cmd=(/Volumes/SSD/qa-halv-2090/Halv-2235.app/Contents/MacOS/halv --cli --data-dir "$DD"); fi
for i in $(seq 1 "$n"); do
  s=$(python3 -c 'import time;print(time.time())')
  out=$(HOME=/tmp/hq2235n PATH=/tmp/hq2235n/.local/bin:/usr/bin:/bin perl -e 'alarm 10; exec @ARGV' "${cmd[@]}" "$@" 2>/tmp/hq2235n-cli.err); rc=$?
  e=$(python3 -c "import time;print(round(time.time()-$s,3))")
  echo "== [$label] run $i: halv $* -> rc=$rc ${e}s"
  [ -n "$out" ] && echo "$out"
  [ -s /tmp/hq2235n-cli.err ] && echo "stderr: $(cat /tmp/hq2235n-cli.err)"
done
rm -f /tmp/hq2235n-cli.err
