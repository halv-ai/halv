#!/usr/bin/env bash
# Runs the QA scripts named in PLAN inside Xvfb, a window manager and a private D-Bus session.
set -eu
cd "$(dirname "$0")"
export PLAN="${PLAN:-cases.py}"
xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session -- bash -eu <<'X11'
openbox --sm-disable &
wm=$!
trap 'kill "$wm" || true' EXIT
for attempt in {1..100}; do
  if wmctrl -m >/dev/null 2>&1; then break; fi
  sleep 0.1
done
status=0
for script in $PLAN; do
  python3 "$script" || status=1
done
exit "$status"
X11
