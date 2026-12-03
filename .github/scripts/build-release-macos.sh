#!/usr/bin/env bash
set -euo pipefail

: "${HALV_RELEASE_TARGET:?}" "${RUNNER_TEMP:?}"
: "${APPLE_ID:?}" "${APPLE_PASSWORD:?}" "${APPLE_TEAM_ID:?}"

# Tauri signs and staples Halv.app before it packages and signs the DMG.
pnpm tauri "$@"

# Check the exact target directory that tauri-action uses to find the DMG.
shopt -s nullglob
images=("$PWD/src-tauri/target/$HALV_RELEASE_TARGET/release/bundle/dmg/"*.dmg)
if [[ "${#images[@]}" -ne 1 || ! -f "${images[0]}" || ! -s "${images[0]}" ]]; then
  echo "::error::Expected one nonempty DMG for $HALV_RELEASE_TARGET." >&2
  exit 1
fi
dmg="${images[0]}"

# Submit the final signed image, not the app or an updater archive.
echo "Notarizing DMG: ${dmg##*/}"
codesign --verify --strict --verbose=2 "$dmg"
submission="$(xcrun notarytool submit "$dmg" --wait --timeout 30m --output-format json \
  --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")"
jq -c '{id, status}' <<< "$submission"
if ! jq -e '.status == "Accepted"' <<< "$submission" >/dev/null; then
  echo "::error::DMG notarization was not accepted. See the submission ID above." >&2
  exit 1
fi
xcrun stapler staple "$dmg"

echo "Validating stapled DMG: ${dmg##*/}"
hdiutil verify "$dmg"
codesign --verify --strict --verbose=2 "$dmg"
xcrun stapler validate "$dmg"
spctl -a -t open --context context:primary-signature -vv "$dmg"
spctl -a -t install --context context:primary-signature -vv "$dmg"
syspolicy_check distribution "$dmg"

# Check the app from the finished image, without changing it or launching it.
mountpoint="$(mktemp -d "$RUNNER_TEMP/halv-release-dmg.XXXXXX")"
trap 'rmdir "$mountpoint"' EXIT
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mountpoint" "$dmg"
trap 'hdiutil detach "$mountpoint" && rmdir "$mountpoint"' EXIT
app="$mountpoint/Halv.app"
echo "Validating Halv.app inside ${dmg##*/}"
codesign --verify --deep --strict --verbose=2 "$app"
xcrun stapler validate "$app"
spctl -a -t execute -vv "$app"
syspolicy_check distribution "$app"
hdiutil detach "$mountpoint"
trap 'rmdir "$mountpoint"' EXIT
