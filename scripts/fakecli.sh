#!/bin/bash
# QA-only stand-in for claude / gemini / agy. Logs argv, answers probes, then idles like a TUI.
name=$(basename "$0")
D="$(cd "$(dirname "$0")" && pwd -P)"
if [ "$name" = claude ]; then case " $* " in *" --input-format "*|" --version "*|" auth "*) exec /usr/bin/python3 "$D/claude-stream" "$@" ;; esac; fi
log="${QA_FAKE_LOG:-$HOME/qa-fake-cli.log}"
printf '%s %s pid=%s argv:' "$(date -u +%FT%TZ)" "$name" "$$" >> "$log"
for a in "$@"; do printf ' [%s]' "$a" >> "$log"; done
printf ' cwd=%s\n' "$PWD" >> "$log"
case "$1" in
  --version|-v) echo "$name 0.0.0-qa2288"; exit 0 ;;
  auth|login) echo 'Logged in (Halv QA fixture)'; exit 0 ;;            # claude auth status --text -> signed in
  models) printf 'gemini-3-pro\nclaude-sonnet-4-5\n'; exit 0 ;;   # agy models
esac
echo "QA FAKE $name started (args: $*)"
echo "cwd: $PWD"
while IFS= read -r line; do echo "QA FAKE $name got: $line"; done
