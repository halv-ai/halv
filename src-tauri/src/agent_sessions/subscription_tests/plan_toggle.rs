//! Plan mode that changes in the middle of a conversation. The next send must
//! open a process with the new permission and keep the native history.

use super::*;

fn codex_thread(connection: &Connection, resumed: bool, permission: &str) {
    assert_eq!(connection.receive()["method"], "initialize");
    assert_eq!(connection.receive()["method"], "initialized");
    let thread = connection.receive();
    assert_eq!(
        thread["method"],
        if resumed {
            "thread/resume"
        } else {
            "thread/start"
        }
    );
    assert_eq!(
        thread["params"]["sandbox"],
        if permission == "read_only" {
            "read-only"
        } else {
            "danger-full-access"
        }
    );
    connection.reply(json!({"id": thread["id"], "result": {
        "thread": {"id": "native-id", "modelProvider": "openai"}, "model": "gpt-5.6-sol"
    }}));
}

fn assert_plan_toggle(kind: AgentKind, lane: SessionLane, model: &str) {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-28T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "Prompt", model, None)
        .unwrap();
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let launch = ConversationLaunch::default();
    let saved = "skip_all";
    // Two sends in each state prove that only the toggle opens a process.
    for (turn, (plan, processes, opens)) in [
        (false, 1, true),
        (true, 2, true),
        (true, 2, false),
        (false, 3, true),
        (false, 3, false),
    ]
    .into_iter()
    .enumerate()
    {
        let expected = if plan { "read_only" } else { saved };
        let prompt = format!("Prompt {turn}");
        let mut send = std::pin::pin!(manager.send_conversation_message_through(
            ConversationTransport::InMemory(&transport),
            &storage,
            kind,
            lane.clone(),
            &conversation,
            "Fixture",
            model,
            None,
            ".",
            None,
            plan_mode::session_permission(saved, plan, false),
            PonytailMode::default(),
            &prompt,
            &launch,
            false,
            None,
        ));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Pending));
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), processes, "turn {turn}");
        let current = connections.last().unwrap();
        assert_eq!(current.session.permission_mode, expected, "turn {turn}");
        for old in &connections[..processes - 1] {
            assert!(old.session.writer.lock().unwrap().is_none());
        }
        assert_eq!(
            current.resumed.as_deref(),
            (processes > 1).then_some("native-id"),
            "turn {turn}"
        );
        if kind == AgentKind::Codex && opens {
            codex_thread(current, processes > 1, expected);
        }
        current.complete(kind, "native-id", turn, &prompt);
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
    }
}

#[test]
fn a_plan_toggle_replaces_the_claude_process_and_keeps_its_history() {
    assert_plan_toggle(AgentKind::Claude, SessionLane::ClaudeSubscription, "sonnet");
}

#[test]
fn a_plan_toggle_replaces_the_codex_process_and_keeps_its_history() {
    assert_plan_toggle(
        AgentKind::Codex,
        SessionLane::CodexChatGpt { proxied: true },
        "gpt-5.6-sol",
    );
}

#[test]
fn a_steer_in_plan_mode_does_not_reach_a_turn_that_can_write() {
    let transport = FakeTransport::default();
    let manager = AgentSessionManager::default();
    for (permission, plan, allowed) in [
        ("skip_all", true, false),
        ("ask", true, false),
        ("read_only", true, true),
        ("skip_all", false, true),
    ] {
        let session = transport
            .open(
                &manager,
                AgentKind::Claude,
                SessionLane::ClaudeSubscription,
                "sonnet",
                permission,
                PonytailMode::default(),
                &ConversationLaunch::default(),
                None,
                Some(transport.verify_claude().unwrap()),
            )
            .unwrap();
        assert_eq!(
            session.ensure_steer_in_plan(plan).is_ok(),
            allowed,
            "{permission}/{plan}"
        );
    }
}
