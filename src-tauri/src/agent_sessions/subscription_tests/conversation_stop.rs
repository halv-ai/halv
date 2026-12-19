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
fn stop_without_a_turn_does_nothing() {
    let manager = AgentSessionManager::default();
    chat::chat_cancel_inner(&chat::ChatManager::default(), &manager, "idle", None);
    assert!(manager.sessions.lock().unwrap().is_empty());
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
    manager.stop_conversation_message(&conversation);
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
