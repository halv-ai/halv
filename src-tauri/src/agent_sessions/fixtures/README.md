# Codex terminal refusal fixture

`codex-0.174-first-turn.json` contains two sanitized rollouts from Codex CLI
0.174.0 on macOS. Two official TUIs used the same working directory and
`CODEX_HOME`. A separate Unix socket verified each TUI's peer PID.
The App Server associated each first `turn/start` request with its own
thread and returned turn ID.

A local HTTP endpoint returned a typed usage limit for the first turn.
It returned a generic 429 for the second. The local server was signed
out. The relay provided a synthetic account view to the TUI. The
`error` and `turn/completed` notifications identified the thread and turn.
They did not identify the account that sent the request.

The tests feed the captured records into the production scanner.
They add foreign completions, duplicate completions, assistant output,
and tool calls. The launcher test separately checks that a fresh
interactive launch cannot claim an existing rollout as refusal evidence.

Run the fixture and launch tests with `cargo test --locked --lib codex_limit`
from `src-tauri`. The wire format is documented in the
[Codex App Server protocol](https://learn.chatgpt.com/docs/app-server).
