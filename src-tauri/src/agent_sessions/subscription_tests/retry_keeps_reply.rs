use super::handoff_claim::{send, stored, NATIVE_ID};
use super::*;

const PROMPT: &str = "Fix the probe";
const OLD_REPLY: &str = "Old reply";
const CODEX_MODEL: &str = "gpt-5.6-sol";

type Row = (String, String, bool);

fn row(role: &str, content: &str, error: bool) -> Row {
    (role.into(), content.into(), error)
}

fn insert(storage: &Storage, conversation: &str, role: &str, content: &str) {
    storage
        .insert_message(NewMessage {
            conversation_id: conversation,
            role,
            content,
            model: None,
            input_tokens: None,
            output_tokens: None,
            error: false,
            mentions: None,
        })
        .unwrap();
}

fn answered(model: &str) -> (Storage, String) {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    crate::storage::run_migrations(&database).unwrap();
    let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
    let conversation = storage
        .ensure_conversation(None, "Prompt", model, None)
        .unwrap();
    insert(&storage, &conversation, "user", PROMPT);
    insert(&storage, &conversation, "assistant", OLD_REPLY);
    (storage, conversation)
}

fn route(kind: AgentKind) -> (&'static str, SessionLane, ConversationLaunch) {
    let launch = ConversationLaunch {
        dispatch_id: Some(Uuid::new_v4()),
        ..Default::default()
    };
    if kind == AgentKind::Claude {
        return ("sonnet", SessionLane::ClaudeSubscription, launch);
    }
    (
        CODEX_MODEL,
        SessionLane::CodexChatGpt { proxied: true },
        ConversationLaunch {
            account_id: Some("pinned-account".into()),
            subscription_only: true,
            fresh_session: true,
            ..launch
        },
    )
}

struct Chat<'a> {
    manager: &'a AgentSessionManager,
    transport: &'a FakeTransport,
    storage: &'a Storage,
    conversation: &'a str,
    model: &'a str,
}

impl Chat<'_> {
    async fn turn(
        &self,
        kind: AgentKind,
        lane: SessionLane,
        text: &str,
        launch: &ConversationLaunch,
        replaced: Option<&crate::storage::ReplacedReply>,
    ) -> Result<String, String> {
        let result = send(
            self.manager,
            self.transport,
            self.storage,
            kind,
            lane,
            self.conversation,
            self.model,
            text,
            launch,
            None,
        )
        .await;
        chat::settle_agent_turn(
            self.storage,
            self.conversation,
            self.model,
            false,
            launch.automatic_continuation,
            replaced,
            result,
        )
        .map(|reply| reply.assistant_message)
        .map_err(|error| error.message().to_string())
    }

    /// `chat_regenerate` without the desktop app.
    async fn retry(
        &self,
        kind: AgentKind,
        lane: SessionLane,
        launch: &ConversationLaunch,
    ) -> Result<String, String> {
        let (prompt, replaced) =
            chat::begin_agent_regenerate(self.storage, self.manager, self.conversation)?;
        assert_eq!(
            stored(self.storage, self.conversation),
            [row("user", PROMPT, false)]
        );
        self.turn(kind, lane, &prompt.content, launch, Some(&replaced))
            .await
    }

    fn stop(&self, launch: &ConversationLaunch) {
        chat::chat_cancel_inner(
            &chat::ChatManager::default(),
            self.manager,
            self.conversation,
            None,
            launch.dispatch_id,
        );
    }

    fn rows(&self) -> Vec<Row> {
        stored(self.storage, self.conversation)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum StopAt {
    BeforeSend,
    Startup,
    AfterPrompt,
}

#[test]
fn stop_before_the_first_text_of_a_retry_keeps_the_old_reply() {
    for kind in [AgentKind::Claude, AgentKind::Codex] {
        for stop_at in [StopAt::BeforeSend, StopAt::Startup, StopAt::AfterPrompt] {
            let manager = AgentSessionManager::default();
            let transport = FakeTransport::default();
            let (model, lane, launch) = route(kind);
            let (storage, conversation) = answered(model);
            let chat = Chat {
                manager: &manager,
                transport: &transport,
                storage: &storage,
                conversation: &conversation,
                model,
            };
            let before = chat.rows();
            let mut cx = Context::from_waker(Waker::noop());
            {
                let startup = (stop_at == StopAt::Startup)
                    .then(|| manager.conversation_startup.try_lock().unwrap());
                let mut retry = std::pin::pin!(chat.retry(kind, lane.clone(), &launch));
                if stop_at != StopAt::BeforeSend {
                    assert!(retry.as_mut().poll(&mut cx).is_pending());
                    assert_eq!(chat.rows(), [row("user", PROMPT, false)]);
                }
                if stop_at == StopAt::AfterPrompt {
                    let connections = transport.connections.lock().unwrap();
                    let cli = &connections[0];
                    if kind == AgentKind::Claude {
                        assert_eq!(cli.receive()["message"]["content"][0]["text"], PROMPT);
                    } else {
                        cli.codex_startup(model, NATIVE_ID, false, false);
                        let start = cli.receive();
                        assert_eq!(start["method"], "turn/start");
                        cli.reply(json!({"id":start["id"],"result":{"turn":{"id":"turn-7"}}}));
                    }
                }
                chat.stop(&launch);
                if stop_at == StopAt::AfterPrompt {
                    assert!(retry.as_mut().poll(&mut cx).is_pending());
                    transport.cancel_grace.notify_one();
                }
                assert_eq!(
                    retry.as_mut().poll(&mut cx),
                    Poll::Ready(Ok(String::new())),
                    "{kind:?} {stop_at:?}"
                );
                drop(startup);
            }
            assert_eq!(chat.rows(), before, "{kind:?} {stop_at:?}");

            // The conversation takes a new Retry, and its reply replaces the
            // old one.
            let opened = transport.connections.lock().unwrap().len();
            let next = ConversationLaunch {
                dispatch_id: Some(Uuid::new_v4()),
                ..launch.clone()
            };
            let mut retry = std::pin::pin!(chat.retry(kind, lane, &next));
            assert!(retry.as_mut().poll(&mut cx).is_pending());
            assert_eq!(chat.rows(), [row("user", PROMPT, false)]);
            assert_eq!(transport.connections.lock().unwrap().len(), opened + 1);
            // The desktop transport stores the reply when the turn completes.
            insert(&storage, &conversation, "assistant", "New reply");
            {
                let connections = transport.connections.lock().unwrap();
                if kind == AgentKind::Codex {
                    connections[opened].codex_startup(model, NATIVE_ID, false, false);
                }
                connections[opened].complete(kind, NATIVE_ID, 0, PROMPT);
            }
            assert!(matches!(retry.as_mut().poll(&mut cx), Poll::Ready(Ok(_))));
            assert_eq!(
                chat.rows(),
                [
                    row("user", PROMPT, false),
                    row("assistant", "New reply", false)
                ]
            );
        }
    }
}

#[test]
fn a_retry_that_the_agent_started_replaces_the_old_reply() {
    for stopped in [true, false] {
        let manager = AgentSessionManager::default();
        let transport = FakeTransport::default();
        let (model, lane, launch) = route(AgentKind::Claude);
        let (storage, conversation) = answered(model);
        let chat = Chat {
            manager: &manager,
            transport: &transport,
            storage: &storage,
            conversation: &conversation,
            model,
        };
        let mut cx = Context::from_waker(Waker::noop());
        let mut retry = std::pin::pin!(chat.retry(AgentKind::Claude, lane, &launch));
        assert!(retry.as_mut().poll(&mut cx).is_pending());
        let connections = transport.connections.lock().unwrap();
        let cli = &connections[0];
        cli.receive();
        cli.reply(json!({"type": "system", "subtype": "init", "session_id": NATIVE_ID}));
        if stopped {
            cli.reply(json!({"type":"assistant","message":{"role":"assistant",
                "content":[{"type":"text","text":"Partial"}]}}));
            chat.stop(&launch);
            assert!(retry.as_mut().poll(&mut cx).is_pending());
            transport.cancel_grace.notify_one();
        } else {
            cli.reply(json!({"type":"result","subtype":"error_during_execution",
                "is_error":true,"result":"The agent failed","session_id":NATIVE_ID}));
        }
        let Poll::Ready(result) = retry.as_mut().poll(&mut cx) else {
            panic!("the turn did not end")
        };
        let reply = if stopped {
            row("assistant", &result.unwrap(), false)
        } else {
            row("assistant", &result.unwrap_err(), true)
        };
        assert!(
            reply.1.contains(if stopped {
                "Partial"
            } else {
                "The agent failed"
            }),
            "{reply:?}"
        );
        assert_eq!(chat.rows(), [row("user", PROMPT, false), reply]);
    }
}

/// Launches that Halv refuses before it starts an agent.
fn refused_launches() -> [(SessionLane, ConversationLaunch, &'static str); 6] {
    let api_key = |id: &str| SessionLane::ClaudeApiKey {
        credential: SessionCredential::CredentialProfile {
            credential_profile_id: id.into(),
        },
        base_url: None,
    };
    [
        (
            SessionLane::ClaudeSubscription,
            ConversationLaunch {
                handoff_request_id: Some(Uuid::new_v4()),
                ..Default::default()
            },
            "requires a fresh session",
        ),
        (
            api_key("any-profile"),
            ConversationLaunch {
                subscription_only: true,
                ..Default::default()
            },
            "Subscription-only sends require",
        ),
        (
            api_key("deleted-profile"),
            ConversationLaunch::default(),
            "deleted-profile",
        ),
        (
            SessionLane::ClaudeSubscription,
            ConversationLaunch {
                account_id: Some(" ".into()),
                ..Default::default()
            },
            "The chosen account is empty",
        ),
        // The fixture has no Claude token.
        (
            SessionLane::ClaudeSubscription,
            ConversationLaunch {
                account_id: Some("pinned-account".into()),
                subscription_only: true,
                ..Default::default()
            },
            "refused subscription",
        ),
        // No wallet has this account.
        (
            SessionLane::ClaudeSubscription,
            ConversationLaunch {
                account_id: Some("missing-account".into()),
                ..Default::default()
            },
            "Claude Code error: ",
        ),
    ]
}

#[test]
fn a_refused_launch_keeps_the_reply_of_a_retry_and_records_a_failed_send() {
    for (lane, launch, expected) in refused_launches() {
        let manager = AgentSessionManager::default();
        let transport = FakeTransport {
            reads_account: true,
            ..Default::default()
        };
        *transport.claude_token.lock().unwrap() = None;
        let (storage, conversation) = answered("sonnet");
        let chat = Chat {
            manager: &manager,
            transport: &transport,
            storage: &storage,
            conversation: &conversation,
            model: "sonnet",
        };
        let before = chat.rows();
        let mut cx = Context::from_waker(Waker::noop());

        for _ in 0..2 {
            let mut retry = std::pin::pin!(chat.retry(AgentKind::Claude, lane.clone(), &launch));
            let Poll::Ready(Err(error)) = retry.as_mut().poll(&mut cx) else {
                panic!("the launch was not refused: {expected}")
            };
            assert!(error.contains(expected), "{error}");
            assert_eq!(chat.rows(), before, "{expected}");
        }

        insert(&storage, &conversation, "user", "Next");
        let mut next = std::pin::pin!(chat.turn(AgentKind::Claude, lane, "Next", &launch, None));
        let Poll::Ready(Err(error)) = next.as_mut().poll(&mut cx) else {
            panic!("the launch was not refused: {expected}")
        };
        assert_eq!(
            chat.rows()[before.len()..],
            [row("user", "Next", false), row("assistant", &error, true)]
        );
        assert!(transport.connections.lock().unwrap().is_empty());
    }
}
