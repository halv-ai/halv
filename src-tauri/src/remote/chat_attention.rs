//! The agent status of chat conversations, for `attention.requested` (section 8.6).
//!
//! Chat turns run in the `chat` and `agent_sessions` modules, not in a terminal pane,
//! so `agent_status` never sees them. This module follows their `chat_delta` events
//! and keeps one [`AgentStatusEntry`] per conversation, keyed `chat:<conversationId>`.
//! The gateway feeds these entries to the same `Attention` as the panes.

use std::collections::HashMap;
use std::sync::Mutex;

use tokio::sync::broadcast;

use crate::agent_status::{AgentStatus, AgentStatusEntry, PromptDetail, StatusSource};

/// The prefix of the `session` of a chat conversation. Terminal session ids never have it.
pub(crate) const CHAT_SESSION_PREFIX: &str = "chat:";
/// The tool kind of an MCP elicitation: the server asks the user for input.
const ELICITATION_TOOL_KIND: &str = "mcp_elicitation";
const AWAITING_APPROVAL: &str = "awaiting_approval";
/// The capacity of the change channel. A lagging reader reads the snapshot again.
const CHANGE_CAPACITY: usize = 64;

/// Returns the `session` of a chat conversation.
pub(crate) fn chat_session(conversation_id: &str) -> String {
    format!("{CHAT_SESSION_PREFIX}{conversation_id}")
}

/// The fields of a `chat_delta` event that decide the status of its conversation.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ChatEvent<'a> {
    pub(crate) conversation_id: &'a str,
    /// The `kind` of the event: `delta`, `done`, `error`, `tool_call`, and so on.
    pub(crate) kind: &'a str,
    pub(crate) call_id: Option<&'a str>,
    pub(crate) status: Option<&'a str>,
    pub(crate) tool_kind: Option<&'a str>,
    pub(crate) command: Option<&'a str>,
    pub(crate) text: Option<&'a str>,
}

impl<'a> ChatEvent<'a> {
    /// Reads a `chat_delta` payload that `agent_sessions` builds as JSON.
    pub(crate) fn from_json(value: &'a serde_json::Value) -> Option<Self> {
        let field = |name: &str| value.get(name).and_then(serde_json::Value::as_str);
        Some(ChatEvent {
            conversation_id: field("conversationId").filter(|id| !id.is_empty())?,
            kind: field("kind")?,
            call_id: field("callId"),
            status: field("status"),
            tool_kind: field("toolKind"),
            command: field("command"),
            text: field("text"),
        })
    }
}

/// What a notification for a chat conversation names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChatInfo {
    /// The agent kind, as a pane names it: `claude`, `codex`, and so on. Empty for others.
    pub(crate) agent_kind: String,
    pub(crate) title: String,
}

/// The chat statuses that the gateway reads. [`ChatStatus`] is the real source.
pub(crate) trait ChatStatusSource: Send + Sync + 'static {
    /// Returns the current statuses keyed by `chat:<conversationId>`.
    fn snapshot(&self) -> Vec<AgentStatusEntry>;
    /// Returns a receiver that gets a value after each status change.
    fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>>;
    /// Returns the agent kind and the title of a conversation, or `None` when it is gone.
    fn describe(&self, conversation_id: &str) -> Option<ChatInfo>;
}

type Describe = dyn Fn(&str) -> Option<ChatInfo> + Send + Sync;

struct Conversation {
    entry: AgentStatusEntry,
    /// The tool call that waits for the user.
    waiting: Option<String>,
    /// The `wait_seq` of the last wait that the user saw in a focused window.
    seen_wait: u64,
}

impl Conversation {
    /// Returns true when the user saw the current wait. It stays seen after a blur
    /// and while its call repeats: the phone has nothing new to say about it.
    fn wait_seen(&self) -> bool {
        self.waiting.is_some() && self.seen_wait == self.entry.wait_seq
    }

    /// Marks the current wait as seen. Returns true when it was not seen yet.
    fn see_wait(&mut self) -> bool {
        let unseen = self.waiting.is_some() && !self.wait_seen();
        if unseen {
            self.seen_wait = self.entry.wait_seq;
        }
        unseen
    }

    /// The entry that the gateway reads. A seen wait rests as `Working`,
    /// so `Attention` cancels its pending request and never sends it.
    fn view(&self) -> AgentStatusEntry {
        let mut entry = self.entry.clone();
        if self.wait_seen() {
            entry.status = AgentStatus::Working;
            entry.reason = None;
            entry.prompt = None;
        }
        entry
    }
}

#[derive(Default)]
struct State {
    conversations: HashMap<String, Conversation>,
    /// The conversation that the user reads in a focused window.
    reading: Option<String>,
}

/// The status of each chat conversation, from its `chat_delta` events.
pub(crate) struct ChatStatus {
    state: Mutex<State>,
    changes: broadcast::Sender<AgentStatusEntry>,
    describe: Box<Describe>,
}

impl ChatStatus {
    pub(crate) fn new(describe: impl Fn(&str) -> Option<ChatInfo> + Send + Sync + 'static) -> Self {
        ChatStatus {
            state: Mutex::new(State::default()),
            changes: broadcast::channel(CHANGE_CAPACITY).0,
            describe: Box::new(describe),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn publish(&self, entry: AgentStatusEntry) {
        // No receiver while the gateway is off.
        let _ = self.changes.send(entry);
    }

    /// Applies one `chat_delta` event.
    pub(crate) fn observe(&self, event: &ChatEvent<'_>, now: u64) {
        let changed = {
            let mut state = self.state();
            let reading = state.reading.as_deref() == Some(event.conversation_id);
            let conversation = state
                .conversations
                .entry(event.conversation_id.to_owned())
                .or_insert_with(|| Conversation {
                    entry: AgentStatusEntry {
                        session_id: chat_session(event.conversation_id),
                        status: AgentStatus::Idle,
                        reason: None,
                        updated_at: now,
                        unread: false,
                        wait_seq: 0,
                        turn_seq: 0,
                        // Chat events are exact signals, like hooks.
                        source: StatusSource::Hook,
                        prompt: None,
                        stop_failure: None,
                    },
                    waiting: None,
                    seen_wait: 0,
                });
            let changed = apply(conversation, event, reading);
            // A wait that starts in the read conversation is seen at once.
            let seen = reading && conversation.see_wait();
            (changed || seen).then(|| {
                conversation.entry.updated_at = now;
                conversation.view()
            })
        };
        if let Some(entry) = changed {
            self.publish(entry);
        }
    }

    /// Names the conversation that the user reads in a focused window, or none.
    /// A turn that ends there, or that ended there before, is not unread, and a
    /// wait that the user sees there does not ask the phone, even after a blur.
    pub(crate) fn set_reading(&self, conversation_id: Option<String>, now: u64) {
        let changed = {
            let mut state = self.state();
            state.reading = conversation_id;
            let reading = state.reading.clone();
            reading
                .and_then(|id| state.conversations.get_mut(&id))
                .and_then(|conversation| {
                    let read = std::mem::take(&mut conversation.entry.unread);
                    let seen = conversation.see_wait();
                    (read || seen).then(|| {
                        conversation.entry.updated_at = now;
                        conversation.view()
                    })
                })
        };
        if let Some(entry) = changed {
            self.publish(entry);
        }
    }
}

/// Returns true when a stop of the user ended the turn: it is no failure.
fn user_stop(text: Option<&str>) -> bool {
    matches!(
        text,
        Some(crate::chat::CHAT_CANCELLED_MESSAGE | crate::agent_sessions::HANDOFF_CANCELLED)
    )
}

/// Applies an event to one conversation. Returns true when its entry changed.
fn apply(conversation: &mut Conversation, event: &ChatEvent<'_>, reading: bool) -> bool {
    let before = conversation.entry.clone();
    let entry = &mut conversation.entry;
    match event.kind {
        "tool_call" if event.status == Some(AWAITING_APPROVAL) => {
            let Some(call_id) = event.call_id else {
                return false;
            };
            // The same request again is the same wait.
            if conversation.waiting.as_deref() == Some(call_id) {
                return false;
            }
            conversation.waiting = Some(call_id.to_owned());
            entry.wait_seq += 1;
            entry.unread = false;
            let command = event.command.map(str::trim).filter(|text| !text.is_empty());
            if event.tool_kind == Some(ELICITATION_TOOL_KIND) {
                entry.status = AgentStatus::NeedsInput;
                entry.reason = Some("question".into());
                entry.prompt = Some(PromptDetail::Question {
                    text: command.unwrap_or_default().to_owned(),
                    options: None,
                });
            } else {
                entry.status = AgentStatus::NeedsApproval;
                entry.reason = None;
                entry.prompt = Some(PromptDetail::Approval {
                    tool_name: event.tool_kind.unwrap_or("tool").to_owned(),
                    command: command.map(str::to_owned),
                    file_path: None,
                    message: None,
                });
            }
        }
        "done" | "error" => {
            conversation.waiting = None;
            entry.reason = None;
            entry.prompt = None;
            if event.kind == "error" && user_stop(event.text) {
                entry.status = AgentStatus::Interrupted;
                entry.unread = false;
            } else {
                // Each turn of a chat ends with one done or one error.
                entry.turn_seq += 1;
                entry.status = if event.kind == "done" {
                    AgentStatus::Done
                } else {
                    AgentStatus::Failed
                };
                entry.unread = !reading;
            }
        }
        _ => {
            if conversation.waiting.is_some() {
                // The answer, the denial, or the end of the request comes for its call.
                if event.call_id.is_some()
                    && event.call_id == conversation.waiting.as_deref()
                    && event.status != Some(AWAITING_APPROVAL)
                {
                    conversation.waiting = None;
                    entry.status = AgentStatus::Working;
                    entry.reason = None;
                    entry.prompt = None;
                }
            } else if starts_work(event) && entry.status != AgentStatus::Working {
                // A new turn streams. Late events of an ended turn, such as a new title
                // or the output of a command that outlives its turn, do not count.
                entry.status = AgentStatus::Working;
                entry.unread = false;
            }
        }
    }
    *entry != before
}

fn starts_work(event: &ChatEvent<'_>) -> bool {
    match event.kind {
        "delta" => event.text.is_some_and(|text| !text.is_empty()),
        "reasoning" | "tool_call" => true,
        _ => false,
    }
}

impl ChatStatusSource for ChatStatus {
    fn snapshot(&self) -> Vec<AgentStatusEntry> {
        self.state()
            .conversations
            .values()
            .map(Conversation::view)
            .collect()
    }

    fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>> {
        Some(self.changes.subscribe())
    }

    fn describe(&self, conversation_id: &str) -> Option<ChatInfo> {
        (self.describe)(conversation_id)
    }
}

/// Returns the agent kind of a conversation, as a pane names it.
///
/// An agent session names its CLI. A native chat follows the vendor of its model.
pub(crate) fn chat_agent_kind(agent_backend: Option<&str>, model: &str) -> &'static str {
    match agent_backend {
        Some("claude_session") => "claude",
        Some("codex_session") => "codex",
        Some("kimi_session") => "kimi",
        Some("zai_session") => "zai",
        Some("grok_session") => "grok",
        Some(_) => "",
        None => {
            let model = model.trim().to_ascii_lowercase();
            if model.starts_with("claude") {
                "claude"
            } else if model.starts_with("gpt") || model.contains("codex") {
                "codex"
            } else if model.starts_with("gemini") {
                "gemini"
            } else if model.starts_with("kimi") {
                "kimi"
            } else if model.starts_with("glm") {
                "zai"
            } else if model.starts_with("grok") {
                "grok"
            } else {
                ""
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AgentStatus::*;

    fn status() -> ChatStatus {
        ChatStatus::new(|_| None)
    }

    fn event<'a>(kind: &'a str) -> ChatEvent<'a> {
        ChatEvent {
            conversation_id: "c1",
            kind,
            ..ChatEvent::default()
        }
    }

    fn approval(call_id: &str) -> ChatEvent<'_> {
        ChatEvent {
            call_id: Some(call_id),
            status: Some(AWAITING_APPROVAL),
            tool_kind: Some("shell"),
            command: Some("rm -rf build"),
            ..event("tool_call")
        }
    }

    fn entry(chat: &ChatStatus) -> AgentStatusEntry {
        chat.snapshot().pop().expect("one conversation")
    }

    #[test]
    fn an_approval_waits_once_until_its_call_moves_on() {
        let chat = status();
        let mut changes = chat.subscribe().unwrap();
        chat.observe(&approval("call-1"), 1);
        chat.observe(&approval("call-1"), 2);
        let waiting = entry(&chat);
        assert_eq!(waiting.session_id, "chat:c1");
        assert_eq!(waiting.status, NeedsApproval);
        assert_eq!(waiting.wait_seq, 1);
        assert_eq!(waiting.source, StatusSource::Hook);
        assert_eq!(
            waiting.prompt,
            Some(PromptDetail::Approval {
                tool_name: "shell".into(),
                command: Some("rm -rf build".into()),
                file_path: None,
                message: None,
            })
        );
        assert_eq!(changes.try_recv().unwrap(), waiting);
        assert!(
            changes.try_recv().is_err(),
            "a repeated request is no change"
        );

        // Output of another call does not answer the request.
        chat.observe(
            &ChatEvent {
                call_id: Some("call-0"),
                status: Some("completed"),
                ..event("tool_result")
            },
            3,
        );
        chat.observe(
            &ChatEvent {
                text: Some("more"),
                ..event("delta")
            },
            3,
        );
        assert_eq!(entry(&chat).status, NeedsApproval);

        chat.observe(
            &ChatEvent {
                call_id: Some("call-1"),
                status: Some("denied"),
                ..event("tool_result")
            },
            4,
        );
        let answered = entry(&chat);
        assert_eq!(answered.status, Working);
        assert_eq!(answered.prompt, None);
        chat.observe(&approval("call-2"), 5);
        assert_eq!(entry(&chat).wait_seq, 2);
    }

    #[test]
    fn an_mcp_elicitation_is_a_question() {
        let chat = status();
        chat.observe(
            &ChatEvent {
                tool_kind: Some(ELICITATION_TOOL_KIND),
                command: Some("github: Which repository?"),
                ..approval("call-1:elicitation:0")
            },
            1,
        );
        let waiting = entry(&chat);
        assert_eq!(waiting.status, NeedsInput);
        assert_eq!(waiting.reason.as_deref(), Some("question"));
        assert_eq!(
            waiting.prompt,
            Some(PromptDetail::Question {
                text: "github: Which repository?".into(),
                options: None,
            })
        );
    }

    #[test]
    fn each_turn_end_counts_once_and_a_user_stop_is_no_failure() {
        let chat = status();
        chat.observe(&approval("call-1"), 1);
        chat.observe(&event("done"), 2);
        let done = entry(&chat);
        assert_eq!((done.status, done.turn_seq, done.unread), (Done, 1, true));
        assert_eq!(done.prompt, None);

        // Late events of the ended turn keep it done.
        for kind in [
            "conversation_updated",
            "turn_diff",
            "tool_output",
            "branch_status",
        ] {
            chat.observe(&event(kind), 3);
        }
        assert_eq!(entry(&chat), done);

        chat.observe(
            &ChatEvent {
                text: Some("Hello"),
                ..event("delta")
            },
            4,
        );
        assert_eq!(entry(&chat).status, Working);
        chat.observe(
            &ChatEvent {
                text: Some("Rate limit reached"),
                ..event("error")
            },
            5,
        );
        let failed = entry(&chat);
        assert_eq!(
            (failed.status, failed.turn_seq, failed.unread),
            (Failed, 2, true)
        );

        for text in [
            crate::chat::CHAT_CANCELLED_MESSAGE,
            crate::agent_sessions::HANDOFF_CANCELLED,
        ] {
            chat.observe(
                &ChatEvent {
                    text: Some(text),
                    ..event("error")
                },
                6,
            );
            let stopped = entry(&chat);
            assert_eq!((stopped.status, stopped.turn_seq), (Interrupted, 2));
            assert!(!stopped.unread);
        }
    }

    #[test]
    fn a_turn_that_ends_in_the_read_conversation_is_read() {
        let chat = status();
        chat.set_reading(Some("c1".into()), 1);
        chat.observe(&event("done"), 2);
        assert!(!entry(&chat).unread);

        chat.set_reading(None, 3);
        chat.observe(&event("done"), 4);
        assert!(entry(&chat).unread);
        let mut changes = chat.subscribe().unwrap();
        chat.set_reading(Some("other".into()), 5);
        assert!(changes.try_recv().is_err());
        chat.set_reading(Some("c1".into()), 6);
        let read = changes.try_recv().unwrap();
        assert_eq!((read.status, read.unread, read.turn_seq), (Done, false, 2));
    }

    #[test]
    fn a_wait_seen_in_the_read_conversation_rests_as_working() {
        // Seen before it started: the read conversation.
        let chat = status();
        chat.set_reading(Some("c1".into()), 1);
        chat.observe(&approval("call-1"), 2);
        let seen = entry(&chat);
        assert_eq!(
            (seen.status, seen.wait_seq, seen.prompt),
            (Working, 1, None)
        );

        // Seen while it waits, then a blur and the same call again.
        let chat = status();
        let mut changes = chat.subscribe().unwrap();
        chat.observe(&approval("call-1"), 1);
        assert_eq!(changes.try_recv().unwrap().status, NeedsApproval);
        chat.set_reading(Some("c1".into()), 2);
        assert_eq!(changes.try_recv().unwrap().status, Working);
        chat.set_reading(None, 3);
        chat.observe(&approval("call-1"), 4);
        chat.set_reading(Some("c1".into()), 5);
        assert!(changes.try_recv().is_err(), "the seen wait does not move");
        assert_eq!(entry(&chat).status, Working);

        // Its answer still ends it, and the next call waits again.
        chat.set_reading(None, 6);
        chat.observe(
            &ChatEvent {
                call_id: Some("call-1"),
                status: Some("approved"),
                ..event("tool_result")
            },
            7,
        );
        chat.observe(&approval("call-2"), 8);
        let next = entry(&chat);
        assert_eq!((next.status, next.wait_seq), (NeedsApproval, 2));
    }

    #[test]
    fn json_events_need_a_conversation_and_a_kind() {
        let value = serde_json::json!({
            "conversationId": "c1",
            "kind": "tool_call",
            "callId": "call-1",
            "status": "awaiting_approval",
            "toolKind": "shell",
            "command": "ls",
            "text": "x",
        });
        let event = ChatEvent::from_json(&value).unwrap();
        assert_eq!(
            (
                event.conversation_id,
                event.kind,
                event.call_id,
                event.status
            ),
            ("c1", "tool_call", Some("call-1"), Some("awaiting_approval"))
        );
        assert_eq!(
            (event.tool_kind, event.command, event.text),
            (Some("shell"), Some("ls"), Some("x"))
        );
        assert!(ChatEvent::from_json(&serde_json::json!({ "kind": "done" })).is_none());
        assert!(ChatEvent::from_json(&serde_json::json!({ "conversationId": "c1" })).is_none());
    }

    #[test]
    fn agent_kinds_follow_the_backend_then_the_model() {
        for (backend, model, kind) in [
            (Some("claude_session"), "gpt-5", "claude"),
            (Some("codex_session"), "", "codex"),
            (Some("zai_session"), "", "zai"),
            (Some("acp_session"), "claude-opus", ""),
            (None, "claude-sonnet-4-5", "claude"),
            (None, "gpt-5.2-codex", "codex"),
            (None, "GLM-4.6", "zai"),
            (None, "llama", ""),
        ] {
            assert_eq!(chat_agent_kind(backend, model), kind, "{backend:?} {model}");
        }
    }
}
