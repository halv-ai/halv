#!/bin/bash
# quit.sh <case> : clean exit (runs exit cleanup), waits, clears pid file
C=${1:-2288}; S=/Volumes/SSD/qa-halv-2090/session$C; pid=$(cat $S/pid)
CASE=$C bash "$(dirname "$0")/js.sh" 'window.__TAURI_INTERNALS__.invoke("plugin:process|exit",{code:0}); return "bye"' >/dev/null 2>&1
for i in $(seq 1 30); do kill -0 $pid 2>/dev/null || break; sleep 1; done
kill -0 $pid 2>/dev/null && { echo "still alive $pid"; exit 1; }
rm -f $S/pid; echo "quit $C pid $pid"
