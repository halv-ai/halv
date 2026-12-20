#!/bin/bash
# reboot.sh <case>: clean quit, stop the app's terminal supervisor (as after a Mac restart), relaunch, wait
C=$1; D=$(dirname "$0"); bash "$D/quit.sh" $C || exit 1
sup=$(pgrep -f "Halv-$C.app/Contents/MacOS/halv-supervisor"); for p in $sup; do pkill -TERM -P $p; kill -TERM $p; done; sleep 2
python3 "$D/native.py" $C restart && bash "$D/waitready.sh" $C && sleep 3
