#!/bin/bash
# Suites on the a41cd4dd tree (git archive) in an APFS clone of pkg2197 (same lockfile).
cd /Volumes/SSD/qa-halv-2090/suite2274 || exit 1
export npm_config_verify_deps_before_run=false TMPDIR=/tmp PATH=/opt/homebrew/bin:/usr/local/bin:$PATH
L=$QA_KIT/2274-a41cd4d/logs
run(){ n=$1; shift; "$@" > $L/suite-$n.log 2>&1; echo "$n exit=$?" >> $L/suite-summary.txt; }
: > $L/suite-summary.txt
echo "tree of a41cd4ddc50f6aeb2a37ee8a18d91a2ce99edb33 (git archive)" >> $L/suite-summary.txt
M=${1:-all}
if [ $M = all -o $M = unit ]; then run unit node --experimental-strip-types --test --test-concurrency=3 "tests/*.test.ts"; fi
if [ $M = all -o $M = rest ]; then
  run scripts sh -c 'node --test scripts/headroom-runtime.test.mjs && node --test scripts/native-bundle.test.mjs && node --test scripts/collect-third-party-licenses.test.mjs && node --test scripts/export-public.test.mjs'
  run lint-tools node --test tools/lint/lint-tools.test.mjs tools/lint/deps.test.mjs tools/lint/knip.test.mjs
  run i18n sh -c 'node scripts/i18n-extract.mjs --check && node scripts/i18n-audit.mjs --require-complete'
  run tsc sh -c './node_modules/.bin/tsc -p tsconfig.json --noEmit && ./node_modules/.bin/tsc -p tsconfig.node.json --noEmit'
  run lint node tools/lint/lint.mjs --no-cache; fi
if [ $M = all -o $M = visual ]; then
  ./node_modules/.bin/vite --port 5794 --strictPort > $L/vite.log 2>&1 & VP=$!; sleep 6
  run visual env HALV_VISUAL_PORT=5794 node node_modules/@playwright/test/cli.js test tests/visual/acp-provider.visual.spec.ts --workers=2 --reporter=line
  kill $VP; fi
if [ $M = all -o $M = rust ]; then
  run rust bash -o pipefail -c 'cd src-tauri && CARGO_TARGET_DIR=/Volumes/SSD/qa-halv-2090/target2274t CARGO_BUILD_JOBS=4 cargo test --lib -- acp chat:: preferences:: 2>&1 | tail -80'; fi
echo DONE >> $L/suite-summary.txt
