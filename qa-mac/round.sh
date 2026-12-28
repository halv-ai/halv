#!/usr/bin/env bash
# One round of the macOS QA. The runner takes the newest version of these scripts at the start of each round.
# A script set without qa-mac/READY-<round> is not finished: wait for it, but not for long.
set -euo pipefail
cd "$(dirname "$0")/.."
READY="READY-$QA_ROUND"; [ "${QA_CONTROL:-0}" = 0 ] || READY=READY-control  # the control runs only with scripts that work on the tested build
end=$((SECONDS + 1200))
until [ -e "qa-mac/$READY" ]; do
  if [ $SECONDS -gt $end ]; then echo "no scripts for round $QA_ROUND"; exit 3; fi
  sleep 20; git fetch -q --depth 1 origin qa/pr464-plan-mode; git reset -q --hard FETCH_HEAD
done
git log -1 --format='QA scripts %H'
O="$RUNNER_TEMP/out-$QA_ROUND"; mkdir -p "$TOOLS" "$O"
clang -fobjc-arc -framework Cocoa -framework ApplicationServices qa-mac/qax.m -o "$TOOLS/qax"
"$TOOLS/qax" perms
[ -d "$RUNNER_TEMP/venv" ] || python3 -m venv "$RUNNER_TEMP/venv"
"$RUNNER_TEMP/venv/bin/pip" install -q pillow==11.3.0
set +e
"$RUNNER_TEMP/venv/bin/python" -u qa-mac/plan.py plan "$O" "$RUNNER_TEMP/fix/Halv.app" - 2>&1 | tee "$O/driver.log"
exit "${PIPESTATUS[0]}"
