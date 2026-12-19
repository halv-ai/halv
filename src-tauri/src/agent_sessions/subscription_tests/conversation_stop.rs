use super::handoff_claim::{send, stored, NATIVE_ID};
use super::*;

fn fixture(model: &str) -> (Storage, String) {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "Prompt", model, None)
        .unwrap();
    (storage, conversation)
}

#[test]
fn stop_before_send_or_during_startup_ends_claude_and_codex_without_a_prompt() {
    for kind in [AgentKind::Claude, AgentKind::Codex] {
        for before_send in [true, false] {
            let manager = AgentSessionManager::default();
            let transport = FakeTransport::default();
            let (model, lane, launch) = if kind == AgentKind::Claude {
                (
                    "sonnet",
                    SessionLane::ClaudeSubscription,
                    ConversationLaunch::default(),
                )
            } else {
                (
                    "gpt-5.6-sol",
                    SessionLane::CodexChatGpt { proxied: true },
                    ConversationLaunch {
                        account_id: Some("pinned-account".into()),
                        subscription_only: true,
                        fresh_session: true,
                        ..Default::default()
                    },
                )
            };
            let (storage, conversation) = fixture(model);
            storage
                .insert_message(NewMessage {
                    conversation_id: &conversation,
                    role: "user",
                    content: "Prompt",
                    model: Some(model),
                    input_tokens: None,
                    output_tokens: None,
                    error: false,
                    mentions: None,
                })
                .unwrap();
            let startup = manager.conversation_startup.try_lock().unwrap();
            let mut cx = Context::from_waker(Waker::noop());
            let mut turn = std::pin::pin!(send(
                &manager,
                &transport,
                &storage,
                kind,
                lane.clone(),
                &conversation,
                model,
                "Prompt",
                &launch,
                None
            ));
            if !before_send {
                assert!(turn.as_mut().poll(&mut cx).is_pending());
            }
            chat::chat_cancel_inner(&chat::ChatManager::default(), &manager, &conversation, None);
            let Poll::Ready(Ok(reply)) = turn.as_mut().poll(&mut cx) else {
                panic!("Stop waited for startup or returned an error")
            };
            assert!(reply.assistant_message.is_empty());
            assert_eq!(
                stored(&storage, &conversation),
                vec![("user".into(), "Prompt".into(), false)]
            );
            assert_eq!(
                *transport.events.lock().unwrap(),
                vec![json!({"conversationId": conversation, "kind":"done"})]
            );
            drop(startup);
            assert!(transport.connections.lock().unwrap().is_empty());

            let mut next = std::pin::pin!(send(
                &manager,
                &transport,
                &storage,
                kind,
                lane,
                &conversation,
                model,
                "Next",
                &launch,
                None
            ));
            assert!(next.as_mut().poll(&mut cx).is_pending());
            let connections = transport.connections.lock().unwrap();
            let cli = &connections[0];
            if kind == AgentKind::Claude {
                assert_eq!(cli.receive()["message"]["content"][0]["text"], "Next");
            } else {
                cli.codex_startup(model, NATIVE_ID, false, false);
                let request = cli.receive();
                assert_eq!(request["method"], "turn/start");
                assert_eq!(request["params"]["input"][0]["text"], "Next");
            }
            cli.empty();
        }
    }
}

#[test]
fn expired_idle_stop_does_not_cancel_a_later_send() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = fixture("sonnet");
    chat::chat_cancel_inner(&chat::ChatManager::default(), &manager, &conversation, None);
    *manager
        .conversation_stops
        .lock()
        .unwrap()
        .pending
        .get_mut(&conversation)
        .unwrap() -= EARLY_STOP_WINDOW;
    let launch = ConversationLaunch::default();
    let mut turn = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        &conversation,
        "sonnet",
        "Later",
        &launch,
        None
    ));
    assert!(turn
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
        .is_pending());
    assert_eq!(
        transport.connections.lock().unwrap()[0].receive()["message"]["content"][0]["text"],
        "Later"
    );
}

#[test]
fn claude_stop_keeps_only_the_partial_reply_on_error_success_or_timeout() {
    for outcome in ["error_during_execution", "success", "timeout"] {
        let manager = AgentSessionManager::default();
        let chat = chat::ChatManager::default();
        let transport = FakeTransport::default();
        let (storage, conversation) = fixture("sonnet");
        let launch = ConversationLaunch::default();
        let mut cx = Context::from_waker(Waker::noop());
        let mut turn = std::pin::pin!(send(
            &manager,
            &transport,
            &storage,
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            &conversation,
            "sonnet",
            "Prompt",
            &launch,
            None
        ));
        let first = turn.as_mut().poll(&mut cx);
        assert!(first.is_pending(), "{first:?}");
        let connections = transport.connections.lock().unwrap();
        let cli = &connections[0];
        assert_eq!(cli.receive()["message"]["content"][0]["text"], "Prompt");
        cli.reply(json!({"type": "system", "subtype": "init", "session_id": NATIVE_ID}));
        let delta = |text: &str| {
            cli.reply(json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":text}]}}))
        };
        delta("Partial");
        chat::chat_cancel_inner(&chat, &manager, "other", None);
        cli.empty();
        for _ in 0..2 {
            chat::chat_cancel_inner(&chat, &manager, &conversation, None);
        }
        assert_eq!(
            cli.receive(),
            json!({"type":"control_request","request_id":"halv-interrupt","request":{"subtype":"interrupt"}})
        );
        cli.empty();
        assert!(turn.as_mut().poll(&mut cx).is_pending());
        delta(" too late");
        let result = json!({"type":"result","subtype":outcome,"is_error":outcome != "success",
            "result":"Request interrupted by user","session_id":NATIVE_ID});
        if outcome == "timeout" {
            transport.cancel_grace.notify_one();
        } else {
            cli.reply(json!({"type":"control_response","response":{"subtype":"success","request_id":"halv-interrupt"}}));
            assert!(turn.as_mut().poll(&mut cx).is_pending());
            cli.reply(result.clone());
        }
        let Poll::Ready(Ok(reply)) = turn.as_mut().poll(&mut cx) else {
            panic!("Stop did not finish normally: {outcome}")
        };
        assert_eq!(reply.assistant_message, "Partial");
        assert!(!cli.session.has_active_conversation_turn(&conversation));
        assert!(cli.session.stopped_turn.lock().unwrap().is_none());
        chat::chat_cancel_inner(&chat, &manager, &conversation, None);
        if outcome == "timeout" {
            assert!(cli.session.writer.lock().unwrap().is_none());
            delta("late");
            cli.reply(result);
        } else {
            cli.empty();
        }
        assert_eq!(
            stored(&storage, &conversation),
            vec![("assistant".into(), "Partial".into(), false)]
        );
        assert_eq!(
            *transport.events.lock().unwrap(),
            vec![json!({"conversationId": conversation, "kind": "done"})]
        );
    }
}

#[test]
fn codex_stop_interrupts_the_active_turn_and_keeps_its_text() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let model = "gpt-5.6-sol";
    let (storage, conversation) = fixture(model);
    let launch = ConversationLaunch {
        account_id: Some("pinned-account".into()),
        subscription_only: true,
        fresh_session: true,
        ..Default::default()
    };
    let mut cx = Context::from_waker(Waker::noop());
    let mut turn = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        AgentKind::Codex,
        SessionLane::CodexChatGpt { proxied: true },
        &conversation,
        model,
        "Prompt",
        &launch,
        None
    ));
    let first = turn.as_mut().poll(&mut cx);
    assert!(first.is_pending(), "{first:?}");
    let connections = transport.connections.lock().unwrap();
    let cli = &connections[0];
    cli.codex_startup(model, NATIVE_ID, false, false);
    let start = cli.receive();
    assert_eq!(start["method"], "turn/start");
    cli.reply(json!({"id":start["id"],"result":{"turn":{"id":"turn-7"}}}));
    cli.reply(json!({"method":"item/agentMessage/delta","params":{"threadId":NATIVE_ID,"turnId":"turn-7","itemId":"item-1","delta":"Partial"}}));
    chat::chat_cancel_inner(&chat::ChatManager::default(), &manager, &conversation, None);
    let interrupt = cli.receive();
    assert_eq!(interrupt["method"], "turn/interrupt");
    assert_eq!(
        interrupt["params"],
        json!({"threadId":NATIVE_ID, "turnId":"turn-7"})
    );
    cli.reply(json!({"id":interrupt["id"],"result":{}}));
    cli.reply(json!({"method":"turn/completed","params":{"threadId":NATIVE_ID,"turn":{"id":"turn-7","status":"interrupted"}}}));
    assert!(matches!(turn.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
    assert_eq!(
        stored(&storage, &conversation),
        vec![("assistant".into(), "Partial".into(), false)]
    );
    cli.empty();
}

/// A Stop that lands before the prompt reaches the CLI ends the send at once,
/// with no interrupt, no grace period and no reply. The prompt is never written.
fn assert_stopped_without_reply(
    turn: Poll<TurnOutcome>,
    storage: &Storage,
    conversation: &str,
    transport: &FakeTransport,
) {
    let Poll::Ready(Ok(reply)) = turn else {
        panic!("Stop before the prompt waited for the CLI: {turn:?}")
    };
    assert_eq!(reply.assistant_message, "");
    assert!(stored(storage, conversation).is_empty());
    assert_eq!(
        *transport.events.lock().unwrap(),
        vec![json!({"conversationId": conversation, "kind": "done"})]
    );
}

#[test]
fn claude_stop_before_the_prompt_is_written_ends_at_once() {
    let manager = AgentSessionManager::default();
    let chat = chat::ChatManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = fixture("sonnet");
    let sidecar = crate::sidecar::SidecarManager::new(0);
    let busy = sidecar.hold_operations();
    *transport.savings.lock().unwrap() = Some(sidecar.clone());
    let launch = ConversationLaunch::default();
    let mut cx = Context::from_waker(Waker::noop());
    let mut turn = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        &conversation,
        "sonnet",
        "Prompt",
        &launch,
        None
    ));
    let first = turn.as_mut().poll(&mut cx);
    assert!(first.is_pending(), "{first:?}");
    let connections = transport.connections.lock().unwrap();
    let cli = &connections[0];
    cli.empty();
    chat::chat_cancel_inner(&chat, &manager, &conversation, None);
    assert_stopped_without_reply(
        turn.as_mut().poll(&mut cx),
        &storage,
        &conversation,
        &transport,
    );
    drop(busy);
    cli.empty();
    assert!(!cli.session.has_active_conversation_turn(&conversation));
    // Nothing reached the CLI, so the session stays open for the next prompt.
    assert!(cli.session.writer.lock().unwrap().is_some());
    assert!(!cli.session.closing.load(Ordering::SeqCst));
}

#[test]
fn codex_stop_before_startup_ends_at_once_and_drops_the_queued_prompt() {
    let manager = AgentSessionManager::default();
    let chat = chat::ChatManager::default();
    let transport = FakeTransport::default();
    let model = "gpt-5.6-sol";
    let (storage, conversation) = fixture(model);
    let launch = ConversationLaunch {
        account_id: Some("pinned-account".into()),
        subscription_only: true,
        fresh_session: true,
        ..Default::default()
    };
    let mut cx = Context::from_waker(Waker::noop());
    let mut turn = std::pin::pin!(send(
        &manager,
        &transport,
        &storage,
        AgentKind::Codex,
        SessionLane::CodexChatGpt { proxied: true },
        &conversation,
        model,
        "Prompt",
        &launch,
        None
    ));
    let first = turn.as_mut().poll(&mut cx);
    assert!(first.is_pending(), "{first:?}");
    let connections = transport.connections.lock().unwrap();
    let cli = &connections[0];
    // The prompt waits in the startup queue: Codex has no thread yet.
    chat::chat_cancel_inner(&chat, &manager, &conversation, None);
    assert_stopped_without_reply(
        turn.as_mut().poll(&mut cx),
        &storage,
        &conversation,
        &transport,
    );
    assert!(!cli.session.has_active_conversation_turn(&conversation));
    // The session closed with the prompt still queued. A startup that ends
    // later must not hand it to Codex.
    assert!(cli.session.writer.lock().unwrap().is_none());
    let requests: Vec<Value> = cli
        .wire
        .try_iter()
        .map(|line| serde_json::from_str(&line).unwrap())
        .collect();
    let methods: Vec<&str> = requests
        .iter()
        .map(|request| request["method"].as_str().unwrap())
        .collect();
    assert_eq!(
        methods,
        [
            "initialize",
            "initialized",
            "account/read",
            "account/rateLimits/read",
            "thread/start"
        ]
    );
    cli.reply(json!({"id": requests[4]["id"], "result": {
        "thread": {"id": NATIVE_ID, "modelProvider": "openai"}, "model": model
    }}));
    cli.reply(json!({"id": requests[2]["id"], "result": {
        "requiresOpenaiAuth": true, "account": {"type": "chatgpt", "planType": "plus"}
    }}));
    cli.reply(
        json!({"id": requests[3]["id"], "result": {"rateLimits": {"credits": {
            "hasCredits": false, "unlimited": false, "balance": null
        }}}}),
    );
    assert_eq!(
        cli.session.protocol_session_id().as_deref(),
        Some(NATIVE_ID)
    );
    assert_eq!(
        cli.wire.try_recv(),
        Err(mpsc::TryRecvError::Disconnected),
        "the stopped prompt reached Codex"
    );
}
