//! All agent session slots are taken. A new launch gets the slot of an idle
//! chat, and that chat continues with its history. Work in progress never ends.

use super::*;

const CLAUDE: (AgentKind, SessionLane, &str) =
    (AgentKind::Claude, SessionLane::ClaudeSubscription, "sonnet");
const CODEX: (AgentKind, SessionLane, &str) = (
    AgentKind::Codex,
    SessionLane::CodexChatGpt { proxied: true },
    "gpt-5.6-sol",
);

struct Desk {
    storage: Storage,
    manager: AgentSessionManager,
    transport: FakeTransport,
    agent: (AgentKind, SessionLane, &'static str),
}

impl Desk {
    fn new(agent: (AgentKind, SessionLane, &'static str)) -> Self {
        let database = rusqlite::Connection::open_in_memory().unwrap();
        crate::storage::run_migrations(&database).unwrap();
        Self {
            storage: Storage::from_test_connection(database, "2026-12-29T12:00:00Z"),
            manager: AgentSessionManager::default(),
            transport: FakeTransport::default(),
            agent,
        }
    }

    fn conversation(&self) -> String {
        self.storage
            .ensure_conversation(None, "Prompt", self.agent.2, None)
            .unwrap()
    }

    async fn send(
        &self,
        conversation: &str,
        text: &str,
    ) -> Result<ConversationAgentTurnResult, ConversationSendError> {
        let (kind, lane, model) = self.agent.clone();
        self.manager
            .send_conversation_message_through(
                ConversationTransport::InMemory(&self.transport),
                &self.storage,
                kind,
                lane,
                conversation,
                "Fixture",
                model,
                None,
                ".",
                None,
                "ask",
                PonytailMode::default(),
                text,
                &ConversationLaunch::default(),
                false,
                None,
            )
            .await
    }

    /// Sends a prompt and answers it. Returns the native ID that the launch
    /// resumed, or `None` for a new native session.
    fn turn(&self, conversation: &str, text: &str) -> Option<String> {
        let opened = self.transport.connections.lock().unwrap().len();
        let mut send = std::pin::pin!(self.send(conversation, text));
        let mut cx = Context::from_waker(Waker::noop());
        let started = send.as_mut().poll(&mut cx);
        assert!(started.is_pending(), "{text}: {started:?}");
        let resumed = {
            let connections = self.transport.connections.lock().unwrap();
            assert_eq!(connections.len(), opened + 1, "{text} opens a process");
            let connection = connections.last().unwrap();
            let native_id = native_id(conversation);
            if self.agent.0 == AgentKind::Codex {
                codex_thread(connection, &native_id);
            }
            connection.complete(self.agent.0, &native_id, opened, text);
            connection.resumed.clone()
        };
        let ended = send.as_mut().poll(&mut cx);
        assert!(matches!(ended, Poll::Ready(Ok(_))), "{text}: {ended:?}");
        resumed
    }

    /// Fills every slot with an answered chat, the oldest first.
    fn fill(&self) -> Vec<String> {
        let conversations = (0..MAX_AGENT_SESSIONS)
            .map(|index| {
                let conversation = self.conversation();
                self.turn(&conversation, &format!("Prompt {index}"));
                self.session(&conversation)
                    .record
                    .lock()
                    .unwrap()
                    .last_active_at = format!("2026-01-01T12:00:{index:02}Z");
                conversation
            })
            .collect();
        assert_eq!(self.slots(), MAX_AGENT_SESSIONS);
        conversations
    }

    fn slots(&self) -> usize {
        self.manager.active_sessions.load(Ordering::SeqCst)
    }

    /// The newest session of a conversation.
    fn session(&self, conversation: &str) -> Arc<ManagedAgentSession> {
        self.transport
            .connections
            .lock()
            .unwrap()
            .iter()
            .rev()
            .map(|connection| connection.session.clone())
            .find(|session| session.snapshot().conversation_id.as_deref() == Some(conversation))
            .unwrap()
    }

    fn is_live(&self, conversation: &str) -> bool {
        let session = self.session(conversation);
        let live = gui_conversation_session_is_live(&session.snapshot());
        assert_eq!(live, session.writer.lock().unwrap().is_some());
        live
    }

    fn refused(&self, conversation: &str) {
        let mut send = std::pin::pin!(self.send(conversation, "No room"));
        let result = send.as_mut().poll(&mut Context::from_waker(Waker::noop()));
        assert!(
            matches!(&result, Poll::Ready(Err(ConversationSendError::NotStarted(error))) if error == AGENT_SLOTS_FULL),
            "{result:?}"
        );
    }
}

fn native_id(conversation: &str) -> String {
    format!("native-{conversation}")
}

fn codex_thread(connection: &Connection, native_id: &str) {
    assert_eq!(connection.receive()["method"], "initialize");
    assert_eq!(connection.receive()["method"], "initialized");
    let thread = connection.receive();
    connection.reply(json!({"id": thread["id"], "result": {
        "thread": {"id": native_id, "modelProvider": "openai"}, "model": "gpt-5.6-sol"
    }}));
}

fn assert_idle_chats_give_their_slot(agent: (AgentKind, SessionLane, &'static str)) {
    let desk = Desk::new(agent);
    let chats = desk.fill();

    let extra = desk.conversation();
    assert_eq!(desk.turn(&extra, "One more"), None);
    assert!(!desk.is_live(&chats[0]), "the oldest idle chat ends");
    assert!(chats[1..].iter().all(|chat| desk.is_live(chat)));
    assert_eq!(desk.slots(), MAX_AGENT_SESSIONS);

    // The ended chat continues its native session, and the next one ends.
    assert_eq!(
        desk.turn(&chats[0], "Go on"),
        Some(native_id(&chats[0])),
        "the ended chat keeps its history"
    );
    assert!(!desk.is_live(&chats[1]));
    assert!(chats[2..].iter().all(|chat| desk.is_live(chat)));
    assert!(desk.is_live(&extra));
    assert_eq!(desk.slots(), MAX_AGENT_SESSIONS);
}

#[test]
fn an_idle_claude_chat_gives_its_slot_and_continues_later() {
    assert_idle_chats_give_their_slot(CLAUDE);
}

#[test]
fn an_idle_codex_chat_gives_its_slot_and_continues_later() {
    assert_idle_chats_give_their_slot(CODEX);
}

type Work<'a> = (&'static str, &'a dyn Fn(&str));

#[test]
fn a_chat_with_work_keeps_its_session() {
    let desk = Desk::new(CODEX);
    let chats = desk.fill();
    let protect: [Work; 5] = [
        ("a turn", &|chat| {
            let _ = desk
                .session(chat)
                .begin_conversation_turn(chat, desk.agent.2, false, None, None)
                .unwrap();
        }),
        ("a running status", &|chat| {
            desk.session(chat).set_status("running");
        }),
        ("a permission request", &|chat| {
            desk.session(chat)
                .adapter_state
                .lock()
                .unwrap()
                .register_pending_permission(tests::pending_permission("approval-1"));
        }),
        ("a queued message", &|chat| {
            desk.storage
                .set_held_queue(chat, Some(r#"[{"id":"queued","text":"Next"}]"#))
                .unwrap();
        }),
        ("a terminal", &|chat| {
            desk.session(chat).record.lock().unwrap().mode = SessionMode::TerminalEmbedded;
        }),
    ];
    for (index, (_, protect)) in protect.iter().enumerate() {
        protect(&chats[index]);
    }

    let extra = desk.conversation();
    desk.turn(&extra, "One more");
    for (index, (what, _)) in protect.iter().enumerate() {
        assert!(desk.is_live(&chats[index]), "{what} ended");
    }
    assert!(!desk.is_live(&chats[protect.len()]));
}

/// A command that the agent left running, such as a dev server, ends with the
/// process of its session. `events` start the command and then end it.
fn assert_a_background_command_keeps_its_session(
    agent: (AgentKind, SessionLane, &'static str),
    events: impl Fn(&str) -> [Value; 2],
) {
    let desk = Desk::new(agent);
    let chats = desk.fill();
    let reply = |event: &Value| {
        let connections = desk.transport.connections.lock().unwrap();
        connections[0].reply(event.clone());
        // The chat is still the one that is idle for the longest time.
        connections[0].session.record.lock().unwrap().last_active_at =
            "2026-01-01T12:00:00Z".to_string();
    };
    let [started, ended] = events(&native_id(&chats[0]));

    reply(&started);
    desk.turn(&desk.conversation(), "One more");
    assert!(desk.is_live(&chats[0]), "the command still runs");
    assert!(!desk.is_live(&chats[1]));

    reply(&ended);
    desk.turn(&desk.conversation(), "Another one");
    assert!(!desk.is_live(&chats[0]), "the command ended");
    assert!(desk.is_live(&chats[2]));
}

#[test]
fn a_claude_background_command_keeps_its_session() {
    assert_a_background_command_keeps_its_session(CLAUDE, |session| {
        let watcher = json!({"task_id": "w1", "task_type": "local_bash", "ambient": true});
        let server = json!({"task_id": "b1", "task_type": "local_bash"});
        [json!([watcher.clone(), server]), json!([watcher])].map(|tasks| {
            json!({"type": "system", "subtype": "background_tasks_changed",
                "session_id": session, "tasks": tasks})
        })
    });
}

#[test]
fn a_codex_background_command_keeps_its_session() {
    // Its turn is over, so the parser has no active turn for these items.
    assert_a_background_command_keeps_its_session(CODEX, |thread| {
        [
            ("item/started", "inProgress"),
            ("item/completed", "completed"),
        ]
        .map(|(method, status)| {
            json!({"method": method, "params": {
                "threadId": thread, "turnId": "ended-turn",
                "item": {"type": "commandExecution", "id": "exec-1", "status": status}
            }})
        })
    });
}

#[test]
fn a_send_is_refused_when_every_session_has_work() {
    let desk = Desk::new(CLAUDE);
    let chats = desk.fill();
    for chat in &chats {
        desk.session(chat).set_status("running");
    }
    let extra = desk.conversation();
    desk.refused(&extra);
    assert!(chats.iter().all(|chat| desk.is_live(chat)));
    assert_eq!(desk.slots(), MAX_AGENT_SESSIONS);

    // The same chat gets a slot when one of the others ends its turn.
    desk.session(&chats[7]).set_status("waiting_input");
    desk.turn(&extra, "Again");
    assert!(!desk.is_live(&chats[7]));
}

/// The answer of Claude to a turn that failed, and to a turn that was stopped.
fn failed_result() -> Value {
    json!({"type": "result", "subtype": "success", "is_error": true,
        "result": "Weekly limit reached"})
}

fn stopped_result() -> Value {
    json!({"type": "result", "subtype": "error_during_execution", "is_error": true,
        "result": "Request interrupted by user"})
}

/// The next turn of each chat ends with an error. No chat has work then, so
/// one more chat gets a slot.
fn assert_chats_give_their_slot_after(stop: bool, result: Value) {
    let desk = Desk::new(CLAUDE);
    let chats = desk.fill();
    let mut cx = Context::from_waker(Waker::noop());
    for (index, chat) in chats.iter().enumerate() {
        let mut send = std::pin::pin!(desk.send(chat, "Again"));
        assert!(send.as_mut().poll(&mut cx).is_pending());
        if stop {
            desk.manager.stop_conversation_message(chat, None);
            assert!(send.as_mut().poll(&mut cx).is_pending());
        }
        assert_eq!(desk.session(chat).snapshot().status, "running");
        {
            let connections = desk.transport.connections.lock().unwrap();
            assert_eq!(connections.len(), MAX_AGENT_SESSIONS);
            connections[index].reply(result.clone());
        }
        assert!(send.as_mut().poll(&mut cx).is_ready());
        assert_eq!(desk.session(chat).snapshot().status, "waiting_input");
    }

    desk.turn(&desk.conversation(), "One more");
    let ended: Vec<_> = chats.iter().filter(|chat| !desk.is_live(chat)).collect();
    assert_eq!(ended.len(), 1);
    assert_eq!(desk.slots(), MAX_AGENT_SESSIONS);
    assert_eq!(desk.turn(ended[0], "Go on"), Some(native_id(ended[0])));
}

#[test]
fn a_claude_chat_with_a_failed_turn_gives_its_slot() {
    assert_chats_give_their_slot_after(false, failed_result());
}

#[test]
fn a_claude_chat_with_a_stopped_turn_gives_its_slot() {
    assert_chats_give_their_slot_after(true, stopped_result());
}

#[test]
fn an_error_in_the_middle_of_a_turn_keeps_the_session() {
    let desk = Desk::new(CLAUDE);
    let chats = desk.fill();
    let reply = |line: &str| {
        let connections = desk.transport.connections.lock().unwrap();
        connections[0].reply_line(line);
        // The chat is still the one that is idle for the longest time.
        connections[0].session.record.lock().unwrap().last_active_at =
            "2026-01-01T12:00:00Z".to_string();
    };
    {
        let mut cx = Context::from_waker(Waker::noop());
        let mut send = std::pin::pin!(desk.send(&chats[0], "Again"));
        assert!(send.as_mut().poll(&mut cx).is_pending());
        reply("{not JSON");
        // The error ends the message in the chat, but Claude still works.
        assert!(send.as_mut().poll(&mut cx).is_ready());
    }
    assert!(!desk
        .session(&chats[0])
        .has_active_conversation_turn(&chats[0]));
    desk.turn(&desk.conversation(), "One more");
    assert!(desk.is_live(&chats[0]), "the turn still runs");
    assert!(!desk.is_live(&chats[1]));

    reply(&failed_result().to_string());
    desk.turn(&desk.conversation(), "Another one");
    assert!(!desk.is_live(&chats[0]), "the turn ended");
    assert!(desk.is_live(&chats[2]));
}

fn acp_desk(capabilities: Value) -> (Desk, Arc<ManagedAgentSession>) {
    let desk = Desk::new((
        AgentKind::Acp,
        SessionLane::Custom {
            env: Default::default(),
        },
        "acp",
    ));
    let session = desk
        .transport
        .open(
            &desk.manager,
            AgentKind::Acp,
            desk.agent.1.clone(),
            "acp",
            "ask",
            PonytailMode::default(),
            &ConversationLaunch::default(),
            None,
            None,
        )
        .unwrap();
    session.tag_conversation("acp-chat", "Fixture", "acp");
    {
        let connections = desk.transport.connections.lock().unwrap();
        connections[0].reply(json!({"jsonrpc": "2.0", "id": 1, "result": {
            "protocolVersion": 1, "agentCapabilities": capabilities
        }}));
        assert_eq!(connections[0].receive()["method"], "session/new");
        connections[0].reply(json!({"jsonrpc": "2.0", "id": 2, "result": {
            "sessionId": "native-acp"
        }}));
    }
    (desk, session)
}

#[test]
fn an_acp_chat_ends_only_when_its_agent_can_load_the_session() {
    for (capabilities, resumable) in [(json!({"loadSession": true}), true), (json!({}), false)] {
        let (desk, session) = acp_desk(capabilities);
        session.set_status("waiting_input");
        assert_eq!(
            desk.manager.longest_idle_session(&HashSet::new()).is_some(),
            resumable
        );
    }
}

#[test]
fn an_acp_chat_with_a_failed_turn_gives_its_slot() {
    let (desk, session) = acp_desk(json!({"loadSession": true}));
    let is_idle = || desk.manager.longest_idle_session(&HashSet::new()).is_some();
    let mut send = std::pin::pin!(session.send_user_message(None, "Prompt"));
    let sent = send.as_mut().poll(&mut Context::from_waker(Waker::noop()));
    assert!(matches!(sent, Poll::Ready(Ok(()))), "{sent:?}");
    assert!(!is_idle(), "the turn still runs");

    let connections = desk.transport.connections.lock().unwrap();
    let prompt = connections[0].receive();
    assert_eq!(prompt["method"], "session/prompt");
    connections[0].reply(json!({"jsonrpc": "2.0", "id": prompt["id"], "error": {
        "code": -1, "message": "no quota"
    }}));
    assert!(is_idle(), "the turn ended");
}

#[test]
fn a_late_error_does_not_revive_an_ended_session() {
    let desk = Desk::new(CLAUDE);
    let chat = desk.conversation();
    desk.turn(&chat, "Prompt");
    let session = desk.session(&chat);
    session.set_status("failed");
    desk.transport.connections.lock().unwrap()[0].reply(failed_result());
    assert_eq!(session.snapshot().status, "failed");
}

#[test]
fn a_late_event_does_not_revive_a_chat_that_gave_its_slot() {
    let desk = Desk::new(CLAUDE);
    let chat = desk.conversation();
    desk.turn(&chat, "Prompt");
    let session = desk.session(&chat);
    assert!(session.park(None));
    assert!(!session.park(None), "one session frees one slot");
    assert_eq!(desk.slots(), 0);
    desk.transport.connections.lock().unwrap()[0]
        .reply(json!({"type": "result", "subtype": "success", "session_id": native_id(&chat)}));
    assert!(!desk.is_live(&chat));
    assert!(direct_prompt_error(&session).contains("exited"));
    assert_eq!(desk.turn(&chat, "Go on"), Some(native_id(&chat)));
}

/// The error of a prompt that goes to the session without its conversation.
fn direct_prompt_error(session: &Arc<ManagedAgentSession>) -> String {
    let mut send = std::pin::pin!(session.send_user_message(None, "Direct"));
    match send.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Err(error)) => error,
        other => panic!("the prompt must not vanish: {other:?}"),
    }
}
