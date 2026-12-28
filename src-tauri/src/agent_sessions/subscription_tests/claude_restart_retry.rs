//! Offline coverage of the native chat retry boundary. The CLI reads one
//! stdin frame, but Halv gets no init or acknowledgement before the error.
//! The notice contract is `nativeContextReset`, not localized text. The
//! conversation turn store and i18n tests cover scoping and translation in UI code.

use super::*;
use turn_stop::StopCause;

const MODEL: &str = "sonnet";
const PROMPT: &str = "Continue the saved task";
const NATIVE_ID: &str = "132917ae-0a4c-4e37-807b-8182ba56335f";

fn send<'a>(
    manager: &'a AgentSessionManager,
    transport: &'a FakeTransport,
    storage: &'a Storage,
    conversation_id: &'a str,
    text: &'a str,
    launch: &'a ConversationLaunch,
    handoff: Option<&'static str>,
) -> impl Future<Output = Result<ConversationAgentTurnResult, ConversationSendError>> + 'a {
    manager.send_conversation_message_through(
        ConversationTransport::InMemory(transport),
        storage,
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        conversation_id,
        "Fixture chat",
        MODEL,
        None,
        ".",
        None,
        DEFAULT_PERMISSION_MODE,
        PonytailMode::default(),
        text,
        launch,
        false,
        handoff,
    )
}

fn assert_no_more_input(connection: &Connection) {
    let next = connection.wire.try_recv();
    assert!(
        matches!(
            next,
            Err(mpsc::TryRecvError::Empty | mpsc::TryRecvError::Disconnected)
        ),
        "unexpected extra write: {next:?}"
    );
}

#[test]
fn claude_uncertain_restart_write_requires_manual_retry() {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    // Keep the fixture prompt strictly older than the error row.
    database
        .execute_batch(
            "CREATE TEMP TRIGGER date_fixture_prompt AFTER INSERT ON messages
             WHEN NEW.role = 'user' BEGIN
                 UPDATE messages SET created_at = '2026-12-01T00:00:00Z' WHERE id = NEW.id;
             END;",
        )
        .unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let target = storage
        .ensure_conversation(None, PROMPT, MODEL, None)
        .unwrap();
    let other = storage
        .ensure_conversation(None, "Other chat", MODEL, None)
        .unwrap();
    storage
        .set_conversation_agent_backend(&target, Some("claude_session"), Some(MODEL))
        .unwrap();
    let saved_prompt = storage
        .insert_message(NewMessage {
            conversation_id: &target,
            role: "user",
            content: PROMPT,
            model: Some(MODEL),
            input_tokens: None,
            output_tokens: None,
            error: false,
            mentions: None,
        })
        .unwrap();

    // A new manager has no live sessions. It must read the native ID from SQLite.
    let lane = SessionLane::ClaudeSubscription;
    let prior = tests::gui_session_for_stop_tests(AgentKind::Claude, lane.clone(), None);
    {
        let mut record = prior.record.lock().unwrap();
        record.id = "saved-session".into();
        record.conversation_id = Some(target.clone());
        record.project_id = None;
        record.model = Some(MODEL.into());
        record.ponytail_mode = Some(PonytailMode::default());
        record.cwd = ".".into();
        record.cli_session_id = Some(NATIVE_ID.into());
        record.created_at = "2026-12-02T12:00:00Z".into();
        record.last_active_at = record.created_at.clone();
    }
    prior.persist_with_storage(&storage).unwrap();
    drop(prior);

    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let launch = ConversationLaunch::default();
    let mut cx = Context::from_waker(Waker::noop());
    let mut turn = std::pin::pin!(send(
        &manager, &transport, &storage, &target, PROMPT, &launch, None
    ));
    assert!(turn.as_mut().poll(&mut cx).is_pending());
    let mut other_turn = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        &other,
        "Independent prompt",
        &launch,
        None
    ));
    assert!(other_turn.as_mut().poll(&mut cx).is_pending());

    let mut deltas = Vec::new();
    {
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), 2);
        let resumed = &connections[0];
        assert_eq!(resumed.resumed.as_deref(), Some(NATIVE_ID));
        assert_eq!(resumed.receive()["message"]["content"][0]["text"], PROMPT);
        let session = &resumed.session;
        assert!(session.snapshot().cli_session_id.is_none());
        for reply in [
            json!({"type": "rate_limit_event", "rate_limit_info": {
                "status": "rejected", "rateLimitType": "seven_day"
            }}),
            json!({"type": "result", "subtype": "error_during_execution",
                "is_error": true, "result": "Fixture resume rejected"}),
        ] {
            let parsed = session.adapter.parse_line(
                &mut session.adapter_state.lock().unwrap(),
                &reply.to_string(),
            );
            dispatch_parsed_turn(
                parsed,
                |_, event| panic!("unexpected permission: {event:?}"),
                |event| match session.match_conversation_event(&event, None) {
                    ConversationEventMapping::Error(message) => session
                        .finish_conversation_error_through(
                            Some(&storage),
                            &message,
                            StopCause::ProviderError,
                            |payload| deltas.push(payload),
                        ),
                    ConversationEventMapping::Ignore => {}
                    event => panic!("unexpected conversation event: {event:?}"),
                },
                |line| panic!("unexpected protocol response: {line}"),
            );
        }
        // The process waiter can also report the exit after the CLI error.
        session.finish_conversation_error_through(
            Some(&storage),
            "Fixture process exited",
            StopCause::Exited,
            |payload| deltas.push(payload),
        );
        assert_no_more_input(resumed);
        assert!(other_turn.as_mut().poll(&mut cx).is_pending());
        connections[1].complete(
            AgentKind::Claude,
            "other-native-id",
            0,
            "Independent prompt",
        );
    }
    assert!(matches!(
        other_turn.as_mut().poll(&mut cx),
        Poll::Ready(Ok(_))
    ));
    assert!(
        matches!(turn.as_mut().poll(&mut cx), Poll::Ready(Err(ConversationSendError::Other(error))) if error.contains("Fixture resume rejected"))
    );
    assert_eq!(
        deltas
            .iter()
            .filter(|delta| delta["nativeContextReset"] == true)
            .collect::<Vec<_>>(),
        vec![&json!({"conversationId": &target, "kind": "delta", "nativeContextReset": true})],
    );
    let stopped = deltas
        .iter()
        .find(|delta| delta["kind"] == "error")
        .unwrap();
    assert_eq!(stopped["conversationId"], target.as_str());
    assert_eq!(stopped["turnStop"]["reason"], "error");
    assert!(stopped["turnStop"].get("window").is_none());

    // Prove that the backend rejects an automatic replay, even if requested.
    let automatic = ConversationLaunch {
        account_id: Some("other-fixture-account".into()),
        automatic_continuation: true,
        fresh_session: true,
        ..ConversationLaunch::default()
    };
    let mut replay = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        &target,
        PROMPT,
        &automatic,
        Some("claude_session")
    ));
    assert!(
        matches!(replay.as_mut().poll(&mut cx), Poll::Ready(Err(ConversationSendError::Other(error))) if error.contains("not eligible for automatic continuation"))
    );
    {
        let connections = transport.connections.lock().unwrap();
        assert_eq!(
            connections.len(),
            2,
            "no replacement CLI before manual Retry"
        );
        for connection in connections.iter() {
            assert_no_more_input(connection);
        }
    }

    // Retry reads the saved user message and keeps the existing Claude route.
    let (prompt, _) = chat::begin_agent_regenerate(&storage, &manager, &target).unwrap();
    assert_eq!(prompt.id, saved_prompt.id);
    let summary = storage.conversation_summary(&target).unwrap();
    assert_eq!(summary.agent_backend.as_deref(), Some("claude_session"));
    assert_eq!(summary.agent_session_model.as_deref(), Some(MODEL));
    let mut retry = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        &target,
        &prompt.content,
        &launch,
        None
    ));
    assert!(retry.as_mut().poll(&mut cx).is_pending());
    {
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), 3, "Retry must replace the rejected CLI");
        assert_eq!(connections[2].resumed, None);
        assert_no_more_input(&connections[0]);
        connections[1].empty();
        connections[2].complete(AgentKind::Claude, "fresh-native-id", 0, PROMPT);
    }
    assert!(matches!(retry.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
}
