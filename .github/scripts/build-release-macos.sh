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

bash "${BASH_SOURCE[0]%/*}/check-macos-architecture.sh" \
  "$PWD/src-tauri/target/$HALV_RELEASE_TARGET/release/bundle/macos/Halv.app" "$HALV_RELEASE_TARGET"

# notarytool writes to files. The log only gets {id, status} of a response and
# a fixed description of a failure, never raw output that can echo the account.
notary_dir="$(mktemp -d "$RUNNER_TEMP/halv-notary.XXXXXX")"
trap 'rm -rf "$notary_dir"' EXIT
notary_out="$notary_dir/out.json"
notary_err="$notary_dir/err.txt"

now() { date +%s; }

# Runs notarytool for at most $1 seconds. SIGALRM stops a run that takes
# longer, and it exits 142.
notary() {
  local limit=$1
  shift
  perl -e 'alarm shift; exec @ARGV or exit 127' "$limit" \
    xcrun notarytool "$@" --output-format json \
    --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
    > "$notary_out" 2> "$notary_err"
}

# Prints {id, status} of the last response when it is one JSON object whose id
# is a submission UUID. Anything else prints nothing.
notary_summary() {
  jq -esc 'if length == 1 then .[0] | objects
    | select(.id | strings | test("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"))
    | {id, status} else empty end' "$notary_out" 2>/dev/null || true
}

# Describes a failed run without repeating what notarytool wrote.
notary_failure() {
  if (( $1 == 142 )); then
    echo "the time limit ran out"
  elif grep -qiE 'offline|network|connection|timed out' "$notary_err"; then
    echo "the connection to Apple failed"
  elif grep -qiE 'unauthori[sz]ed|authenticat|401' "$notary_err"; then
    echo "Apple refused the sign-in"
  else
    echo "notarytool reported an error"
  fi
}

# Pauses before the next attempt only if time is left after the pause.
pause_before_retry() {
  if (( deadline - $(now) <= notary_pause )); then
    return 1
  fi
  sleep "$notary_pause"
}

# Submit the final signed image, not the app or an updater archive.
# The runner can lose its connection to Apple for a moment. A failed upload is
# sent again, and a failed wait waits again for the same submission ID, so a
# dropped connection does not rebuild and renotarize the whole app. One
# 30-minute limit covers every upload, wait and pause. A finished submission is
# never retried: Invalid or Rejected fails the build.
echo "Notarizing DMG: ${dmg##*/}"
codesign --verify --strict --verbose=2 "$dmg"
notary_attempts=3
notary_pause="${HALV_NOTARY_RETRY_SECONDS:-30}"
deadline=$(( $(now) + 30 * 60 ))
out_of_time=

submission_id=
notary_status=0
for (( attempt = 1; attempt <= notary_attempts; attempt++ )); do
  remaining=$(( deadline - $(now) ))
  if (( remaining <= 0 )); then
    notary_status=142
    break
  fi
  notary_status=0
  notary "$remaining" submit "$dmg" --no-wait || notary_status=$?
  summary="$(notary_summary)"
  # A failed upload stays failed even if it printed an ID.
  if (( notary_status == 0 )) && [[ -n "$summary" ]]; then
    submission_id="$(jq -r .id <<< "$summary")"
    printf '%s\n' "$summary"
    break
  fi
  echo "::warning::DMG notarization upload failed (exit $notary_status, attempt $attempt/$notary_attempts): $(notary_failure "$notary_status")." >&2
  if (( attempt == notary_attempts )); then
    break
  fi
  if ! pause_before_retry; then
    out_of_time=", and the 30-minute limit leaves no time to try again"
    break
  fi
done
if [[ -z "$submission_id" ]]; then
  echo "::error::DMG notarization upload failed (exit $notary_status): $(notary_failure "$notary_status")$out_of_time." >&2
  exit "$(( notary_status == 0 ? 1 : notary_status ))"
fi

accepted=false
notary_status=0
for (( attempt = 1; attempt <= notary_attempts; attempt++ )); do
  remaining=$(( deadline - $(now) ))
  if (( remaining <= 0 )); then
    notary_status=142
    break
  fi
  notary_status=0
  notary "$remaining" wait "$submission_id" --timeout "${remaining}s" || notary_status=$?
  summary="$(notary_summary)"
  status=
  if [[ -n "$summary" ]]; then
    printf '%s\n' "$summary"
    if [[ "$(jq -r .id <<< "$summary")" != "$submission_id" ]]; then
      echo "::error::notarytool answered for another submission than $submission_id." >&2
      exit 1
    fi
    status="$(jq -r '.status | strings' <<< "$summary")"
  fi
  case "$status" in
    Accepted)
      if (( notary_status != 0 )); then
        echo "::error::DMG notarization command failed (exit $notary_status)." >&2
        exit "$notary_status"
      fi
      accepted=true
      break
      ;;
    "" | "In Progress") ;;
    *)
      echo "::error::DMG notarization was not accepted: Apple reported $status for $submission_id." >&2
      exit "$(( notary_status == 0 ? 1 : notary_status ))"
      ;;
  esac
  echo "::warning::Waiting for DMG notarization $submission_id failed (exit $notary_status, attempt $attempt/$notary_attempts): $(notary_failure "$notary_status")." >&2
  if (( attempt == notary_attempts )); then
    break
  fi
  if ! pause_before_retry; then
    out_of_time=", and the 30-minute limit leaves no time to try again"
    break
  fi
done
if [[ "$accepted" != true ]]; then
  if (( notary_status == 0 )); then
    notary_status=142
  fi
  echo "::error::DMG notarization command failed (exit $notary_status): $(notary_failure "$notary_status") before Apple finished $submission_id$out_of_time." >&2
  exit "$notary_status"
fi
rm -rf "$notary_dir"
trap - EXIT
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
