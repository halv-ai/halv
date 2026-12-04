#!/usr/bin/env bash
# Checks that the macOS packages of a release are the files that passed the
# smoke test. The publish job of build.yml runs it before it publishes the
# draft; package-smoke.yml runs it on a published release.
#
# Usage: check-smoke-tested.sh <records folder> <SHA256SUMS> <profile>...
#
# Each named profile must have a record (smoke-signed-macos-leg.sh writes it
# only after a pass). For each macOS architecture, SHA256SUMS must list
# exactly one DMG and one updater archive, and the records of that file kind
# must all name that sha256.
set -euo pipefail

records="${1:?records folder is required}"
sums="${2:?SHA256SUMS is required}"
shift 2
if [[ "$#" -eq 0 ]]; then
  echo "At least one profile is required."
  exit 1
fi

for profile in "$@"; do
  if [[ ! "$profile" =~ ^[a-z0-9]{1,4}$ || ! -s "$records/$profile.txt" ]]; then
    echo "The smoke test record $profile is missing."
    exit 1
  fi
done

count_lines() {
  if [[ -z "$1" ]]; then
    echo 0
  else
    printf '%s\n' "$1" | wc -l | tr -d ' '
  fi
}

for arch in aarch64 x64; do
  for kind in dmg app.tar.gz; do
    suffix="_${arch}.${kind}"
    release_sum="$(awk -v suffix="$suffix" \
      'length($2) > length(suffix) && substr($2, length($2) - length(suffix) + 1) == suffix { print $1 }' \
      "$sums")"
    if [[ "$(count_lines "$release_sum")" -ne 1 ]]; then
      echo "SHA256SUMS must list exactly one *$suffix; it lists $(count_lines "$release_sum")."
      exit 1
    fi
    tested_sum="$(for profile in "$@"; do cat "$records/$profile.txt"; done \
      | awk -v kind="$kind" -v arch="$arch" '$1 == kind && $2 == arch { print $3 }' | sort -u)"
    if [[ "$(count_lines "$tested_sum")" -ne 1 || "$tested_sum" != "$release_sum" ]]; then
      echo "The release *$suffix ($release_sum) is not the file that passed the smoke test (${tested_sum:-none})."
      exit 1
    fi
    echo "*$suffix: $release_sum passed the smoke test."
  done
done
