use super::*;

#[test]
fn automatic_candidate_rejections_keep_the_source_for_the_next_native_launch() {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "Prompt", "sonnet", None)
        .unwrap();
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    *transport.claude_token.lock().unwrap() = None;
    let source = tests::gui_session_for_stop_tests(
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        Some("source"),
    );
    source.tag_conversation(&conversation, "Fixture", "sonnet");
    source.set_status("exited");
    source.record.lock().unwrap().created_at = "2026-12-02T12:00:00Z".to_string();
    let source_id = source.snapshot().id;
    let source_stop = turn_stop::TurnStop {
        reason: turn_stop::TurnStopReason::UsageLimit,
        window: None,
        resets_at: None,
        progress: turn_stop::TurnProgress::PartialText,
        agent_kind: AgentKind::Claude,
        lane_kind: SessionLaneKind::ClaudeSubscription,
        account_id: Some("source".to_string()),
        agent_session_id: source_id.clone(),
        turn_id: Some("source-turn".to_string()),
    };
    *source.stopped_turn.lock().unwrap() = Some(source_stop.clone());
    manager
        .sessions
        .lock()
        .unwrap()
        .insert(source_id, source.clone());
    let mut cx = Context::from_waker(Waker::noop());
    let prompt = "Approved handoff preview";
    for (index, (kind, lane, model, account, backend)) in [
        (
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            "sonnet",
            "expired",
            "claude_session",
        ),
        (
            AgentKind::Codex,
            SessionLane::CodexChatGpt { proxied: true },
            "gpt-5.6-sol",
            "credits",
            "codex_session",
        ),
        (
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            "sonnet",
            "eligible",
            "claude_session",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        if index == 2 {
            *transport.claude_token.lock().unwrap() = Some("fixture-token");
        }
        let launch = ConversationLaunch {
            account_id: Some(account.to_string()),
            fresh_session: true,
            automatic_continuation: true,
            ..ConversationLaunch::default()
        };
        let mut send = std::pin::pin!(manager.send_conversation_message_through(
            ConversationTransport::InMemory(&transport),
            &storage,
            kind,
            lane,
            &conversation,
            "Fixture",
            model,
            None,
            ".",
            None,
            "read_only",
            PonytailMode::default(),
            prompt,
            &launch,
            true,
            Some(backend),
        ));
        let first_poll = send.as_mut().poll(&mut cx);
        let connections = transport.connections.lock().unwrap();
        match index {
            0 => {
                assert!(matches!(
                    first_poll,
                    Poll::Ready(Err(ConversationSendError::PreSubmitRejected(_)))
                ));
                assert!(connections.is_empty());
                assert_eq!(
                    source.stopped_turn.lock().unwrap().as_ref(),
                    Some(&source_stop)
                );
            }
            1 => {
                assert!(matches!(first_poll, Poll::Pending));
                assert_eq!(connections.len(), 1);
                let candidate = &connections[0];
                candidate.codex_startup(model, "codex-rejected", false, true);
                candidate.empty();
                assert!(matches!(
                    send.as_mut().poll(&mut cx),
                    Poll::Ready(Err(ConversationSendError::PreSubmitRejected(_)))
                ));
                assert_eq!(
                    candidate.session.stopped_turn.lock().unwrap().as_ref(),
                    Some(&source_stop)
                );
            }
            _ => {
                assert!(matches!(first_poll, Poll::Pending));
                assert_eq!(connections.len(), 2);
                let candidate = &connections[1];
                candidate.complete(kind, "132917ae-0a4c-4e37-807b-8182ba56335f", index, prompt);
                assert!(matches!(send.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
                assert!(connections[0]
                    .session
                    .stopped_turn
                    .lock()
                    .unwrap()
                    .is_none());
            }
        }
    }
}
