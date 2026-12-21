//! The terminal side of the gateway: a [`HostBackend`] over `TerminalManager`.
//!
//! - The pane list comes from the live sessions of `TerminalManager` (section 8.6).
//! - The output comes from the terminal tap, with the sequence numbers of the ring.
//! - Snapshots and replays come from the app-side ring (section 8.8).
//! - Input goes through the same backend as the `terminal_write` command.
//!   Input with a line break also updates the conversation time, like `terminal_write`.
//! - Claude Code and Codex CLI panes always use bracketed paste (section 8.8).
//!
//! The engine calls `snapshot`, `replay_since`, `write`, `bracketed_paste`, and `panes`
//! in `spawn_blocking`.
//! The tap runs on terminal reader threads, so it only sends to channels and never waits.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use halv_remote::host::{Chunk, HostBackend, OutputEvent, Replay, Snapshot, WriteError};
use halv_remote::rpc::{AgentStatus, AttentionRequested, HostInfo, Pane, PaneKind, PaneState};
use tokio::sync::{broadcast, mpsc};

use super::agent_bridge::remote_status;
use super::attention::{allowed, notification, Attention};
use super::chat_attention::{ChatStatusSource, CHAT_SESSION_PREFIX};
use super::gateway::RemoteSettings;
use crate::agent_status::AgentStatusEntry;
use crate::terminal::{
    RemoteRing, TerminalManager, TerminalSession, TerminalTap, TerminalTapEvent,
};

/// The capacity of the output channel. A slow reader gets a new snapshot when it falls behind.
const OUTPUT_CHANNEL_CAPACITY: usize = 1024;
/// The capacity of the pane change channel. The engine merges queued changes.
const PANE_CHANGE_CAPACITY: usize = 16;
/// Output alone changes the pane list (`lastOutputAt`) at most this often for one pane.
const OUTPUT_NOTICE_INTERVAL: Duration = Duration::from_secs(10);
/// Remote input updates one conversation at most this often.
/// It follows `CONVERSATION_ACTIVITY_THROTTLE` of `terminal_write`.
const CONVERSATION_ACTIVITY_THROTTLE: Duration = Duration::from_secs(5);

/// The terminal sessions of the app. `TerminalManager` is the real source. Tests use a fake.
pub(crate) trait TerminalSource: Send + Sync + 'static {
    /// Returns the live sessions.
    fn sessions(&self) -> Vec<TerminalSession>;
    /// Returns a live session, or `None` when it does not exist.
    fn find_session(&self, session_id: &str) -> Option<TerminalSession>;
    /// Returns the full ring of a session.
    fn ring_snapshot(&self, session_id: &str) -> Option<RemoteRing>;
    /// Returns the ring output after `after`, or `None` when the ring lost part of it.
    fn ring_since(&self, session_id: &str, after: u64) -> Option<RemoteRing>;
    /// Writes input to a session.
    fn write(&self, session_id: &str, data: &[u8]) -> Result<(), String>;
    /// Sets or removes the output tap.
    fn install_tap(&self, tap: Option<TerminalTap>);
}

impl TerminalSource for TerminalManager {
    fn sessions(&self) -> Vec<TerminalSession> {
        self.list()
    }

    fn find_session(&self, session_id: &str) -> Option<TerminalSession> {
        self.session(session_id).ok()
    }

    fn ring_snapshot(&self, session_id: &str) -> Option<RemoteRing> {
        self.remote_ring_snapshot(session_id)
    }

    fn ring_since(&self, session_id: &str, after: u64) -> Option<RemoteRing> {
        self.remote_ring_since(session_id, after)
    }

    fn write(&self, session_id: &str, data: &[u8]) -> Result<(), String> {
        self.remote_write(session_id, data)
    }

    fn install_tap(&self, tap: Option<TerminalTap>) {
        crate::terminal::set_terminal_tap(tap);
    }
}

/// Records the activity of a conversation after remote input.
///
/// The app updates the conversation time and sends `conversation-activity`,
/// like the `terminal_write` command. The backend limits the calls for each conversation.
pub(crate) trait ConversationActivity: Send + Sync + 'static {
    /// Records new activity of the conversation.
    fn touch(&self, conversation_id: &str);
}

/// The agent status of the panes (section 8.6, capability `agent-status.v1`).
///
/// `agent_bridge::DesktopAgentStatus` connects the desktop `agent_status` module here.
/// It keys statuses by the terminal session id.
pub(crate) trait AgentStatusSource: Send + Sync + 'static {
    /// Returns true when the source reports statuses. The host then adds `agent-status.v1`.
    fn available(&self) -> bool;
    /// Returns the current statuses keyed by terminal session id.
    fn snapshot(&self) -> Vec<AgentStatusEntry>;
    /// Returns a receiver that gets a value after each status change.
    fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>>;
}

/// An agent status source that reports nothing. Tests use it.
#[cfg(test)]
pub(crate) struct NoAgentStatus;

#[cfg(test)]
impl AgentStatusSource for NoAgentStatus {
    fn available(&self) -> bool {
        false
    }

    fn snapshot(&self) -> Vec<AgentStatusEntry> {
        Vec::new()
    }

    fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>> {
        None
    }
}

/// A chat status source that reports nothing. Tests use it.
#[cfg(test)]
pub(crate) struct NoChatStatus;

#[cfg(test)]
impl ChatStatusSource for NoChatStatus {
    fn snapshot(&self) -> Vec<AgentStatusEntry> {
        Vec::new()
    }

    fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>> {
        None
    }

    fn describe(&self, _conversation_id: &str) -> Option<super::chat_attention::ChatInfo> {
        None
    }
}

/// Maps the `agent_kind` of a terminal session to the pane kind of the contract.
///
/// A session without an agent is a shell. Halv calls the GLM lane `zai`.
/// A kind that the contract does not name keeps its own text.
pub(crate) fn pane_kind(agent_kind: Option<&str>) -> PaneKind {
    match agent_kind.map(str::trim).filter(|kind| !kind.is_empty()) {
        None => PaneKind::Shell,
        Some("zai") => PaneKind::Glm,
        Some(kind) => PaneKind::from(kind),
    }
}

/// Returns true for an agent kind whose TUI always turns on bracketed paste:
/// Claude Code and Codex CLI.
pub(crate) fn always_bracketed_paste(agent_kind: Option<&str>) -> bool {
    matches!(pane_kind(agent_kind), PaneKind::Claude | PaneKind::Codex)
}

/// Returns true when terminal input submits a line, as in `terminal_write`.
fn input_marks_activity(data: &[u8]) -> bool {
    data.iter().any(|byte| matches!(byte, b'\r' | b'\n'))
}

/// The product name of an agent kind, for a pane without a title.
/// It follows `AgentKind::display_name` in `agent_sessions`.
fn agent_display_name(agent_kind: &str) -> Option<&'static str> {
    Some(match agent_kind {
        "antigravity" => "Antigravity CLI",
        "claude" => "Claude Code",
        "codex" => "Codex CLI",
        "gemini" => "Gemini CLI",
        "grok" => "Grok",
        "kimi" => "Kimi Code",
        "zai" => "GLM Coding Plan",
        _ => return None,
    })
}

/// Returns the pane title: the user title, else the agent name, else the shell name.
pub(crate) fn pane_title(session: &TerminalSession) -> String {
    if let Some(title) = session.title.as_deref().map(str::trim) {
        if !title.is_empty() {
            return title.to_string();
        }
    }
    if let Some(name) = session.agent_kind.as_deref().and_then(agent_display_name) {
        return name.to_string();
    }
    std::path::Path::new(&session.shell)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Terminal")
        .to_string()
}

fn non_empty(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// Maps a terminal session to a pane of the contract.
pub(crate) fn pane_from_session(
    session: &TerminalSession,
    last_output_at: Option<u64>,
    status: Option<AgentStatus>,
) -> Pane {
    let running = session.status == "running";
    Pane {
        session: session.id.clone(),
        title: pane_title(session),
        kind: pane_kind(session.agent_kind.as_deref()),
        project: non_empty(&session.project_name),
        cwd: non_empty(&session.cwd),
        cols: session.cols,
        rows: session.rows,
        state: if running {
            PaneState::Running
        } else {
            PaneState::Exited
        },
        exit_code: if running { None } else { session.exit_code },
        last_output_at,
        status,
    }
}

/// The output time of a pane, and the last time that output alone changed the pane list.
struct Activity {
    last_output_at_ms: u64,
    last_notice: Instant,
}

/// The [`HostBackend`] of the gateway.
pub(crate) struct GatewayBackend {
    terminals: Arc<dyn TerminalSource>,
    agent_status: Arc<dyn AgentStatusSource>,
    /// The status of chat conversations, keyed `chat:<conversationId>`.
    chat_status: Arc<dyn ChatStatusSource>,
    attention_enabled: Arc<AtomicBool>,
    /// Holds the kinds of notifications that the user wants on the phone.
    settings: Arc<dyn RemoteSettings>,
    attention: broadcast::Sender<AttentionRequested>,
    removed: mpsc::UnboundedSender<String>,
    conversations: Arc<dyn ConversationActivity>,
    host_info: HostInfo,
    output: broadcast::Sender<OutputEvent>,
    pane_changes: broadcast::Sender<()>,
    activity: Mutex<HashMap<String, Activity>>,
    /// The last time that remote input updated each conversation.
    conversation_touches: Mutex<HashMap<String, Instant>>,
}

impl GatewayBackend {
    pub(crate) fn new(
        terminals: Arc<dyn TerminalSource>,
        agent_status: Arc<dyn AgentStatusSource>,
        chat_status: Arc<dyn ChatStatusSource>,
        attention_enabled: Arc<AtomicBool>,
        settings: Arc<dyn RemoteSettings>,
        conversations: Arc<dyn ConversationActivity>,
        host_info: HostInfo,
    ) -> Arc<GatewayBackend> {
        let (output, _) = broadcast::channel(OUTPUT_CHANNEL_CAPACITY);
        let (pane_changes, _) = broadcast::channel(PANE_CHANGE_CAPACITY);
        let (removed, removals) = mpsc::unbounded_channel();
        let backend = Arc::new(GatewayBackend {
            attention_enabled,
            settings,
            attention: broadcast::channel(64).0,
            removed,
            terminals,
            agent_status,
            chat_status,
            conversations,
            host_info,
            output,
            pane_changes,
            activity: Mutex::new(HashMap::new()),
            conversation_touches: Mutex::new(HashMap::new()),
        });
        let changes = backend.agent_status.subscribe();
        let chat_changes = backend.chat_status.subscribe();
        if changes.is_some() || chat_changes.is_some() {
            forward_agent_status_changes(Arc::downgrade(&backend), changes, chat_changes, removals);
        }
        backend
    }

    /// Sends the due notifications of the panes and the chat conversations.
    /// It is the only place that broadcasts `attention.requested`.
    fn send_due_attention(&self, attention: &mut Attention) {
        let mut entries = self.agent_status.snapshot();
        entries.extend(self.chat_status.snapshot());
        for entry in attention.due(Instant::now(), &entries) {
            let target = match entry.session_id.strip_prefix(CHAT_SESSION_PREFIX) {
                Some(conversation_id) => self
                    .chat_status
                    .describe(conversation_id)
                    .map(|chat| (chat.agent_kind, chat.title)),
                None => self.terminals.find_session(&entry.session_id).map(|pane| {
                    (
                        pane.agent_kind.clone().unwrap_or_default(),
                        pane_title(&pane),
                    )
                }),
            };
            if let Some((agent_kind, title)) = target {
                self.broadcast_attention(notification(
                    entry,
                    &agent_kind,
                    &title,
                    halv_remote::unix_time_ms(),
                ));
            }
        }
    }

    /// Sends one notification to the connected phones. Every source of
    /// `attention.requested` goes through here, so `mobileAttention` and the
    /// kinds that the user turned off in Settings > Mobile apply to all of them.
    /// Both are read now, so a change applies without a reconnect.
    /// Turning `mobileAttention` off hides the switches but keeps the saved
    /// kinds: they are the user's choice and apply again when the flag returns.
    fn broadcast_attention(&self, request: AttentionRequested) {
        if !self.attention_enabled()
            || self.attention.receiver_count() == 0
            || !allowed(&self.settings.attention_kinds(), &request.kind)
        {
            return;
        }
        let _ = self.attention.send(request);
    }

    /// Returns a tap that forwards terminal events to this backend.
    /// The tap holds a weak reference, so it never keeps a stopped gateway alive.
    pub(crate) fn tap(self: &Arc<Self>) -> TerminalTap {
        let backend = Arc::downgrade(self);
        Arc::new(move |event| {
            if let Some(backend) = backend.upgrade() {
                backend.on_terminal_event(event);
            }
        })
    }

    /// Asks the engine to read the pane list again.
    pub(crate) fn notify_panes(&self) {
        let _ = self.pane_changes.send(());
    }

    fn activity(&self) -> std::sync::MutexGuard<'_, HashMap<String, Activity>> {
        self.activity
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Converts a tap event to an engine event. It never waits.
    pub(crate) fn on_terminal_event(&self, event: TerminalTapEvent<'_>) {
        match event {
            TerminalTapEvent::Data {
                session_id,
                sequence,
                data,
            } => {
                let _ = self.output.send(OutputEvent::Data {
                    session: session_id.to_string(),
                    seq: sequence,
                    data: Arc::from(data.as_bytes()),
                });
                if self.record_output(session_id) {
                    self.notify_panes();
                }
            }
            TerminalTapEvent::Exit {
                session_id,
                exit_code,
                signal,
            } => {
                let _ = self.output.send(OutputEvent::Exit {
                    session: session_id.to_string(),
                    code: exit_code,
                    signal: signal.map(str::to_string),
                });
                self.notify_panes();
            }
            TerminalTapEvent::Resized {
                session_id,
                cols,
                rows,
            } => {
                let _ = self.output.send(OutputEvent::Resized {
                    session: session_id.to_string(),
                    cols,
                    rows,
                });
                self.notify_panes();
            }
            TerminalTapEvent::Removed { session_id } => {
                let _ = self.removed.send(session_id.to_owned());
                self.activity().remove(session_id);
                let _ = self.output.send(OutputEvent::Closed {
                    session: session_id.to_string(),
                });
                self.notify_panes();
            }
            TerminalTapEvent::Changed => self.notify_panes(),
        }
    }

    /// Records the output time. Returns true when the pane list must change now:
    /// for the first output of a pane, and then at most once per interval.
    fn record_output(&self, session_id: &str) -> bool {
        let now_ms = halv_remote::unix_time_ms();
        let now = Instant::now();
        let mut activity = self.activity();
        match activity.get_mut(session_id) {
            Some(entry) => {
                entry.last_output_at_ms = now_ms;
                if now.duration_since(entry.last_notice) >= OUTPUT_NOTICE_INTERVAL {
                    entry.last_notice = now;
                    true
                } else {
                    false
                }
            }
            None => {
                activity.insert(
                    session_id.to_string(),
                    Activity {
                        last_output_at_ms: now_ms,
                        last_notice: now,
                    },
                );
                true
            }
        }
    }

    /// Returns true when remote input must update the conversation now:
    /// for the first input, and then at most once per interval.
    fn mark_conversation_activity(&self, conversation_id: &str) -> bool {
        let now = Instant::now();
        let mut touches = self
            .conversation_touches
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if touches
            .get(conversation_id)
            .is_some_and(|last| now.duration_since(*last) < CONVERSATION_ACTIVITY_THROTTLE)
        {
            return false;
        }
        touches.insert(conversation_id.to_string(), now);
        true
    }
}

/// Waits for the next change of a source. A source without changes never resolves.
async fn next_change(
    changes: &mut Option<broadcast::Receiver<AgentStatusEntry>>,
) -> Result<AgentStatusEntry, broadcast::error::RecvError> {
    match changes {
        Some(changes) => changes.recv().await,
        None => std::future::pending().await,
    }
}

fn forward_agent_status_changes(
    backend: Weak<GatewayBackend>,
    mut changes: Option<broadcast::Receiver<AgentStatusEntry>>,
    mut chat_changes: Option<broadcast::Receiver<AgentStatusEntry>>,
    mut removals: mpsc::UnboundedReceiver<String>,
) {
    tokio::spawn(async move {
        let mut attention = Attention::default();
        loop {
            let deadline = attention.next_deadline();
            tokio::select! {
                removed = removals.recv() => match removed {
                    Some(id) => attention.forget(&id),
                    None => return,
                },
                change = next_change(&mut changes) => {
                    let Some(backend) = backend.upgrade() else { return };
                    backend.notify_panes();
                    match change {
                        Ok(entry) => attention.update(&entry, Instant::now()),
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            for entry in backend.agent_status.snapshot() {
                                attention.update(&entry, Instant::now());
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => return,
                    }
                }
                // A chat conversation is no pane, so the pane list stays.
                change = next_change(&mut chat_changes) => {
                    let Some(backend) = backend.upgrade() else { return };
                    match change {
                        Ok(entry) => attention.update(&entry, Instant::now()),
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            for entry in backend.chat_status.snapshot() {
                                attention.update(&entry, Instant::now());
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => chat_changes = None,
                    }
                }
                () = async {
                    match deadline {
                        Some(at) => tokio::time::sleep_until(at.into()).await,
                        None => std::future::pending().await,
                    }
                } => {
                    let Some(backend) = backend.upgrade() else { return };
                    backend.send_due_attention(&mut attention);
                }
            }
        }
    });
}

impl HostBackend for GatewayBackend {
    fn host_info(&self) -> HostInfo {
        self.host_info.clone()
    }

    fn agent_status(&self) -> bool {
        self.agent_status.available()
    }

    fn attention_enabled(&self) -> bool {
        self.attention_enabled.load(Ordering::Relaxed)
    }

    fn attention(&self) -> Option<broadcast::Receiver<AttentionRequested>> {
        Some(self.attention.subscribe())
    }

    fn panes(&self) -> Vec<Pane> {
        let sessions = self.terminals.sessions();
        let entries = self.agent_status.snapshot();
        let output_times: HashMap<String, u64> = self
            .activity()
            .iter()
            .map(|(session, entry)| (session.clone(), entry.last_output_at_ms))
            .collect();
        sessions
            .iter()
            .map(|session| {
                let last_output_at = output_times.get(&session.id).copied();
                let status = entries
                    .iter()
                    .find(|entry| entry.session_id == session.id)
                    .map(remote_status);
                pane_from_session(session, last_output_at, status)
            })
            .collect()
    }

    fn pane_changes(&self) -> broadcast::Receiver<()> {
        self.pane_changes.subscribe()
    }

    fn snapshot(&self, session: &str) -> Option<Snapshot> {
        let ring = self.terminals.ring_snapshot(session)?;
        Some(Snapshot {
            seq: ring.sequence,
            cols: ring.cols,
            rows: ring.rows,
            data: ring.data.into_bytes(),
        })
    }

    fn replay_since(&self, session: &str, after_seq: u64) -> Option<Replay> {
        let ring = self.terminals.ring_since(session, after_seq)?;
        // The ring joins the chunks after `after_seq`. The joined output keeps the
        // sequence number of the newest chunk, so the device acknowledges all of it.
        let chunks = if ring.data.is_empty() || ring.sequence <= after_seq {
            Vec::new()
        } else {
            vec![Chunk {
                seq: ring.sequence,
                data: ring.data.into_bytes(),
            }]
        };
        Some(Replay {
            cols: ring.cols,
            rows: ring.rows,
            chunks,
        })
    }

    fn output(&self) -> broadcast::Receiver<OutputEvent> {
        self.output.subscribe()
    }

    fn write(&self, session: &str, data: &[u8]) -> Result<(), WriteError> {
        let Some(record) = self.terminals.find_session(session) else {
            return Err(WriteError::NotFound);
        };
        self.terminals
            .write(session, data)
            .map_err(WriteError::Failed)?;
        if input_marks_activity(data) {
            if let Some(conversation_id) = record.conversation_id.as_deref() {
                if self.mark_conversation_activity(conversation_id) {
                    self.conversations.touch(conversation_id);
                }
            }
        }
        Ok(())
    }

    /// Claude Code and Codex CLI always turn on bracketed paste. Without this value, the
    /// engine reads the mode from the output, and a mode switch that left the ring is lost.
    /// Other panes return `None`, so the engine follows the output (section 8.8).
    fn bracketed_paste(&self, session: &str) -> Option<bool> {
        let record = self.terminals.find_session(session)?;
        always_bracketed_paste(record.agent_kind.as_deref()).then_some(true)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::preferences::RemoteAttentionKinds;
    use halv_remote::rpc::AttentionKind;
    use halv_supervisor::ScrollbackRing;

    /// A fake `TerminalManager`: sessions with a real scrollback ring.
    #[derive(Default)]
    pub(crate) struct FakeTerminals {
        sessions: Mutex<Vec<(TerminalSession, ScrollbackRing)>>,
        pub(crate) writes: Mutex<Vec<(String, Vec<u8>)>>,
        tap: Mutex<Option<TerminalTap>>,
    }

    pub(crate) fn session(id: &str, agent_kind: Option<&str>) -> TerminalSession {
        TerminalSession {
            id: id.to_string(),
            title: None,
            project_id: Some(1),
            conversation_id: None,
            project_name: "halv".to_string(),
            cwd: "/Users/demo/halv".to_string(),
            shell: "/bin/zsh".to_string(),
            pid: 42,
            execution_profile: "full_access".to_string(),
            agent_kind: agent_kind.map(str::to_string),
            status: "running".to_string(),
            cols: 100,
            rows: 30,
            started_at: "2026-10-14T00:00:00Z".to_string(),
            exited_at: None,
            exit_code: None,
            signal: None,
            continued_from: None,
            shell_tab_id: None,
        }
    }

    impl FakeTerminals {
        pub(crate) fn add(&self, session: TerminalSession) {
            self.sessions
                .lock()
                .unwrap()
                .push((session, ScrollbackRing::new(256 * 1024)));
        }

        /// Appends output to the ring, then sends it through the tap, like `TerminalManager`.
        pub(crate) fn push_output(&self, session_id: &str, data: &str) -> u64 {
            let sequence = {
                let mut sessions = self.sessions.lock().unwrap();
                let (_, ring) = sessions
                    .iter_mut()
                    .find(|(session, _)| session.id == session_id)
                    .expect("a known session");
                ring.append(data.as_bytes()).expect("complete UTF-8").0
            };
            self.send_tap(TerminalTapEvent::Data {
                session_id,
                sequence,
                data,
            });
            sequence
        }

        pub(crate) fn send_tap(&self, event: TerminalTapEvent<'_>) {
            let tap = self.tap.lock().unwrap().clone();
            if let Some(tap) = tap {
                tap(event);
            }
        }

        pub(crate) fn has_tap(&self) -> bool {
            self.tap.lock().unwrap().is_some()
        }
    }

    impl TerminalSource for FakeTerminals {
        fn sessions(&self) -> Vec<TerminalSession> {
            self.sessions
                .lock()
                .unwrap()
                .iter()
                .map(|(session, _)| session.clone())
                .collect()
        }

        fn find_session(&self, session_id: &str) -> Option<TerminalSession> {
            self.sessions
                .lock()
                .unwrap()
                .iter()
                .find(|(session, _)| session.id == session_id)
                .map(|(session, _)| session.clone())
        }

        fn ring_snapshot(&self, session_id: &str) -> Option<RemoteRing> {
            let sessions = self.sessions.lock().unwrap();
            let (session, ring) = sessions
                .iter()
                .find(|(session, _)| session.id == session_id)?;
            let (sequence, data) = ring.snapshot(None);
            Some(RemoteRing {
                sequence,
                cols: session.cols,
                rows: session.rows,
                data,
            })
        }

        fn ring_since(&self, session_id: &str, after: u64) -> Option<RemoteRing> {
            let sessions = self.sessions.lock().unwrap();
            let (session, ring) = sessions
                .iter()
                .find(|(session, _)| session.id == session_id)?;
            let (sequence, data) = crate::terminal::ring_since(ring, after)?;
            Some(RemoteRing {
                sequence,
                cols: session.cols,
                rows: session.rows,
                data,
            })
        }

        fn write(&self, session_id: &str, data: &[u8]) -> Result<(), String> {
            self.writes
                .lock()
                .unwrap()
                .push((session_id.to_string(), data.to_vec()));
            Ok(())
        }

        fn install_tap(&self, tap: Option<TerminalTap>) {
            *self.tap.lock().unwrap() = tap;
        }
    }

    /// Records the conversations that remote input touched.
    #[derive(Default)]
    pub(crate) struct RecordingActivity {
        pub(crate) touched: Mutex<Vec<String>>,
    }

    impl ConversationActivity for RecordingActivity {
        fn touch(&self, conversation_id: &str) {
            self.touched
                .lock()
                .unwrap()
                .push(conversation_id.to_string());
        }
    }

    fn backend_for(
        terminals: &Arc<FakeTerminals>,
    ) -> (Arc<GatewayBackend>, Arc<RecordingActivity>) {
        let activity = Arc::new(RecordingActivity::default());
        let backend = GatewayBackend::new(
            terminals.clone(),
            Arc::new(NoAgentStatus),
            Arc::new(NoChatStatus),
            Arc::new(AtomicBool::new(false)),
            Arc::new(KindSettings::default()),
            activity.clone(),
            host_info(),
        );
        (backend, activity)
    }

    /// Settings that hold only the notification kinds. The test changes them live.
    #[derive(Default)]
    pub(crate) struct KindSettings(pub(crate) Mutex<RemoteAttentionKinds>);

    impl RemoteSettings for KindSettings {
        fn enabled(&self) -> bool {
            true
        }

        fn relay_url(&self) -> Option<String> {
            None
        }

        fn set_enabled(&self, _enabled: bool) -> Result<(), String> {
            Ok(())
        }

        fn set_relay_url(&self, _relay_url: Option<String>) -> Result<(), String> {
            Ok(())
        }

        fn attention_kinds(&self) -> RemoteAttentionKinds {
            *self.0.lock().unwrap()
        }
    }

    fn host_info() -> HostInfo {
        HostInfo {
            name: "Studio Mac".to_string(),
            app: "halv-desktop/0.7.1".to_string(),
            os: "macos".to_string(),
        }
    }

    #[test]
    fn due_attention_checks_the_live_flag_and_kinds_before_broadcast() {
        use crate::agent_status::{AgentStatus, StatusSource};

        struct Status(Mutex<AgentStatusEntry>);

        impl AgentStatusSource for Status {
            fn available(&self) -> bool {
                true
            }

            fn snapshot(&self) -> Vec<AgentStatusEntry> {
                vec![self.0.lock().unwrap().clone()]
            }

            fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>> {
                None
            }
        }

        let terminals = Arc::new(FakeTerminals::default());
        terminals.add(session("pane", Some("codex")));
        let status = Arc::new(Status(Mutex::new(AgentStatusEntry {
            session_id: "pane".into(),
            status: AgentStatus::NeedsApproval,
            reason: None,
            updated_at: 0,
            unread: true,
            wait_seq: 1,
            turn_seq: 1,
            source: StatusSource::Hook,
            prompt: None,
            stop_failure: None,
        })));
        let enabled = Arc::new(AtomicBool::new(false));
        let settings = Arc::new(KindSettings::default());
        let backend = GatewayBackend::new(
            terminals,
            status.clone(),
            Arc::new(NoChatStatus),
            enabled.clone(),
            settings.clone(),
            Arc::new(RecordingActivity::default()),
            host_info(),
        );
        let mut receiver = backend.attention().unwrap();
        let mut attention = Attention::default();
        let mut send_due = || {
            attention.update(
                &status.snapshot()[0],
                Instant::now() - Duration::from_secs(2),
            );
            assert!(attention.next_deadline().unwrap() <= Instant::now());
            backend.send_due_attention(&mut attention);
        };

        assert!(!backend.attention_enabled());
        send_due();
        assert_eq!(
            receiver.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        );

        enabled.store(true, Ordering::Relaxed);
        status.0.lock().unwrap().wait_seq += 1;
        send_due();
        assert_eq!(receiver.try_recv().unwrap().session, "pane");

        // The same subscription follows the switches: no reconnect.
        let set_kinds = |approvals_and_questions, finished_turns, failed_turns| {
            *settings.0.lock().unwrap() = RemoteAttentionKinds {
                approvals_and_questions,
                finished_turns,
                failed_turns,
            };
        };
        let next = |status_now: AgentStatus| {
            let mut entry = status.0.lock().unwrap();
            entry.status = status_now;
            entry.wait_seq += 1;
            entry.turn_seq += 1;
        };
        let cases = [
            (AgentStatus::NeedsApproval, (false, true, true), None),
            (AgentStatus::NeedsInput, (false, true, true), None),
            (
                AgentStatus::NeedsApproval,
                (true, false, false),
                Some(AttentionKind::Approval),
            ),
            (AgentStatus::Done, (true, false, true), None),
            (
                AgentStatus::Done,
                (false, true, false),
                Some(AttentionKind::TurnDone),
            ),
            (AgentStatus::Failed, (true, true, false), None),
            (
                AgentStatus::Failed,
                (false, false, true),
                Some(AttentionKind::Failed),
            ),
        ];
        for (status_now, (a, b, c), expected) in cases {
            set_kinds(a, b, c);
            next(status_now);
            send_due();
            match expected {
                Some(kind) => assert_eq!(receiver.try_recv().unwrap().kind, kind),
                None => assert_eq!(
                    receiver.try_recv(),
                    Err(broadcast::error::TryRecvError::Empty),
                    "{status_now:?} with {a} {b} {c}"
                ),
            }
        }
    }

    #[test]
    fn a_saved_kind_choice_outlives_the_flag_going_off_and_on() {
        use crate::agent_status::{AgentStatus, StatusSource};

        struct Status(Mutex<AgentStatusEntry>);

        impl AgentStatusSource for Status {
            fn available(&self) -> bool {
                true
            }

            fn snapshot(&self) -> Vec<AgentStatusEntry> {
                vec![self.0.lock().unwrap().clone()]
            }

            fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>> {
                None
            }
        }

        let terminals = Arc::new(FakeTerminals::default());
        terminals.add(session("pane", Some("codex")));
        let status = Arc::new(Status(Mutex::new(AgentStatusEntry {
            session_id: "pane".into(),
            status: AgentStatus::NeedsApproval,
            reason: None,
            updated_at: 0,
            unread: true,
            wait_seq: 1,
            turn_seq: 1,
            source: StatusSource::Hook,
            prompt: None,
            stop_failure: None,
        })));
        let enabled = Arc::new(AtomicBool::new(true));
        // Saved while the flag was on: approvals and questions off.
        let saved = RemoteAttentionKinds {
            approvals_and_questions: false,
            finished_turns: true,
            failed_turns: true,
        };
        let settings = Arc::new(KindSettings(Mutex::new(saved)));
        let backend = GatewayBackend::new(
            terminals,
            status.clone(),
            Arc::new(NoChatStatus),
            enabled.clone(),
            settings.clone(),
            Arc::new(RecordingActivity::default()),
            host_info(),
        );
        let mut receiver = backend.attention().unwrap();
        let mut attention = Attention::default();
        let mut send = |status_now: AgentStatus| {
            {
                let mut entry = status.0.lock().unwrap();
                entry.status = status_now;
                entry.wait_seq += 1;
                entry.turn_seq += 1;
            }
            attention.update(
                &status.snapshot()[0],
                Instant::now() - Duration::from_secs(2),
            );
            backend.send_due_attention(&mut attention);
            receiver.try_recv().ok().map(|request| request.kind)
        };

        // Flag off: nothing reaches the phone, whatever the kind.
        enabled.store(false, Ordering::Relaxed);
        assert_eq!(send(AgentStatus::NeedsApproval), None);
        assert_eq!(send(AgentStatus::Done), None);
        // The backend never rewrites the saved choice.
        assert_eq!(settings.attention_kinds(), saved);

        // Flag back on: the saved "off" still filters, the rest still sends.
        enabled.store(true, Ordering::Relaxed);
        assert_eq!(send(AgentStatus::NeedsApproval), None);
        assert_eq!(send(AgentStatus::NeedsInput), None);
        assert_eq!(send(AgentStatus::Done), Some(AttentionKind::TurnDone));
        assert_eq!(send(AgentStatus::Failed), Some(AttentionKind::Failed));
    }

    mod chat {
        use super::*;
        use crate::remote::chat_attention::{ChatEvent, ChatInfo, ChatStatus};
        use halv_remote::rpc::AttentionKind;

        /// The real chat status, without the change loop: the test drives `Attention`.
        struct Chats(ChatStatus);

        impl ChatStatusSource for Chats {
            fn snapshot(&self) -> Vec<AgentStatusEntry> {
                self.0.snapshot()
            }

            fn subscribe(&self) -> Option<broadcast::Receiver<AgentStatusEntry>> {
                None
            }

            fn describe(&self, conversation_id: &str) -> Option<ChatInfo> {
                self.0.describe(conversation_id)
            }
        }

        fn describe(conversation_id: &str) -> Option<ChatInfo> {
            (conversation_id == "c1").then(|| ChatInfo {
                agent_kind: "claude".into(),
                title: "Fix login".into(),
            })
        }

        struct Harness {
            chats: Arc<Chats>,
            enabled: Arc<AtomicBool>,
            settings: Arc<KindSettings>,
            backend: Arc<GatewayBackend>,
            attention: Attention,
        }

        impl Harness {
            fn new() -> Harness {
                let chats = Arc::new(Chats(ChatStatus::new(describe)));
                let enabled = Arc::new(AtomicBool::new(true));
                let settings = Arc::new(KindSettings::default());
                let backend = GatewayBackend::new(
                    Arc::new(FakeTerminals::default()),
                    Arc::new(NoAgentStatus),
                    chats.clone(),
                    enabled.clone(),
                    settings.clone(),
                    Arc::new(RecordingActivity::default()),
                    host_info(),
                );
                Harness {
                    chats,
                    enabled,
                    settings,
                    backend,
                    attention: Attention::default(),
                }
            }

            fn set_kinds(
                &self,
                approvals_and_questions: bool,
                finished_turns: bool,
                failed_turns: bool,
            ) {
                *self.settings.0.lock().unwrap() = RemoteAttentionKinds {
                    approvals_and_questions,
                    finished_turns,
                    failed_turns,
                };
            }

            /// Applies an event, as the change loop does, with its delay already over.
            fn observe(&mut self, event: ChatEvent<'_>) {
                self.chats.0.observe(&event, 0);
                for entry in self.chats.snapshot() {
                    self.attention
                        .update(&entry, Instant::now() - Duration::from_secs(2));
                }
            }

            fn send_due(&mut self) {
                self.backend.send_due_attention(&mut self.attention);
            }

            /// Feeds the snapshot to `Attention` as the change loop would at `at`.
            fn feed(&mut self, at: Instant) {
                for entry in self.chats.snapshot() {
                    self.attention.update(&entry, at);
                }
            }

            /// Applies an event that the change loop gets at `at`.
            fn observe_at(&mut self, event: ChatEvent<'_>, at: Instant) {
                self.chats.0.observe(&event, 0);
                self.feed(at);
            }

            /// The user reads `conversation` in a focused window from `at` on.
            fn read_at(&mut self, conversation: Option<&str>, at: Instant) {
                self.chats.0.set_reading(conversation.map(str::to_owned), 0);
                self.feed(at);
            }
        }

        /// A wait at 0 ms, checked at 2000 ms: the deadline is over at `send_due`.
        fn timeline() -> (Instant, Duration) {
            (
                Instant::now() - Duration::from_millis(2_000),
                Duration::from_millis(500),
            )
        }

        type Wait = fn(&str) -> ChatEvent<'_>;

        /// The two waits of a chat, with the kind that the phone gets for each.
        fn waits() -> [(Wait, AttentionKind); 2] {
            [
                (approval, AttentionKind::Approval),
                (question, AttentionKind::Question),
            ]
        }

        fn question(call_id: &str) -> ChatEvent<'_> {
            ChatEvent {
                tool_kind: Some("mcp_elicitation"),
                command: Some("github: Which repository?"),
                ..approval(call_id)
            }
        }

        fn event(kind: &str) -> ChatEvent<'_> {
            ChatEvent {
                conversation_id: "c1",
                kind,
                ..ChatEvent::default()
            }
        }

        fn approval(call_id: &str) -> ChatEvent<'_> {
            ChatEvent {
                call_id: Some(call_id),
                status: Some("awaiting_approval"),
                tool_kind: Some("shell"),
                command: Some("rm -rf build"),
                ..event("tool_call")
            }
        }

        fn sent(receiver: &mut broadcast::Receiver<AttentionRequested>) -> Vec<AttentionRequested> {
            std::iter::from_fn(|| receiver.try_recv().ok()).collect()
        }

        #[test]
        fn an_approval_notifies_once() {
            let mut chat = Harness::new();
            let mut receiver = chat.backend.attention().unwrap();
            chat.observe(approval("call-1"));
            chat.send_due();
            chat.observe(approval("call-1"));
            chat.send_due();
            let sent = sent(&mut receiver);
            assert_eq!(sent.len(), 1, "{sent:?}");
            assert_eq!(sent[0].session, "chat:c1");
            assert_eq!(sent[0].kind, AttentionKind::Approval);
            assert_eq!(sent[0].title, "Claude Code needs your approval");
            assert_eq!(sent[0].body, "Fix login · rm -rf build");
        }

        #[test]
        fn a_question_notifies_as_a_question() {
            let mut chat = Harness::new();
            let mut receiver = chat.backend.attention().unwrap();
            chat.observe(ChatEvent {
                tool_kind: Some("mcp_elicitation"),
                command: Some("github: Which repository?"),
                ..approval("call-1:elicitation:0")
            });
            chat.send_due();
            let sent = sent(&mut receiver);
            assert_eq!(sent.len(), 1, "{sent:?}");
            assert_eq!(sent[0].kind, AttentionKind::Question);
            assert_eq!(sent[0].title, "Claude Code has a question");
            assert_eq!(sent[0].body, "Fix login · github: Which repository?");
        }

        #[test]
        fn each_turn_end_notifies_once() {
            let mut chat = Harness::new();
            let mut receiver = chat.backend.attention().unwrap();
            chat.observe(event("done"));
            chat.send_due();
            chat.observe(event("conversation_updated"));
            chat.observe(event("done"));
            chat.send_due();
            let done = sent(&mut receiver);
            assert_eq!(done.len(), 2, "two turns: {done:?}");
            assert!(done.iter().all(|sent| sent.kind == AttentionKind::TurnDone));
            assert_eq!(done[0].title, "Claude Code finished");
            assert_eq!(done[0].body, "Fix login");

            // The same turn end, read again, is no new turn.
            chat.send_due();
            for entry in chat.chats.snapshot() {
                chat.attention
                    .update(&entry, Instant::now() - Duration::from_secs(2));
            }
            chat.send_due();
            assert!(sent(&mut receiver).is_empty());

            chat.observe(ChatEvent {
                text: Some("Rate limit reached"),
                ..event("error")
            });
            chat.send_due();
            let failed = sent(&mut receiver);
            assert_eq!(failed.len(), 1, "{failed:?}");
            assert_eq!(failed[0].kind, AttentionKind::Failed);
            assert_eq!(failed[0].title, "Claude Code failed");
        }

        #[test]
        fn a_user_stop_sends_nothing() {
            let mut chat = Harness::new();
            let mut receiver = chat.backend.attention().unwrap();
            chat.observe(ChatEvent {
                text: Some(crate::chat::CHAT_CANCELLED_MESSAGE),
                ..event("error")
            });
            chat.send_due();
            assert!(sent(&mut receiver).is_empty());
        }

        #[test]
        fn an_answer_or_a_look_before_the_delay_cancels() {
            let mut chat = Harness::new();
            let mut receiver = chat.backend.attention().unwrap();
            chat.observe(approval("call-1"));
            chat.observe(ChatEvent {
                call_id: Some("call-1"),
                status: Some("completed"),
                ..event("tool_result")
            });
            chat.send_due();
            assert!(sent(&mut receiver).is_empty(), "the answer came first");

            chat.observe(event("done"));
            chat.chats.0.set_reading(Some("c1".into()), 0);
            for entry in chat.chats.snapshot() {
                chat.attention.update(&entry, Instant::now());
            }
            chat.send_due();
            assert!(sent(&mut receiver).is_empty(), "the user looked first");
        }

        #[test]
        fn opening_the_chat_before_the_delay_cancels_a_wait() {
            for (wait, _) in waits() {
                let mut chat = Harness::new();
                let mut receiver = chat.backend.attention().unwrap();
                let (start, half) = timeline();
                chat.observe_at(wait("call-1"), start);
                chat.read_at(Some("c1"), start + half);
                chat.send_due();
                assert!(sent(&mut receiver).is_empty(), "the user saw the wait");
            }
        }

        #[test]
        fn a_wait_that_starts_in_the_read_chat_is_not_sent() {
            for (wait, _) in waits() {
                let mut chat = Harness::new();
                let mut receiver = chat.backend.attention().unwrap();
                let (start, half) = timeline();
                chat.read_at(Some("c1"), start);
                chat.observe_at(wait("call-1"), start + half);
                chat.read_at(None, start + half * 2);
                chat.send_due();
                assert!(sent(&mut receiver).is_empty(), "the user saw the wait");
            }
        }

        #[test]
        fn a_seen_wait_stays_quiet_after_a_blur_and_a_repeat() {
            for (wait, kind) in waits() {
                let mut chat = Harness::new();
                let mut receiver = chat.backend.attention().unwrap();
                let (start, half) = timeline();
                chat.observe_at(wait("call-1"), start);
                chat.read_at(Some("c1"), start + half);
                chat.read_at(None, start + half * 2);
                chat.observe_at(wait("call-1"), start + half * 2);
                chat.send_due();
                chat.feed(start);
                chat.send_due();
                assert!(sent(&mut receiver).is_empty(), "the same wait, seen before");

                // A new call is a new wait: the phone hears of it.
                chat.observe_at(wait("call-2"), start);
                chat.send_due();
                let sent = sent(&mut receiver);
                assert_eq!(sent.len(), 1, "{sent:?}");
                assert_eq!(sent[0].session, "chat:c1");
                assert_eq!(
                    sent[0].kind, kind,
                    "the kind that Settings > Mobile filters"
                );
            }
        }

        #[test]
        fn a_chat_notification_of_a_kind_turned_off_is_not_sent() {
            type Make = fn() -> ChatEvent<'static>;
            type Kinds = (bool, bool, bool);
            let failure = || ChatEvent {
                text: Some("Rate limit reached"),
                ..event("error")
            };
            // Each chat notification, with only its own kind turned off.
            let cases: [(Make, Kinds, AttentionKind); 4] = [
                (
                    || approval("call-1"),
                    (false, true, true),
                    AttentionKind::Approval,
                ),
                (
                    || question("call-1"),
                    (false, true, true),
                    AttentionKind::Question,
                ),
                (
                    || event("done"),
                    (true, false, true),
                    AttentionKind::TurnDone,
                ),
                (failure, (true, true, false), AttentionKind::Failed),
            ];
            for (make, (a, b, c), kind) in cases {
                let mut chat = Harness::new();
                let mut receiver = chat.backend.attention().unwrap();
                chat.set_kinds(a, b, c);
                chat.observe(make());
                chat.send_due();
                assert!(sent(&mut receiver).is_empty(), "{kind:?} is turned off");

                // The switch applies live: the next one of the same kind goes out.
                chat.set_kinds(true, true, true);
                chat.observe(event("conversation_updated"));
                chat.observe(match kind {
                    AttentionKind::Approval => approval("call-2"),
                    AttentionKind::Question => question("call-2"),
                    _ => make(),
                });
                chat.send_due();
                let sent = sent(&mut receiver);
                assert_eq!(sent.len(), 1, "{kind:?}: {sent:?}");
                assert_eq!(sent[0].session, "chat:c1");
                assert_eq!(sent[0].kind, kind);
            }
        }

        #[test]
        fn nothing_is_sent_with_the_flag_off_or_without_a_device() {
            let mut chat = Harness::new();
            chat.observe(approval("call-1"));
            chat.send_due();

            // A device that connects later does not get the old request.
            let mut receiver = chat.backend.attention().unwrap();
            chat.send_due();
            assert!(sent(&mut receiver).is_empty());

            chat.enabled.store(false, Ordering::Relaxed);
            chat.observe(approval("call-2"));
            chat.send_due();
            assert!(sent(&mut receiver).is_empty());
        }

        #[tokio::test]
        async fn the_change_loop_broadcasts_chat_attention() {
            let chats = Arc::new(ChatStatus::new(describe));
            let backend = GatewayBackend::new(
                Arc::new(FakeTerminals::default()),
                Arc::new(NoAgentStatus),
                chats.clone(),
                Arc::new(AtomicBool::new(true)),
                Arc::new(KindSettings::default()),
                Arc::new(RecordingActivity::default()),
                host_info(),
            );
            let mut receiver = backend.attention().unwrap();
            let mut panes = backend.pane_changes();
            chats.observe(&approval("call-1"), 0);
            let sent = tokio::time::timeout(Duration::from_secs(5), receiver.recv())
                .await
                .expect("the wait delay ends")
                .unwrap();
            assert_eq!(
                (sent.session.as_str(), sent.kind),
                ("chat:c1", AttentionKind::Approval)
            );
            assert!(panes.try_recv().is_err(), "a chat is no pane");
        }
    }

    #[test]
    fn agent_kinds_map_to_the_contract_strings() {
        let cases = [
            (None, "shell"),
            (Some(""), "shell"),
            (Some("claude"), "claude"),
            (Some("codex"), "codex"),
            (Some("kimi"), "kimi"),
            (Some("zai"), "glm"),
            (Some("grok"), "grok"),
            (Some("gemini"), "gemini"),
            (Some("antigravity"), "antigravity"),
        ];
        for (agent_kind, expected) in cases {
            assert_eq!(pane_kind(agent_kind).as_str(), expected, "{agent_kind:?}");
        }
        assert_eq!(pane_kind(Some("claude")), PaneKind::Claude);
        assert_eq!(pane_kind(Some("zai")), PaneKind::Glm);
        assert_eq!(pane_kind(None), PaneKind::Shell);
    }

    #[test]
    fn panes_use_the_session_metadata() {
        let mut shell = session("terminal-1", None);
        shell.title = Some("  Build  ".to_string());
        let pane = pane_from_session(&shell, Some(7), None);
        assert_eq!(pane.session, "terminal-1");
        assert_eq!(pane.title, "Build");
        assert_eq!(pane.kind, PaneKind::Shell);
        assert_eq!(pane.project.as_deref(), Some("halv"));
        assert_eq!(pane.cwd.as_deref(), Some("/Users/demo/halv"));
        assert_eq!((pane.cols, pane.rows), (100, 30));
        assert_eq!(pane.state, PaneState::Running);
        assert_eq!(pane.exit_code, None);
        assert_eq!(pane.last_output_at, Some(7));

        let mut agent = session("agent-1", Some("zai"));
        agent.status = "exited".to_string();
        agent.exit_code = Some(3);
        let pane = pane_from_session(&agent, None, None);
        assert_eq!(pane.title, "GLM Coding Plan");
        assert_eq!(pane.state, PaneState::Exited);
        assert_eq!(pane.exit_code, Some(3));

        let mut failed = session("terminal-2", None);
        failed.status = "failed".to_string();
        failed.project_name = " ".to_string();
        let pane = pane_from_session(&failed, None, None);
        assert_eq!(pane.title, "zsh");
        assert_eq!(pane.state, PaneState::Exited);
        assert_eq!(pane.project, None);
    }

    #[test]
    fn the_ring_replays_only_complete_output() {
        let mut ring = ScrollbackRing::new(16);
        let first = ring.append(b"0123456789").unwrap().0;
        let second = ring.append(b"abc").unwrap().0;
        // The device has everything.
        assert_eq!(
            crate::terminal::ring_since(&ring, second),
            Some((2, String::new()))
        );
        // The ring still holds the first chunk, so it holds every chunk after it.
        assert_eq!(
            crate::terminal::ring_since(&ring, first),
            Some((2, "abc".to_string()))
        );
        // A sequence after the ring is not known.
        assert_eq!(crate::terminal::ring_since(&ring, 9), None);
        // A trim removes part of the first chunk: a resume from 0 needs a snapshot.
        let third = ring.append(b"defg").unwrap().0;
        assert_eq!(crate::terminal::ring_since(&ring, 0), None);
        assert_eq!(
            crate::terminal::ring_since(&ring, first),
            Some((third, "abcdefg".to_string()))
        );
        // A snapshot from the supervisor is one chunk. The device needs a snapshot for older sequences.
        let mut adopted = ScrollbackRing::new(64);
        adopted.replace_with_snapshot(40, "screen");
        assert_eq!(crate::terminal::ring_since(&adopted, 39), None);
        assert_eq!(
            crate::terminal::ring_since(&adopted, 40),
            Some((40, String::new()))
        );
        // An empty ring with a newer sequence cannot prove that no output was lost.
        let mut empty = ScrollbackRing::new(64);
        empty.set_sequence(5);
        assert_eq!(crate::terminal::ring_since(&empty, 3), None);
        assert_eq!(
            crate::terminal::ring_since(&empty, 5),
            Some((5, String::new()))
        );
    }

    #[tokio::test]
    async fn the_tap_feeds_output_events_and_pane_changes() {
        let terminals = Arc::new(FakeTerminals::default());
        terminals.add(session("terminal-1", Some("claude")));
        let (backend, _) = backend_for(&terminals);
        terminals.install_tap(Some(backend.tap()));
        let mut output = backend.output();
        let mut changes = backend.pane_changes();

        let seq = terminals.push_output("terminal-1", "hello");
        match output.try_recv().unwrap() {
            OutputEvent::Data {
                session,
                seq: got,
                data,
            } => {
                assert_eq!(session, "terminal-1");
                assert_eq!(got, seq);
                assert_eq!(&data[..], b"hello");
            }
            other => panic!("unexpected event {other:?}"),
        }
        assert!(
            changes.try_recv().is_ok(),
            "the first output changes the panes"
        );
        terminals.push_output("terminal-1", "more");
        let _ = output.try_recv().unwrap();
        assert!(
            changes.try_recv().is_err(),
            "later output waits for the interval"
        );
        let pane = &backend.panes()[0];
        assert!(pane.last_output_at.is_some());
        assert_eq!(pane.kind, PaneKind::Claude);

        terminals.send_tap(TerminalTapEvent::Resized {
            session_id: "terminal-1",
            cols: 120,
            rows: 40,
        });
        assert_eq!(
            output.try_recv().unwrap(),
            OutputEvent::Resized {
                session: "terminal-1".to_string(),
                cols: 120,
                rows: 40
            }
        );
        terminals.send_tap(TerminalTapEvent::Exit {
            session_id: "terminal-1",
            exit_code: Some(0),
            signal: None,
        });
        assert_eq!(
            output.try_recv().unwrap(),
            OutputEvent::Exit {
                session: "terminal-1".to_string(),
                code: Some(0),
                signal: None
            }
        );
        terminals.send_tap(TerminalTapEvent::Removed {
            session_id: "terminal-1",
        });
        assert_eq!(
            output.try_recv().unwrap(),
            OutputEvent::Closed {
                session: "terminal-1".to_string()
            }
        );
        terminals.send_tap(TerminalTapEvent::Changed);
        assert!(changes.try_recv().is_ok());

        // The tap holds a weak reference: a dropped backend gets no events.
        drop(output);
        drop(changes);
        drop(backend);
        terminals.push_output("terminal-1", "after");
    }

    #[test]
    fn snapshots_replays_and_writes_use_the_terminal_source() {
        let terminals = Arc::new(FakeTerminals::default());
        terminals.add(session("terminal-1", None));
        let (backend, _) = backend_for(&terminals);
        let first = terminals.push_output("terminal-1", "one ");
        let second = terminals.push_output("terminal-1", "two");

        let snapshot = backend.snapshot("terminal-1").unwrap();
        assert_eq!(snapshot.seq, second);
        assert_eq!(snapshot.data, b"one two");
        assert_eq!((snapshot.cols, snapshot.rows), (100, 30));
        assert!(backend.snapshot("missing").is_none());

        let replay = backend.replay_since("terminal-1", first).unwrap();
        assert_eq!(
            replay.chunks,
            vec![Chunk {
                seq: second,
                data: b"two".to_vec()
            }]
        );
        assert!(backend
            .replay_since("terminal-1", second)
            .unwrap()
            .chunks
            .is_empty());
        assert!(backend.replay_since("terminal-1", second + 5).is_none());

        backend.write("terminal-1", b"ls\r").unwrap();
        assert_eq!(
            terminals.writes.lock().unwrap().as_slice(),
            [("terminal-1".to_string(), b"ls\r".to_vec())]
        );
        assert_eq!(backend.write("missing", b"x"), Err(WriteError::NotFound));
        assert!(!backend.agent_status());
        assert_eq!(backend.host_info().name, "Studio Mac");
    }

    #[test]
    fn claude_and_codex_panes_always_use_bracketed_paste() {
        let terminals = Arc::new(FakeTerminals::default());
        for (id, kind) in [
            ("claude-1", Some("claude")),
            ("codex-1", Some("codex")),
            ("kimi-1", Some("kimi")),
            ("glm-1", Some("zai")),
            ("shell-1", None),
        ] {
            terminals.add(session(id, kind));
        }
        let (backend, _) = backend_for(&terminals);
        assert_eq!(backend.bracketed_paste("claude-1"), Some(true));
        assert_eq!(backend.bracketed_paste("codex-1"), Some(true));
        // Other panes and unknown panes leave the mode to the output scanner.
        assert_eq!(backend.bracketed_paste("kimi-1"), None);
        assert_eq!(backend.bracketed_paste("glm-1"), None);
        assert_eq!(backend.bracketed_paste("shell-1"), None);
        assert_eq!(backend.bracketed_paste("missing"), None);
        assert!(always_bracketed_paste(Some(" claude ")));
        assert!(!always_bracketed_paste(None));
    }

    #[test]
    fn remote_input_with_a_line_break_updates_the_conversation() {
        let terminals = Arc::new(FakeTerminals::default());
        let mut linked = session("agent-1", Some("claude"));
        linked.conversation_id = Some("conversation-1".to_string());
        terminals.add(linked);
        terminals.add(session("terminal-1", None));
        let (backend, activity) = backend_for(&terminals);

        // Typing without a line break is not activity, like `terminal_write`.
        backend.write("agent-1", b"draft").unwrap();
        assert!(activity.touched.lock().unwrap().is_empty());
        backend.write("agent-1", b"\r").unwrap();
        assert_eq!(
            activity.touched.lock().unwrap().as_slice(),
            ["conversation-1".to_string()]
        );
        // The throttle merges input that follows soon after.
        backend.write("agent-1", b"more\n").unwrap();
        assert_eq!(activity.touched.lock().unwrap().len(), 1);
        // A pane without a conversation and a failed write change nothing.
        backend.write("terminal-1", b"ls\r").unwrap();
        assert_eq!(backend.write("missing", b"\r"), Err(WriteError::NotFound));
        assert_eq!(activity.touched.lock().unwrap().len(), 1);
        assert_eq!(terminals.writes.lock().unwrap().len(), 4);
    }
}
