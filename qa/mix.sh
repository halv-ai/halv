# mix <letter> <mode>: one run of the control app with bundle id ai.halv.qamix<letter>. Needs lib.sh.
mix() {
  local id=$1 mode=$2 a="$RUNNER_TEMP/QAMix$1.app" i hit; echo "--- control app $id, mode $mode"
  if [ ! -d "$a" ]; then
    mkdir -p "$a/Contents/MacOS"; cp "$RUNNER_TEMP/mix" "$a/Contents/MacOS/mix"
    echo "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>ai.halv.qamix$id</string><key>CFBundleName</key><string>QAMix$id</string><key>CFBundleExecutable</key><string>mix</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>" > "$a/Contents/Info.plist"
    codesign --force --sign - "$a" 2> /dev/null
  fi
  open -n --env MIX="$mode" --stdout "$O/mix-$id-$mode.log" --stderr "$O/mix-$id-$mode.log" "$a"; sleep 2.5
  if hit=$(find_text contains "QAMix${id}”"); then echo "permission prompt: yes"; allow_notifications "QAMix$id" | tail -1; else echo "permission prompt: no"; fi
  hit=; for i in 1 2 3 4 5 6 7 8; do hit=$(find_text contains "QA mix $mode") && break; sleep 0.4; done
  echo "banner: $([ -n "$hit" ] && echo yes || echo no)"; shot "mix-$id-$mode"; while pgrep -f "$a" > /dev/null; do sleep 0.5; done
  grep MIX "$O/mix-$id-$mode.log" | cut -d' ' -f4-
  lim 40 log show --last 40s --style compact --predicate "process == \"usernoted\" AND eventMessage CONTAINS \"ai.halv.qamix$id\"" | grep -iE "mix modern|denying" | cut -c1-260
}
