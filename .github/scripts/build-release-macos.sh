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
submit_status=0
submission="$(xcrun notarytool submit "$dmg" --wait --timeout 30m --output-format json \
  --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")" || submit_status=$?
# A failed wait can still return a submission ID. Do not print the raw response.
summary="$(jq -esc 'if length == 1 then .[0] | objects | {id, status} else empty end' \
  2>/dev/null <<< "$submission")" || summary=
if [[ -n "$summary" ]]; then
  printf '%s\n' "$summary"
fi
if (( submit_status != 0 )); then
  echo "::error::DMG notarization command failed (exit $submit_status)." >&2
  exit "$submit_status"
fi
if ! jq -e '.status == "Accepted"' <<< "$summary" >/dev/null; then
  echo "::error::DMG notarization was not accepted. Check the log for a submission ID." >&2
  exit 1
fi
xcrun stapler staple "$dmg"

echo "Validating stapled DMG: ${dmg##*/}"
hdiutil verify "$dmg"
codesign --verify --strict --verbose=2 "$dmg"
xcrun stapler validate "$dmg"
spctl -a -t open --context context:primary-signature -vv "$dmg"
spctl -a -t install --context context:primary-signature -vv "$dmg"
# Use syspolicy_check on the app, not the disk image. On macOS 15 it can
# report an Internal Xprotect Error on a valid stapled DMG.

# Check the app from the finished image, without changing it or launching it.
detach_dmg() {
  local retry
  for retry in 1 2; do
    if hdiutil detach "$mountpoint"; then
      return 0
    fi
    echo "Retrying DMG detach ($retry/2) in 1 second." >&2
    sleep 1
  done
  if hdiutil detach "$mountpoint"; then
    return 0
  fi
  echo "Forcing DMG detach after three failed attempts." >&2
  hdiutil detach "$mountpoint" -force
}

cleanup_mounted_dmg() {
  local validation_status=$? cleanup_status=0
  detach_dmg && rmdir "$mountpoint" || cleanup_status=$?
  # Preserve a failed app check. Otherwise, report any cleanup failure.
  if (( validation_status != 0 )); then
    exit "$validation_status"
  fi
  exit "$cleanup_status"
}

mountpoint="$(mktemp -d "$RUNNER_TEMP/halv-release-dmg.XXXXXX")"
trap 'rmdir "$mountpoint"' EXIT
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mountpoint" "$dmg"
trap cleanup_mounted_dmg EXIT
app="$mountpoint/Halv.app"
echo "Validating Halv.app inside ${dmg##*/}"
codesign --verify --deep --strict --verbose=2 "$app"
xcrun stapler validate "$app"
spctl -a -t execute -vv "$app"
syspolicy_check distribution "$app"
