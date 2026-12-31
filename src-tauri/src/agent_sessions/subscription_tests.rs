use super::*;
use serde_json::{json, Value};
use std::{
    future::Future,
    task::{Context, Poll, Waker},
};

pub(super) struct FakeTransport {
    connections: Mutex<Vec<Connection>>,
    claude_token: Mutex<Option<&'static str>>,
    /// Ends the wait of a stopped handoff, as if `HANDOFF_CANCEL_GRACE`
    /// passed without an answer.
    pub(super) cancel_grace: tokio::sync::Notify,
    /// The `chat_delta` events that the manager emitted itself.
    pub(super) events: Arc<Mutex<Vec<Value>>>,
    /// The savings meter of new sessions. A held sidecar keeps the send
    /// before its prompt reaches the CLI.
    pub(super) savings: Mutex<Option<crate::sidecar::SidecarManager>>,
    /// What the memory loader returns for every conversation, both for the
    /// first prompt and after the agent starts over without its context.
    pub(super) memories: Option<&'static str>,
    /// Reads the account from the wallet before a launch, as the desktop
    /// app does. Most fixtures use account IDs that no wallet has.
    pub(super) reads_account: bool,
    /// The `before_turn_encode` gate of new sessions.
    before_turn_encode: Option<Arc<tokio::sync::Notify>>,
}

impl Default for FakeTransport {
    fn default() -> Self {
        Self {
            connections: Mutex::new(Vec::new()),
            claude_token: Mutex::new(Some("fixture-token")),
            cancel_grace: tokio::sync::Notify::new(),
            events: Arc::default(),
            savings: Mutex::new(None),
            memories: None,
            reads_account: false,
            before_turn_encode: None,
        }
    }
}

struct Connection {
    session: Arc<ManagedAgentSession>,
    wire: mpsc::Receiver<String>,
    resumed: Option<String>,
    host: FixtureHost,
}

/// The desktop side of `handle_event` for a fixture session: the memory
/// loader of the fixture, the manager's own `chat_delta` events, and the
/// turn results of `match_conversation_event`.
struct FixtureHost {
    memories: Option<&'static str>,
    events: Arc<Mutex<Vec<Value>>>,
}

impl SessionEventHost for FixtureHost {
    fn persist(&self, _: &ManagedAgentSession) {}

    fn memory_instructions(&self, _: &ManagedAgentSession) -> Option<String> {
        self.memories.map(str::to_owned)
    }

    fn emit_native_context_reset(&self, conversation_id: &str) {
        self.events
            .lock()
            .unwrap()
            .push(native_context_reset_delta(conversation_id));
    }

    fn refresh_savings_sources(&self, _: &ManagedAgentSession) {}

    fn handle_conversation_event(
        &self,
        session: &ManagedAgentSession,
        event: &AgentEvent,
        provider_turn_id: Option<&str>,
        _: Option<MeasuredSavings>,
        _: u64,
    ) -> bool {
        match session.match_conversation_event(event, provider_turn_id) {
            ConversationEventMapping::Completed(usage) => {
                // As in `handle_conversation_event`: a stopped turn ends with
                // the cancel and writes nothing.
                if let Some(turn) = session.take_live_turn() {
                    turn.completion
                        .unwrap()
                        .send(Ok(ConversationAgentTurnResult {
                            assistant_message: turn.assistant_message,
                            usage,
                            prompt_not_delivered: false,
                        }))
                        .unwrap();
                }
            }
            ConversationEventMapping::Delta(text) => {
                session.append_conversation_delta(&text);
            }
            ConversationEventMapping::Error(message) => {
                session.finish_conversation_error_through(
                    None,
                    &message,
                    turn_stop::StopCause::ProviderError,
                    |_| {},
                );
            }
            _ => {}
        }
        false
    }

    fn persist_turn(
        &self,
        _: &ManagedAgentSession,
        _: &TurnUsage,
        _: Option<MeasuredSavings>,
        _: u64,
        _: bool,
    ) {
    }

    fn emit(&self, _: &ManagedAgentSession, _: AgentEvent) {}

    fn fail_codex_initialization(&self, _: &ManagedAgentSession, message: String) {
        panic!("fixture initialization failed: {message}");
    }
}

/// The memories of a fixture desktop that has some.
pub(super) const FIXTURE_MEMORIES: &str = "Fixture memory";

impl FakeTransport {
    pub(super) fn with_memories() -> Self {
        Self {
            memories: Some(FIXTURE_MEMORIES),
            ..Self::default()
        }
    }

    /// Answers the ACP handshake of the restarted chat: initialize with
    /// `capabilities`, then session/load (`load` as its answer) or
    /// session/new. Returns the first prompt that reaches the agent.
    pub(super) fn acp_restart_first_prompt(&self, capabilities: Value, load: Value) -> String {
        let connections = self.connections.lock().unwrap();
        let connection = &connections[0];
        connection.empty();
        connection.reply(json!({"jsonrpc": "2.0", "id": 1, "result": {
            "protocolVersion": 1, "agentCapabilities": capabilities
        }}));
        let mut request = connection.receive();
        if request["method"] == "session/load" {
            let mut answer = load;
            answer["jsonrpc"] = json!("2.0");
            answer["id"] = request["id"].clone();
            let failed = answer.get("error").is_some();
            connection.reply(answer);
            if !failed {
                return connection.receive()["params"]["prompt"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_owned();
            }
            request = connection.receive();
        }
        assert_eq!(request["method"], "session/new", "{request}");
        connection.reply(
            json!({"jsonrpc": "2.0", "id": request["id"], "result": {"sessionId": "fresh"}}),
        );
        let prompt = connection.receive();
        assert_eq!(prompt["method"], "session/prompt", "{prompt}");
        prompt["params"]["prompt"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    pub(super) fn restart_startup_lines(&self, cwd: &Path) -> Vec<String> {
        let connections = self.connections.lock().unwrap();
        assert_eq!(connections.len(), 1, "expected one restart launch");
        let connection = &connections[0];
        let session = &connection.session;
        let snapshot = session.snapshot();
        if snapshot.agent_kind == AgentKind::Codex {
            return connection.wire.try_iter().collect();
        }
        // An ACP agent gets the ID at launch and loads it after initialize.
        if snapshot.agent_kind == AgentKind::Acp {
            return connection.resumed.iter().cloned().collect();
        }
        // Inspect the real argv builder with the ID supplied by the manager.
        // Never spawn the program or read its config.
        let command = claude::gui_command_with_program(
            "fixture-claude".into(),
            cwd,
            &session.lane,
            &session.permission_mode,
            connection.resumed.as_deref(),
            None,
            "fixture-chat",
            Path::new("fixture.sqlite3"),
            snapshot.model.as_deref(),
            None,
            None,
            snapshot.ponytail_mode.unwrap_or_default(),
        )
        .expect("build Claude startup argv");
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    pub(super) fn verify_claude(&self) -> AgentSessionResult<[u8; 32]> {
        self.claude_token
            .lock()
            .unwrap()
            .map(claude_token_fingerprint)
            .ok_or_else(|| "Claude fixture refused subscription billing".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn open(
        &self,
        manager: &AgentSessionManager,
        kind: AgentKind,
        lane: SessionLane,
        model: &str,
        permission_mode: &str,
        ponytail_mode: PonytailMode,
        launch: &ConversationLaunch,
        resume_id: Option<&str>,
        token: Option<[u8; 32]>,
    ) -> AgentSessionResult<Arc<ManagedAgentSession>> {
        let mut session =
            tests::gui_session_for_stop_tests(kind, lane, launch.account_id.as_deref());
        let managed = Arc::get_mut(&mut session).unwrap();
        let record = managed.record.get_mut().unwrap();
        record.id = new_uuid_v4();
        record.created_at = format!(
            "2026-12-03T12:00:{:02}Z",
            self.connections.lock().unwrap().len()
        );
        record.project_id = None;
        record.conversation_id = None;
        record.ponytail_mode = Some(ponytail_mode);
        record.model = Some(model.to_string());
        record.cli_session_id = None;
        managed.active_sessions = manager.active_sessions.clone();
        managed.account_pinned = launch.account_id.is_some();
        managed.restricted_billing = launch.restricts_billing();
        managed.claude_token_fingerprint = token;
        managed.credentials_rehydrated = false;
        managed.permission_mode = permission_mode.to_string();
        managed.terminal_savings = None;
        managed.before_turn_encode = self.before_turn_encode.clone();
        managed.savings_meter =
            self.savings
                .lock()
                .unwrap()
                .clone()
                .map(|sidecar| SessionSavingsMeter {
                    sidecar,
                    project: "fixture".to_string(),
                    before: Mutex::new(None),
                    shutdown_on_exit: false,
                });
        let state = managed.adapter_state.get_mut().unwrap();
        *state = managed.adapter.new_state(
            resume_id.is_some(),
            canonical_permission_mode(permission_mode)?,
            Instant::now(),
            true,
        );
        if let AdapterState::Acp(state) = state {
            // As `start` does; the fake agent answers initialize itself.
            state.resume = resume_id.map(str::to_owned);
        }
        let (sender, wire) = mpsc::sync_channel(PROTOCOL_WRITE_QUEUE_CAPACITY);
        *managed.writer.get_mut().unwrap() = Some(ProtocolWriter {
            sender,
            failure: Arc::new(Mutex::new(None)),
            enqueue_timeout: PROTOCOL_WRITE_ENQUEUE_TIMEOUT,
        });
        if kind == AgentKind::Codex {
            let lines = codex::app_server_startup(
                state,
                Path::new("."),
                permission_mode,
                resume_id,
                Some(model),
                launch.requires_codex_subscription(kind),
                launch.restricts_billing(),
                launch.fresh_session && launch.restricts_billing(),
            )?;
            for line in lines {
                session.write_protocol_line(&line)?;
            }
        }
        manager
            .sessions
            .lock()
            .unwrap()
            .insert(session.snapshot().id, session.clone());
        self.connections.lock().unwrap().push(Connection {
            session: session.clone(),
            wire,
            resumed: resume_id.map(str::to_string),
            host: FixtureHost {
                memories: self.memories,
                events: self.events.clone(),
            },
        });
        Ok(session)
    }
}

impl Connection {
    fn receive(&self) -> Value {
        serde_json::from_str(&self.wire.try_recv().expect("expected a protocol request")).unwrap()
    }

    fn empty(&self) {
        assert_eq!(self.wire.try_recv(), Err(mpsc::TryRecvError::Empty));
    }

    fn reply(&self, reply: Value) {
        self.reply_line(&reply.to_string());
    }

    fn reply_line(&self, line: &str) {
        let session = &self.session;
        let parsed = session
            .adapter
            .parse_line(&mut session.adapter_state.lock().unwrap(), line);
        dispatch_parsed_turn(
            parsed,
            |_, event| panic!("unexpected approval: {event:?}"),
            |event| session.handle_event_through(&self.host, event),
            |line| session.write_protocol_line(&line).unwrap(),
        );
    }

    fn codex_startup(&self, model: &str, native_id: &str, resumed: bool, credits: bool) {
        assert_eq!(self.receive()["method"], "initialize");
        assert_eq!(self.receive()["method"], "initialized");
        let account = self.receive();
        assert_eq!(account["method"], "account/read");
        let limits = self.receive();
        assert_eq!(limits["method"], "account/rateLimits/read");
        let thread = self.receive();
        assert_eq!(
            thread["method"],
            if resumed {
                "thread/resume"
            } else {
                "thread/start"
            }
        );
        assert_eq!(thread["params"]["model"], model);
        if resumed {
            assert_eq!(thread["params"]["threadId"], native_id);
        }
        self.reply(json!({"id": thread["id"], "result": {
            "thread": {"id": native_id, "modelProvider": "openai"}, "model": model
        }}));
        self.empty();
        self.reply(json!({"id": account["id"], "result": {
            "requiresOpenaiAuth": true, "account": {"type": "chatgpt", "planType": "plus"}
        }}));
        self.empty();
        self.reply(
            json!({"id": limits["id"], "result": {"rateLimits": {"credits": {
                "hasCredits": credits, "unlimited": false, "balance": null
            }}}}),
        );
    }

    fn codex_recheck(&self, credits: bool) {
        let account = self.receive();
        assert_eq!(account["method"], "account/read");
        let limits = self.receive();
        assert_eq!(limits["method"], "account/rateLimits/read");
        self.empty();
        self.reply(
            json!({"id": limits["id"], "result": {"rateLimits": {"credits": {
                "hasCredits": credits, "unlimited": false, "balance": null
            }}}}),
        );
        self.empty();
        self.reply(json!({"id": account["id"], "result": {
            "requiresOpenaiAuth": true, "account": {"type": "chatgpt", "planType": "plus"}
        }}));
        self.empty();
    }

    fn complete(&self, kind: AgentKind, native_id: &str, index: usize, text: &str) {
        let request = self.receive();
        if kind == AgentKind::Codex {
            assert_eq!(request["method"], "turn/start");
            assert_eq!(request["params"]["threadId"], native_id);
            assert_eq!(request["params"]["input"][0]["text"], text);
            let turn = format!("turn-{index}");
            self.reply(json!({"id": request["id"], "result": {"turn": {"id": turn}}}));
            self.reply(json!({"method": "turn/completed", "params": {
                "threadId": native_id, "turn": {"id": turn, "status": "completed"}
            }}));
        } else {
            assert_eq!(request["message"]["content"][0]["text"], text);
            if self.session.protocol_session_id().is_none() {
                self.reply(json!({"type": "system", "subtype": "init", "session_id": native_id}));
            }
            self.reply(json!({"type": "result", "subtype": "success", "session_id": native_id}));
            assert_eq!(
                self.session.protocol_session_id().as_deref(),
                Some(native_id)
            );
        }
        self.empty();
    }
}

fn verified_followups(kind: AgentKind, lane: SessionLane, model: &str) {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "Prompt", model, None)
        .unwrap();
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let mut cx = Context::from_waker(Waker::noop());
    let native_id = "132917ae-0a4c-4e37-807b-8182ba56335f";
    for (index, text) in ["One", "Two", "Three", "Four", "Reject me"]
        .into_iter()
        .enumerate()
    {
        let launch = ConversationLaunch {
            account_id: Some("pinned-account".to_string()),
            subscription_only: true,
            fresh_session: index == 0,
            ..ConversationLaunch::default()
        };
        if index == 2 {
            if kind == AgentKind::Claude {
                *transport.claude_token.lock().unwrap() = Some("rotated-fixture-token");
            } else {
                transport.connections.lock().unwrap()[0]
                    .session
                    .set_status("exited");
            }
        } else if index == 4 && kind == AgentKind::Claude {
            *transport.claude_token.lock().unwrap() = None;
        }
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
            "read_only",
            PonytailMode::default(),
            text,
            &launch,
            index == 0,
            None,
        ));
        let initial = send.as_mut().poll(&mut cx);
        if index == 4 && kind == AgentKind::Claude {
            assert!(
                matches!(initial, Poll::Ready(Err(ConversationSendError::NotStarted(error))) if error.contains("refused subscription"))
            );
            transport.connections.lock().unwrap()[1].empty();
            continue;
        }
        assert!(matches!(initial, Poll::Pending), "{initial:?}");
        let connections = transport.connections.lock().unwrap();
        assert_eq!(
            connections.len(),
            if index < 2 { 1 } else { 2 },
            "follow-up {index}"
        );
        let connection = connections.last().unwrap();
        assert_eq!(
            connection.resumed.as_deref(),
            (index >= 2).then_some(native_id)
        );
        if kind == AgentKind::Codex {
            if matches!(index, 0 | 2) {
                connection.codex_startup(model, native_id, index == 2, false);
            } else {
                connection.codex_recheck(index == 4);
                let result = send.as_mut().poll(&mut cx);
                if index == 4 {
                    assert!(
                        matches!(result, Poll::Ready(Err(ConversationSendError::Other(error))) if error.contains("paid credits"))
                    );
                    connection.empty();
                    continue;
                }
                assert!(matches!(result, Poll::Pending));
            }
        }
        connection.complete(kind, native_id, index, text);
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
    }
}

#[test]
fn restricted_claude_followups_keep_the_verified_native_session() {
    verified_followups(AgentKind::Claude, SessionLane::ClaudeSubscription, "sonnet");
}

#[test]
fn restricted_codex_followups_keep_the_verified_native_thread() {
    verified_followups(
        AgentKind::Codex,
        SessionLane::CodexChatGpt { proxied: true },
        "gpt-5.6-sol",
    );
}

#[test]
fn restricted_claude_does_not_resume_a_different_or_unverified_launch() {
    let kind = AgentKind::Claude;
    let lane = SessionLane::ClaudeSubscription;
    let model = "sonnet";
    for (prior_account, prior_permission, prior_model, prior_restricted, prior_id) in [
        ("other-account", "read_only", model, true, Some("old")),
        ("pinned-account", "ask", model, true, Some("old")),
        ("pinned-account", "read_only", "opus", true, Some("old")),
        ("pinned-account", "read_only", model, false, Some("old")),
        ("pinned-account", "read_only", model, true, None),
    ] {
        let database = rusqlite::Connection::open_in_memory().unwrap();
        crate::storage::run_migrations(&database).unwrap();
        let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
        let conversation = storage
            .ensure_conversation(None, "Prompt", model, None)
            .unwrap();
        let manager = AgentSessionManager::default();
        let transport = FakeTransport::default();
        let prior = transport
            .open(
                &manager,
                kind,
                lane.clone(),
                prior_model,
                prior_permission,
                PonytailMode::default(),
                &ConversationLaunch {
                    account_id: Some(prior_account.to_string()),
                    subscription_only: prior_restricted,
                    ..ConversationLaunch::default()
                },
                None,
                Some(transport.verify_claude().unwrap()),
            )
            .unwrap();
        prior.tag_conversation(&conversation, "Fixture", prior_model);
        if let Some(native_id) = prior_id {
            prior.set_cli_session_id(native_id);
        }
        let launch = ConversationLaunch {
            account_id: Some("pinned-account".to_string()),
            subscription_only: true,
            ..ConversationLaunch::default()
        };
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
            "read_only",
            PonytailMode::default(),
            "New prompt",
            &launch,
            false,
            None,
        ));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Pending));
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), 2);
        assert_eq!(
            connections[0].wire.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        );
        assert_eq!(connections[1].resumed, None);
        connections[1].complete(kind, "new-native-id", 0, "New prompt");
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
    }
}

#[test]
fn automatic_codex_replay_starts_a_new_thread_even_with_a_verified_target() {
    use turn_stop::{TurnProgress, TurnStop, TurnStopReason};
    let kind = AgentKind::Codex;
    let lane = SessionLane::CodexChatGpt { proxied: false };
    let model = "gpt-5.6-sol";
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "Prompt", model, None)
        .unwrap();
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let mut cx = Context::from_waker(Waker::noop());
    for (index, account) in ["target-wallet", "source-wallet", "target-wallet"]
        .into_iter()
        .enumerate()
    {
        let launch = ConversationLaunch {
            account_id: Some(account.to_string()),
            subscription_only: true,
            automatic_continuation: index == 2,
            fresh_session: index == 2,
            ..ConversationLaunch::default()
        };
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
            "read_only",
            PonytailMode::default(),
            "Prompt",
            &launch,
            index == 2,
            None,
        ));
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Pending));
        let connections = transport.connections.lock().unwrap();
        assert_eq!(connections.len(), index + 1);
        let connection = &connections[index];
        assert_eq!(connection.resumed, None);
        let thread = format!("thread-{index}");
        connection.codex_startup(model, &thread, false, false);
        connection.complete(kind, &thread, index, "Prompt");
        assert!(matches!(send.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
        if index == 1 {
            *connection.session.stopped_turn.lock().unwrap() = Some(TurnStop {
                reason: TurnStopReason::UsageLimit,
                window: None,
                resets_at: None,
                progress: TurnProgress::None,
                agent_kind: kind,
                lane_kind: lane.kind(),
                account_id: Some(account.to_string()),
                agent_session_id: connection.session.snapshot().id,
                turn_id: Some("stopped-turn".to_string()),
            });
        }
    }
}

#[test]
fn consecutive_codex_chat_turns_target_the_same_thread() {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "First prompt", "gpt-5.6-sol", None)
        .unwrap();
    let manager = AgentSessionManager::default();
    let transport = FakeTransport::default();
    let launch = ConversationLaunch::default();
    let mut cx = Context::from_waker(Waker::noop());
    let mut first_thread = None;
    let mut first_request_id = None;

    for (index, (requested_model, prompt)) in [
        ("gpt-5.6-sol", "First prompt"),
        ("codex-cli/gpt-5.6-sol", "Follow-up"),
    ]
    .into_iter()
    .enumerate()
    {
        let (model, kind, lane) =
            chat::codex_chat_route_for_test(&storage, &conversation, requested_model);
        let mut send = std::pin::pin!(manager.send_conversation_message_through(
            ConversationTransport::InMemory(&transport),
            &storage,
            kind,
            lane,
            &conversation,
            "Fixture chat",
            &model,
            None,
            ".",
            None,
            DEFAULT_PERMISSION_MODE,
            PonytailMode::default(),
            prompt,
            &launch,
            false,
            None,
        ));
        if let Poll::Ready(result) = send.as_mut().poll(&mut cx) {
            panic!("Codex send completed before the transport replied: {result:?}");
        }

        let connections = transport.connections.lock().unwrap();
        // A replacement server writes its startup commands even before it
        // can send a turn. Check every connection, not just the old one.
        assert_eq!(
            connections.len(),
            1,
            "follow-up opened another Codex transport: {:?}",
            connections
                .iter()
                .skip(1)
                .flat_map(|connection| connection.wire.try_iter())
                .collect::<Vec<_>>()
        );
        let connection = &connections[0];
        if index == 0 {
            let initialize = connection.receive();
            assert_eq!(initialize["method"], "initialize");
            connection.reply(json!({"id": initialize["id"], "result": {}}));
            assert_eq!(connection.receive()["method"], "initialized");
            let start = connection.receive();
            assert_eq!(start["method"], "thread/start");
            assert_eq!(start["params"]["model"], "gpt-5.6-sol");
            connection.reply(json!({"id": start["id"], "result": {
                "thread": {"id": "fixture-thread"}, "model": "gpt-5.6-sol"
            }}));
        }
        let request = connection.receive();
        assert_eq!(request["method"], "turn/start");
        let thread = request["params"]["threadId"].as_str().unwrap();
        let id = request["id"].as_u64().unwrap();
        if index == 0 {
            assert_eq!(thread, "fixture-thread");
            first_thread = Some(thread.to_string());
            first_request_id = Some(id);
        } else {
            assert_eq!(Some(thread), first_thread.as_deref());
            assert_ne!(Some(id), first_request_id);
        }
        assert_eq!(
            request["params"]["input"],
            json!([{"type": "text", "text": prompt}]),
        );
        let turn = format!("turn-{index}");
        connection.reply(json!({"id": id, "result": {"turn": {
            "id": turn, "items": [], "status": "inProgress", "error": null
        }}}));
        connection.reply(
            json!({"method": "turn/completed", "params": {"threadId": thread, "turn": {
                "id": turn, "items": [], "status": "completed", "error": null
            }}}),
        );
        let Poll::Ready(result) = send.as_mut().poll(&mut cx) else {
            panic!("Codex did not complete turn {turn}");
        };
        result.unwrap();
        connection.empty();
    }
}

mod claude_restart_retry;
mod codex_init_race;
mod conversation_stop;
mod handoff_cancel;
mod handoff_claim;
mod idle_slots;
mod plan_toggle;
mod pre_submit_rejection;
mod retry_keeps_reply;
