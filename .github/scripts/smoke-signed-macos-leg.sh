#!/usr/bin/env bash
# Runs one leg of the smoke test of a signed macOS package
# (scripts/smoke-signed-macos.mjs). The release workflow (build.yml) and the
# package smoke workflow (package-smoke.yml) both use this file, so the
# controls of package-smoke.yml run the code of the release gate.
#
# Environment:
#   SCENARIO          fresh or update
#   ARCH              aarch64 or x64 (the name in the release files)
#   PROFILE           short name of the leg, for example a1
#   EXPECTED_VERSION  X.Y.Z that the app must report (from the release tag)
#   DMG               fresh: the DMG to test
#   TARBALL           update: the updater archive to test (.sig next to it)
#   STABLE_DMG        update: the DMG of the published stable version
#   STABLE_VERSION    update: its version
#   STABLE_SUMS       update: the SHA256SUMS of the stable release
#
# The report goes to $RUNNER_TEMP/smoke-$PROFILE. Only after a pass, the
# sha256 of the tested file goes to $RUNNER_TEMP/smoke-tested/$PROFILE.txt
# as "<dmg|app.tar.gz> <arch> <sha256>". check-smoke-tested.sh reads it.
set -euo pipefail

version_pattern='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
[[ "${ARCH:-}" =~ ^(aarch64|x64)$ ]] || { echo "ARCH must be aarch64 or x64."; exit 1; }
[[ "${PROFILE:-}" =~ ^[a-z0-9]{1,4}$ ]] || { echo "PROFILE must be 1 to 4 lowercase letters or digits."; exit 1; }
[[ "${EXPECTED_VERSION:-}" =~ $version_pattern ]] || { echo "EXPECTED_VERSION must be X.Y.Z."; exit 1; }

require_file() {
  if [[ ! -s "$1" ]]; then
    echo "Missing package file $1."
    exit 1
  fi
}

out="$RUNNER_TEMP/smoke-$PROFILE"
home="$RUNNER_TEMP/h-$PROFILE"
records="$RUNNER_TEMP/smoke-tested"
mkdir -p "$records"

case "${SCENARIO:-}" in
  fresh)
    require_file "${DMG:-}"
    node scripts/smoke-signed-macos.mjs fresh --ci \
      --dmg "$DMG" \
      --version "$EXPECTED_VERSION" \
      --install-dir /Applications \
      --home "$home" \
      --out "$out"
    kind=dmg
    tested="$DMG"
    ;;
  update)
    require_file "${TARBALL:-}"
    require_file "${TARBALL:-}.sig"
    require_file "${STABLE_DMG:-}"
    require_file "${STABLE_SUMS:-}"
    [[ "${STABLE_VERSION:-}" =~ $version_pattern ]] || { echo "STABLE_VERSION must be X.Y.Z."; exit 1; }
    node scripts/smoke-signed-macos.mjs update --ci \
      --from-dmg "$STABLE_DMG" \
      --from-version "$STABLE_VERSION" \
      --from-sha256sums "$STABLE_SUMS" \
      --tarball "$TARBALL" \
      --version "$EXPECTED_VERSION" \
      --install-dir /Applications \
      --home "$home" \
      --out "$out"
    kind=app.tar.gz
    tested="$TARBALL"
    ;;
  *)
    echo "SCENARIO must be fresh or update."
    exit 1
    ;;
esac

# set -e stops above when the smoke test fails, so a record means a pass.
printf '%s %s %s\n' "$kind" "$ARCH" "$(shasum -a 256 "$tested" | cut -d ' ' -f 1)" > "$records/$PROFILE.txt"
cat "$records/$PROFILE.txt"
