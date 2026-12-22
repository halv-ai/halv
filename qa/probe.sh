#!/bin/bash
O=$1; mkdir -p "$O"; exec > >(tee "$O/probe.log") 2>&1
Q=$(cd "$(dirname "$0")" && pwd); lim() { perl -e 'alarm shift; exec @ARGV' "$@"; }
ax() { lim 20 osascript -l JavaScript "$Q/ax.js" "$@"; }
sw_vers; echo "console: $(stat -f %Su /dev/console)"; pgrep -lx Finder Dock NotificationCenter
echo "front: $(ax front)"
osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices"); `AXTrusted=${$.AXIsProcessTrusted()} post=${$.CGPreflightPostEventAccess()} screen=${$.CGPreflightScreenCaptureAccess()}`'
A="$RUNNER_TEMP/QAProbe.app/Contents"; mkdir -p "$A/MacOS"
cat > "$A/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.halv.qaprobe</string><key>CFBundleName</key><string>QAProbe</string><key>CFBundleExecutable</key><string>probe</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>
P
clang -fobjc-arc -framework Cocoa "$Q/probe.m" -o "$A/MacOS/probe" && codesign --force --sign - "$RUNNER_TEMP/QAProbe.app"
screencapture -x "$O/00-desktop.png"
screencapture -v -V 85 -x "$O/screen.mov" &
V=$!
open --stderr "$O/app.log" --stdout "$O/app.log" "$RUNNER_TEMP/QAProbe.app"; sleep 1
lim 20 osascript -e 'tell application "Finder" to activate'
# Three banners are posted, at 3, 28 and 53 s. Click each one until a click reaches the app.
seen=0; ok=0; n=0; done_for=" "; end=$((SECONDS + 75))
while [ $SECONDS -lt $end ] && [ $ok = 0 ]; do
  n=$((n + 1))
  for i in 0 1 2; do
    case "$done_for" in *" $i "*) continue;; esac
    grep -q "PROBE posted $i" "$O/app.log" || continue
    hit=$(ax target "QA probe $i"); [ -n "$hit" ] || continue
    seen=1; done_for="$done_for$i "; read -r x y rest <<< "$hit"
    echo "banner $i at $x,$y front=$(ax front) $rest"
    screencapture -x "$O/banner$i-before.png"
    ax click "$x" "$y"; sleep 2
    screencapture -x "$O/banner$i-after.png"; echo "after click front=$(ax front)"
    grep -q "PROBE clicked QA probe $i" "$O/app.log" && { ok=1; break; }
  done
  [ $((n % 5)) = 1 ] && { screencapture -x "$O/poll$n.png"; ax nc > "$O/poll$n.nc.jsonl"; }
  sleep 0.5
done
ax nc > "$O/end.nc.jsonl"; echo "--- Notification Center at the end"; head -c 6000 "$O/end.nc.jsonl"; echo
echo "=== app log"; cat "$O/app.log"
log show --last 3m --style compact --predicate 'process == "usernoted" AND eventMessage CONTAINS "qaprobe"' | tail -40
wait $V; ls -la "$O"
[ $seen = 1 ] || { echo "RESULT: no banner found in the accessibility tree"; exit 1; }
[ $ok = 1 ] || { echo "RESULT: banner found, but no native click reached the app"; exit 1; }
echo "RESULT: a native click on a real banner reached the app"
