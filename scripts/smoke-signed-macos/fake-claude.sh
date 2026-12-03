#!/bin/sh
# Test fixture of the Claude Code CLI for scripts/smoke-signed-macos.mjs.
#
# It has no network access and no credentials. It answers the probes of
# Halv (`--version`, `auth status`). For an interactive session it does what
# the real CLI does before it reads the first prompt: it runs every
# SessionStart hook command of the `--settings` file in /bin/sh. Then it
# takes the first prompt from the command line (a positional argument, as
# Halv passes it) and later prompt lines from the terminal, and runs the
# UserPromptSubmit and Stop hooks for each one.
#
# Each step appends one line to claude-fixture.log in the parent folder of
# this script. The smoke test reads these markers:
#   hook <Event> exit=<code>   a hook command ran and ended
#   prompt <text>              a prompt line reached the CLI
LOG="$(cd "$(dirname "$0")/.." && pwd -P)/claude-fixture.log"

note() {
  printf '%s %s\n' "$(date +%H:%M:%S)" "$*" >> "$LOG"
}

note "argv=[$*] pid=$$ pwd=$(pwd -P)"

case "$1 $2" in
  "--version "*) echo '2.1.100 (Claude Code)'; exit 0 ;;
  "auth status") echo 'Logged in (Halv smoke fixture)'; exit 0 ;;
  "auth login") note "refused auth login"; exit 1 ;;
esac
case " $* " in
  *" -p "*|*" --print "*) echo 'Halv smoke fixture'; exit 0 ;;
esac

sid=""
settings=""
initial_prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --settings) settings="$2"; shift ;;
    # Options with a value. Halv passes these (agent_sessions/claude.rs).
    --mcp-config|--permission-mode|--append-system-prompt|--model|--effort|\
    --input-format|--output-format|--setting-sources|--tools|--add-dir|\
    --allowedTools|--disallowedTools) shift ;;
    --*) ;;
    # Like Claude Code, a positional argument is the first prompt.
    *) initial_prompt="$1" ;;
  esac
  shift
done
note "session=$sid settings=$settings"

# Runs every command of one hook event, like Claude Code: hooks.<Event> is a
# list of groups, and each group has a list of hooks.
run_hooks() {
  event="$1"
  [ -n "$settings" ] && [ -f "$settings" ] || { note "hook $event skipped: no settings file"; return 0; }
  g=0
  while plutil -extract "hooks.$event.$g" raw -o - "$settings" >/dev/null 2>&1; do
    h=0
    while cmd=$(plutil -extract "hooks.$event.$g.hooks.$h.command" raw -o - "$settings" 2>/dev/null); do
      note "hook $event start cmd=$cmd"
      printf '{"hook_event_name":"%s","session_id":"%s","cwd":"%s"}' "$event" "$sid" "$(pwd -P)" \
        | /bin/sh -c "$cmd" >/dev/null 2>>"$LOG"
      note "hook $event exit=$?"
      h=$((h + 1))
    done
    g=$((g + 1))
  done
  [ "$g" -gt 0 ] || note "hook $event skipped: no $event hooks"
}

run_hooks SessionStart
printf 'Halv smoke fixture ready\n'
# The first prompt of the command line comes after the SessionStart hooks,
# like in Claude Code.
if [ -n "$initial_prompt" ]; then
  note "prompt $(printf '%s' "$initial_prompt" | tr '\n\r' '  ')"
  run_hooks UserPromptSubmit
  printf 'ack: %s\n' "$initial_prompt"
  run_hooks Stop
fi
printf '> '
while IFS= read -r line; do
  line=$(printf '%s' "$line" | tr -d '\r')
  [ -n "$line" ] || { printf '> '; continue; }
  note "prompt $line"
  run_hooks UserPromptSubmit
  printf 'ack: %s\n> ' "$line"
  run_hooks Stop
done
note "stdin closed"
