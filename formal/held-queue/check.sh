#!/usr/bin/env bash
# Model-checks every configuration of HeldQueue.tla against its expected result.
# The fixed design must pass. Each mutant and each known violation of App.tsx
# before #409 must fail on the named property. The run fails on any other
# result, so a mutant that passes or a broken spec stops CI.
# Usage: check.sh [output directory]. TLA2TOOLS_JAR selects a local jar.
set -euo pipefail

TLA_VERSION=1.8.0
TLA_SHA256=b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$(mktemp -d)}
mkdir -p "$out"
out=$(cd "$out" && pwd)
java=${JAVA:-java}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

jar=${TLA2TOOLS_JAR:-${XDG_CACHE_HOME:-$HOME/.cache}/halv-formal/tla2tools-$TLA_VERSION.jar}
if [ ! -f "$jar" ]; then
  mkdir -p "$(dirname "$jar")"
  curl -fsSL --retry 3 -o "$jar.part" \
    "https://github.com/tlaplus/tlaplus/releases/download/v$TLA_VERSION/tla2tools.jar"
  mv "$jar.part" "$jar"
fi
actual=$(sha256 "$jar")
if [ "$actual" != "$TLA_SHA256" ]; then
  echo "tla2tools.jar has sha256 $actual, expected $TLA_SHA256" >&2
  exit 1
fi

# config|expected: "pass", or the property that must be violated.
expectations=(
  "HeldQueue.cfg|pass"
  "single-n3.cfg|pass"
  "head.cfg|NoLossOnDisk"
  "head-partial-failure.cfg|NoLoss"
  "mutants/lose-row.cfg|RowExists"
  "mutants/no-persist.cfg|NoLossOnDisk"
  "mutants/reorder.cfg|InOrder"
  "mutants/duplicate.cfg|NoDuplicate"
  "mutants/clear-disk-on-retry.cfg|NoLossOnDisk"
  "mutants/resend-ambiguous.cfg|NoDuplicate"
)

failures=0
for entry in "${expectations[@]}"; do
  config=${entry%%|*}
  expected=${entry#*|}
  name=$(echo "${config%.cfg}" | tr / -)
  log="$out/$name.log"
  status=0
  (cd "$here" && "$java" -XX:+UseParallelGC -cp "$jar" tlc2.TLC \
    -workers auto -noGenerateSpecTE -cleanup \
    -metadir "$out/states/$name" \
    -dumpTrace json "$out/$name.trace.json" \
    -config "$config" HeldQueue.tla) >"$log" 2>&1 || status=$?
  rm -rf "$out/states/$name"
  violated=$(sed -n -E 's/^Error: Invariant ([A-Za-z]+) is violated\.$/\1/p' "$log" | head -n 1)
  if [ -z "$violated" ] && grep -q '^Error: Temporal properties were violated' "$log"; then
    violated=AllSent
  fi
  if [ "$status" -eq 0 ] && grep -q '^Model checking completed. No error has been found.' "$log"; then
    actual=pass
  elif [ -n "$violated" ]; then
    actual=$violated
  else
    actual="error (exit $status)"
  fi
  if [ "$actual" = "$expected" ]; then
    echo "ok    $config: $actual"
  else
    echo "FAIL  $config: expected $expected, got $actual (log: $log)"
    failures=$((failures + 1))
  fi
done

[ "$failures" -eq 0 ] || exit 1
