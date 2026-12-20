#!/bin/sh
# QA fixture of the interactive Claude Code CLI (no network, no credentials), based on
# scripts/smoke-signed-macos/fake-claude.sh. It runs the hook commands of the --settings
# file like Claude Code. Each new session pops one mode from $HOME/qa-modes:
#   run  : SessionStart, UserPromptSubmit, PreToolUse(Bash) -> stays working
#   wait : SessionStart, UserPromptSubmit, PreToolUse(Bash), PermissionRequest(Bash) -> waits for approval
#   idle : SessionStart only (default when the queue is empty)
# Stream-json launches go to the stream fixture next to this file.
D="$(cd "$(dirname "$0")" && pwd -P)"
case " $* " in *" --input-format "*) exec /usr/bin/python3 "$D/claude-stream" "$@" ;; esac
LOG="$HOME/claude-fixture.log"
note() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*" >> "$LOG"; }
note "argv=[$*] pid=$$"
case "$1 $2" in
  "--version "*) echo '2.1.100 (Claude Code)'; exit 0 ;;
  "auth status") echo 'Logged in (Halv QA fixture)'; exit 0 ;;
esac
case " $* " in *" -p "*|*" --print "*) echo 'Halv QA fixture'; exit 0 ;; esac
sid=""; settings=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --settings) settings="$2"; shift ;;
    --mcp-config|--permission-mode|--append-system-prompt|--model|--effort|--input-format|--output-format|--setting-sources|--tools|--add-dir|--allowedTools|--disallowedTools) shift ;;
  esac
  shift
done
mode=idle
until mkdir "$HOME/qa-modes.lock" 2>/dev/null; do sleep 0.1; done
if [ -s "$HOME/qa-modes" ]; then mode=$(head -1 "$HOME/qa-modes"); tail -n +2 "$HOME/qa-modes" > "$HOME/qa-modes.tmp"; mv "$HOME/qa-modes.tmp" "$HOME/qa-modes"; fi
rmdir "$HOME/qa-modes.lock"
note "session=$sid mode=$mode settings=$settings"
hook() {
  event="$1"; extra="$2"
  [ -n "$settings" ] && [ -f "$settings" ] || { note "hook $event skipped: no settings"; return 0; }
  g=0
  while plutil -extract "hooks.$event.$g" raw -o - "$settings" >/dev/null 2>&1; do
    h=0
    while cmd=$(plutil -extract "hooks.$event.$g.hooks.$h.command" raw -o - "$settings" 2>/dev/null); do
      printf '{"hook_event_name":"%s","session_id":"%s","cwd":"%s","transcript_path":"%s/t.jsonl","permission_mode":"default"%s}' "$event" "$sid" "$(pwd -P)" "$HOME" "$extra" | /bin/sh -c "$cmd" >/dev/null 2>>"$LOG"
      note "hook $event exit=$?"
      h=$((h + 1))
    done
    g=$((g + 1))
  done
}
hook SessionStart ',"source":"startup"'
printf 'Halv QA fixture (%s) ready\n' "$mode"
BASH_TOOL=',"tool_name":"Bash","tool_input":{"command":"sleep 600"},"tool_use_id":"toolu_qa1"'
case $mode in
  run)  hook UserPromptSubmit ',"prompt":"QA run"'; hook PreToolUse "$BASH_TOOL"; printf 'working: Bash(sleep 600)\n' ;;
  wait) hook UserPromptSubmit ',"prompt":"QA wait"'; hook PreToolUse "$BASH_TOOL"; hook PermissionRequest ',"tool_name":"Bash","tool_input":{"command":"sleep 600"}'; printf 'Allow Bash(sleep 600)? [y/n]\n' ;;
esac
while IFS= read -r line; do note "input [$sid] $line"; done
note "stdin closed"
