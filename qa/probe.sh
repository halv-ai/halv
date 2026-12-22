#!/bin/bash
O=$1; mkdir -p "$O"; exec > >(tee "$O/probe.log") 2>&1
Q=$(cd "$(dirname "$0")" && pwd); . "$Q/lib.sh"; M="$RUNNER_TEMP/mouse"; X="$RUNNER_TEMP/ax"; R="$RUNNER_TEMP/ocr"; V=; WHY=
STEP=compile; watchdog 390
clang -framework ApplicationServices "$Q/mouse.c" -o "$M" && clang -fobjc-arc -framework Cocoa "$Q/ax.m" -o "$X" &&
  clang -fobjc-arc -framework Cocoa -framework Vision "$Q/ocr.m" -o "$R" || finish "the test tools do not compile" 1
sw_vers; echo "console: $(stat -f %Su /dev/console)"; pgrep -lx Finder Dock NotificationCenter
echo "front: $(ax front)"; "$M" perms; "$M" move 500 600
STEP="Notification Center"; start_notification_center || finish "Notification Center does not stay up" 1
STEP="accessibility tree"; ax nc > "$O/first.nc.jsonl" || finish "the accessibility tree is not readable" 1
echo "tree: $(wc -l < "$O/first.nc.jsonl") rows"
STEP="probe app"; A="$RUNNER_TEMP/QAProbe.app/Contents"; mkdir -p "$A/MacOS"
cat > "$A/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.halv.qaprobe</string><key>CFBundleName</key><string>QAProbe</string><key>CFBundleExecutable</key><string>probe</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>
P
clang -fobjc-arc -framework Cocoa "$Q/probe.m" -o "$A/MacOS/probe" && codesign --force --sign - "$RUNNER_TEMP/QAProbe.app" || finish "the probe app does not build" 1
shot 00-desktop
STEP="text recognition warm-up"; lim 75 "$R" "$O/00-desktop.png" Finder contains; echo "text recognition: exit $?"
# The recording covers the first 75 s only: macOS can hide banners while the display is captured.
screencapture -v -V 75 -x "$O/screen.mov" & V=$!
open --stderr "$O/app.log" --stdout "$O/app.log" "$RUNNER_TEMP/QAProbe.app"; sleep 1; open -a Finder
STEP="permission prompt"; allow_notifications QAProbe || finish "$WHY" 1
open -a Finder
STEP=banner; seen=0; ok=0; n=0; done_for=" "; end=$((SECONDS + 110))
while [ $SECONDS -lt $end ] && [ $ok = 0 ]; do
  n=$((n + 1)); i=$(grep -c "PROBE posted" "$O/app.log"); i=$((i - 1))
  if [ "$i" -ge 0 ]; then case "$done_for" in *" $i "*) ;; *)
    if hit=$(find_text contains "QA probe $i"); then
      seen=1; done_for="$done_for$i "; read -r x y rest <<< "$hit"
      say_step "banner $i at $x,$y front=$(ax front) recording=$(kill -0 $V 2>/dev/null && echo yes || echo no) ($rest)"
      shot "banner$i-before"; "$M" click "$x" "$y"; sleep 2; shot "banner$i-after"; say_step "after click front=$(ax front)"
      grep -q "PROBE clicked QA probe $i" "$O/app.log" && ok=1; "$M" move 500 600 > /dev/null
    fi;; esac; fi
  [ $((n % 8)) = 1 ] && { shot "poll$n"; ax nc > "$O/poll$n.nc.jsonl"; }
  sleep 0.3
done
[ $ok = 1 ] && { kill -0 $V 2>/dev/null && wait $V; V=; finish "a native click on a real banner reached the app" 0; }
[ $seen = 1 ] && finish "banner found, but no native click reached the app" 1
finish "no banner appeared after the permission prompt was answered" 1
