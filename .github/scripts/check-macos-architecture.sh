#!/usr/bin/env bash
# Fails when a binary in the macOS app does not run natively on the target.
# The Intel package is built on an arm64 runner, which also runs arm64
# binaries, so a sidecar of the wrong architecture passes every other check.
#
#   check-macos-architecture.sh <Halv.app> <Rust target triple>
set -euo pipefail

app="${1:?}"
case "${2:?}" in
  aarch64-apple-darwin) expected=arm64 ;;
  x86_64-apple-darwin) expected=x86_64 ;;
  *)
    echo "::error::$2 is not a macOS release target." >&2
    exit 1
    ;;
esac

for name in halv halv-supervisor rtk crux; do
  archs="$(lipo -archs "$app/Contents/MacOS/$name")" || archs="missing or not a Mach-O file"
  if [[ "$archs" != "$expected" ]]; then
    echo "::error::$name must be $expected, but it is $archs." >&2
    exit 1
  fi
done

# The first four bytes pick the Mach-O and universal files, because lipo is slow
# for thousands of files. A Java class file starts like a universal file, and
# lipo fails for it. A universal library is correct.
export LC_ALL=C
total=0
while IFS= read -r -d '' file; do
  magic=
  IFS= read -r -d '' -n 4 magic < "$file" || true
  case "$magic" in
    $'\xcf\xfa\xed\xfe' | $'\xce\xfa\xed\xfe' | $'\xca\xfe\xba\xbe' | $'\xca\xfe\xba\xbf') ;;
    *) continue ;;
  esac
  archs="$(lipo -archs "$file" 2>/dev/null)" || continue
  total=$((total + 1))
  if [[ " $archs " != *" $expected "* ]]; then
    echo "::error::${file#"$app"/} must contain $expected, but it is $archs." >&2
    exit 1
  fi
done < <(find "$app" -type f -print0)
echo "All $total Mach-O files in ${app##*/} contain $expected."
