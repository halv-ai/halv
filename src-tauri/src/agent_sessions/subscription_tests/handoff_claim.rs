use super::*;

pub(super) const SOURCE_PROMPT: &str = "Review the fixture README";
pub(super) const SOURCE_ERROR: &str = "Claude Code turn failed: You've hit your weekly limit";
pub(super) const HANDOFF_PROMPT: &str = "Approved handoff preview";
pub(super) const REPLY: &str = "Destination reply";
pub(super) const NATIVE_ID: &str = "4b0f3a52-8d55-4f0c-9d1e-0d3c6a5b2e11";

/// A conversation that stopped on the source account, with the source route
/// and its error reply, and the exited source session with its typed stop.
pub(super) fn stopped_source(manager: &AgentSessionManager) -> (Storage, String) {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, SOURCE_PROMPT, "sonnet", None)
        .unwrap();
    storage
        .set_conversation_agent_backend(&conversation, Some("claude_session"), Some("sonnet"))
        .unwrap();
    for (role, content, error) in [
        ("user", SOURCE_PROMPT, false),
        ("assistant", SOURCE_ERROR, true),
    ] {
        storage
            .insert_message(NewMessage {
                conversation_id: &conversation,
                role,
                content,
                model: Some("sonnet"),
                input_tokens: None,
                output_tokens: None,
                error,
                mentions: None,
            })
            .unwrap();
        // Rows are ordered by (created_at, id). Keep the times distinct.
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    let source = tests::gui_session_for_stop_tests(
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        Some("source"),
    );
    source.tag_conversation(&conversation, "Fixture", "sonnet");
    source.set_status("exited");
    source.record.lock().unwrap().created_at = "2026-12-02T12:00:00Z".to_string();
    // A unique ID, so that two conversations can each have a source.
    source.record.lock().unwrap().id = new_uuid_v4();
    let source_id = source.snapshot().id;
    *source.stopped_turn.lock().unwrap() = Some(turn_stop::TurnStop {
        reason: turn_stop::TurnStopReason::UsageLimit,
        window: None,
        resets_at: None,
        progress: turn_stop::TurnProgress::None,
        agent_kind: AgentKind::Claude,
        lane_kind: SessionLaneKind::ClaudeSubscription,
        account_id: Some("source".to_string()),
        agent_session_id: source_id.clone(),
        turn_id: Some("source-turn".to_string()),
    });
    manager.sessions.lock().unwrap().insert(source_id, source);
    (storage, conversation)
}

pub(super) fn automatic_launch() -> ConversationLaunch {
    ConversationLaunch {
        account_id: Some("destination".to_string()),
        fresh_session: true,
        automatic_continuation: true,
        ..ConversationLaunch::default()
    }
}

pub(super) fn stored(storage: &Storage, conversation: &str) -> Vec<(String, String, bool)> {
    storage
        .get_messages(conversation)
        .unwrap()
        .into_iter()
        .map(|message| (message.role, message.content, message.error))
        .collect()
}

pub(super) fn route(
    storage: &Storage,
    conversation: &str,
) -> (Option<String>, Option<String>, bool) {
    let summary = storage.conversation_summary(conversation).unwrap();
    (
        summary.agent_backend,
        summary.subscription_account_id,
        summary.subscription_read_only,
    )
}

/// Every turn that reaches the manager while the handoff holds the
/// conversation. Each one must stop before it ends, opens or writes to a session.
type CompetingTurn = (
    AgentKind,
    SessionLane,
    &'static str,
    ConversationLaunch,
    Option<&'static str>,
);

fn competing_turns() -> Vec<CompetingTurn> {
    vec![
        // Retry or Send after a reload: the stored source route, no pin.
        (
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            "sonnet",
            ConversationLaunch::default(),
            None,
        ),
        // The same with the source account chosen.
        (
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            "sonnet",
            ConversationLaunch {
                account_id: Some("source".to_string()),
                ..ConversationLaunch::default()
            },
            None,
        ),
        // An explicit change of provider.
        (
            AgentKind::Codex,
            SessionLane::CodexChatGpt { proxied: true },
            "gpt-5.6-sol",
            ConversationLaunch::default(),
            None,
        ),
        // A second handoff.
        (
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            "sonnet",
            ConversationLaunch {
                account_id: Some("other".to_string()),
                fresh_session: true,
                subscription_only: true,
                ..ConversationLaunch::default()
            },
            Some("claude_session"),
        ),
    ]
}

#[allow(clippy::too_many_arguments)]
pub(super) fn send<'a>(
    manager: &'a AgentSessionManager,
    transport: &'a FakeTransport,
    storage: &'a Storage,
    kind: AgentKind,
    lane: SessionLane,
    conversation: &'a str,
    model: &'a str,
    text: &'a str,
    launch: &'a ConversationLaunch,
    handoff_backend: Option<&'static str>,
) -> impl Future<Output = Result<ConversationAgentTurnResult, ConversationSendError>> + 'a {
    manager.send_conversation_message_through(
        ConversationTransport::InMemory(transport),
        storage,
        kind,
        lane,
        conversation,
        "Fixture",
        model,
        None,
        ".",
        None,
        "read_only",
        PonytailMode::default(),
        text,
        launch,
        handoff_backend.is_some(),
        handoff_backend,
    )
}

fn assert_held(
    manager: &AgentSessionManager,
    transport: &FakeTransport,
    storage: &Storage,
    conversation: &str,
    destination: &Arc<ManagedAgentSession>,
    messages: &[(String, String, bool)],
    stored_route: &(Option<String>, Option<String>, bool),
) {
    let mut cx = Context::from_waker(Waker::noop());
    // What a reloaded webview reads to restore the running state.
    assert_eq!(
        manager
            .pending_handoff(conversation)
            .map(|pending| pending.text)
            .as_deref(),
        Some(HANDOFF_PROMPT)
    );
    // chat_regenerate and storage_truncate_from: before any deletion.
    assert_eq!(
        chat::begin_agent_regenerate(storage, manager, conversation).unwrap_err(),
        HANDOFF_IN_PROGRESS
    );
    assert_eq!(
        manager.ensure_no_active_handoff(conversation).unwrap_err(),
        HANDOFF_IN_PROGRESS
    );
    for (kind, lane, model, launch, backend) in competing_turns() {
        let mut competing = std::pin::pin!(send(
            manager,
            transport,
            storage,
            kind,
            lane,
            conversation,
            model,
            "Check the fixture notes",
            &launch,
            backend,
        ));
        assert!(
            matches!(
                competing.as_mut().poll(&mut cx),
                Poll::Ready(Err(ConversationSendError::Other(ref error))) if error == HANDOFF_IN_PROGRESS
            ),
            "{kind:?} {launch:?} was not rejected"
        );
    }
    let connections = transport.connections.lock().unwrap();
    assert_eq!(connections.len(), 1, "a competing turn opened a session");
    connections[0].empty();
    assert!(Arc::ptr_eq(&connections[0].session, destination));
    assert!(gui_conversation_session_is_live(&destination.snapshot()));
    assert_eq!(stored(storage, conversation), messages);
    assert_eq!(&route(storage, conversation), stored_route);
}

#[test]
fn a_running_handoff_holds_its_conversation_until_the_reply_commits() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let mut handoff = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        &conversation,
        "sonnet",
        HANDOFF_PROMPT,
        &launch,
        Some("claude_session"),
    ));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    // The destination received the prompt and paused before its first output.
    let destination = {
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), 1);
        let request = connections[0].receive();
        assert_eq!(request["message"]["content"][0]["text"], HANDOFF_PROMPT);
        connections[0].empty();
        connections[0].session.clone()
    };
    let before = stored(&storage, &conversation);
    let source_route = (Some("claude_session".to_string()), None, false);
    assert_eq!(
        before,
        vec![
            ("user".to_string(), SOURCE_PROMPT.to_string(), false),
            ("assistant".to_string(), SOURCE_ERROR.to_string(), true),
        ]
    );
    assert_eq!(route(&storage, &conversation), source_route);
    assert_held(
        &manager,
        &transport,
        &storage,
        &conversation,
        &destination,
        &before,
        &source_route,
    );

    // The commit window. The bridge leaves the session first, so the claim,
    // not the bridge, must hold the conversation on both sides of the write.
    destination.set_cli_session_id(NATIVE_ID);
    let mut turn = destination
        .conversation_turn
        .lock()
        .unwrap()
        .take()
        .unwrap();
    turn.assistant_message = REPLY.to_string();
    assert_held(
        &manager,
        &transport,
        &storage,
        &conversation,
        &destination,
        &before,
        &source_route,
    );
    destination
        .persist_conversation_reply(
            &storage,
            &turn,
            REPLY,
            Some(&TurnUsage::default()),
            None,
            |_| {},
        )
        .unwrap()
        .unwrap();
    let committed = vec![
        before[0].clone(),
        before[1].clone(),
        ("user".to_string(), HANDOFF_PROMPT.to_string(), false),
        ("assistant".to_string(), REPLY.to_string(), false),
    ];
    let pinned = (
        Some("claude_session".to_string()),
        Some("destination".to_string()),
        true,
    );
    assert_eq!(route(&storage, &conversation), pinned);
    assert_held(
        &manager,
        &transport,
        &storage,
        &conversation,
        &destination,
        &committed,
        &pinned,
    );
    turn.completion
        .take()
        .unwrap()
        .send(Ok(ConversationAgentTurnResult {
            assistant_message: REPLY.to_string(),
            usage: TurnUsage::default(),
            prompt_not_delivered: false,
        }))
        .unwrap();
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));

    // The turn returned: the claim is gone, and one prompt and one reply exist.
    assert_eq!(manager.pending_handoff(&conversation), None);
    manager.ensure_no_active_handoff(&conversation).unwrap();
    let messages = stored(&storage, &conversation);
    assert_eq!(messages, committed);
    assert_eq!(
        messages
            .iter()
            .filter(|(_, text, _)| text == HANDOFF_PROMPT)
            .count(),
        1
    );
    assert_eq!(
        messages.iter().filter(|(_, text, _)| text == REPLY).count(),
        1
    );

    // An ordinary Retry now follows the pin: same account, subscription only,
    // read-only, and the same verified destination session.
    let summary = storage.conversation_summary(&conversation).unwrap();
    let mut retry = ConversationLaunch::default();
    assert!(chat::apply_subscription_pin(&summary, None, &mut retry).unwrap());
    assert_eq!(retry.account_id.as_deref(), Some("destination"));
    assert!(retry.subscription_only);
    let (retried, _) = chat::begin_agent_regenerate(&storage, &manager, &conversation).unwrap();
    assert_eq!(retried.content, HANDOFF_PROMPT);
    assert_eq!(stored(&storage, &conversation), committed[..3].to_vec());
    let mut retry_send = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        &conversation,
        "sonnet",
        HANDOFF_PROMPT,
        &retry,
        None,
    ));
    assert!(matches!(retry_send.as_mut().poll(&mut cx), Poll::Pending));
    {
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), 1, "Retry did not reuse the destination");
        connections[0].complete(AgentKind::Claude, NATIVE_ID, 1, HANDOFF_PROMPT);
    }
    assert!(matches!(
        retry_send.as_mut().poll(&mut cx),
        Poll::Ready(Ok(_))
    ));
}

#[test]
fn a_handoff_releases_its_conversation_after_an_error_or_a_drop() {
    for ending in ["error", "drop"] {
        let manager = AgentSessionManager::default();
        let transport = FakeTransport::default();
        let (storage, conversation) = stopped_source(&manager);
        let mut cx = Context::from_waker(Waker::noop());
        let launch = automatic_launch();
        {
            let mut handoff = std::pin::pin!(send(
                &manager,
                &transport,
                &storage,
                AgentKind::Claude,
                SessionLane::ClaudeSubscription,
                &conversation,
                "sonnet",
                HANDOFF_PROMPT,
                &launch,
                Some("claude_session"),
            ));
            assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
            assert_eq!(
                manager.ensure_no_active_handoff(&conversation).unwrap_err(),
                HANDOFF_IN_PROGRESS
            );
            if ending == "error" {
                transport.connections.lock().unwrap()[0]
                    .session
                    .cancel_conversation_turn("Destination failed");
                assert!(matches!(
                    handoff.as_mut().poll(&mut cx),
                    Poll::Ready(Err(ConversationSendError::Other(ref error))) if error == "Destination failed"
                ));
            }
        }
        assert_eq!(manager.pending_handoff(&conversation), None, "{ending}");
        manager.ensure_no_active_handoff(&conversation).unwrap();
        // The source error stays for Retry.
        chat::begin_agent_regenerate(&storage, &manager, &conversation).unwrap();
        assert_eq!(
            stored(&storage, &conversation),
            vec![("user".to_string(), SOURCE_PROMPT.to_string(), false)]
        );
    }
}

#[test]
fn handoff_claims_are_exclusive_per_conversation() {
    let manager = AgentSessionManager::default();
    let first = manager
        .claim_handoff("conversation", "first", None)
        .unwrap();
    let pending = manager.pending_handoff("conversation").unwrap();
    assert_eq!(
        serde_json::to_value(&pending).unwrap(),
        json!({"attemptId": pending.attempt_id.to_string(), "requestId": null, "text": "first"})
    );
    assert_eq!(
        manager
            .claim_handoff("conversation", "second", None)
            .err()
            .as_deref(),
        Some(HANDOFF_IN_PROGRESS)
    );
    let other = manager.claim_handoff("other", "other", None).unwrap();
    drop(first);
    let second = manager
        .claim_handoff("conversation", "second", None)
        .unwrap();
    assert_eq!(
        manager
            .pending_handoff("conversation")
            .map(|pending| pending.text)
            .as_deref(),
        Some("second")
    );
    drop(other);
    assert_eq!(
        manager
            .pending_handoff("conversation")
            .map(|pending| pending.text)
            .as_deref(),
        Some("second")
    );
    drop(second);
    manager.ensure_no_active_handoff("conversation").unwrap();
}

#[test]
fn a_handoff_request_id_requires_a_fresh_session() {
    let mut launch = ConversationLaunch {
        handoff_request_id: Some(Uuid::from_u128(1)),
        ..ConversationLaunch::default()
    };
    assert!(launch.validate_request(true).is_err());
    launch.fresh_session = true;
    assert!(launch.validate_request(true).is_ok());
}

#[test]
fn late_stop_cannot_cancel_a_replacement_with_the_same_prompt_and_request_id() {
    let manager = AgentSessionManager::default();
    let chat = chat::ChatManager::new();
    let conversation = "conversation";
    let request_id = Uuid::from_u128(1);
    let first = manager
        .claim_handoff(conversation, HANDOFF_PROMPT, Some(request_id))
        .unwrap();
    let a = manager.pending_handoff(conversation).unwrap();
    assert_eq!(
        serde_json::to_value(&a).unwrap(),
        json!({"attemptId": a.attempt_id.to_string(), "requestId": request_id.to_string(), "text": HANDOFF_PROMPT})
    );
    assert_ne!(a.attempt_id, request_id);
    drop(first);
    assert!(manager.pending_handoff(conversation).is_none());

    let second = manager
        .claim_handoff(conversation, HANDOFF_PROMPT, Some(request_id))
        .unwrap();
    let b = manager.pending_handoff(conversation).unwrap();
    assert_eq!(b.request_id, a.request_id);
    assert_eq!(b.text, a.text);
    assert_ne!(b.attempt_id, a.attempt_id);

    chat::chat_cancel_inner(&chat, &manager, conversation, Some(a.attempt_id), None);
    assert!(
        !second.cancel_requested(),
        "late Stop reached the replacement"
    );
    chat::chat_cancel_inner(&chat, &manager, conversation, Some(request_id), None);
    assert!(
        !second.cancel_requested(),
        "request ID acted as a Stop target"
    );
    chat::chat_cancel_inner(&chat, &manager, conversation, None, None);
    assert!(
        !second.cancel_requested(),
        "ordinary Stop reached the handoff"
    );
    assert_eq!(manager.pending_handoff(conversation).unwrap(), b);

    chat::chat_cancel_inner(&chat, &manager, conversation, Some(b.attempt_id), None);
    assert!(
        second.cancel_requested(),
        "matched Stop did not reach the handoff"
    );
}
