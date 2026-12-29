"""Removes one part of the change, so that a test must fail."""
import pathlib, sys
EXEC, TERMINAL = "src-tauri/src/exec/mod.rs", "src-tauri/src/agent_sessions/acp/terminal.rs"
END = "                reap_killed(child);\n                Err(error)\n"
GROUP = "                    libc::kill(-(child.id() as i32), libc::SIGKILL);\n"
KILL = "                let _ = child.kill();\n                reap_killed(child);\n"
PARTS = {
    "fixed": [],
    "wait-after-failed-attach": [(EXEC, END, "                let _ = child.wait();\n                Err(error)\n")],
    "wait-after-refusal": [(TERMINAL, "crate::exec::reap_killed(child);", "let _ = child.wait();")],
    "no-group-kill": [(EXEC, GROUP, "")],
    "no-reap": [(EXEC, END, "                drop(child);\n                Err(error)\n")],
    "no-kill": [(EXEC, GROUP, ""), (EXEC, KILL, "                reap_killed(child);\n")],
}
for name, old, new in PARTS[sys.argv[1]]:
    path = pathlib.Path(name)
    text = path.read_bytes().decode().replace("\r\n", "\n")
    assert text.count(old) == 1, (name, text.count(old))
    path.write_bytes(text.replace(old, new).encode())
