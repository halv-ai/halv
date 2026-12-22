#!/bin/bash
# cases.sh <output folder> <halv-qa.zip>
O=$1; mkdir -p "$O"; exec > >(tee "$O/cases.log") 2>&1
Q=$(cd "$(dirname "$0")" && pwd); . "$Q/lib.sh"; export M="$RUNNER_TEMP/mouse" X="$RUNNER_TEMP/ax" R="$RUNNER_TEMP/ocr"; V=
STEP=compile; watchdog 1140
clang -framework ApplicationServices "$Q/mouse.c" -o "$M" && clang -fobjc-arc -framework Cocoa "$Q/ax.m" -o "$X" &&
  clang -fobjc-arc -framework Cocoa -framework Vision "$Q/ocr.m" -o "$R" && clang -dynamiclib -fobjc-arc -framework Cocoa -framework WebKit -framework UserNotifications "$Q/qad.m" -o "$RUNNER_TEMP/qad.dylib" &&
  codesign --force --sign - "$RUNNER_TEMP/qad.dylib" && clang -fobjc-arc -framework Cocoa -framework UserNotifications "$Q/mix.m" -o "$RUNNER_TEMP/mix" || finish "the test tools do not compile" 1
STEP=package; cat "$(dirname "$2")/build.txt"; shasum -a 256 "$2"; mkdir -p "$RUNNER_TEMP/app"; ditto -x -k "$2" "$RUNNER_TEMP/app"; A="$RUNNER_TEMP/app/Halv QA 2879.app"
codesign --verify --deep --strict "$A" && echo "signature: valid" || finish "the package does not verify" 1
shasum -a 256 "$A/Contents/MacOS/halv"; sw_vers; "$M" perms; "$M" move 300 650
STEP="Notification Center"; start_notification_center || finish "Notification Center does not stay up" 1
STEP=cases; python3 -u "$Q/cases.py" "$O" "$A" & P=$!; wait $P; code=$?
codesign --verify --deep --strict "$A" && echo "signature after the run: valid"
STEP="control app"; pkill -f "$A"; . "$Q/mix.sh"
mix E legacy; mix F read; mix G late
finish "the cases ended with exit code $code" "$code"
