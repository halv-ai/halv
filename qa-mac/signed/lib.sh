# Shared helpers. Needs O (output folder), M (mouse), X (ax) and R (ocr).
lim() { perl -e 'alarm shift; exec @ARGV' "$@"; }
ax() { lim 8 "$X" "$@"; }
now() { date +%H:%M:%S; }
shot() { screencapture -x "$O/$1.png"; }
say_step() { echo "[$(now)] $*"; }

# The runner image unloads Notification Center (configure-system.sh). Load it again, in this VM only.
start_notification_center() {
  local plist=/System/Library/LaunchAgents/com.apple.notificationcenterui.plist label=com.apple.notificationcenterui.agent
  launchctl load -w "$plist"; echo "launchctl load -w: exit $?"; sleep 3
  if ! pgrep -x NotificationCenter > /dev/null; then
    launchctl enable "gui/$UID/$label"; launchctl bootstrap "gui/$UID" "$plist"; echo "bootstrap: exit $?"
    launchctl kickstart "gui/$UID/$label"; echo "kickstart: exit $?"; sleep 3
  fi
  killall usernoted; sleep 3
  local a b; a=$(pgrep -x NotificationCenter); sleep 5; b=$(pgrep -x NotificationCenter)
  echo "NotificationCenter pid: ${a:-none}, 5 s later: ${b:-none}; usernoted pid: $(pgrep -x usernoted)"
  launchctl print "gui/$UID/$label" | grep -E "state|pid|runs|last exit"
  [ -n "$b" ]
}

# find <contains|exact> <text>: "x y source", from the accessibility tree or, without a match there, from the screen.
find_text() {
  local mode=$1 text=$2 hit x y rest
  hit=$(ax "$([ "$mode" = exact ] && echo exact || echo target)" "$text")
  if [ -n "$hit" ]; then read -r x y rest <<< "$hit"; echo "$x $y tree $rest"; return 0; fi
  screencapture -x "$O/find-tmp.png"; hit=$(lim 15 "$R" "$O/find-tmp.png" "$text" "$mode"); rm -f "$O/find-tmp.png"
  [ -n "$hit" ] || return 1
  read -r x y rest <<< "$hit"; echo "$x $y screen $rest"
}

# Answers the "<app> Notifications" prompt with the pointer: hover, Options, Allow.
allow_notifications() {
  local app=$1 want=${2:-Allow} i hit x y rest try
  for i in 1 2 3 4 5 6; do hit=$(find_text contains "${app}” Notifications") || hit=$(find_text contains "Notifications may include"); [ -n "$hit" ] && break; sleep 1; done
  [ -n "$hit" ] || { say_step "permission prompt for $app: not found"; WHY="the permission prompt was not found"; return 1; }
  shot "prompt-1"
  for try in 1 2; do
    hit=$(find_text contains "${app}” Notifications") || hit=$(find_text contains "Notifications may include") || { say_step "permission prompt answered"; return 0; }
    read -r x y rest <<< "$hit"; say_step "permission prompt at $x,$y ($rest)"
    "$M" move "$x" "$y"; sleep 1; shot "prompt-$try-hover"; ax nc > "$O/prompt-$try-hover.nc.jsonl"
    if hit=$(find_text exact Options); then
      read -r x y rest <<< "$hit"; "$M" click "$x" "$y"; say_step "clicked Options at $x,$y ($rest)"; sleep 1
      shot "prompt-$try-options"; ax nc > "$O/prompt-$try-options.nc.jsonl"
    else say_step "no Options button"; fi
    if hit=$(find_text exact "$want"); then read -r x y rest <<< "$hit"; "$M" click "$x" "$y"; say_step "clicked $want at $x,$y ($rest)"
    elif [ "$want" != Allow ]; then say_step "no $want item"
    else say_step "no Allow item for the pointer; accessibility action: $(ax allow)"; fi
    sleep 2; "$M" move 500 600 > /dev/null; shot "prompt-$try-after"
  done
  find_text contains "Notifications may include" > /dev/null || { say_step "permission prompt answered"; return 0; }
  WHY="Allow was not found or did not answer the permission prompt"; return 1
}

# Every exit leaves a capture, the tree and one RESULT line. The watchdog ends a hung run well before the job limit.
finish() {
  local why=$1 code=$2; trap - EXIT TERM
  shot final; ax nc > "$O/final.nc.jsonl" 2> "$O/final.nc.err"; echo "final tree: $(wc -l < "$O/final.nc.jsonl") rows $(head -c 300 "$O/final.nc.err")"
  [ -f "$O/app.log" ] && { echo "=== app log"; cat "$O/app.log"; }
  lim 60 log show --last 28m --style compact --predicate '(process == "usernoted" OR process == "NotificationCenter") AND (eventMessage CONTAINS "qaprobe" OR eventMessage CONTAINS "qa38nil2879")' > "$O/usernoted.log"; tail -30 "$O/usernoted.log" | cut -c1-400
  echo "RESULT: $why"; kill "$DOG" 2> /dev/null; [ -n "$V" ] && kill -INT "$V" 2> /dev/null; sleep 1; ls -la "$O"; exit "$code"
}
watchdog() { local me=$$; ( trap 'kill $S 2> /dev/null; exit' TERM; sleep "$1" & S=$!; wait $S; kill -TERM $me ) & DOG=$!; trap 'finish "stopped by the watchdog at step: $STEP" 1' TERM; trap 'finish "the script ended early at step: $STEP" 1' EXIT; }
