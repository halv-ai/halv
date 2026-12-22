#!/bin/bash
O=$1; mkdir -p "$O"; exec > >(tee "$O/probe.log") 2>&1
Q=$(cd "$(dirname "$0")" && pwd); . "$Q/lib.sh"; M="$RUNNER_TEMP/mouse"
clang -framework ApplicationServices "$Q/mouse.c" -o "$M" || exit 1
sw_vers; echo "console: $(stat -f %Su /dev/console)"; pgrep -lx Finder Dock NotificationCenter
echo "front: $(ax front)"; "$M" perms; "$M" move 500 400
start_notification_center || { echo "RESULT: Notification Center does not stay up"; exit 1; }
A="$RUNNER_TEMP/QAProbe.app/Contents"; mkdir -p "$A/MacOS"
cat > "$A/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.halv.qaprobe</string><key>CFBundleName</key><string>QAProbe</string><key>CFBundleExecutable</key><string>probe</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>
P
clang -fobjc-arc -framework Cocoa "$Q/probe.m" -o "$A/MacOS/probe" && codesign --force --sign - "$RUNNER_TEMP/QAProbe.app"
shot 00-desktop
# The recording covers the first 75 s only: macOS can hide banners while the display is captured.
screencapture -v -V 75 -x "$O/screen.mov" & V=$!
open --stderr "$O/app.log" --stdout "$O/app.log" "$RUNNER_TEMP/QAProbe.app"; sleep 1
lim 20 osascript -e 'tell application "Finder" to activate'
allow_notifications QAProbe; allowed=$?
lim 20 osascript -e 'tell application "Finder" to activate'
seen=0; ok=0; n=0; done_for=" "; end=$((SECONDS + 130))
while [ $SECONDS -lt $end ] && [ $ok = 0 ]; do
  n=$((n + 1)); i=$(grep -c "PROBE posted" "$O/app.log"); i=$((i - 1))
  if [ "$i" -ge 0 ]; then case "$done_for" in *" $i "*) ;; *)
    hit=$(ax target "QA probe $i")
    if [ -n "$hit" ]; then
      seen=1; done_for="$done_for$i "; read -r x y rest <<< "$hit"
      say_step "banner $i at $x,$y front=$(ax front) recording=$(kill -0 $V 2>/dev/null && echo yes || echo no) $rest"
      shot "banner$i-before"; "$M" click "$x" "$y"; sleep 2; shot "banner$i-after"; say_step "after click front=$(ax front)"
      grep -q "PROBE clicked QA probe $i" "$O/app.log" && ok=1
    fi;; esac; fi
  [ $((n % 8)) = 1 ] && { shot "poll$n"; ax nc > "$O/poll$n.nc.jsonl"; }
  sleep 0.3
done
ax nc > "$O/end.nc.jsonl"; echo "--- Notification Center at the end"; head -c 6000 "$O/end.nc.jsonl"; echo
echo "=== app log"; cat "$O/app.log"
log show --last 5m --style compact --predicate '(process == "usernoted" OR process == "NotificationCenter") AND eventMessage CONTAINS "qaprobe"' > "$O/usernoted.log"; tail -30 "$O/usernoted.log" | cut -c1-400
wait $V; ls -la "$O"; echo "permission prompt answered: $([ $allowed = 0 ] && echo yes || echo no)"
[ $seen = 1 ] || { echo "RESULT: no banner found in the accessibility tree"; exit 1; }
[ $ok = 1 ] || { echo "RESULT: banner found, but no native click reached the app"; exit 1; }
echo "RESULT: a native click on a real banner reached the app"
