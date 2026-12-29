#!/usr/bin/env bash
# Runs the QA script inside Xvfb with a window manager, a private D-Bus session and a video.
set -eu
cd "$(dirname "$0")"
xvfb-run -a -s "-screen 0 1700x1020x24" dbus-run-session -- bash -eu <<'X11'
openbox --sm-disable --config-file "$PWD/rc.xml" & pids=$!
trap 'kill $pids 2>/dev/null || true' EXIT
for attempt in {1..100}; do
  if wmctrl -m >/dev/null 2>&1; then break; fi
  sleep 0.1
done
xsetroot -solid '#6b7280'
ffmpeg -nostdin -loglevel error -f x11grab -framerate 5 -video_size 1700x1020 -i "$DISPLAY" -c:v libx264 -preset ultrafast -crf 30 -pix_fmt yuv420p "$QA_OUT/screen.mp4" & video=$!
status=0
/usr/bin/python3 "$QA_SCRIPT" || status=1
kill -INT "$video" || true; wait "$video" || true
exit "$status"
X11
