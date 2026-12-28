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
PLAN=$(cat "qa-mac/$READY"); APPDIR="$RUNNER_TEMP/fix"  # the READY file can name the cases of this round
if [ "$PLAN" = main ]; then
  # The control on the same machine: build main in the checkout that built the PR head. The download scripts and their files are the same in both.
  export HEAD_UNDER_TEST=032b504e0820a24bfd59a0db3b4cbab77142f2d4 QA_CONTROL=1 QA_ONLY="" CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0
  APPDIR="$RUNNER_TEMP/fix-main"; mkdir -p "$APPDIR"
  ( cd "$GITHUB_WORKSPACE/app"; git fetch -q --depth 1 origin "$HEAD_UNDER_TEST"; git checkout -q -f --detach "$HEAD_UNDER_TEST"; test "$(git rev-parse HEAD)" = "$HEAD_UNDER_TEST"
    pnpm install --frozen-lockfile; CARGO_TARGET_DIR="$PWD/src-tauri/supervisor/target" node scripts/build-supervisor.mjs; pnpm build
    pnpm tauri build --debug --bundles app --no-sign --config '{"build":{"beforeBuildCommand":"true"},"bundle":{"createUpdaterArtifacts":false}}' -- --locked
    codesign --force --deep --sign - src-tauri/target/debug/bundle/macos/Halv.app; ditto src-tauri/target/debug/bundle/macos/Halv.app "$APPDIR/Halv.app" )
  echo "control build of $HEAD_UNDER_TEST"
elif [ -n "$PLAN" ] && [ -z "${QA_ONLY:-}" ]; then export QA_ONLY="$PLAN"; fi
echo "cases: ${QA_ONLY:-all}, control: ${QA_CONTROL:-0}"
O="$RUNNER_TEMP/out-$QA_ROUND"; mkdir -p "$TOOLS" "$O"
clang -fobjc-arc -framework Cocoa -framework ApplicationServices qa-mac/qax.m -o "$TOOLS/qax"
"$TOOLS/qax" perms
[ -d "$RUNNER_TEMP/venv" ] || python3 -m venv "$RUNNER_TEMP/venv"
"$RUNNER_TEMP/venv/bin/pip" install -q pillow==11.3.0
set +e
"$RUNNER_TEMP/venv/bin/python" -u qa-mac/plan.py plan "$O" "$APPDIR/Halv.app" - 2>&1 | tee "$O/driver.log"
code=${PIPESTATUS[0]}
if [ "$code" = 0 ] && [ "$QA_ROUND" = 2 ] && [ "${QA_BUILD:-}" = head-26 ]; then echo "round 2 passed; exit 10 only to start round 3, the control"; exit 10; fi
exit "$code"
