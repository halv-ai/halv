import difflib
from pathlib import Path
import sys

root = Path(sys.argv[1])
fixture = Path(__file__).resolve().parent


def edit(relative, replacements):
    path = root / relative
    before = path.read_text()
    after = before
    for anchor, replacement in replacements:
        if after.count(anchor) != 1:
            raise RuntimeError(f'Expected one anchor in {relative}: {anchor}')
        after = after.replace(anchor, replacement)
    path.write_text(after)
    print(''.join(difflib.unified_diff(before.splitlines(True), after.splitlines(True), relative, relative)), end='')


prepare = '    async fn prepare(&self, mut req: SessionRequest) -> AgentSessionResult<PreparedLaunch> {'
route = '        check_limit_continuation_route(old.agent_kind, agent_kind)?;'
edit('src-tauri/src/agent_sessions/mod.rs', [
    (prepare, prepare + '\n        if req.limit_continuation.is_some() {\n            QA_DESTINATION_PREPARES.fetch_add(1, Ordering::SeqCst);\n        }'),
    (route, '        QA_NATIVE_ROUTE_CHECKS.fetch_add(1, Ordering::SeqCst);\n' + route),
    ('#[tauri::command]\n#[allow(clippy::too_many_arguments)]\npub async fn agent_terminal_create(',
     'include!("qa_terminal_veto.rs");\n\n#[tauri::command]\n#[allow(clippy::too_many_arguments)]\npub async fn agent_terminal_create('),
])
setup = '            pricing::refresh::spawn(app.handle().clone());'
edit('src-tauri/src/lib.rs', [
    (setup, setup + '\n            if let Ok(direction) = std::env::var("HALV_QA_TERMINAL_VETO") {\n                agent_sessions::qa_run_terminal_veto(app.handle().clone(), direction);\n            }'),
])
(root / 'src-tauri/src/agent_sessions/qa_terminal_veto.rs').write_text((fixture / 'native.rs').read_text())
