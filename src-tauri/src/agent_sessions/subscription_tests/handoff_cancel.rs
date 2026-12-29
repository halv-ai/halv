//! A Stop of a running handoff (chat Labs continuation at a usage limit).
//! Fixture CLIs only: no real account, no paid call, no process lookup.

use super::handoff_claim::{
    automatic_launch, route, send, stopped_source, stored, HANDOFF_PROMPT, NATIVE_ID, REPLY,
    SOURCE_ERROR, SOURCE_PROMPT,
};
use super::*;

const CODEX_MODEL: &str = "gpt-5.6-sol";
const CODEX_THREAD: &str = "codex-destination-thread";

fn source_session(manager: &AgentSessionManager, conversation: &str) -> Arc<ManagedAgentSession> {
    manager
        .sessions
        .lock()
        .unwrap()
        .values()
        .find(|session| {
            let snapshot = session.snapshot();
            snapshot.conversation_id.as_deref() == Some(conversation)
                && snapshot.account_id.as_deref() == Some("source")
        })
        .cloned()
        .expect("source session")
}

fn source_messages() -> Vec<(String, String, bool)> {
    vec![
        ("user".to_string(), SOURCE_PROMPT.to_string(), false),
        ("assistant".to_string(), SOURCE_ERROR.to_string(), true),
    ]
}

fn source_route() -> (Option<String>, Option<String>, bool) {
    (Some("claude_session".to_string()), None, false)
}

fn pending_attempt_id(manager: &AgentSessionManager, conversation: &str) -> Uuid {
    manager.pending_handoff(conversation).unwrap().attempt_id
}

fn is_cancelled(poll: Poll<TurnOutcome>) -> bool {
    matches!(poll, Poll::Ready(Err(ConversationSendError::Cancelled)))
}

/// The manager emitted one `error` event per stopped handoff, and no other.
fn assert_cancel_events(transport: &FakeTransport, conversations: &[&str]) {
    let expected: Vec<Value> = conversations
        .iter()
        .map(|conversation| {
            json!({"conversationId": conversation, "kind": "error", "text": HANDOFF_CANCELLED})
        })
        .collect();
    assert_eq!(*transport.events.lock().unwrap(), expected);
}

fn closed(session: &ManagedAgentSession) -> bool {
    session.writer.lock().unwrap().is_none()
        && !gui_conversation_session_is_live(&session.snapshot())
}

/// After a Stop: the claim is gone, nothing of the handoff was written, the
/// stored route is the source route, the source keeps no automatic stop and
/// manual Retry resends the source prompt on the stored route.
fn assert_released_for_manual_retry(
    manager: &AgentSessionManager,
    storage: &Storage,
    conversation: &str,
) {
    assert_eq!(manager.pending_handoff(conversation), None);
    manager.ensure_no_active_handoff(conversation).unwrap();
    assert_eq!(stored(storage, conversation), source_messages());
    assert_eq!(route(storage, conversation), source_route());
    // The state of the destination is uncertain, so no automatic replay.
    assert!(source_session(manager, conversation)
        .stopped_turn
        .lock()
        .unwrap()
        .is_none());
    let summary = storage.conversation_summary(conversation).unwrap();
    let mut retry = ConversationLaunch::default();
    assert!(!chat::apply_subscription_pin(&summary, None, &mut retry).unwrap());
    assert_eq!(retry, ConversationLaunch::default());
    let (retried, _) = chat::begin_agent_regenerate(storage, manager, conversation).unwrap();
    assert_eq!(retried.content, SOURCE_PROMPT);
}

/// Starts an automatic Claude handoff and returns its destination session
/// after the prompt reached it.
fn start_claude_handoff<'a>(
    manager: &'a AgentSessionManager,
    transport: &'a FakeTransport,
    storage: &'a Storage,
    conversation: &'a str,
    launch: &'a ConversationLaunch,
    connection: usize,
) -> (
    std::pin::Pin<Box<dyn Future<Output = TurnOutcome> + 'a>>,
    Arc<ManagedAgentSession>,
) {
    let mut cx = Context::from_waker(Waker::noop());
    let mut handoff: std::pin::Pin<Box<dyn Future<Output = TurnOutcome> + 'a>> = Box::pin(send(
        manager,
        transport,
        storage,
        AgentKind::Claude,
        SessionLane::ClaudeSubscription,
        conversation,
        "sonnet",
        HANDOFF_PROMPT,
        launch,
        Some("claude_session"),
    ));
    let first = handoff.as_mut().poll(&mut cx);
    assert!(matches!(first, Poll::Pending), "{first:?}");
    let connections = transport.connections.lock().unwrap();
    assert_eq!(connections.len(), connection + 1);
    let destination = &connections[connection];
    let prompt = destination.receive();
    assert_eq!(prompt["message"]["content"][0]["text"], HANDOFF_PROMPT);
    destination.empty();
    (handoff, destination.session.clone())
}

fn assert_claude_interrupt(transport: &FakeTransport, connection: usize) {
    let connections = transport.connections.lock().unwrap();
    let request = connections[connection].receive();
    assert_eq!(request["type"], "control_request");
    assert_eq!(request["request"]["subtype"], "interrupt");
    connections[connection].empty();
}

#[test]
fn a_destination_that_answers_the_stop_writes_nothing_and_its_session_ends() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let (mut handoff, destination) =
        start_claude_handoff(&manager, &transport, &storage, &conversation, &launch, 0);

    assert!(manager.cancel_handoff(&conversation, pending_attempt_id(&manager, &conversation)));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    assert_claude_interrupt(&transport, 0);
    // The claim holds while the destination can still answer.
    assert_eq!(
        manager
            .pending_handoff(&conversation)
            .map(|pending| pending.text)
            .as_deref(),
        Some(HANDOFF_PROMPT)
    );
    assert_eq!(
        manager.ensure_no_active_handoff(&conversation).unwrap_err(),
        HANDOFF_IN_PROGRESS
    );
    assert!(!closed(&destination));

    // The CLI ends the interrupted turn with an error result.
    transport.connections.lock().unwrap()[0].reply(serde_json::json!({
        "type": "result", "subtype": "error_during_execution", "is_error": true,
        "result": "Request interrupted by user", "session_id": NATIVE_ID
    }));
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    assert!(closed(&destination), "the handoff session stayed open");
    assert!(transport.connections.lock().unwrap()[0]
        .wire
        .try_recv()
        .is_err());
    assert_released_for_manual_retry(&manager, &storage, &conversation);
    assert_cancel_events(&transport, &[&conversation]);
}

#[test]
fn a_destination_that_does_not_answer_ends_after_the_grace_and_late_output_is_dropped() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let (mut handoff, destination) =
        start_claude_handoff(&manager, &transport, &storage, &conversation, &launch, 0);

    let attempt_id = pending_attempt_id(&manager, &conversation);
    assert!(manager.cancel_handoff(&conversation, attempt_id));
    // A second Stop is harmless.
    assert!(manager.cancel_handoff(&conversation, attempt_id));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    assert_claude_interrupt(&transport, 0);
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    assert!(manager.ensure_no_active_handoff(&conversation).is_err());

    // HANDOFF_CANCEL_GRACE passes without an answer.
    transport.cancel_grace.notify_one();
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    assert!(
        closed(&destination),
        "the stuck handoff session stayed open"
    );
    assert!(destination.conversation_turn.lock().unwrap().is_none());

    // Output that the CLI wrote before it ended has no turn to land in.
    transport.connections.lock().unwrap()[0].reply(serde_json::json!({
        "type": "result", "subtype": "success", "session_id": NATIVE_ID
    }));
    assert_released_for_manual_retry(&manager, &storage, &conversation);
    assert_cancel_events(&transport, &[&conversation]);
}

#[test]
fn a_reply_that_finished_before_the_stop_is_kept_once() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let (mut handoff, destination) =
        start_claude_handoff(&manager, &transport, &storage, &conversation, &launch, 0);

    // The reply left the bridge to be written, then the Stop arrived.
    destination.set_cli_session_id(NATIVE_ID);
    let mut turn = destination.take_live_turn().expect("live turn");
    turn.assistant_message = REPLY.to_string();
    assert!(manager.cancel_handoff(&conversation, pending_attempt_id(&manager, &conversation)));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    // No interrupt: the turn already ended. The claim still holds.
    transport.connections.lock().unwrap()[0].empty();
    assert!(manager.ensure_no_active_handoff(&conversation).is_err());
    assert_eq!(destination.snapshot().cli_session_id, None);
    assert_eq!(
        storage
            .latest_gui_chat_session(&conversation)
            .unwrap()
            .unwrap()
            .cli_session_id,
        None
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
    assert_eq!(
        destination.snapshot().cli_session_id.as_deref(),
        Some(NATIVE_ID)
    );
    assert_eq!(
        storage
            .latest_gui_chat_session(&conversation)
            .unwrap()
            .unwrap()
            .cli_session_id
            .as_deref(),
        Some(NATIVE_ID)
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
    assert!(
        matches!(handoff.as_mut().poll(&mut cx), Poll::Ready(Ok(ref result)) if result.assistant_message == REPLY)
    );

    manager.ensure_no_active_handoff(&conversation).unwrap();
    let mut committed = source_messages();
    committed.push(("user".to_string(), HANDOFF_PROMPT.to_string(), false));
    committed.push(("assistant".to_string(), REPLY.to_string(), false));
    assert_eq!(stored(&storage, &conversation), committed);
    assert_eq!(
        route(&storage, &conversation),
        (
            Some("claude_session".to_string()),
            Some("destination".to_string()),
            true
        )
    );
    // The committed destination stays for the next turn.
    assert!(!closed(&destination));
    assert_cancel_events(&transport, &[]);
}

#[test]
fn a_reply_that_finishes_after_the_stop_is_not_written() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let (mut handoff, destination) =
        start_claude_handoff(&manager, &transport, &storage, &conversation, &launch, 0);

    assert!(manager.cancel_handoff(&conversation, pending_attempt_id(&manager, &conversation)));
    // The CLI completes before the handoff task wakes up to send the interrupt.
    transport.connections.lock().unwrap()[0].reply(serde_json::json!({
        "type": "result", "subtype": "success", "session_id": NATIVE_ID
    }));
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    assert!(closed(&destination));
    // One prompt only: the Stop never sends the prompt again.
    assert!(transport.connections.lock().unwrap()[0]
        .wire
        .try_recv()
        .is_err());
    assert_eq!(transport.connections.lock().unwrap().len(), 1);
    assert_released_for_manual_retry(&manager, &storage, &conversation);
    assert_cancel_events(&transport, &[&conversation]);
}

#[test]
fn a_stop_reaches_only_its_own_conversation() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let (other_storage, other) = stopped_source(&manager);
    assert_ne!(conversation, other);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let (mut handoff, destination) =
        start_claude_handoff(&manager, &transport, &storage, &conversation, &launch, 0);
    let (mut other_handoff, other_destination) =
        start_claude_handoff(&manager, &transport, &other_storage, &other, &launch, 1);
    let attempt_id = pending_attempt_id(&manager, &conversation);

    assert!(!manager.cancel_handoff(&other, attempt_id));
    assert!(manager.cancel_handoff(&conversation, attempt_id));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    assert!(matches!(
        other_handoff.as_mut().poll(&mut cx),
        Poll::Pending
    ));
    assert_claude_interrupt(&transport, 0);
    assert!(manager
        .steer_conversation_message(&conversation, "Must not reach the destination", false)
        .is_err());
    transport.connections.lock().unwrap()[0].empty();
    transport.cancel_grace.notify_one();
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    assert!(closed(&destination));

    // The other conversation keeps its claim, its session and its turn.
    assert_eq!(
        manager
            .pending_handoff(&other)
            .map(|pending| pending.text)
            .as_deref(),
        Some(HANDOFF_PROMPT)
    );
    assert!(!closed(&other_destination));
    assert!(other_destination.has_active_conversation_turn(&other));
    assert!(matches!(
        other_handoff.as_mut().poll(&mut cx),
        Poll::Pending
    ));
    {
        let connections = transport.connections.lock().unwrap();
        connections[1].empty();
        connections[1].reply(serde_json::json!({
            "type": "system", "subtype": "init", "session_id": NATIVE_ID
        }));
        connections[1].reply(serde_json::json!({
            "type": "result", "subtype": "success", "session_id": NATIVE_ID
        }));
    }
    assert!(matches!(
        other_handoff.as_mut().poll(&mut cx),
        Poll::Ready(Ok(_))
    ));
    assert_released_for_manual_retry(&manager, &storage, &conversation);
    assert_cancel_events(&transport, &[&conversation]);
    // A Stop after release does nothing.
    assert!(!manager.cancel_handoff(&conversation, attempt_id));
}

fn start_codex_handoff<'a>(
    manager: &'a AgentSessionManager,
    transport: &'a FakeTransport,
    storage: &'a Storage,
    conversation: &'a str,
    launch: &'a ConversationLaunch,
) -> std::pin::Pin<Box<dyn Future<Output = TurnOutcome> + 'a>> {
    let mut cx = Context::from_waker(Waker::noop());
    let mut handoff: std::pin::Pin<Box<dyn Future<Output = TurnOutcome> + 'a>> = Box::pin(send(
        manager,
        transport,
        storage,
        AgentKind::Codex,
        SessionLane::CodexChatGpt { proxied: true },
        conversation,
        CODEX_MODEL,
        HANDOFF_PROMPT,
        launch,
        Some("codex_session"),
    ));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    handoff
}

#[test]
fn a_codex_handoff_stopped_before_its_prompt_left_never_sends_it() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let mut handoff = start_codex_handoff(&manager, &transport, &storage, &conversation, &launch);
    let destination = transport.connections.lock().unwrap()[0].session.clone();

    // The subscription replies arrive after Stop but before the handoff task
    // wakes up. The app-server must not get the queued prompt.
    assert!(manager.cancel_handoff(&conversation, pending_attempt_id(&manager, &conversation)));
    {
        let connections = transport.connections.lock().unwrap();
        let connection = &connections[0];
        connection.codex_startup(CODEX_MODEL, CODEX_THREAD, false, false);
        connection.empty();
        destination.persist_with_storage(&storage).unwrap();
        assert_eq!(
            storage
                .latest_gui_chat_session(&conversation)
                .unwrap()
                .unwrap()
                .cli_session_id,
            None
        );
    }
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    assert!(closed(&destination));
    assert_released_for_manual_retry(&manager, &storage, &conversation);
    assert_cancel_events(&transport, &[&conversation]);
}

#[test]
fn a_codex_handoff_gets_turn_interrupt_for_its_own_turn() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let launch = automatic_launch();
    let mut handoff = start_codex_handoff(&manager, &transport, &storage, &conversation, &launch);
    let destination = {
        let connections = transport.connections.lock().unwrap();
        let connection = &connections[0];
        connection.codex_startup(CODEX_MODEL, CODEX_THREAD, false, false);
        let start = connection.receive();
        assert_eq!(start["method"], "turn/start");
        assert_eq!(start["params"]["input"][0]["text"], HANDOFF_PROMPT);
        connection.reply(json!({"id": start["id"], "result": {"turn": {"id": "turn-7"}}}));
        connection.empty();
        connection.session.clone()
    };
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));

    assert!(manager.cancel_handoff(&conversation, pending_attempt_id(&manager, &conversation)));
    assert!(matches!(handoff.as_mut().poll(&mut cx), Poll::Pending));
    {
        let connections = transport.connections.lock().unwrap();
        let interrupt = connections[0].receive();
        assert_eq!(interrupt["method"], "turn/interrupt");
        assert_eq!(interrupt["params"]["threadId"], CODEX_THREAD);
        assert_eq!(interrupt["params"]["turnId"], "turn-7");
        connections[0].empty();
        connections[0].reply(json!({"id": interrupt["id"], "result": {}}));
        connections[0].reply(json!({"method": "turn/completed", "params": {
            "threadId": CODEX_THREAD, "turn": {"id": "turn-7", "status": "interrupted"}
        }}));
    }
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    assert!(closed(&destination));
    assert_released_for_manual_retry(&manager, &storage, &conversation);
    assert_cancel_events(&transport, &[&conversation]);
}

#[test]
fn a_handoff_stopped_while_it_waits_to_start_opens_no_session() {
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let (storage, conversation) = stopped_source(&manager);
    let mut cx = Context::from_waker(Waker::noop());
    let request_id = Uuid::from_u128(1);
    let launch = ConversationLaunch {
        handoff_request_id: Some(request_id),
        ..automatic_launch()
    };
    // Another conversation is starting its session.
    let startup = manager.conversation_startup.try_lock().unwrap();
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
    let pending = manager.pending_handoff(&conversation).unwrap();
    assert_eq!(pending.text, HANDOFF_PROMPT);
    assert_eq!(pending.request_id, Some(request_id));
    assert!(manager.cancel_handoff(&conversation, pending.attempt_id));
    assert!(is_cancelled(handoff.as_mut().poll(&mut cx)));
    drop(startup);
    assert!(transport.connections.lock().unwrap().is_empty());
    // Nothing was sent, so the source stop stays for a later choice.
    assert!(source_session(&manager, &conversation)
        .stopped_turn
        .lock()
        .unwrap()
        .is_some());
    assert_eq!(manager.pending_handoff(&conversation), None);
    assert_eq!(stored(&storage, &conversation), source_messages());
    assert_eq!(route(&storage, &conversation), source_route());
    assert_cancel_events(&transport, &[&conversation]);
}
