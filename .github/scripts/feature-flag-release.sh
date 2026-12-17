#!/usr/bin/env bash
# Reads and replaces the manifest asset of the feature-flags prerelease for
# .github/workflows/feature-flags.yml. tests/featureFlagRelease.test.ts runs it
# with a stubbed gh.
#
#   feature-flag-release.sh baseline <published-file>
#     Writes state=present|no-asset|no-release and the sha256 of the
#     published manifest to $GITHUB_OUTPUT. Only a confirmed absence counts as
#     a first publication: any other failure stops the workflow.
#   feature-flag-release.sh publish <manifest> <state> [sha256]
#     Publishes only over the baseline that the check validated, and stops if
#     the release changed since then.
set -euo pipefail

: "${RELEASE_TAG:?}" "${MANIFEST:?}" "${GITHUB_REPOSITORY:?}"

digest() {
  if command -v sha256sum > /dev/null; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

release_state() {
  local errors assets
  errors=$(mktemp)
  if assets=$(gh release view "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" \
    --json assets --jq '.assets[].name' 2> "$errors"); then
    rm -f "$errors"
    if printf '%s\n' "$assets" | grep -Fxq "$MANIFEST"; then
      echo present
    else
      echo no-asset
    fi
    return 0
  fi
  if grep -qx 'release not found' "$errors"; then
    rm -f "$errors"
    echo no-release
    return 0
  fi
  echo "Could not read the $RELEASE_TAG release, so the published revision is unknown:" >&2
  cat "$errors" >&2
  rm -f "$errors"
  return 1
}

download() {
  rm -f "$1"
  if ! gh release download "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" \
    --pattern "$MANIFEST" --output "$1"; then
    echo "Could not download the published $MANIFEST, so its revision is unknown." >&2
    return 1
  fi
}

case "${1:-}" in
  baseline)
    published=${2:?usage: feature-flag-release.sh baseline <published-file>}
    rm -f "$published"
    state=$(release_state)
    sha=""
    if [ "$state" = present ]; then
      download "$published"
      sha=$(digest "$published")
    fi
    echo "The $RELEASE_TAG release: $state."
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      printf 'state=%s\nsha256=%s\n' "$state" "$sha" >> "$GITHUB_OUTPUT"
    fi
    ;;
  publish)
    manifest=${2:?usage: feature-flag-release.sh publish <manifest> <state> [sha256]}
    expected=${3:?usage: feature-flag-release.sh publish <manifest> <state> [sha256]}
    sha=${4:-}
    state=$(release_state)
    if [ "$state" != "$expected" ]; then
      echo "The $RELEASE_TAG release was $expected at the check and is $state now. Run the workflow again." >&2
      exit 1
    fi
    case "$state" in
      no-release)
        gh release create "$RELEASE_TAG" "$manifest" --repo "$GITHUB_REPOSITORY" \
          --target "$GITHUB_SHA" --prerelease --latest=false \
          --title "Feature flags" \
          --notes "The remote feature flag manifest of Halv. The workflow .github/workflows/feature-flags.yml updates it. Do not edit this release by hand."
        ;;
      no-asset)
        # Without --clobber, an asset that appeared since the check stops it.
        gh release upload "$RELEASE_TAG" "$manifest" --repo "$GITHUB_REPOSITORY"
        ;;
      present)
        if [ -z "$sha" ]; then
          echo "The check did not record the published manifest." >&2
          exit 1
        fi
        current=$(mktemp)
        download "$current"
        if [ "$(digest "$current")" != "$sha" ]; then
          rm -f "$current"
          echo "The published $MANIFEST changed since the check. Run the workflow again." >&2
          exit 1
        fi
        rm -f "$current"
        # While the asset is replaced, a download can fail. The app then keeps
        # the last manifest that it read.
        gh release upload "$RELEASE_TAG" "$manifest" --repo "$GITHUB_REPOSITORY" --clobber
        ;;
      *)
        echo "Unknown release state $state." >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "usage: feature-flag-release.sh baseline <published-file> | publish <manifest> <state> [sha256]" >&2
    exit 2
    ;;
esac
