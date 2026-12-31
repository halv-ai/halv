//! A send reads the native ID, then the agent finishes its initialization,
//! then the send encodes its prompt. The gate of the fixture forces that order.

use super::handoff_claim::{automatic_launch, send, stopped_source, HANDOFF_PROMPT};
use super::*;

const MODEL: &str = "gpt-5.6-sol";
const LANE: SessionLane = SessionLane::CodexChatGpt { proxied: false };

fn gated_transport() -> (FakeTransport, Arc<tokio::sync::Notify>) {
    let gate = Arc::new(tokio::sync::Notify::new());
    let transport = FakeTransport {
        before_turn_encode: Some(gate.clone()),
        ..FakeTransport::default()
    };
    (transport, gate)
}

fn open(
    manager: &AgentSessionManager,
    transport: &FakeTransport,
    kind: AgentKind,
    lane: SessionLane,
) -> Arc<ManagedAgentSession> {
    transport
        .open(
            manager,
            kind,
            lane,
            MODEL,
            DEFAULT_PERMISSION_MODE,
            PonytailMode::default(),
            &ConversationLaunch::default(),
            None,
            None,
        )
        .unwrap()
}

/// Sends `text` in one turn whose encode waits until Codex has its thread.
#[allow(clippy::too_many_arguments)]
fn turn_that_races_the_init(
    manager: &AgentSessionManager,
    transport: &FakeTransport,
    gate: &tokio::sync::Notify,
    storage: &Storage,
    conversation: &str,
    text: &str,
    launch: &ConversationLaunch,
    handoff: Option<&'static str>,
    thread: &str,
    resumed: bool,
) {
    let mut cx = Context::from_waker(Waker::noop());
    let mut turn = std::pin::pin!(send(
        manager,
        transport,
        storage,
        AgentKind::Codex,
        LANE,
        conversation,
        MODEL,
        text,
        launch,
        handoff,
    ));
    assert!(matches!(turn.as_mut().poll(&mut cx), Poll::Pending));
    let connections = transport.connections.lock().unwrap();
    let connection = connections.last().unwrap();
    assert_eq!(connection.session.protocol_session_id(), None);
    connection.codex_startup(MODEL, thread, resumed, false);
    assert_eq!(
        connection.session.protocol_session_id().as_deref(),
        Some(thread)
    );
    connection.empty();

    gate.notify_one();
    let sent = turn.as_mut().poll(&mut cx);
    assert!(matches!(sent, Poll::Pending), "the send failed: {sent:?}");
    // One `turn/start` for this thread, and nothing after it.
    connection.complete(AgentKind::Codex, thread, 0, text);
    let done = turn.as_mut().poll(&mut cx);
    assert!(matches!(done, Poll::Ready(Ok(_))), "{done:?}");
}

#[test]
fn a_first_prompt_that_races_the_codex_init_is_sent_once() {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "New chat", MODEL, None)
        .unwrap();
    let manager = AgentSessionManager::default();
    let (transport, gate) = gated_transport();
    // The second launch resumes the thread of the first one.
    for (index, text) in ["First prompt", "Prompt after a restart"]
        .into_iter()
        .enumerate()
    {
        let resumed = index == 1;
        let launch = ConversationLaunch {
            account_id: Some("pinned-account".to_string()),
            subscription_only: true,
            fresh_session: !resumed,
            ..ConversationLaunch::default()
        };
        turn_that_races_the_init(
            &manager,
            &transport,
            &gate,
            &storage,
            &conversation,
            text,
            &launch,
            None,
            "fixture-thread",
            resumed,
        );
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), index + 1);
        connections[index].session.set_status("exited");
    }
}

#[test]
fn a_handoff_prompt_that_races_the_codex_init_is_sent_once() {
    let manager = AgentSessionManager::default();
    let (storage, conversation) = stopped_source(&manager);
    let (transport, gate) = gated_transport();
    turn_that_races_the_init(
        &manager,
        &transport,
        &gate,
        &storage,
        &conversation,
        HANDOFF_PROMPT,
        &automatic_launch(),
        Some("codex_session"),
        "destination-thread",
        false,
    );
}

#[test]
fn messages_around_the_codex_init_keep_their_order() {
    let manager = AgentSessionManager::default();
    let (transport, gate) = gated_transport();
    let session = open(&manager, &transport, AgentKind::Codex, LANE);
    let mut cx = Context::from_waker(Waker::noop());
    for text in ["first", "second"] {
        gate.notify_one();
        let mut queued = std::pin::pin!(session.send_user_message(None, text));
        assert_eq!(queued.as_mut().poll(&mut cx), Poll::Ready(Ok(())));
    }
    let mut late = std::pin::pin!(session.send_user_message(None, "third"));
    assert_eq!(late.as_mut().poll(&mut cx), Poll::Pending);

    let connections = transport.connections.lock().unwrap();
    let connection = &connections[0];
    for method in ["initialize", "initialized", "thread/start"] {
        let request = connection.receive();
        assert_eq!(request["method"], method);
        if method == "thread/start" {
            connection.empty();
            connection.reply(json!({"id": request["id"], "result": {
                "thread": {"id": "fixture-thread"}, "model": MODEL
            }}));
        }
    }
    gate.notify_one();
    assert_eq!(late.as_mut().poll(&mut cx), Poll::Ready(Ok(())));
    for text in ["first", "second", "third"] {
        let request = connection.receive();
        assert_eq!(request["method"], "turn/start");
        assert_eq!(request["params"]["threadId"], "fixture-thread");
        assert_eq!(request["params"]["input"][0]["text"], text);
    }
    connection.empty();
}

#[test]
fn a_send_that_races_the_codex_init_timeout_still_fails() {
    let manager = AgentSessionManager::default();
    let (transport, gate) = gated_transport();
    let session = open(&manager, &transport, AgentKind::Codex, LANE);
    let mut cx = Context::from_waker(Waker::noop());
    let mut late = std::pin::pin!(session.send_user_message(None, "late"));
    assert_eq!(late.as_mut().poll(&mut cx), Poll::Pending);
    assert!(session
        .adapter_state
        .lock()
        .unwrap()
        .init_timeout(Instant::now() + CODEX_INIT_TIMEOUT)
        .is_some());
    gate.notify_one();
    assert_eq!(
        late.as_mut().poll(&mut cx),
        Poll::Ready(Err("Codex app-server initialization has failed".to_string()))
    );
}

#[test]
fn a_first_prompt_that_races_the_acp_init_is_sent_once() {
    let manager = AgentSessionManager::default();
    let (transport, gate) = gated_transport();
    let session = open(
        &manager,
        &transport,
        AgentKind::Acp,
        SessionLane::Custom { env: Vec::new() },
    );
    let mut cx = Context::from_waker(Waker::noop());
    let mut first = std::pin::pin!(session.send_user_message(None, "First prompt"));
    assert_eq!(first.as_mut().poll(&mut cx), Poll::Pending);

    let connections = transport.connections.lock().unwrap();
    let connection = &connections[0];
    connection.reply(json!({"jsonrpc": "2.0", "id": 1, "result": {
        "protocolVersion": 1, "agentCapabilities": {}
    }}));
    let request = connection.receive();
    assert_eq!(request["method"], "session/new");
    connection
        .reply(json!({"jsonrpc": "2.0", "id": request["id"], "result": {"sessionId": "fresh"}}));
    connection.empty();
    gate.notify_one();
    assert_eq!(first.as_mut().poll(&mut cx), Poll::Ready(Ok(())));
    let prompt = connection.receive();
    assert_eq!(prompt["method"], "session/prompt");
    assert_eq!(prompt["params"]["sessionId"], "fresh");
    assert_eq!(prompt["params"]["prompt"][0]["text"], "First prompt");
    connection.empty();
}
