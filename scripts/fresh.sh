#!/bin/bash
# fresh.sh <case>: stop the app and its supervisor, wipe its HOME, start a new profile
C=$1; D=$(dirname "$0"); S=/Volumes/SSD/qa-halv-2090/session$C
[ -f $S/pid ] && bash "$D/quit.sh" $C
for p in $(pgrep -f "Halv-$C.app/Contents/MacOS/halv-supervisor"); do pkill -TERM -P $p; kill -TERM $p; done
pkill -f "/tmp/hq${C}n/" ; sleep 2; rm -rf /tmp/hq${C}n; rm -f $S/pid
python3 "$D/native.py" $C start && bash "$D/fixtures.sh" /tmp/hq${C}n && bash "$D/waitready.sh" $C
