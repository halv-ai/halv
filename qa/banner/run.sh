#!/usr/bin/env bash
# Runs one suite inside Xvfb, a window manager and a private D-Bus session.
set -eu
cd "$(dirname "$0")"
export SUITE="${SUITE:-dunst}"
xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -eu <<'X11'
openbox --sm-disable & pids=$!
trap 'kill $pids 2>/dev/null || true' EXIT
for attempt in {1..100}; do
  if wmctrl -m >/dev/null 2>&1; then break; fi
  sleep 0.1
done
xsetroot -solid '#6b7280'
dbus-monitor --session >"$QA_OUT/dbus.log" 2>&1 & pids="$pids $!"
sleep 1
if [ "$SUITE" = dunst ]; then
  dunst -conf "$PWD/dunstrc" >"$QA_OUT/dunst.log" 2>&1 & pids="$pids $!"
else
  /usr/bin/python3 gnome_server.py >"$QA_OUT/server.log" 2>&1 & pids="$pids $!"
fi
sleep 2
gdbus call --session --dest org.freedesktop.Notifications --object-path /org/freedesktop/Notifications --method org.freedesktop.Notifications.GetServerInformation | tee "$QA_OUT/server-info.txt"
ffmpeg -nostdin -loglevel error -f x11grab -framerate 5 -video_size 1400x900 -i "$DISPLAY" -c:v libx264 -preset ultrafast -crf 30 -pix_fmt yuv420p "$QA_OUT/screen.mp4" & video=$!
status=0
/usr/bin/python3 "${QA_SCRIPT:-notify.py}" || status=1
kill -INT "$video" || true; wait "$video" || true
exit "$status"
X11
