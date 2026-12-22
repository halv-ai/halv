# Shared helpers. Needs O (output folder) and Q (this folder).
lim() { perl -e 'alarm shift; exec @ARGV' "$@"; }
ax() { lim 25 osascript -l JavaScript "$Q/ax.js" "$@"; }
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

# Answers the "<app> Notifications" prompt with the pointer: hover, Options, Allow.
allow_notifications() {
  local app=$1 i hit x y rest
  for i in 1 2 3 4 5 6 7 8 9 10; do hit=$(ax target "${app}” Notifications"); [ -n "$hit" ] || hit=$(ax target "Notifications may include"); [ -n "$hit" ] && break; sleep 1; done
  [ -n "$hit" ] || { say_step "permission prompt for $app: not found"; return 1; }
  read -r x y rest <<< "$hit"; say_step "permission prompt at $x,$y $rest"; shot "prompt-1"
  "$M" move "$x" "$y"; sleep 1; shot "prompt-2-hover"; ax nc > "$O/prompt-hover.nc.jsonl"
  hit=$(ax exact Options); if [ -n "$hit" ]; then read -r x y rest <<< "$hit"; "$M" click "$x" "$y"; sleep 1; shot "prompt-3-options"; ax nc > "$O/prompt-options.nc.jsonl"; fi
  hit=$(ax exact Allow); if [ -n "$hit" ]; then read -r x y rest <<< "$hit"; "$M" click "$x" "$y"; say_step "clicked Allow at $x,$y"
  else say_step "no Allow item for the pointer; accessibility action: $(ax allow)"; fi
  sleep 2; shot "prompt-4-after"
  [ -z "$(ax target "Notifications may include")" ] && say_step "permission prompt answered" || { say_step "permission prompt still open"; return 1; }
}
