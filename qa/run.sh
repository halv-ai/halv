#!/usr/bin/env bash
# Runs the rail check inside Xvfb, a window manager and a private D-Bus session.
set -eu
cd "$(dirname "$0")"
xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -eu <<'X11'
openbox --sm-disable & pid=$!
trap 'kill $pid 2>/dev/null || true' EXIT
for attempt in {1..100}; do
  if wmctrl -m >/dev/null 2>&1; then break; fi
  sleep 0.1
done
xsetroot -solid '#6b7280'
/usr/bin/python3 rail.py
X11
