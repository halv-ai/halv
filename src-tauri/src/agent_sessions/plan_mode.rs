//! The permission that Plan mode gives an agent session.

use super::{AgentKind, AgentSessionResult, SessionMode};
use crate::storage::{Storage, StorageError};

pub(super) const READ_ONLY: &str = "read_only";

/// The one rule for the launch permission of an agent session. It does not
/// change the saved mode, so the next launch after Plan mode uses it again.
pub(crate) fn session_permission(saved: &str, plan_mode: bool, pinned_read_only: bool) -> &str {
    if plan_mode || pinned_read_only {
        READ_ONLY
    } else {
        saved
    }
}

/// Refuses an agent that Halv cannot hold to read-only without a terminal.
pub(crate) fn ensure_headless_plan(kind: AgentKind, plan_mode: bool) -> AgentSessionResult<()> {
    let guaranteed = match kind {
        AgentKind::Claude | AgentKind::Codex | AgentKind::Grok | AgentKind::Zai => true,
        // `kimi --prompt` rejects `--plan` and approves each tool call. An ACP
        // agent can write without a request to its client. A headless
        // `gemini` approves its own plan and then edits. The headless plan
        // mode of `agy` is not documented.
        AgentKind::Acp | AgentKind::Antigravity | AgentKind::Gemini | AgentKind::Kimi => false,
    };
    if plan_mode && !guaranteed {
        return Err(format!(
            "{} cannot run read-only in chat. Turn off Plan mode or choose another agent.",
            kind.display_name()
        ));
    }
    Ok(())
}

/// Tells if the stored conversation is in Plan mode. A session without a
/// stored conversation has no Plan mode.
pub(super) fn conversation_in_plan(
    storage: &Storage,
    conversation_id: Option<&str>,
) -> AgentSessionResult<bool> {
    let Some(conversation_id) = conversation_id else {
        return Ok(false);
    };
    match storage.conversation_workflow_mode(conversation_id) {
        Ok(mode) => Ok(mode == "plan"),
        Err(StorageError::Sql(rusqlite::Error::QueryReturnedNoRows)) => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

/// The permission of a launch that the window requests. The window can send
/// the saved mode, so the stored conversation decides.
pub(super) fn launch_permission(
    storage: &Storage,
    conversation_id: Option<&str>,
    kind: AgentKind,
    mode: SessionMode,
    saved: &str,
) -> AgentSessionResult<String> {
    let plan_mode = conversation_in_plan(storage, conversation_id)?;
    if mode == SessionMode::Gui {
        ensure_headless_plan(kind, plan_mode)?;
    }
    Ok(session_permission(saved, plan_mode, false).to_string())
}

#[cfg(test)]
mod tests {
    use super::super::{adapter_for, canonical_permission_mode};
    use super::*;

    const SAVED_MODES: [&str; 6] = [
        "skip_all",
        "never",
        "on_failure",
        "on_request",
        "ask",
        "read_only",
    ];

    fn plan_fixture() -> (Storage, String) {
        let database = rusqlite::Connection::open_in_memory().unwrap();
        crate::storage::run_migrations(&database).unwrap();
        let storage = Storage::from_test_connection(database, "2026-12-28T12:00:00Z");
        let conversation = storage
            .ensure_conversation(None, "Plan the fix", "sonnet", None)
            .unwrap();
        (storage, conversation)
    }

    fn launch_args(
        storage: &Storage,
        conversation: &str,
        kind: AgentKind,
        mode: SessionMode,
        saved: &str,
    ) -> Vec<String> {
        let permission = launch_permission(storage, Some(conversation), kind, mode, saved).unwrap();
        permission_args(kind, &permission)
    }

    fn permission_args(kind: AgentKind, permission: &str) -> Vec<String> {
        adapter_for(kind)
            .permission_flags(canonical_permission_mode(permission).unwrap())
            .unwrap()
            .cli_args()
            .into_iter()
            .map(|arg| arg.into_string().unwrap())
            .collect()
    }

    /// Each saved mode launches read-only in Plan mode, and as saved after it.
    fn assert_plan_launch(kind: AgentKind, modes: &[SessionMode], expected: &[&str]) {
        let (storage, conversation) = plan_fixture();
        for mode in modes {
            for saved in SAVED_MODES {
                storage
                    .set_conversation_workflow_mode(&conversation, "plan")
                    .unwrap();
                assert_eq!(
                    launch_args(&storage, &conversation, kind, *mode, saved),
                    expected,
                    "{kind:?}/{mode:?}/{saved} in Plan mode"
                );
                storage
                    .set_conversation_workflow_mode(&conversation, "default")
                    .unwrap();
                assert_eq!(
                    launch_args(&storage, &conversation, kind, *mode, saved),
                    permission_args(kind, saved),
                    "{kind:?}/{mode:?}/{saved} after Plan mode"
                );
            }
        }
    }

    const CHAT_AND_TERMINALS: [SessionMode; 3] = [
        SessionMode::Gui,
        SessionMode::TerminalEmbedded,
        SessionMode::TerminalGhostty,
    ];
    const TERMINALS: [SessionMode; 2] =
        [SessionMode::TerminalEmbedded, SessionMode::TerminalGhostty];
    const CLAUDE_PLAN: [&str; 3] = [
        "--permission-mode",
        "plan",
        "--disallowedTools=ExitPlanMode",
    ];

    #[test]
    fn plan_mode_launches_claude_read_only() {
        assert_plan_launch(AgentKind::Claude, &CHAT_AND_TERMINALS, &CLAUDE_PLAN);
    }

    #[test]
    fn plan_mode_launches_grok_read_only() {
        assert_plan_launch(AgentKind::Grok, &CHAT_AND_TERMINALS, &CLAUDE_PLAN);
    }

    #[test]
    fn plan_mode_launches_zai_read_only() {
        assert_plan_launch(AgentKind::Zai, &CHAT_AND_TERMINALS, &CLAUDE_PLAN);
    }

    #[test]
    fn plan_mode_launches_codex_read_only() {
        assert_plan_launch(
            AgentKind::Codex,
            &CHAT_AND_TERMINALS,
            &["--sandbox", "read-only", "--ask-for-approval", "never"],
        );
    }

    #[test]
    fn plan_mode_launches_gemini_read_only() {
        assert_plan_launch(AgentKind::Gemini, &TERMINALS, &["--approval-mode", "plan"]);
    }

    #[test]
    fn plan_mode_launches_antigravity_read_only() {
        assert_plan_launch(AgentKind::Antigravity, &TERMINALS, &["--mode=plan"]);
    }

    #[test]
    fn plan_mode_opens_a_kimi_terminal_with_the_read_only_permission() {
        let (storage, conversation) = plan_fixture();
        storage
            .set_conversation_workflow_mode(&conversation, "plan")
            .unwrap();
        for mode in TERMINALS {
            assert_eq!(
                launch_permission(
                    &storage,
                    Some(&conversation),
                    AgentKind::Kimi,
                    mode,
                    "skip_all"
                )
                .unwrap(),
                READ_ONLY
            );
        }
    }

    #[test]
    fn plan_mode_refuses_a_chat_agent_without_a_guaranteed_read_mode() {
        let (storage, conversation) = plan_fixture();
        for (kind, name) in [
            (AgentKind::Kimi, "Kimi"),
            (AgentKind::Acp, "ACP"),
            (AgentKind::Gemini, "Gemini"),
            (AgentKind::Antigravity, "Antigravity"),
        ] {
            let launch = || {
                launch_permission(
                    &storage,
                    Some(&conversation),
                    kind,
                    SessionMode::Gui,
                    "skip_all",
                )
            };
            storage
                .set_conversation_workflow_mode(&conversation, "plan")
                .unwrap();
            let error = launch().unwrap_err();
            assert!(error.starts_with(name), "{error}");
            assert!(
                error.contains("cannot run read-only in chat. Turn off Plan mode"),
                "{error}"
            );
            storage
                .set_conversation_workflow_mode(&conversation, "default")
                .unwrap();
            assert_eq!(launch().unwrap(), "skip_all");
        }
    }

    #[test]
    fn a_pinned_conversation_is_read_only_without_plan_mode() {
        assert_eq!(session_permission("skip_all", false, true), READ_ONLY);
        assert_eq!(session_permission("skip_all", false, false), "skip_all");
    }

    #[test]
    fn a_session_without_a_stored_conversation_has_no_plan_mode() {
        let (storage, _) = plan_fixture();
        assert!(!conversation_in_plan(&storage, None).unwrap());
        assert!(!conversation_in_plan(&storage, Some("not-stored")).unwrap());
    }
}
