#!/usr/bin/env bash
# Leaves only compiled dependencies in the Rust target trees that rust-cache
# saves after a release build, and fails when anything else is still there.
# rust-cache prunes these trees too, but it ignores a failed deletion, so a
# bundle, a signed binary or an updater file could reach the cache. rust-cache
# saves only after a successful job, so a failure here stops the save.
#
#   prune-release-rust-cache.sh <target-dir>...
#
# A profile directory (release, debug or one under a target triple) keeps only
# build, .fingerprint and deps, without the outputs of the Halv crates. A target
# directory keeps only its profiles and CACHEDIR.TAG.
set -euo pipefail
shopt -s nullglob dotglob

residuals=()

# Removes one entry, also from a read-only directory. Errors are left to the check.
remove() {
  chmod u+w "${1%/*}" 2>/dev/null || true
  chmod -R u+w "$1" 2>/dev/null || true
  rm -rf "$1" 2>/dev/null || true
}

drop() {
  if [[ "$mode" == prune ]]; then
    remove "$1"
  elif [[ -e "$1" || -L "$1" ]]; then
    residuals+=("$1")
  fi
}

is_profile() { [[ -d "$1/deps" || -d "$1/.fingerprint" || -d "$1/build" ]]; }

visit_profile() {
  local entry name
  for entry in "$1"/*; do
    case "${entry##*/}" in
      build | .fingerprint | deps) ;;
      *) drop "$entry" ;;
    esac
  done
  for entry in "$1"/build/* "$1"/.fingerprint/* "$1"/deps/*; do
    name="$(printf '%s' "${entry##*/}" | tr '[:upper:]' '[:lower:]')"
    if [[ "$name" == halv* || "$name" == libhalv* ]]; then
      drop "$entry"
    fi
  done
}

visit_target() {
  local entry child nested
  for entry in "$1"/*; do
    if [[ -L "$entry" || ! -d "$entry" ]]; then
      [[ "${entry##*/}" == CACHEDIR.TAG ]] || drop "$entry"
    elif is_profile "$entry"; then
      visit_profile "$entry"
    else
      # A target triple holds profiles. Anything else goes.
      nested=false
      for child in "$entry"/*; do
        if [[ -d "$child" && ! -L "$child" ]] && is_profile "$child"; then
          nested=true
        fi
      done
      if [[ "$nested" == true ]]; then
        visit_target "$entry"
      else
        drop "$entry"
      fi
    fi
  done
}

if (( $# == 0 )); then
  echo "Usage: prune-release-rust-cache.sh <target-dir>..." >&2
  exit 2
fi

for target in "$@"; do
  if [[ ! -d "$target" ]]; then
    echo "No Rust target directory at $target."
    continue
  fi
  mode=prune
  visit_target "$target"
  mode=check
  visit_target "$target"
  # Release files by name, wherever they are, also inside a kept directory.
  while IFS= read -r -d '' found; do
    residuals+=("$found")
  done < <(find "$target" \( -name '*.dmg' -o -name '*.app' -o -name '*.app.tar.gz' \
    -o -name '*.msi' -o -name '*.msi.zip' -o -name '*.nsis.zip' -o -name '*.AppImage' \
    -o -name '*.AppImage.tar.gz' -o -name '*.deb' -o -name '*.rpm' -o -name '*.sig' \
    -o -iname 'halv*' -o -iname 'libhalv*' \) -print0)
done

if (( ${#residuals[@]} > 0 )); then
  unique="$(printf '%s\n' "${residuals[@]}" | sort -u)"
  echo "::error::The Rust cache would keep $(wc -l <<< "$unique" | tr -d ' ') release file(s). The job fails so that rust-cache does not save them:" >&2
  while IFS= read -r path; do
    printf '  %s\n' "$path" >&2
  done <<< "$unique"
  exit 1
fi
echo "The Rust target directories hold only compiled dependencies."
