pub(crate) mod acp;
mod adapter;
mod claude;
pub(crate) mod claude_limit;
mod claude_projects;
mod cli_binary;
mod codex;
mod codex_limit;
#[cfg(test)]
mod codex_limit_launch_tests;
mod ghostty;
mod google;
pub mod install;
mod kimi;
pub(crate) mod managed_root;
pub(crate) mod memories;
pub(crate) mod model_catalog;
pub(crate) mod plan_mode;
mod probe_cache;
pub(crate) mod session_files;
pub(crate) mod session_import;
#[cfg(test)]
mod subscription_tests;
mod transcript_watcher;
pub(crate) mod turn_stop;
pub(crate) mod usage_meter;

pub(crate) use transcript_watcher::spawn_transcript_watcher;

use crate::{
    auth::profiles,
    chat, exec, extensions, host_env,
    ponytail::PonytailMode,
    preferences::{AgentPreferences, BriefSharing, PreferencesManager},
    pricing::{self, PricingSource},
    savings::dollars::{self, PricedSavings, PromptRates, SavedTokens},
    sidecar::{
        halv_managed_listener_port, ProjectSavingsTotals, SidecarManager, SidecarStatus,
        SidecarUpstream,
    },
    storage::{
        new_uuid_v4,
        savings_dollars::{ReportDollars, SnapshotDollars, TurnDollars},
        AgentSessionRecord, AgentSessionTurnRecord, CredentialProfile, NewMessage, Storage,
        TerminalClaudePin,
    },
    terminal::{self, TerminalManager},
};
#[cfg(any(unix, test))]
use crate::{storage::AgentSessionRow, terminal::TerminalSession};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    ffi::OsString,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{ChildStderr, ChildStdin, ChildStdout, Command},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant, SystemTime},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use uuid::Uuid;

#[cfg(test)]
use adapter::PermissionFlags;
use adapter::{
    AdapterProcess, AdapterState, AgentAdapter, AgentProbe, CanonicalMode,
    InteractiveLaunchContext, LaunchContext, ParsedTurn, TurnKind,
};
use probe_cache::{file_fingerprint, FileFingerprint, SharedCheck};

const AGENT_SESSION_EVENT: &str = "agent-session-event";
/// The main window listens for this event and shows the task brief card
/// (ADR 0023). Rust launches, for example from the phone remote, have no
/// IPC gate, so this event asks for them.
const BRIEF_SHARING_NEEDED_EVENT: &str = "brief-sharing-needed";
const DEFAULT_PERMISSION_MODE: &str = "ask";
// RTK does not support the Codex or Kimi hook payloads.
// Each session uses this guidance through its instruction channel.
pub(super) const RTK_DEVELOPER_INSTRUCTIONS: &str = "Prefix read-only shell commands with `rtk` \
(examples: rtk git status, rtk git diff, rtk ls, rtk grep <pattern>, rtk read <file>). \
rtk compresses command output and keeps the same information. \
If rtk does not support a command, run the command directly.";
const DUPLICATE_CREDENTIAL_REFRESH_ERROR: &str =
    "failed to duplicate agent session: sign in again to refresh its credentials";
/// The error of a strict resume when the CLI session has no transcript in
/// the account folder of the launch. The UI matches the prefix.
pub(crate) const RESUME_TRANSCRIPT_MISSING_ERROR: &str =
    "resume-transcript-missing: the account of this launch has no transcript of the CLI session";

/// What a terminal resume does when the CLI session has no transcript.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResumeMissing {
    /// Start a new CLI session under the same id. A pane that ran no turn has
    /// no transcript, so it loses nothing. A pane restore uses this mode.
    #[default]
    StartFresh,
    /// Fail with `RESUME_TRANSCRIPT_MISSING_ERROR`. An account restart uses
    /// this mode, so it never replaces a conversation with an empty one.
    Fail,
}

/// Removes agy state files that earlier runs left in the temp folder, and
/// keeps those of the panes that a supervisor still runs. The supervisor is
/// read off the startup thread; a pane launched meanwhile writes its file
/// after `sweep_started`, so it is kept too.
#[cfg(unix)]
pub(crate) fn remove_stale_antigravity_state(app_data_dir: PathBuf) {
    let sweep_started = SystemTime::now();
    let spawned = thread::Builder::new()
        .name("agy-state-sweep".into())
        .spawn(move || {
            let running_starts = match crate::supervisor_link::running_session_starts(
                &app_data_dir,
                env!("CARGO_PKG_VERSION"),
            ) {
                Ok(starts) => starts,
                Err(error) => {
                    eprintln!(
                        "kept the agy state files: the supervisor could not be read: {error}"
                    );
                    return;
                }
            };
            match google::stale_antigravity_state_cutoff(sweep_started, &running_starts) {
                Some(cutoff) => google::remove_stale_antigravity_state(cutoff),
                None => {
                    eprintln!("kept the agy state files: a terminal start time could not be read")
                }
            }
        });
    if let Err(error) = spawned {
        eprintln!("failed to start the agy state sweep: {error}");
    }
}

/// agy conversation capture is unix only, so no state file is left behind.
#[cfg(not(unix))]
pub(crate) fn remove_stale_antigravity_state(_app_data_dir: PathBuf) {}

/// True when the Claude config folder `config_dir` holds the transcript of
/// the CLI session for `cwd`, in a folder that a resume of the CLI reads.
pub(crate) fn claude_transcript_exists(
    config_dir: &Path,
    cwd: &Path,
    cli_session_id: &str,
) -> bool {
    let projects = config_dir.join("projects");
    let folder = claude_projects::project_folder(cwd);
    let name = format!("{cli_session_id}.jsonl");
    folder.directory_in(&projects).join(&name).is_file()
        || folder
            .transcript_in_other_folder(&projects, &name)
            .is_some()
}

/// The folder in the Claude config folder `config_dir` that holds the
/// transcripts of `cwd`.
#[cfg(test)]
pub(crate) fn claude_transcript_directory(config_dir: &Path, cwd: &Path) -> PathBuf {
    claude::transcript_project_directory_in(&config_dir.join("projects"), cwd)
}

/// True when the Codex home `home` holds a rollout of the CLI session.
pub(crate) fn codex_rollout_exists(home: &Path, cli_session_id: &str) -> bool {
    codex::rollout_exists(&home.join("sessions"), cli_session_id)
}
// A runaway backstop, not a product limit — Orca runs with no cap at all.
const MAX_AGENT_SESSIONS: usize = 32;
/// The refusal of a launch when no session can give its slot. The window
/// translates this sentence, so `src/agentSlots.ts` has the same text.
pub(crate) const AGENT_SLOTS_FULL: &str = "All 32 agent sessions are in use. Wait for a chat to finish its reply, or close an agent terminal, then try again.";
const SAVINGS_SETTLE_ATTEMPTS: usize = 7;
const SAVINGS_SETTLE_STABLE_SAMPLES: usize = 3;
const SAVINGS_SETTLE_DELAY: Duration = Duration::from_millis(350);
const SAVINGS_SETTLE_ZERO_GRACE: Duration = Duration::from_millis(1_500);
const TERMINAL_SAVINGS_POLL_INTERVAL: Duration = Duration::from_secs(5);
const CODEX_INIT_TIMEOUT: Duration = Duration::from_secs(30);
const CODEX_PENDING_MESSAGE_LIMIT: usize = 16;
const AGENT_STDERR_TAIL_BYTES: usize = 8 * 1024;
// The writer thread drains this queue into the agent's stdin. The bound
// keeps a wedged CLI from blocking async handlers forever.
const PROTOCOL_WRITE_QUEUE_CAPACITY: usize = 256;
const PROTOCOL_WRITE_ENQUEUE_TIMEOUT: Duration = Duration::from_secs(2);
const PROTOCOL_WRITE_RETRY_DELAY: Duration = Duration::from_millis(10);

#[derive(Debug, PartialEq, Eq)]
enum CodexMessageDisposition {
    Queued,
    Ready,
}

#[derive(Debug)]
enum CodexInitPhase {
    Initializing(VecDeque<String>),
    Flushing(VecDeque<String>),
    Initialized,
    Failed,
}

#[derive(Debug)]
struct CodexInitState {
    started_at: Instant,
    phase: CodexInitPhase,
    last_protocol_error: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct CodexInitTimeout {
    queued_messages: usize,
    last_protocol_error: Option<String>,
}

impl CodexInitState {
    fn new(started_at: Instant) -> Self {
        Self {
            started_at,
            phase: CodexInitPhase::Initializing(VecDeque::new()),
            last_protocol_error: None,
        }
    }

    fn queue_message(&mut self, text: &str) -> AgentSessionResult<CodexMessageDisposition> {
        match &mut self.phase {
            CodexInitPhase::Initializing(messages) | CodexInitPhase::Flushing(messages) => {
                if messages.len() >= CODEX_PENDING_MESSAGE_LIMIT {
                    return Err(format!(
                        "Codex initialization queue is full ({CODEX_PENDING_MESSAGE_LIMIT} messages)"
                    ));
                }
                messages.push_back(text.to_string());
                Ok(CodexMessageDisposition::Queued)
            }
            CodexInitPhase::Initialized => Ok(CodexMessageDisposition::Ready),
            CodexInitPhase::Failed => Err("Codex app-server initialization has failed".to_string()),
        }
    }

    fn begin_flush(&mut self) -> bool {
        let phase = std::mem::replace(&mut self.phase, CodexInitPhase::Failed);
        match phase {
            CodexInitPhase::Initializing(messages) => {
                self.phase = CodexInitPhase::Flushing(messages);
                true
            }
            other => {
                self.phase = other;
                false
            }
        }
    }

    fn next_queued_message(&mut self) -> Option<String> {
        match &mut self.phase {
            CodexInitPhase::Flushing(messages) => {
                if let Some(message) = messages.pop_front() {
                    Some(message)
                } else {
                    self.phase = CodexInitPhase::Initialized;
                    None
                }
            }
            _ => None,
        }
    }

    fn first_queued_message(&mut self) -> Option<&mut String> {
        match &mut self.phase {
            CodexInitPhase::Initializing(messages) | CodexInitPhase::Flushing(messages) => {
                messages.front_mut()
            }
            _ => None,
        }
    }

    fn remember_protocol_error(&mut self, message: &str) {
        self.last_protocol_error = Some(message.to_string());
    }

    fn timeout(&mut self, now: Instant) -> Option<CodexInitTimeout> {
        if now.saturating_duration_since(self.started_at) < CODEX_INIT_TIMEOUT {
            return None;
        }
        let phase = std::mem::replace(&mut self.phase, CodexInitPhase::Failed);
        match phase {
            CodexInitPhase::Initializing(messages) => Some(CodexInitTimeout {
                queued_messages: messages.len(),
                last_protocol_error: self.last_protocol_error.clone(),
            }),
            other => {
                self.phase = other;
                None
            }
        }
    }

    fn mark_failed(&mut self) {
        self.phase = CodexInitPhase::Failed;
    }
}

#[derive(Debug)]
struct StderrTail {
    output: String,
    max_bytes: usize,
}

impl StderrTail {
    fn new(max_bytes: usize) -> Self {
        Self {
            output: String::new(),
            max_bytes,
        }
    }

    fn push_line(&mut self, line: &str) {
        if !self.output.is_empty() {
            self.output.push('\n');
        }
        self.output.push_str(line);
        if self.output.len() <= self.max_bytes {
            return;
        }
        let mut drain_bytes = self.output.len() - self.max_bytes;
        while !self.output.is_char_boundary(drain_bytes) {
            drain_bytes += 1;
        }
        self.output.drain(..drain_bytes);
    }

    fn snapshot(&self) -> String {
        self.output.clone()
    }
}

// Each session owns one writer thread. The thread makes stdin writes
// asynchronous, so a wedged CLI cannot block an async handler.
#[derive(Clone)]
struct ProtocolWriter {
    sender: mpsc::SyncSender<String>,
    // The writer thread stores its first write failure here.
    failure: Arc<Mutex<Option<String>>>,
    enqueue_timeout: Duration,
}

impl ProtocolWriter {
    fn spawn(stdin: ChildStdin) -> Self {
        Self::spawn_with(
            stdin,
            PROTOCOL_WRITE_QUEUE_CAPACITY,
            PROTOCOL_WRITE_ENQUEUE_TIMEOUT,
        )
    }

    fn spawn_with<W: Write + Send + 'static>(
        mut writer: W,
        capacity: usize,
        enqueue_timeout: Duration,
    ) -> Self {
        let (sender, receiver) = mpsc::sync_channel::<String>(capacity);
        let failure = Arc::new(Mutex::new(None));
        let thread_failure = failure.clone();
        thread::spawn(move || {
            // One receive loop keeps the protocol write order.
            while let Ok(line) = receiver.recv() {
                let result = writeln!(writer, "{line}").and_then(|()| writer.flush());
                if let Err(error) = result {
                    *thread_failure
                        .lock()
                        .expect("agent writer failure lock poisoned") = Some(error.to_string());
                    return;
                }
            }
        });
        Self {
            sender,
            failure,
            enqueue_timeout,
        }
    }

    // The enqueue waits for a short bounded time when the queue is full.
    // A closed queue or a timeout becomes a protocol error.
    fn enqueue_line(&self, line: &str) -> AgentSessionResult<()> {
        let deadline = Instant::now() + self.enqueue_timeout;
        let mut pending = line.to_string();
        loop {
            match self.sender.try_send(pending) {
                Ok(()) => return Ok(()),
                Err(mpsc::TrySendError::Full(line)) => {
                    if Instant::now() >= deadline {
                        return Err(
                            "failed to write agent protocol message: the agent stopped reading \
                             its input"
                                .to_string(),
                        );
                    }
                    pending = line;
                    thread::sleep(PROTOCOL_WRITE_RETRY_DELAY);
                }
                Err(mpsc::TrySendError::Disconnected(_)) => return Err(self.failure_message()),
            }
        }
    }

    fn failure_message(&self) -> String {
        let failure = self
            .failure
            .lock()
            .expect("agent writer failure lock poisoned")
            .clone();
        match failure {
            Some(error) => format!("failed to write agent protocol message: {error}"),
            None => "agent session input is closed".to_string(),
        }
    }
}

fn codex_init_timeout_message(timeout: &CodexInitTimeout, stderr_tail: &str) -> String {
    let mut message = format!(
        "Codex app-server did not initialize its thread within 30 seconds. {} queued user message(s) failed.",
        timeout.queued_messages
    );
    if let Some(protocol_error) = timeout.last_protocol_error.as_deref() {
        message.push_str("\nLast protocol error: ");
        message.push_str(protocol_error);
    }
    let stderr_tail = stderr_tail.trim();
    if !stderr_tail.is_empty() {
        message.push_str("\nApp-server stderr tail:\n");
        message.push_str(stderr_tail);
    }
    message
}

pub const CLAUDE_CODE_MODELS: [(&str, &str); 4] = [
    ("fable", "Fable 5"),
    ("opus", "Opus 5"),
    ("sonnet", "Sonnet 5"),
    ("haiku", "Haiku 4.5"),
];

/// The `claude-cli/` prefix belongs to the composer catalog, not to Claude Code.
pub(crate) fn claude_conversation_model(model: &str) -> Option<&str> {
    let model = model.strip_prefix("claude-cli/").unwrap_or(model);
    is_claude_code_model(model).then_some(model)
}

fn is_claude_code_model(model: &str) -> bool {
    CLAUDE_CODE_MODELS.iter().any(|(alias, _)| *alias == model)
        || model.strip_prefix("claude-").is_some_and(|suffix| {
            !suffix.is_empty()
                && suffix.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'[' | b']')
                })
        })
}

fn actionable_agent_error(agent_kind: AgentKind, error: String) -> String {
    format!("{} error: {error}", agent_kind.display_name())
}

type AgentSessionResult<T> = Result<T, String>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub env: Vec<(OsString, OsString)>,
    pub env_remove: Vec<OsString>,
}

fn command_environment(command: &Command) -> (Vec<(OsString, OsString)>, Vec<OsString>) {
    let mut environment = Vec::new();
    let mut removed = Vec::new();
    for (name, value) in command.get_envs() {
        if let Some(value) = value {
            environment.push((name.to_os_string(), value.to_os_string()));
        } else {
            removed.push(name.to_os_string());
        }
    }
    (environment, removed)
}

fn savings_stack_environment(session_id: &str) -> Vec<(OsString, OsString)> {
    let mut environment =
        savings_stack_environment_with_rtk(exec::rtk_session_database_path(session_id));
    environment.push((
        OsString::from("CRUX_SAVINGS_LEDGER"),
        exec::crux_session_ledger_path(session_id).into_os_string(),
    ));
    environment
}

fn savings_stack_environment_with_rtk(
    rtk_database_path: std::path::PathBuf,
) -> Vec<(OsString, OsString)> {
    let mut environment = vec![
        (
            OsString::from("PATH"),
            OsString::from(extensions::crux_path_environment()),
        ),
        (
            OsString::from(exec::RTK_DB_PATH_ENV),
            rtk_database_path.into_os_string(),
        ),
        (
            OsString::from("RTK_TELEMETRY_DISABLED"),
            OsString::from("1"),
        ),
    ];
    environment.extend(crate::locale::locale_environment());
    environment
}

fn apply_savings_stack_environment(command: &mut Command, session_id: &str) {
    for (name, value) in savings_stack_environment(session_id) {
        command.env(name, value);
    }
}

fn add_savings_stack_to_launch_spec(mut spec: LaunchSpec, session_id: &str) -> LaunchSpec {
    let environment = savings_stack_environment(session_id);
    let names = environment
        .iter()
        .map(|(name, _)| name.clone())
        .collect::<Vec<_>>();
    spec.env
        .retain(|(name, _)| !names.iter().any(|candidate| name == candidate));
    // Each CLI writes savings to session-scoped ledgers. The sidebar meter
    // attributes each source to exactly one session.
    spec.env.extend(environment);
    spec
}

/// The hook helper of an agent pane finds its pane and journal folder
/// through `pane_environment`. Orca variables would send the hooks of Orca
/// to an Orca pane, so the launch removes them.
fn add_agent_status_to_launch_spec(
    mut spec: LaunchSpec,
    pane_environment: Vec<(OsString, OsString)>,
    orca_variables: Vec<OsString>,
) -> LaunchSpec {
    spec.env.retain(|(name, _)| {
        !pane_environment
            .iter()
            .any(|(candidate, _)| name == candidate)
            && !orca_variables.contains(name)
    });
    spec.env.extend(pane_environment);
    for name in orca_variables {
        if !spec.env_remove.contains(&name) {
            spec.env_remove.push(name);
        }
    }
    spec
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentKind {
    Acp,
    Antigravity,
    Claude,
    Codex,
    Gemini,
    Grok,
    Kimi,
    Zai,
}

impl AgentKind {
    pub(crate) fn storage_name(self) -> &'static str {
        match self {
            Self::Acp => "acp",
            Self::Antigravity => "antigravity",
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
            Self::Grok => "grok",
            Self::Kimi => "kimi",
            Self::Zai => "zai",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Acp => "ACP agent (experimental)",
            Self::Antigravity => "Antigravity CLI",
            Self::Claude => "Claude Code",
            Self::Codex => "Codex CLI",
            Self::Gemini => "Gemini CLI",
            Self::Grok => "Grok",
            Self::Kimi => "Kimi Code",
            Self::Zai => "GLM Coding Plan",
        }
    }

    #[cfg(any(unix, test))]
    fn from_storage_name(value: &str) -> AgentSessionResult<Self> {
        match value {
            "acp" => Ok(Self::Acp),
            "antigravity" => Ok(Self::Antigravity),
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "gemini" => Ok(Self::Gemini),
            "grok" => Ok(Self::Grok),
            "kimi" => Ok(Self::Kimi),
            "zai" => Ok(Self::Zai),
            _ => Err(format!("failed to decode agent kind `{value}`")),
        }
    }
}

#[allow(private_interfaces)]
pub(super) fn adapter_for(kind: AgentKind) -> &'static dyn AgentAdapter {
    let adapter: &'static dyn AgentAdapter = match kind {
        AgentKind::Acp => &acp::ADAPTER,
        AgentKind::Antigravity => &google::ANTIGRAVITY_ADAPTER,
        AgentKind::Claude => &claude::CLAUDE_ADAPTER,
        AgentKind::Codex => &codex::CODEX_ADAPTER,
        AgentKind::Gemini => &google::GEMINI_ADAPTER,
        AgentKind::Grok => &claude::GROK_ADAPTER,
        AgentKind::Kimi => &kimi::KIMI_ADAPTER,
        AgentKind::Zai => &claude::ZAI_ADAPTER,
    };
    debug_assert_eq!(adapter.kind(), kind);
    adapter
}

fn canonical_permission_mode(halv_mode: &str) -> AgentSessionResult<CanonicalMode> {
    match halv_mode.trim() {
        "" | "default" | "ask" => Ok(CanonicalMode::Ask),
        "read_only" => Ok(CanonicalMode::ReadOnly),
        "on_request" => Ok(CanonicalMode::OnRequest),
        "on_failure" | "on-failure" => Ok(CanonicalMode::OnFailure),
        "never" => Ok(CanonicalMode::Never),
        "skip_all" => Ok(CanonicalMode::SkipAll),
        mode => Err(format!("unsupported Halv approval policy `{mode}`")),
    }
}

#[cfg(test)]
fn permission_flags(agent_kind: AgentKind, halv_mode: &str) -> AgentSessionResult<PermissionFlags> {
    adapter_for(agent_kind).permission_flags(canonical_permission_mode(halv_mode)?)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionMode {
    Gui,
    TerminalEmbedded,
    TerminalGhostty,
}

impl SessionMode {
    fn storage_name(self) -> &'static str {
        match self {
            Self::Gui => "gui",
            Self::TerminalEmbedded => "terminal_embedded",
            Self::TerminalGhostty => "terminal_ghostty",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionLane {
    ClaudeSubscription,
    ClaudeApiKey {
        #[serde(flatten)]
        credential: SessionCredential,
        base_url: Option<String>,
    },
    CodexChatGpt {
        proxied: bool,
    },
    ZaiGlm {
        #[serde(flatten)]
        credential: SessionCredential,
        model_overrides: Option<ZaiModelOverrides>,
    },
    GrokApiKey {
        #[serde(flatten)]
        credential: SessionCredential,
        model_overrides: Option<GrokModelOverrides>,
    },
    KimiApiKey {
        #[serde(flatten)]
        credential: SessionCredential,
    },
    KimiSubscription,
    Custom {
        env: Vec<(String, String)>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum SessionCredential {
    ApiKey { api_key: String },
    CredentialProfile { credential_profile_id: String },
}

impl SessionCredential {
    pub(crate) fn api_key(&self) -> Result<&str, String> {
        match self {
            Self::ApiKey { api_key } => Ok(api_key),
            Self::CredentialProfile { .. } => {
                Err("credential profile secret was not resolved before launch".to_string())
            }
        }
    }
}

fn resolve_lane_credentials(
    storage: &Storage,
    lane: SessionLane,
) -> AgentSessionResult<SessionLane> {
    resolve_lane_credentials_with(lane, |profile_id, provider| {
        profiles::resolve_agent_api_key_profile(storage, profile_id, provider)
    })
}

fn resolve_lane_credentials_with<F>(
    lane: SessionLane,
    mut resolve: F,
) -> AgentSessionResult<SessionLane>
where
    F: FnMut(&str, &str) -> AgentSessionResult<String>,
{
    match lane {
        SessionLane::ClaudeApiKey {
            credential:
                SessionCredential::CredentialProfile {
                    credential_profile_id,
                },
            base_url,
        } => Ok(SessionLane::ClaudeApiKey {
            credential: SessionCredential::ApiKey {
                api_key: resolve(&credential_profile_id, "anthropic")?,
            },
            base_url,
        }),
        SessionLane::KimiApiKey {
            credential:
                SessionCredential::CredentialProfile {
                    credential_profile_id,
                },
        } => Ok(SessionLane::KimiApiKey {
            credential: SessionCredential::ApiKey {
                api_key: resolve(&credential_profile_id, "moonshot")?,
            },
        }),
        SessionLane::ZaiGlm {
            credential:
                SessionCredential::CredentialProfile {
                    credential_profile_id,
                },
            model_overrides,
        } => Ok(SessionLane::ZaiGlm {
            credential: SessionCredential::ApiKey {
                api_key: resolve(&credential_profile_id, "zai")?,
            },
            model_overrides,
        }),
        SessionLane::GrokApiKey {
            credential:
                SessionCredential::CredentialProfile {
                    credential_profile_id,
                },
            model_overrides,
        } => Ok(SessionLane::GrokApiKey {
            credential: SessionCredential::ApiKey {
                api_key: resolve(&credential_profile_id, "xai")?,
            },
            model_overrides,
        }),
        lane => Ok(lane),
    }
}

fn rehydrated_lane_credential_provider(lane: &SessionLane) -> Option<&'static str> {
    match lane {
        SessionLane::ClaudeApiKey { .. } => Some("anthropic"),
        SessionLane::KimiApiKey { .. } => Some("moonshot"),
        SessionLane::ZaiGlm { .. } => Some("zai"),
        SessionLane::GrokApiKey { .. } => Some("xai"),
        SessionLane::ClaudeSubscription
        | SessionLane::CodexChatGpt { .. }
        | SessionLane::KimiSubscription
        | SessionLane::Custom { .. } => None,
    }
}

fn resolve_rehydrated_lane_credentials_with<F>(
    lane: SessionLane,
    credential_profiles: &[CredentialProfile],
    resolve: F,
) -> AgentSessionResult<SessionLane>
where
    F: FnMut(&str, &str) -> AgentSessionResult<String>,
{
    let Some(provider) = rehydrated_lane_credential_provider(&lane) else {
        return Ok(lane);
    };
    let credential_profile_id = credential_profiles
        .iter()
        .filter(|profile| {
            profile.provider == provider && profile.kind == "api_key" && profile.status == "active"
        })
        .min_by(|left, right| {
            left.priority
                .cmp(&right.priority)
                .then_with(|| left.name.cmp(&right.name))
        })
        .map(|profile| profile.id.clone())
        .ok_or_else(|| format!("no active {provider} credential profile is available"))?;
    let lane = match lane {
        SessionLane::ClaudeApiKey { base_url, .. } => SessionLane::ClaudeApiKey {
            credential: SessionCredential::CredentialProfile {
                credential_profile_id,
            },
            base_url,
        },
        SessionLane::KimiApiKey { .. } => SessionLane::KimiApiKey {
            credential: SessionCredential::CredentialProfile {
                credential_profile_id,
            },
        },
        SessionLane::ZaiGlm {
            model_overrides, ..
        } => SessionLane::ZaiGlm {
            credential: SessionCredential::CredentialProfile {
                credential_profile_id,
            },
            model_overrides,
        },
        SessionLane::GrokApiKey {
            model_overrides, ..
        } => SessionLane::GrokApiKey {
            credential: SessionCredential::CredentialProfile {
                credential_profile_id,
            },
            model_overrides,
        },
        lane => lane,
    };
    resolve_lane_credentials_with(lane, resolve)
}

fn resolve_rehydrated_lane_credentials(
    storage: &Storage,
    lane: SessionLane,
) -> AgentSessionResult<SessionLane> {
    if rehydrated_lane_credential_provider(&lane).is_none() {
        return Ok(lane);
    }
    profiles::ensure_default_credential_profiles(storage);
    let credential_profiles = storage
        .list_credential_profiles()
        .map_err(|error| error.to_string())?;
    resolve_rehydrated_lane_credentials_with(lane, &credential_profiles, |profile_id, provider| {
        profiles::resolve_agent_api_key_profile(storage, profile_id, provider)
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZaiModelOverrides {
    sonnet: Option<String>,
    opus: Option<String>,
    haiku: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokModelOverrides {
    sonnet: Option<String>,
    opus: Option<String>,
    haiku: Option<String>,
}

impl SessionLane {
    fn kind(&self) -> SessionLaneKind {
        match self {
            Self::ClaudeSubscription => SessionLaneKind::ClaudeSubscription,
            Self::ClaudeApiKey { .. } => SessionLaneKind::ClaudeApiKey,
            Self::CodexChatGpt { .. } => SessionLaneKind::CodexChatGpt,
            Self::ZaiGlm { .. } => SessionLaneKind::ZaiGlm,
            Self::GrokApiKey { .. } => SessionLaneKind::GrokApiKey,
            Self::KimiApiKey { .. } => SessionLaneKind::KimiApiKey,
            Self::KimiSubscription => SessionLaneKind::KimiSubscription,
            Self::Custom { .. } => SessionLaneKind::Custom,
        }
    }

    fn uses_proxy(&self, agent_kind: AgentKind, claude_subscription_proxy: bool) -> bool {
        match self {
            Self::ClaudeSubscription => claude_subscription_proxy,
            Self::CodexChatGpt { proxied } => *proxied,
            Self::ClaudeApiKey { .. }
            | Self::ZaiGlm { .. }
            | Self::GrokApiKey { .. }
            | Self::KimiApiKey { .. }
            | Self::KimiSubscription => true,
            Self::Custom { env } => {
                !matches!(
                    agent_kind,
                    AgentKind::Codex | AgentKind::Gemini | AgentKind::Antigravity
                ) || env
                    .iter()
                    .rev()
                    .find(|(name, _)| name == "OPENAI_API_KEY")
                    .is_some_and(|(_, value)| !value.trim().is_empty())
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
/// The first user message rides as the CLI's positional prompt argument.
/// Typing it into the TUI after spawn raced the CLI's raw-mode setup, and
/// the CLI dropped the text. Resumed sessions get no prompt argument. Kimi
/// and Antigravity have no documented interactive prompt argument, so their
/// callers keep typed delivery.
pub(super) fn initial_prompt_arg(
    agent_kind: AgentKind,
    resume_cli_session_id: Option<&str>,
    initial_prompt: Option<&str>,
) -> Option<OsString> {
    if resume_cli_session_id.is_some() {
        return None;
    }
    if !adapter_for(agent_kind).accepts_initial_prompt() {
        return None;
    }
    initial_prompt
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(OsString::from)
}

/// A terminal launch that continues a pane after a usage limit (#126).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LimitContinuation {
    /// Resume the same Claude session on another wallet account.
    Resume,
    /// Resume as `Resume` does, with `LIMIT_CONTINUE_PROMPT` as the prompt.
    /// Only the automatic continuation uses it.
    ResumeAndContinue,
}

/// The prompt that rides with the resume of an automatic continuation. It
/// is fixed text, so the webview cannot add a prompt to a resume.
pub(crate) const LIMIT_CONTINUE_PROMPT: &str =
    "Continue the last request; it stopped at a usage limit.";

pub(crate) async fn verify_claude_terminal_destination(
    account: &crate::wallet::SessionAccount,
) -> AgentSessionResult<String> {
    if claude::find_binary().is_none() {
        return Err("Claude Code is not installed. The current pane stays open.".to_string());
    }
    claude::check_terminal_subscription_account(account).await
}

/// Reject routes without native proof before preparing or stopping a pane.
fn check_limit_continuation_route(
    source: AgentKind,
    destination: AgentKind,
) -> AgentSessionResult<()> {
    match (source, destination) {
        (AgentKind::Claude, AgentKind::Claude) => Ok(()),
        (AgentKind::Claude, AgentKind::Codex) => Err(
            "Codex cannot guarantee subscription-only usage for this turn. The current pane stays open.".into(),
        ),
        (AgentKind::Codex, AgentKind::Claude) => Err(
            "Codex did not confirm the subscription account used for the refused turn. The current pane stays open.".into(),
        ),
        _ => Err("This terminal continuation route is unavailable. The current pane stays open.".into()),
    }
}

fn check_limit_continuation(
    agent_kind: AgentKind,
    lane: &SessionLane,
    resume_cli_session_id: Option<&str>,
    account_id: Option<&str>,
    initial_prompt: Option<&str>,
) -> AgentSessionResult<()> {
    if agent_kind != AgentKind::Claude
        || !matches!(lane, SessionLane::ClaudeSubscription)
        || resume_cli_session_id.is_none()
        || account_id.is_none()
        || initial_prompt.is_some()
    {
        return Err(
            "A usage limit continuation resumes Claude Code on a named subscription account."
                .to_string(),
        );
    }
    Ok(())
}

fn pin_claude_terminal_subscription(
    spec: &mut LaunchSpec,
    directory: &Path,
    token: String,
    automatic: bool,
    status_hooks: Option<&crate::agent_status::ClaudeStatusHooks>,
) {
    // This launch uses an empty parent environment at the PTY boundary.
    // Retain only the account's history directory and OS location variables.
    let pane_variables = crate::agent_status::pane_variable_names();
    spec.env.retain(|(name, _)| pane_variables.contains(name));
    spec.env
        .push(("CLAUDE_CONFIG_DIR".into(), directory.as_os_str().to_owned()));
    for name in [
        "HOME",
        "PATH",
        "USERPROFILE",
        "SYSTEMROOT",
        "WINDIR",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
    ] {
        if let Some(value) = std::env::var_os(name) {
            spec.env.push((name.into(), value));
        }
    }
    spec.env_remove.clear();
    for (name, value) in [
        (
            "ANTHROPIC_BASE_URL",
            "https://api.anthropic.com".to_string(),
        ),
        ("CLAUDE_CODE_DISABLE_FAST_MODE", "1".into()),
        ("DISABLE_EXTRA_USAGE_COMMAND", "1".into()),
        ("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB", "1".into()),
        ("CLAUDE_CODE_OAUTH_TOKEN", token),
    ] {
        spec.env.push((name.into(), value.into()));
    }
    // Keep permission and resume flags. Replace the ordinary MCP and settings
    // sources with a fixed configuration.
    let mut args = spec.args.iter();
    let mut retained = Vec::new();
    while let Some(arg) = args.next() {
        if ["--mcp-config", "--settings", "--append-system-prompt"]
            .iter()
            .any(|name| arg == *name)
        {
            let _ = args.next();
        } else {
            retained.push(arg.clone());
        }
    }
    let mut settings = serde_json::json!({
        "fastMode": false,
        "autoContinueAtUsageLimit": false,
        "autoMemoryEnabled": false,
    });
    if let Some(hooks) = status_hooks {
        let groups: serde_json::Map<_, _> = hooks
            .groups()
            .map(|(event, group)| (event.to_string(), serde_json::json!([group])))
            .collect();
        settings["hooks"] = groups.into();
    }
    spec.args = [
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        r#"{"mcpServers":{}}"#,
        "--settings",
    ]
    .into_iter()
    .map(OsString::from)
    .chain([settings.to_string().into()])
    .chain(retained)
    .collect();
    if automatic {
        spec.args.push(LIMIT_CONTINUE_PROMPT.into());
    }
}

/// The transcript of a Claude CLI session in its recorded projects folder.
/// The id must be a plain file name.
fn claude_limit_transcript(projects: &Path, cwd: &Path, cli_session_id: &str) -> Option<PathBuf> {
    if cli_session_id.is_empty()
        || !cli_session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    let projects = projects.canonicalize().ok()?;
    let directory = claude_projects::project_folder(cwd).directory_in(&projects);
    if directory.canonicalize().ok()? != directory {
        return None;
    }
    Some(directory.join(format!("{cli_session_id}.jsonl")))
}

fn read_current_limit_refusal(
    session: &AgentSession,
    refusal_uuid: &str,
    projects: Option<&Path>,
) -> AgentSessionResult<(claude_limit::LimitRefusal, claude_limit::RefusalChain)> {
    let stale = || "Halv could not confirm that Claude is still at this limit.".to_string();
    let cli_id = session.cli_session_id.as_deref().ok_or_else(stale)?;
    let path = projects
        .and_then(|projects| claude_limit_transcript(projects, Path::new(&session.cwd), cli_id))
        .ok_or_else(stale)?;
    let rows = claude_limit::read_restart_tail(&path).map_err(|_| stale())?;
    let started = chrono::DateTime::parse_from_rfc3339(&session.created_at)
        .ok()
        .and_then(|time| u64::try_from(time.timestamp_millis()).ok())
        .ok_or_else(stale)?;
    let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or_default();
    claude_limit::current_refusal(&rows, cli_id, refusal_uuid, started, now).ok_or_else(stale)
}

/// A Codex refusal stays on the pane after a reload while the pane still
/// owns it and the refused turn is still the last turn of the rollout.
fn codex_limit_still_current(
    row: &AgentSession,
    event: &transcript_watcher::TerminalUsageLimit,
    rollout: Option<&codex_limit::BoundRollout>,
) -> bool {
    event.agent_kind == AgentKind::Codex
        && !event.proof_lost
        && event.session_id == row.id
        && transcript_watcher::codex_limit_account(row, &event.cli_session_id)
            .is_some_and(|account| account == event.account_id)
        && rollout
            .filter(|rollout| rollout.thread_id() == event.cli_session_id)
            .and_then(codex_limit::BoundRollout::current_refusal)
            .is_some_and(|refusal| {
                refusal.turn_id == event.refusal_uuid
                    && Some(refusal.at) == event.refused_at
                    && refusal.resets_at == event.resets_at
                    && refusal.window == event.window
                    && refusal.prompt_known == event.prompt_known
                    && refusal.tool_activity == event.tool_activity
                    && Some(refusal.partial_output) == event.partial_output
            })
}

fn limit_turn_status(app: &AppHandle, id: &str) -> Option<crate::agent_status::AgentStatusEntry> {
    crate::agent_status::snapshot(app)
        .into_iter()
        .find(|entry| entry.session_id == id)
}

const LIMIT_PARTIAL_OUTPUT: &str = "Claude produced a partial answer before reaching this limit.";

fn with_current_limit_refusal(
    status: impl FnOnce() -> Option<crate::agent_status::AgentStatusEntry>,
    session: &AgentSession,
    refusal_uuid: &str,
    automatic: bool,
    expected_turn: Option<u64>,
    projects: Option<&Path>,
    commit: impl FnOnce() -> AgentSessionResult<()>,
) -> AgentSessionResult<()> {
    let stale = || "Halv could not confirm that Claude is still at this limit.".to_string();
    let (refusal, chain) = read_current_limit_refusal(session, refusal_uuid, projects)?;
    use crate::agent_status::AgentStatus;
    let status = status();
    if expected_turn.is_some_and(|turn| status.as_ref().map(|entry| entry.turn_seq) != Some(turn)) {
        return Err(stale());
    }
    if status.as_ref().is_some_and(|entry| match entry.status {
        AgentStatus::Working | AgentStatus::NeedsApproval | AgentStatus::Exited => true,
        AgentStatus::NeedsInput => entry.reason.as_deref() != Some("dialog"),
        _ => false,
    }) {
        return Err(stale());
    }
    if automatic
        && (!chain.prompt_known
            || chain.tool_activity
            || !status
                .and_then(|entry| entry.stop_failure)
                .is_some_and(|failure| {
                    limit_hook_agrees(&failure, session.cli_session_id.as_deref(), refusal.at)
                }))
    {
        return Err(stale());
    }
    if automatic && chain.partial_output {
        return Err(LIMIT_PARTIAL_OUTPUT.into());
    }
    commit()
}

fn limit_hook_agrees(
    failure: &crate::agent_status::StopFailure,
    cli_id: Option<&str>,
    refused_at: Option<u64>,
) -> bool {
    failure.error == "rate_limit"
        && cli_id.is_some()
        && failure.cli_session_id.as_deref() == cli_id
        && failure.turn_started_at.is_some_and(|started| {
            started <= failure.at
                && refused_at.is_some_and(|at| started <= at && at.abs_diff(failure.at) <= 10_000)
        })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn launch_spec(
    agent_kind: AgentKind,
    lane: &SessionLane,
    cwd: &Path,
    extension_manager: &extensions::ExtensionManager,
    resume_cli_session_id: Option<&str>,
    assigned_cli_session_id: Option<&str>,
    permission_mode: Option<&str>,
    initial_prompt: Option<&str>,
    proxy_port: Option<u16>,
    headroom_project: &str,
    savings_database_path: &Path,
    nested_codex_home: Option<&Path>,
    ponytail_mode: PonytailMode,
    claude_subscription_proxy: bool,
    model: Option<&str>,
    conversation_id: Option<&str>,
    task_routing: bool,
    worker_lane: crate::preferences::WorkerLanePreference,
    tier_agents: crate::task_routing::TierAgentAssignments,
    workflow_routing: bool,
    claude_ultracode: bool,
    agent_status: bool,
    resume_missing: ResumeMissing,
    account_environment: Option<&crate::wallet::AccountEnvironment>,
) -> AgentSessionResult<LaunchSpec> {
    if !cwd.is_dir() {
        return Err(format!(
            "agent session cwd `{}` is not a directory",
            cwd.display()
        ));
    }
    let permission_mode = permission_mode
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_PERMISSION_MODE);
    let permission_mode = canonical_permission_mode(permission_mode)?;
    let adapter = adapter_for(agent_kind);
    let context = InteractiveLaunchContext {
        cwd,
        lane,
        permission_mode,
        resume_cli_session_id,
        assigned_cli_session_id,
        proxy_port,
        project: headroom_project,
        savings_database_path,
        nested_codex_home,
        ponytail_mode,
        claude_subscription_proxy,
        model,
        conversation_id,
        task_routing,
        worker_lane,
        tier_agents,
        workflow_routing,
        claude_ultracode,
        extension_manager,
        agent_status,
        resume_missing,
        account_environment,
    };
    let spec = adapter::launch_spec_with_prompt(adapter, &context, initial_prompt)?;
    let spec = add_savings_stack_to_launch_spec(spec, headroom_project);
    // Only a Halv pane reads the hook journal of its pane id.
    let pane_environment = if agent_status {
        crate::agent_status::pane_environment(headroom_project)
    } else {
        Vec::new()
    };
    Ok(add_agent_status_to_launch_spec(
        spec,
        pane_environment,
        crate::agent_status::orca_variables(),
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionLaneKind {
    ClaudeSubscription,
    ClaudeApiKey,
    CodexChatGpt,
    ZaiGlm,
    GrokApiKey,
    KimiApiKey,
    KimiSubscription,
    Custom,
}

impl SessionLaneKind {
    pub(crate) fn storage_name(self) -> &'static str {
        match self {
            Self::ClaudeSubscription => "claude_subscription",
            Self::ClaudeApiKey => "claude_api_key",
            Self::CodexChatGpt => "codex_chatgpt",
            Self::ZaiGlm => "zai_glm",
            Self::GrokApiKey => "grok_api_key",
            Self::KimiApiKey => "kimi_api_key",
            Self::KimiSubscription => "kimi_subscription",
            Self::Custom => "custom",
        }
    }

    pub(crate) fn from_storage_name(value: &str) -> AgentSessionResult<Self> {
        match value {
            "claude_subscription" => Ok(Self::ClaudeSubscription),
            "claude_api_key" => Ok(Self::ClaudeApiKey),
            "codex_chatgpt" => Ok(Self::CodexChatGpt),
            "zai_glm" => Ok(Self::ZaiGlm),
            "grok_api_key" => Ok(Self::GrokApiKey),
            "kimi_api_key" => Ok(Self::KimiApiKey),
            "kimi_subscription" => Ok(Self::KimiSubscription),
            "custom" => Ok(Self::Custom),
            _ => Err(format!("failed to decode agent lane `{value}`")),
        }
    }

    #[cfg(any(unix, test))]
    fn rehydrated_lane(self) -> SessionLane {
        let empty_credential = || SessionCredential::ApiKey {
            api_key: String::new(),
        };
        match self {
            Self::ClaudeSubscription => SessionLane::ClaudeSubscription,
            Self::ClaudeApiKey => SessionLane::ClaudeApiKey {
                credential: empty_credential(),
                base_url: None,
            },
            Self::CodexChatGpt => SessionLane::CodexChatGpt { proxied: true },
            Self::ZaiGlm => SessionLane::ZaiGlm {
                credential: empty_credential(),
                model_overrides: None,
            },
            Self::GrokApiKey => SessionLane::GrokApiKey {
                credential: empty_credential(),
                model_overrides: None,
            },
            Self::KimiApiKey => SessionLane::KimiApiKey {
                credential: empty_credential(),
            },
            Self::KimiSubscription => SessionLane::KimiSubscription,
            Self::Custom => SessionLane::Custom { env: Vec::new() },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSessionTitle {
    pub session_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionTitleState {
    pub default_title: String,
    pub generated_title: Option<String>,
    pub ai_vault_title: Option<AiVaultSessionTitle>,
    pub custom_title: Option<String>,
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub id: String,
    pub default_title: String,
    pub generated_title: Option<String>,
    pub ai_vault_title: Option<AiVaultSessionTitle>,
    pub custom_title: Option<String>,
    pub generation: u64,
    pub agent_kind: AgentKind,
    pub lane_kind: SessionLaneKind,
    pub mode: SessionMode,
    pub ponytail_mode: Option<PonytailMode>,
    pub project_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub cwd: String,
    pub pid: u32,
    pub status: String,
    pub cli_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_account_id: Option<String>,
    pub created_at: String,
    pub last_active_at: String,
    pub exit_code: Option<i32>,
    pub savings_sources: SavingsSources,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) terminal_limit_refusal: Option<transcript_watcher::TerminalUsageLimit>,
    /// The modes of a live ACP agent; None when it announced none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) acp_modes: Option<acp::AcpModes>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SavingsSourceState {
    Missing,
    Present,
    Instruction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavingsSources {
    pub rtk: SavingsSourceState,
    pub crux: SavingsSourceState,
    pub proxy: bool,
}

#[cfg(any(unix, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionSavingsPaths {
    rtk: PathBuf,
    crux: PathBuf,
}

#[cfg(any(unix, test))]
impl SessionSavingsPaths {
    fn from_paths(session_id: &str, stored_rtk: Option<&str>, stored_crux: Option<&str>) -> Self {
        Self {
            rtk: stored_rtk
                .map(PathBuf::from)
                .unwrap_or_else(|| exec::rtk_session_database_path(session_id)),
            crux: stored_crux
                .map(PathBuf::from)
                .unwrap_or_else(|| exec::crux_session_ledger_path(session_id)),
        }
    }
}

impl SavingsSources {
    fn from_paths(rtk: &Path, crux: &Path, proxy: bool, rtk_instruction: bool) -> Self {
        let state = |path| {
            if exec::savings_source_exists(path) {
                SavingsSourceState::Present
            } else {
                SavingsSourceState::Missing
            }
        };
        Self {
            rtk: if rtk_instruction {
                SavingsSourceState::Instruction
            } else {
                state(rtk)
            },
            crux: state(crux),
            proxy,
        }
    }
}

fn replace_savings_sources(current: &mut SavingsSources, next: SavingsSources) -> bool {
    if *current == next {
        return false;
    }
    *current = next;
    true
}

#[cfg(any(unix, test))]
fn discover_session_savings_paths(row: &AgentSessionRow) -> SessionSavingsPaths {
    let mut paths = SessionSavingsPaths::from_paths(
        &row.id,
        row.rtk_db_path.as_deref(),
        row.crux_ledger_path.as_deref(),
    );

    if row.rtk_db_path.is_none() && !paths.rtk.is_file() {
        if let Some(found) = exec::find_sibling_rtk_state_file(&format!("session-{}.db", row.id)) {
            paths.rtk = found;
        }
    }
    if row.crux_ledger_path.is_none() && !paths.crux.is_file() {
        if let Some(found) =
            exec::find_sibling_rtk_state_file(&format!("crux-session-{}.jsonl", row.id))
        {
            paths.crux = found;
        }
    }

    paths
}

#[cfg(any(unix, test))]
fn resolve_session_savings_paths(storage: &Storage, row: &AgentSessionRow) -> SessionSavingsPaths {
    let paths = discover_session_savings_paths(row);
    let rtk_update =
        (row.rtk_db_path.is_none() && paths.rtk.is_file()).then_some(paths.rtk.as_path());
    let crux_update =
        (row.crux_ledger_path.is_none() && paths.crux.is_file()).then_some(paths.crux.as_path());

    if let Err(error) = storage.update_agent_session_savings_paths(&row.id, rtk_update, crux_update)
    {
        let id = &row.id;
        eprintln!("failed to resolve savings paths for agent session `{id}`: {error}");
    }
    paths
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub total_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum EmbeddedTurnOutcome {
    Completed,
    Aborted,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentEvent {
    SessionInit {
        cli_session_id: String,
        model: String,
    },
    TurnStarted {
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    EmbeddedTurnStarted {
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    EmbeddedTurnFinished {
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        outcome: EmbeddedTurnOutcome,
    },
    TextDelta {
        text: String,
    },
    ToolCallStarted {
        name: String,
        summary_json: String,
    },
    ToolCallCompleted {
        name: String,
    },
    /// A command that an ACP agent runs through terminal/create. The chat
    /// shows it as a command card.
    CommandStarted {
        call_id: String,
        command: String,
        cwd: String,
    },
    CommandOutput {
        call_id: String,
        text: String,
    },
    CommandFinished {
        call_id: String,
        exit_code: Option<i32>,
        signal: Option<String>,
        wall_time_ms: u64,
        truncated: bool,
    },
    /// A tool call of an ACP agent (session/update `tool_call` or
    /// `tool_call_update`). A field that an update leaves out is `None` and
    /// keeps its value on the chat card; `Some("")` clears the output or diff.
    AcpToolCall {
        call_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_kind: Option<String>,
        /// pending, running, completed or failed.
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        /// Paths relative to the project, with `:line` when the agent gave one.
        #[serde(skip_serializing_if = "Option::is_none")]
        locations: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    /// The whole plan of an ACP agent. Each update replaces the one before.
    AcpPlan {
        entries: Vec<AcpPlanEntry>,
    },
    /// A thought of an ACP agent (`agent_thought_chunk`).
    AcpThought {
        text: String,
    },
    #[allow(dead_code)]
    PermissionRequest {
        request_id: String,
        description: String,
        payload_json: String,
    },
    PermissionResolved {
        request_id: String,
        approved: bool,
    },
    TurnCompleted {
        usage: TurnUsage,
    },
    SavingsSample {
        savings_tokens: u64,
        savings_source: String,
        #[serde(default)]
        cache_read_tokens: u64,
        #[serde(default)]
        turn_boundary: bool,
        /// Dollars saved by this sample with the methods of ADR 0015.
        #[serde(default)]
        dollars_usd: f64,
    },
    SavingsSourcesChanged {
        savings_sources: SavingsSources,
    },
    /// The modes an ACP agent announced, or its current mode changed.
    AcpModesChanged {
        modes: acp::AcpModes,
    },
    SessionExited {
        code: Option<i32>,
    },
    ProtocolError {
        message: String,
    },
    /// Internal metadata: a `ProtocolError` that ended the turn, so the agent
    /// waits for the next message. The session emits it as `ProtocolError`.
    #[serde(skip)]
    TurnFailed {
        message: String,
    },
    /// A structured usage limit signal of the provider (#126). The bridge
    /// ties it to the active conversation turn.
    UsageLimit {
        signal: turn_stop::UsageLimitSignal,
    },
    /// Internal metadata. The bridge checks it before the session emits the event.
    #[serde(skip)]
    CodexTurn {
        turn_id: String,
        event: Box<AgentEvent>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AcpPlanEntry {
    pub step: String,
    /// pending, in_progress or completed, as in the task list of the chat.
    pub status: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentSessionEvent {
    session_id: String,
    event: AgentEvent,
}

/// How a launched session uses the Halv Engine. Halv saves it in the session
/// row, so the next launch knows which restored sessions need the engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeadroomRoute {
    /// Nothing in the session environment points at an engine.
    Direct,
    /// The session traffic goes through the shared engine.
    Engine,
    /// The session traffic goes direct, but its nested Codex home routes
    /// the JEV Codex workers through the shared engine.
    Workers,
    /// The session traffic goes through an isolated engine (Kimi). That
    /// engine stops with the app and its port is not saved.
    Isolated,
}

impl HeadroomRoute {
    fn storage_name(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Engine => "engine",
            Self::Workers => "workers",
            Self::Isolated => "isolated",
        }
    }

    #[cfg(any(unix, test))]
    fn from_storage_name(value: &str) -> Option<Self> {
        match value {
            "direct" => Some(Self::Direct),
            "engine" => Some(Self::Engine),
            "workers" => Some(Self::Workers),
            "isolated" => Some(Self::Isolated),
            _ => None,
        }
    }

    /// The route of a launch: `meter` is the Headroom meter of the session
    /// and `proxy_source` tells if the session traffic goes through it.
    fn of_launch(meter: Option<&SessionSavingsMeter>, proxy_source: bool) -> Self {
        match meter {
            None => Self::Direct,
            Some(meter) if meter.shutdown_on_exit => Self::Isolated,
            Some(_) if proxy_source => Self::Engine,
            Some(_) => Self::Workers,
        }
    }

    /// The route of a row from 1.0.0 or older. The engine was always on
    /// then, so the lane and the stored subscription opt-in tell the route.
    #[cfg(any(unix, test))]
    fn legacy(
        agent_kind: AgentKind,
        lane_kind: SessionLaneKind,
        claude_subscription_proxy: bool,
    ) -> Self {
        match (agent_kind, lane_kind) {
            (AgentKind::Kimi, SessionLaneKind::KimiApiKey | SessionLaneKind::KimiSubscription) => {
                Self::Isolated
            }
            (AgentKind::Codex, SessionLaneKind::CodexChatGpt)
            | (
                AgentKind::Claude | AgentKind::Zai,
                SessionLaneKind::ClaudeApiKey | SessionLaneKind::ZaiGlm | SessionLaneKind::Custom,
            )
            | (AgentKind::Grok, SessionLaneKind::GrokApiKey) => Self::Engine,
            (AgentKind::Claude | AgentKind::Zai, SessionLaneKind::ClaudeSubscription) => {
                if claude_subscription_proxy {
                    Self::Engine
                } else {
                    Self::Workers
                }
            }
            _ => Self::Direct,
        }
    }

    /// True when something in the session environment points at the port of
    /// the shared engine, so a restored session needs it to run.
    #[cfg(any(unix, test))]
    fn needs_shared_engine(self) -> bool {
        matches!(self, Self::Engine | Self::Workers)
    }

    /// The proxy source of the savings meter.
    #[cfg(any(unix, test))]
    fn proxy_source(self) -> bool {
        matches!(self, Self::Engine | Self::Isolated)
    }
}

/// The Halv Engine route of one session. With the engine off, `sidecar` and
/// `port` are `None`: the lane goes direct to its upstream, and the context
/// only holds the nested Codex home that measures JEV worker usage.
#[derive(Clone)]
struct SessionProxyContext {
    sidecar: Option<SidecarManager>,
    port: Option<u16>,
    shutdown_on_exit: bool,
    nested_codex_home: Option<PathBuf>,
}

impl SessionProxyContext {
    fn direct() -> Self {
        Self {
            sidecar: None,
            port: None,
            shutdown_on_exit: false,
            nested_codex_home: None,
        }
    }

    fn routed(&self) -> bool {
        self.port.is_some()
    }

    /// A Headroom meter exists only when the session uses an engine.
    fn savings_meter(&self, project: &str) -> Option<SessionSavingsMeter> {
        self.sidecar.clone().map(|sidecar| SessionSavingsMeter {
            sidecar,
            project: project.to_string(),
            before: Mutex::new(None),
            shutdown_on_exit: self.shutdown_on_exit,
        })
    }
}

struct SessionSavingsMeter {
    sidecar: SidecarManager,
    project: String,
    before: Mutex<Option<ProjectSavingsTotals>>,
    shutdown_on_exit: bool,
}

#[derive(Clone, Copy, Default)]
struct TerminalSavingsSnapshot {
    proxy: Option<(u64, u64, u64)>,
    rtk: Option<u64>,
    crux: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TerminalSavingsSample {
    /// True for a Headroom sample; false for RTK and crux.
    from_proxy: bool,
    savings_tokens: u64,
    crux_tokens_saved: u64,
    cache_read_tokens: u64,
    turn_boundary: bool,
}

#[derive(Default)]
struct TerminalSavingsState {
    previous_proxy: u64,
    previous_requests: u64,
    previous_cache: u64,
    previous_rtk: u64,
    previous_crux: u64,
}

impl TerminalSavingsState {
    fn apply(&mut self, snapshot: TerminalSavingsSnapshot) -> Vec<TerminalSavingsSample> {
        let mut samples = Vec::new();
        if let Some((requests, tokens, cache_read)) = snapshot.proxy {
            let cache_growth = cache_read.saturating_sub(self.previous_cache);
            let proxy_sample = proxy_savings_sample(
                &mut self.previous_requests,
                requests,
                &mut self.previous_proxy,
                tokens,
            );
            if let Some((savings_tokens, turn_boundary)) = proxy_sample {
                samples.push(TerminalSavingsSample {
                    from_proxy: true,
                    savings_tokens,
                    crux_tokens_saved: 0,
                    cache_read_tokens: cache_growth,
                    turn_boundary,
                });
            } else if cache_growth > 0 {
                samples.push(TerminalSavingsSample {
                    from_proxy: true,
                    savings_tokens: 0,
                    crux_tokens_saved: 0,
                    cache_read_tokens: cache_growth,
                    turn_boundary: false,
                });
            }
            self.previous_cache = cache_read;
        }
        if let Some(tokens) = snapshot.rtk {
            let mut savings_tokens = None;
            apply_project_savings_sample(&mut self.previous_rtk, tokens, |savings| {
                savings_tokens = Some(savings);
            });
            if let Some(savings_tokens) = savings_tokens {
                samples.push(TerminalSavingsSample {
                    from_proxy: false,
                    savings_tokens,
                    crux_tokens_saved: 0,
                    cache_read_tokens: 0,
                    turn_boundary: false,
                });
            }
        }
        if let Some(tokens) = snapshot.crux {
            let mut savings_tokens = None;
            apply_project_savings_sample(&mut self.previous_crux, tokens, |savings| {
                savings_tokens = Some(savings);
            });
            if let Some(savings_tokens) = savings_tokens {
                samples.push(TerminalSavingsSample {
                    from_proxy: false,
                    savings_tokens,
                    crux_tokens_saved: savings_tokens,
                    cache_read_tokens: 0,
                    turn_boundary: false,
                });
            }
        }
        samples
    }
}

fn sample_terminal_savings_once(
    state: &Mutex<TerminalSavingsState>,
    finished: &AtomicBool,
    finalize: bool,
    read_snapshot: impl FnOnce() -> TerminalSavingsSnapshot,
    mut record: impl FnMut(TerminalSavingsSample),
) {
    let mut state = state.lock().expect("terminal savings state lock poisoned");
    if finished.load(Ordering::SeqCst) {
        return;
    }
    for sample in state.apply(read_snapshot()) {
        record(sample);
    }
    if finalize {
        finished.store(true, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct AgentSavingsSettleTracker {
    last: Option<ProjectSavingsTotals>,
    stable_samples: usize,
}

impl AgentSavingsSettleTracker {
    fn observe(
        &mut self,
        before: ProjectSavingsTotals,
        after: ProjectSavingsTotals,
        elapsed: Duration,
    ) -> bool {
        if self.last == Some(after) {
            self.stable_samples += 1;
        } else {
            self.last = Some(after);
            self.stable_samples = 1;
        }
        let tokens_increased = after.tokens_saved.saturating_sub(before.tokens_saved) > 0;
        let usd_increased = match (before.savings_usd, after.savings_usd) {
            (Some(before), Some(after)) => after > before,
            _ => false,
        };
        self.stable_samples >= SAVINGS_SETTLE_STABLE_SAMPLES
            && (tokens_increased || usd_increased || elapsed >= SAVINGS_SETTLE_ZERO_GRACE)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct MeasuredSavings {
    tokens_saved: u64,
    savings_usd: Option<f64>,
    /// The RTK and crux tokens inside `tokens_saved`. They count once, at
    /// the input price (ADR 0015). The rest are Headroom tokens.
    once_tokens: u64,
}

/// The transcript facts that price one saved turn (ADR 0015).
#[derive(Debug, Clone, Default, PartialEq)]
struct TurnPriceContext {
    observed_model: Option<String>,
    window_rate: Option<f64>,
    running_rate: Option<f64>,
    cache_write_1h_tokens: u64,
}

/// How a GUI conversation turn picks its agent session (#126). The default
/// keeps the session of the conversation on the active account.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ConversationLaunch {
    /// A wallet account for this conversation only. It never changes the
    /// active account or the account of other sessions.
    pub account_id: Option<String>,
    /// Start a handoff in a new native session. Do not reuse or
    /// resume an earlier session, or add implicit memories to this session.
    pub fresh_session: bool,
    /// Replay a native usage stop without reusing approvals or escalation.
    pub automatic_continuation: bool,
    /// Verify billing without changing the ordinary prompt into a preview.
    pub subscription_only: bool,
    /// Correlates a fresh send with its handoff claim.
    pub handoff_request_id: Option<Uuid>,
    pub dispatch_id: Option<Uuid>,
}

impl ConversationLaunch {
    pub(crate) fn restricts_billing(&self) -> bool {
        self.subscription_only || self.automatic_continuation
    }

    /// Whether a native model must refuse this send. The fields are listed so
    /// that a new one does not compile until someone decides its answer.
    pub(crate) fn needs_agent_session(&self) -> bool {
        let Self {
            account_id,
            fresh_session,
            automatic_continuation,
            subscription_only,
            handoff_request_id,
            // Every chat send has one. A native send uses it for Stop.
            dispatch_id: _,
        } = self;
        account_id.is_some()
            || *fresh_session
            || *automatic_continuation
            || *subscription_only
            || handoff_request_id.is_some()
    }

    pub(crate) fn validate_request(&self, has_conversation: bool) -> AgentSessionResult<()> {
        if self.handoff_request_id.is_some() && !self.fresh_session {
            return Err("A handoff request ID requires a fresh session.".to_string());
        }
        if self.automatic_continuation
            && (!has_conversation || !self.fresh_session || self.account_id.is_none())
        {
            return Err("Automatic continuation requires a conversation, a chosen account and a fresh session.".to_string());
        }
        Ok(())
    }

    pub(crate) fn validate_lane(
        &self,
        agent: AgentKind,
        lane: &SessionLane,
    ) -> AgentSessionResult<()> {
        if self.restricts_billing()
            && !matches!(
                (agent, lane),
                (AgentKind::Claude, SessionLane::ClaudeSubscription)
                    | (AgentKind::Codex, SessionLane::CodexChatGpt { .. })
            )
        {
            return Err(
                "Subscription-only sends require a Claude or Codex subscription session."
                    .to_string(),
            );
        }
        Ok(())
    }

    fn permission_mode(&self, requested: &str) -> AgentSessionResult<String> {
        if self.fresh_session && self.restricts_billing() {
            return Ok("read_only".to_string());
        }
        canonical_permission_mode(requested).map(|mode| mode.to_string())
    }

    fn memory_prefix_pending(&self) -> AtomicBool {
        AtomicBool::new(!self.fresh_session)
    }

    /// Without a chosen account, only a session on the active account
    /// matches. With one, only a session pinned to that account matches.
    fn runs_account(&self, pinned: bool, session_account_id: Option<&str>) -> bool {
        match self.account_id.as_deref() {
            None => !pinned,
            Some(account_id) => pinned && session_account_id == Some(account_id),
        }
    }

    /// True when this turn ends a live session of its conversation before
    /// it starts: the session runs another account, or it cannot take the
    /// turn. A conversation keeps one live session, so a pinned session
    /// (for example the Codex app-server of a continue) does not stay alive
    /// after the conversation moves to another account or agent.
    fn displaces(&self, session: ConversationSessionFacts<'_>) -> bool {
        session.live
            && (!self.runs_account(session.pinned, session.account_id)
                || self.fresh_session
                || !session.same_launch)
    }

    /// True when this turn uses `session`, live or by a resume of its
    /// native session. A fresh session never reuses or resumes one.
    fn reuses(&self, session: ConversationSessionFacts<'_>) -> bool {
        !self.fresh_session
            && session.same_launch
            && self.runs_account(session.pinned, session.account_id)
    }

    /// A Codex launch on a chosen account must confirm a ChatGPT
    /// subscription on its app-server, also when a later turn resumes the
    /// session that a continue pinned. A chosen account never falls back to
    /// an API key.
    fn requires_codex_subscription(&self, agent_kind: AgentKind) -> bool {
        agent_kind == AgentKind::Codex
            && (self.restricts_billing() || self.fresh_session || self.account_id.is_some())
    }
}

fn same_conversation_model(kind: AgentKind, existing: Option<&str>, requested: &str) -> bool {
    if kind == AgentKind::Claude {
        existing
            .and_then(claude_conversation_model)
            .zip(claude_conversation_model(requested))
            .is_some_and(|(a, b)| a == b)
    } else {
        existing == Some(requested)
    }
}

fn gui_chat_lane_option(kind: AgentKind, lane: &SessionLane) -> Option<&'static str> {
    match lane {
        SessionLane::ClaudeSubscription => Some("subscription"),
        SessionLane::CodexChatGpt { proxied: true } => Some("proxied"),
        SessionLane::CodexChatGpt { proxied: false } => Some("direct"),
        SessionLane::Custom { env } if kind == AgentKind::Acp && env.is_empty() => Some("acp"),
        _ => None,
    }
}

fn gui_chat_launch_options(
    kind: AgentKind,
    lane: &SessionLane,
    permission_mode: &str,
    pinned: bool,
    subscription_only: bool,
) -> Option<String> {
    let route = gui_chat_lane_option(kind, lane)?;
    Some(format!(
        "{route}:{permission_mode}:{pinned}:{subscription_only}"
    ))
}

struct GuiChatStartup<'a> {
    id: &'a str,
    title: &'a str,
    restore: bool,
    handoff: bool,
    /// The native session of a launch that this send replaces only to change
    /// the permission.
    replaced_native_id: Option<String>,
}

#[derive(Default)]
enum GuiChatResume {
    #[default]
    None,
    UnverifiedPermission,
    Resume(String),
}

impl GuiChatResume {
    fn native_id(&self) -> Option<&str> {
        match self {
            Self::Resume(id) => Some(id),
            _ => None,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn persisted_gui_native_session(
    storage: &Storage,
    chat: &GuiChatStartup<'_>,
    kind: AgentKind,
    lane: &SessionLane,
    account_id: Option<&str>,
    pinned: bool,
    cwd: &str,
    model: Option<&str>,
    permission: &str,
    subscription_only: bool,
    ponytail: PonytailMode,
) -> AgentSessionResult<GuiChatResume> {
    if let Some(id) = &chat.replaced_native_id {
        return Ok(GuiChatResume::Resume(id.clone()));
    }
    // An ACP agent gets the saved session and loads it only if it can.
    if !chat.restore || !matches!(kind, AgentKind::Claude | AgentKind::Codex | AgentKind::Acp) {
        return Ok(GuiChatResume::None);
    }
    let Some(options) = gui_chat_launch_options(kind, lane, permission, pinned, subscription_only)
    else {
        return Ok(GuiChatResume::None);
    };
    let Some(row) = storage
        .latest_gui_chat_session(chat.id)
        .map_err(|error| error.to_string())?
    else {
        return Ok(GuiChatResume::None);
    };
    let Some(id) = row.cli_session_id.filter(|id| !id.is_empty()) else {
        return Ok(GuiChatResume::None);
    };
    if row.agent_kind != kind.storage_name() {
        return Ok(GuiChatResume::None);
    }
    // The 1.0.7 writer did not store the launch permission. Neither the
    // default nor the current conversation preference proves the old policy.
    let Some(previous) = row.launch_options else {
        return Ok(GuiChatResume::UnverifiedPermission);
    };
    if previous != options
        || row.lane != lane.kind().storage_name()
        || row.cwd != cwd
        || row.account_id.as_deref() != account_id
        || row.ponytail_mode.as_deref() != Some(ponytail.as_str())
        || !model.is_some_and(|model| same_conversation_model(kind, row.model.as_deref(), model))
    {
        return Ok(GuiChatResume::None);
    }
    Ok(GuiChatResume::Resume(id))
}

/// Sends a `chat_delta` event. The remote gateway follows it, so that the chat
/// can ask the paired phone for attention.
fn emit_chat_delta(app: &AppHandle, payload: serde_json::Value) {
    crate::remote::observe_chat_json(app, &payload);
    let _ = app.emit("chat_delta", payload);
}

fn native_context_reset_delta(conversation_id: &str) -> serde_json::Value {
    serde_json::json!({
        "conversationId": conversation_id, "kind": "delta", "nativeContextReset": true,
    })
}

fn emit_native_context_reset(app: &AppHandle, conversation_id: &str) {
    emit_chat_delta(app, native_context_reset_delta(conversation_id));
}

/// What `handle_event` needs from the desktop app. The tests drive the same
/// event steps through a fixture host, so the SessionInit wiring is covered.
trait SessionEventHost {
    fn persist(&self, session: &ManagedAgentSession);
    /// The memories of the session's conversation.
    fn memory_instructions(&self, session: &ManagedAgentSession) -> Option<String>;
    fn emit_native_context_reset(&self, conversation_id: &str);
    fn refresh_savings_sources(&self, session: &ManagedAgentSession);
    fn handle_conversation_event(
        &self,
        session: &ManagedAgentSession,
        event: &AgentEvent,
        provider_turn_id: Option<&str>,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
    ) -> bool;
    fn persist_turn(
        &self,
        session: &ManagedAgentSession,
        usage: &TurnUsage,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
        has_message_snapshot: bool,
    );
    fn emit(&self, session: &ManagedAgentSession, event: AgentEvent);
    fn fail_codex_initialization(&self, session: &ManagedAgentSession, message: String);
}

/// The desktop app behind `handle_event`.
struct DesktopHost<'a>(&'a AppHandle);

impl SessionEventHost for DesktopHost<'_> {
    fn persist(&self, session: &ManagedAgentSession) {
        session.persist(self.0);
    }

    fn memory_instructions(&self, session: &ManagedAgentSession) -> Option<String> {
        let storage = self.0.try_state::<Storage>()?;
        let conversation_id = session.snapshot().conversation_id?;
        chat::memory_instructions_for_conversation(self.0, &storage, &conversation_id)
    }

    fn emit_native_context_reset(&self, conversation_id: &str) {
        emit_native_context_reset(self.0, conversation_id);
    }

    fn refresh_savings_sources(&self, session: &ManagedAgentSession) {
        session.refresh_savings_sources(self.0);
    }

    fn handle_conversation_event(
        &self,
        session: &ManagedAgentSession,
        event: &AgentEvent,
        provider_turn_id: Option<&str>,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
    ) -> bool {
        session.handle_conversation_event(
            self.0,
            event,
            provider_turn_id,
            savings,
            crux_tokens_saved,
        )
    }

    fn persist_turn(
        &self,
        session: &ManagedAgentSession,
        usage: &TurnUsage,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
        has_message_snapshot: bool,
    ) {
        session.persist_turn(
            self.0,
            usage,
            savings,
            crux_tokens_saved,
            has_message_snapshot,
        );
    }

    fn emit(&self, session: &ManagedAgentSession, event: AgentEvent) {
        session.emit(self.0, event);
    }

    fn fail_codex_initialization(&self, session: &ManagedAgentSession, message: String) {
        session.fail_codex_initialization(self.0, message);
    }
}

fn gui_conversation_session_is_live(snapshot: &AgentSession) -> bool {
    matches!(
        snapshot.status.as_str(),
        "starting" | "running" | "waiting_input"
    )
}

/// The facts of one session of the conversation that decide if a GUI turn
/// reuses it or ends it.
#[derive(Debug, Clone, Copy)]
struct ConversationSessionFacts<'a> {
    pinned: bool,
    account_id: Option<&'a str>,
    live: bool,
    /// Same agent, lane, permission mode, Ponytail mode and model.
    same_launch: bool,
}

#[derive(Debug)]
pub(crate) struct ConversationAgentTurnResult {
    pub assistant_message: String,
    pub usage: TurnUsage,
    /// Stop ended the turn before the CLI had the prompt.
    pub prompt_not_delivered: bool,
}

// Keep session selection and turn dispatch shared. Only the desktop process
// and its UI hooks are absent from the in-memory transport.
enum ConversationTransport<'a> {
    Desktop {
        app: &'a AppHandle,
        sidecar: &'a SidecarManager,
    },
    #[cfg(test)]
    InMemory(&'a subscription_tests::FakeTransport),
}

impl ConversationTransport<'_> {
    fn app(&self) -> Option<&AppHandle> {
        match self {
            Self::Desktop { app, .. } => Some(app),
            #[cfg(test)]
            Self::InMemory(_) => None,
        }
    }

    /// Whether a new launch needs the wallet account of its lane.
    fn reads_account(&self) -> bool {
        match self {
            Self::Desktop { .. } => true,
            #[cfg(test)]
            Self::InMemory(fixture) => fixture.reads_account,
        }
    }

    /// The memories that the first prompt of a conversation carries.
    fn memory_instructions(&self, storage: &Storage, conversation_id: &str) -> Option<String> {
        match self {
            Self::Desktop { app, .. } => {
                chat::memory_instructions_for_conversation(app, storage, conversation_id)
            }
            #[cfg(test)]
            Self::InMemory(fixture) => fixture.memories.map(str::to_owned),
        }
    }

    fn close(&self, session: &ManagedAgentSession) -> AgentSessionResult<()> {
        match self {
            Self::Desktop { app, .. } => session.kill(app).map(|_| ()),
            #[cfg(test)]
            Self::InMemory(_) => {
                session.writer.lock().unwrap().take();
                session.set_status("exited");
                Ok(())
            }
        }
    }

    /// Emits the `error` event of a stopped handoff. The send calls it before
    /// it returns, while the claim still holds.
    fn report_cancelled(&self, conversation_id: &str) -> ConversationSendError {
        let payload = serde_json::json!({
            "conversationId": conversation_id,
            "kind": "error",
            "text": HANDOFF_CANCELLED,
        });
        self.emit_delta(payload);
        ConversationSendError::Cancelled
    }

    fn emit_delta(&self, payload: serde_json::Value) {
        match self {
            Self::Desktop { app, .. } => {
                emit_chat_delta(app, payload);
            }
            #[cfg(test)]
            Self::InMemory(fixture) => fixture.events.lock().unwrap().push(payload),
        }
    }

    fn finish_user_stop(
        &self,
        storage: &Storage,
        conversation_id: &str,
        model: &str,
        ponytail_mode: PonytailMode,
        assistant_message: String,
        prompt_not_delivered: bool,
    ) -> TurnOutcome {
        if !assistant_message.is_empty() {
            storage
                .insert_message_with_ponytail(
                    NewMessage {
                        conversation_id,
                        role: "assistant",
                        content: &assistant_message,
                        model: Some(model),
                        input_tokens: None,
                        output_tokens: None,
                        error: false,
                        mentions: None,
                    },
                    Some(ponytail_mode),
                )
                .map_err(|error| error.to_string())?;
        }
        self.emit_delta(serde_json::json!({"conversationId": conversation_id, "kind": "done"}));
        Ok(ConversationAgentTurnResult {
            assistant_message,
            usage: TurnUsage::default(),
            prompt_not_delivered,
        })
    }

    /// Waits for a stopped turn to end, up to `HANDOFF_CANCEL_GRACE`.
    /// `None` means the destination did not answer in time.
    async fn cancel_grace(
        &self,
        completion: &mut TurnCompletion,
    ) -> Option<Result<TurnOutcome, oneshot::error::RecvError>> {
        match self {
            Self::Desktop { .. } => tokio::time::timeout(HANDOFF_CANCEL_GRACE, completion)
                .await
                .ok(),
            // The fixture ends the grace when the test says the time is up.
            #[cfg(test)]
            Self::InMemory(fixture) => tokio::select! {
                biased;
                result = completion => Some(result),
                _ = fixture.cancel_grace.notified() => None,
            },
        }
    }

    async fn verify_codex(
        &self,
        session: &ManagedAgentSession,
        account_id: Option<&str>,
    ) -> AgentSessionResult<()> {
        if self.app().is_some() {
            let account = crate::wallet::session_account(
                AgentKind::Codex,
                SessionLaneKind::CodexChatGpt,
                account_id,
                None,
            )?;
            if !account.is_some_and(|account| {
                account.pinned && account.codex_home() == session.codex_launch_home
            }) {
                return Err("The selected Codex account does not match this session.".to_string());
            }
        }
        let (requests, reply) = {
            let mut state = session
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned");
            let AdapterState::Codex(state) = &mut *state else {
                return Err("Codex adapter received incompatible session state".to_string());
            };
            state.recheck_subscription()
        };
        for request in requests {
            session.write_protocol_line(&request)?;
        }
        let unavailable =
            || "Codex did not confirm subscription billing on this session.".to_string();
        match self {
            Self::Desktop { .. } => tokio::time::timeout(CODEX_INIT_TIMEOUT, reply)
                .await
                .map_err(|_| unavailable())?,
            #[cfg(test)]
            Self::InMemory(_) => reply.await,
        }
        .map_err(|_| unavailable())?
    }
}

fn claude_token_fingerprint(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

#[derive(Debug)]
pub(crate) enum ConversationSendError {
    Other(String),
    /// Halv refused the launch before it started or reused an agent: the
    /// request, the credential or the selected account is not valid.
    NotStarted(String),
    PreSubmitRejected(String),
    /// A Stop ended the handoff before its reply was written. The manager
    /// already emitted its `error` event while the claim still held.
    Cancelled,
}

impl From<String> for ConversationSendError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

type TurnOutcome = Result<ConversationAgentTurnResult, ConversationSendError>;
type TurnCompletion = oneshot::Receiver<TurnOutcome>;

/// Ends a handoff turn after a Stop of its conversation. The claim of the
/// send stays held until this returns, so no later send can start while the
/// destination can still write.
///
/// 1. The Stop and the end of the turn race on the bridge lock. If the end
///    won (its reply or error is being written), that result stands: a
///    committed reply is never lost, and it is never written twice.
/// 2. Else the turn is marked stopped. From then on it writes nothing.
/// 3. The CLI gets an interrupt request and `HANDOFF_CANCEL_GRACE` to end
///    the turn, so it can stop its own tools.
/// 4. The session that this handoff opened then ends, also after a clean
///    answer: the conversation never committed the turn, so no later turn may
///    reuse a session that holds its context. A session that the send did not
///    open is never ended.
async fn stop_handoff_turn(
    transport: &ConversationTransport<'_>,
    managed: &ManagedAgentSession,
    conversation_id: &str,
    opened_for_handoff: bool,
    mut completion: TurnCompletion,
) -> TurnOutcome {
    let unanswered = || {
        format!(
            "{} turn ended without a result",
            managed.snapshot().agent_kind.display_name()
        )
    };
    if !managed.handoff_stop_won.load(Ordering::SeqCst) {
        return completion.await.map_err(|_| unanswered())?;
    }
    let provider_turn_id = managed
        .conversation_turn
        .lock()
        .expect("conversation turn lock poisoned")
        .as_ref()
        .and_then(|turn| turn.provider_turn_id.clone());
    let interrupt = managed.interrupt_line(provider_turn_id.as_deref());
    let answer = match interrupt.map(|line| managed.write_protocol_line(&line)) {
        Some(Ok(())) => transport.cancel_grace(&mut completion).await,
        // No request reached the CLI, so no answer can come.
        Some(Err(_)) | None => None,
    };
    if let Some(Ok(Ok(result))) = answer {
        // Not reachable: a marked turn cannot commit. Keep a reply if one
        // ever arrives, and keep its session.
        return Ok(result);
    }
    // Takes the turn if the destination did not end it in time. Its result
    // is the cancel, and nothing of it is written.
    managed.cancel_conversation_turn(HANDOFF_CANCELLED);
    if opened_for_handoff {
        close_stopped_handoff_session(transport, managed);
    }
    Err(transport.report_cancelled(conversation_id))
}

/// Ends only the session that a stopped handoff opened: its own CLI child,
/// never a process found by name, another conversation, or a terminal.
fn close_stopped_handoff_session(
    transport: &ConversationTransport<'_>,
    managed: &ManagedAgentSession,
) {
    if let Err(error) = transport.close(managed) {
        eprintln!(
            "Cannot end the stopped handoff session {}: {error}",
            managed.snapshot().id
        );
    }
}

struct ConversationTurnBridge {
    conversation_id: String,
    model: String,
    preview_only: bool,
    handoff: Option<PendingHandoff>,
    assistant_message: String,
    provider_turn_id: Option<String>,
    /// Text, tool activity and limit signals of this turn only.
    activity: turn_stop::TurnActivity,
    automatic_source: Option<turn_stop::TurnStop>,
    /// A Stop of this handoff turn. From then on the turn writes nothing:
    /// no delta, reply, error row or typed stop. See `take_live_turn`.
    cancelled: bool,
    /// The CLI has the prompt. Before that, Stop has nothing to interrupt
    /// and no reply to wait for. See `take_turn_stopped_before_prompt`.
    prompt_written: bool,
    // The send owns persistence after Stop, even if the CLI never answers.
    user_stop: tokio::sync::watch::Sender<Option<String>>,
    completion: Option<oneshot::Sender<Result<ConversationAgentTurnResult, ConversationSendError>>>,
}

struct PendingHandoff {
    backend: &'static str,
    subscription_account_id: Option<String>,
    prompt: String,
}

fn finish_conversation_reply(
    storage: &Storage,
    turn: &ConversationTurnBridge,
    reply: NewMessage<'_>,
    ponytail_mode: Option<PonytailMode>,
    stopped_progress: Option<turn_stop::TurnProgress>,
) -> AgentSessionResult<Option<String>> {
    match &turn.handoff {
        // No accepted handoff means Retry still sees the original prompt,
        // route, and reply. Do not write even an error row with the target model.
        Some(_) if stopped_progress == Some(turn_stop::TurnProgress::None) => Ok(None),
        Some(handoff) => storage
            .insert_agent_handoff_reply(
                handoff.backend,
                handoff.subscription_account_id.as_deref(),
                &handoff.prompt,
                reply,
                ponytail_mode,
            )
            .map(Some)
            .map_err(|error| error.to_string()),
        None => storage
            .insert_message_with_ponytail(reply, ponytail_mode)
            .map(|message| Some(message.id))
            .map_err(|error| error.to_string()),
    }
}

#[derive(Debug, Clone, PartialEq)]
enum ConversationEventMapping {
    Delta(String),
    Completed(TurnUsage),
    Error(String),
    Ignore,
}

fn humanize_tool_name(name: &str) -> String {
    if name.contains('/') || name.chars().any(char::is_whitespace) {
        return name.to_string();
    }

    let mut humanized = String::with_capacity(name.len());
    let mut characters = name.chars().peekable();
    let mut previous = None;

    while let Some(character) = characters.next() {
        let next_is_lowercase = characters
            .peek()
            .map(|next| next.is_lowercase())
            .unwrap_or(false);
        let starts_word = previous
            .map(|previous: char| {
                character.is_uppercase() && (previous.is_lowercase() || next_is_lowercase)
            })
            .unwrap_or(false);

        if starts_word {
            humanized.push(' ');
        }
        if previous.is_none() || starts_word {
            humanized.extend(character.to_uppercase());
        } else {
            humanized.push(character);
        }

        previous = Some(character);
    }

    humanized
}

fn tool_call_detail(summary_json: &str) -> Option<String> {
    let summary = serde_json::from_str::<serde_json::Value>(summary_json).ok()?;
    let object = summary.as_object()?;

    for key in [
        "command",
        "query",
        "file_path",
        "path",
        "pattern",
        "url",
        "description",
    ] {
        let Some(value) = object.get(key).and_then(serde_json::Value::as_str) else {
            continue;
        };
        let normalized = value
            .replace('`', "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if normalized.is_empty() {
            continue;
        }

        let mut chars = normalized.chars();
        let mut detail = chars.by_ref().take(96).collect::<String>();
        if chars.next().is_some() {
            detail.push('…');
        }
        return Some(detail);
    }

    None
}

fn split_codex_turn_event(event: AgentEvent) -> (AgentEvent, Option<String>) {
    match event {
        AgentEvent::CodexTurn { turn_id, event } => (*event, Some(turn_id)),
        event => (event, None),
    }
}

/// Gives the public event, and whether it ended the turn with an error.
fn split_failed_turn_event(event: AgentEvent) -> (AgentEvent, bool) {
    match event {
        AgentEvent::TurnFailed { message } => (AgentEvent::ProtocolError { message }, true),
        event => (event, false),
    }
}

fn map_agent_event_to_conversation(
    agent_kind: AgentKind,
    event: &AgentEvent,
) -> ConversationEventMapping {
    match event {
        AgentEvent::TextDelta { text } => ConversationEventMapping::Delta(text.clone()),
        AgentEvent::ToolCallStarted { name, summary_json } => {
            let human_name = humanize_tool_name(name);
            ConversationEventMapping::Delta(match tool_call_detail(summary_json) {
                Some(detail) => format!("\n\n_{human_name}: {detail}._\n\n"),
                None => format!("\n\n_{human_name}._\n\n"),
            })
        }
        AgentEvent::TurnCompleted { usage } => ConversationEventMapping::Completed(usage.clone()),
        AgentEvent::ProtocolError { message } | AgentEvent::TurnFailed { message } => {
            ConversationEventMapping::Error(message.clone())
        }
        AgentEvent::SessionExited { code } => ConversationEventMapping::Error(format!(
            "{} exited before the turn completed{}",
            agent_kind.display_name(),
            code.map(|value| format!(" with status {value}"))
                .unwrap_or_default()
        )),
        _ => ConversationEventMapping::Ignore,
    }
}

/// The chat_delta of the command card of an ACP terminal, or of a tool call,
/// plan or thought of an ACP agent, without its conversationId. These are live
/// only: they are not saved with the turn.
fn command_card_delta(event: &AgentEvent) -> Option<serde_json::Value> {
    Some(match event {
        AgentEvent::CommandStarted {
            call_id,
            command,
            cwd,
        } => serde_json::json!({
            "kind": "tool_call",
            "callId": call_id,
            "toolKind": "shell",
            "command": command,
            "cwd": cwd,
            "status": "running",
        }),
        AgentEvent::CommandOutput { call_id, text } => serde_json::json!({
            "kind": "tool_output",
            "callId": call_id,
            "tail": text,
        }),
        AgentEvent::CommandFinished {
            call_id,
            exit_code,
            signal,
            wall_time_ms,
            truncated,
        } => serde_json::json!({
            "kind": "tool_result",
            "callId": call_id,
            "status": match (signal, exit_code) {
                (Some(_), _) => "interrupted",
                (None, Some(0)) => "completed",
                _ => "failed",
            },
            "exitCode": exit_code,
            "wallTimeMs": wall_time_ms,
            "truncatedOutput": truncated,
        }),
        AgentEvent::AcpToolCall {
            call_id,
            title,
            tool_kind,
            status,
            locations,
            diff,
            output,
        } => {
            let mut delta = serde_json::json!({
                "kind": "tool_call",
                "callId": call_id,
                "toolKind": "acp",
            });
            for (key, value) in [
                ("command", title),
                ("acpKind", tool_kind),
                ("status", status),
                ("diff", diff),
                ("output", output),
            ] {
                if let Some(value) = value {
                    delta[key] = value.clone().into();
                }
            }
            if let Some(locations) = locations {
                delta["locations"] = locations.clone().into();
            }
            delta
        }
        AgentEvent::AcpPlan { entries } => serde_json::json!({
            "kind": "task_list",
            "plan": entries,
        }),
        AgentEvent::AcpThought { text } => serde_json::json!({
            "kind": "reasoning",
            "text": text,
        }),
        _ => return None,
    })
}

/// The content of the error row of a stopped turn. It keeps the partial
/// answer, as the native chat path does; the `error` delta tells the error.
fn stopped_turn_content<'a>(assistant_message: &'a str, message: &'a str) -> &'a str {
    if assistant_message.trim().is_empty() {
        message
    } else {
        assistant_message
    }
}

fn conversation_token_usage(usage: &TurnUsage) -> serde_json::Value {
    serde_json::json!({
        "inputTokens": u64_to_i64(usage.input_tokens),
        "outputTokens": u64_to_i64(usage.output_tokens),
        "totalTokens": u64_to_i64(
            usage.input_tokens.saturating_add(usage.output_tokens),
        ),
        "cachedTokens": u64_to_i64(usage.cache_read_tokens),
        "reasoningTokens": 0,
    })
}

struct ObservedTerminalLimit {
    event: transcript_watcher::TerminalUsageLimit,
    input: Option<crate::terminal::TerminalInputStamp>,
    turn: Option<u64>,
    /// Codex only: the rollout that holds the refusal.
    rollout: Option<Arc<codex_limit::BoundRollout>>,
}

impl ObservedTerminalLimit {
    fn preflight_claude_restart(
        &mut self,
        status: impl FnOnce() -> Option<crate::agent_status::AgentStatusEntry>,
        session: &AgentSession,
        automatic: bool,
        projects: Option<&Path>,
    ) -> AgentSessionResult<()> {
        let result = with_current_limit_refusal(
            status,
            session,
            &self.event.refusal_uuid,
            automatic,
            self.turn,
            projects,
            || Ok(()),
        );
        if matches!(&result, Err(error) if error == LIMIT_PARTIAL_OUTPUT) {
            self.offer_manual_resume_after_partial_output();
        }
        result?;
        self.event.restart_attempted = true;
        self.event.manual_resume_available = false;
        Ok(())
    }

    fn offer_manual_resume_after_partial_output(&mut self) {
        self.event.restart_attempted = true;
        self.event.partial_output = Some(true);
        self.event.manual_resume_available = true;
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum ClaudeRestartResume {
    #[default]
    NotPending,
    Pending,
    Failed,
}

impl ClaudeRestartResume {
    fn at_launch(kind: AgentKind, restart_resume: bool) -> Self {
        if kind == AgentKind::Claude && restart_resume {
            Self::Pending
        } else {
            Self::NotPending
        }
    }
}

#[derive(Default)]
enum HandoffNativeId {
    #[default]
    NotPending,
    // The destination needs this ID on the wire, but a later send must
    // not restore its context until the conversation accepts the handoff.
    Pending(Option<String>),
}

struct ManagedAgentSession {
    terminal_limit: Mutex<Option<ObservedTerminalLimit>>,
    // A discovered rollout id is not proof of which process wrote it.
    codex_limit_resume: std::sync::OnceLock<(String, PathBuf)>,
    record: Mutex<AgentSession>,
    adapter: &'static dyn AgentAdapter,
    adapter_state: Mutex<AdapterState>,
    lane: SessionLane,
    credentials_rehydrated: bool,
    account_pinned: bool,
    restricted_billing: bool,
    claude_token_fingerprint: Option<[u8; 32]>,
    codex_launch_home: Option<PathBuf>,
    permission_mode: String,
    /// The mode that the user saved. Plan mode can launch another one.
    saved_permission_mode: String,
    writer: Mutex<Option<ProtocolWriter>>,
    process: Mutex<Option<adapter::AdapterChild>>,
    stderr_output: Arc<Mutex<StderrTail>>,
    closing: AtomicBool,
    /// Halv ended this idle session only to give its slot to another launch.
    /// Its conversation can continue the native session.
    parked: AtomicBool,
    finishing: AtomicBool,
    finished: AtomicBool,
    // True after a waiter thread owns the child reap for this session.
    process_waiter_spawned: AtomicBool,
    active_sessions: Arc<AtomicUsize>,
    turn_index: AtomicUsize,
    savings_meter: Option<SessionSavingsMeter>,
    terminal_savings: Option<Mutex<TerminalSavingsState>>,
    // Session-scoped RTK and crux ledgers share one delta state. GUI turns
    // consume these deltas when their Headroom savings settle.
    rtk_session_db: Option<std::path::PathBuf>,
    crux_session_ledger: Option<std::path::PathBuf>,
    rtk_source_path: std::path::PathBuf,
    crux_source_path: std::path::PathBuf,
    proxy_source: bool,
    rtk_instruction: bool,
    memory_generation_effort: String,
    memory_prefix: MemoryPrefixFlags,
    conversation_turn: Mutex<Option<ConversationTurnBridge>>,
    handoff_stop_won: AtomicBool,
    handoff_native_id: Mutex<HandoffNativeId>,
    stopped_turn: Mutex<Option<turn_stop::TurnStop>>,
    claude_restart_resume: Mutex<ClaudeRestartResume>,
    nested_codex_usage_before: Mutex<Option<TurnUsage>>,
    nested_codex_home: Option<PathBuf>,
    // The transcript reader of ADR 0015, and the window that the current
    // turn already read.
    usage_meter: Mutex<usage_meter::SessionUsageMeter>,
    pending_usage_window: Mutex<Option<usage_meter::PricedUsage>>,
    /// Holds a send between its read of the native ID and its encode.
    #[cfg(test)]
    before_turn_encode: Option<Arc<tokio::sync::Notify>>,
}

fn latest_user_message_for_memory(
    storage: &Storage,
    conversation_id: &str,
) -> AgentSessionResult<Option<String>> {
    storage
        .get_messages(conversation_id)
        .map_err(|error| error.to_string())
        .map(|messages| chat::background_recent_user_message(&messages).map(str::to_string))
}

pub(crate) fn maybe_schedule_conversation_memories(
    preview_only: bool,
    assistant_message: &str,
    recent_user_message: impl FnOnce() -> AgentSessionResult<Option<String>>,
    schedule: impl FnOnce(&str),
) -> AgentSessionResult<()> {
    if preview_only || assistant_message.trim().is_empty() {
        return Ok(());
    }
    if let Some(user_message) = recent_user_message()? {
        schedule(&user_message);
    }
    Ok(())
}

/// Whether the first prompt of a new session carries the memories.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MemoryPrefix {
    pending: bool,
    /// A resumed session already has them, unless the agent starts over
    /// without its context.
    after_reset: bool,
}

impl MemoryPrefix {
    /// A session that the manager did not launch for a conversation.
    const FIRST_PROMPT: Self = Self {
        pending: true,
        after_reset: false,
    };

    fn at_launch(launch: &ConversationLaunch, restart_resume: bool) -> Self {
        let memories = launch.memory_prefix_pending().into_inner();
        Self {
            pending: memories && !restart_resume,
            after_reset: memories && restart_resume,
        }
    }
}

/// The memory flags of a session. There is no default: every launch states
/// them, so a launch path cannot leave them unarmed.
struct MemoryPrefixFlags {
    pending: AtomicBool,
    /// Set when a resumed session started without the memories. If the agent
    /// starts over without that session's context, they go out after all.
    after_reset: AtomicBool,
}

impl MemoryPrefixFlags {
    fn new(prefix: MemoryPrefix) -> Self {
        Self {
            pending: AtomicBool::new(prefix.pending),
            after_reset: AtomicBool::new(prefix.after_reset),
        }
    }
}

fn prefix_memories_for_first_turn(
    memory_prefix_pending: &AtomicBool,
    original_text: &str,
    memory_instructions: impl FnOnce() -> Option<String>,
) -> String {
    if !memory_prefix_pending.load(Ordering::SeqCst) {
        return original_text.to_string();
    }
    let Some(memory_instructions) = memory_instructions() else {
        return original_text.to_string();
    };
    memory_prefix_pending.store(false, Ordering::SeqCst);
    format!("<halv-memories>\n{memory_instructions}\n</halv-memories>\n\n{original_text}")
}

#[cfg(test)]
fn find_pending_permission<'a>(
    pending: &'a HashMap<String, adapter::PendingPermission>,
    request_id: &str,
) -> AgentSessionResult<&'a adapter::PendingPermission> {
    pending
        .get(request_id)
        .ok_or_else(|| format!("permission request `{request_id}` is unknown or already resolved"))
}

#[cfg(test)]
fn drain_pending_permission_events(
    pending: &mut HashMap<String, adapter::PendingPermission>,
) -> Vec<AgentEvent> {
    let mut request_ids = pending
        .drain()
        .map(|(request_id, _)| request_id)
        .collect::<Vec<_>>();
    request_ids.sort();
    request_ids
        .into_iter()
        .map(|request_id| AgentEvent::PermissionResolved {
            request_id,
            approved: false,
        })
        .collect()
}

impl ManagedAgentSession {
    fn snapshot(&self) -> AgentSession {
        self.record
            .lock()
            .expect("agent session record lock poisoned")
            .clone()
    }

    fn refresh_savings_sources(&self, app: &AppHandle) {
        let savings_sources = SavingsSources::from_paths(
            &self.rtk_source_path,
            &self.crux_source_path,
            self.proxy_source,
            self.rtk_instruction,
        );
        let changed = {
            let mut record = self
                .record
                .lock()
                .expect("agent session record lock poisoned");
            replace_savings_sources(&mut record.savings_sources, savings_sources)
        };
        if changed {
            self.emit(app, AgentEvent::SavingsSourcesChanged { savings_sources });
        }
    }

    fn set_status(&self, status: &str) -> AgentSession {
        let mut record = self
            .record
            .lock()
            .expect("agent session record lock poisoned");
        record.status = status.to_string();
        record.last_active_at = Utc::now().to_rfc3339();
        record.clone()
    }

    fn begin_codex_init_flush(&self) -> bool {
        self.adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .begin_init_flush()
    }

    fn remember_codex_protocol_error(&self, message: &str) {
        self.adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .remember_protocol_error(message);
    }

    /// Arms the memories of the first prompt of a session that the
    /// in-memory transport built from a fixture. The desktop arms them when
    /// it builds the session.
    #[cfg(test)]
    fn arm_memory_prefix(&self, prefix: MemoryPrefix) {
        self.memory_prefix
            .pending
            .store(prefix.pending, Ordering::SeqCst);
        self.memory_prefix
            .after_reset
            .store(prefix.after_reset, Ordering::SeqCst);
    }

    /// The part of `handle_event` for SessionInit that needs no app. When
    /// the agent started over without the resumed context, the memories go
    /// out and `emit_reset` gets the conversation.
    fn on_session_init(
        &self,
        memory_instructions: impl FnOnce() -> Option<String>,
        emit_reset: impl FnOnce(&str),
    ) {
        if self.take_native_context_reset(memory_instructions) {
            if let Some(id) = self.snapshot().conversation_id.as_deref() {
                emit_reset(id);
            }
        }
    }

    /// True once after the agent started a session without the context of
    /// the one it was asked to resume. The memories that the resumed launch
    /// left out then go with the first prompt, also one queued meanwhile.
    fn take_native_context_reset(
        &self,
        memory_instructions: impl FnOnce() -> Option<String>,
    ) -> bool {
        let reset = self
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .take_native_context_reset();
        if reset && self.memory_prefix.after_reset.swap(false, Ordering::SeqCst) {
            self.memory_prefix.pending.store(true, Ordering::SeqCst);
            // Load outside the adapter lock: it reads preferences and storage.
            let instructions = memory_instructions();
            let mut state = self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned");
            if let Some(text) = state.first_queued_message() {
                *text = prefix_memories_for_first_turn(&self.memory_prefix.pending, text, || {
                    instructions
                });
            }
        }
        reset
    }

    fn flush_codex_init_messages(&self, cli_session_id: &str) -> AgentSessionResult<()> {
        loop {
            let line = {
                let mut state = self
                    .adapter_state
                    .lock()
                    .expect("agent adapter state lock poisoned");
                let Some(message) = state.next_queued_message() else {
                    return Ok(());
                };
                self.adapter.encode_user_message(
                    &mut state,
                    &message,
                    TurnKind::Queued { cli_session_id },
                )?
            };
            if let Some(line) = line {
                if !self.write_turn_start_line(&line)? {
                    return Ok(());
                }
            }
        }
    }

    fn fail_codex_initialization(&self, app: &AppHandle, message: String) {
        if self.finished.load(Ordering::SeqCst) {
            return;
        }
        self.adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .mark_init_failed();
        self.set_status("failed");
        self.persist(app);
        self.handle_event(app, AgentEvent::ProtocolError { message });
        self.writer
            .lock()
            .expect("agent session writer lock poisoned")
            .take();
        if self.process_waiter_spawned.load(Ordering::SeqCst) {
            let mut process = self
                .process
                .lock()
                .expect("agent session process lock poisoned");
            if let Some(child) = process.as_mut() {
                let _ = child.kill();
            }
        } else {
            // No waiter thread exists. Reap the child here so it cannot
            // stay a zombie, then finish the session.
            stop_managed_child(self);
            self.finish(app, None, false);
        }
    }

    fn persist_with_storage(&self, storage: &Storage) -> AgentSessionResult<()> {
        let record = self
            .record
            .lock()
            .expect("agent session record lock poisoned");
        self.persist_record(storage, &record)
    }

    fn persist_record(&self, storage: &Storage, snapshot: &AgentSession) -> AgentSessionResult<()> {
        let options = (snapshot.mode == SessionMode::Gui && snapshot.conversation_id.is_some())
            .then(|| {
                gui_chat_launch_options(
                    self.adapter.kind(),
                    &self.lane,
                    &self.permission_mode,
                    self.account_pinned,
                    self.restricted_billing,
                )
            })
            .flatten();
        persist_snapshot_with_chat_launch(
            storage,
            snapshot,
            snapshot.model.as_deref().zip(options.as_deref()),
        )
    }

    fn persist_with_storage_and_savings_paths(&self, storage: &Storage) -> AgentSessionResult<()> {
        let snapshot = self.snapshot();
        self.persist_with_storage(storage)?;
        self.persist_savings_paths(storage, snapshot)
    }

    fn persist_savings_paths(
        &self,
        storage: &Storage,
        snapshot: AgentSession,
    ) -> AgentSessionResult<()> {
        let id = snapshot.id;
        let billing =
            crate::storage::savings_dollars::lane_billing(snapshot.lane_kind.storage_name());
        if let Err(error) = storage.set_agent_session_billing(&id, billing) {
            eprintln!("failed to save the billing of agent session `{id}`: {error}");
        }
        let route =
            HeadroomRoute::of_launch(self.savings_meter.as_ref(), snapshot.savings_sources.proxy);
        if let Err(error) = storage.set_agent_session_headroom_route(&id, route.storage_name()) {
            eprintln!("failed to save the Halv Engine route of agent session `{id}`: {error}");
        }
        storage
            .update_agent_session_savings_paths(
                &id,
                Some(&self.rtk_source_path),
                Some(&self.crux_source_path),
            )
            .map_err(|error| error.to_string())
    }

    fn persist(&self, app: &AppHandle) {
        let Some(storage) = app.try_state::<Storage>() else {
            return;
        };
        if let Err(error) = self.persist_with_storage(&storage) {
            eprintln!("failed to persist agent session: {error}");
        }
    }

    fn emit(&self, app: &AppHandle, event: AgentEvent) {
        let snapshot = self.snapshot();
        if let AgentEvent::TurnStarted { turn_id } = &event {
            crate::checkpoints::spawn_turn_checkpoint(
                app,
                snapshot.id.clone(),
                snapshot.cwd.clone(),
                turn_id.clone(),
            );
        }
        let payload = AgentSessionEvent {
            session_id: snapshot.id,
            event,
        };
        let _ = app.emit(AGENT_SESSION_EVENT, payload);
    }

    fn conversation_facts<'a>(
        &self,
        snapshot: &'a AgentSession,
        agent_kind: AgentKind,
        lane: &SessionLane,
        permission_mode: &str,
        ponytail_mode: PonytailMode,
        model: &str,
    ) -> ConversationSessionFacts<'a> {
        let same_model = same_conversation_model(agent_kind, snapshot.model.as_deref(), model);
        let live = gui_conversation_session_is_live(snapshot);
        let same_lane = &self.lane == lane
            || (self.restricted_billing
                && live
                && matches!(
                    (&self.lane, lane),
                    (
                        SessionLane::CodexChatGpt { proxied: false },
                        SessionLane::CodexChatGpt { proxied: true }
                    )
                ));
        ConversationSessionFacts {
            pinned: self.account_pinned,
            account_id: snapshot.account_id.as_deref(),
            live,
            same_launch: (!self.closing.load(Ordering::SeqCst)
                || self.parked.load(Ordering::SeqCst))
                && !self.handoff_stop_won.load(Ordering::SeqCst)
                && matches!(
                    *self.handoff_native_id.lock().unwrap(),
                    HandoffNativeId::NotPending
                )
                && *self.claude_restart_resume.lock().unwrap() != ClaudeRestartResume::Failed
                && snapshot.agent_kind == agent_kind
                && snapshot.lane_kind == lane.kind()
                && same_lane
                && self.permission_mode == permission_mode
                && snapshot.ponytail_mode == Some(ponytail_mode)
                && same_model,
        }
    }

    fn tag_conversation(&self, conversation_id: &str, conversation_title: &str, model: &str) {
        let mut record = self
            .record
            .lock()
            .expect("agent session record lock poisoned");
        record.conversation_id = Some(conversation_id.to_string());
        record.conversation_title = Some(conversation_title.to_string());
        record.model = Some(model.to_string());
    }

    fn set_cli_session_id(&self, cli_session_id: &str) {
        let mut record = self
            .record
            .lock()
            .expect("agent session record lock poisoned");
        self.record_cli_session_id(&mut record, cli_session_id);
    }

    fn record_cli_session_id(&self, record: &mut AgentSession, id: &str) {
        match &mut *self.handoff_native_id.lock().unwrap() {
            HandoffNativeId::Pending(native_id) => *native_id = Some(id.to_string()),
            HandoffNativeId::NotPending => record.cli_session_id = Some(id.to_string()),
        }
    }

    fn protocol_session_id(&self) -> Option<String> {
        let record = self
            .record
            .lock()
            .expect("agent session record lock poisoned");
        match &*self.handoff_native_id.lock().unwrap() {
            HandoffNativeId::Pending(id) => id.clone(),
            HandoffNativeId::NotPending => record.cli_session_id.clone(),
        }
    }

    fn publish_handoff_native_id(&self, storage: &Storage) {
        let mut record = self
            .record
            .lock()
            .expect("agent session record lock poisoned");
        if let HandoffNativeId::Pending(id) =
            std::mem::take(&mut *self.handoff_native_id.lock().unwrap())
        {
            record.cli_session_id = id;
            if let Err(error) = self.persist_record(storage, &record) {
                // The conversation already has the reply. Do not replay it.
                eprintln!("Cannot save the committed handoff session: {error}");
            }
        }
    }

    fn begin_conversation_turn(
        &self,
        conversation_id: &str,
        model: &str,
        preview_only: bool,
        handoff: Option<PendingHandoff>,
        automatic_source: Option<turn_stop::TurnStop>,
    ) -> AgentSessionResult<(TurnCompletion, tokio::sync::watch::Receiver<Option<String>>)> {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        if bridge.is_some() {
            return Err(format!(
                "the {} conversation already has an active turn",
                self.snapshot().agent_kind.display_name()
            ));
        }
        let (completion, receiver) = oneshot::channel();
        let (user_stop, stopped) = tokio::sync::watch::channel(None);
        *bridge = Some(ConversationTurnBridge {
            conversation_id: conversation_id.to_string(),
            model: model.to_string(),
            preview_only,
            handoff,
            assistant_message: String::new(),
            provider_turn_id: None,
            activity: turn_stop::TurnActivity::default(),
            automatic_source,
            cancelled: false,
            prompt_written: false,
            user_stop,
            completion: Some(completion),
        });
        Ok((receiver, stopped))
    }

    fn has_active_conversation_turn(&self, conversation_id: &str) -> bool {
        self.conversation_turn
            .lock()
            .expect("conversation turn lock poisoned")
            .as_ref()
            .is_some_and(|turn| turn.conversation_id == conversation_id)
    }

    /// Taking the bridge and marking Stop share a lock so only one can commit.
    /// For a user Stop, dropping the completion sender ends the grace period.
    /// The waiting send owns the partial reply. A cancelled handoff writes nothing.
    fn take_live_turn(&self) -> Option<ConversationTurnBridge> {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        let mut turn = bridge.take()?;
        if turn.user_stop.borrow().is_some() {
            return None;
        }
        if !turn.cancelled {
            return Some(turn);
        }
        if let Some(completion) = turn.completion.take() {
            let _ = completion.send(Err(ConversationSendError::Cancelled));
        }
        None
    }

    /// Mark the bridge before Stop returns. If the bridge already left
    /// for a commit, the commit won and the session stays valid.
    fn mark_turn_cancelled(&self, conversation_id: &str) {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        if let Some(turn) = bridge
            .as_mut()
            .filter(|turn| turn.conversation_id == conversation_id)
        {
            turn.cancelled = true;
            self.handoff_stop_won.store(true, Ordering::SeqCst);
        }
    }

    /// The protocol line that asks the CLI to end its running turn, if the
    /// adapter has one and the turn can be named.
    fn interrupt_line(&self, provider_turn_id: Option<&str>) -> Option<String> {
        let cli_session_id = self.protocol_session_id();
        let mut state = self
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned");
        let turn_id = provider_turn_id
            .map(str::to_string)
            .or_else(|| state.active_turn_id().map(str::to_string));
        self.adapter
            .encode_interrupt(&mut state, cli_session_id.as_deref(), turn_id.as_deref())
    }

    fn cancel_conversation_turn(&self, message: &str) {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        if let Some(mut turn) = bridge.take() {
            if let Some(completion) = turn.completion.take() {
                let _ = completion.send(Err(if turn.cancelled {
                    ConversationSendError::Cancelled
                } else {
                    message.to_string().into()
                }));
            }
        }
    }

    fn append_conversation_delta(&self, text: &str) -> Option<String> {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        let turn = bridge.as_mut()?;
        if turn.cancelled || turn.user_stop.borrow().is_some() {
            return None;
        }
        turn.assistant_message.push_str(text);
        Some(turn.conversation_id.clone())
    }

    fn handle_conversation_event(
        &self,
        app: &AppHandle,
        event: &AgentEvent,
        provider_turn_id: Option<&str>,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
    ) -> bool {
        if let Some(mut delta) = command_card_delta(event) {
            // A command may outlive its turn, so the card follows the session.
            let live = {
                let mut bridge = self
                    .conversation_turn
                    .lock()
                    .expect("conversation turn lock poisoned");
                bridge.as_mut().map(|turn| {
                    turn.activity.note(event);
                    turn.conversation_id.clone()
                })
            };
            if let Some(conversation_id) = live.or_else(|| self.snapshot().conversation_id) {
                delta["conversationId"] = conversation_id.into();
                emit_chat_delta(app, delta);
            }
            return false;
        }
        match self.match_conversation_event(event, provider_turn_id) {
            ConversationEventMapping::Delta(text) => {
                let Some(conversation_id) = self.append_conversation_delta(&text) else {
                    return false;
                };
                emit_chat_delta(
                    app,
                    serde_json::json!({
                        "conversationId": conversation_id,
                        "kind": "delta",
                        "text": text,
                    }),
                );
                false
            }
            ConversationEventMapping::Completed(usage) => {
                let Some(mut turn) = self.take_live_turn() else {
                    return false;
                };
                let result = self.persist_conversation_assistant(
                    app,
                    &turn,
                    &usage,
                    savings,
                    crux_tokens_saved,
                );
                match result {
                    Ok(has_message_snapshot) => {
                        emit_chat_delta(
                            app,
                            serde_json::json!({
                                "conversationId": turn.conversation_id,
                                "kind": "done",
                                "usage": conversation_token_usage(&usage),
                            }),
                        );
                        if let Err(error) = maybe_schedule_conversation_memories(
                            turn.preview_only,
                            &turn.assistant_message,
                            || {
                                let storage = app.try_state::<Storage>().ok_or_else(|| {
                                    "conversation storage is unavailable".to_string()
                                })?;
                                latest_user_message_for_memory(
                                    storage.inner(),
                                    &turn.conversation_id,
                                )
                            },
                            |recent_user_message| {
                                chat::schedule_agent_memory_generation_for_turn(
                                    app,
                                    &turn.conversation_id,
                                    &turn.model,
                                    &self.memory_generation_effort,
                                    recent_user_message,
                                    &turn.assistant_message,
                                );
                            },
                        ) {
                            eprintln!(
                                "Automatic memory generation failed for {}: could not load the recent user message: {error}",
                                turn.conversation_id
                            );
                        }
                        if let Some(completion) = turn.completion.take() {
                            let _ = completion.send(Ok(ConversationAgentTurnResult {
                                assistant_message: turn.assistant_message,
                                usage,
                                prompt_not_delivered: false,
                            }));
                        }
                        has_message_snapshot
                    }
                    Err(error) => {
                        if let Some(completion) = turn.completion.take() {
                            let _ = completion.send(Err(error.into()));
                        }
                        false
                    }
                }
            }
            ConversationEventMapping::Error(message) => {
                let cause = if matches!(event, AgentEvent::SessionExited { .. }) {
                    turn_stop::StopCause::Exited
                } else {
                    turn_stop::StopCause::ProviderError
                };
                self.finish_conversation_error(app, &message, cause);
                false
            }
            ConversationEventMapping::Ignore => false,
        }
    }

    /// Rejects events of a different Codex turn before they can change the bridge.
    fn match_conversation_event(
        &self,
        event: &AgentEvent,
        provider_turn_id: Option<&str>,
    ) -> ConversationEventMapping {
        {
            let mut bridge = self
                .conversation_turn
                .lock()
                .expect("conversation turn lock poisoned");
            let Some(turn) = bridge.as_mut() else {
                return ConversationEventMapping::Ignore;
            };
            if let AgentEvent::TurnStarted {
                turn_id: Some(turn_id),
            } = event
            {
                turn.provider_turn_id = Some(turn_id.clone());
            }
            if provider_turn_id.is_some() && provider_turn_id != turn.provider_turn_id.as_deref() {
                return ConversationEventMapping::Ignore;
            }
            turn.activity.note(event);
        }
        map_agent_event_to_conversation(self.snapshot().agent_kind, event)
    }

    /// Ends the active turn with an error and gives its typed stop.
    fn take_stopped_turn(
        &self,
        cause: turn_stop::StopCause,
    ) -> Option<(ConversationTurnBridge, turn_stop::TurnStop)> {
        let turn = self.take_live_turn()?;
        let stop = self.turn_stop(&turn.activity, cause, turn.provider_turn_id.clone());
        Some((turn, stop))
    }

    /// The typed stop of the active turn, tied to this session, its launch
    /// account and the provider turn.
    fn turn_stop(
        &self,
        activity: &turn_stop::TurnActivity,
        cause: turn_stop::StopCause,
        turn_id: Option<String>,
    ) -> turn_stop::TurnStop {
        let snapshot = self.snapshot();
        let (reason, window, resets_at) = activity.classify(cause);
        turn_stop::TurnStop {
            reason,
            window,
            resets_at,
            progress: activity.progress(),
            agent_kind: snapshot.agent_kind,
            lane_kind: snapshot.lane_kind,
            // One contract for the card: System default is `None`, never
            // the wallet id `"system"` of the snapshot.
            account_id: snapshot
                .account_id
                .filter(|id| id != crate::wallet::SYSTEM_ACCOUNT_ID),
            agent_session_id: snapshot.id,
            turn_id,
        }
    }

    fn persist_conversation_assistant(
        &self,
        app: &AppHandle,
        turn: &ConversationTurnBridge,
        usage: &TurnUsage,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
    ) -> AgentSessionResult<bool> {
        let storage = app
            .try_state::<Storage>()
            .ok_or_else(|| "conversation storage is unavailable".to_string())?;
        let assistant_id = self
            .persist_conversation_reply(
                &storage,
                turn,
                &turn.assistant_message,
                Some(usage),
                None,
                |payload| {
                    emit_chat_delta(app, payload);
                },
            )?
            .expect("a completed turn always stores a reply");
        storage
            .upsert_agent_message_usage(
                &assistant_id,
                u64_to_i64(usage.cache_read_tokens),
                if savings.is_some() {
                    "measured"
                } else {
                    "usage"
                },
            )
            .map_err(|error| error.to_string())?;
        let has_message_snapshot =
            if let Some(savings) = savings.filter(|savings| savings.tokens_saved > 0) {
                let snapshot = self.snapshot();
                // The turn row reads the same window later, so peek here.
                let price_context = self.price_context_from(self.peek_usage_window(app));
                let priced = price_turn_savings(
                    snapshot.agent_kind,
                    snapshot.mode,
                    price_context
                        .observed_model
                        .as_deref()
                        .or(Some(turn.model.as_str())),
                    usage,
                    &price_context,
                    savings,
                    crux_tokens_saved,
                );
                // The snapshot stores crux tokens in their own column. Pass only
                // the non-crux share from the combined turn measurement.
                let non_crux_savings = measured_savings_without_crux(savings, crux_tokens_saved);
                storage
                    .insert_priced_savings_snapshot(
                        &assistant_id,
                        u64_to_i64(non_crux_savings.tokens_saved),
                        u64_to_i64(crux_tokens_saved),
                        &SnapshotDollars {
                            usd: priced.usd,
                            source: priced.source,
                            usd_method: priced.method,
                            price_version: &priced.price_version,
                        },
                    )
                    .map_err(|error| error.to_string())?;
                true
            } else {
                false
            };
        Ok(has_message_snapshot)
    }

    fn persist_conversation_reply(
        &self,
        storage: &Storage,
        turn: &ConversationTurnBridge,
        content: &str,
        usage: Option<&TurnUsage>,
        stopped_progress: Option<turn_stop::TurnProgress>,
        emit: impl FnOnce(serde_json::Value),
    ) -> AgentSessionResult<Option<String>> {
        let reply = NewMessage {
            conversation_id: &turn.conversation_id,
            role: "assistant",
            content,
            model: Some(&turn.model),
            input_tokens: usage.map(|usage| u64_to_i64(usage.input_tokens)),
            output_tokens: usage.map(|usage| u64_to_i64(usage.output_tokens)),
            error: usage.is_none(),
            mentions: None,
        };
        let ponytail_mode = self.snapshot().ponytail_mode;
        let id = finish_conversation_reply(storage, turn, reply, ponytail_mode, stopped_progress)?;
        if id.is_some() && turn.handoff.is_some() {
            self.publish_handoff_native_id(storage);
            emit(serde_json::json!({
                "conversationId": turn.conversation_id,
                "kind": "conversation_updated",
            }));
        }
        Ok(id)
    }

    /// End an automatic handoff only if its native Codex startup gate rejected it.
    /// The gate cannot send the queued prompt after this rejection.
    fn finish_codex_pre_submit_rejection(&self) -> bool {
        let message = {
            let state = self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned");
            let AdapterState::Codex(state) = &*state else {
                return false;
            };
            let Some(message) = state.subscription_rejection() else {
                return false;
            };
            message
        };
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        if !bridge.as_ref().is_some_and(|turn| {
            !turn.cancelled
                && turn.automatic_source.is_some()
                && turn.provider_turn_id.is_none()
                && turn.activity.progress() == turn_stop::TurnProgress::None
        }) {
            return false;
        }
        let mut turn = bridge.take().expect("active rejected turn");
        // The next attempt checks the latest session. Keep the original stop,
        // not a new stop from the candidate that did not receive a prompt.
        *self
            .stopped_turn
            .lock()
            .expect("stopped turn lock poisoned") = turn.automatic_source.take();
        if let Some(completion) = turn.completion.take() {
            let _ = completion.send(Err(ConversationSendError::PreSubmitRejected(
                message.to_string(),
            )));
        }
        true
    }

    fn finish_conversation_error(
        &self,
        app: &AppHandle,
        message: &str,
        cause: turn_stop::StopCause,
    ) {
        let storage = app.try_state::<Storage>();
        self.finish_conversation_error_through(storage.as_deref(), message, cause, |payload| {
            emit_chat_delta(app, payload);
        });
    }

    fn finish_conversation_error_through(
        &self,
        storage: Option<&Storage>,
        message: &str,
        cause: turn_stop::StopCause,
        mut emit: impl FnMut(serde_json::Value),
    ) {
        if self.finish_codex_pre_submit_rejection() {
            return;
        }
        let Some((mut turn, mut stop)) = self.take_stopped_turn(cause) else {
            return;
        };
        let resume_failed = {
            let mut resume = self.claude_restart_resume.lock().unwrap();
            if *resume == ClaudeRestartResume::Pending && !self.closing.load(Ordering::SeqCst) {
                *resume = ClaudeRestartResume::Failed;
                true
            } else {
                false
            }
        };
        if resume_failed {
            // The prompt may already have reached Claude. Do not allow an
            // automatic handoff or reuse the rejected process on manual Retry.
            stop.reason = turn_stop::TurnStopReason::Error;
            stop.window = None;
            stop.resets_at = None;
            emit(native_context_reset_delta(&turn.conversation_id));
        }
        let content = stopped_turn_content(&turn.assistant_message, message);
        if let Some(storage) = storage {
            if let Err(error) = self.persist_conversation_reply(
                storage,
                &turn,
                content,
                None,
                Some(stop.progress),
                &mut emit,
            ) {
                eprintln!(
                    "Cannot save stopped agent reply for {}: {error}",
                    turn.conversation_id
                );
            }
        }
        *self
            .stopped_turn
            .lock()
            .expect("stopped turn lock poisoned") = Some(stop.clone());
        emit(serde_json::json!({
            "conversationId": turn.conversation_id,
            "kind": "error",
            "text": message,
            "turnStop": stop,
        }));
        if let Some(completion) = turn.completion.take() {
            let _ = completion.send(Err(message.to_string().into()));
        }
    }

    fn handle_event(&self, app: &AppHandle, event: AgentEvent) {
        self.handle_event_through(&DesktopHost(app), event);
    }

    /// `handle_event` without the app: the tests drive the same steps
    /// through a fixture host.
    fn handle_event_through(&self, host: &impl SessionEventHost, event: AgentEvent) {
        let (event, provider_turn_id) = split_codex_turn_event(event);
        let (mut event, turn_failed) = split_failed_turn_event(event);
        let session_init_id = match &event {
            AgentEvent::SessionInit { cli_session_id, .. } => {
                if !self.begin_codex_init_flush() {
                    return;
                }
                let mut resume = self.claude_restart_resume.lock().unwrap();
                if *resume == ClaudeRestartResume::Failed {
                    return;
                }
                *resume = ClaudeRestartResume::NotPending;
                Some(cli_session_id.clone())
            }
            AgentEvent::ProtocolError { message } => {
                self.remember_codex_protocol_error(message);
                None
            }
            _ => None,
        };
        let (savings, crux_tokens_saved) = if let AgentEvent::TurnCompleted { usage } = &mut event {
            let savings = self.measure_savings_after_turn();
            let claude_usage = self.measure_claude_usage_after_turn();
            let nested_codex_usage = self.measure_nested_codex_usage_after_turn();
            self.apply_measured_usage(usage, claude_usage, nested_codex_usage);
            savings
        } else {
            (None, 0)
        };
        match &event {
            AgentEvent::TurnStarted { turn_id } => {
                self.adapter_state
                    .lock()
                    .expect("agent adapter state lock poisoned")
                    .set_active_turn(turn_id.clone());
            }
            AgentEvent::TurnCompleted { .. } | AgentEvent::SessionExited { .. } => {
                self.adapter_state
                    .lock()
                    .expect("agent adapter state lock poisoned")
                    .set_active_turn(None);
            }
            _ => {}
        }
        let mut persist_session = false;
        let mut completed_usage = None;
        {
            let mut record = self
                .record
                .lock()
                .expect("agent session record lock poisoned");
            record.last_active_at = Utc::now().to_rfc3339();
            match &event {
                AgentEvent::SessionInit { cli_session_id, .. } => {
                    self.record_cli_session_id(&mut record, cli_session_id);
                    record.status = "running".to_string();
                    persist_session = true;
                }
                AgentEvent::TurnCompleted { usage } => {
                    record.status = "waiting_input".to_string();
                    persist_session = true;
                    completed_usage = Some(usage.clone());
                }
                AgentEvent::PermissionRequest { .. } => {
                    record.status = "waiting_input".to_string();
                    persist_session = true;
                }
                AgentEvent::AcpModesChanged { modes } => {
                    record.acp_modes = Some(modes.clone());
                }
                AgentEvent::PermissionResolved { .. } => {
                    if self
                        .adapter_state
                        .lock()
                        .expect("agent adapter state lock poisoned")
                        .pending_permissions_empty()
                    {
                        record.status = "running".to_string();
                    }
                    persist_session = true;
                }
                _ => {}
            }
            // The process can exit before its last line is read. The error
            // must not make that session live again.
            if turn_failed && record.status == "running" {
                record.status = "waiting_input".to_string();
                persist_session = true;
            }
            // A last event of the ended process must not make it live again.
            if self.parked.load(Ordering::SeqCst) {
                record.status = "exited".to_string();
            }
        }

        if persist_session {
            host.persist(self);
        }
        if session_init_id.is_some() {
            self.on_session_init(
                || host.memory_instructions(self),
                |id| host.emit_native_context_reset(id),
            );
        }
        host.refresh_savings_sources(self);
        let has_message_snapshot = host.handle_conversation_event(
            self,
            &event,
            provider_turn_id.as_deref(),
            savings,
            crux_tokens_saved,
        );
        if let Some(usage) = completed_usage {
            host.persist_turn(
                self,
                &usage,
                savings,
                crux_tokens_saved,
                has_message_snapshot,
            );
        }
        host.emit(self, event);
        if let Some(cli_session_id) = session_init_id {
            if let Err(error) = self.flush_codex_init_messages(&cli_session_id) {
                host.fail_codex_initialization(
                    self,
                    format!(
                        "failed to flush queued {} message after initialization: {error}",
                        self.adapter.kind().display_name()
                    ),
                );
            }
        }
    }

    /// Reads the transcript usage of the current turn. Later calls in the
    /// same turn return the same window.
    fn peek_usage_window(&self, app: &AppHandle) -> usage_meter::PricedUsage {
        let mut pending = self
            .pending_usage_window
            .lock()
            .expect("usage window lock poisoned");
        pending
            .get_or_insert_with(|| self.poll_usage_meter(app))
            .clone()
    }

    /// Reads the transcript usage since the previous saved turn and ends the
    /// window.
    fn take_usage_window(&self, app: &AppHandle) -> usage_meter::PricedUsage {
        let pending = self
            .pending_usage_window
            .lock()
            .expect("usage window lock poisoned")
            .take();
        pending.unwrap_or_else(|| self.poll_usage_meter(app))
    }

    /// The transcript facts of the current turn, for the dollar methods.
    fn turn_price_context(&self, app: &AppHandle) -> TurnPriceContext {
        let window = self.take_usage_window(app);
        self.price_context_from(window)
    }

    fn price_context_from(&self, window: usage_meter::PricedUsage) -> TurnPriceContext {
        let running = self
            .usage_meter
            .lock()
            .expect("usage meter lock poisoned")
            .running()
            .clone();
        TurnPriceContext {
            observed_model: window.latest_model.clone().or(running.latest_model.clone()),
            window_rate: window.prompt_rate_usd_per_million(),
            running_rate: running.prompt_rate_usd_per_million(),
            cache_write_1h_tokens: window.usage.cache_write_1h,
        }
    }

    fn poll_usage_meter(&self, app: &AppHandle) -> usage_meter::PricedUsage {
        let snapshot = self.snapshot();
        let protocol_id = self.protocol_session_id();
        let window = self
            .usage_meter
            .lock()
            .expect("usage meter lock poisoned")
            .poll(
                protocol_id.as_deref(),
                Path::new(&snapshot.cwd),
                self.codex_launch_home.as_deref(),
            );
        if let (Some(model), Some(storage)) =
            (window.latest_model.as_deref(), app.try_state::<Storage>())
        {
            if let Err(error) = storage.set_agent_session_observed_model(&snapshot.id, model) {
                eprintln!("failed to save the observed model of an agent session: {error}");
            }
        }
        window
    }

    /// Saves the turn and returns its dollars saved.
    fn persist_turn(
        &self,
        app: &AppHandle,
        usage: &TurnUsage,
        savings: Option<MeasuredSavings>,
        crux_tokens_saved: u64,
        has_message_snapshot: bool,
    ) -> f64 {
        let Some(storage) = app.try_state::<Storage>() else {
            return 0.0;
        };
        let price_context = self.turn_price_context(app);
        let snapshot = self.snapshot();
        let session_id = snapshot.id;
        let turn_index = self.turn_index.fetch_add(1, Ordering::SeqCst);
        let created_at = Utc::now().to_rfc3339();
        match persist_agent_turn(
            &storage,
            &session_id,
            snapshot.agent_kind,
            snapshot.model.as_deref(),
            snapshot.mode,
            snapshot.ponytail_mode,
            turn_index,
            usage,
            savings,
            crux_tokens_saved,
            has_message_snapshot,
            &created_at,
            &price_context,
        ) {
            Ok(dollars_usd) => dollars_usd,
            Err(error) => {
                eprintln!("failed to persist agent session turn: {error}");
                0.0
            }
        }
    }

    fn read_terminal_savings_snapshot(&self) -> TerminalSavingsSnapshot {
        let proxy = (self.snapshot().mode != SessionMode::Gui)
            .then(|| {
                self.savings_meter.as_ref().and_then(|meter| {
                    match tauri::async_runtime::block_on(
                        meter.sidecar.project_savings_snapshot(&meter.project),
                    ) {
                        Ok(snapshot) => Some(snapshot),
                        Err(error) => {
                            eprintln!("failed to poll terminal savings: {error}");
                            None
                        }
                    }
                })
            })
            .flatten();
        TerminalSavingsSnapshot {
            proxy,
            rtk: self
                .rtk_session_db
                .as_deref()
                .and_then(exec::rtk_tokens_saved_at),
            crux: self
                .crux_session_ledger
                .as_deref()
                .and_then(terminal_crux_tokens_saved_at),
        }
    }

    fn take_session_source_delta(&self) -> (u64, u64) {
        let Some(state) = self.terminal_savings.as_ref() else {
            return (0, 0);
        };
        let snapshot = self.read_terminal_savings_snapshot();
        let mut state = state.lock().expect("terminal savings state lock poisoned");
        state
            .apply(TerminalSavingsSnapshot {
                proxy: None,
                ..snapshot
            })
            .into_iter()
            .fold((0u64, 0u64), |(tokens, crux), sample| {
                (
                    tokens.saturating_add(sample.savings_tokens),
                    crux.saturating_add(sample.crux_tokens_saved),
                )
            })
    }

    fn sample_terminal_savings(&self, app: &AppHandle, finalize: bool) {
        let Some(state) = self.terminal_savings.as_ref() else {
            return;
        };
        sample_terminal_savings_once(
            state,
            &self.finished,
            finalize,
            || self.read_terminal_savings_snapshot(),
            |sample| {
                self.record_savings_sample_with_cache(
                    app,
                    sample.from_proxy,
                    sample.savings_tokens,
                    sample.crux_tokens_saved,
                    sample.cache_read_tokens,
                    sample.turn_boundary,
                );
            },
        );
    }

    /// Provider cache reads ride on the sample turn, so the meter shows the
    /// session's context reuse next to its savings.
    fn record_savings_sample_with_cache(
        &self,
        app: &AppHandle,
        from_proxy: bool,
        savings_tokens: u64,
        crux_tokens_saved: u64,
        cache_read_tokens: u64,
        turn_boundary: bool,
    ) {
        let usage = TurnUsage {
            cache_read_tokens,
            ..TurnUsage::default()
        };
        let dollars_usd = self.persist_turn(
            app,
            &usage,
            Some(MeasuredSavings {
                tokens_saved: savings_tokens,
                savings_usd: None,
                once_tokens: if from_proxy { 0 } else { savings_tokens },
            }),
            crux_tokens_saved,
            false,
        );
        self.emit(
            app,
            AgentEvent::SavingsSample {
                savings_tokens,
                savings_source: "measured".to_string(),
                cache_read_tokens,
                turn_boundary,
                dollars_usd,
            },
        );
    }

    async fn prepare_savings_turn(&self) {
        let protocol_id = self.protocol_session_id();
        self.adapter.prepare_usage(
            &mut self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned"),
            protocol_id.as_deref(),
        );
        if let Some(codex_home) = &self.nested_codex_home {
            *self
                .nested_codex_usage_before
                .lock()
                .expect("nested Codex usage lock poisoned") = Some(codex::nested_usage(codex_home));
        }

        let Some(meter) = &self.savings_meter else {
            return;
        };
        let before = match meter.sidecar.project_savings_totals(&meter.project).await {
            Ok(totals) => Some(totals),
            Err(error) => {
                eprintln!("failed to snapshot agent turn savings: {error}");
                None
            }
        };
        *meter
            .before
            .lock()
            .expect("agent session savings lock poisoned") = before;
    }

    fn measure_savings_after_turn(&self) -> (Option<MeasuredSavings>, u64) {
        let headroom = self.measure_headroom_savings_after_turn();
        let (source_tokens, crux_tokens_saved) = self.take_session_source_delta();
        if source_tokens == 0 {
            return (headroom, crux_tokens_saved);
        }
        let tokens_saved = headroom
            .map(|savings| savings.tokens_saved)
            .unwrap_or_default()
            .saturating_add(source_tokens);
        // Mixed sources use the model table for the combined record. This
        // prices RTK and crux savings without treating them as Headroom USD.
        (
            Some(MeasuredSavings {
                tokens_saved,
                savings_usd: None,
                once_tokens: source_tokens,
            }),
            crux_tokens_saved,
        )
    }

    fn measure_headroom_savings_after_turn(&self) -> Option<MeasuredSavings> {
        let meter = self.savings_meter.as_ref()?;
        let before = meter
            .before
            .lock()
            .expect("agent session savings lock poisoned")
            .take()?;
        let started_at = Instant::now();
        let mut tracker = AgentSavingsSettleTracker::default();
        for attempt in 0..SAVINGS_SETTLE_ATTEMPTS {
            match tauri::async_runtime::block_on(
                meter.sidecar.project_savings_totals(&meter.project),
            ) {
                Ok(totals) => {
                    if tracker.observe(before, totals, started_at.elapsed()) {
                        return Some(MeasuredSavings {
                            tokens_saved: totals.tokens_saved.saturating_sub(before.tokens_saved),
                            savings_usd: match (before.savings_usd, totals.savings_usd) {
                                (Some(before), Some(after)) => Some((after - before).max(0.0)),
                                _ => None,
                            },
                            once_tokens: 0,
                        });
                    }
                }
                Err(error) if attempt + 1 == SAVINGS_SETTLE_ATTEMPTS => {
                    eprintln!("failed to settle agent turn savings: {error}");
                }
                Err(_) => {}
            }
            if attempt + 1 < SAVINGS_SETTLE_ATTEMPTS {
                thread::sleep(SAVINGS_SETTLE_DELAY);
            }
        }
        None
    }

    fn measure_claude_usage_after_turn(&self) -> Option<TurnUsage> {
        let protocol_id = self.protocol_session_id();
        self.adapter.measured_usage(
            &mut self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned"),
            protocol_id.as_deref(),
        )
    }

    fn apply_measured_usage(
        &self,
        usage: &mut TurnUsage,
        claude_usage: Option<TurnUsage>,
        nested_codex_usage: Option<TurnUsage>,
    ) {
        if let Some(claude_usage) = claude_usage {
            replace_usage_tokens(usage, &claude_usage);
        }
        if let Some(nested_codex_usage) = nested_codex_usage {
            add_usage_tokens(usage, &nested_codex_usage);
        }
    }

    fn measure_nested_codex_usage_after_turn(&self) -> Option<TurnUsage> {
        let codex_home = self.nested_codex_home.as_deref()?;
        let before = self
            .nested_codex_usage_before
            .lock()
            .expect("nested Codex usage lock poisoned")
            .take()?;
        Some(turn_usage_delta(codex::nested_usage(codex_home), before))
    }

    async fn send_user_message(
        self: &Arc<Self>,
        app: Option<&AppHandle>,
        text: &str,
    ) -> AgentSessionResult<()> {
        let snapshot = self.snapshot();
        if !matches!(
            snapshot.status.as_str(),
            "starting" | "running" | "waiting_input"
        ) {
            if let AdapterState::Acp(state) = &*self.adapter_state.lock().unwrap() {
                if let Some(error) = &state.failure {
                    return Err(error.clone());
                }
            }
            return Err(format!("agent session is {}", snapshot.status));
        }
        if self.adapter.is_per_turn() {
            return self
                .send_per_turn_user_message(
                    app.expect("per-turn adapter requires the desktop app"),
                    text,
                )
                .await;
        }

        let protocol_id = self.protocol_session_id();
        #[cfg(test)]
        if let Some(gate) = &self.before_turn_encode {
            gate.notified().await;
        }
        let line = {
            let mut state = self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned");
            self.adapter.encode_user_message(
                &mut state,
                text,
                TurnKind::Start {
                    cli_session_id: protocol_id.as_deref(),
                },
            )?
        };
        let Some(line) = line else {
            return Ok(());
        };
        self.prepare_savings_turn().await;
        if !self.write_turn_start_line(&line)? {
            return Ok(());
        }

        self.set_status("running");
        if let Some(app) = app {
            self.persist(app);
            if self.adapter.emits_turn_started() {
                self.emit(app, AgentEvent::TurnStarted { turn_id: None });
            }
        }
        Ok(())
    }

    /// A turn from before Plan mode can still change files.
    fn ensure_steer_in_plan(&self, plan_mode: bool) -> AgentSessionResult<()> {
        if plan_mode && self.permission_mode != plan_mode::READ_ONLY {
            return Err(
                "The active turn started before Plan mode and can change files. Stop it or wait for it to end, then send again."
                    .to_string(),
            );
        }
        Ok(())
    }

    fn steer_conversation_message(
        &self,
        conversation_id: &str,
        text: &str,
    ) -> AgentSessionResult<()> {
        let active_conversation_id = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned")
            .as_ref()
            .map(|turn| turn.conversation_id.clone());
        if active_conversation_id.as_deref() != Some(conversation_id) {
            return Err("the conversation has no active steerable turn".to_string());
        }

        let snapshot = self.snapshot();
        let cli_session_id = snapshot
            .cli_session_id
            .as_deref()
            .ok_or_else(|| "the agent adapter has not initialized its session yet".to_string())?;
        let mut state = self
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned");
        let active_turn_id = state.active_turn_id().map(str::to_string);
        let turn = TurnKind::Steer {
            cli_session_id,
            turn_id: active_turn_id.as_deref(),
        };
        let line = self
            .adapter
            .encode_user_message(&mut state, text, turn)?
            .ok_or_else(|| "the agent adapter did not encode the steer message".to_string())?;
        drop(state);
        // A steer that reaches the CLI first starts the turn there too.
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        self.write_protocol_line(&line)?;
        if let Some(turn) = bridge.as_mut() {
            turn.prompt_written = true;
        }
        Ok(())
    }

    async fn send_per_turn_user_message(
        self: &Arc<Self>,
        app: &AppHandle,
        text: &str,
    ) -> AgentSessionResult<()> {
        {
            let mut process = self
                .process
                .lock()
                .expect("agent session process lock poisoned");
            if let Some(child) = process.as_mut() {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        process.take();
                    }
                    Ok(None) | Err(_) => {
                        return Err("the Kimi session already has an active turn".to_string());
                    }
                }
            }
        }

        self.prepare_savings_turn().await;
        if self.adapter.kind() == AgentKind::Antigravity {
            google::warm_antigravity_models().await;
        }
        let resume_cli_session_id = self.snapshot().cli_session_id;
        let mut adapter_process = self.adapter.start_turn(
            &mut self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned"),
            text,
            resume_cli_session_id.as_deref(),
        )?;
        let mut child = adapter_process
            .child
            .take()
            .expect("per-turn adapter should return a child process");
        let stdout = adapter_process
            .stdout
            .take()
            .expect("per-turn adapter should return stdout");
        let stderr = adapter_process.stderr.take();
        let pid = adapter_process.pid;
        {
            let mut process = self
                .process
                .lock()
                .expect("agent session process lock poisoned");
            if process.is_some() {
                stop_unmanaged_child(&mut child);
                return Err("the Kimi session already has an active turn".to_string());
            }
            *process = Some(child);
        }
        if let Some(turn) = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned")
            .as_mut()
        {
            turn.prompt_written = true;
        }
        {
            let mut record = self
                .record
                .lock()
                .expect("agent session record lock poisoned");
            record.pid = pid;
            record.status = "running".to_string();
            record.last_active_at = Utc::now().to_rfc3339();
        }
        self.persist(app);
        self.emit(app, AgentEvent::TurnStarted { turn_id: None });
        // Each turn starts a new child. A reset keeps the tail scoped to
        // this turn's diagnostics.
        *self
            .stderr_output
            .lock()
            .expect("agent stderr lock poisoned") = StderrTail::new(AGENT_STDERR_TAIL_BYTES);
        let stderr_reader =
            stderr.map(|stderr| spawn_stderr_reader(self.stderr_output.clone(), stderr));
        spawn_stdout_reader(app.clone(), self.clone(), stdout);
        spawn_kimi_process_waiter(app.clone(), self.clone(), stderr_reader);
        Ok(())
    }

    // Both direct dispatch and the Codex startup queue race against Stop
    // under the bridge lock. The protocol queue has a bounded enqueue.
    fn write_turn_start_line(&self, line: &str) -> AgentSessionResult<bool> {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        if self.parked.load(Ordering::SeqCst) {
            return Err("agent session is exited".to_string());
        }
        if self.handoff_stop_won.load(Ordering::SeqCst)
            || self.closing.load(Ordering::SeqCst)
            || bridge
                .as_ref()
                .is_some_and(|turn| turn.user_stop.borrow().is_some())
        {
            return Ok(false);
        }
        self.write_protocol_line(line)?;
        match bridge.as_mut() {
            Some(turn) => turn.prompt_written = true,
            // A prompt without a bridge shows only in the status. `park`
            // reads it under this lock.
            None => {
                self.set_status("running");
            }
        }
        Ok(true)
    }

    /// Ends a stopped turn whose prompt never reached the CLI, so the send
    /// does not wait `HANDOFF_CANCEL_GRACE` for a reply that cannot come.
    /// `Some(true)` asks to close the session: a prompt still in the Codex
    /// startup queue would otherwise be written once the bridge is gone.
    fn take_turn_stopped_before_prompt(
        &self,
        user_stop: &tokio::sync::watch::Receiver<Option<String>>,
        maybe_queued: bool,
    ) -> Option<bool> {
        let mut bridge = self
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        bridge.take_if(|turn| {
            !turn.prompt_written && user_stop.same_channel(&turn.user_stop.subscribe())
        })?;
        if maybe_queued {
            self.closing.store(true, Ordering::SeqCst);
        }
        Some(maybe_queued)
    }

    fn write_protocol_line(&self, line: &str) -> AgentSessionResult<()> {
        // The clone releases the lock before the enqueue can wait.
        let writer = self
            .writer
            .lock()
            .expect("agent session writer lock poisoned")
            .clone()
            .ok_or_else(|| "agent session input is closed".to_string())?;
        writer.enqueue_line(line)
    }

    fn register_pending_permission(
        &self,
        app: &AppHandle,
        request: adapter::PendingPermission,
        event: AgentEvent,
    ) {
        let mut state = self
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned");
        if self.finishing.load(Ordering::SeqCst) {
            return;
        }
        state.register_pending_permission(request);
        drop(state);
        self.handle_event(app, event);
    }

    fn respond_permission(
        &self,
        app: &AppHandle,
        request_id: &str,
        approve: bool,
    ) -> AgentSessionResult<()> {
        let mut state = self
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned");
        let response = state.permission_response(request_id, approve)?;
        self.write_protocol_line(&response)?;
        state.remove_pending_permission(request_id);
        drop(state);
        self.handle_event(
            app,
            AgentEvent::PermissionResolved {
                request_id: request_id.to_string(),
                approved: approve,
            },
        );
        Ok(())
    }

    fn resolve_pending_permissions(&self, app: &AppHandle) {
        let events = {
            let mut state = self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned");
            state.drain_pending_permission_events()
        };
        for event in events {
            self.handle_event(app, event);
        }
    }

    fn kill(&self, app: &AppHandle) -> AgentSessionResult<AgentSession> {
        let snapshot = self.snapshot();
        if !matches!(
            snapshot.status.as_str(),
            "starting" | "running" | "waiting_input"
        ) {
            return Ok(snapshot);
        }

        self.end_process(app)?;
        Ok(self.snapshot())
    }

    fn end_process(&self, app: &AppHandle) -> AgentSessionResult<()> {
        let had_process = self.request_kill()?;
        if !had_process {
            self.finish(app, Some(0), false);
        } else if !self.process_waiter_spawned.load(Ordering::SeqCst) {
            // No waiter thread exists. Reap the child here so it cannot
            // stay a zombie, then finish the session.
            stop_managed_child(self);
            self.finish(app, None, false);
        }
        Ok(())
    }

    /// Whether nothing runs or waits in this chat session, and a later message
    /// can continue it from its native ID.
    fn is_idle_and_resumable(&self, snapshot: &AgentSession) -> bool {
        snapshot.mode == SessionMode::Gui
            && snapshot.status == "waiting_input"
            && snapshot.cli_session_id.is_some()
            && !self.closing.load(Ordering::SeqCst)
            && !self.handoff_stop_won.load(Ordering::SeqCst)
            && matches!(
                *self.handoff_native_id.lock().unwrap(),
                HandoffNativeId::NotPending
            )
            && *self.claude_restart_resume.lock().unwrap() == ClaudeRestartResume::NotPending
            && self
                .conversation_turn
                .lock()
                .expect("conversation turn lock poisoned")
                .is_none()
            && self
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned")
                .is_idle_and_resumable()
    }

    /// Ends an idle session and frees its slot at once. The process can take
    /// a moment to exit, and the launch that needs the slot must not wait.
    /// Returns false when a turn started or the session ended meanwhile.
    fn park(&self, app: Option<&AppHandle>) -> bool {
        {
            let turn = self
                .conversation_turn
                .lock()
                .expect("conversation turn lock poisoned");
            let mut record = self
                .record
                .lock()
                .expect("agent session record lock poisoned");
            if turn.is_some() || record.status != "waiting_input" {
                return false;
            }
            record.status = "exited".to_string();
            self.parked.store(true, Ordering::SeqCst);
            self.closing.store(true, Ordering::SeqCst);
            self.active_sessions.fetch_sub(1, Ordering::SeqCst);
        }
        let ended = match app {
            Some(app) => self.end_process(app),
            None => self.request_kill().map(|_| ()),
        };
        if let Err(error) = ended {
            eprintln!("Cannot end an idle agent session: {error}");
        }
        true
    }

    /// Kills the commands that the ACP agent started through terminal/create.
    fn kill_acp_terminals(&self) {
        let terminals = match &*self
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
        {
            AdapterState::Acp(state) => state.terminals.clone(),
            _ => return,
        };
        terminals.kill_all();
    }

    fn request_kill(&self) -> AgentSessionResult<bool> {
        self.closing.store(true, Ordering::SeqCst);
        self.kill_acp_terminals();
        self.writer
            .lock()
            .expect("agent session writer lock poisoned")
            .take();
        let had_process = {
            let mut process = self
                .process
                .lock()
                .expect("agent session process lock poisoned");
            match process.as_mut() {
                Some(child) => {
                    child
                        .kill()
                        .map_err(|error| format!("failed to kill agent session: {error}"))?;
                    true
                }
                None => false,
            }
        };
        Ok(had_process)
    }

    fn finish(&self, app: &AppHandle, exit_code: Option<i32>, failed_to_wait: bool) {
        if self.finishing.swap(true, Ordering::SeqCst) {
            return;
        }
        self.resolve_pending_permissions(app);
        if self.terminal_savings.is_some() {
            // The final read shares the poller's state lock. The read also
            // marks the session finished before the proxy can stop.
            self.sample_terminal_savings(app, true);
        } else {
            self.finished.store(true, Ordering::SeqCst);
        }
        self.adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .mark_init_failed();
        self.kill_acp_terminals();
        self.writer
            .lock()
            .expect("agent session writer lock poisoned")
            .take();
        self.process
            .lock()
            .expect("agent session process lock poisoned")
            .take();

        let was_killed = self.closing.load(Ordering::SeqCst);
        let (parked, exit_code) = {
            let mut record = self
                .record
                .lock()
                .expect("agent session record lock poisoned");
            // `park` sets this under the same lock and frees the slot itself.
            let parked = self.parked.load(Ordering::SeqCst);
            // The signal that ends a parked process is not a failure.
            let exit_code = if parked { Some(0) } else { exit_code };
            record.status = if failed_to_wait || (!was_killed && exit_code != Some(0)) {
                "failed".to_string()
            } else {
                "exited".to_string()
            };
            record.last_active_at = Utc::now().to_rfc3339();
            record.exit_code = exit_code;
            record.generation = next_session_generation(record.generation);
            (parked, exit_code)
        };
        if !parked {
            self.active_sessions.fetch_sub(1, Ordering::SeqCst);
        }
        if let Some(meter) = &self.savings_meter {
            if meter.shutdown_on_exit {
                meter.sidecar.shutdown();
            }
        }
        // The session directory holds the nested Codex home and the agent
        // config files. A rehydrated session has no home path, so the
        // removal uses the session ID.
        session_files::remove(&self.snapshot().id);
        self.refresh_savings_sources(app);
        self.persist(app);
        self.emit(app, AgentEvent::SessionExited { code: exit_code });
    }
}

pub(crate) const HANDOFF_IN_PROGRESS: &str =
    "This conversation is still continuing in another session. Wait for its reply, then send or retry.";

pub(crate) const HANDOFF_CANCELLED: &str =
    "The continuation was stopped before its reply was saved. Retry sends the last message again.";

/// How long a stopped handoff waits for its destination to end the turn
/// after the interrupt request. The Claude and Codex CLIs end an interrupted
/// turn in their event loop, normally in well under a second; 5 s also covers
/// a slow machine or a tool that stops its children first. After it, the
/// manager kills the session that the handoff opened. Without an interrupt
/// request (no turn ID yet, or an adapter without one), it kills at once.
const HANDOFF_CANCEL_GRACE: Duration = Duration::from_secs(5);

/// The handoffs that hold a conversation, by conversation ID.
#[derive(Default)]
struct HandoffRegistry {
    active: HashMap<String, ActiveHandoff>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingHandoffDescriptor {
    attempt_id: Uuid,
    request_id: Option<Uuid>,
    text: String,
}

struct ActiveHandoff {
    descriptor: PendingHandoffDescriptor,
    /// Only a Stop with the matching attempt ID sets this flag.
    cancel: tokio::sync::watch::Sender<bool>,
    destination: Weak<ManagedAgentSession>,
}

/// Holds one conversation for one handoff. The claim starts before the
/// manager ends or opens a session and ends when the turn returns: after its
/// reply commits, or after an error or a cancel. Drop releases it on every path.
pub(crate) struct HandoffClaim {
    handoffs: Arc<Mutex<HandoffRegistry>>,
    conversation_id: String,
    attempt_id: Uuid,
    cancel: tokio::sync::watch::Receiver<bool>,
}

impl HandoffClaim {
    fn attach(&self, destination: &Arc<ManagedAgentSession>) {
        let mut registry = self
            .handoffs
            .lock()
            .expect("handoff registry lock poisoned");
        let active = registry
            .active
            .get_mut(&self.conversation_id)
            .expect("live handoff claim");
        active.destination = Arc::downgrade(destination);
        if self.cancel_requested() {
            destination.mark_turn_cancelled(&self.conversation_id);
        }
    }

    fn cancel_requested(&self) -> bool {
        *self.cancel.borrow()
    }

    /// Resolves when a Stop for this attempt arrives.
    async fn cancelled(&self) {
        let mut cancel = self.cancel.clone();
        if cancel.wait_for(|requested| *requested).await.is_err() {
            // The registry entry lives as long as this claim, so the sender
            // cannot drop first. Never resolve if it does.
            std::future::pending::<()>().await;
        }
    }
}

impl Drop for HandoffClaim {
    fn drop(&mut self) {
        let mut handoffs = self
            .handoffs
            .lock()
            .expect("handoff registry lock poisoned");
        if handoffs
            .active
            .get(&self.conversation_id)
            .is_some_and(|active| active.descriptor.attempt_id == self.attempt_id)
        {
            handoffs.active.remove(&self.conversation_id);
        }
    }
}

const EARLY_STOP_WINDOW: Duration = Duration::from_secs(3);

#[derive(Default)]
struct ConversationStops {
    pending: HashMap<(String, Uuid), Instant>,
    preparing: HashMap<String, PreparingSend>,
}

struct PreparingSend {
    dispatch_id: Option<Uuid>,
    stop: tokio::sync::watch::Sender<bool>,
}

impl ConversationStops {
    fn prune(&mut self) {
        self.pending
            .retain(|_, at| at.elapsed() < EARLY_STOP_WINDOW);
        self.preparing.retain(|_, send| !send.stop.is_closed());
    }

    fn prepare(
        &mut self,
        id: &str,
        dispatch_id: Option<Uuid>,
    ) -> AgentSessionResult<tokio::sync::watch::Receiver<bool>> {
        self.prune();
        if self.preparing.contains_key(id) {
            return Err("The conversation still has an active turn.".to_string());
        }
        let cancelled = dispatch_id
            .is_some_and(|target| self.pending.remove(&(id.to_owned(), target)).is_some());
        let (stop, receiver) = tokio::sync::watch::channel(cancelled);
        self.preparing
            .insert(id.to_string(), PreparingSend { dispatch_id, stop });
        Ok(receiver)
    }
}

#[derive(Clone, Default)]
pub struct AgentSessionManager {
    conversation_stops: Arc<Mutex<ConversationStops>>,
    #[cfg(test)]
    before_registration: Option<Arc<tokio::sync::Notify>>,
    terminal_account_limits: Arc<Mutex<HashMap<String, u64>>>,
    sessions: Arc<Mutex<HashMap<String, Arc<ManagedAgentSession>>>>,
    title_registration: Arc<Mutex<()>>,
    conversation_startup: Arc<tokio::sync::Mutex<()>>,
    active_sessions: Arc<AtomicUsize>,
    handoffs: Arc<Mutex<HandoffRegistry>>,
    #[cfg(test)]
    in_memory_sessions: Arc<Mutex<HashMap<String, InMemoryAdapterSession>>>,
}

#[cfg(test)]
struct InMemoryAdapterSession {
    adapter: &'static dyn AgentAdapter,
    state: AdapterState,
    events: Vec<AgentEvent>,
    responses: Vec<String>,
    settled_usage: Option<TurnUsage>,
}

fn remove_stopped_agent_session<T>(
    sessions: &mut HashMap<String, T>,
    id: &str,
    status: impl FnOnce(&T) -> String,
) -> AgentSessionResult<()> {
    let session = sessions
        .get(id)
        .ok_or_else(|| format!("agent session `{id}` was not found"))?;
    if status(session) == "running" {
        return Err(format!("agent session `{id}` is running"));
    }
    sessions.remove(id);
    Ok(())
}

/// Rebuilds a restored session. `legacy_claude_subscription_proxy` is the
/// stored subscription opt-in. Only a row from 1.0.0 or older reads it.
#[cfg(any(unix, test))]
fn rehydrated_agent_session_record(
    row: &AgentSessionRow,
    terminal: &TerminalSession,
    legacy_claude_subscription_proxy: bool,
    savings_paths: &SessionSavingsPaths,
) -> AgentSessionResult<(AgentSession, SessionLane, HeadroomRoute)> {
    if row.id != terminal.id {
        return Err(format!(
            "failed to rehydrate agent session `{}`: terminal id `{}` does not match",
            row.id, terminal.id
        ));
    }
    if row.mode != SessionMode::TerminalEmbedded.storage_name() {
        return Err(format!(
            "failed to rehydrate agent session `{}`: persisted mode `{}` is not terminal_embedded",
            row.id, row.mode
        ));
    }
    let agent_kind = AgentKind::from_storage_name(&row.agent_kind)?;
    let lane_kind = SessionLaneKind::from_storage_name(&row.lane)?;
    let ponytail_mode = row
        .ponytail_mode
        .as_deref()
        .map(str::parse::<PonytailMode>)
        .transpose()
        .map_err(|error| {
            format!(
                "failed to decode Ponytail mode for agent session `{}`: {error}",
                row.id
            )
        })?;
    let ai_vault_title = row
        .ai_vault_session_id
        .as_ref()
        .zip(row.ai_vault_title.as_ref())
        .map(|(session_id, title)| AiVaultSessionTitle {
            session_id: session_id.clone(),
            title: title.clone(),
        });
    let lane = lane_kind.rehydrated_lane();
    let route = rehydrated_headroom_route(
        row.headroom_route.as_deref(),
        agent_kind,
        lane_kind,
        legacy_claude_subscription_proxy,
    );
    // A restored session keeps the proxy source of its launch, whatever the
    // engine preference is now.
    let proxy_source = route.proxy_source();
    let rtk_instruction = adapter_for(agent_kind).uses_rtk_instruction();
    Ok((
        AgentSession {
            id: row.id.clone(),
            default_title: row.default_title.clone(),
            generated_title: row.generated_title.clone(),
            ai_vault_title,
            custom_title: row.custom_title.clone(),
            generation: row.generation,
            agent_kind,
            lane_kind,
            mode: SessionMode::TerminalEmbedded,
            ponytail_mode,
            project_id: row.project_id,
            conversation_id: row.conversation_id.clone(),
            conversation_title: None,
            model: None,
            cwd: row.cwd.clone(),
            pid: terminal.pid,
            status: "running".to_string(),
            cli_session_id: row.cli_session_id.clone(),
            account_id: row.account_id.clone(),
            pinned_account_id: None,
            created_at: row.created_at.clone(),
            last_active_at: row.last_active_at.clone(),
            exit_code: row.exit_code,
            terminal_limit_refusal: None,
            acp_modes: None,
            savings_sources: SavingsSources::from_paths(
                &savings_paths.rtk,
                &savings_paths.crux,
                proxy_source,
                rtk_instruction,
            ),
        },
        lane,
        route,
    ))
}

/// The Halv Engine route of a restored session. A row from 1.0.1 or newer
/// holds the route of its launch. A row from 1.0.0 or older has none, so the
/// legacy rule reads it from the lane.
#[cfg(any(unix, test))]
fn rehydrated_headroom_route(
    stored: Option<&str>,
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
    legacy_claude_subscription_proxy: bool,
) -> HeadroomRoute {
    stored
        .and_then(HeadroomRoute::from_storage_name)
        .unwrap_or_else(|| {
            HeadroomRoute::legacy(agent_kind, lane_kind, legacy_claude_subscription_proxy)
        })
}

/// Marks the agent rows without a running terminal `exited`. A supervisor
/// with another protocol can still run these agents, so their rows stay live
/// and no pane resumes a second copy. See ADR 0008.
#[cfg(any(unix, test))]
fn reconcile_supervised_rows(
    storage: &Storage,
    running_terminal_ids: &HashSet<String>,
    supervisor_protocol_mismatch: bool,
) -> AgentSessionResult<()> {
    if supervisor_protocol_mismatch {
        return Ok(());
    }
    storage
        .reconcile_session_routes(running_terminal_ids)
        .map_err(|error| error.to_string())
}

#[cfg(any(unix, test))]
fn build_rehydrated_managed_session(
    record: AgentSession,
    lane: SessionLane,
    savings_paths: SessionSavingsPaths,
    active_sessions: Arc<AtomicUsize>,
    sidecar: Option<SidecarManager>,
) -> Arc<ManagedAgentSession> {
    let id = record.id.clone();
    let codex_launch_home = (record.agent_kind == AgentKind::Codex)
        .then(|| crate::wallet::pinned_codex_launch_home(&id))
        .flatten();
    let adapter = adapter_for(record.agent_kind);
    let adapter_state = adapter.new_state(
        record.cli_session_id.is_some(),
        CanonicalMode::Ask,
        Instant::now(),
        false,
    );
    let rtk_source_path = savings_paths.rtk;
    let crux_source_path = savings_paths.crux;
    let proxy_source = record.savings_sources.proxy;
    let rtk_instruction = adapter_for(record.agent_kind).uses_rtk_instruction();
    let usage_kind = record.agent_kind.storage_name();
    let savings_meter = sidecar
        .filter(|_| proxy_source)
        .map(|sidecar| SessionSavingsMeter {
            sidecar,
            project: id.clone(),
            before: Mutex::new(None),
            shutdown_on_exit: false,
        });
    Arc::new(ManagedAgentSession {
        terminal_limit: Mutex::new(None),
        codex_limit_resume: std::sync::OnceLock::new(),
        record: Mutex::new(record),
        adapter,
        adapter_state: Mutex::new(adapter_state),
        lane,
        credentials_rehydrated: true,
        account_pinned: false,
        restricted_billing: false,
        claude_token_fingerprint: None,
        stopped_turn: Mutex::new(None),
        claude_restart_resume: Mutex::default(),
        codex_launch_home,
        permission_mode: DEFAULT_PERMISSION_MODE.to_string(),
        saved_permission_mode: DEFAULT_PERMISSION_MODE.to_string(),
        writer: Mutex::new(None),
        process: Mutex::new(None),
        stderr_output: Arc::new(Mutex::new(StderrTail::new(AGENT_STDERR_TAIL_BYTES))),
        closing: AtomicBool::new(false),
        parked: AtomicBool::new(false),
        finishing: AtomicBool::new(false),
        finished: AtomicBool::new(false),
        process_waiter_spawned: AtomicBool::new(false),
        active_sessions,
        turn_index: AtomicUsize::new(0),
        savings_meter,
        terminal_savings: Some(Mutex::new(TerminalSavingsState::default())),
        rtk_session_db: Some(rtk_source_path.clone()),
        crux_session_ledger: Some(crux_source_path.clone()),
        rtk_source_path,
        crux_source_path,
        proxy_source,
        rtk_instruction,
        memory_generation_effort: chat::DEFAULT_EFFORT.to_string(),
        memory_prefix: MemoryPrefixFlags::new(MemoryPrefix::FIRST_PROMPT),
        conversation_turn: Mutex::new(None),
        handoff_stop_won: AtomicBool::new(false),
        handoff_native_id: Mutex::default(),
        nested_codex_usage_before: Mutex::new(None),
        nested_codex_home: None,
        usage_meter: Mutex::new(usage_meter::SessionUsageMeter::new(usage_kind)),
        pending_usage_window: Mutex::new(None),
        #[cfg(test)]
        before_turn_encode: None,
    })
}

impl AgentSessionManager {
    #[cfg(test)]
    fn register_in_memory_adapter(
        &self,
        id: &str,
        adapter: &'static dyn AgentAdapter,
    ) -> AgentSessionResult<()> {
        let mut sessions = self
            .in_memory_sessions
            .lock()
            .expect("in-memory agent sessions lock poisoned");
        if sessions.contains_key(id) {
            return Err(format!("agent session `{id}` is already registered"));
        }
        sessions.insert(
            id.to_string(),
            InMemoryAdapterSession {
                adapter,
                state: adapter.new_state(false, CanonicalMode::Ask, Instant::now(), false),
                events: Vec::new(),
                responses: Vec::new(),
                settled_usage: None,
            },
        );
        Ok(())
    }

    #[cfg(test)]
    fn drive_in_memory_adapter_line(&self, id: &str, line: &str) -> AgentSessionResult<()> {
        let mut sessions = self
            .in_memory_sessions
            .lock()
            .expect("in-memory agent sessions lock poisoned");
        let session = sessions
            .get_mut(id)
            .ok_or_else(|| format!("agent session `{id}` was not found"))?;
        let parsed = session.adapter.parse_line(&mut session.state, line);
        let mut pending = Vec::new();
        let mut events = Vec::new();
        let mut responses = Vec::new();
        dispatch_parsed_turn(
            parsed,
            |request, event| pending.push((request, event)),
            |event| events.push(event),
            |response| responses.push(response),
        );
        for (request, event) in pending {
            session.state.register_pending_permission(request);
            events.push(event);
        }
        for event in &events {
            if let AgentEvent::TurnCompleted { usage } = event {
                session.settled_usage = Some(usage.clone());
            }
        }
        session.events.extend(events);
        session.responses.extend(responses);
        Ok(())
    }

    #[cfg(test)]
    fn respond_in_memory_permission(
        &self,
        id: &str,
        request_id: &str,
        approve: bool,
    ) -> AgentSessionResult<()> {
        let mut sessions = self
            .in_memory_sessions
            .lock()
            .expect("in-memory agent sessions lock poisoned");
        let session = sessions
            .get_mut(id)
            .ok_or_else(|| format!("agent session `{id}` was not found"))?;
        let response = session.state.permission_response(request_id, approve)?;
        session.state.remove_pending_permission(request_id);
        session.responses.push(response);
        session.events.push(AgentEvent::PermissionResolved {
            request_id: request_id.to_string(),
            approved: approve,
        });
        Ok(())
    }

    // Keep the title reserved until the session enters the map. Concurrent
    // launches can otherwise select the same number before either insert.
    fn reserve_title(
        &self,
        app: &AppHandle,
        storage: &Storage,
        kind: AgentKind,
    ) -> AgentSessionResult<(String, std::sync::MutexGuard<'_, ()>)> {
        let guard = self
            .title_registration
            .lock()
            .expect("title registration lock poisoned");
        let saved = app
            .try_state::<TerminalManager>()
            .map(|terminals| terminals.saved_titles())
            .unwrap_or_default();
        Ok((self.next_default_title(kind, saved, storage)?, guard))
    }

    fn next_default_title(
        &self,
        agent_kind: AgentKind,
        mut used: HashSet<String>,
        storage: &Storage,
    ) -> AgentSessionResult<String> {
        used.extend(
            storage
                .manual_tab_titles()
                .map_err(|error| format!("failed to read tab titles: {error}"))?,
        );
        let sessions = self.sessions.lock().expect("agent sessions lock poisoned");
        for session in sessions.values() {
            let record = session
                .record
                .lock()
                .expect("agent session record lock poisoned");
            used.insert(record.default_title.trim().to_owned());
            used.extend(
                [
                    record.custom_title.as_deref(),
                    record.generated_title.as_deref(),
                    record
                        .ai_vault_title
                        .as_ref()
                        .map(|value| value.title.as_str()),
                ]
                .into_iter()
                .flatten()
                .map(|title| title.trim().to_owned()),
            );
        }
        let label = match agent_kind {
            AgentKind::Acp => "ACP agent (experimental)",
            AgentKind::Antigravity => "Antigravity",
            AgentKind::Claude => "Claude",
            AgentKind::Codex => "Codex",
            AgentKind::Gemini => "Gemini",
            AgentKind::Grok => "Grok",
            AgentKind::Kimi => "Kimi",
            AgentKind::Zai => "GLM",
        };
        Ok((1..=used.len() + 1)
            .map(|number| format!("{label} {number}"))
            .find(|title| !used.contains(title))
            .expect("one more candidate than occupied titles"))
    }

    fn get(&self, id: &str) -> AgentSessionResult<Arc<ManagedAgentSession>> {
        self.sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .get(id)
            .cloned()
            .ok_or_else(|| format!("agent session `{id}` was not found"))
    }

    /// The descriptor stays available until the handoff turn returns.
    fn pending_handoff(&self, conversation_id: &str) -> Option<PendingHandoffDescriptor> {
        self.handoffs
            .lock()
            .expect("handoff registry lock poisoned")
            .active
            .get(conversation_id)
            .map(|active| active.descriptor.clone())
    }

    fn claim_handoff(
        &self,
        conversation_id: &str,
        text: &str,
        request_id: Option<Uuid>,
    ) -> AgentSessionResult<HandoffClaim> {
        let mut handoffs = self
            .handoffs
            .lock()
            .expect("handoff registry lock poisoned");
        if handoffs.active.contains_key(conversation_id) {
            return Err(HANDOFF_IN_PROGRESS.to_string());
        }
        let attempt_id = Uuid::new_v4();
        let (cancel, cancel_receiver) = tokio::sync::watch::channel(false);
        handoffs.active.insert(
            conversation_id.to_string(),
            ActiveHandoff {
                descriptor: PendingHandoffDescriptor {
                    attempt_id,
                    request_id,
                    text: text.to_string(),
                },
                cancel,
                destination: Weak::new(),
            },
        );
        Ok(HandoffClaim {
            handoffs: Arc::clone(&self.handoffs),
            conversation_id: conversation_id.to_string(),
            attempt_id,
            cancel: cancel_receiver,
        })
    }

    /// Stops only the matching attempt in this conversation.
    pub(crate) fn cancel_handoff(&self, conversation_id: &str, attempt_id: Uuid) -> bool {
        let handoffs = self
            .handoffs
            .lock()
            .expect("handoff registry lock poisoned");
        let Some(active) = handoffs
            .active
            .get(conversation_id)
            .filter(|active| active.descriptor.attempt_id == attempt_id)
        else {
            return false;
        };
        if let Some(destination) = active.destination.upgrade() {
            destination.mark_turn_cancelled(conversation_id);
        }
        active.cancel.send_replace(true);
        true
    }

    /// Rejects a turn or a history change while a handoff holds the
    /// conversation. Call it before any change to storage or sessions.
    pub(crate) fn ensure_no_active_handoff(&self, conversation_id: &str) -> AgentSessionResult<()> {
        if self
            .handoffs
            .lock()
            .expect("handoff registry lock poisoned")
            .active
            .contains_key(conversation_id)
        {
            return Err(HANDOFF_IN_PROGRESS.to_string());
        }
        Ok(())
    }

    pub fn list(&self) -> Vec<AgentSession> {
        let ids = self
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        let mut snapshots = ids
            .iter()
            .filter_map(|id| self.snapshot(id).ok())
            .collect::<Vec<_>>();
        snapshots.sort_by(|left, right| right.created_at.cmp(&left.created_at));
        snapshots
    }

    /// Adopts the agent sessions that survived the last app run. When a
    /// restored session needs the shared Halv Engine, the engine runs for
    /// this app run (`SidecarManager::keep_for_restored_sessions`), also
    /// while the preference is off. `legacy_claude_subscription_proxy` is the
    /// stored subscription opt-in for rows from 1.0.0 or older.
    ///
    /// Limit: the session row does not hold the base URL of a Claude API key
    /// session, so this call cannot register it (`register_upstream`). The
    /// engine of this app run then does not admit a custom base URL host. A
    /// restored pane that sends that host gets HTTP 400 until a new session
    /// registers the host and the engine starts again.
    #[cfg(unix)]
    pub(crate) fn rehydrate_supervised(
        &self,
        app: &AppHandle,
        storage: &Storage,
        terminals: &TerminalManager,
        legacy_claude_subscription_proxy: bool,
    ) -> AgentSessionResult<()> {
        let running_terminals = terminals
            .list()
            .into_iter()
            .filter(|terminal| terminal.status == "running")
            .collect::<Vec<_>>();
        let running_terminal_ids = running_terminals
            .iter()
            .map(|terminal| terminal.id.clone())
            .collect::<HashSet<_>>();
        let sidecar = app
            .try_state::<SidecarManager>()
            .map(|state| state.inner().clone());

        for terminal in running_terminals
            .iter()
            .filter(|terminal| terminal.agent_kind.is_some())
        {
            let row = match storage.get_agent_session(&terminal.id) {
                Ok(Some(row)) => row,
                Ok(None) => {
                    eprintln!(
                        "failed to rehydrate supervised agent terminal `{}`: agent session row was not found",
                        terminal.id
                    );
                    continue;
                }
                Err(error) => {
                    eprintln!(
                        "failed to load agent session `{}` for rehydration: {error}",
                        terminal.id
                    );
                    continue;
                }
            };
            let savings_paths = resolve_session_savings_paths(storage, &row);
            let (mut record, lane, route) = match rehydrated_agent_session_record(
                &row,
                terminal,
                legacy_claude_subscription_proxy,
                &savings_paths,
            ) {
                Ok(value) => value,
                Err(error) => {
                    eprintln!("{error}");
                    continue;
                }
            };
            // The pane holds the engine port of its launch. Without the
            // engine, its next request gets "connection refused".
            if route.needs_shared_engine() {
                if let Some(sidecar) = &sidecar {
                    sidecar.keep_for_restored_sessions();
                }
            }
            record.pinned_account_id = storage
                .terminal_claude_pin(&row.id)
                .ok()
                .flatten()
                .map(|pin| pin.account_id);
            record.last_active_at = Utc::now().to_rfc3339();
            let managed = build_rehydrated_managed_session(
                record,
                lane,
                savings_paths,
                self.active_sessions.clone(),
                sidecar.clone(),
            );
            {
                let mut sessions = self.sessions.lock().expect("agent sessions lock poisoned");
                if sessions.contains_key(&terminal.id) {
                    continue;
                }
                sessions.insert(terminal.id.clone(), managed.clone());
            }
            self.active_sessions.fetch_add(1, Ordering::SeqCst);
            if let Err(error) = managed.persist_with_storage(storage) {
                self.sessions
                    .lock()
                    .expect("agent sessions lock poisoned")
                    .remove(&terminal.id);
                self.active_sessions.fetch_sub(1, Ordering::SeqCst);
                eprintln!(
                    "failed to persist rehydrated agent session `{}`: {error}",
                    terminal.id
                );
                continue;
            }
            spawn_interval_savings_poller(app.clone(), managed.clone());
            managed.emit(
                app,
                AgentEvent::SessionInit {
                    cli_session_id: managed.snapshot().cli_session_id.unwrap_or_default(),
                    model: String::new(),
                },
            );
            spawn_embedded_lifecycle(
                app.clone(),
                self.clone(),
                terminals.clone(),
                terminal.id.clone(),
            );
        }

        reconcile_supervised_rows(
            storage,
            &running_terminal_ids,
            terminals.supervisor_protocol_mismatch().is_some(),
        )
    }

    pub fn snapshot(&self, id: &str) -> AgentSessionResult<AgentSession> {
        Ok(self.get(id)?.snapshot())
    }

    pub fn forget(&self, id: &str) -> AgentSessionResult<()> {
        let mut sessions = self.sessions.lock().expect("agent sessions lock poisoned");
        remove_stopped_agent_session(&mut sessions, id, |session| session.snapshot().status)
    }

    pub fn rename(
        &self,
        storage: &Storage,
        id: &str,
        title: Option<String>,
    ) -> AgentSessionResult<AgentSession> {
        let managed = self.get(id)?;
        let title = normalize_title(title);
        let mut record = managed
            .record
            .lock()
            .expect("agent session record lock poisoned");
        let previous_title = std::mem::replace(&mut record.custom_title, title);
        if let Err(error) = persist_snapshot(storage, &record) {
            record.custom_title = previous_title;
            return Err(error);
        }
        Ok(record.clone())
    }

    fn apply_title_state(
        &self,
        storage: &Storage,
        id: &str,
        state: Option<AgentSessionTitleState>,
    ) -> AgentSessionResult<AgentSession> {
        let managed = self.get(id)?;
        let mut record = managed
            .record
            .lock()
            .expect("agent session record lock poisoned");
        if let Some(state) = state {
            if let Some(default_title) = normalize_title(Some(state.default_title)) {
                record.default_title = default_title;
            }
            record.generated_title = normalize_title(state.generated_title);
            record.ai_vault_title = state.ai_vault_title.and_then(normalize_ai_vault_title);
            record.custom_title = normalize_title(state.custom_title);
            record.generation = state.generation;
        }
        persist_snapshot(storage, &record)?;
        Ok(record.clone())
    }

    /// Names the session after its first prompt. Returns the title that it
    /// set, so a send that fails can take it back.
    fn set_generated_title(
        &self,
        storage: &Storage,
        id: &str,
        prompt: &str,
    ) -> AgentSessionResult<Option<String>> {
        let Some(title) = generated_title_from_prompt(prompt) else {
            return Ok(None);
        };
        let managed = self.get(id)?;
        let mut record = managed
            .record
            .lock()
            .expect("agent session record lock poisoned");
        if record.generated_title.is_some() {
            return Ok(None);
        }
        record.generated_title = Some(title.clone());
        persist_snapshot(storage, &record)?;
        Ok(Some(title))
    }

    /// Runs `send` for the prompt `text`. The prompt names the session only
    /// when it reaches the agent: a failed send leaves the title as it was.
    async fn send_naming_session(
        &self,
        storage: &Storage,
        id: &str,
        text: &str,
        send: impl std::future::Future<Output = AgentSessionResult<()>>,
    ) -> AgentSessionResult<()> {
        let generated_title = self.set_generated_title(storage, id, text)?;
        let result = send.await;
        if let (Err(_), Some(title)) = (&result, generated_title) {
            if let Err(error) = self.revert_generated_title(storage, id, &title) {
                eprintln!("failed to revert the session title: {error}");
            }
        }
        result
    }

    /// Takes back the title of a prompt that never reached the agent. A title
    /// that changed in the meantime stays.
    fn revert_generated_title(
        &self,
        storage: &Storage,
        id: &str,
        title: &str,
    ) -> AgentSessionResult<()> {
        let managed = self.get(id)?;
        let mut record = managed
            .record
            .lock()
            .expect("agent session record lock poisoned");
        if record.generated_title.as_deref() != Some(title) {
            return Ok(());
        }
        record.generated_title = None;
        persist_snapshot(storage, &record)
    }

    pub(crate) fn set_ai_vault_title_for_conversation(
        &self,
        storage: &Storage,
        conversation_id: &str,
        title: &str,
    ) -> AgentSessionResult<()> {
        let title = normalize_title(Some(title.to_string()))
            .ok_or_else(|| "agent session title cannot be empty".to_string())?;
        let candidate = self
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .values()
            .filter_map(|session| {
                let snapshot = session.snapshot();
                (snapshot.conversation_id.as_deref() == Some(conversation_id)
                    && snapshot.cli_session_id.is_some())
                .then_some(snapshot)
            })
            .max_by_key(|session| session.created_at.clone());
        let Some(candidate) = candidate else {
            return Ok(());
        };
        let Some(session_id) = candidate.cli_session_id else {
            return Ok(());
        };
        let managed = self.get(&candidate.id)?;
        let mut record = managed
            .record
            .lock()
            .expect("agent session record lock poisoned");
        record.ai_vault_title = Some(AiVaultSessionTitle { session_id, title });
        persist_snapshot(storage, &record)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn send_conversation_message(
        &self,
        app: AppHandle,
        storage: &Storage,
        sidecar: &SidecarManager,
        agent_kind: AgentKind,
        lane: SessionLane,
        conversation_id: &str,
        conversation_title: &str,
        model: &str,
        effort: Option<&str>,
        cwd: &str,
        project_id: Option<i64>,
        permission_mode: &str,
        ponytail_mode: PonytailMode,
        text: &str,
        launch: &ConversationLaunch,
        preview_only: bool,
        handoff_backend: Option<&'static str>,
    ) -> Result<ConversationAgentTurnResult, ConversationSendError> {
        self.send_conversation_message_through(
            ConversationTransport::Desktop { app: &app, sidecar },
            storage,
            agent_kind,
            lane,
            conversation_id,
            conversation_title,
            model,
            effort,
            cwd,
            project_id,
            permission_mode,
            ponytail_mode,
            text,
            launch,
            preview_only,
            handoff_backend,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_conversation_message_through(
        &self,
        transport: ConversationTransport<'_>,
        storage: &Storage,
        agent_kind: AgentKind,
        lane: SessionLane,
        conversation_id: &str,
        conversation_title: &str,
        model: &str,
        effort: Option<&str>,
        cwd: &str,
        project_id: Option<i64>,
        permission_mode: &str,
        ponytail_mode: PonytailMode,
        text: &str,
        launch: &ConversationLaunch,
        preview_only: bool,
        handoff_backend: Option<&'static str>,
    ) -> Result<ConversationAgentTurnResult, ConversationSendError> {
        // A handoff holds the conversation until this turn returns. Any other
        // turn stops here, before it can end or replace the handoff session.
        let handoff_claim = if handoff_backend.is_some() {
            Some(self.claim_handoff(conversation_id, text, launch.handoff_request_id)?)
        } else {
            self.ensure_no_active_handoff(conversation_id)?;
            None
        };
        let preparing = if handoff_claim.is_none() {
            Some(
                self.conversation_stops
                    .lock()
                    .expect("conversation stops lock poisoned")
                    .prepare(conversation_id, launch.dispatch_id)?,
            )
        } else {
            None
        };
        let finish_stop = || {
            if handoff_claim.is_some() {
                Err(transport.report_cancelled(conversation_id))
            } else {
                transport.finish_user_stop(
                    storage,
                    conversation_id,
                    model,
                    ponytail_mode,
                    String::new(),
                    true,
                )
            }
        };
        let stopped_before_prompt = || {
            handoff_claim
                .as_ref()
                .is_some_and(HandoffClaim::cancel_requested)
        };
        if preparing.as_ref().is_some_and(|stop| *stop.borrow()) {
            return finish_stop();
        }
        let app = transport.app();
        if app.is_some() {
            validate_conversation_agent(
                agent_kind,
                &lane,
                model,
                launch.restricts_billing() || launch.requires_codex_subscription(agent_kind),
            )
            .map_err(ConversationSendError::NotStarted)?;
        }
        launch
            .validate_request(true)
            .and_then(|()| launch.validate_lane(agent_kind, &lane))
            .map_err(ConversationSendError::NotStarted)?;
        let permission_mode = launch
            .permission_mode(permission_mode)
            .map_err(ConversationSendError::NotStarted)?;
        // Only a direct subscription launch can take a restricted turn.
        let lane = match lane {
            SessionLane::CodexChatGpt { .. } if launch.restricts_billing() => {
                SessionLane::CodexChatGpt { proxied: false }
            }
            lane => lane,
        };
        let lane =
            resolve_lane_credentials(storage, lane).map_err(ConversationSendError::NotStarted)?;
        let lane_kind = lane.kind();
        crate::wallet::check_launch_account(agent_kind, lane_kind, launch.account_id.as_deref())
            .map_err(ConversationSendError::NotStarted)?;

        // Do not open two processes on the same saved native ID while the
        // first send is waiting for the proxy and has not registered yet.
        let stop = async {
            if let Some(claim) = &handoff_claim {
                claim.cancelled().await;
            } else if let Some(mut stop) = preparing.clone() {
                let _ = stop.changed().await;
            }
        };
        tokio::pin!(stop);
        let startup_guard = tokio::select! {
            biased;
            () = &mut stop => return finish_stop(),
            guard = self.conversation_startup.lock() => guard,
        };
        if handoff_backend.is_none() {
            self.ensure_no_active_handoff(conversation_id)?;
        }
        if stopped_before_prompt() {
            return finish_stop();
        }
        let conversation_sessions = self
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .values()
            .filter(|session| {
                let snapshot = session.snapshot();
                snapshot.mode == SessionMode::Gui
                    && snapshot.conversation_id.as_deref() == Some(conversation_id)
            })
            .cloned()
            .collect::<Vec<_>>();
        let mut startup = GuiChatStartup {
            id: conversation_id,
            title: conversation_title,
            handoff: handoff_claim.is_some(),
            restore: conversation_sessions.is_empty()
                && !launch.fresh_session
                && handoff_backend.is_none(),
            replaced_native_id: None,
        };
        let automatic_source = if launch.automatic_continuation {
            if conversation_sessions
                .iter()
                .any(|session| session.has_active_conversation_turn(conversation_id))
            {
                return Err("The conversation still has an active turn."
                    .to_string()
                    .into());
            }
            let source = conversation_sessions
                .iter()
                .max_by_key(|session| session.snapshot().created_at);
            let source = source.and_then(|session| {
                let stop = session
                    .stopped_turn
                    .lock()
                    .expect("stopped turn lock poisoned")
                    .take()?;
                stop.permits_automatic_continuation(launch.account_id.as_deref(), agent_kind)
                    .then(|| (Arc::clone(session), stop))
            });
            Some(source.ok_or_else(|| {
                "The last turn is not eligible for automatic continuation.".to_string()
            })?)
        } else {
            None
        };
        let reject_candidate = |message: String| {
            if let Some((session, stop)) = &automatic_source {
                session
                    .stopped_turn
                    .lock()
                    .expect("stopped turn lock poisoned")
                    .get_or_insert_with(|| stop.clone());
                ConversationSendError::PreSubmitRejected(message)
            } else {
                ConversationSendError::NotStarted(message)
            }
        };
        let latest_session_id = conversation_sessions
            .iter()
            .map(|session| session.snapshot())
            .max_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)))
            .map(|snapshot| snapshot.id);
        let mut matching: Option<Arc<ManagedAgentSession>> = None;
        for session in conversation_sessions {
            session
                .stopped_turn
                .lock()
                .expect("stopped turn lock poisoned")
                .take();
            let snapshot = session.snapshot();
            let facts = session.conversation_facts(
                &snapshot,
                agent_kind,
                &lane,
                &permission_mode,
                ponytail_mode,
                model,
            );
            let facts = ConversationSessionFacts {
                same_launch: facts.same_launch
                    && session.restricted_billing == launch.restricts_billing()
                    && (!launch.restricts_billing()
                        || (launch.account_id.is_some()
                            && session.restricted_billing
                            && snapshot.cli_session_id.is_some())),
                ..facts
            };
            // The history belongs to the conversation, not to the permission.
            // Without it, a build after Plan mode does not know the plan.
            if session.permission_mode != permission_mode
                && latest_session_id.as_ref() == Some(&snapshot.id)
                && !launch.restricts_billing()
                && !session.restricted_billing
                && launch.reuses(session.conversation_facts(
                    &snapshot,
                    agent_kind,
                    &lane,
                    &session.permission_mode,
                    ponytail_mode,
                    model,
                ))
            {
                startup.replaced_native_id = snapshot.cli_session_id.clone();
            }
            // Only sessions of this conversation end here. Sessions of
            // other conversations keep their account.
            if launch.displaces(facts) {
                let result = transport.close(&session);
                if launch.restricts_billing() && facts.live {
                    result?;
                }
            }
            if launch.reuses(facts)
                && matching
                    .as_ref()
                    .is_none_or(|current| current.snapshot().created_at <= snapshot.created_at)
            {
                matching = Some(session.clone());
            }
        }
        let (verified_account, verified_token) = match &transport {
            ConversationTransport::Desktop { .. } if launch.restricts_billing() => {
                let account = crate::wallet::session_account(
                    agent_kind,
                    lane_kind,
                    launch.account_id.as_deref(),
                    None,
                )
                .map_err(reject_candidate)?
                .ok_or_else(|| {
                    reject_candidate("The subscription account could not be resolved.".to_string())
                })?;
                if agent_kind == AgentKind::Claude {
                    let token = tokio::select! {
                        biased;
                        () = &mut stop => return finish_stop(),
                        result = claude::check_subscription_account(&account) => result.map_err(reject_candidate)?,
                    };
                    let fingerprint = claude_token_fingerprint(&token);
                    (Some((account, Some(token))), Some(fingerprint))
                } else {
                    (Some((account, None)), None)
                }
            }
            #[cfg(test)]
            ConversationTransport::InMemory(fixture)
                if agent_kind == AgentKind::Claude && launch.restricts_billing() =>
            {
                (
                    None,
                    Some(fixture.verify_claude().map_err(reject_candidate)?),
                )
            }
            _ => (None, None),
        };
        let live = matching
            .as_ref()
            .filter(|session| gui_conversation_session_is_live(&session.snapshot()));
        let needs_new_token = live.is_some_and(|session| {
            verified_token.is_some() && verified_token != session.claude_token_fingerprint
        });
        let reuse_live = live.is_some() && !needs_new_token;
        let managed = if let Some(session) = live.filter(|_| reuse_live) {
            session.clone()
        } else {
            if let Some(session) = live {
                transport.close(session)?;
            }
            let mut resume_cli_session_id = matching.as_ref().and_then(|session| {
                let snapshot = session.snapshot();
                (latest_session_id.as_ref() == Some(&snapshot.id))
                    .then_some(snapshot.cli_session_id)
                    .flatten()
            });
            // A parked session returns as after an app restart: the agent
            // already has the memories, and a missing transcript is handled.
            if matches!(
                agent_kind,
                AgentKind::Claude | AgentKind::Codex | AgentKind::Acp
            ) && !launch.restricts_billing()
                && matching
                    .as_ref()
                    .is_some_and(|session| session.parked.load(Ordering::SeqCst))
            {
                startup.replaced_native_id = resume_cli_session_id.take();
            }
            let launch_error = |error: String| {
                if error == AGENT_SLOTS_FULL {
                    reject_candidate(error)
                } else {
                    ConversationSendError::Other(actionable_agent_error(agent_kind, error))
                }
            };
            if verified_account.is_none() && transport.reads_account() {
                // The launch reads the account again, but its error cannot
                // tell a bad account from a failed agent.
                crate::wallet::session_account(
                    agent_kind,
                    lane_kind,
                    launch.account_id.as_deref(),
                    None,
                )
                .map_err(|error| {
                    ConversationSendError::NotStarted(actionable_agent_error(agent_kind, error))
                })?;
            }
            match &transport {
                ConversationTransport::Desktop { app, sidecar } => {
                    let session_proxy = if launch.restricts_billing() {
                        None
                    } else {
                        tokio::select! {
                            biased;
                            () = &mut stop => return finish_stop(),
                            result = session_proxy_context(agent_kind, &lane, sidecar) => result?,
                        }
                    };
                    if agent_kind == AgentKind::Antigravity {
                        google::warm_antigravity_models().await;
                    }
                    let session = self
                        .spawn_internal(
                            (*app).clone(),
                            storage,
                            agent_kind,
                            lane,
                            cwd.to_string(),
                            project_id,
                            Some(permission_mode.clone()),
                            ponytail_mode,
                            session_proxy,
                            resume_cli_session_id,
                            Some(model.to_string()),
                            effort.map(str::to_string),
                            launch,
                            verified_account,
                            Some(&startup),
                        )
                        .map_err(launch_error)?;
                    self.get(&session.id)?
                }
                #[cfg(test)]
                ConversationTransport::InMemory(fixture) => {
                    let restored = persisted_gui_native_session(
                        storage,
                        &startup,
                        agent_kind,
                        &lane,
                        launch.account_id.as_deref(),
                        launch.account_id.is_some(),
                        cwd,
                        Some(model),
                        &permission_mode,
                        launch.restricts_billing(),
                        ponytail_mode,
                    )?;
                    self.reserve_slot(None, storage).map_err(launch_error)?;
                    let session = fixture.open(
                        self,
                        agent_kind,
                        lane,
                        model,
                        &permission_mode,
                        ponytail_mode,
                        launch,
                        resume_cli_session_id.as_deref().or(restored.native_id()),
                        verified_token,
                    )?;
                    if startup.handoff {
                        *session.handoff_native_id.lock().unwrap() = HandoffNativeId::Pending(None);
                    }
                    *session.claude_restart_resume.lock().unwrap() =
                        ClaudeRestartResume::at_launch(agent_kind, restored.native_id().is_some());
                    session.arm_memory_prefix(MemoryPrefix::at_launch(
                        launch,
                        restored.native_id().is_some(),
                    ));
                    session
                }
            }
        };

        managed.tag_conversation(conversation_id, conversation_title, model);
        self.set_generated_title(storage, &managed.snapshot().id, text)?;
        let handoff = handoff_backend.map(|backend| PendingHandoff {
            backend,
            subscription_account_id: if launch.restricts_billing() {
                launch.account_id.clone()
            } else {
                None
            },
            prompt: text.to_string(),
        });
        #[cfg(test)]
        if let Some(gate) = &self.before_registration {
            gate.notified().await;
        }
        // Serialize the last startup check and registration with Stop's lookup.
        let (mut completion, mut user_stop) = {
            let stops = self
                .conversation_stops
                .lock()
                .expect("conversation stops lock poisoned");
            if preparing.as_ref().is_some_and(|stop| *stop.borrow()) {
                drop(stops);
                return finish_stop();
            }
            #[cfg(test)]
            if self.before_registration.is_some() {
                assert!(
                    self.conversation_stops.try_lock().is_err(),
                    "registration must hold the Stop lock"
                );
            }
            managed.begin_conversation_turn(
                conversation_id,
                model,
                preview_only || launch.restricts_billing(),
                handoff,
                automatic_source.map(|(_, stop)| stop),
            )?
        };
        if let Some(claim) = &handoff_claim {
            claim.attach(&managed);
        }
        if reuse_live && agent_kind == AgentKind::Codex && launch.restricts_billing() {
            tokio::select! {
                biased;
                Ok(()) = user_stop.changed() => {
                    // Verification precedes dispatch, so there is no running prompt to drain.
                    managed.take_live_turn();
                    return transport.finish_user_stop(storage, conversation_id, model, ponytail_mode, String::new(), true);
                }
                result = &mut completion => return result.map_err(|_| "Codex turn ended without a result".to_string())?,
                verified = transport.verify_codex(&managed, launch.account_id.as_deref()) => {
                    if let Err(error) = verified {
                        managed.cancel_conversation_turn(&error);
                        return Err(error.into());
                    }
                }
            }
        }
        drop(startup_guard);
        let cli_text = if preview_only {
            text.to_string()
        } else {
            prefix_memories_for_first_turn(&managed.memory_prefix.pending, text, || {
                transport.memory_instructions(storage, conversation_id)
            })
        };
        if stopped_before_prompt() {
            // The prompt has not reached the session yet.
            managed.cancel_conversation_turn(HANDOFF_CANCELLED);
            if !reuse_live {
                close_stopped_handoff_session(&transport, &managed);
            }
            return Err(transport.report_cancelled(conversation_id));
        }
        // The send returned, so Codex may hold the prompt in its startup queue.
        let mut dispatched = false;
        if !managed.finish_codex_pre_submit_rejection() {
            let mut before_submit = user_stop.clone();
            let submitted = tokio::select! {
                biased;
                () = &mut stop, if handoff_claim.is_some() => {
                    return stop_handoff_turn(&transport, &managed, conversation_id, !reuse_live, completion).await;
                }
                Ok(()) = before_submit.changed() => Ok(()),
                result = managed.send_user_message(app, &cli_text) => {
                    dispatched = true;
                    result
                }
            };
            if let Err(error) = submitted {
                if !managed.finish_codex_pre_submit_rejection() {
                    let message = actionable_agent_error(agent_kind, error);
                    managed.cancel_conversation_turn(&message);
                }
            }
        }
        if handoff_backend.is_none() {
            let answer = tokio::select! {
                biased;
                result = &mut completion => Some(result),
                Ok(()) = user_stop.changed() => {
                    let queued = dispatched && matches!(agent_kind, AgentKind::Codex | AgentKind::Acp);
                    if let Some(close) = managed.take_turn_stopped_before_prompt(&user_stop, queued) {
                        if close {
                            if let Err(error) = transport.close(&managed) {
                                eprintln!("Cannot close the stopped agent session: {error}");
                            }
                        }
                        let partial = user_stop.borrow().clone().unwrap_or_default();
                        let prompt_not_delivered = partial.is_empty();
                        return transport.finish_user_stop(
                            storage,
                            conversation_id,
                            model,
                            ponytail_mode,
                            partial,
                            prompt_not_delivered,
                        );
                    }
                    transport.cancel_grace(&mut completion).await
                }
            };
            let partial = user_stop.borrow().clone();
            if let Some(assistant_message) = partial {
                if answer.is_none() {
                    // Claude has no turn IDs to separate late output from the next prompt.
                    let timed_out = {
                        let mut bridge = managed
                            .conversation_turn
                            .lock()
                            .expect("conversation turn lock poisoned");
                        let expired = bridge
                            .take_if(|turn| user_stop.same_channel(&turn.user_stop.subscribe()))
                            .is_some();
                        if expired {
                            managed.closing.store(true, Ordering::SeqCst);
                        }
                        expired
                    };
                    if timed_out {
                        if let Err(error) = transport.close(&managed) {
                            eprintln!("Cannot close unresponsive agent session: {error}");
                        }
                    }
                }
                return transport.finish_user_stop(
                    storage,
                    conversation_id,
                    model,
                    ponytail_mode,
                    assistant_message,
                    false,
                );
            }
            return answer
                .expect("only Stop waits for a grace period")
                .map_err(|_| {
                    format!("{} turn ended without a result", agent_kind.display_name())
                })?;
        }
        let ended = |result: Result<TurnOutcome, oneshot::error::RecvError>| -> TurnOutcome {
            result
                .map_err(|_| format!("{} turn ended without a result", agent_kind.display_name()))?
        };
        tokio::select! {
            biased;
            result = &mut completion => {
                let result = ended(result);
                if !matches!(result, Err(ConversationSendError::Cancelled)) {
                    return result;
                }
                if !reuse_live {
                    close_stopped_handoff_session(&transport, &managed);
                }
                return Err(transport.report_cancelled(conversation_id));
            }
            () = &mut stop => {}
        }
        // A handoff never reuses a session, but do not end one that this
        // send did not open.
        stop_handoff_turn(
            &transport,
            &managed,
            conversation_id,
            !reuse_live,
            completion,
        )
        .await
    }

    fn active_gui_turn(&self, conversation_id: &str) -> Option<Arc<ManagedAgentSession>> {
        self.sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .values()
            .filter(|session| {
                let snapshot = session.snapshot();
                snapshot.mode == SessionMode::Gui
                    && snapshot.conversation_id.as_deref() == Some(conversation_id)
                    && session.has_active_conversation_turn(conversation_id)
            })
            .max_by_key(|session| session.snapshot().created_at)
            .cloned()
    }

    pub(crate) fn stop_conversation_message(
        &self,
        conversation_id: &str,
        dispatch_id: Option<Uuid>,
    ) {
        let mut stops = self
            .conversation_stops
            .lock()
            .expect("conversation stops lock poisoned");
        stops.prune();
        // The receiver lives through the registered turn, so a delayed Stop
        // cannot interrupt a newer send that already reached the CLI.
        let preparing = stops.preparing.get(conversation_id);
        if dispatch_id.is_some() && preparing.is_some_and(|send| send.dispatch_id != dispatch_id) {
            return;
        }
        let Some(session) = self.active_gui_turn(conversation_id) else {
            if self.ensure_no_active_handoff(conversation_id).is_err() {
                return;
            }
            if let Some(send) = preparing {
                send.stop.send_replace(true);
            } else if let Some(target) = dispatch_id {
                stops
                    .pending
                    .insert((conversation_id.to_owned(), target), Instant::now());
            }
            return;
        };
        let mut bridge = session
            .conversation_turn
            .lock()
            .expect("conversation turn lock poisoned");
        drop(stops);
        let Some(turn) = bridge
            .as_mut()
            .filter(|turn| turn.conversation_id == conversation_id && turn.handoff.is_none())
        else {
            return;
        };
        if turn.user_stop.borrow().is_some() {
            return;
        }
        turn.user_stop
            .send_replace(Some(std::mem::take(&mut turn.assistant_message)));
        // Before the prompt is written, the send ends the turn without the CLI.
        if !turn.prompt_written {
            return;
        }
        if let Some(line) = session.interrupt_line(turn.provider_turn_id.as_deref()) {
            let _ = session.write_protocol_line(&line);
        }
    }

    pub(crate) fn steer_conversation_message(
        &self,
        conversation_id: &str,
        text: &str,
        plan_mode: bool,
    ) -> AgentSessionResult<()> {
        // A steer would dispatch and store another prompt outside the handoff commit.
        self.ensure_no_active_handoff(conversation_id)?;
        let session = self
            .active_gui_turn(conversation_id)
            .ok_or_else(|| "the conversation has no active steerable turn".to_string())?;
        session.ensure_steer_in_plan(plan_mode)?;
        session.steer_conversation_message(conversation_id, text)
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn(
        &self,
        app: AppHandle,
        storage: &Storage,
        agent_kind: AgentKind,
        lane: SessionLane,
        cwd: String,
        project_id: Option<i64>,
        permission_mode: Option<String>,
        ponytail_mode: PonytailMode,
        session_proxy: Option<SessionProxyContext>,
        model: Option<String>,
        effort: Option<String>,
        account_id: Option<String>,
    ) -> AgentSessionResult<AgentSession> {
        self.spawn_internal(
            app,
            storage,
            agent_kind,
            lane,
            cwd,
            project_id,
            permission_mode,
            ponytail_mode,
            session_proxy,
            None,
            model,
            effort,
            &ConversationLaunch {
                account_id,
                ..ConversationLaunch::default()
            },
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn resume(
        &self,
        app: AppHandle,
        storage: &Storage,
        agent_kind: AgentKind,
        lane: SessionLane,
        cwd: String,
        project_id: Option<i64>,
        permission_mode: Option<String>,
        ponytail_mode: PonytailMode,
        session_proxy: Option<SessionProxyContext>,
        cli_session_id: String,
        model: Option<String>,
        effort: Option<String>,
        account_id: Option<String>,
    ) -> AgentSessionResult<AgentSession> {
        if cli_session_id.trim().is_empty() {
            return Err("the agent resume session ID cannot be empty".to_string());
        }
        self.spawn_internal(
            app,
            storage,
            agent_kind,
            lane,
            cwd,
            project_id,
            permission_mode,
            ponytail_mode,
            session_proxy,
            Some(cli_session_id),
            model,
            effort,
            &ConversationLaunch {
                account_id,
                ..ConversationLaunch::default()
            },
            None,
            None,
        )
    }

    /// Reserves a slot. When all are taken, ends the chat session that is idle
    /// for the longest time: its conversation continues with its next message.
    /// The caller holds `conversation_startup`, so no send can have selected
    /// that session.
    fn reserve_slot(&self, app: Option<&AppHandle>, storage: &Storage) -> AgentSessionResult<()> {
        while let Err(full) = reserve_session_slot(&self.active_sessions) {
            let queued = storage
                .list_held_queues()
                .map_err(|error| error.to_string())?
                .into_iter()
                .map(|(conversation_id, _)| conversation_id)
                .collect::<HashSet<_>>();
            let Some(session) = self.longest_idle_session(&queued) else {
                return Err(full);
            };
            session.park(app);
        }
        Ok(())
    }

    fn longest_idle_session(&self, queued: &HashSet<String>) -> Option<Arc<ManagedAgentSession>> {
        let sessions = self
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .values()
            .cloned()
            .collect::<Vec<_>>();
        sessions
            .into_iter()
            .filter_map(|session| {
                let snapshot = session.snapshot();
                let conversation_id = snapshot.conversation_id.as_deref()?;
                let free = !queued.contains(conversation_id)
                    && !self.is_preparing(conversation_id)
                    && self.ensure_no_active_handoff(conversation_id).is_ok()
                    && session.is_idle_and_resumable(&snapshot);
                free.then_some((snapshot.last_active_at, session))
            })
            .min_by(|(left, _), (right, _)| left.cmp(right))
            .map(|(_, session)| session)
    }

    fn is_preparing(&self, conversation_id: &str) -> bool {
        let mut stops = self
            .conversation_stops
            .lock()
            .expect("conversation stops lock poisoned");
        stops.prune();
        stops.preparing.contains_key(conversation_id)
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_internal(
        &self,
        app: AppHandle,
        storage: &Storage,
        agent_kind: AgentKind,
        lane: SessionLane,
        cwd: String,
        project_id: Option<i64>,
        permission_mode: Option<String>,
        ponytail_mode: PonytailMode,
        session_proxy: Option<SessionProxyContext>,
        resume_cli_session_id: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        launch: &ConversationLaunch,
        verified_account: Option<(crate::wallet::SessionAccount, Option<String>)>,
        chat: Option<&GuiChatStartup<'_>>,
    ) -> AgentSessionResult<AgentSession> {
        self.reserve_slot(Some(&app), storage)?;
        let session_id = new_uuid_v4();
        let mut session_proxy = session_proxy;
        if let Err(error) = prepare_nested_codex_home(agent_kind, &mut session_proxy, &session_id) {
            self.active_sessions.fetch_sub(1, Ordering::SeqCst);
            shutdown_owned_proxy(&session_proxy);
            return Err(error);
        }
        let result = self.spawn_reserved(
            app,
            storage,
            agent_kind,
            lane,
            cwd,
            project_id,
            permission_mode,
            ponytail_mode,
            session_proxy.clone(),
            resume_cli_session_id,
            model,
            effort,
            session_id,
            launch,
            verified_account,
            chat,
        );
        if result.is_err() {
            self.active_sessions.fetch_sub(1, Ordering::SeqCst);
            shutdown_owned_proxy(&session_proxy);
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_reserved(
        &self,
        app: AppHandle,
        storage: &Storage,
        agent_kind: AgentKind,
        lane: SessionLane,
        cwd: String,
        project_id: Option<i64>,
        permission_mode: Option<String>,
        ponytail_mode: PonytailMode,
        session_proxy: Option<SessionProxyContext>,
        resume_cli_session_id: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        session_id: String,
        launch: &ConversationLaunch,
        verified_account: Option<(crate::wallet::SessionAccount, Option<String>)>,
        chat: Option<&GuiChatStartup<'_>>,
    ) -> AgentSessionResult<AgentSession> {
        let cwd_path = PathBuf::from(&cwd);
        if !cwd_path.is_dir() {
            return Err(format!("agent session cwd `{cwd}` is not a directory"));
        }
        let permission_mode = permission_mode
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_PERMISSION_MODE);
        let permission_mode = canonical_permission_mode(permission_mode)?;
        let nested_codex_home = session_proxy
            .as_ref()
            .and_then(|proxy| proxy.nested_codex_home.as_deref());
        let (launch_account, claude_token) = if let Some((account, token)) = verified_account {
            (Some(account), token)
        } else {
            (
                crate::wallet::session_account(
                    agent_kind,
                    lane.kind(),
                    launch.account_id.as_deref(),
                    nested_codex_home,
                )?,
                None,
            )
        };
        let account_id = launch_account
            .as_ref()
            .and_then(|account| account.id.as_deref());
        let account_pinned = launch_account
            .as_ref()
            .is_some_and(|account| account.pinned);
        let restored = match chat {
            Some(chat) => persisted_gui_native_session(
                storage,
                chat,
                agent_kind,
                &lane,
                account_id,
                account_pinned,
                &cwd,
                model.as_deref(),
                permission_mode.as_str(),
                launch.restricts_billing(),
                ponytail_mode,
            )?,
            None => GuiChatResume::None,
        };
        let account_environment = launch_account.as_ref().map(|account| &account.environment);
        let context_reset = matches!(restored, GuiChatResume::UnverifiedPermission)
            || (agent_kind == AgentKind::Claude
                && restored.native_id().is_some_and(|id| {
                    !claude::gui_resume_transcript_exists(account_environment, &cwd_path, id)
                }));
        let restored_id = match restored {
            GuiChatResume::Resume(id) if !context_reset => Some(id),
            _ => None,
        };
        let restart_resume = restored_id.is_some();
        let memory_prefix = MemoryPrefix::at_launch(launch, restart_resume);
        let resume_cli_session_id = resume_cli_session_id.or(restored_id);
        let spawn_started_at = Instant::now();
        let extension_manager = app.state::<extensions::ExtensionManager>().inner().clone();
        let claude_subscription_proxy =
            launch_claude_subscription_proxy(app.try_state::<PreferencesManager>().as_deref());
        let adapter = adapter_for(agent_kind);
        let mut adapter_state = adapter.new_state(
            resume_cli_session_id.is_some(),
            permission_mode,
            spawn_started_at,
            true,
        );
        let adapter_process = adapter.start(
            &LaunchContext {
                cwd: &cwd_path,
                lane: &lane,
                permission_mode,
                resume_cli_session_id: resume_cli_session_id.as_deref(),
                proxy_port: session_proxy.as_ref().and_then(|proxy| proxy.port),
                project: &session_id,
                savings_database_path: storage.database_path(),
                model: model.as_deref(),
                effort: effort.as_deref(),
                nested_codex_home,
                ponytail_mode,
                extension_manager: &extension_manager,
                account_environment,
                restart_resume,
                require_codex_subscription: launch.requires_codex_subscription(agent_kind),
                subscription_only: launch.restricts_billing(),
                verified_claude_token: claude_token.as_deref(),
                automatic_continuation: launch.fresh_session && launch.restricts_billing(),
                claude_subscription_proxy,
            },
            &mut adapter_state,
        )?;
        let AdapterProcess {
            mut child,
            stdin,
            stdout,
            stderr,
            pid,
        } = adapter_process;

        let now = Utc::now().to_rfc3339();
        let lane_kind = lane.kind();
        let rtk_source_path = exec::rtk_session_database_path(&session_id);
        let crux_source_path = exec::crux_session_ledger_path(&session_id);
        let proxy_source = session_proxy
            .as_ref()
            .is_some_and(SessionProxyContext::routed)
            && lane.uses_proxy(agent_kind, false);
        let rtk_instruction = adapter.uses_rtk_instruction();
        let (default_title, title_guard) = self
            .reserve_title(&app, storage, agent_kind)
            .inspect_err(|_| {
                if let Some(child) = child.as_mut() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            })?;
        let session = AgentSession {
            id: session_id.clone(),
            agent_kind,
            lane_kind,
            mode: SessionMode::Gui,
            ponytail_mode: Some(ponytail_mode),
            project_id,
            conversation_id: chat.map(|chat| chat.id.to_string()),
            conversation_title: chat.map(|chat| chat.title.to_string()),
            default_title,
            generated_title: None,
            ai_vault_title: None,
            custom_title: None,
            generation: 0,
            model: model.clone(),
            cwd,
            pid,
            status: "starting".to_string(),
            // A restricted resume is not verified until the adapter reports init.
            cli_session_id: if launch.restricts_billing() || restart_resume {
                None
            } else {
                resume_cli_session_id
            },
            account_id: launch_account
                .as_ref()
                .and_then(|account| account.id.clone()),
            pinned_account_id: None,
            created_at: now.clone(),
            last_active_at: now,
            exit_code: None,
            terminal_limit_refusal: None,
            acp_modes: None,
            savings_sources: SavingsSources::from_paths(
                &rtk_source_path,
                &crux_source_path,
                proxy_source,
                rtk_instruction,
            ),
        };
        let (savings_meter, nested_codex_home) = match session_proxy {
            Some(proxy) => (proxy.savings_meter(&session_id), proxy.nested_codex_home),
            None => (None, None),
        };
        let managed = Arc::new(ManagedAgentSession {
            terminal_limit: Mutex::new(None),
            codex_limit_resume: std::sync::OnceLock::new(),
            restricted_billing: launch.restricts_billing(),
            claude_token_fingerprint: claude_token.as_deref().map(claude_token_fingerprint),
            stopped_turn: Mutex::new(None),
            claude_restart_resume: Mutex::new(ClaudeRestartResume::at_launch(
                agent_kind,
                restart_resume,
            )),
            record: Mutex::new(session),
            adapter,
            adapter_state: Mutex::new(adapter_state),
            lane,
            credentials_rehydrated: false,
            account_pinned: launch_account
                .as_ref()
                .is_some_and(|account| account.pinned),
            codex_launch_home: launch_account
                .as_ref()
                .and_then(crate::wallet::SessionAccount::codex_home),
            permission_mode: permission_mode.to_string(),
            saved_permission_mode: permission_mode.to_string(),
            writer: Mutex::new(stdin.map(ProtocolWriter::spawn)),
            process: Mutex::new(child),
            stderr_output: Arc::new(Mutex::new(StderrTail::new(AGENT_STDERR_TAIL_BYTES))),
            closing: AtomicBool::new(false),
            parked: AtomicBool::new(false),
            finishing: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            process_waiter_spawned: AtomicBool::new(false),
            active_sessions: self.active_sessions.clone(),
            turn_index: AtomicUsize::new(0),
            savings_meter,
            terminal_savings: Some(Mutex::new(TerminalSavingsState::default())),
            rtk_session_db: Some(rtk_source_path.clone()),
            crux_session_ledger: Some(crux_source_path.clone()),
            rtk_source_path,
            crux_source_path,
            proxy_source,
            rtk_instruction,
            memory_generation_effort: effort.unwrap_or_else(|| chat::DEFAULT_EFFORT.to_string()),
            memory_prefix: MemoryPrefixFlags::new(memory_prefix),
            conversation_turn: Mutex::new(None),
            handoff_stop_won: AtomicBool::new(false),
            handoff_native_id: Mutex::new(if chat.is_some_and(|chat| chat.handoff) {
                HandoffNativeId::Pending(None)
            } else {
                HandoffNativeId::NotPending
            }),
            nested_codex_usage_before: Mutex::new(None),
            nested_codex_home,
            usage_meter: Mutex::new(usage_meter::SessionUsageMeter::new(
                agent_kind.storage_name(),
            )),
            pending_usage_window: Mutex::new(None),
            #[cfg(test)]
            before_turn_encode: None,
        });

        if let Err(error) = managed.persist_with_storage_and_savings_paths(storage) {
            stop_managed_child(&managed);
            return Err(error);
        }
        managed.set_status(if adapter.is_per_turn() {
            "waiting_input"
        } else {
            "running"
        });
        if let Err(error) = managed.persist_with_storage(storage) {
            managed.set_status("failed");
            let _ = managed.persist_with_storage(storage);
            stop_managed_child(&managed);
            return Err(error);
        }

        let id = managed.snapshot().id;
        self.sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .insert(id, managed.clone());
        drop(title_guard);
        spawn_interval_savings_poller(app.clone(), managed.clone());
        let stderr_reader =
            stderr.map(|stderr| spawn_stderr_reader(managed.stderr_output.clone(), stderr));
        if let Some(chat) = chat.filter(|_| context_reset) {
            emit_native_context_reset(&app, chat.id);
        }
        if let Some(stdout) = stdout {
            let stdout_reader = spawn_stdout_reader(app.clone(), managed.clone(), stdout);
            spawn_process_waiter(app.clone(), managed.clone(), stdout_reader, stderr_reader);
        }
        if managed
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .has_init_timeout()
        {
            spawn_codex_init_timeout(app, managed.clone());
        }
        Ok(managed.snapshot())
    }

    #[allow(clippy::too_many_arguments)]
    fn register_reserved_external(
        &self,
        app: AppHandle,
        storage: &Storage,
        id: String,
        agent_kind: AgentKind,
        lane: SessionLane,
        mode: SessionMode,
        ponytail_mode: PonytailMode,
        claude_subscription_proxy: bool,
        cwd: String,
        project_id: Option<i64>,
        pid: u32,
        permission_mode: String,
        saved_permission_mode: String,
        session_proxy: Option<SessionProxyContext>,
        previous_session_id: Option<&str>,
        launch_account: Option<&crate::wallet::SessionAccount>,
        subscription_only: bool,
        conversation: &ConversationTag,
        cli_session_id: Option<&str>,
        spawned_at: SystemTime,
    ) -> AgentSessionResult<AgentSession> {
        let lane_kind = lane.kind();
        let rtk_source_path = exec::rtk_session_database_path(&id);
        let crux_source_path = exec::crux_session_ledger_path(&id);
        let adapter = adapter_for(agent_kind);
        let adapter_state = adapter.new_state(
            false,
            canonical_permission_mode(&permission_mode)?,
            Instant::now(),
            false,
        );
        let proxy_source = session_proxy
            .as_ref()
            .is_some_and(SessionProxyContext::routed)
            && lane.uses_proxy(agent_kind, claude_subscription_proxy);
        let rtk_instruction = adapter.uses_rtk_instruction();
        let (savings_meter, nested_codex_home) = match session_proxy {
            Some(proxy) => (proxy.savings_meter(&id), proxy.nested_codex_home),
            None => (None, None),
        };
        let pinned_account_id = launch_account
            .filter(|account| {
                account.pinned
                    && mode == SessionMode::TerminalEmbedded
                    && agent_kind == AgentKind::Claude
                    && lane_kind == SessionLaneKind::ClaudeSubscription
            })
            .and_then(|account| account.id.clone());
        let (default_title, title_guard) = self.reserve_title(&app, storage, agent_kind)?;
        let managed = Arc::new(ManagedAgentSession {
            terminal_limit: Mutex::new(None),
            codex_limit_resume: std::sync::OnceLock::new(),
            record: Mutex::new(external_session_record(ExternalSessionRecordInput {
                id: id.clone(),
                agent_kind,
                lane_kind,
                mode,
                ponytail_mode,
                project_id,
                cwd,
                pid,
                default_title,
                pinned_account_id: pinned_account_id.clone(),
                account_id: launch_account.and_then(|account| account.id.clone()),
                conversation,
                cli_session_id,
                savings_sources: SavingsSources::from_paths(
                    &rtk_source_path,
                    &crux_source_path,
                    proxy_source,
                    rtk_instruction,
                ),
                spawned_at,
            })),
            adapter,
            adapter_state: Mutex::new(adapter_state),
            lane,
            credentials_rehydrated: false,
            account_pinned: launch_account.is_some_and(|account| account.pinned),
            restricted_billing: false,
            claude_token_fingerprint: None,
            stopped_turn: Mutex::new(None),
            claude_restart_resume: Mutex::default(),
            codex_launch_home: launch_account.and_then(crate::wallet::SessionAccount::codex_home),
            permission_mode,
            saved_permission_mode,
            writer: Mutex::new(None),
            process: Mutex::new(None),
            stderr_output: Arc::new(Mutex::new(StderrTail::new(AGENT_STDERR_TAIL_BYTES))),
            closing: AtomicBool::new(false),
            parked: AtomicBool::new(false),
            finishing: AtomicBool::new(false),
            finished: AtomicBool::new(false),
            process_waiter_spawned: AtomicBool::new(false),
            active_sessions: self.active_sessions.clone(),
            turn_index: AtomicUsize::new(0),
            savings_meter,
            terminal_savings: Some(Mutex::new(TerminalSavingsState::default())),
            rtk_session_db: Some(rtk_source_path.clone()),
            crux_session_ledger: Some(crux_source_path.clone()),
            rtk_source_path,
            crux_source_path,
            proxy_source,
            rtk_instruction,
            memory_generation_effort: chat::DEFAULT_EFFORT.to_string(),
            memory_prefix: MemoryPrefixFlags::new(MemoryPrefix::FIRST_PROMPT),
            conversation_turn: Mutex::new(None),
            handoff_stop_won: AtomicBool::new(false),
            handoff_native_id: Mutex::default(),
            nested_codex_usage_before: Mutex::new(None),
            nested_codex_home,
            usage_meter: Mutex::new(usage_meter::SessionUsageMeter::new(
                agent_kind.storage_name(),
            )),
            pending_usage_window: Mutex::new(None),
            #[cfg(test)]
            before_turn_encode: None,
        });
        let next_turn_index = if let Some(account_id) = pinned_account_id {
            let snapshot = managed.snapshot();
            let pin = TerminalClaudePin {
                account_id,
                permission_mode: managed.saved_permission_mode.clone(),
                subscription_only,
            };
            let index = storage
                .upsert_agent_session_launch(
                    &session_record(&snapshot),
                    snapshot.account_id.as_deref(),
                    None,
                    Some(&pin),
                    previous_session_id,
                )
                .map_err(|_| PINNED_CLAUDE_UNSAFE.to_string())?;
            if let Err(error) = managed.persist_savings_paths(storage, snapshot) {
                eprintln!("failed to save savings paths of agent session `{id}`: {error}");
            }
            index
        } else {
            managed.persist_with_storage_and_savings_paths(storage)?;
            // Registration keeps the session private until migration sets the
            // counter. The poller starts only after this ordering completes.
            match previous_session_id.filter(|previous| *previous != id.as_str()) {
                Some(previous) => match storage.migrate_agent_session_turns(previous, &id) {
                    Ok(next_turn_index) => next_turn_index,
                    Err(error) => {
                        managed.set_status("failed");
                        let _ = managed.persist_with_storage(storage);
                        return Err(format!(
                            "failed to migrate resumed session savings: {error}"
                        ));
                    }
                },
                None => 0,
            }
        };
        managed.turn_index.store(next_turn_index, Ordering::SeqCst);
        self.sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .insert(id, managed.clone());
        drop(title_guard);
        spawn_interval_savings_poller(app, managed.clone());
        Ok(managed.snapshot())
    }

    /// GUI sessions with a turn in progress. Their CLI is a child of the app,
    /// so an app restart stops the turn. An idle session can restart. A turn
    /// that waits for a permission answer is still in progress, although
    /// its status is `waiting_input`.
    pub fn busy_gui_session_count(&self) -> usize {
        let sessions = self
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .values()
            .cloned()
            .collect::<Vec<_>>();
        sessions
            .iter()
            .filter(|session| {
                let snapshot = session.snapshot();
                snapshot.mode == SessionMode::Gui
                    && (matches!(snapshot.status.as_str(), "starting" | "running")
                        || (agent_session_is_live(&snapshot.status)
                            && !session
                                .adapter_state
                                .lock()
                                .expect("agent adapter state lock poisoned")
                                .pending_permissions_empty())
                        || session
                            .conversation_turn
                            .lock()
                            .expect("conversation turn lock poisoned")
                            .is_some())
            })
            .count()
    }

    pub async fn send_user_message(
        &self,
        app: &AppHandle,
        id: &str,
        text: &str,
    ) -> AgentSessionResult<()> {
        self.get(id)?.send_user_message(Some(app), text).await
    }

    pub fn respond_permission(
        &self,
        app: &AppHandle,
        id: &str,
        request_id: &str,
        approve: bool,
    ) -> AgentSessionResult<()> {
        self.get(id)?.respond_permission(app, request_id, approve)
    }

    /// Asks the ACP agent of a session to switch to one of its modes. The
    /// receiver gets the answer of the agent.
    pub fn acp_set_mode(&self, id: &str, mode: &str) -> AgentSessionResult<acp::ModeReply> {
        let session = self.get(id)?;
        let state = || {
            session
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned")
        };
        let (request, line, reply) = match &mut *state() {
            AdapterState::Acp(state) => state.set_mode(mode)?,
            _ => return Err("only ACP agents have modes".into()),
        };
        if let Err(error) = session.write_protocol_line(&line) {
            if let AdapterState::Acp(state) = &mut *state() {
                state.forget_mode_request(request);
            }
            return Err(error);
        }
        Ok(reply)
    }

    pub fn kill(
        &self,
        app: &AppHandle,
        terminals: &TerminalManager,
        id: &str,
    ) -> AgentSessionResult<AgentSession> {
        let session = self.get(id)?;
        let snapshot = session.snapshot();
        match snapshot.mode {
            SessionMode::Gui => session.kill(app),
            SessionMode::TerminalEmbedded => {
                let was_live = agent_session_is_live(&snapshot.status);
                if was_live {
                    session.closing.store(true, Ordering::SeqCst);
                }
                if let Err(error) = terminals.close_session(id) {
                    if terminal_session_is_missing(&error, id) {
                        // The terminal lifecycle already disappeared. Finish
                        // the agent record so stale-pane close is idempotent.
                        if was_live {
                            session.finish(app, None, false);
                        }
                    } else {
                        if was_live {
                            session.closing.store(false, Ordering::SeqCst);
                        }
                        return Err(error);
                    }
                }
                Ok(session.snapshot())
            }
            SessionMode::TerminalGhostty => Err(
                "Ghostty sessions cannot be killed from Halv; close the Ghostty window".to_string(),
            ),
        }
    }

    pub fn shutdown(&self) {
        let sessions = self
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for session in sessions {
            session.closing.store(true, Ordering::SeqCst);
            session.kill_acp_terminals();
            if let Some(child) = session
                .process
                .lock()
                .expect("agent session process lock poisoned")
                .as_mut()
            {
                let _ = child.kill();
            }
        }
    }
}

fn agent_session_is_live(status: &str) -> bool {
    matches!(status, "starting" | "running" | "waiting_input")
}

fn terminal_session_is_missing(error: &str, id: &str) -> bool {
    error == format!("terminal session `{id}` was not found")
}

fn spawn_interval_savings_poller(app: AppHandle, session: Arc<ManagedAgentSession>) {
    let samples_sources =
        session.terminal_savings.is_some() && session.snapshot().mode != SessionMode::Gui;
    thread::spawn(move || loop {
        session.refresh_savings_sources(&app);
        if session.finished.load(Ordering::SeqCst) {
            break;
        }
        // GUI turn settlement consumes session source deltas. The interval
        // poller only reports source deltas for terminal sessions.
        if samples_sources {
            session.sample_terminal_savings(&app, false);
        }
        thread::sleep(TERMINAL_SAVINGS_POLL_INTERVAL);
    });
}

fn terminal_crux_tokens_saved_at(ledger_path: &Path) -> Option<u64> {
    let reported_tokens = exec::crux_tokens_saved_at(ledger_path)?;
    if !ledger_path.is_file() {
        return Some(reported_tokens);
    }
    let contents = std::fs::read_to_string(ledger_path).ok()?;
    Some(contents.lines().fold(0u64, |total, line| {
        let tokens = serde_json::from_str::<serde_json::Value>(line)
            .ok()
            .map(|entry| {
                let raw_tokens = entry
                    .get("saved_tokens")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or_default();
                entry
                    .get("tool")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|tool| {
                        extensions::crux_savings_estimate(extensions::TERMINAL_CRUX_ID, tool)
                    })
                    .unwrap_or(raw_tokens)
            })
            .unwrap_or_default();
        total.saturating_add(tokens)
    }))
}

fn apply_project_savings_sample(previous: &mut u64, current: u64, record: impl FnOnce(u64)) {
    if let Some(growth) = current.checked_sub(*previous).filter(|growth| *growth > 0) {
        record(growth);
    }
    *previous = current;
}

/// One sample per poll that saw activity: savings growth records its delta,
/// and a message that saved nothing still records a zero point, so every
/// message lands on the meter sparkline.
fn proxy_savings_sample(
    previous_requests: &mut u64,
    requests: u64,
    previous_tokens: &mut u64,
    tokens: u64,
) -> Option<(u64, bool)> {
    let request_growth = requests > *previous_requests;
    let savings_growth = tokens
        .checked_sub(*previous_tokens)
        .filter(|growth| *growth > 0);
    *previous_requests = requests;
    *previous_tokens = tokens;
    match (savings_growth, request_growth) {
        (Some(growth), boundary) => Some((growth, boundary)),
        (None, true) => Some((0, true)),
        (None, false) => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn persist_agent_turn(
    storage: &Storage,
    session_id: &str,
    agent_kind: AgentKind,
    model: Option<&str>,
    mode: SessionMode,
    ponytail_mode: Option<PonytailMode>,
    turn_index: usize,
    usage: &TurnUsage,
    savings: Option<MeasuredSavings>,
    crux_tokens_saved: u64,
    has_message_snapshot: bool,
    created_at: &str,
    price_context: &TurnPriceContext,
) -> AgentSessionResult<f64> {
    let savings_tokens = savings.map(|savings| savings.tokens_saved);
    let price_model = price_context.observed_model.as_deref().or(model);
    let priced = savings.map(|savings| {
        price_turn_savings(
            agent_kind,
            mode,
            price_model,
            usage,
            price_context,
            savings,
            crux_tokens_saved,
        )
    });
    let savings_usd = priced.as_ref().map(|priced| priced.usd);
    let pricing_source = priced.as_ref().map(|priced| priced.source);
    let dollars = TurnDollars {
        model: price_model,
        usd_method: priced.as_ref().map(|priced| priced.method),
        price_version: priced.as_ref().map(|priced| priced.price_version.as_str()),
        prompt_rate_usd_per_m: priced.as_ref().and_then(|priced| priced.prompt_rate),
        source_kind: priced.as_ref().and_then(|priced| priced.source_kind),
        cache_write_1h_tokens: u64_to_i64(price_context.cache_write_1h_tokens),
    };
    let row_id = storage
        .insert_priced_agent_session_turn(
            &AgentSessionTurnRecord {
                session_id,
                turn_index: usize_to_i64(turn_index),
                input_tokens: u64_to_i64(usage.input_tokens),
                output_tokens: u64_to_i64(usage.output_tokens),
                cache_read_tokens: u64_to_i64(usage.cache_read_tokens),
                cache_creation_tokens: u64_to_i64(usage.cache_creation_tokens),
                cost_usd: usage.total_cost_usd,
                savings_tokens: savings_tokens.map(u64_to_i64),
                savings_usd,
                pricing_source: pricing_source.map(PricingSource::as_str),
                crux_tokens_saved: u64_to_i64(crux_tokens_saved),
                savings_source: savings_tokens.map(|_| "measured"),
                has_message_snapshot,
                ponytail_mode,
                created_at,
            },
            Some(&dollars),
        )
        .map_err(|error| error.to_string())?;
    if let Some((event_id, tokens_saved)) = agent_turn_savings_event(
        mode,
        has_message_snapshot,
        session_id,
        row_id,
        savings_tokens,
    ) {
        let enqueued = match priced.as_ref() {
            Some(priced) => storage.enqueue_priced_savings_report(
                &event_id,
                tokens_saved,
                &ReportDollars {
                    kind: "context".to_string(),
                    net_usd: priced.usd,
                    method: priced.method.to_string(),
                    price_version: priced.price_version.clone(),
                },
            ),
            None => storage.enqueue_savings_report(
                &event_id,
                tokens_saved,
                savings_usd.unwrap_or_default(),
            ),
        };
        if let Err(error) = enqueued {
            eprintln!("failed to enqueue agent turn savings report: {error}");
        }
    }
    Ok(savings_usd.unwrap_or_default())
}

/// Prices one measured saving with the methods of ADR 0015. Headroom's own
/// dollar figure prices every token at the list input rate, so Halv no
/// longer uses it.
fn price_turn_savings(
    agent_kind: AgentKind,
    mode: SessionMode,
    model: Option<&str>,
    usage: &TurnUsage,
    price_context: &TurnPriceContext,
    savings: MeasuredSavings,
    crux_tokens_saved: u64,
) -> PricedSavings {
    let kind = agent_kind.storage_name();
    // A terminal turn row carries only Headroom's cache reads, so only a
    // GUI turn has the usage of a real request.
    let turn_rate = (mode == SessionMode::Gui)
        .then(|| {
            dollars::usage_prompt_rate(Some(kind), model, &turn_token_usage(agent_kind, usage))
        })
        .flatten();
    let once = savings.once_tokens.min(savings.tokens_saved);
    let crux = crux_tokens_saved.min(once);
    dollars::price_savings(
        &PromptRates {
            agent_kind: Some(kind),
            model,
            window_rate: price_context.window_rate.or(turn_rate),
            running_rate: price_context.running_rate,
        },
        SavedTokens {
            context: savings.tokens_saved - once,
            rtk: once - crux,
            crux,
        },
    )
}

/// The token classes of a turn usage record. Codex counts cached tokens
/// inside `input_tokens`.
fn turn_token_usage(agent_kind: AgentKind, usage: &TurnUsage) -> pricing::TokenUsage {
    let input = if agent_kind == AgentKind::Codex {
        usage.input_tokens.saturating_sub(
            usage
                .cache_read_tokens
                .saturating_add(usage.cache_creation_tokens),
        )
    } else {
        usage.input_tokens
    };
    pricing::TokenUsage {
        input,
        cache_write_5m: usage.cache_creation_tokens,
        cache_write_1h: 0,
        cache_read: usage.cache_read_tokens,
        output: usage.output_tokens,
    }
}

fn measured_savings_without_crux(
    savings: MeasuredSavings,
    crux_tokens_saved: u64,
) -> MeasuredSavings {
    MeasuredSavings {
        tokens_saved: savings.tokens_saved.saturating_sub(crux_tokens_saved),
        savings_usd: savings.savings_usd,
        once_tokens: savings.once_tokens.saturating_sub(crux_tokens_saved),
    }
}

fn agent_turn_savings_event(
    mode: SessionMode,
    has_message_snapshot: bool,
    session_id: &str,
    row_id: i64,
    savings_tokens: Option<u64>,
) -> Option<(String, i64)> {
    if mode == SessionMode::Gui && has_message_snapshot {
        return None;
    }
    let tokens_saved = savings_tokens
        .map(u64_to_i64)
        .filter(|tokens| *tokens > 0)?;
    Some((format!("agent-turn:{session_id}:{row_id}"), tokens_saved))
}

fn reserve_session_slot(active_sessions: &AtomicUsize) -> AgentSessionResult<()> {
    let mut active = active_sessions.load(Ordering::SeqCst);
    loop {
        if active >= MAX_AGENT_SESSIONS {
            return Err(AGENT_SLOTS_FULL.to_string());
        }
        // Keep the declared MSRV without using the deprecated fetch_update API.
        match active_sessions.compare_exchange_weak(
            active,
            active + 1,
            Ordering::SeqCst,
            Ordering::SeqCst,
        ) {
            Ok(_) => return Ok(()),
            Err(current) => active = current,
        }
    }
}

fn normalize_title(title: Option<String>) -> Option<String> {
    title.and_then(|title| {
        let title = title.trim();
        (!title.is_empty()).then(|| title.to_string())
    })
}

fn next_session_generation(generation: u64) -> u64 {
    generation.saturating_add(1)
}

fn normalize_ai_vault_title(title: AiVaultSessionTitle) -> Option<AiVaultSessionTitle> {
    let session_id = title.session_id.trim();
    let title_text = normalize_title(Some(title.title))?;
    (!session_id.is_empty()).then(|| AiVaultSessionTitle {
        session_id: session_id.to_string(),
        title: title_text,
    })
}

fn generated_title_from_prompt(prompt: &str) -> Option<String> {
    let first_line = prompt.lines().find(|line| !line.trim().is_empty())?;
    let compact = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return None;
    }
    let mut title = compact.chars().take(56).collect::<String>();
    if compact.chars().count() > 56 {
        title.push('…');
    }
    Some(title)
}

fn persist_snapshot(storage: &Storage, session: &AgentSession) -> AgentSessionResult<()> {
    persist_snapshot_with_chat_launch(storage, session, None)
}

fn persist_snapshot_with_chat_launch(
    storage: &Storage,
    session: &AgentSession,
    chat_launch: Option<(&str, &str)>,
) -> AgentSessionResult<()> {
    let account_id = session.account_id.as_deref();
    let record = session_record(session);
    let result = if chat_launch.is_some() {
        storage.upsert_agent_session_with_chat_launch(&record, account_id, chat_launch)
    } else if account_id.is_some() {
        storage.upsert_agent_session_with_account(&record, account_id)
    } else {
        storage.upsert_agent_session(&record)
    };
    result.map_err(|error| error.to_string())
}

fn session_record(session: &AgentSession) -> AgentSessionRecord<'_> {
    AgentSessionRecord {
        id: &session.id,
        agent_kind: session.agent_kind.storage_name(),
        lane: session.lane_kind.storage_name(),
        mode: session.mode.storage_name(),
        ponytail_mode: session.ponytail_mode,
        project_id: session.project_id,
        conversation_id: session.conversation_id.as_deref(),
        cwd: &session.cwd,
        cli_session_id: session.cli_session_id.as_deref(),
        custom_title: session.custom_title.as_deref(),
        default_title: &session.default_title,
        generated_title: session.generated_title.as_deref(),
        ai_vault_title: session
            .ai_vault_title
            .as_ref()
            .map(|title| title.title.as_str()),
        ai_vault_session_id: session
            .ai_vault_title
            .as_ref()
            .map(|title| title.session_id.as_str()),
        generation: session.generation,
        status: &session.status,
        created_at: &session.created_at,
        last_active_at: &session.last_active_at,
        exit_code: session.exit_code,
    }
}

fn spawn_stderr_reader(
    output: Arc<Mutex<StderrTail>>,
    stderr: ChildStderr,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let line = match line {
                Ok(line) => line,
                Err(error) => format!("failed to read agent error output: {error}"),
            };
            output
                .lock()
                .expect("agent stderr lock poisoned")
                .push_line(&line);
        }
    })
}

// Stamped with the time the process was requested, not the time it was
// registered: a CLI that writes its transcript at startup would otherwise
// predate the stamp and never be discovered. Truncated to milliseconds
// because transcript start times carry no finer precision.
fn spawn_stamp(spawned_at: SystemTime) -> String {
    chrono::DateTime::<Utc>::from(spawned_at).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

struct ExternalSessionRecordInput<'a> {
    id: String,
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
    mode: SessionMode,
    ponytail_mode: PonytailMode,
    project_id: Option<i64>,
    cwd: String,
    pid: u32,
    default_title: String,
    pinned_account_id: Option<String>,
    account_id: Option<String>,
    conversation: &'a ConversationTag,
    cli_session_id: Option<&'a str>,
    savings_sources: SavingsSources,
    spawned_at: SystemTime,
}

fn external_session_record(input: ExternalSessionRecordInput<'_>) -> AgentSession {
    let stamp = spawn_stamp(input.spawned_at);
    let pinned = input.pinned_account_id.as_ref();
    AgentSession {
        id: input.id,
        agent_kind: input.agent_kind,
        lane_kind: input.lane_kind,
        mode: input.mode,
        ponytail_mode: Some(input.ponytail_mode),
        project_id: input.project_id,
        conversation_id: pinned.and(input.conversation.id.clone()),
        conversation_title: pinned.and(input.conversation.title.clone()),
        default_title: input.default_title,
        generated_title: None,
        ai_vault_title: None,
        custom_title: None,
        generation: 0,
        model: None,
        cwd: input.cwd,
        pid: input.pid,
        status: "running".to_string(),
        cli_session_id: pinned.and(input.cli_session_id.map(str::to_owned)),
        account_id: input.account_id,
        pinned_account_id: input.pinned_account_id.clone(),
        created_at: stamp.clone(),
        last_active_at: stamp,
        exit_code: None,
        terminal_limit_refusal: None,
        acp_modes: None,
        savings_sources: input.savings_sources,
    }
}

fn spawn_codex_init_timeout(app: AppHandle, session: Arc<ManagedAgentSession>) {
    let started_at = session
        .adapter_state
        .lock()
        .expect("agent adapter state lock poisoned")
        .init_started_at()
        .expect("initialization timeout requires adapter initialization state");
    thread::spawn(move || {
        let remaining = CODEX_INIT_TIMEOUT.saturating_sub(started_at.elapsed());
        if !remaining.is_zero() {
            thread::sleep(remaining);
        }
        let timeout = session
            .adapter_state
            .lock()
            .expect("agent adapter state lock poisoned")
            .init_timeout(Instant::now());
        let Some(timeout) = timeout else {
            return;
        };
        let stderr_tail = session
            .stderr_output
            .lock()
            .expect("agent stderr lock poisoned")
            .snapshot();
        let message = if session.adapter.kind() == AgentKind::Acp {
            format!("ACP agent did not initialize within 30 seconds. {stderr_tail}")
        } else {
            codex_init_timeout_message(&timeout, &stderr_tail)
        };
        session.fail_codex_initialization(&app, message);
    });
}

fn spawn_stdout_reader(
    app: AppHandle,
    session: Arc<ManagedAgentSession>,
    stdout: ChildStdout,
) -> thread::JoinHandle<()> {
    if session.adapter.kind() == AgentKind::Acp {
        spawn_acp_terminal_dispatcher(&app, &session);
    }
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(line) => {
                    let parsed = session.adapter.parse_line(
                        &mut session
                            .adapter_state
                            .lock()
                            .expect("agent adapter state lock poisoned"),
                        &line,
                    );
                    if session.adapter.kind() == AgentKind::Acp {
                        let failure = match &*session.adapter_state.lock().unwrap() {
                            AdapterState::Acp(state) => state.failure.clone(),
                            _ => None,
                        };
                        if let Some(message) = failure {
                            session.fail_codex_initialization(&app, message);
                            break;
                        }
                    }
                    dispatch_parsed_turn(
                        parsed,
                        |request, event| session.register_pending_permission(&app, request, event),
                        |event| session.handle_event(&app, event),
                        |response| {
                            if let Err(error) = session.write_protocol_line(&response) {
                                session.handle_event(
                                    &app,
                                    AgentEvent::ProtocolError { message: error },
                                );
                            }
                        },
                    );
                }
                Err(error) => {
                    session.handle_event(
                        &app,
                        AgentEvent::ProtocolError {
                            message: format!("failed to read agent protocol output: {error}"),
                        },
                    );
                    break;
                }
            }
        }
    })
}

/// Writes the late terminal/wait_for_exit replies of an ACP session and
/// emits the events of its command cards, in the order the terminals sent them.
fn spawn_acp_terminal_dispatcher(app: &AppHandle, session: &Arc<ManagedAgentSession>) {
    let terminals = match &*session
        .adapter_state
        .lock()
        .expect("agent adapter state lock poisoned")
    {
        AdapterState::Acp(state) => state.terminals.clone(),
        _ => return,
    };
    let (sink, late) = mpsc::channel();
    terminals.set_sink(sink);
    let app = app.clone();
    let session = Arc::downgrade(session);
    thread::spawn(move || {
        for late in late {
            let Some(session) = session.upgrade() else {
                break;
            };
            match late {
                acp::terminal::Late::Reply(line) => {
                    if let Err(message) = session.write_protocol_line(&line) {
                        if !session.closing.load(Ordering::SeqCst) {
                            session.handle_event(&app, AgentEvent::ProtocolError { message });
                        }
                    }
                }
                acp::terminal::Late::Event(event) => session.handle_event(&app, event),
            }
        }
    });
}

fn dispatch_parsed_turn(
    parsed: ParsedTurn,
    mut pending: impl FnMut(adapter::PendingPermission, AgentEvent),
    mut event: impl FnMut(AgentEvent),
    mut response: impl FnMut(String),
) {
    let mut pending_permissions = parsed.pending_permissions;
    for parsed_event in parsed.events {
        let pending_index = match &parsed_event {
            AgentEvent::PermissionRequest { request_id, .. } => pending_permissions
                .iter()
                .position(|request| request.request_id == *request_id),
            _ => None,
        };
        if let Some(index) = pending_index {
            pending(pending_permissions.remove(index), parsed_event);
        } else {
            event(parsed_event);
        }
    }
    debug_assert!(pending_permissions.is_empty());
    for encoded_response in parsed.responses {
        response(encoded_response);
    }
}

fn spawn_process_waiter(
    app: AppHandle,
    session: Arc<ManagedAgentSession>,
    stdout_reader: thread::JoinHandle<()>,
    mut stderr_reader: Option<thread::JoinHandle<()>>,
) {
    // The waiter thread owns the child reap from this point.
    session.process_waiter_spawned.store(true, Ordering::SeqCst);
    thread::spawn(move || loop {
        let result = {
            let mut process = session
                .process
                .lock()
                .expect("agent session process lock poisoned");
            let Some(child) = process.as_mut() else {
                return;
            };
            child.try_wait()
        };
        match result {
            Ok(Some(status)) => {
                if session.adapter.kind() == AgentKind::Acp {
                    // Drain the last response before reporting exit. A descendant may hold a pipe open.
                    let deadline = Instant::now() + Duration::from_millis(500);
                    while (!stdout_reader.is_finished()
                        || stderr_reader.as_ref().is_some_and(|r| !r.is_finished()))
                        && Instant::now() < deadline
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    if !session.closing.load(Ordering::SeqCst) {
                        let tail = session.stderr_output.lock().unwrap().snapshot();
                        let event = {
                            let mut state = session.adapter_state.lock().unwrap();
                            acp::exit_event(&mut state, status.code(), &tail)
                        };
                        if let Some(event) = event {
                            session.handle_event(&app, event);
                        }
                    }
                } else if let Some(reader) = stderr_reader.take() {
                    let _ = reader.join();
                }
                if session.adapter.kind() != AgentKind::Acp
                    && !status.success()
                    && !session.closing.load(Ordering::SeqCst)
                {
                    let message = session
                        .stderr_output
                        .lock()
                        .expect("agent stderr lock poisoned")
                        .snapshot();
                    let message = message.trim();
                    if !message.is_empty() {
                        session.handle_event(
                            &app,
                            AgentEvent::ProtocolError {
                                message: message.to_string(),
                            },
                        );
                    }
                }
                session.finish(&app, status.code(), false);
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(error) => {
                session.handle_event(
                    &app,
                    AgentEvent::ProtocolError {
                        message: format!("failed to wait for agent process: {error}"),
                    },
                );
                session.finish(&app, None, true);
                break;
            }
        }
    });
}

fn spawn_kimi_process_waiter(
    app: AppHandle,
    session: Arc<ManagedAgentSession>,
    mut stderr_reader: Option<thread::JoinHandle<()>>,
) {
    // The waiter thread owns the child reap from this point.
    session.process_waiter_spawned.store(true, Ordering::SeqCst);
    thread::spawn(move || loop {
        let result = {
            let mut process = session
                .process
                .lock()
                .expect("agent session process lock poisoned");
            let Some(child) = process.as_mut() else {
                return;
            };
            child.try_wait()
        };
        match result {
            Ok(Some(status)) => {
                if let Some(reader) = stderr_reader.take() {
                    let _ = reader.join();
                }
                session
                    .process
                    .lock()
                    .expect("agent session process lock poisoned")
                    .take();
                if session.closing.load(Ordering::SeqCst) || !status.success() {
                    if !status.success() && !session.closing.load(Ordering::SeqCst) {
                        let message = session
                            .stderr_output
                            .lock()
                            .expect("agent stderr lock poisoned")
                            .snapshot();
                        let message = message.trim();
                        if !message.is_empty() {
                            session.handle_event(
                                &app,
                                AgentEvent::ProtocolError {
                                    message: message.to_string(),
                                },
                            );
                        }
                    }
                    session.finish(&app, status.code(), false);
                } else {
                    session.set_status("waiting_input");
                    session.persist(&app);
                }
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(error) => {
                session.handle_event(
                    &app,
                    AgentEvent::ProtocolError {
                        message: format!("failed to wait for Kimi process: {error}"),
                    },
                );
                session.finish(&app, None, true);
                break;
            }
        }
    });
}

fn stop_unmanaged_child(child: &mut adapter::AdapterChild) {
    let _ = child.kill();
    let _ = child.wait();
}

fn stop_managed_child(session: &ManagedAgentSession) {
    session.kill_acp_terminals();
    session
        .writer
        .lock()
        .expect("agent session writer lock poisoned")
        .take();
    let mut child = session
        .process
        .lock()
        .expect("agent session process lock poisoned");
    if let Some(child) = child.as_mut() {
        let _ = child.kill();
        let _ = child.wait();
    }
    child.take();
}

fn turn_usage_delta(after: TurnUsage, before: TurnUsage) -> TurnUsage {
    TurnUsage {
        input_tokens: after.input_tokens.saturating_sub(before.input_tokens),
        output_tokens: after.output_tokens.saturating_sub(before.output_tokens),
        cache_read_tokens: after
            .cache_read_tokens
            .saturating_sub(before.cache_read_tokens),
        cache_creation_tokens: after
            .cache_creation_tokens
            .saturating_sub(before.cache_creation_tokens),
        total_cost_usd: None,
    }
}

fn replace_usage_tokens(usage: &mut TurnUsage, replacement: &TurnUsage) {
    usage.input_tokens = replacement.input_tokens;
    usage.output_tokens = replacement.output_tokens;
    usage.cache_read_tokens = replacement.cache_read_tokens;
    usage.cache_creation_tokens = replacement.cache_creation_tokens;
}

fn add_usage_tokens(usage: &mut TurnUsage, additional: &TurnUsage) {
    usage.input_tokens = usage.input_tokens.saturating_add(additional.input_tokens);
    usage.output_tokens = usage.output_tokens.saturating_add(additional.output_tokens);
    usage.cache_read_tokens = usage
        .cache_read_tokens
        .saturating_add(additional.cache_read_tokens);
    usage.cache_creation_tokens = usage
        .cache_creation_tokens
        .saturating_add(additional.cache_creation_tokens);
}

fn u64_to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn usize_to_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionProbes {
    acp: AgentProbe,
    antigravity: AgentProbe,
    claude: AgentProbe,
    codex: AgentProbe,
    gemini: AgentProbe,
    kimi: AgentProbe,
    ghostty: ghostty::GhosttyProbe,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLaneOptions {
    agent_kind: AgentKind,
    lanes: Vec<AgentLaneOption>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentLaneOption {
    kind: SessionLaneKind,
    logged_in: Option<bool>,
    credential_profiles: Vec<CredentialProfile>,
}

#[derive(Debug, Clone, Copy)]
struct AgentLoginPresence {
    antigravity: Option<bool>,
    claude: Option<bool>,
    codex: Option<bool>,
    gemini: Option<bool>,
    kimi: Option<bool>,
}

fn eligible_profiles(all: &[CredentialProfile], provider: &str) -> Vec<CredentialProfile> {
    all.iter()
        .filter(|profile| {
            profile.provider == provider && profile.kind == "api_key" && profile.status == "active"
        })
        .cloned()
        .collect()
}

fn lane_option(
    kind: SessionLaneKind,
    logged_in: Option<bool>,
    credential_profiles: Vec<CredentialProfile>,
) -> AgentLaneOption {
    AgentLaneOption {
        kind,
        logged_in,
        credential_profiles,
    }
}

fn build_agent_lane_options(
    profiles: &[CredentialProfile],
    presence: AgentLoginPresence,
) -> Vec<AgentLaneOptions> {
    vec![
        AgentLaneOptions {
            agent_kind: AgentKind::Gemini,
            lanes: vec![lane_option(
                SessionLaneKind::Custom,
                presence.gemini,
                Vec::new(),
            )],
        },
        AgentLaneOptions {
            agent_kind: AgentKind::Antigravity,
            lanes: vec![lane_option(
                SessionLaneKind::Custom,
                presence.antigravity,
                Vec::new(),
            )],
        },
        AgentLaneOptions {
            agent_kind: AgentKind::Claude,
            lanes: vec![
                lane_option(
                    SessionLaneKind::ClaudeSubscription,
                    presence.claude,
                    Vec::new(),
                ),
                lane_option(
                    SessionLaneKind::ClaudeApiKey,
                    None,
                    eligible_profiles(profiles, "anthropic"),
                ),
                lane_option(SessionLaneKind::Custom, None, Vec::new()),
            ],
        },
        AgentLaneOptions {
            agent_kind: AgentKind::Codex,
            lanes: vec![
                lane_option(SessionLaneKind::CodexChatGpt, presence.codex, Vec::new()),
                lane_option(SessionLaneKind::Custom, None, Vec::new()),
            ],
        },
        AgentLaneOptions {
            agent_kind: AgentKind::Kimi,
            lanes: vec![
                lane_option(SessionLaneKind::KimiSubscription, presence.kimi, Vec::new()),
                lane_option(
                    SessionLaneKind::KimiApiKey,
                    None,
                    eligible_profiles(profiles, "moonshot"),
                ),
                lane_option(SessionLaneKind::Custom, None, Vec::new()),
            ],
        },
        AgentLaneOptions {
            agent_kind: AgentKind::Zai,
            lanes: vec![
                lane_option(
                    SessionLaneKind::ZaiGlm,
                    None,
                    eligible_profiles(profiles, "zai"),
                ),
                lane_option(SessionLaneKind::Custom, None, Vec::new()),
            ],
        },
        AgentLaneOptions {
            agent_kind: AgentKind::Grok,
            lanes: vec![
                lane_option(
                    SessionLaneKind::GrokApiKey,
                    None,
                    eligible_profiles(profiles, "xai"),
                ),
                lane_option(SessionLaneKind::Custom, None, Vec::new()),
            ],
        },
    ]
}

fn auth_file_exists(candidates: &[&str]) -> Option<bool> {
    let home = std::env::var_os("HOME")?;
    let home = PathBuf::from(home);
    Some(
        candidates
            .iter()
            .any(|candidate| home.join(candidate).is_file()),
    )
}

/// A CLI `--version` result stays valid this long while the binary keeps its
/// fingerprint. A version shim, for example mise, can switch the version
/// without a change to the binary that Halv finds.
const CLI_PROBE_TTL: Duration = Duration::from_secs(60);
/// Halv searches for Ghostty with Spotlight when it is not in /Applications.
const GHOSTTY_PROBE_TTL: Duration = Duration::from_secs(60);

static ANTIGRAVITY_PROBE: SharedCheck<FileFingerprint, AgentProbe> =
    SharedCheck::new(CLI_PROBE_TTL);
static CLAUDE_PROBE: SharedCheck<FileFingerprint, AgentProbe> = SharedCheck::new(CLI_PROBE_TTL);
static CODEX_PROBE: SharedCheck<FileFingerprint, AgentProbe> = SharedCheck::new(CLI_PROBE_TTL);
static GEMINI_PROBE: SharedCheck<FileFingerprint, AgentProbe> = SharedCheck::new(CLI_PROBE_TTL);
static KIMI_PROBE: SharedCheck<FileFingerprint, AgentProbe> = SharedCheck::new(CLI_PROBE_TTL);
static GHOSTTY_PROBE: SharedCheck<Option<FileFingerprint>, ghostty::GhosttyProbe> =
    SharedCheck::new(GHOSTTY_PROBE_TTL);
// A login outside Halv can change the status at any time. A caller gets
// only the result of a run that started after its call.
static CLAUDE_LOGIN: SharedCheck<ClaudeLoginKey, Option<bool>> = SharedCheck::new(Duration::ZERO);

/// Runs the CLI probe of `kind`, or shares a fresh result for the same binary.
fn cached_probe(kind: AgentKind) -> AgentProbe {
    let adapter = adapter_for(kind);
    let Some(binary) = adapter.binary() else {
        // Without a binary the probe spawns nothing.
        return adapter.probe();
    };
    let check = match kind {
        AgentKind::Acp => return adapter.probe(),
        AgentKind::Antigravity => &ANTIGRAVITY_PROBE,
        AgentKind::Claude | AgentKind::Grok | AgentKind::Zai => &CLAUDE_PROBE,
        AgentKind::Codex => &CODEX_PROBE,
        AgentKind::Gemini => &GEMINI_PROBE,
        AgentKind::Kimi => &KIMI_PROBE,
    };
    check.get(file_fingerprint(&binary), || adapter.probe())
}

/// The `--version` text of the Claude Code binary `program`. It shares the
/// Claude CLI probe, so a launch does not run `claude --version` again.
/// `None` when the probe finds another binary or no version.
fn cached_claude_version(program: &Path) -> Option<String> {
    let probe = CLAUDE_PROBE.get(file_fingerprint(program), || {
        adapter_for(AgentKind::Claude).probe()
    });
    let probed = probe.binary.as_deref().map(Path::new);
    (probed == Some(program)).then_some(probe.version).flatten()
}

fn cached_ghostty_probe() -> ghostty::GhosttyProbe {
    GHOSTTY_PROBE.get(ghostty::install_fingerprint(), ghostty::probe)
}

/// The inputs of `claude auth status`: the binary and the active account.
#[derive(PartialEq)]
struct ClaudeLoginKey {
    binary: Option<FileFingerprint>,
    account: String,
}

fn claude_login_present() -> Option<bool> {
    let provider = crate::wallet::WalletProvider::Claude;
    let key = ClaudeLoginKey {
        binary: claude::find_binary().map(|binary| file_fingerprint(&binary)),
        account: format!(
            "{:?}|{}",
            crate::wallet::probe_environment(provider),
            crate::wallet::usage_cache_key(provider)
        ),
    };
    CLAUDE_LOGIN.get(key, claude::login_status)
}

fn codex_login_present() -> Option<bool> {
    // The check follows the active wallet account.
    let home = codex::codex_home()?;
    Some(home.join("auth.json").is_file())
}

fn kimi_login_present() -> Option<bool> {
    if !cached_probe(AgentKind::Kimi).found {
        return None;
    }
    auth_file_exists(&[
        ".kimi/auth.json",
        ".kimi/credentials.json",
        ".kimi-code/auth.json",
    ])
}

fn gemini_login_present() -> Option<bool> {
    google::gemini_login_status()
}

fn antigravity_login_present() -> Option<bool> {
    google::antigravity_login_status()
}

fn validate_conversation_agent(
    agent_kind: AgentKind,
    lane: &SessionLane,
    model: &str,
    verifies_selected_subscription: bool,
) -> AgentSessionResult<()> {
    if model.trim().is_empty() {
        return Err("the agent session model cannot be empty".to_string());
    }
    match (agent_kind, lane) {
        (AgentKind::Acp, SessionLane::Custom { env }) if env.is_empty() => {}
        (AgentKind::Claude, SessionLane::ClaudeSubscription) => {
            if !is_claude_code_model(model) {
                return Err(format!("unsupported Claude Code model `{model}`"));
            }
            let claude_probe = adapter_for(agent_kind).probe();
            let claude_login = if verifies_selected_subscription {
                Some(true)
            } else {
                claude_login_present()
            };
            if !claude_probe.found && claude_login == Some(true) {
                return Err(
                    "Claude account found, but the Claude Code CLI is not installed. Install it to run sessions."
                        .to_string(),
                );
            }
            if !claude_probe.found || claude_login != Some(true) {
                return Err(
                    "Open Agent Sessions and sign in to Claude Code before sending.".to_string(),
                );
            }
        }
        (AgentKind::Codex, SessionLane::CodexChatGpt { .. }) => {
            if !adapter_for(agent_kind).probe().found
                || (!verifies_selected_subscription && codex_login_present() != Some(true))
            {
                return Err(
                    "Open Agent Sessions and sign in to Codex CLI before sending.".to_string(),
                );
            }
        }
        (AgentKind::Kimi, SessionLane::KimiSubscription | SessionLane::KimiApiKey { .. }) => {
            if !adapter_for(agent_kind).probe().found {
                return Err("Install Kimi Code before sending.".to_string());
            }
        }
        (AgentKind::Zai, SessionLane::ZaiGlm { .. }) => {
            if !adapter_for(agent_kind).probe().found {
                return Err("Install Claude Code before using GLM Coding Plan.".to_string());
            }
        }
        (AgentKind::Grok, SessionLane::GrokApiKey { .. }) => {
            if !adapter_for(agent_kind).probe().found {
                return Err("Install Claude Code before using Grok.".to_string());
            }
        }
        _ => {
            return Err(format!(
                "the {} conversation cannot use the {} lane",
                agent_kind.display_name(),
                lane.kind().storage_name()
            ));
        }
    }
    Ok(())
}

fn agent_login_spec(agent_kind: AgentKind) -> AgentSessionResult<LaunchSpec> {
    adapter_for(agent_kind).login_launch_spec()
}

#[tauri::command]
pub fn agent_login_launch(
    app: AppHandle,
    terminals: tauri::State<'_, TerminalManager>,
    agent_kind: AgentKind,
) -> AgentSessionResult<String> {
    // The login signs in the active wallet account: its own folder for a
    // managed account, else the user's own CLI folder (System default).
    let account = match agent_kind {
        AgentKind::Claude => {
            crate::wallet::launch_environment(crate::wallet::WalletProvider::Claude)?
        }
        AgentKind::Codex => {
            crate::wallet::launch_environment(crate::wallet::WalletProvider::Codex)?
        }
        _ => crate::wallet::AccountEnvironment::default(),
    };
    spawn_login_terminal(app, terminals.inner(), agent_kind, &account)
}

/// Opens the CLI login of `agent_kind` in a terminal. `account` points the
/// login at a wallet account folder.
pub(crate) fn spawn_login_terminal(
    app: AppHandle,
    terminals: &TerminalManager,
    agent_kind: AgentKind,
    account: &crate::wallet::AccountEnvironment,
) -> AgentSessionResult<String> {
    let mut spec = agent_login_spec(agent_kind)?;
    spec.env_remove.extend(account.remove.iter().cloned());
    spec.env.retain(|(name, _)| !account.remove.contains(name));
    spec.env.extend(account.set.iter().cloned());
    let cwd = host_env::user_home_cwd();
    let terminal = terminal::spawn_terminal(
        app,
        terminals,
        terminal::TerminalSpawnRequest {
            id: None,
            project_id: None,
            conversation_id: None,
            project_name: format!("{} login", agent_kind.storage_name()),
            cwd,
            cols: 100,
            rows: 24,
            execution_profile: "full_access".to_string(),
            agent_kind: None,
            program: Some(terminal::TerminalProgram {
                program: spec.program,
                args: spec.args,
                env: spec.env,
                env_remove: spec.env_remove,
                clean_environment: false,
            }),
            shell_tab_id: None,
            agent_cli_session_id: None,
            agent_resumes_cli_session: false,
            journal_agent_open: false,
        },
    )?;
    Ok(terminal.id)
}

// The login checks spawn CLIs. A sync command runs on the app main thread,
// which also delivers the keys to the webview, so this command is async and
// does its work on a blocking thread.
#[tauri::command]
pub async fn agent_session_lane_options(
    app: AppHandle,
) -> AgentSessionResult<Vec<AgentLaneOptions>> {
    tauri::async_runtime::spawn_blocking(move || {
        let profiles = app
            .state::<Storage>()
            .list_credential_profiles()
            .map_err(|error| error.to_string())?;
        Ok(build_agent_lane_options(
            &profiles,
            AgentLoginPresence {
                antigravity: antigravity_login_present(),
                claude: claude_login_present(),
                codex: codex_login_present(),
                gemini: gemini_login_present(),
                kimi: kimi_login_present(),
            },
        ))
    })
    .await
    .map_err(|error| format!("failed to read the agent lanes: {error}"))?
}

#[tauri::command]
pub async fn agent_claude_usage_windows() -> claude::ClaudeUsageWindowsResult {
    claude::fetch_usage_windows_live().await
}

#[tauri::command]
pub async fn agent_codex_usage_windows() -> codex::CodexUsageSummary {
    codex::fetch_usage_windows().await
}

/// Returns the quota that the Claude lane still has, in percent. The value is
/// `None` when no window reports a number.
pub(crate) async fn claude_lane_remaining_percent() -> Option<f64> {
    let result = claude::fetch_usage_windows_live().await;
    lowest_remaining_percent(result.windows.into_iter().map(|window| window.used_percent))
}

/// Returns the quota that the Codex lane still has, in percent.
pub(crate) async fn codex_lane_remaining_percent() -> Option<f64> {
    let summary = codex::fetch_usage_windows().await;
    lowest_remaining_percent(
        summary
            .windows
            .into_iter()
            .map(|window| window.used_percent),
    )
}

fn lowest_remaining_percent(used: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    // The tightest window decides the lane quota.
    used.flatten()
        .fold(None, |highest: Option<f64>, value| {
            Some(highest.map_or(value, |current| current.max(value)))
        })
        .map(|highest| (100.0 - highest).clamp(0.0, 100.0))
}

// Each probe spawns a CLI, so the probes run on a blocking thread and never
// on the app main thread.
#[tauri::command]
pub async fn agent_session_probe() -> AgentSessionResult<AgentSessionProbes> {
    tauri::async_runtime::spawn_blocking(|| AgentSessionProbes {
        antigravity: cached_probe(AgentKind::Antigravity),
        claude: cached_probe(AgentKind::Claude),
        codex: cached_probe(AgentKind::Codex),
        gemini: cached_probe(AgentKind::Gemini),
        acp: cached_probe(AgentKind::Acp),
        kimi: cached_probe(AgentKind::Kimi),
        ghostty: cached_ghostty_probe(),
    })
    .await
    .map_err(|error| format!("failed to probe the agent CLIs: {error}"))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_session_create(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    storage: tauri::State<'_, Storage>,
    preferences: tauri::State<'_, PreferencesManager>,
    sidecar: tauri::State<'_, SidecarManager>,
    agent_kind: AgentKind,
    lane: SessionLane,
    cwd: String,
    project_id: Option<i64>,
    conversation_id: Option<String>,
    conversation_title: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    permission_mode: Option<String>,
    resume_cli_session_id: Option<String>,
    title_state: Option<AgentSessionTitleState>,
    account_id: Option<String>,
) -> AgentSessionResult<AgentSession> {
    validate_conversation_tag(&conversation_id, &conversation_title, &model)?;
    crate::wallet::check_launch_account(agent_kind, lane.kind(), account_id.as_deref())?;
    let lane = resolve_lane_credentials(&storage, lane)?;
    let ponytail_mode = preferences.ponytail()?;
    let permission_mode = Some(plan_mode::launch_permission(
        &storage,
        conversation_id.as_deref(),
        agent_kind,
        SessionMode::Gui,
        permission_mode
            .as_deref()
            .unwrap_or(DEFAULT_PERMISSION_MODE),
    )?);
    let session_proxy = session_proxy_context(agent_kind, &lane, sidecar.inner()).await?;
    let startup = manager.conversation_startup.lock().await;
    let session = match resume_cli_session_id.clone() {
        Some(cli_session_id) => manager.resume(
            app.clone(),
            &storage,
            agent_kind,
            lane,
            cwd,
            project_id,
            permission_mode,
            ponytail_mode,
            session_proxy,
            cli_session_id,
            model.clone(),
            effort.clone(),
            account_id,
        ),
        None => manager.spawn(
            app.clone(),
            &storage,
            agent_kind,
            lane,
            cwd,
            project_id,
            permission_mode,
            ponytail_mode,
            session_proxy,
            model.clone(),
            effort.clone(),
            account_id,
        ),
    }?;
    drop(startup);
    let session = manager.apply_title_state(&storage, &session.id, title_state)?;
    tag_session_conversation(
        &app,
        manager.inner(),
        &session.id,
        conversation_id.as_deref(),
        conversation_title.as_deref(),
        model.as_deref(),
        resume_cli_session_id.as_deref(),
    )?;
    manager.snapshot(&session.id)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionSavedTotals {
    pub session_id: String,
    pub conversation_id: Option<String>,
    pub savings_tokens: u64,
    pub crux_tokens_saved: u64,
    pub crux_included_in_total: bool,
    pub cache_read_tokens: u64,
    pub pricing_source: Option<String>,
    /// Dollars saved with the methods of ADR 0015.
    pub dollars_usd: f64,
}

/// Persisted per-session savings aggregates. The frontend seeds its live
/// meter totals from these on startup, so an app restart never shows a
/// session back at zero.
#[tauri::command]
pub async fn agent_session_saved_totals(
    storage: tauri::State<'_, Storage>,
) -> AgentSessionResult<Vec<AgentSessionSavedTotals>> {
    storage
        .agent_session_turn_totals()
        .map(|rows| {
            rows.into_iter()
                .map(|row| AgentSessionSavedTotals {
                    session_id: row.session_id,
                    conversation_id: row.conversation_id,
                    savings_tokens: row.savings_tokens,
                    crux_tokens_saved: row.crux_tokens_saved,
                    crux_included_in_total: true,
                    cache_read_tokens: row.cache_read_tokens,
                    pricing_source: row.pricing_source,
                    dollars_usd: row.dollars_usd,
                })
                .collect()
        })
        .map_err(|error| error.to_string())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LaunchSurfaceMode {
    Embedded { cols: u16, rows: u16 },
    Ghostty,
}

impl LaunchSurfaceMode {
    fn session_mode(self) -> SessionMode {
        match self {
            Self::Embedded { .. } => SessionMode::TerminalEmbedded,
            Self::Ghostty => SessionMode::TerminalGhostty,
        }
    }
}

#[derive(Clone, Copy)]
enum LaneCredentialMode {
    Resolve,
    Rehydrate { required: bool },
}

enum PermissionModeSource {
    Requested(Option<String>),
    Inherited(String),
}

#[derive(Clone, Copy)]
enum SessionDiscoveryMode {
    FreshOnly,
    Always,
}

#[derive(Clone, Copy)]
enum PostRegisterFailureMode {
    LeaveRunning,
    CloseEmbedded,
}

struct ConversationTag {
    id: Option<String>,
    title: Option<String>,
    model: Option<String>,
}

struct SessionRequest {
    agent_kind: AgentKind,
    lane: SessionLane,
    lane_credential_mode: LaneCredentialMode,
    permission_mode_source: PermissionModeSource,
    cwd: String,
    project_id: Option<i64>,
    conversation: ConversationTag,
    surface_mode: LaunchSurfaceMode,
    initial_prompt: Option<String>,
    resume_cli_session_id: Option<String>,
    resume_missing: ResumeMissing,
    previous_session_id: Option<String>,
    title_state: Option<AgentSessionTitleState>,
    /// Conta escolhida só para este pane. `None` usa a conta ativa.
    account_id: Option<String>,
    /// A continuation after a usage limit (#126).
    limit_continuation: Option<LimitContinuation>,
    validate_conversation: bool,
    apply_title_state: bool,
    touch_conversation_activity: bool,
    discovery_mode: SessionDiscoveryMode,
    post_register_failure_mode: PostRegisterFailureMode,
}

struct SlotAndProxyGuard {
    active_sessions: Arc<AtomicUsize>,
    session_proxy: Option<SessionProxyContext>,
    slot_reserved: bool,
    disarmed: bool,
}

impl SlotAndProxyGuard {
    fn new(active_sessions: Arc<AtomicUsize>, session_proxy: Option<SessionProxyContext>) -> Self {
        Self {
            active_sessions,
            session_proxy,
            slot_reserved: false,
            disarmed: false,
        }
    }

    fn session_proxy(&self) -> &Option<SessionProxyContext> {
        &self.session_proxy
    }

    fn session_proxy_mut(&mut self) -> &mut Option<SessionProxyContext> {
        &mut self.session_proxy
    }

    fn mark_slot_reserved(&mut self) {
        self.slot_reserved = true;
    }

    fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for SlotAndProxyGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        shutdown_owned_proxy(&self.session_proxy);
        if self.slot_reserved {
            self.active_sessions.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

struct PreparedLaunch {
    session_id: String,
    launch_spec: LaunchSpec,
    clean_environment: bool,
    pinned_resume: bool,
    session_proxy: Option<SessionProxyContext>,
    project_name: Option<String>,
    guard: SlotAndProxyGuard,
    agent_kind: AgentKind,
    lane: SessionLane,
    permission_mode: String,
    saved_permission_mode: String,
    ponytail_mode: PonytailMode,
    claude_subscription_proxy: bool,
    cwd: String,
    project_id: Option<i64>,
    conversation: ConversationTag,
    surface_mode: LaunchSurfaceMode,
    assigned_cli_session_id: Option<String>,
    resume_cli_session_id: Option<String>,
    previous_session_id: Option<String>,
    title_state: Option<AgentSessionTitleState>,
    launch_account: Option<crate::wallet::SessionAccount>,
    apply_title_state: bool,
    initial_prompt_marks_activity: bool,
    discovery_mode: SessionDiscoveryMode,
    post_register_failure_mode: PostRegisterFailureMode,
}

// A fresh TUI rollout does not identify the account that sent its first turn.
// Only an explicit resume supplies a launch-owned thread ID for a notice.
fn codex_terminal_notice_binding(
    agent_kind: AgentKind,
    lane: SessionLaneKind,
    surface: LaunchSurfaceMode,
    resume_id: Option<&str>,
    spec: &LaunchSpec,
) -> Option<(String, PathBuf)> {
    match (agent_kind, lane, surface) {
        (AgentKind::Codex, SessionLaneKind::CodexChatGpt, LaunchSurfaceMode::Embedded { .. }) => {
            codex_limit_resume_binding(resume_id?, spec)
        }
        _ => None,
    }
}

fn codex_limit_resume_binding(resume_id: &str, spec: &LaunchSpec) -> Option<(String, PathBuf)> {
    // Trust only the home that the launch passes to the CLI. A running
    // supervisor can inherit a different home from the desktop process.
    if spec.env_remove.iter().any(|name| name == "CODEX_HOME") {
        return None;
    }
    let (_, value) = spec.env.iter().find(|(name, _)| name == "CODEX_HOME")?;
    // The supervisor sends paths as strings. Do not bind a lossy path.
    let home = Path::new(value.to_str()?);
    home.is_absolute()
        .then(|| (resume_id.to_owned(), home.join("sessions")))
}

struct SpawnedSurface {
    terminal_id: Option<String>,
    pid: u32,
}

/// True when a launch starts without routing only because the user did not
/// answer the task brief question yet (ADR 0023). Only Claude and Codex
/// panes route tasks.
fn brief_sharing_question_needed(preferences: &AgentPreferences, agent_kind: AgentKind) -> bool {
    preferences.task_routing
        && preferences.brief_sharing == BriefSharing::Unset
        && matches!(agent_kind, AgentKind::Claude | AgentKind::Codex)
}

struct SessionLauncher<'a> {
    app: &'a AppHandle,
    manager: &'a AgentSessionManager,
    terminals: Option<&'a TerminalManager>,
    storage: &'a Storage,
    preferences: &'a PreferencesManager,
    sidecar: &'a SidecarManager,
}

static CLAUDE_PANE_RESUMES: std::sync::LazyLock<Mutex<HashMap<String, Option<String>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

// Keep claim admission and release out of the snapshot. The launch does not
// hold this mutex during preflight, terminal Open, or the SQLite commit.
pub(crate) fn with_claude_pane_resume_sources<T>(
    observe: impl FnOnce(&dyn Fn(&str) -> bool) -> T,
) -> T {
    let claims = CLAUDE_PANE_RESUMES
        .lock()
        .expect("Claude resume lock poisoned");
    observe(&|id| claims.values().any(|source| source.as_deref() == Some(id)))
}

const PINNED_CLAUDE_UNSAFE: &str = "pinned_claude_account_unsafe";

pub(crate) struct ClaudePaneResumeClaim(String);

impl ClaudePaneResumeClaim {
    pub(crate) fn take(
        cli_session_id: &str,
        previous_session_id: Option<&str>,
    ) -> AgentSessionResult<Self> {
        let mut claims = CLAUDE_PANE_RESUMES
            .lock()
            .expect("Claude resume lock poisoned");
        let std::collections::hash_map::Entry::Vacant(entry) =
            claims.entry(cli_session_id.to_owned())
        else {
            return Err(PINNED_CLAUDE_UNSAFE.into());
        };
        entry.insert(previous_session_id.map(str::to_owned));
        Ok(Self(cli_session_id.to_owned()))
    }

    fn set_prepared_source(&self, previous_session_id: Option<&str>) {
        let mut claims = CLAUDE_PANE_RESUMES
            .lock()
            .expect("Claude resume lock poisoned");
        *claims
            .get_mut(&self.0)
            .expect("Claude resume claim missing") = previous_session_id.map(str::to_owned);
    }
}

impl Drop for ClaudePaneResumeClaim {
    fn drop(&mut self) {
        CLAUDE_PANE_RESUMES
            .lock()
            .expect("Claude resume lock poisoned")
            .remove(&self.0);
    }
}

fn previous_terminal_claude_pin(
    storage: &Storage,
    req: &mut SessionRequest,
) -> AgentSessionResult<Option<TerminalClaudePin>> {
    let unsafe_resume = || PINNED_CLAUDE_UNSAFE.to_string();
    let pending = match (req.agent_kind, req.resume_cli_session_id.as_deref()) {
        (AgentKind::Claude, Some(cli_id)) => storage
            .terminal_claude_open_intent(cli_id)
            .map_err(|_| unsafe_resume())?,
        _ => None,
    };
    // An unresolved replacement is recovered only by Resume, never by
    // replaying the refusal or starting a different account or surface.
    if req.limit_continuation.is_some() || req.previous_session_id.is_none() {
        return if pending.is_some() {
            Err(unsafe_resume())
        } else {
            Ok(None)
        };
    }
    let binding = storage
        .latest_terminal_claude_binding(
            req.previous_session_id
                .as_deref()
                .ok_or_else(unsafe_resume)?,
        )
        .map_err(|_| unsafe_resume())?;
    if req.agent_kind == AgentKind::Claude && req.resume_cli_session_id.is_none() {
        // Older layouts may not include the native id. Do not let a launch
        // with the same previous pane id bypass a recorded intent.
        let cli_id = storage
            .get_agent_session(&binding)
            .map_err(|_| unsafe_resume())?
            .and_then(|row| row.cli_session_id);
        if let Some(cli_id) = cli_id {
            if storage
                .terminal_claude_open_intent(&cli_id)
                .map_err(|_| unsafe_resume())?
                .is_some()
            {
                return Err(unsafe_resume());
            }
        }
    }
    let recovering = pending.is_some();
    let pin = if let Some((source, pin)) = pending {
        if source != binding {
            return Err(unsafe_resume());
        }
        pin
    } else {
        let Some(pin) = storage
            .terminal_claude_pin(&binding)
            .map_err(|_| unsafe_resume())?
        else {
            return Ok(None);
        };
        pin
    };
    let row = storage
        .get_agent_session(&binding)
        .map_err(|_| unsafe_resume())?
        .ok_or_else(unsafe_resume)?;
    if req.agent_kind != AgentKind::Claude
        || req.lane.kind() != SessionLaneKind::ClaudeSubscription
        || !matches!(req.surface_mode, LaunchSurfaceMode::Embedded { .. })
        || row.agent_kind != AgentKind::Claude.storage_name()
        || row.mode != SessionMode::TerminalEmbedded.storage_name()
        || row.lane != SessionLaneKind::ClaudeSubscription.storage_name()
        || (!recovering && row.account_id.as_deref() != Some(pin.account_id.as_str()))
        || row.cwd != req.cwd
        || row.project_id != req.project_id
        || row.conversation_id != req.conversation.id
        || row.cli_session_id.is_none()
        || row.cli_session_id != req.resume_cli_session_id
        || req.initial_prompt.is_some()
        || req
            .account_id
            .as_ref()
            .is_some_and(|requested| requested != &pin.account_id)
    {
        return Err(unsafe_resume());
    }
    req.previous_session_id = Some(binding);
    Ok(Some(pin))
}

impl SessionLauncher<'_> {
    async fn prepare(&self, mut req: SessionRequest) -> AgentSessionResult<PreparedLaunch> {
        if req.validate_conversation {
            validate_conversation_tag(
                &req.conversation.id,
                &req.conversation.title,
                &req.conversation.model,
            )?;
        }
        if req.surface_mode == LaunchSurfaceMode::Ghostty {
            let ghostty_probe = ghostty::probe();
            if !ghostty_probe.found {
                return Err("Ghostty is not installed".to_string());
            }
            if !ghostty_probe.applescript_ready {
                return Err("Ghostty 1.3 or newer with AppleScript access is required".to_string());
            }
        }
        let previous_pin = previous_terminal_claude_pin(self.storage, &mut req)?;
        #[cfg(unix)]
        if req.agent_kind == AgentKind::Claude {
            if let (Some(terminals), Some(cli_id)) =
                (self.terminals, req.resume_cli_session_id.as_deref())
            {
                terminals.check_open_recovery_policy(cli_id, self.storage)?;
            }
        }
        let subscription_only = req.limit_continuation.is_some()
            || previous_pin
                .as_ref()
                .is_some_and(|pin| pin.subscription_only);
        if let Some(pin) = &previous_pin {
            if self.terminals.is_some_and(|terminals| {
                terminals.list().iter().any(|terminal| {
                    terminal.status == "running"
                        && Some(&terminal.id) == req.previous_session_id.as_ref()
                })
            }) || self.manager.list().iter().any(|session| {
                session.agent_kind == AgentKind::Claude
                    && session.mode == SessionMode::TerminalEmbedded
                    && session.cwd == req.cwd
                    && session.cli_session_id == req.resume_cli_session_id
                    && agent_session_is_live(&session.status)
            }) {
                return Err(PINNED_CLAUDE_UNSAFE.to_string());
            }
            let original = canonical_permission_mode(&pin.permission_mode)?;
            let current = match &req.permission_mode_source {
                PermissionModeSource::Requested(mode) => {
                    mode.as_deref().unwrap_or(DEFAULT_PERMISSION_MODE)
                }
                PermissionModeSource::Inherited(mode) => mode.as_str(),
            };
            // Do not broaden either the original or a newer approval policy.
            req.permission_mode_source = PermissionModeSource::Inherited(
                if canonical_permission_mode(current)? == original {
                    original
                } else {
                    CanonicalMode::ReadOnly
                }
                .to_string(),
            );
        }
        req.lane = match req.lane_credential_mode {
            LaneCredentialMode::Resolve => resolve_lane_credentials(self.storage, req.lane)?,
            LaneCredentialMode::Rehydrate { required: true } => {
                resolve_rehydrated_lane_credentials(self.storage, req.lane)
                    .map_err(|_| DUPLICATE_CREDENTIAL_REFRESH_ERROR.to_string())?
            }
            LaneCredentialMode::Rehydrate { required: false } => req.lane,
        };
        crate::wallet::check_launch_account(
            req.agent_kind,
            req.lane.kind(),
            req.account_id.as_deref(),
        )?;
        if req.limit_continuation.is_some() {
            check_limit_continuation(
                req.agent_kind,
                &req.lane,
                req.resume_cli_session_id.as_deref(),
                req.account_id.as_deref(),
                req.initial_prompt.as_deref(),
            )?;
        }
        let ponytail_mode = self.preferences.ponytail()?;
        // The subscription lane uses the engine only when both switches are on.
        let claude_subscription_proxy = self.preferences.effective_claude_subscription_proxy()?;
        // Routing sends task briefs to halv.ai. A launch routes only after
        // the user allowed that once (ADR 0023). Until then, a launch with
        // the switch on starts without routing.
        let task_routing = !subscription_only && self.preferences.effective_task_routing()?;
        let worker_lane = self.preferences.worker_lane()?;
        let tier_agents = self.preferences.routing_tier_agents()?;
        let workflow_routing =
            !subscription_only && self.preferences.effective_workflow_routing()?;
        let ask_brief_sharing = !subscription_only
            && brief_sharing_question_needed(&self.preferences.get()?, req.agent_kind);
        let claude_ultracode = self.preferences.claude_ultracode()?;
        let saved_permission_mode = match req.permission_mode_source {
            PermissionModeSource::Requested(permission_mode) => canonical_permission_mode(
                permission_mode
                    .as_deref()
                    .unwrap_or(DEFAULT_PERMISSION_MODE),
            )?
            .to_string(),
            PermissionModeSource::Inherited(permission_mode) => permission_mode,
        };
        let permission_mode = plan_mode::launch_permission(
            self.storage,
            req.conversation.id.as_deref(),
            req.agent_kind,
            req.surface_mode.session_mode(),
            &saved_permission_mode,
        )?;
        let session_proxy = if subscription_only {
            None
        } else {
            session_proxy_context(req.agent_kind, &req.lane, self.sidecar).await?
        };
        // The engine switch can change between the preference read and the
        // context. A lane without an engine port goes direct.
        let claude_subscription_proxy = claude_subscription_proxy
            && session_proxy
                .as_ref()
                .is_some_and(SessionProxyContext::routed);
        let mut guard = SlotAndProxyGuard::new(self.manager.active_sessions.clone(), session_proxy);
        let session_id = new_uuid_v4();
        prepare_nested_codex_home(req.agent_kind, guard.session_proxy_mut(), &session_id)?;
        let assigned_cli_session_id = assigned_interactive_cli_session_id(
            req.agent_kind,
            req.resume_cli_session_id.as_deref(),
        );
        let initial_prompt_marks_activity = req.touch_conversation_activity
            && initial_prompt_arg(
                req.agent_kind,
                req.resume_cli_session_id.as_deref(),
                req.initial_prompt.as_deref(),
            )
            .is_some();
        let nested_codex_home = guard
            .session_proxy()
            .as_ref()
            .and_then(|proxy| proxy.nested_codex_home.as_deref());
        let launch_account = if let Some(pin) = &previous_pin {
            Some(crate::wallet::pinned_claude_resume_account(
                req.agent_kind,
                req.lane.kind(),
                &pin.account_id,
                nested_codex_home,
            )?)
        } else {
            crate::wallet::session_account(
                req.agent_kind,
                req.lane.kind(),
                req.account_id.as_deref(),
                nested_codex_home,
            )?
        };
        let cwd_path = PathBuf::from(&req.cwd);
        let extension_manager = self
            .app
            .state::<extensions::ExtensionManager>()
            .inner()
            .clone();
        // Do not start fresh when the previous launch can hold history.
        let resume_missing = match (
            req.agent_kind,
            req.resume_missing,
            req.previous_session_id.as_deref(),
            req.resume_cli_session_id.as_deref(),
        ) {
            // No saved meter rows does not prove the CLI never wrote history.
            (AgentKind::Claude, _, _, _) if subscription_only || previous_pin.is_some() => {
                ResumeMissing::Fail
            }
            (AgentKind::Claude, ResumeMissing::StartFresh, Some(previous), Some(cli_id))
                if crate::wallet::previous_claude_requires_strict_resume(
                    previous, &cwd_path, cli_id,
                ) =>
            {
                ResumeMissing::Fail
            }
            _ => req.resume_missing,
        };
        if req.agent_kind == AgentKind::Antigravity {
            google::warm_antigravity_models().await;
        }
        let mut launch_spec = launch_spec(
            req.agent_kind,
            &req.lane,
            &cwd_path,
            &extension_manager,
            req.resume_cli_session_id.as_deref(),
            assigned_cli_session_id.as_deref(),
            Some(&permission_mode),
            req.initial_prompt.as_deref(),
            guard.session_proxy().as_ref().and_then(|proxy| proxy.port),
            &session_id,
            self.storage.database_path(),
            nested_codex_home,
            ponytail_mode,
            claude_subscription_proxy,
            req.conversation.model.as_deref(),
            req.conversation.id.as_deref(),
            task_routing,
            worker_lane,
            tier_agents,
            workflow_routing,
            claude_ultracode,
            matches!(req.surface_mode, LaunchSurfaceMode::Embedded { .. }),
            resume_missing,
            launch_account.as_ref().map(|account| &account.environment),
        )
        .map_err(|error| {
            if previous_pin.is_some() && error.starts_with(RESUME_TRANSCRIPT_MISSING_ERROR) {
                PINNED_CLAUDE_UNSAFE.to_string()
            } else {
                error
            }
        })?;
        if subscription_only {
            let account = launch_account.as_ref().ok_or_else(|| {
                "Halv could not resolve the destination subscription account.".to_string()
            })?;
            let (directory, _) = account.claude_credential_location().ok_or_else(|| {
                "Halv could not resolve the destination subscription folder.".to_string()
            })?;
            let token = verify_claude_terminal_destination(account)
                .await
                .map_err(|error| {
                    if previous_pin.is_some() {
                        PINNED_CLAUDE_UNSAFE.to_string()
                    } else {
                        error
                    }
                })?;
            let hooks = crate::agent_status::claude_status_hooks_for(&launch_spec.program, || None);
            pin_claude_terminal_subscription(
                &mut launch_spec,
                &directory,
                token,
                req.limit_continuation == Some(LimitContinuation::ResumeAndContinue),
                hooks.as_ref(),
            );
        }
        let project_name = project_name(self.storage, req.project_id, &cwd_path)?;
        let project_name = (req.surface_mode != LaunchSurfaceMode::Ghostty).then_some(project_name);
        if reserve_session_slot(&self.manager.active_sessions).is_err() {
            let _startup = self.manager.conversation_startup.lock().await;
            self.manager.reserve_slot(Some(self.app), self.storage)?;
        }
        guard.mark_slot_reserved();
        let session_proxy = guard.session_proxy().clone();
        if ask_brief_sharing {
            // The main window asks only an account with Halv Cloud. A launch
            // that the IPC gate already asked about changes nothing.
            let _ = self.app.emit(BRIEF_SHARING_NEEDED_EVENT, ());
        }
        Ok(PreparedLaunch {
            session_id,
            launch_spec,
            clean_environment: subscription_only,
            pinned_resume: previous_pin.is_some(),
            session_proxy,
            project_name,
            guard,
            agent_kind: req.agent_kind,
            lane: req.lane,
            permission_mode,
            saved_permission_mode,
            ponytail_mode,
            claude_subscription_proxy,
            cwd: req.cwd,
            project_id: req.project_id,
            conversation: req.conversation,
            surface_mode: req.surface_mode,
            assigned_cli_session_id,
            resume_cli_session_id: req.resume_cli_session_id,
            previous_session_id: req.previous_session_id,
            title_state: req.title_state,
            launch_account,
            apply_title_state: req.apply_title_state,
            initial_prompt_marks_activity,
            discovery_mode: req.discovery_mode,
            post_register_failure_mode: if previous_pin.is_some() {
                PostRegisterFailureMode::CloseEmbedded
            } else {
                req.post_register_failure_mode
            },
        })
    }

    fn post_register_failure<T>(
        &self,
        mode: PostRegisterFailureMode,
        terminal_id: Option<&str>,
        error: String,
    ) -> AgentSessionResult<T> {
        // TODO(launcher): unify post-register failure handling
        if matches!(mode, PostRegisterFailureMode::CloseEmbedded) {
            if let (Some(terminals), Some(terminal_id)) = (self.terminals, terminal_id) {
                let _ = terminals.close_session(terminal_id);
            }
        }
        Err(error)
    }

    fn launch(
        &self,
        mut prepared: PreparedLaunch,
        surface_mode: LaunchSurfaceMode,
    ) -> AgentSessionResult<AgentSession> {
        if surface_mode != prepared.surface_mode {
            return Err("prepared launch surface does not match the requested surface".to_string());
        }
        // A prepared launch can outlive removal. Recheck the profile before
        // Open and hold the gate until registration has committed its pin.
        let pane_account_gate = if prepared.agent_kind == AgentKind::Claude
            && matches!(surface_mode, LaunchSurfaceMode::Embedded { .. })
        {
            prepared
                .launch_account
                .as_ref()
                .filter(|account| account.pinned)
                .map(|account| {
                    let gate = crate::wallet::lock_claude_pane_accounts();
                    if !prepared.pinned_resume {
                        crate::wallet::ensure_claude_pane_launch_account(account)?;
                    }
                    Ok::<_, String>(gate)
                })
                .transpose()?
        } else {
            None
        };
        let spawned_at = SystemTime::now();
        // Keep the pinned home for status discovery. Notice proof is separate.
        let codex_launch_home = prepared
            .launch_account
            .as_ref()
            .and_then(crate::wallet::SessionAccount::codex_home);
        let codex_limit_resume = codex_terminal_notice_binding(
            prepared.agent_kind,
            prepared.lane.kind(),
            surface_mode,
            prepared.resume_cli_session_id.as_deref(),
            &prepared.launch_spec,
        );
        let watch_antigravity_conversation = prepared.agent_kind == AgentKind::Antigravity
            && google::captures_antigravity_conversation(&prepared.launch_spec);
        let resume_id_notice = resume_id_ignored_notice(
            prepared.agent_kind,
            prepared.resume_cli_session_id.as_deref(),
            &prepared.session_id,
        );
        let uncaptured_notice = resume_uncaptured_notice(
            prepared.agent_kind,
            &prepared.launch_spec,
            &prepared.session_id,
        );
        let spawned_surface = match surface_mode {
            LaunchSurfaceMode::Embedded { cols, rows } => {
                let terminals = self
                    .terminals
                    .ok_or_else(|| "the embedded terminal manager is unavailable".to_string())?;
                let project_name = prepared.project_name.take().ok_or_else(|| {
                    "the embedded terminal project name is unavailable".to_string()
                })?;
                let spec = prepared.launch_spec;
                if let Some(account) = &prepared.launch_account {
                    crate::wallet::record_launch(&prepared.session_id, account, &spec.env);
                }
                crate::agent_status::register_launch(
                    self.app,
                    &prepared.session_id,
                    prepared.agent_kind.storage_name(),
                    &spec.env,
                    &spec.env_remove,
                );
                let checked_fingerprint = prepared
                    .clean_environment
                    .then(|| {
                        spec.env
                            .iter()
                            .find(|(name, _)| name == "CLAUDE_CODE_OAUTH_TOKEN")
                            .and_then(|(_, value)| value.to_str().map(claude_token_fingerprint))
                    })
                    .flatten();
                let spawn = || {
                    // The destination must survive loss of the Open reply or
                    // of the SQLite binding commit. Store only native intent;
                    // never store the prompt or authorize a replay.
                    if prepared.clean_environment || prepared.pinned_resume {
                        let source = prepared
                            .previous_session_id
                            .as_deref()
                            .ok_or(PINNED_CLAUDE_UNSAFE)?;
                        let cli_id = prepared
                            .resume_cli_session_id
                            .as_deref()
                            .ok_or(PINNED_CLAUDE_UNSAFE)?;
                        let account = prepared
                            .launch_account
                            .as_ref()
                            .ok_or(PINNED_CLAUDE_UNSAFE)?;
                        if !self
                            .storage
                            .record_terminal_claude_open_intent(
                                cli_id,
                                source,
                                &TerminalClaudePin {
                                    account_id: account.id.clone().ok_or(PINNED_CLAUDE_UNSAFE)?,
                                    permission_mode: prepared.saved_permission_mode.clone(),
                                    subscription_only: prepared.clean_environment,
                                },
                            )
                            .map_err(|_| PINNED_CLAUDE_UNSAFE)?
                        {
                            return Err(PINNED_CLAUDE_UNSAFE.into());
                        }
                    }
                    terminal::spawn_terminal(
                        self.app.clone(),
                        terminals,
                        terminal::TerminalSpawnRequest {
                            id: Some(prepared.session_id.clone()),
                            project_id: prepared.project_id,
                            conversation_id: prepared.conversation.id.clone(),
                            project_name,
                            cwd: PathBuf::from(&prepared.cwd),
                            cols,
                            rows,
                            execution_profile: "full_access".to_string(),
                            agent_kind: Some(prepared.agent_kind.storage_name().to_string()),
                            program: Some(terminal::TerminalProgram {
                                program: spec.program,
                                args: spec.args,
                                env: spec.env,
                                env_remove: spec.env_remove,
                                clean_environment: prepared.clean_environment,
                            }),
                            shell_tab_id: None,
                            // A Claude launch waits for an unconfirmed
                            // continuation of the same conversation.
                            agent_cli_session_id: (prepared.agent_kind == AgentKind::Claude)
                                .then(|| {
                                    prepared
                                        .resume_cli_session_id
                                        .clone()
                                        .or_else(|| prepared.assigned_cli_session_id.clone())
                                })
                                .flatten(),
                            // Only a resume can have a lost continuation that
                            // an unreadable journal hides.
                            agent_resumes_cli_session: prepared.agent_kind == AgentKind::Claude
                                && prepared.resume_cli_session_id.is_some(),
                            journal_agent_open: prepared.pinned_resume,
                        },
                    )
                };
                let terminal = if prepared.pinned_resume {
                    let expected = prepared
                        .launch_account
                        .as_ref()
                        .ok_or(PINNED_CLAUDE_UNSAFE)?;
                    crate::wallet::with_current_pinned_claude_account(expected, |current| {
                        if prepared.clean_environment
                            && !checked_fingerprint.is_some_and(|checked| {
                                claude::terminal_subscription_credential_matches(current, checked)
                            })
                        {
                            return Err(PINNED_CLAUDE_UNSAFE.into());
                        }
                        // A shared history link can change during the usage check.
                        let (directory, _) = current
                            .claude_credential_location()
                            .ok_or(PINNED_CLAUDE_UNSAFE)?;
                        if !prepared
                            .resume_cli_session_id
                            .as_deref()
                            .is_some_and(|cli_id| {
                                claude_transcript_exists(
                                    &directory,
                                    Path::new(&prepared.cwd),
                                    cli_id,
                                )
                            })
                        {
                            return Err(PINNED_CLAUDE_UNSAFE.into());
                        }
                        spawn()
                    })?
                } else {
                    spawn()?
                };
                SpawnedSurface {
                    terminal_id: Some(terminal.id),
                    pid: terminal.pid,
                }
            }
            LaunchSurfaceMode::Ghostty => {
                ghostty::launch(&prepared.launch_spec, Path::new(&prepared.cwd))?;
                SpawnedSurface {
                    terminal_id: None,
                    pid: 0,
                }
            }
        };
        let session_mode = surface_mode.session_mode();
        let session = match self.manager.register_reserved_external(
            self.app.clone(),
            self.storage,
            prepared.session_id.clone(),
            prepared.agent_kind,
            prepared.lane,
            session_mode,
            prepared.ponytail_mode,
            prepared.claude_subscription_proxy,
            prepared.cwd,
            prepared.project_id,
            spawned_surface.pid,
            prepared.permission_mode,
            prepared.saved_permission_mode,
            prepared.session_proxy.take(),
            prepared.previous_session_id.as_deref(),
            prepared.launch_account.as_ref(),
            prepared.clean_environment,
            &prepared.conversation,
            prepared
                .resume_cli_session_id
                .as_deref()
                .or(prepared.assigned_cli_session_id.as_deref()),
            spawned_at,
        ) {
            Ok(session) => session,
            Err(error) => {
                if let (Some(terminals), Some(terminal_id)) =
                    (self.terminals, spawned_surface.terminal_id.as_deref())
                {
                    let _ = terminals.close_session(terminal_id);
                }
                return Err(error);
            }
        };
        #[cfg(unix)]
        if prepared.clean_environment || prepared.pinned_resume {
            if let (Some(terminals), Some(id)) =
                (self.terminals, spawned_surface.terminal_id.as_deref())
            {
                terminals.settle_unconfirmed_open(id);
            }
        }
        drop(pane_account_gate);
        prepared.guard.disarm();
        let session = if prepared.apply_title_state {
            match self
                .manager
                .apply_title_state(self.storage, &session.id, prepared.title_state)
            {
                Ok(session) => session,
                Err(error) => {
                    return self.post_register_failure(
                        prepared.post_register_failure_mode,
                        spawned_surface.terminal_id.as_deref(),
                        error,
                    );
                }
            }
        } else {
            session
        };
        if let Err(error) = tag_session_conversation(
            self.app,
            self.manager,
            &prepared.session_id,
            prepared.conversation.id.as_deref(),
            prepared.conversation.title.as_deref(),
            prepared.conversation.model.as_deref(),
            prepared
                .resume_cli_session_id
                .as_deref()
                .or(prepared.assigned_cli_session_id.as_deref()),
        ) {
            return self.post_register_failure(
                prepared.post_register_failure_mode,
                spawned_surface.terminal_id.as_deref(),
                error,
            );
        }
        if prepared.initial_prompt_marks_activity {
            if let Some(conversation_id) = prepared.conversation.id.as_deref() {
                if let Err(error) = self.storage.touch_conversation(conversation_id) {
                    eprintln!("failed to update conversation activity: {error}");
                }
                if let Err(error) = terminal::emit_conversation_activity(self.app, conversation_id)
                {
                    eprintln!("failed to emit conversation activity: {error}");
                }
            }
        }
        if let Some(binding) = codex_limit_resume {
            if let Ok(managed) = self.manager.get(&prepared.session_id) {
                let _ = managed.codex_limit_resume.set(binding);
            }
        }
        let discover_session = match prepared.discovery_mode {
            SessionDiscoveryMode::Always => true,
            SessionDiscoveryMode::FreshOnly => prepared.resume_cli_session_id.is_none(),
        };
        if adapter_for(prepared.agent_kind).requires_session_discovery() && discover_session {
            spawn_codex_session_discovery(
                self.app.clone(),
                self.manager.clone(),
                prepared.session_id.clone(),
                PathBuf::from(&session.cwd),
                spawned_at,
                codex_launch_home,
            );
        }
        if let Some(notice) = resume_id_notice {
            let _ = self.app.emit(notice.event, notice.payload);
        }
        if let Some(notice) = uncaptured_notice {
            let _ = self.app.emit(notice.event, notice.payload);
        }
        if watch_antigravity_conversation {
            spawn_antigravity_conversation_watch(
                self.app.clone(),
                self.manager.clone(),
                prepared.session_id.clone(),
            );
        }
        match surface_mode {
            LaunchSurfaceMode::Embedded { .. } => spawn_embedded_lifecycle(
                self.app.clone(),
                self.manager.clone(),
                self.terminals
                    .expect("embedded launches require a terminal manager")
                    .clone(),
                prepared.session_id,
            ),
            LaunchSurfaceMode::Ghostty => {
                spawn_ghostty_lifecycle(self.app.clone(), self.manager.clone(), prepared.session_id)
            }
        }
        self.manager.snapshot(&session.id)
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_terminal_create(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    terminals: tauri::State<'_, TerminalManager>,
    storage: tauri::State<'_, Storage>,
    preferences: tauri::State<'_, PreferencesManager>,
    sidecar: tauri::State<'_, SidecarManager>,
    agent_kind: AgentKind,
    lane: SessionLane,
    cwd: String,
    project_id: Option<i64>,
    conversation_id: Option<String>,
    conversation_title: Option<String>,
    model: Option<String>,
    permission_mode: Option<String>,
    initial_prompt: Option<String>,
    resume_cli_session_id: Option<String>,
    resume_missing: Option<ResumeMissing>,
    background_restore: Option<bool>,
    previous_session_id: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    title_state: Option<AgentSessionTitleState>,
    account_id: Option<String>,
    limit_continuation: Option<LimitContinuation>,
    limit_refusal_uuid: Option<String>,
    automatic: Option<bool>,
) -> AgentSessionResult<AgentSession> {
    let surface_mode = LaunchSurfaceMode::Embedded {
        cols: cols.unwrap_or(100),
        rows: rows.unwrap_or(24),
    };
    // Reject simultaneous replacements of this native conversation. Do not
    // hold an asynchronous preflight against unrelated panes.
    let resume = if agent_kind == AgentKind::Claude {
        resume_cli_session_id
            .as_deref()
            .map(|cli_id| ClaudePaneResumeClaim::take(cli_id, previous_session_id.as_deref()))
            .transpose()?
    } else {
        None
    };
    let launcher = SessionLauncher {
        app: &app,
        manager: manager.inner(),
        terminals: Some(terminals.inner()),
        storage: storage.inner(),
        preferences: preferences.inner(),
        sidecar: sidecar.inner(),
    };
    if agent_kind == AgentKind::Claude && background_restore == Some(true) {
        if let Some(cli_id) = resume_cli_session_id.as_deref() {
            let pending = storage
                .terminal_claude_open_intent(cli_id)
                .map_err(|_| PINNED_CLAUDE_UNSAFE)?;
            if pending.is_some() {
                return Err(terminal::UNCONFIRMED_OPEN_ERROR.into());
            }
        }
    }
    let source = if let Some(continuation) = limit_continuation {
        let old_id = previous_session_id
            .as_deref()
            .ok_or("The source terminal is missing.")?;
        let old = manager.get(old_id)?.snapshot();
        check_limit_continuation_route(old.agent_kind, agent_kind)?;
        if old.mode != SessionMode::TerminalEmbedded
            || old.lane_kind != SessionLaneKind::ClaudeSubscription
            || old.status != "running"
            || old.cwd != cwd
            || old.project_id != project_id
            || old.conversation_id != conversation_id
            || old.cli_session_id != resume_cli_session_id
            || old.account_id.as_deref().unwrap_or("system")
                == account_id.as_deref().unwrap_or("system")
        {
            return Err(
                "The source Claude terminal does not match the requested continuation.".into(),
            );
        }
        let refusal = limit_refusal_uuid
            .as_deref()
            .ok_or("The source refusal is missing.")?;
        let automatic_expected = continuation == LimitContinuation::ResumeAndContinue;
        if automatic_expected != automatic.unwrap_or(false) {
            return Err("The continuation mode does not match the request.".into());
        }
        preferences.with_limit_commit_permission(automatic_expected, || Ok(()))?;
        let managed = manager.get(old_id)?;
        let (input, turn) = {
            let mut state = managed
                .terminal_limit
                .lock()
                .map_err(|_| "Terminal limit lock is poisoned")?;
            let limit = state
                .as_mut()
                .filter(|limit| {
                    limit.event.agent_kind == AgentKind::Claude
                        && limit.event.refusal_uuid == refusal
                        && Some(limit.event.cli_session_id.as_str())
                            == old.cli_session_id.as_deref()
                        && (!limit.event.restart_attempted
                            || (!automatic_expected && limit.event.manual_resume_available))
                })
                .ok_or("The current refusal is unavailable or was already attempted.")?;
            let input = limit
                .input
                .ok_or("Could not confirm the terminal input state.")?;
            limit.preflight_claude_restart(
                || limit_turn_status(&app, &old.id),
                &old,
                automatic_expected,
                crate::wallet::recorded_claude_projects(old_id).as_deref(),
            )?;
            (input, limit.turn)
        };
        let destination = crate::wallet::claude_limit_destination(
            account_id
                .as_deref()
                .ok_or("Missing destination account.")?,
        )?;
        Some((old, refusal, automatic_expected, input, turn, destination))
    } else {
        None
    };
    let prepared = launcher
        .prepare(SessionRequest {
            agent_kind,
            lane,
            lane_credential_mode: LaneCredentialMode::Resolve,
            permission_mode_source: PermissionModeSource::Requested(permission_mode),
            cwd,
            project_id,
            conversation: ConversationTag {
                id: conversation_id,
                title: conversation_title,
                model,
            },
            surface_mode,
            initial_prompt,
            resume_cli_session_id,
            resume_missing: resume_missing.unwrap_or_default(),
            previous_session_id,
            title_state,
            account_id,
            limit_continuation,
            validate_conversation: true,
            apply_title_state: true,
            touch_conversation_activity: true,
            discovery_mode: SessionDiscoveryMode::FreshOnly,
            post_register_failure_mode: PostRegisterFailureMode::LeaveRunning,
        })
        .await?;
    if let Some(claim) = &resume {
        // Preparation may resolve an old saved launch to a newer binding.
        claim.set_prepared_source(prepared.previous_session_id.as_deref());
    }
    let _destination_hold = if let Some((old, refusal, automatic, input, turn, destination)) =
        source
    {
        // The launch uses this same account directory. Require the target to
        // see this refusal, not just a file with a matching session id.
        let directory = prepared
            .launch_spec
            .env
            .iter()
            .find(|(key, _)| key == "CLAUDE_CONFIG_DIR")
            .map(|(_, value)| PathBuf::from(value))
            .ok_or(RESUME_TRANSCRIPT_MISSING_ERROR)?;
        let target_path = claude_limit_transcript(
            &directory.join("projects"),
            Path::new(&old.cwd),
            old.cli_session_id
                .as_deref()
                .ok_or(RESUME_TRANSCRIPT_MISSING_ERROR)?,
        )
        .ok_or(RESUME_TRANSCRIPT_MISSING_ERROR)?;
        let checked_fingerprint = prepared
            .launch_spec
            .env
            .iter()
            .find(|(key, _)| key == "CLAUDE_CODE_OAUTH_TOKEN")
            .and_then(|(_, value)| value.to_str().map(claude_token_fingerprint))
            .ok_or("The checked destination credential is missing.")?;
        let old_id = old.id.clone();
        let refusal = refusal.to_string();
        let app = app.clone();
        let sessions = manager.inner().clone();
        let terminals = terminals.inner().clone();
        Some(tauri::async_runtime::spawn_blocking(move || {
            let hold = crate::wallet::hold_claude_pane_destination(destination.id());
            let session = sessions.get(&old_id)?;
            let current = session.snapshot();
            if current.status != "running"
                || current.cli_session_id != old.cli_session_id
                || session.closing.swap(true, Ordering::SeqCst)
            {
                return Err("The source terminal is no longer available.".to_string());
            }
            let result = (|| {
                terminals.check_isolated_launch(&app.package_info().version.to_string())?;
                let rows = claude_limit::read_restart_tail(&target_path)
                    .map_err(|_| RESUME_TRANSCRIPT_MISSING_ERROR.to_string())?;
                let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or_default();
                if claude_limit::current_refusal(
                    &rows,
                    current.cli_session_id.as_deref().unwrap_or_default(),
                    &refusal,
                    0,
                    now,
                )
                .is_none()
                {
                    return Err(RESUME_TRANSCRIPT_MISSING_ERROR.to_string());
                }
                crate::wallet::with_current_claude_limit_destination(&destination, &old_id, |account, projects| {
                    if account.claude_credential_location().as_ref().map(|(path, _)| path) != Some(&directory)
                        || !claude::terminal_subscription_credential_matches(account, checked_fingerprint)
                    {
                        return Err("The destination login changed. The current pane stays open.".into());
                    }
                    let limits = sessions.terminal_account_limits.lock().map_err(|_| "Terminal limits lock is poisoned")?;
                    // Order the wallet, opt-in, and input against the stop.
                    app.state::<PreferencesManager>().with_limit_commit_permission(automatic, || {
                        let _input = terminals.reserve_input_for_commit(&old_id, input)
                            .ok_or("Terminal input changed. The current pane stays open.")?;
                        let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or_default();
                        if limits.get(destination.id()).is_some_and(|until| *until > now) {
                            return Err("The destination account is at its limit. The current pane stays open.".into());
                        }
                        with_current_limit_refusal(
                            || limit_turn_status(&app, &current.id), &current, &refusal, automatic, turn, projects,
                            || sessions.kill(&app, &terminals, &old_id).map(|_| ()),
                        )
                    })
                })?;
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                while terminals.session(&old_id)?.status == "running" {
                    if std::time::Instant::now() >= deadline {
                        return Err("The old session did not stop in time.".to_string());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                Ok(())
            })();
            if result.is_err() {
                session.closing.store(false, Ordering::SeqCst);
            }
            if matches!(&result, Err(error) if error == LIMIT_PARTIAL_OUTPUT) {
                if let Ok(mut state) = session.terminal_limit.lock() {
                    if let Some(limit) = state.as_mut().filter(|limit| {
                        limit.event.refusal_uuid == refusal
                            && Some(limit.event.cli_session_id.as_str()) == current.cli_session_id.as_deref()
                            && limit.event.restart_attempted
                    }) {
                        limit.offer_manual_resume_after_partial_output();
                    }
                }
            }
            result.map(|()| hold)
        })
        .await
        .map_err(|error| format!("failed to stop the agent session: {error}"))??)
    } else {
        None
    };
    launcher.launch(prepared, surface_mode)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_terminal_duplicate(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    terminals: tauri::State<'_, TerminalManager>,
    storage: tauri::State<'_, Storage>,
    preferences: tauri::State<'_, PreferencesManager>,
    sidecar: tauri::State<'_, SidecarManager>,
    session_id: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> AgentSessionResult<AgentSession> {
    let source = manager.get(&session_id)?;
    let snapshot = source.snapshot();
    if snapshot.mode != SessionMode::TerminalEmbedded {
        return Err("only built-in agent terminals can be split".to_string());
    }
    let surface_mode = LaunchSurfaceMode::Embedded {
        cols: cols.unwrap_or(100),
        rows: rows.unwrap_or(24),
    };
    let launcher = SessionLauncher {
        app: &app,
        manager: manager.inner(),
        terminals: Some(terminals.inner()),
        storage: storage.inner(),
        preferences: preferences.inner(),
        sidecar: sidecar.inner(),
    };
    let prepared = launcher
        .prepare(SessionRequest {
            agent_kind: snapshot.agent_kind,
            lane: source.lane.clone(),
            lane_credential_mode: LaneCredentialMode::Rehydrate {
                required: source.credentials_rehydrated,
            },
            permission_mode_source: PermissionModeSource::Inherited(
                source.saved_permission_mode.clone(),
            ),
            cwd: snapshot.cwd,
            project_id: snapshot.project_id,
            conversation: ConversationTag {
                id: snapshot.conversation_id,
                title: snapshot.conversation_title,
                model: snapshot.model,
            },
            surface_mode,
            initial_prompt: None,
            resume_cli_session_id: None,
            resume_missing: ResumeMissing::StartFresh,
            previous_session_id: None,
            title_state: None,
            account_id: None,
            limit_continuation: None,
            validate_conversation: false,
            apply_title_state: false,
            touch_conversation_activity: false,
            discovery_mode: SessionDiscoveryMode::Always,
            post_register_failure_mode: PostRegisterFailureMode::CloseEmbedded,
        })
        .await?;
    launcher.launch(prepared, surface_mode)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_ghostty_launch(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    storage: tauri::State<'_, Storage>,
    preferences: tauri::State<'_, PreferencesManager>,
    sidecar: tauri::State<'_, SidecarManager>,
    agent_kind: AgentKind,
    lane: SessionLane,
    cwd: String,
    project_id: Option<i64>,
    conversation_id: Option<String>,
    conversation_title: Option<String>,
    model: Option<String>,
    permission_mode: Option<String>,
    resume_cli_session_id: Option<String>,
    title_state: Option<AgentSessionTitleState>,
) -> AgentSessionResult<AgentSession> {
    let surface_mode = LaunchSurfaceMode::Ghostty;
    let launcher = SessionLauncher {
        app: &app,
        manager: manager.inner(),
        terminals: None,
        storage: storage.inner(),
        preferences: preferences.inner(),
        sidecar: sidecar.inner(),
    };
    let prepared = launcher
        .prepare(SessionRequest {
            agent_kind,
            lane,
            lane_credential_mode: LaneCredentialMode::Resolve,
            permission_mode_source: PermissionModeSource::Requested(permission_mode),
            cwd,
            project_id,
            conversation: ConversationTag {
                id: conversation_id,
                title: conversation_title,
                model,
            },
            surface_mode,
            initial_prompt: None,
            resume_cli_session_id,
            resume_missing: ResumeMissing::StartFresh,
            previous_session_id: None,
            title_state,
            account_id: None,
            limit_continuation: None,
            validate_conversation: true,
            apply_title_state: true,
            touch_conversation_activity: false,
            discovery_mode: SessionDiscoveryMode::FreshOnly,
            post_register_failure_mode: PostRegisterFailureMode::LeaveRunning,
        })
        .await?;
    launcher.launch(prepared, surface_mode)
}

fn project_name(
    storage: &Storage,
    project_id: Option<i64>,
    cwd: &Path,
) -> AgentSessionResult<String> {
    if let Some(project_id) = project_id {
        return storage
            .get_project(project_id)
            .map(|project| project.name)
            .map_err(|error| error.to_string());
    }
    Ok(cwd
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Agent session")
        .to_string())
}

fn validate_conversation_tag(
    conversation_id: &Option<String>,
    conversation_title: &Option<String>,
    model: &Option<String>,
) -> AgentSessionResult<()> {
    let supplied = [
        conversation_id.is_some(),
        conversation_title.is_some(),
        model.is_some(),
    ];
    if supplied.iter().any(|value| *value) && !supplied.iter().all(|value| *value) {
        return Err("conversation id, title, and model must be supplied together".to_string());
    }
    Ok(())
}

fn tag_session_conversation(
    app: &AppHandle,
    manager: &AgentSessionManager,
    session_id: &str,
    conversation_id: Option<&str>,
    conversation_title: Option<&str>,
    model: Option<&str>,
    cli_session_id: Option<&str>,
) -> AgentSessionResult<()> {
    let managed = manager.get(session_id)?;
    if let Some(cli_session_id) = cli_session_id {
        managed.set_cli_session_id(cli_session_id);
    }
    let (Some(conversation_id), Some(conversation_title), Some(model)) =
        (conversation_id, conversation_title, model)
    else {
        managed.persist(app);
        return Ok(());
    };
    managed.tag_conversation(conversation_id, conversation_title, model);
    managed.persist(app);
    Ok(())
}

fn shutdown_owned_proxy(session_proxy: &Option<SessionProxyContext>) {
    if let Some(proxy) = session_proxy {
        if proxy.shutdown_on_exit {
            if let Some(sidecar) = &proxy.sidecar {
                sidecar.shutdown();
            }
        }
        if let Some(codex_home) = &proxy.nested_codex_home {
            codex::remove_nested_home(codex_home);
        }
    }
}

// Claude accepts a pre-assigned interactive session id, so fresh Claude and
// GLM and Grok terminals are resumable from the start. Codex has no such flag;
// its id comes from rollout-file discovery instead.
fn assigned_interactive_cli_session_id(
    agent_kind: AgentKind,
    resume_cli_session_id: Option<&str>,
) -> Option<String> {
    adapter_for(agent_kind)
        .assigned_interactive_session_id(resume_cli_session_id)
        .then(new_uuid_v4)
}

const CODEX_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(120);
const CODEX_DISCOVERY_INTERVAL: Duration = Duration::from_millis(750);

fn spawn_codex_session_discovery(
    app: AppHandle,
    manager: AgentSessionManager,
    session_id: String,
    cwd: PathBuf,
    spawned_at: SystemTime,
    launch_home: Option<PathBuf>,
) {
    thread::spawn(move || {
        let deadline = Instant::now() + CODEX_DISCOVERY_TIMEOUT;
        loop {
            let Ok(session) = manager.get(&session_id) else {
                return;
            };
            if session.snapshot().cli_session_id.is_some()
                || session.finished.load(Ordering::SeqCst)
            {
                return;
            }
            let candidates = codex::discover_session_ids(&cwd, spawned_at, launch_home.as_deref());
            if claim_cli_session_id(&app, &manager, &session_id, &candidates) {
                return;
            }
            if Instant::now() >= deadline {
                return;
            }
            thread::sleep(CODEX_DISCOVERY_INTERVAL);
        }
    });
}

const AGENT_RESUME_ID_IGNORED_EVENT: &str = "agent-resume-id-ignored";

/// The event that tells the user a launch dropped its saved resume id.
#[derive(Debug, PartialEq)]
struct ResumeIdIgnoredNotice {
    event: &'static str,
    payload: serde_json::Value,
}

/// The notice an agy launch owes the user when its saved id never reaches
/// agy, so the pane is a new conversation. The launcher emits it after a
/// successful spawn.
fn resume_id_ignored_notice(
    agent_kind: AgentKind,
    resume_cli_session_id: Option<&str>,
    session_id: &str,
) -> Option<ResumeIdIgnoredNotice> {
    (agent_kind == AgentKind::Antigravity
        && google::antigravity_resume_id_is_ignored(resume_cli_session_id))
    .then(|| ResumeIdIgnoredNotice {
        event: AGENT_RESUME_ID_IGNORED_EVENT,
        payload: serde_json::json!({ "sessionId": session_id }),
    })
}

const AGENT_RESUME_UNCAPTURED_EVENT: &str = "agent-resume-uncaptured";

/// The notice an agy launch owes the user when it opens without `--settings`,
/// so the conversation id is not saved and the pane may not resume later.
fn resume_uncaptured_notice(
    agent_kind: AgentKind,
    launch_spec: &LaunchSpec,
    session_id: &str,
) -> Option<ResumeIdIgnoredNotice> {
    (agent_kind == AgentKind::Antigravity && google::antigravity_launch_is_uncaptured(launch_spec))
        .then(|| ResumeIdIgnoredNotice {
            event: AGENT_RESUME_UNCAPTURED_EVENT,
            payload: serde_json::json!({ "sessionId": session_id }),
        })
}

const ANTIGRAVITY_STATE_INTERVAL: Duration = Duration::from_millis(750);

/// Keeps the CLI session id of an agy pane on the conversation that the pane
/// shows, as its title command reports it. The id changes when the user
/// switches conversation inside agy, for example with /resume or /fork. An
/// agy without the title command never writes the file, and the id stays.
fn spawn_antigravity_conversation_watch(
    app: AppHandle,
    manager: AgentSessionManager,
    session_id: String,
) {
    let path = google::antigravity_state_path(&session_id);
    thread::spawn(move || {
        let mut reported: Option<String> = None;
        loop {
            let Ok(session) = manager.get(&session_id) else {
                break;
            };
            let finished = session.finished.load(Ordering::SeqCst);
            let id = google::read_antigravity_conversation_id(&path);
            if let Some(id) = id.filter(|id| reported.as_ref() != Some(id)) {
                adopt_cli_session_id(&app, &session, &id);
                reported = Some(id);
            }
            if finished {
                break;
            }
            thread::sleep(ANTIGRAVITY_STATE_INTERVAL);
        }
        google::remove_antigravity_state(&path);
    });
}

fn adopt_cli_session_id(app: &AppHandle, session: &ManagedAgentSession, id: &str) {
    if session.snapshot().cli_session_id.as_deref() == Some(id) {
        return;
    }
    session.set_cli_session_id(id);
    session.persist(app);
    let model = session.snapshot().model.unwrap_or_default();
    session.emit(
        app,
        AgentEvent::SessionInit {
            cli_session_id: id.to_string(),
            model,
        },
    );
}

// The claim runs under the sessions lock so two concurrent Codex spawns in
// the same folder never adopt the same discovered rollout id.
fn claim_cli_session_id(
    app: &AppHandle,
    manager: &AgentSessionManager,
    session_id: &str,
    candidates: &[String],
) -> bool {
    if candidates.is_empty() {
        return false;
    }
    let claimed = {
        let sessions = manager
            .sessions
            .lock()
            .expect("agent sessions lock poisoned");
        let used = sessions
            .values()
            .filter_map(|session| session.snapshot().cli_session_id)
            .collect::<std::collections::HashSet<_>>();
        let Some(candidate) = candidates
            .iter()
            .find(|candidate| !used.contains(*candidate))
        else {
            return false;
        };
        let Some(managed) = sessions.get(session_id).cloned() else {
            return false;
        };
        managed.set_cli_session_id(candidate);
        managed
    };
    claimed.persist(app);
    let model = claimed.snapshot().model.unwrap_or_default();
    claimed.emit(
        app,
        AgentEvent::SessionInit {
            cli_session_id: claimed.snapshot().cli_session_id.unwrap_or_default(),
            model,
        },
    );
    true
}

fn prepare_nested_codex_home(
    agent_kind: AgentKind,
    session_proxy: &mut Option<SessionProxyContext>,
    session_id: &str,
) -> AgentSessionResult<()> {
    let Some(proxy) = session_proxy.as_mut() else {
        return Ok(());
    };
    if !adapter_for(agent_kind).supports_nested_codex_home(proxy.shutdown_on_exit) {
        return Ok(());
    }
    let codex_home = codex::prepare_nested_home(proxy.port, session_id)?;
    proxy.nested_codex_home = Some(codex_home);
    Ok(())
}

fn spawn_embedded_lifecycle(
    app: AppHandle,
    manager: AgentSessionManager,
    terminals: TerminalManager,
    session_id: String,
) {
    thread::spawn(move || loop {
        match terminals.session(&session_id) {
            Ok(terminal) if terminal.status == "running" => {
                thread::sleep(Duration::from_millis(250));
            }
            Ok(terminal) => {
                let agent = manager.get(&session_id).ok();
                // A clean exit (`/exit`) continues the pane in a plain shell.
                // The shell starts before `finish`, so `terminal_continued`
                // reaches the webview before `SessionExited`.
                let halv_stopped = terminals.halv_stopped(&session_id)
                    || agent
                        .as_ref()
                        .is_some_and(|session| session.closing.load(Ordering::SeqCst));
                if terminal::clean_self_exit(&terminal, halv_stopped) {
                    if let Err(error) = terminal::continue_with_shell(&app, &terminals, &session_id)
                    {
                        eprintln!("agent pane could not continue in a shell: {error}");
                    }
                }
                if let Some(session) = agent {
                    session.finish(&app, terminal.exit_code, terminal.status == "failed");
                }
                break;
            }
            Err(_) => {
                if let Ok(session) = manager.get(&session_id) {
                    session.finish(&app, None, true);
                }
                break;
            }
        }
    });
}

fn spawn_ghostty_lifecycle(app: AppHandle, manager: AgentSessionManager, session_id: String) {
    thread::spawn(move || loop {
        thread::sleep(TERMINAL_SAVINGS_POLL_INTERVAL);
        let Ok(session) = manager.get(&session_id) else {
            break;
        };
        if session.finished.load(Ordering::SeqCst) {
            break;
        }
        if !ghostty::is_running() {
            session.finish(&app, Some(0), false);
            break;
        }
    });
}

/// The upstream URLs that the lanes send to the shared Halv Engine in
/// `X-Headroom-Base-Url`, without the base URLs of single sessions. The
/// engine puts their hosts in its allowlist when it starts.
pub(crate) fn engine_upstream_urls() -> Vec<String> {
    claude::engine_upstreams()
}

/// The `X-Headroom-Base-Url` upstream that only this session sends: the
/// base URL of a Claude API key lane. Other lanes send only the upstreams of
/// `engine_upstream_urls`.
fn session_engine_upstream(lane: &SessionLane) -> Option<&str> {
    match lane {
        SessionLane::ClaudeApiKey { base_url, .. } => {
            Some(claude::claude_api_key_upstream(base_url.as_deref()))
        }
        SessionLane::ClaudeSubscription
        | SessionLane::CodexChatGpt { .. }
        | SessionLane::ZaiGlm { .. }
        | SessionLane::GrokApiKey { .. }
        | SessionLane::KimiApiKey { .. }
        | SessionLane::KimiSubscription
        | SessionLane::Custom { .. } => None,
    }
}

async fn session_proxy_context(
    agent_kind: AgentKind,
    lane: &SessionLane,
    sidecar: &SidecarManager,
) -> AgentSessionResult<Option<SessionProxyContext>> {
    let custom_codex_api_key = matches!(
        (agent_kind, lane),
        (AgentKind::Codex, SessionLane::Custom { env })
            if env
                .iter()
                .rev()
                .find(|(name, _)| name == "OPENAI_API_KEY")
                .is_some_and(|(_, value)| !value.trim().is_empty())
    );
    // The Claude subscription lane stays in this list also while its opt-in
    // is off: its nested Codex home routes the JEV Codex workers through
    // the engine and measures them. Only its own Anthropic traffic follows
    // the opt-in (`claude::apply_lane_environment`).
    let requires_shared_proxy = custom_codex_api_key
        || matches!(
            (agent_kind, lane),
            (
                AgentKind::Codex,
                SessionLane::CodexChatGpt { proxied: true }
            ) | (
                AgentKind::Claude | AgentKind::Zai,
                SessionLane::ClaudeSubscription
                    | SessionLane::ClaudeApiKey { .. }
                    | SessionLane::ZaiGlm { .. }
                    | SessionLane::Custom { .. }
            ) | (AgentKind::Grok, SessionLane::GrokApiKey { .. })
                | (AgentKind::Acp, SessionLane::Custom { .. })
        );
    if !sidecar.is_enabled() {
        // The Halv Engine is off: no engine starts, Kimi's isolated engine
        // included. A lane that used the shared engine still gets a direct
        // context, so the nested Codex home keeps measuring JEV workers.
        return Ok(requires_shared_proxy.then(SessionProxyContext::direct));
    }
    if let Some(upstream) = adapter_for(agent_kind).isolated_proxy_upstream(lane) {
        let isolated = sidecar
            .start_isolated_upstream(SidecarUpstream::OpenAi(upstream.to_string()))
            .await?;
        let port = isolated.port();
        return Ok(Some(SessionProxyContext {
            sidecar: Some(isolated),
            port: Some(port),
            shutdown_on_exit: true,
            nested_codex_home: None,
        }));
    }
    if !requires_shared_proxy {
        return Ok(None);
    }
    // The engine rejects an `X-Headroom-Base-Url` host that is not in the
    // allowlist of its process. A new session base URL joins that list only
    // at the next engine start (`SidecarManager::register_upstream`). Until
    // then the lane goes direct, so its requests never get an HTTP 400.
    let session_upstream = session_engine_upstream(lane);
    if let Some(upstream) = session_upstream {
        sidecar.register_upstream(upstream);
    }
    let Some(port) = shared_proxy_port_or_direct(agent_kind, sidecar.ensure_ready().await)? else {
        eprintln!("The Halv Engine is not ready; the ACP agent starts direct");
        return Ok(Some(SessionProxyContext::direct()));
    };
    if session_upstream.is_some_and(|upstream| !sidecar.admits_upstream(upstream)) {
        eprintln!(
            "The Halv Engine does not accept the base URL of this session yet; \
             the session goes direct until the next engine start"
        );
        return Ok(Some(SessionProxyContext::direct()));
    }
    Ok(Some(SessionProxyContext {
        sidecar: Some(sidecar.clone()),
        port: Some(port),
        shutdown_on_exit: false,
        nested_codex_home: None,
    }))
}

#[cfg(test)]
fn kimi_isolated_upstream(lane: &SessionLane) -> Option<&'static str> {
    adapter_for(AgentKind::Kimi).isolated_proxy_upstream(lane)
}

/// The subscription opt-in a launch passes to its adapter. Missing or
/// unreadable preferences keep the subscription out of the engine without
/// failing the launch of the lanes that never read this.
fn launch_claude_subscription_proxy(preferences: Option<&PreferencesManager>) -> bool {
    preferences
        .and_then(|preferences| preferences.effective_claude_subscription_proxy().ok())
        .unwrap_or(false)
}

/// The engine port of a shared lane, or `None` when the lane starts direct.
/// An ACP agent may speak neither the Anthropic nor the OpenAI format (e.g.
/// `gemini --experimental-acp`), and it started direct before the engine
/// routed ACP. A broken or unready engine must not stop it from starting.
fn shared_proxy_port_or_direct(
    agent_kind: AgentKind,
    status: SidecarStatus,
) -> AgentSessionResult<Option<u16>> {
    match shared_proxy_port_from_status(agent_kind, status) {
        Ok(port) => Ok(Some(port)),
        Err(_) if agent_kind == AgentKind::Acp => Ok(None),
        Err(error) => Err(error),
    }
}

fn shared_proxy_port_from_status(
    agent_kind: AgentKind,
    status: SidecarStatus,
) -> AgentSessionResult<u16> {
    if let Some(port) = halv_managed_listener_port(&status) {
        return Ok(port);
    }

    match status {
        SidecarStatus::Running { port, .. } => Err(format!(
            "refusing to route {} credentials through an unmanaged listener on port {port}",
            agent_kind.display_name()
        )),
        SidecarStatus::NotInstalled { install_hint, .. } => Err(install_hint),
        SidecarStatus::Error { message, .. } => Err(message),
        SidecarStatus::Installing { .. } | SidecarStatus::Starting { .. } => {
            Err("Headroom is not ready for the proxied agent lane".to_string())
        }
        SidecarStatus::Off { .. } => Err(crate::sidecar::ENGINE_OFF_MESSAGE.to_string()),
    }
}

// Resume display after a webview reload, never a provider request. The
// handoff claim owns the prompt until the turn returns, after its reply commits.
// While it holds, Send, Retry and Edit of the conversation stay off.
#[tauri::command]
pub fn agent_session_pending_handoff(
    manager: tauri::State<'_, AgentSessionManager>,
    conversation_id: String,
) -> Option<PendingHandoffDescriptor> {
    manager.pending_handoff(&conversation_id)
}

#[tauri::command]
pub fn agent_session_list(
    manager: tauri::State<'_, AgentSessionManager>,
) -> AgentSessionResult<Vec<AgentSession>> {
    let mut rows = manager.list();
    let codex_counts = rows
        .iter()
        .filter(|row| {
            row.agent_kind == AgentKind::Codex
                && row.status == "running"
                && row.mode == SessionMode::TerminalEmbedded
        })
        .filter_map(|row| row.cli_session_id.clone())
        .fold(HashMap::<String, usize>::new(), |mut counts, id| {
            *counts.entry(id).or_default() += 1;
            counts
        });
    for row in &mut rows {
        if row.status != "running"
            || row.mode != SessionMode::TerminalEmbedded
            || !matches!(row.agent_kind, AgentKind::Claude | AgentKind::Codex)
        {
            continue;
        }
        let Ok(managed) = manager.get(&row.id) else {
            continue;
        };
        if row.agent_kind == AgentKind::Codex {
            // Serialize a list recheck with publication of the same pane's proof.
            let Ok(mut observed) = managed.terminal_limit.lock() else {
                continue;
            };
            let Some(limit) = observed
                .as_mut()
                .filter(|limit| limit.event.agent_kind == AgentKind::Codex)
            else {
                continue;
            };
            if codex_counts.get(&limit.event.cli_session_id) == Some(&1)
                && codex_limit_still_current(row, &limit.event, limit.rollout.as_deref())
            {
                row.terminal_limit_refusal = Some(limit.event.clone());
            } else if row.cli_session_id.as_deref() == Some(limit.event.cli_session_id.as_str()) {
                // The list can be the only read that sees an incomplete append.
                // Ask the watcher to publish the next proof even if it is unchanged.
                if !limit.event.proof_lost {
                    if let Some(rollout) = &limit.rollout {
                        rollout.request_notice_refresh();
                    }
                }
                row.terminal_limit_refusal = Some(transcript_watcher::withdraw_codex_limit(limit));
            }
            continue;
        }
        let observed = managed
            .terminal_limit
            .lock()
            .ok()
            .and_then(|limit| limit.as_ref().map(|limit| limit.event.clone()));
        let Some(event) = observed else {
            continue;
        };
        if event.agent_kind != row.agent_kind
            || row.cli_session_id.as_deref() != Some(event.cli_session_id.as_str())
        {
            continue;
        }
        let current = read_current_limit_refusal(
            row,
            &event.refusal_uuid,
            crate::wallet::recorded_claude_projects(&row.id).as_deref(),
        )
        .is_ok();
        if current {
            row.terminal_limit_refusal = Some(event);
        }
    }
    Ok(rows)
}

/// The Claude Code and Codex sessions started in `cwd` outside Halv, newest
/// first. It reads the CLI history folders on a blocking thread and never
/// writes to them.
#[tauri::command]
pub async fn agent_import_sessions_list(
    app: AppHandle,
    cwd: String,
) -> AgentSessionResult<session_import::ImportableSessionList> {
    let cwd = PathBuf::from(cwd.trim());
    if !cwd.is_absolute() {
        return Err("The project folder must be an absolute path.".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let open_sessions = app
            .state::<Storage>()
            .agent_session_conversations_by_cli_session()
            .map_err(|error| error.to_string())?;
        Ok(session_import::list_sessions(
            &session_import::history_roots(),
            &cwd,
            &open_sessions,
        ))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn agent_session_rename(
    manager: tauri::State<'_, AgentSessionManager>,
    storage: tauri::State<'_, Storage>,
    session_id: String,
    title: Option<String>,
) -> AgentSessionResult<AgentSession> {
    manager.rename(&storage, &session_id, title)
}

#[tauri::command]
pub async fn agent_session_send(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    storage: tauri::State<'_, Storage>,
    session_id: String,
    text: String,
) -> AgentSessionResult<()> {
    let conversation_id = manager.snapshot(&session_id)?.conversation_id;
    manager
        .send_naming_session(
            &storage,
            &session_id,
            &text,
            manager.send_user_message(&app, &session_id, &text),
        )
        .await?;

    if let Some(conversation_id) = conversation_id {
        if let Err(error) = storage.touch_conversation(&conversation_id) {
            eprintln!("failed to update conversation activity: {error}");
        }
        if let Err(error) = terminal::emit_conversation_activity(&app, &conversation_id) {
            eprintln!("failed to emit conversation activity: {error}");
        }
    }

    Ok(())
}

#[tauri::command]
pub fn agent_session_respond_permission(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    session_id: String,
    request_id: String,
    approve: bool,
) -> AgentSessionResult<()> {
    manager.respond_permission(&app, &session_id, &request_id, approve)
}

/// How long the window waits for an ACP agent to answer session/set_mode.
const ACP_SET_MODE_TIMEOUT: Duration = Duration::from_secs(10);

#[tauri::command]
pub async fn agent_acp_set_mode(
    webview: tauri::Webview,
    manager: tauri::State<'_, AgentSessionManager>,
    session_id: String,
    mode_id: String,
) -> AgentSessionResult<()> {
    if webview.label() != "main" {
        return Err("only the main Halv window can change it".into());
    }
    let reply = manager.acp_set_mode(&session_id, &mode_id)?;
    tauri::async_runtime::spawn_blocking(move || match reply.recv_timeout(ACP_SET_MODE_TIMEOUT) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err("it did not answer within 10 seconds".into()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("it stopped before it answered".into()),
    })
    .await
    .map_err(|error| format!("failed to switch the ACP agent mode: {error}"))?
}

// A kill closes the session terminal, which can wait seconds for the process
// to exit. The wait runs on a blocking thread, not on the app main thread.
#[tauri::command]
pub async fn agent_session_kill(
    app: AppHandle,
    manager: tauri::State<'_, AgentSessionManager>,
    terminals: tauri::State<'_, TerminalManager>,
    session_id: String,
) -> AgentSessionResult<AgentSession> {
    let manager = manager.inner().clone();
    let terminals = terminals.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.kill(&app, &terminals, &session_id))
        .await
        .map_err(|error| format!("failed to stop the agent session: {error}"))?
}

#[tauri::command]
pub fn agent_session_forget(
    manager: tauri::State<'_, AgentSessionManager>,
    session_id: String,
) -> AgentSessionResult<()> {
    manager.forget(&session_id)
}

#[cfg(test)]
mod tests {
    #[test]
    fn spawn_stamp_is_the_spawn_time_not_a_later_moment() {
        let spawned_at = SystemTime::now();
        std::thread::sleep(Duration::from_millis(5));
        let stamp = chrono::DateTime::parse_from_rfc3339(&spawn_stamp(spawned_at))
            .expect("stamp should be RFC 3339");
        let stamp: SystemTime = stamp.with_timezone(&Utc).into();
        // A CLI that writes its transcript right after the spawn must not
        // predate the stamp, whatever delay registration adds.
        assert!(stamp <= spawned_at + Duration::from_millis(1));
    }

    #[test]
    fn spawn_stamp_has_millisecond_precision() {
        let spawned_at = SystemTime::UNIX_EPOCH + Duration::new(1_700_000_000, 123_456_789);
        assert_eq!(spawn_stamp(spawned_at), "2023-11-14T22:13:20.123Z");
    }

    // The frontend listens for this exact name, and a launch that drops an
    // invalid agy id must tell the user once, naming only Halv's pane.
    #[test]
    fn a_launch_that_drops_an_invalid_agy_id_owes_the_resume_notice() {
        assert_eq!(
            resume_id_ignored_notice(AgentKind::Antigravity, Some("--model=x"), "pane-1"),
            Some(ResumeIdIgnoredNotice {
                event: "agent-resume-id-ignored",
                payload: serde_json::json!({ "sessionId": "pane-1" }),
            })
        );
        assert_eq!(
            resume_id_ignored_notice(AgentKind::Antigravity, Some("3f2a-91_b"), "pane-1"),
            None
        );
        assert_eq!(
            resume_id_ignored_notice(AgentKind::Antigravity, None, "pane-1"),
            None
        );
        assert_eq!(
            resume_id_ignored_notice(AgentKind::Gemini, Some("--model=x"), "pane-1"),
            None
        );
    }

    #[test]
    fn an_uncaptured_agy_launch_owes_the_resume_uncaptured_notice() {
        let mut spec = LaunchSpec {
            program: PathBuf::from("/tmp/agy"),
            args: Vec::new(),
            env: Vec::new(),
            env_remove: Vec::new(),
        };
        assert_eq!(
            resume_uncaptured_notice(AgentKind::Antigravity, &spec, "pane-1"),
            None
        );
        spec.env.push(("HALV_AGY_UNCAPTURED".into(), "1".into()));
        assert_eq!(
            resume_uncaptured_notice(AgentKind::Antigravity, &spec, "pane-1"),
            Some(ResumeIdIgnoredNotice {
                event: "agent-resume-uncaptured",
                payload: serde_json::json!({ "sessionId": "pane-1" }),
            })
        );
        assert_eq!(
            resume_uncaptured_notice(AgentKind::Gemini, &spec, "pane-1"),
            None
        );
    }

    fn external_fixture(spawned_at: SystemTime) -> AgentSession {
        external_session_record(ExternalSessionRecordInput {
            id: "pane-1".to_string(),
            agent_kind: AgentKind::Gemini,
            lane_kind: SessionLaneKind::Custom,
            mode: SessionMode::TerminalEmbedded,
            ponytail_mode: PonytailMode::default(),
            project_id: None,
            cwd: "/tmp".to_string(),
            pid: 1,
            default_title: "Gemini".to_string(),
            pinned_account_id: None,
            account_id: None,
            conversation: &ConversationTag {
                id: None,
                title: None,
                model: None,
            },
            cli_session_id: None,
            savings_sources: SavingsSources::from_paths(
                Path::new("/nonexistent/rtk"),
                Path::new("/nonexistent/crux"),
                false,
                false,
            ),
            spawned_at,
        })
    }

    #[test]
    fn closing_the_first_antigravity_tab_frees_only_its_number() {
        let manager = AgentSessionManager::default();
        let root = std::env::temp_dir().join(new_uuid_v4());
        let storage = Storage::open(root.join("chat.sqlite3")).unwrap();
        let next = || {
            manager
                .next_default_title(AgentKind::Antigravity, HashSet::new(), &storage)
                .unwrap()
        };
        let open = |id: &str| {
            let mut record = external_fixture(SystemTime::now());
            record.id = id.to_owned();
            record.agent_kind = AgentKind::Antigravity;
            record.default_title = next();
            let session = build_rehydrated_managed_session(
                record,
                SessionLane::Custom { env: Vec::new() },
                SessionSavingsPaths::from_paths(id, None, None),
                manager.active_sessions.clone(),
                None,
            );
            manager
                .sessions
                .lock()
                .unwrap()
                .insert(id.to_owned(), session.clone());
            session
        };
        let first = open("first");
        let second = open("second");
        assert_eq!(first.snapshot().default_title, "Antigravity 1");
        assert_eq!(second.snapshot().default_title, "Antigravity 2");
        first.set_status("exited");
        manager.forget("first").unwrap();
        let third = open("third");
        assert_eq!(third.snapshot().default_title, "Antigravity 1");
        assert_eq!(second.snapshot().default_title, "Antigravity 2");
        second.record.lock().unwrap().custom_title = Some("Antigravity 3".into());
        assert_eq!(next(), "Antigravity 4");
        assert_eq!(
            second.snapshot().custom_title.as_deref(),
            Some("Antigravity 3")
        );
        assert_eq!(
            manager
                .next_default_title(AgentKind::Gemini, HashSet::new(), &storage)
                .unwrap(),
            "Gemini 1"
        );
        drop(storage);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn renamed_antigravity_tab_reserves_its_title_before_and_after_restart() {
        use crate::workspace_tabs::{TabRow, TabsOp};
        use std::sync::atomic::AtomicU64;
        let root = std::env::temp_dir().join(new_uuid_v4());
        let path = root.join("chat.sqlite3");
        let storage = Storage::open(&path).unwrap();
        let project = storage
            .upsert_project("repo", root.to_str().unwrap())
            .unwrap();
        let id = storage
            .set_conversation_goal(None, None, None, Some(project.id))
            .unwrap()
            .id;
        let key = format!("conversation:{id}");
        let rev = AtomicU64::new(0);
        storage
            .workspace_tabs_apply(
                &[TabsOp::InsertTab {
                    row: TabRow {
                        key: key.clone(),
                        conversation_id: Some(id.clone()),
                        shell_workspace_id: None,
                        custom_title: None,
                        default_title: None,
                        position: 0,
                        created_at: 1,
                        activated_at: None,
                    },
                }],
                &rev,
            )
            .unwrap();
        let manager = AgentSessionManager::default();
        let mut record = external_fixture(SystemTime::now());
        record.agent_kind = AgentKind::Antigravity;
        record.conversation_id = Some(id.clone());
        record.default_title = "Antigravity 1".into();
        let session = build_rehydrated_managed_session(
            record,
            SessionLane::Custom { env: Vec::new() },
            SessionSavingsPaths::from_paths("pane-1", None, None),
            manager.active_sessions.clone(),
            None,
        );
        manager
            .sessions
            .lock()
            .unwrap()
            .insert("pane-1".into(), session);
        let kind = AgentKind::Antigravity;
        assert_eq!(
            manager
                .next_default_title(kind, HashSet::new(), &storage)
                .unwrap(),
            "Antigravity 2"
        );
        storage
            .set_conversation_title(&id, "Antigravity 2")
            .unwrap();
        assert_eq!(
            manager
                .next_default_title(kind, HashSet::new(), &storage)
                .unwrap(),
            "Antigravity 3"
        );
        drop(manager);
        drop(storage);

        let reopened = Storage::open(&path).unwrap();
        reopened.workspace_tabs_gc().unwrap();
        let manager = AgentSessionManager::default();
        let next = || {
            manager
                .next_default_title(kind, HashSet::from(["Antigravity 1".to_owned()]), &reopened)
                .unwrap()
        };
        assert_eq!(next(), "Antigravity 3");
        assert_eq!(reopened.manual_tab_titles().unwrap(), ["Antigravity 2"]);
        reopened
            .set_conversation_title(&id, "Antigravity 4")
            .unwrap();
        assert_eq!(next(), "Antigravity 2");
        reopened
            .set_conversation_title(&id, "Antigravity 2")
            .unwrap();
        reopened
            .workspace_tabs_apply(&[TabsOp::DeleteTab { key }], &rev)
            .unwrap();
        assert_eq!(next(), "Antigravity 2");
        drop(reopened);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn external_record_is_stamped_with_the_spawn_time() {
        let spawned_at = SystemTime::UNIX_EPOCH + Duration::new(1_700_000_000, 123_456_789);
        std::thread::sleep(Duration::from_millis(2));
        let record = external_fixture(spawned_at);
        assert_eq!(record.created_at, spawn_stamp(spawned_at));
        assert_eq!(record.last_active_at, record.created_at);
    }

    use super::*;

    #[test]
    fn managed_source_manual_limit_commit() {
        managed_source_limit_commit("managed_source_manual_limit_commit", false);
    }

    #[test]
    fn managed_source_automatic_limit_commit() {
        managed_source_limit_commit("managed_source_automatic_limit_commit", true);
    }

    fn managed_source_limit_commit(test: &str, automatic: bool) {
        const FIXTURE: &str = "HALV_TEST_MANAGED_LIMIT_COMMIT_DIR";
        if let Some(root) = std::env::var_os(FIXTURE) {
            check_managed_source_limit_commit(Path::new(&root), automatic);
            return;
        }
        // A deadlocked thread would keep WALLET locked for the entire test run.
        let root = std::env::temp_dir().join(format!("halv-limit-{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&root).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                &format!("agent_sessions::tests::{test}"),
                "--nocapture",
            ])
            .env(FIXTURE, &root)
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        let result = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                child.wait().unwrap();
                break None;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        std::fs::remove_dir_all(&root).unwrap();
        assert!(result
            .unwrap_or_else(|| panic!("{test}: managed-source commit timed out"))
            .success());
    }

    fn check_managed_source_limit_commit(root: &Path, automatic: bool) {
        use crate::agent_status::{AgentStatus, AgentStatusEntry, StatusSource, StopFailure};
        use crate::wallet::{self, WalletProvider};
        use serde_json::json;

        const A: &str = "aaaaaaaaaaa1";
        const B: &str = "bbbbbbbbbbb2";
        let registry = root.join("accounts");
        let home = |id: &str| registry.join("claude").join(id).join("home");
        let cwd = root.join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let projects = home(A).join("projects");
        let project = claude_projects::project_folder(&cwd).directory_in(&projects);
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(home(B)).unwrap();
        let now = chrono::Utc::now();
        let records = [A, B].map(|id| {
            json!({
                "id": id, "email": format!("{id}@example.invalid"),
                "createdAt": now.to_rfc3339(), "updatedAt": now.to_rfc3339(),
            })
        });
        std::fs::write(
            registry.join("wallet.json"),
            json!({
                "version": 1, "claude": {"activeId": A, "accounts": records},
                "codex": {"activeId": null, "accounts": []},
            })
            .to_string(),
        )
        .unwrap();
        wallet::init(root);
        let source = wallet::launch_environment_for(WalletProvider::Claude, Some(A)).unwrap();
        assert_eq!(source.claude_credential_location().unwrap().0, home(A));
        let mut session =
            gui_session_for_stop_tests(AgentKind::Claude, SessionLane::ClaudeSubscription, Some(A))
                .snapshot();
        session.mode = SessionMode::TerminalEmbedded;
        session.cwd = cwd.to_str().unwrap().into();
        let started = now - chrono::Duration::seconds(2);
        session.created_at = started.to_rfc3339();
        wallet::record_launch(&session.id, &source, &source.environment.set);
        assert_eq!(
            wallet::recorded_claude_projects(&session.id).as_deref(),
            Some(projects.as_path())
        );
        let cli_id = session.cli_session_id.as_deref().unwrap();
        let in_session = |mut row: serde_json::Value| {
            row["sessionId"] = json!(cli_id);
            row["timestamp"] = json!(now.to_rfc3339());
            row
        };
        let prompt = in_session(claude_limit::tests::prompt("ask", None, "Fixture request"));
        let mut refusal = in_session(claude_limit::tests::refusal(
            "refused",
            "ask",
            "seven_day",
            Some(true),
        ));
        refusal["apiErrorParams"]["rate_limit_info"]["resetsAt"] = json!(now.timestamp() + 3_600);
        let path = project.join(format!("{cli_id}.jsonl"));
        std::fs::write(&path, format!("{prompt}\n{refusal}\n")).unwrap();
        let status = AgentStatusEntry {
            session_id: session.id.clone(),
            status: AgentStatus::Failed,
            reason: None,
            updated_at: now.timestamp_millis() as u64,
            unread: false,
            wait_seq: 0,
            turn_seq: 1,
            source: StatusSource::Hook,
            prompt: None,
            stop_failure: automatic.then(|| StopFailure {
                error: "rate_limit".into(),
                at: now.timestamp_millis() as u64,
                cli_session_id: Some(cli_id.into()),
                turn_started_at: Some(started.timestamp_millis() as u64),
            }),
        };
        std::fs::write(
            crate::preferences::preferences_path(root),
            json!({
                "autoContinueAtUsageLimit": automatic,
            })
            .to_string(),
        )
        .unwrap();
        let preferences = PreferencesManager::open(root).unwrap();
        let (clean_refusal, clean_chain) =
            read_current_limit_refusal(&session, "refused", Some(&projects)).unwrap();
        assert!(!clean_chain.partial_output);
        let mut observed = ObservedTerminalLimit {
            event: transcript_watcher::TerminalUsageLimit {
                agent_kind: AgentKind::Claude,
                session_id: session.id.clone(),
                cli_session_id: cli_id.into(),
                account_id: session.account_id.clone(),
                window: clean_refusal.window,
                resets_at: Some(clean_refusal.resets_at),
                refused_at: clean_refusal.at,
                prompt_known: clean_chain.prompt_known,
                tool_activity: clean_chain.tool_activity,
                failed_response_had_no_tool_call: clean_refusal.failed_response_had_no_tool_call,
                partial_output: Some(clean_chain.partial_output),
                refusal_uuid: clean_refusal.uuid,
                turn_seq: None,
                proof_revision: None,
                proof_lost: false,
                restart_attempted: false,
                manual_resume_available: false,
            },
            input: None,
            turn: Some(1),
            rollout: None,
        };
        let destination = wallet::claude_limit_destination(B).unwrap();
        let stops = std::cell::Cell::new(0);
        let commit = |turn| {
            wallet::with_current_claude_limit_destination(
                &destination,
                &session.id,
                |account, projects| {
                    assert_eq!(account.claude_credential_location().unwrap().0, home(B));
                    preferences.with_limit_commit_permission(automatic, || {
                        with_current_limit_refusal(
                            || Some(status.clone()),
                            &session,
                            "refused",
                            automatic,
                            Some(turn),
                            projects,
                            || {
                                stops.set(stops.get() + 1);
                                Ok(())
                            },
                        )
                    })
                },
            )
        };
        let preflight = |limit: &mut ObservedTerminalLimit, automatic| {
            limit.preflight_claude_restart(
                || Some(status.clone()),
                &session,
                automatic,
                Some(&projects),
            )
        };
        let clean_event = observed.event.clone();
        preflight(&mut observed, automatic).unwrap();
        assert!(observed.event.restart_attempted);
        assert!(!observed.event.manual_resume_available);
        commit(1).unwrap();
        assert_eq!(stops.replace(0), 1);
        assert!(commit(2).is_err(), "a changed turn must not commit");
        assert_eq!(stops.get(), 0);

        // The transcript changes after the first check but keeps the refusal ID.
        let partial = in_session(claude_limit::tests::assistant_text(
            "partial",
            "ask",
            "Part of an answer",
        ));
        refusal["parentUuid"] = json!("partial");
        std::fs::write(&path, format!("{prompt}\n{partial}\n{refusal}\n")).unwrap();
        let (_, chain) = read_current_limit_refusal(&session, "refused", Some(&projects)).unwrap();
        assert!(chain.partial_output);
        if automatic {
            // The renderer has claimed the clean event, but the first native
            // read already sees the partial answer for that same refusal.
            observed.event = clean_event.clone();
            assert_eq!(
                preflight(&mut observed, true).unwrap_err(),
                LIMIT_PARTIAL_OUTPUT
            );
            assert!(observed.event.restart_attempted);
            assert!(observed.event.manual_resume_available);
            assert_eq!(observed.event.partial_output, Some(true));
            assert_eq!(observed.event.cli_session_id, cli_id);
            assert_eq!(observed.event.refusal_uuid, "refused");
            assert_eq!(stops.get(), 0);
            preflight(&mut observed, false).unwrap();
            assert!(!observed.event.manual_resume_available);

            // The final native read still vetoes a stop if the first was clean.
            assert_eq!(commit(1).unwrap_err(), LIMIT_PARTIAL_OUTPUT);
            assert_eq!(
                stops.get(),
                0,
                "a partial answer must keep the source running"
            );
        } else {
            commit(1).unwrap();
            assert_eq!(stops.replace(0), 1, "an explicit resume can still commit");
        }
        let next = in_session(claude_limit::tests::prompt(
            "next",
            Some("refused"),
            "Another request",
        ));
        std::fs::write(path, format!("{prompt}\n{refusal}\n{next}\n")).unwrap();
        observed.event = clean_event;
        assert!(preflight(&mut observed, automatic).is_err());
        assert!(!observed.event.restart_attempted);
        assert!(!observed.event.manual_resume_available);
        assert!(commit(1).is_err(), "a stale refusal must not commit");
        assert_eq!(stops.get(), 0);
        let active = wallet::launch_environment_for(WalletProvider::Claude, None).unwrap();
        assert_eq!(active.id.as_deref(), Some(A));
    }

    struct FakeAdapter;
    static FAKE_ADAPTER: FakeAdapter = FakeAdapter;

    pub(super) fn gui_session_for_stop_tests(
        agent_kind: AgentKind,
        lane: SessionLane,
        account_id: Option<&str>,
    ) -> Arc<ManagedAgentSession> {
        let record = AgentSession {
            id: "gui-stop".to_string(),
            agent_kind,
            lane_kind: lane.kind(),
            mode: SessionMode::Gui,
            ponytail_mode: None,
            project_id: Some(1),
            conversation_id: Some("conversation-stop".to_string()),
            conversation_title: None,
            default_title: "Agent 1".to_string(),
            generated_title: None,
            ai_vault_title: None,
            custom_title: None,
            generation: 0,
            model: Some("model-1".to_string()),
            cwd: "/tmp/project".to_string(),
            pid: 123,
            status: "running".to_string(),
            cli_session_id: Some("native-1".to_string()),
            account_id: account_id.map(str::to_string),
            pinned_account_id: None,
            created_at: "2026-12-03T12:00:00Z".to_string(),
            last_active_at: "2026-12-03T12:00:00Z".to_string(),
            exit_code: None,
            terminal_limit_refusal: None,
            acp_modes: None,
            savings_sources: SavingsSources {
                rtk: SavingsSourceState::Missing,
                crux: SavingsSourceState::Missing,
                proxy: false,
            },
        };
        build_rehydrated_managed_session(
            record,
            lane,
            SessionSavingsPaths::from_paths("gui-stop", None, None),
            Arc::new(AtomicUsize::new(0)),
            None,
        )
    }

    /// Feeds adapter lines to the bridge of one GUI turn, as `handle_event`
    /// does, and returns the stop and the stored content of the error row.
    fn stop_after_lines(
        session: &ManagedAgentSession,
        lines: &[String],
    ) -> Option<(turn_stop::TurnStop, String, String)> {
        let _completion = session
            .begin_conversation_turn("conversation-stop", "model-1", false, None, None)
            .expect("turn should begin");
        for line in lines {
            let events = session.adapter.parse_line(
                &mut session
                    .adapter_state
                    .lock()
                    .expect("agent adapter state lock poisoned"),
                line,
            );
            for event in events.events {
                let (event, provider_turn_id) = split_codex_turn_event(event);
                match session.match_conversation_event(&event, provider_turn_id.as_deref()) {
                    ConversationEventMapping::Delta(text) => session
                        .conversation_turn
                        .lock()
                        .expect("conversation turn lock poisoned")
                        .as_mut()
                        .expect("turn should be active")
                        .assistant_message
                        .push_str(&text),
                    ConversationEventMapping::Error(message) => {
                        let cause = if matches!(event, AgentEvent::SessionExited { .. }) {
                            turn_stop::StopCause::Exited
                        } else {
                            turn_stop::StopCause::ProviderError
                        };
                        let (turn, stop) = session.take_stopped_turn(cause)?;
                        let content =
                            stopped_turn_content(&turn.assistant_message, &message).to_string();
                        return Some((stop, content, message));
                    }
                    ConversationEventMapping::Completed(_) | ConversationEventMapping::Ignore => {}
                }
            }
        }
        None
    }

    #[test]
    fn handoff_route_and_messages_commit_only_on_success_or_progress() {
        use turn_stop::TurnProgress;
        for stopped_progress in [
            Some(TurnProgress::None),
            Some(TurnProgress::PartialText),
            Some(TurnProgress::ToolActivity),
            None,
        ] {
            let path = std::env::temp_dir().join(format!("halv-handoff-{}.sqlite3", new_uuid_v4()));
            let storage = Storage::open(&path).unwrap();
            let original = "Original Claude request";
            let conversation_id = storage
                .ensure_conversation(None, original, "opus", None)
                .unwrap();
            storage
                .set_conversation_agent_backend(
                    &conversation_id,
                    Some("claude_session"),
                    Some("opus"),
                )
                .unwrap();
            for (role, content, error) in [
                ("user", original, false),
                ("assistant", "Usage limit", true),
            ] {
                storage
                    .insert_message(NewMessage {
                        conversation_id: &conversation_id,
                        role,
                        content,
                        model: Some("opus"),
                        input_tokens: None,
                        output_tokens: None,
                        error,
                        mentions: None,
                    })
                    .unwrap();
            }
            storage
                .set_conversation_draft(&conversation_id, "Keep my draft", false)
                .unwrap();
            let session = gui_session_for_stop_tests(
                AgentKind::Claude,
                SessionLane::ClaudeSubscription,
                None,
            );
            let _completion = session
                .begin_conversation_turn(
                    &conversation_id,
                    "gpt-5.5",
                    true,
                    Some(PendingHandoff {
                        backend: "codex_session",
                        subscription_account_id: Some("fixture-codex-account".into()),
                        prompt: "Approved preview".to_string(),
                    }),
                    None,
                )
                .unwrap();
            let turn = session.conversation_turn.lock().unwrap().take().unwrap();
            let reply = NewMessage {
                conversation_id: &conversation_id,
                role: "assistant",
                content: "Target reply",
                model: Some(&turn.model),
                input_tokens: None,
                output_tokens: None,
                error: stopped_progress.is_some(),
                mentions: None,
            };
            let reply_id =
                finish_conversation_reply(&storage, &turn, reply, None, stopped_progress).unwrap();
            drop(storage);

            let storage = Storage::open(&path).unwrap();
            let summary = storage.conversation_summary(&conversation_id).unwrap();
            let messages = storage.get_messages(&conversation_id).unwrap();
            assert_eq!(summary.draft, "Keep my draft");
            assert_eq!(messages[0].content, original);
            assert_eq!(messages[1].content, "Usage limit");
            if stopped_progress == Some(TurnProgress::None) {
                assert_eq!(summary.agent_backend.as_deref(), Some("claude_session"));
                assert_eq!(summary.agent_session_model.as_deref(), Some("opus"));
                assert!(summary.subscription_account_id.is_none());
                assert!(!summary.subscription_read_only);
                assert_eq!(summary.model, "opus");
                assert!(reply_id.is_none());
                assert_eq!(messages.len(), 2);
                let retry_user = storage
                    .delete_trailing_assistant(&conversation_id)
                    .unwrap()
                    .unwrap();
                assert_eq!(retry_user, original);
            } else {
                assert_eq!(summary.agent_backend.as_deref(), Some("codex_session"));
                assert_eq!(summary.agent_session_model.as_deref(), Some("gpt-5.5"));
                assert_eq!(
                    summary.subscription_account_id.as_deref(),
                    Some("fixture-codex-account")
                );
                assert!(summary.subscription_read_only);
                let same_provider = storage
                    .set_conversation_agent_backend(
                        &conversation_id,
                        Some("codex_session"),
                        Some("gpt-5.6-sol"),
                    )
                    .unwrap();
                assert_eq!(
                    same_provider.subscription_account_id,
                    summary.subscription_account_id
                );
                assert!(same_provider.subscription_read_only);
                let switched = storage
                    .set_conversation_agent_backend(
                        &conversation_id,
                        Some("claude_session"),
                        Some("sonnet"),
                    )
                    .unwrap();
                assert!(switched.subscription_account_id.is_none());
                assert!(!switched.subscription_read_only);
                assert_eq!(summary.model, "gpt-5.5");
                assert_eq!(messages.len(), 4);
                assert_eq!(messages[2].content, "Approved preview");
                assert_eq!(messages[3].id, reply_id.unwrap());
                assert_eq!(messages[3].content, "Target reply");
                assert_eq!(messages[3].error, stopped_progress.is_some());
                assert_eq!(
                    storage
                        .delete_trailing_assistant(&conversation_id)
                        .unwrap()
                        .as_deref(),
                    Some("Approved preview")
                );
            }
            drop(storage);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn a_stopped_claude_gui_turn_reports_each_failure_class() {
        use turn_stop::{TurnProgress, TurnStopReason, UsageLimitWindow};
        let reset = chrono::Utc::now().timestamp() + 3600;
        let weekly = format!(
            r#"{{"type":"rate_limit_event","rate_limit_info":{{"status":"rejected","rateLimitType":"seven_day","resetsAt":{reset}}},"uuid":"u","session_id":"s"}}"#
        );
        let failed =
            r#"{"type":"result","subtype":"success","is_error":true,"result":"Weekly limit reached"}"#
                .to_string();
        let partial = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Partial answer"}]}}"#.to_string();
        let tool_use = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool-1","name":"Write","input":{"file_path":"notes.md"}}]}}"#.to_string();
        let tool_result = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool-1"}]}}"#.to_string();
        let notice = r#"{"type":"assistant","error":"rate_limit","message":{"content":[{"type":"text","text":"You've hit your limit"}]}}"#.to_string();
        let ordinary =
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}"#
                .to_string();
        let cases = [
            (
                "limit before any output",
                vec![weekly.clone(), failed.clone()],
                TurnStopReason::UsageLimit,
                Some(UsageLimitWindow::Weekly),
                TurnProgress::None,
                "Claude Code turn failed: Weekly limit reached",
            ),
            (
                "ordinary error",
                vec![ordinary],
                TurnStopReason::Error,
                None,
                TurnProgress::None,
                "Claude Code turn failed: boom",
            ),
            (
                "limit after partial text",
                vec![partial, weekly.clone(), failed.clone()],
                TurnStopReason::UsageLimit,
                Some(UsageLimitWindow::Weekly),
                TurnProgress::PartialText,
                "Partial answer",
            ),
            (
                "limit after a tool effect",
                vec![tool_use, tool_result, weekly, failed.clone()],
                TurnStopReason::UsageLimit,
                Some(UsageLimitWindow::Weekly),
                TurnProgress::ToolActivity,
                "\n\n_Write: notes.md._\n\n",
            ),
            (
                "unknown signal",
                vec![notice, failed],
                TurnStopReason::Unavailable,
                None,
                TurnProgress::None,
                "Claude Code turn failed: Weekly limit reached",
            ),
        ];
        for (name, lines, reason, window, progress, content) in cases {
            let session = gui_session_for_stop_tests(
                AgentKind::Claude,
                SessionLane::ClaudeSubscription,
                Some("account-a"),
            );
            let (stop, stored, _message) =
                stop_after_lines(&session, &lines).unwrap_or_else(|| panic!("{name}: no stop"));
            assert_eq!(stop.reason, reason, "{name}");
            assert_eq!(stop.window, window, "{name}");
            assert_eq!(stop.progress, progress, "{name}");
            assert_eq!(stored, content, "{name}");
            assert_eq!(
                stop.resets_at,
                (reason == TurnStopReason::UsageLimit).then_some(reset * 1000),
                "{name}"
            );
            assert_eq!(stop.agent_kind, AgentKind::Claude, "{name}");
            assert_eq!(stop.account_id.as_deref(), Some("account-a"), "{name}");
            assert_eq!(stop.agent_session_id, "gui-stop", "{name}");
            // The turn is over: a late event cannot end it a second time.
            assert!(session
                .take_stopped_turn(turn_stop::StopCause::ProviderError)
                .is_none());
        }
    }

    fn codex_fixture_dispatch(session: &ManagedAgentSession, turn_id: &str) -> String {
        let mut state = session.adapter_state.lock().unwrap();
        let line = session
            .adapter
            .encode_user_message(
                &mut state,
                "fixture prompt",
                TurnKind::Start {
                    cli_session_id: Some("native-1"),
                },
            )
            .unwrap()
            .unwrap();
        let request: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["method"], "turn/start");
        assert_eq!(request["params"]["threadId"], "native-1");
        serde_json::json!({"id":request["id"],"result":{"turn":{"id":turn_id,"items":[],"status":"inProgress","error":null}}}).to_string()
    }

    fn codex_fixture_line(
        session: &ManagedAgentSession,
        line: &str,
    ) -> Vec<ConversationEventMapping> {
        let parsed = session
            .adapter
            .parse_line(&mut session.adapter_state.lock().unwrap(), line);
        parsed
            .events
            .into_iter()
            .map(|event| {
                let (event, turn_id) = split_codex_turn_event(event);
                session.match_conversation_event(&event, turn_id.as_deref())
            })
            .collect()
    }

    const OLDER_CHAT_ID: &str = "00000000-0000-4000-8000-000000000001";
    const LATEST_CHAT_ID: &str = "00000000-0000-4000-8000-000000000002";

    #[derive(Default)]
    struct ChatRestartFixture<'a> {
        requested_model: Option<&'a str>,
        latest_account: Option<&'a str>,
        requested_lane: Option<SessionLane>,
        latest_has_no_id: bool,
        latest_is_legacy: bool,
        latest_permission: Option<&'a str>,
        requested_permission: Option<&'a str>,
        latest_subscription_only: bool,
        duplicate_native_id: bool,
        fresh_session: bool,
    }

    fn restart_chat_startup(
        kind: AgentKind,
        lane: SessionLane,
        model: &str,
        config: ChatRestartFixture<'_>,
    ) -> Vec<String> {
        restart_chat_with(kind, lane, model, config, |transport, cwd| {
            transport.restart_startup_lines(cwd)
        })
    }

    /// Restarts the manager over a saved chat and sends its third prompt;
    /// `inspect` sees the agent's side while that prompt is in flight.
    fn restart_chat_with<T>(
        kind: AgentKind,
        lane: SessionLane,
        model: &str,
        config: ChatRestartFixture<'_>,
        inspect: impl FnOnce(&subscription_tests::FakeTransport, &Path) -> T,
    ) -> T {
        use std::{
            future::Future,
            task::{Context, Poll, Waker},
        };

        let root = std::env::temp_dir().join(new_uuid_v4());
        std::fs::create_dir(&root).unwrap();
        let path = root.join("chat.sqlite3");
        let cwd = root.to_str().unwrap();
        // Drop the database and manager before opening the same SQLite file.
        let conversation = {
            let storage = Storage::open(&path).unwrap();
            let conversation = storage
                .ensure_conversation(None, "Restart fixture", model, None)
                .unwrap();
            let duplicate_owner = config.duplicate_native_id.then(|| {
                storage
                    .ensure_conversation(None, "Other conversation", model, None)
                    .unwrap()
            });
            let manager = AgentSessionManager::default();
            for (index, id) in [OLDER_CHAT_ID, LATEST_CHAT_ID, LATEST_CHAT_ID]
                .into_iter()
                .enumerate()
            {
                if index == 2 && duplicate_owner.is_none() {
                    break;
                }
                let mut session = gui_session_for_stop_tests(kind, lane.clone(), None);
                let session_data = Arc::get_mut(&mut session).unwrap();
                session_data.restricted_billing = index == 1 && config.latest_subscription_only;
                if index == 1 {
                    if let Some(permission) = config.latest_permission {
                        session_data.permission_mode = permission.to_owned();
                    }
                }
                let record = session_data.record.get_mut().unwrap();
                record.id = format!("fixture-session-{index}");
                record.conversation_id = if index == 2 {
                    duplicate_owner.clone()
                } else {
                    Some(conversation.clone())
                };
                record.model = Some(model.to_owned());
                record.project_id = None;
                record.ponytail_mode = Some(PonytailMode::default());
                record.cwd = cwd.to_owned();
                record.cli_session_id =
                    (index == 0 || !config.latest_has_no_id).then(|| id.to_owned());
                record.account_id = (index == 1)
                    .then_some(config.latest_account)
                    .flatten()
                    .map(str::to_owned);
                record.created_at = format!("2026-12-03T12:00:0{index}Z");
                record.last_active_at = record.created_at.clone();
                manager
                    .sessions
                    .lock()
                    .unwrap()
                    .insert(record.id.clone(), session.clone());
                if index == 1 && config.latest_is_legacy {
                    // The 1.0.7 writer did not store the model or launch options.
                    persist_snapshot(&storage, &session.snapshot()).unwrap();
                } else {
                    session.persist_with_storage(&storage).unwrap();
                }
            }
            conversation
        };
        if config.latest_is_legacy {
            let db = rusqlite::Connection::open(&path).unwrap();
            db.execute(
                "INSERT INTO messages (id, conversation_id, role, content, model, created_at, error)
                 VALUES ('legacy-reply', ?1, 'assistant', 'Saved reply', ?2, '2026-12-03T12:00:10Z', 0)",
                rusqlite::params![conversation, model],
            )
            .unwrap();
            db.execute(
                "INSERT INTO agent_session_turns (session_id, turn_index, input_tokens, output_tokens,
                                                  cache_read_tokens, cache_creation_tokens, created_at)
                 VALUES ('fixture-session-1', 0, 1, 1, 0, 0, '2026-12-03T12:00:11Z')",
                [],
            )
            .unwrap();
        }
        let storage = Storage::open(&path).unwrap();
        if config.latest_is_legacy {
            let row = storage
                .latest_gui_chat_session(&conversation)
                .unwrap()
                .unwrap();
            assert_eq!(row.cli_session_id.as_deref(), Some(LATEST_CHAT_ID));
            assert_eq!(row.model.as_deref(), Some(model));
            assert!(row.launch_options.is_none());
        }
        let manager = AgentSessionManager::default();
        let transport = subscription_tests::FakeTransport::with_memories();
        let launch = ConversationLaunch {
            fresh_session: config.fresh_session,
            ..ConversationLaunch::default()
        };
        let lines = {
            let mut turn = std::pin::pin!(manager.send_conversation_message_through(
                ConversationTransport::InMemory(&transport),
                &storage,
                kind,
                config.requested_lane.unwrap_or(lane),
                &conversation,
                "Restart fixture",
                config.requested_model.unwrap_or(model),
                None,
                cwd,
                None,
                config
                    .requested_permission
                    .unwrap_or(DEFAULT_PERMISSION_MODE),
                PonytailMode::default(),
                "Third prompt",
                &launch,
                false,
                None,
            ));
            let poll = turn.as_mut().poll(&mut Context::from_waker(Waker::noop()));
            assert!(matches!(poll, Poll::Pending), "startup failed: {poll:?}");
            let lines = inspect(&transport, Path::new(cwd));
            if config.latest_is_legacy {
                let messages = storage.get_messages(&conversation).unwrap();
                assert_eq!(messages.len(), 1);
                assert_eq!(messages[0].id, "legacy-reply");
                assert_eq!(messages[0].content, "Saved reply");
            }
            lines
        };
        drop(storage);
        std::fs::remove_dir_all(root).unwrap();
        lines
    }

    #[test]
    fn claude_chat_resumes_latest_native_session_after_manager_restart() {
        let argv = restart_chat_startup(
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            "claude-opus-5-5",
            ChatRestartFixture {
                requested_model: Some("claude-cli/claude-opus-5-5"),
                ..ChatRestartFixture::default()
            },
        );
        assert!(
            argv.windows(2)
                .any(|args| args == ["--resume", LATEST_CHAT_ID]),
            "argv: {argv:?}"
        );
    }

    #[test]
    fn codex_chat_resumes_latest_native_session_after_manager_restart() {
        let lines = restart_chat_startup(
            AgentKind::Codex,
            SessionLane::CodexChatGpt { proxied: false },
            "gpt-5.6-sol",
            ChatRestartFixture::default(),
        );
        let request: serde_json::Value = serde_json::from_str(&lines[2]).unwrap();
        assert_eq!(request["method"], "thread/resume");
        assert_eq!(request["params"]["threadId"], LATEST_CHAT_ID);
    }

    #[test]
    fn acp_chat_hands_its_saved_session_to_the_agent_after_manager_restart() {
        let lane = SessionLane::Custom { env: Vec::new() };
        let resumed = restart_chat_startup(
            AgentKind::Acp,
            lane.clone(),
            "acp",
            ChatRestartFixture::default(),
        );
        assert_eq!(resumed, [LATEST_CHAT_ID]);
        // A row from before ACP saved its launch options proves nothing.
        let resumed = restart_chat_startup(
            AgentKind::Acp,
            lane,
            "acp",
            ChatRestartFixture {
                latest_is_legacy: true,
                ..ChatRestartFixture::default()
            },
        );
        assert!(resumed.is_empty(), "{resumed:?}");
    }

    /// The first prompt that a restarted ACP chat sends, when its agent
    /// announces `capabilities` and answers session/load with `load`, and
    /// how many context resets the manager emitted for its conversation.
    fn acp_restart_first_prompt(
        capabilities: serde_json::Value,
        load: serde_json::Value,
    ) -> (String, usize) {
        restart_chat_with(
            AgentKind::Acp,
            SessionLane::Custom { env: Vec::new() },
            "acp",
            ChatRestartFixture::default(),
            |transport, _| {
                let prompt = transport.acp_restart_first_prompt(capabilities, load);
                (prompt, native_context_resets(transport))
            },
        )
    }

    fn native_context_resets(transport: &subscription_tests::FakeTransport) -> usize {
        transport
            .events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event["nativeContextReset"] == true)
            .inspect(|event| assert!(event["conversationId"].is_string(), "{event}"))
            .count()
    }

    #[test]
    fn a_restarted_acp_chat_sends_the_memories_when_its_session_is_not_loaded() {
        use serde_json::{json, Value};
        let with_memories = format!(
            "<halv-memories>\n{}\n</halv-memories>\n\nThird prompt",
            subscription_tests::FIXTURE_MEMORIES
        );
        // The loaded session already has them.
        let loaded = acp_restart_first_prompt(json!({"loadSession": true}), json!({"result": {}}));
        assert_eq!(loaded, ("Third prompt".to_owned(), 0));
        // The agent cannot load sessions: it starts a new one without them,
        // and the chat shows that the context was lost.
        let unsupported = acp_restart_first_prompt(json!({}), Value::Null);
        assert_eq!(unsupported, (with_memories.clone(), 1));
        let failed = acp_restart_first_prompt(
            json!({"loadSession": true}),
            json!({"error": {"code": -32002, "message": "Session not found"}}),
        );
        assert_eq!(failed, (with_memories, 1));
    }

    #[test]
    fn the_first_prompt_of_a_new_acp_chat_carries_the_memories() {
        use std::{
            future::Future,
            task::{Context, Poll, Waker},
        };

        let root = std::env::temp_dir().join(new_uuid_v4());
        std::fs::create_dir(&root).unwrap();
        let cwd = root.to_str().unwrap();
        let storage = Storage::open(root.join("chat.sqlite3")).unwrap();
        let conversation = storage
            .ensure_conversation(None, "New chat", "acp", None)
            .unwrap();
        let manager = AgentSessionManager::default();
        let transport = subscription_tests::FakeTransport::with_memories();
        let launch = ConversationLaunch::default();
        let (prompt, resets) = {
            let mut turn = std::pin::pin!(manager.send_conversation_message_through(
                ConversationTransport::InMemory(&transport),
                &storage,
                AgentKind::Acp,
                SessionLane::Custom { env: Vec::new() },
                &conversation,
                "New chat",
                "acp",
                None,
                cwd,
                None,
                DEFAULT_PERMISSION_MODE,
                PonytailMode::default(),
                "First prompt",
                &launch,
                false,
                None,
            ));
            let poll = turn.as_mut().poll(&mut Context::from_waker(Waker::noop()));
            assert!(matches!(poll, Poll::Pending), "startup failed: {poll:?}");
            let prompt = transport.acp_restart_first_prompt(
                serde_json::json!({"loadSession": true}),
                serde_json::Value::Null,
            );
            (prompt, native_context_resets(&transport))
        };
        drop(storage);
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(
            prompt,
            format!(
                "<halv-memories>\n{}\n</halv-memories>\n\nFirst prompt",
                subscription_tests::FIXTURE_MEMORIES
            )
        );
        // A new chat had no context to lose.
        assert_eq!(resets, 0);
    }

    fn assert_cold_chat_permission(kind: AgentKind, lane: SessionLane, model: &str) {
        for (legacy, requested, expected) in [
            (true, DEFAULT_PERMISSION_MODE, None),
            (false, "read_only", Some(LATEST_CHAT_ID)),
            (false, DEFAULT_PERMISSION_MODE, None),
        ] {
            let lines = restart_chat_startup(
                kind,
                lane.clone(),
                model,
                ChatRestartFixture {
                    latest_is_legacy: legacy,
                    latest_permission: Some("read_only"),
                    requested_permission: Some(requested),
                    ..ChatRestartFixture::default()
                },
            );
            if kind == AgentKind::Claude {
                let id = lines.windows(2).find(|args| args[0] == "--resume");
                assert_eq!(
                    id.map(|args| args[1].as_str()),
                    expected,
                    "{legacy}/{requested}"
                );
            } else {
                let request: serde_json::Value = serde_json::from_str(&lines[2]).unwrap();
                assert_eq!(
                    request["method"],
                    if expected.is_some() {
                        "thread/resume"
                    } else {
                        "thread/start"
                    }
                );
                assert_eq!(
                    request["params"]["threadId"].as_str(),
                    expected,
                    "{legacy}/{requested}"
                );
            }
        }
    }

    #[test]
    fn claude_cold_chat_requires_proven_session_permission() {
        assert_cold_chat_permission(AgentKind::Claude, SessionLane::ClaudeSubscription, "sonnet");
    }

    #[test]
    fn codex_cold_chat_requires_proven_session_permission() {
        assert_cold_chat_permission(
            AgentKind::Codex,
            SessionLane::CodexChatGpt { proxied: true },
            "gpt-5.6-sol",
        );
    }

    #[test]
    fn claude_missing_resume_transcript_is_checked_in_the_launch_account() {
        let root = std::env::temp_dir().join(new_uuid_v4());
        let cwd = root.join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        let config = root.join("launch-account");
        let other_config = root.join("other-account");
        let mut environment = crate::wallet::AccountEnvironment::default();
        environment
            .set
            .push(("CLAUDE_CONFIG_DIR".into(), config.as_os_str().to_owned()));
        let other = claude_transcript_directory(&other_config, &cwd);
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join(format!("{LATEST_CHAT_ID}.jsonl")), "{}\n").unwrap();
        assert!(!claude::gui_resume_transcript_exists(
            Some(&environment),
            &cwd,
            LATEST_CHAT_ID
        ));
        let actual = claude_transcript_directory(&config, &cwd);
        std::fs::create_dir_all(&actual).unwrap();
        std::fs::write(actual.join(format!("{LATEST_CHAT_ID}.jsonl")), "{}\n").unwrap();
        assert!(claude::gui_resume_transcript_exists(
            Some(&environment),
            &cwd,
            LATEST_CHAT_ID
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cold_chat_never_borrows_older_native_state() {
        for (case, fixture) in [
            (
                "account",
                ChatRestartFixture {
                    latest_account: Some("another-account"),
                    ..ChatRestartFixture::default()
                },
            ),
            (
                "lane",
                ChatRestartFixture {
                    requested_lane: Some(SessionLane::CodexChatGpt { proxied: true }),
                    ..ChatRestartFixture::default()
                },
            ),
            (
                "model",
                ChatRestartFixture {
                    requested_model: Some("gpt-5.5"),
                    ..ChatRestartFixture::default()
                },
            ),
            (
                "missing latest ID",
                ChatRestartFixture {
                    latest_has_no_id: true,
                    ..ChatRestartFixture::default()
                },
            ),
            (
                "changed subscription policy",
                ChatRestartFixture {
                    latest_subscription_only: true,
                    ..ChatRestartFixture::default()
                },
            ),
            (
                "ID also owned by another conversation",
                ChatRestartFixture {
                    duplicate_native_id: true,
                    ..ChatRestartFixture::default()
                },
            ),
            (
                "freshSession",
                ChatRestartFixture {
                    fresh_session: true,
                    ..ChatRestartFixture::default()
                },
            ),
        ] {
            let lines = restart_chat_startup(
                AgentKind::Codex,
                SessionLane::CodexChatGpt { proxied: false },
                "gpt-5.6-sol",
                fixture,
            );
            let request = lines
                .iter()
                .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
                .find(|value| {
                    matches!(
                        value["method"].as_str(),
                        Some("thread/start" | "thread/resume")
                    )
                })
                .expect("thread startup request");
            assert_eq!(request["method"], "thread/start", "{case}");
            assert!(request["params"].get("threadId").is_none(), "{case}");
        }
    }

    #[test]
    fn late_codex_events_cannot_stop_or_complete_the_next_gui_turn() {
        let session = gui_session_for_stop_tests(
            AgentKind::Codex,
            SessionLane::CodexChatGpt { proxied: false },
            None,
        );
        let error = r#"{"method":"error","params":{"threadId":"native-1","turnId":"turn-1","willRetry":false,"error":{"message":"You've hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}}}"#;
        let old_completion = r#"{"method":"turn/completed","params":{"threadId":"native-1","turn":{"id":"turn-1","items":[],"status":"failed","error":{"message":"You've hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}}}}"#;
        let first_ack = codex_fixture_dispatch(&session, "turn-1");
        // The first error can reach Halv before the start response.
        let (stop, stored, message) = stop_after_lines(&session, &[error.to_string(), first_ack])
            .expect("the first error should stop the first turn");
        assert_eq!(stop.reason, turn_stop::TurnStopReason::UsageLimit);
        assert_eq!(stop.window, Some(turn_stop::UsageLimitWindow::Unknown));
        assert_eq!(stop.turn_id.as_deref(), Some("turn-1"));
        assert_eq!(stop.account_id, None);
        assert_eq!(stored, message);

        let _second_completion = session
            .begin_conversation_turn("conversation-stop", "model-1", false, None, None)
            .unwrap();
        // The old completion is still useful for session accounting, but it
        // must not consume the second bridge before the new request is sent.
        assert_eq!(
            codex_fixture_line(&session, old_completion),
            vec![ConversationEventMapping::Ignore]
        );

        let second_ack = codex_fixture_dispatch(&session, "turn-2");
        for line in [error, old_completion] {
            assert!(codex_fixture_line(&session, line).is_empty());
        }
        assert_eq!(
            codex_fixture_line(&session, &second_ack),
            vec![ConversationEventMapping::Ignore]
        );
        for line in [
            r#"{"method":"turn/started","params":{"threadId":"native-1","turn":{"id":"turn-1","items":[],"status":"inProgress","error":null}}}"#,
            error,
            old_completion,
            r#"{"method":"turn/completed","params":{"threadId":"other-thread","turn":{"id":"turn-2","items":[],"status":"completed","error":null}}}"#,
            r#"{"method":"error","params":{"threadId":"other-thread","turnId":"turn-2","willRetry":false,"error":{"message":"Unrelated quota","codexErrorInfo":"usageLimitExceeded"}}}"#,
        ] {
            assert!(
                codex_fixture_line(&session, line).is_empty(),
                "stale event: {line}"
            );
        }
        let done = r#"{"method":"turn/completed","params":{"threadId":"native-1","turn":{"id":"turn-2","items":[],"status":"completed","error":null}}}"#;
        assert_eq!(
            codex_fixture_line(&session, done),
            vec![ConversationEventMapping::Completed(TurnUsage::default())]
        );
        let (_, stop) = session
            .take_stopped_turn(turn_stop::StopCause::ProviderError)
            .unwrap();
        assert_eq!(stop.reason, turn_stop::TurnStopReason::Error);
        assert_eq!(stop.turn_id.as_deref(), Some("turn-2"));
    }

    #[test]
    fn a_system_default_stop_has_no_account_id() {
        // An unpinned launch with the wallet loaded stores the id of System
        // default in the snapshot (`wallet::active_launch`). The card reads
        // `None` as System default, so the stop must not carry that id.
        let session = gui_session_for_stop_tests(
            AgentKind::Claude,
            SessionLane::ClaudeSubscription,
            Some(crate::wallet::SYSTEM_ACCOUNT_ID),
        );
        assert_eq!(
            session.snapshot().account_id.as_deref(),
            Some(crate::wallet::SYSTEM_ACCOUNT_ID)
        );
        let weekly = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day"},"uuid":"u","session_id":"s"}"#.to_string();
        let failed =
            r#"{"type":"result","subtype":"success","is_error":true,"result":"Weekly limit reached"}"#
                .to_string();
        let (stop, _, _) =
            stop_after_lines(&session, &[weekly, failed]).expect("the limit should stop the turn");
        assert_eq!(stop.reason, turn_stop::TurnStopReason::UsageLimit);
        assert_eq!(stop.account_id, None);
        let payload = serde_json::to_value(&stop).expect("the stop should serialize");
        assert_eq!(payload["accountId"], serde_json::Value::Null);
    }

    #[test]
    fn a_stopped_turn_after_the_cli_exits_has_no_known_reason() {
        let session =
            gui_session_for_stop_tests(AgentKind::Claude, SessionLane::ClaudeSubscription, None);
        let _completion = session
            .begin_conversation_turn("conversation-stop", "model-1", false, None, None)
            .expect("turn should begin");
        session.match_conversation_event(&AgentEvent::SessionExited { code: Some(1) }, None);
        let (_, stop) = session
            .take_stopped_turn(turn_stop::StopCause::Exited)
            .expect("the turn should stop");
        assert_eq!(stop.reason, turn_stop::TurnStopReason::Unavailable);
        assert_eq!(stop.progress, turn_stop::TurnProgress::None);
    }

    #[test]
    fn claude_conversation_reuses_the_session_across_catalog_spellings() {
        let bare = "claude-opus-5-5";
        let catalog = "claude-cli/claude-opus-5-5";
        let lane = SessionLane::ClaudeSubscription;
        let ponytail = PonytailMode::default();
        let mut session = gui_session_for_stop_tests(AgentKind::Claude, lane.clone(), Some("a"));
        Arc::get_mut(&mut session).unwrap().account_pinned = true;
        let chosen = ConversationLaunch {
            account_id: Some("a".to_string()),
            ..Default::default()
        };
        let other_account = ConversationLaunch {
            account_id: Some("b".to_string()),
            ..chosen.clone()
        };
        let fresh = ConversationLaunch {
            fresh_session: true,
            ..chosen.clone()
        };
        for (saved, requested) in [(bare, catalog), (catalog, bare)] {
            for status in ["waiting_input", "exited"] {
                let snapshot = {
                    let mut record = session.record.lock().unwrap();
                    record.model = Some(saved.to_string());
                    record.ponytail_mode = Some(ponytail);
                    record.status = status.to_string();
                    record.clone()
                };
                let facts_for = |model| {
                    session.conversation_facts(
                        &snapshot,
                        AgentKind::Claude,
                        &lane,
                        DEFAULT_PERMISSION_MODE,
                        ponytail,
                        model,
                    )
                };
                let facts = facts_for(requested);
                assert_eq!(facts.live, status == "waiting_input");
                assert!(chosen.reuses(facts), "{saved} -> {requested}, {status}");
                assert!(!chosen.displaces(facts));
                for different in [
                    "claude-cli/claude-sonnet-5",
                    "claude-cli/claude-cli/claude-opus-5-5",
                    "codex-cli/claude-opus-5-5",
                    "claude-opus-5-5/extra",
                ] {
                    assert!(
                        !chosen.reuses(facts_for(different)),
                        "{saved} -> {different}"
                    );
                }
                assert!(!other_account.reuses(facts));
                assert!(!fresh.reuses(facts));
            }
        }
    }

    #[test]
    fn a_native_model_accepts_a_dispatch_id_and_refuses_an_account_or_a_new_session() {
        // The app sends a dispatch ID with every chat message.
        let ordinary = ConversationLaunch {
            dispatch_id: Some(Uuid::new_v4()),
            ..Default::default()
        };
        assert!(!ordinary.needs_agent_session());
        assert!(!ConversationLaunch::default().needs_agent_session());
        for refused in [
            ConversationLaunch {
                account_id: Some("account-a".to_string()),
                ..ordinary.clone()
            },
            ConversationLaunch {
                fresh_session: true,
                ..ordinary.clone()
            },
            ConversationLaunch {
                automatic_continuation: true,
                ..ordinary.clone()
            },
            ConversationLaunch {
                subscription_only: true,
                ..ordinary.clone()
            },
            ConversationLaunch {
                handoff_request_id: Some(Uuid::new_v4()),
                ..ordinary.clone()
            },
        ] {
            assert!(refused.needs_agent_session(), "{refused:?}");
        }
    }

    #[test]
    fn automatic_launch_requires_a_fresh_pinned_session_and_discards_approval_mode() {
        let mut launch = ConversationLaunch {
            automatic_continuation: true,
            ..Default::default()
        };
        assert!(launch.validate_request(true).is_err());
        launch.account_id = Some("target".to_string());
        assert!(launch.validate_request(true).is_err());
        launch.fresh_session = true;
        assert!(launch.validate_request(false).is_err());
        assert!(launch.validate_request(true).is_ok());
        assert_eq!(launch.permission_mode("skip_all").unwrap(), "read_only");
        assert!(launch
            .validate_lane(AgentKind::Codex, &SessionLane::Custom { env: Vec::new() })
            .is_err());
        assert!(launch.requires_codex_subscription(AgentKind::Codex));
    }

    #[test]
    fn subscription_only_does_not_turn_an_ordinary_prompt_into_a_preview() {
        let launch = ConversationLaunch {
            subscription_only: true,
            ..Default::default()
        };
        assert!(launch.validate_request(false).is_ok());
        assert!(launch.memory_prefix_pending().load(Ordering::Relaxed));
        assert_eq!(launch.permission_mode("skip_all").unwrap(), "skip_all");
        assert!(launch.requires_codex_subscription(AgentKind::Codex));
    }

    #[test]
    fn a_chosen_account_matches_only_a_session_pinned_to_it() {
        let active = ConversationLaunch::default();
        assert!(active.runs_account(false, Some("account-a")));
        assert!(active.runs_account(false, None));
        assert!(!active.runs_account(true, Some("account-b")));
        let chosen = ConversationLaunch {
            account_id: Some("account-b".to_string()),
            fresh_session: true,
            ..ConversationLaunch::default()
        };
        assert!(chosen.runs_account(true, Some("account-b")));
        // The session of the active account is never reused for the
        // chosen account, even when it runs the same account id.
        assert!(!chosen.runs_account(false, Some("account-b")));
        assert!(!chosen.runs_account(true, Some("account-a")));
    }

    #[test]
    fn a_codex_follow_up_on_the_account_of_the_continue_reuses_the_handoff_session() {
        // The session that Continue with Codex started: pinned to the active
        // Codex account of the card, here a wallet account and System default.
        for account in ["codex-1", crate::wallet::SYSTEM_ACCOUNT_ID] {
            let handoff = ConversationSessionFacts {
                pinned: true,
                account_id: Some(account),
                live: true,
                same_launch: true,
            };
            // The frontend sends the account of the continue again.
            let follow_up = ConversationLaunch {
                account_id: Some(account.to_string()),
                fresh_session: false,
                ..ConversationLaunch::default()
            };
            assert!(follow_up.reuses(handoff));
            assert!(!follow_up.displaces(handoff));
            // After the app-server exits, the follow-up resumes its thread,
            // and the resumed app-server confirms the subscription again.
            let exited = ConversationSessionFacts {
                live: false,
                ..handoff
            };
            assert!(follow_up.reuses(exited));
            assert!(follow_up.requires_codex_subscription(AgentKind::Codex));

            // Without the account, a send cannot reach the handoff session.
            // It ends it, so the pinned app-server does not stay alive.
            let active = ConversationLaunch::default();
            assert!(!active.reuses(handoff));
            assert!(active.displaces(handoff));
            assert!(!active.requires_codex_subscription(AgentKind::Codex));
        }
    }

    #[test]
    fn a_claude_turn_after_a_codex_continue_ends_the_pinned_codex_session() {
        let codex = ConversationSessionFacts {
            pinned: true,
            account_id: Some("codex-1"),
            live: true,
            same_launch: false,
        };
        for claude in [
            ConversationLaunch::default(),
            ConversationLaunch {
                account_id: Some("claude-b".to_string()),
                fresh_session: false,
                ..ConversationLaunch::default()
            },
        ] {
            assert!(claude.displaces(codex));
            assert!(!claude.reuses(codex));
            assert!(!claude.requires_codex_subscription(AgentKind::Claude));
            // A session that already exited is not stopped again.
            assert!(!claude.displaces(ConversationSessionFacts {
                live: false,
                ..codex
            }));
        }
        // A fresh continue never reuses a session, even on the same account.
        let same = ConversationSessionFacts {
            same_launch: true,
            ..codex
        };
        let fresh = ConversationLaunch {
            account_id: Some("codex-1".to_string()),
            fresh_session: true,
            ..ConversationLaunch::default()
        };
        assert!(!fresh.reuses(same));
        assert!(fresh.displaces(same));
        assert!(fresh.requires_codex_subscription(AgentKind::Codex));
    }

    #[test]
    fn a_launch_asks_the_brief_question_only_while_the_answer_is_unset() {
        let preferences = |task_routing, brief_sharing| AgentPreferences {
            task_routing,
            brief_sharing,
            ..AgentPreferences::default()
        };
        assert!(brief_sharing_question_needed(
            &preferences(true, BriefSharing::Unset),
            AgentKind::Claude
        ));
        assert!(brief_sharing_question_needed(
            &preferences(true, BriefSharing::Unset),
            AgentKind::Codex
        ));
        // Other agents do not route tasks.
        for agent_kind in [
            AgentKind::Antigravity,
            AgentKind::Gemini,
            AgentKind::Grok,
            AgentKind::Kimi,
            AgentKind::Zai,
        ] {
            assert!(!brief_sharing_question_needed(
                &preferences(true, BriefSharing::Unset),
                agent_kind
            ));
        }
        // An answer or the routing switch off stops the question.
        for (task_routing, brief_sharing) in [
            (true, BriefSharing::Allowed),
            (true, BriefSharing::Declined),
            (false, BriefSharing::Unset),
        ] {
            assert!(!brief_sharing_question_needed(
                &preferences(task_routing, brief_sharing),
                AgentKind::Claude
            ));
        }
    }

    #[test]
    fn embedded_terminal_close_classifies_live_and_missing_sessions() {
        assert!(agent_session_is_live("starting"));
        assert!(agent_session_is_live("running"));
        assert!(agent_session_is_live("waiting_input"));
        assert!(!agent_session_is_live("exited"));
        assert!(!agent_session_is_live("failed"));
        assert!(terminal_session_is_missing(
            "terminal session `missing` was not found",
            "missing"
        ));
        assert!(!terminal_session_is_missing(
            "terminal session `other` was not found",
            "missing"
        ));
    }

    impl AgentAdapter for FakeAdapter {
        fn kind(&self) -> AgentKind {
            AgentKind::Codex
        }

        fn probe(&self) -> AgentProbe {
            AgentProbe {
                found: true,
                binary: Some("in-memory".to_string()),
                version: Some("test".to_string()),
                error: None,
            }
        }

        fn permission_flags(&self, _mode: CanonicalMode) -> AgentSessionResult<PermissionFlags> {
            Ok(PermissionFlags::empty())
        }

        fn login_launch_spec(&self) -> AgentSessionResult<LaunchSpec> {
            Err("the fake adapter does not launch a login process".to_string())
        }

        fn interactive_launch_spec(
            &self,
            _ctx: &InteractiveLaunchContext<'_>,
        ) -> AgentSessionResult<LaunchSpec> {
            Err("the fake adapter does not launch an interactive process".to_string())
        }

        fn start(
            &self,
            _ctx: &LaunchContext<'_>,
            _state: &mut AdapterState,
        ) -> AgentSessionResult<AdapterProcess> {
            Ok(AdapterProcess::in_memory())
        }

        fn new_state(
            &self,
            resumed: bool,
            permission_mode: CanonicalMode,
            started_at: Instant,
            _initializing: bool,
        ) -> AdapterState {
            codex::CODEX_ADAPTER.new_state(resumed, permission_mode, started_at, false)
        }

        fn parse_line(&self, _state: &mut AdapterState, line: &str) -> ParsedTurn {
            match line {
                "permission" => {
                    let request = adapter::PendingPermission {
                        request_id: "approval-7".to_string(),
                        rpc_id: serde_json::json!(7),
                        method: "item/commandExecution/requestApproval".to_string(),
                        params: serde_json::json!({ "command": "cargo test" }),
                    };
                    ParsedTurn {
                        events: vec![AgentEvent::PermissionRequest {
                            request_id: request.request_id.clone(),
                            description: "Run cargo test".to_string(),
                            payload_json: request.params.to_string(),
                        }],
                        pending_permissions: vec![request],
                        responses: Vec::new(),
                    }
                }
                "turn" => ParsedTurn {
                    events: vec![
                        AgentEvent::TextDelta {
                            text: "done".to_string(),
                        },
                        AgentEvent::TurnCompleted {
                            usage: TurnUsage {
                                input_tokens: 11,
                                output_tokens: 7,
                                cache_read_tokens: 3,
                                cache_creation_tokens: 2,
                                total_cost_usd: Some(0.04),
                            },
                        },
                    ],
                    ..ParsedTurn::default()
                },
                _ => ParsedTurn::default(),
            }
        }

        fn encode_user_message(
            &self,
            _state: &mut AdapterState,
            text: &str,
            _turn: TurnKind<'_>,
        ) -> AgentSessionResult<Option<String>> {
            Ok(Some(format!("fake:{text}")))
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum RecordedLaunchFailure {
        ReserveSlot,
        Spawn,
        TagConversation,
    }

    #[derive(Clone, Copy)]
    struct RecordedLaunchPath {
        apply_title_state: bool,
        close_surface_on_tag_failure: bool,
    }

    impl RecordedLaunchPath {
        fn run(self, failure: Option<RecordedLaunchFailure>) -> Vec<&'static str> {
            let mut steps = vec![
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
            ];
            if failure == Some(RecordedLaunchFailure::ReserveSlot) {
                steps.push("shutdown_proxy");
                return steps;
            }
            steps.push("spawn");
            if failure == Some(RecordedLaunchFailure::Spawn) {
                steps.extend(["shutdown_proxy", "release_slot"]);
                return steps;
            }
            steps.push("register");
            if self.apply_title_state {
                steps.push("title_state");
            }
            steps.push("tag_conversation");
            if failure == Some(RecordedLaunchFailure::TagConversation) {
                if self.close_surface_on_tag_failure {
                    steps.push("close_surface");
                }
                return steps;
            }
            steps.push("lifecycle");
            steps
        }
    }

    fn assert_recorded_launch_path(path: RecordedLaunchPath, expected: &[&str]) {
        assert_eq!(path.run(None), expected);
        assert_eq!(
            path.run(Some(RecordedLaunchFailure::ReserveSlot)),
            [
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "shutdown_proxy",
            ]
        );
        assert_eq!(
            path.run(Some(RecordedLaunchFailure::Spawn)),
            [
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "shutdown_proxy",
                "release_slot",
            ]
        );
    }

    #[test]
    fn terminal_create_records_launch_sequence_and_unwind() {
        let path = RecordedLaunchPath {
            apply_title_state: true,
            close_surface_on_tag_failure: false,
        };
        assert_recorded_launch_path(
            path,
            &[
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "register",
                "title_state",
                "tag_conversation",
                "lifecycle",
            ],
        );
        assert_eq!(
            path.run(Some(RecordedLaunchFailure::TagConversation)),
            [
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "register",
                "title_state",
                "tag_conversation",
            ]
        );
    }

    #[test]
    fn terminal_duplicate_records_launch_sequence_and_unwind() {
        let path = RecordedLaunchPath {
            apply_title_state: false,
            close_surface_on_tag_failure: true,
        };
        assert_recorded_launch_path(
            path,
            &[
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "register",
                "tag_conversation",
                "lifecycle",
            ],
        );
        assert_eq!(
            path.run(Some(RecordedLaunchFailure::TagConversation)),
            [
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "register",
                "tag_conversation",
                "close_surface",
            ]
        );
    }

    #[test]
    fn ghostty_launch_records_launch_sequence_and_unwind() {
        let path = RecordedLaunchPath {
            apply_title_state: true,
            close_surface_on_tag_failure: false,
        };
        assert_recorded_launch_path(
            path,
            &[
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "register",
                "title_state",
                "tag_conversation",
                "lifecycle",
            ],
        );
        assert_eq!(
            path.run(Some(RecordedLaunchFailure::TagConversation)),
            [
                "credentials",
                "proxy_context",
                "nested_codex_home",
                "launch_spec",
                "project_name",
                "reserve_slot",
                "spawn",
                "register",
                "title_state",
                "tag_conversation",
            ]
        );
    }

    #[test]
    fn registry_drives_fake_adapter_events_permissions_and_settled_usage_in_memory() {
        let manager = AgentSessionManager::default();
        manager
            .register_in_memory_adapter("fake-session", &FAKE_ADAPTER)
            .expect("fake adapter should register");

        manager
            .drive_in_memory_adapter_line("fake-session", "permission")
            .expect("permission event should flow through the registry");
        manager
            .respond_in_memory_permission("fake-session", "approval-7", true)
            .expect("permission response should bridge through adapter state");
        manager
            .drive_in_memory_adapter_line("fake-session", "turn")
            .expect("turn events should flow through the registry");

        let sessions = manager
            .in_memory_sessions
            .lock()
            .expect("in-memory agent sessions lock poisoned");
        let session = sessions
            .get("fake-session")
            .expect("fake session should remain registered");
        assert_eq!(
            session.events,
            vec![
                AgentEvent::PermissionRequest {
                    request_id: "approval-7".to_string(),
                    description: "Run cargo test".to_string(),
                    payload_json: r#"{"command":"cargo test"}"#.to_string(),
                },
                AgentEvent::PermissionResolved {
                    request_id: "approval-7".to_string(),
                    approved: true,
                },
                AgentEvent::TextDelta {
                    text: "done".to_string(),
                },
                AgentEvent::TurnCompleted {
                    usage: TurnUsage {
                        input_tokens: 11,
                        output_tokens: 7,
                        cache_read_tokens: 3,
                        cache_creation_tokens: 2,
                        total_cost_usd: Some(0.04),
                    },
                },
            ]
        );
        assert_eq!(
            session.responses,
            [r#"{"id":7,"result":{"decision":"accept"}}"#.to_string()]
        );
        assert_eq!(
            session.settled_usage,
            Some(TurnUsage {
                input_tokens: 11,
                output_tokens: 7,
                cache_read_tokens: 3,
                cache_creation_tokens: 2,
                total_cost_usd: Some(0.04),
            })
        );
        assert!(session.state.pending_permissions_empty());
    }

    pub(super) fn pending_permission(request_id: &str) -> adapter::PendingPermission {
        adapter::PendingPermission {
            request_id: request_id.to_string(),
            rpc_id: serde_json::json!(request_id),
            method: "item/commandExecution/requestApproval".to_string(),
            params: serde_json::json!({ "command": "git status" }),
        }
    }

    #[test]
    fn unknown_or_resolved_permission_request_id_errors() {
        let pending = HashMap::new();
        let error = find_pending_permission(&pending, "approval-1")
            .expect_err("an unknown request must fail");

        assert_eq!(
            error,
            "permission request `approval-1` is unknown or already resolved"
        );
    }

    #[test]
    fn child_exit_resolves_and_removes_pending_permissions() {
        let mut pending = HashMap::from([
            ("approval-2".to_string(), pending_permission("approval-2")),
            ("approval-1".to_string(), pending_permission("approval-1")),
        ]);

        let events = drain_pending_permission_events(&mut pending);

        assert!(pending.is_empty());
        assert_eq!(
            events,
            vec![
                AgentEvent::PermissionResolved {
                    request_id: "approval-1".to_string(),
                    approved: false,
                },
                AgentEvent::PermissionResolved {
                    request_id: "approval-2".to_string(),
                    approved: false,
                },
            ]
        );
    }

    #[test]
    fn memory_prefix_is_added_only_to_the_first_session_turn() {
        let memory_prefix_pending = ConversationLaunch::default().memory_prefix_pending();
        let original_text = "Implement the change.";
        let first = prefix_memories_for_first_turn(&memory_prefix_pending, original_text, || {
            Some("## Memories\n\n- Use pnpm.".to_string())
        });
        let second = prefix_memories_for_first_turn(&memory_prefix_pending, original_text, || {
            panic!("the second turn must not load memories")
        });

        assert_eq!(
            first,
            "<halv-memories>\n## Memories\n\n- Use pnpm.\n</halv-memories>\n\nImplement the change."
        );
        assert_eq!(second, original_text);
        assert!(!memory_prefix_pending.load(Ordering::SeqCst));
    }

    #[test]
    fn memory_prefix_waits_until_memories_exist() {
        let memory_prefix_pending = ConversationLaunch::default().memory_prefix_pending();
        let original_text = "Implement the change.";
        let first = prefix_memories_for_first_turn(&memory_prefix_pending, original_text, || None);

        assert_eq!(first, original_text);
        assert!(memory_prefix_pending.load(Ordering::SeqCst));

        let second = prefix_memories_for_first_turn(&memory_prefix_pending, original_text, || {
            Some("## Memories\n\n- Use pnpm.".to_string())
        });
        let third = prefix_memories_for_first_turn(&memory_prefix_pending, original_text, || {
            panic!("the third turn must not load memories")
        });

        assert_eq!(
            second,
            "<halv-memories>\n## Memories\n\n- Use pnpm.\n</halv-memories>\n\nImplement the change."
        );
        assert_eq!(third, original_text);
    }

    #[cfg(unix)]
    #[test]
    fn cli_receives_exact_handoff_text_without_memories_on_any_turn() {
        use std::process::Stdio;

        let approved_text = "  Approved: \"café\"\n\nKeep this line.\t\n";
        let follow_up_text = "Follow up.";
        let memories = "## Memories\n\n- Global fixture.\n- Project fixture.";
        let adapter = adapter_for(AgentKind::Codex);

        for fresh_session in [false, true] {
            let launch = ConversationLaunch {
                fresh_session,
                ..ConversationLaunch::default()
            };
            let memory_prefix_pending = launch.memory_prefix_pending();
            let mut adapter_state =
                adapter.new_state(false, CanonicalMode::Ask, Instant::now(), false);
            // The simulated CLI echoes the JSON-RPC requests it reads from stdin.
            let mut child = Command::new("/bin/cat")
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("CLI fixture should start");
            let writer = ProtocolWriter::spawn(child.stdin.take().expect("fixture stdin"));
            let mut memory_loads = 0;
            for text in [approved_text, follow_up_text] {
                let text = prefix_memories_for_first_turn(&memory_prefix_pending, text, || {
                    memory_loads += 1;
                    Some(memories.to_string())
                });
                let line = adapter
                    .encode_user_message(
                        &mut adapter_state,
                        &text,
                        TurnKind::Start {
                            cli_session_id: Some("fixture-thread"),
                        },
                    )
                    .expect("turn should encode")
                    .expect("turn should write to the CLI");
                writer.enqueue_line(&line).expect("turn should enqueue");
            }
            drop(writer);
            let output = child.wait_with_output().expect("CLI fixture should exit");
            assert!(output.status.success());
            let stdout = String::from_utf8(output.stdout).expect("CLI input should be UTF-8");
            let requests = stdout
                .lines()
                .map(|line| {
                    serde_json::from_str::<serde_json::Value>(line).expect("valid JSON-RPC")
                })
                .collect::<Vec<_>>();
            assert_eq!(requests.len(), 2);
            let received = |index: usize| {
                assert_eq!(requests[index]["method"], "turn/start");
                requests[index]["params"]["input"][0]["text"]
                    .as_str()
                    .expect("CLI should receive a text input")
                    .as_bytes()
            };
            if fresh_session {
                assert_eq!(received(0), approved_text.as_bytes());
                assert_eq!(memory_loads, 0);
            } else {
                let prefixed =
                    format!("<halv-memories>\n{memories}\n</halv-memories>\n\n{approved_text}");
                assert_eq!(received(0), prefixed.as_bytes());
                assert_eq!(memory_loads, 1);
            }
            assert_eq!(received(1), follow_up_text.as_bytes());

            // The completion policy is per turn, even when the CLI session
            // that handled the handoff also handles the ordinary follow-up.
            let mut background_requests = Vec::new();
            for (index, preview_only) in [fresh_session, false].into_iter().enumerate() {
                maybe_schedule_conversation_memories(
                    preview_only,
                    "Fixture assistant reply",
                    || Ok(Some(String::from_utf8(received(index).to_vec()).unwrap())),
                    |user| background_requests.push(user.to_string()),
                )
                .unwrap();
            }
            if fresh_session {
                assert_eq!(background_requests, [follow_up_text]);
            } else {
                assert_eq!(background_requests.len(), 2);
                assert_eq!(background_requests[0].as_bytes(), received(0));
                assert_eq!(background_requests[1], follow_up_text);
            }
        }
    }

    #[test]
    fn latest_user_message_for_memory_ignores_errors_and_returns_the_newest_user() {
        let path = std::env::temp_dir().join(format!(
            "halv-agent-memory-user-message-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("test storage should open");
        let conversation_id = storage
            .ensure_conversation(None, "Memory test", "gpt-5.5", None)
            .expect("conversation should create");
        for (content, error) in [
            ("Older successful user message", false),
            ("Newest successful user message", false),
            ("Errored user message", true),
        ] {
            storage
                .insert_message(NewMessage {
                    conversation_id: &conversation_id,
                    role: "user",
                    content,
                    model: Some("gpt-5.5"),
                    input_tokens: None,
                    output_tokens: None,
                    error,
                    mentions: None,
                })
                .expect("user message should insert");
        }

        assert_eq!(
            latest_user_message_for_memory(&storage, &conversation_id)
                .expect("latest user message should load")
                .as_deref(),
            Some("Newest successful user message")
        );
        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn protocol_writer_reports_a_full_queue_instead_of_blocking() {
        // The writer blocks until the test drops `unblock`.
        struct BlockedWriter(std::sync::mpsc::Receiver<()>);
        impl Write for BlockedWriter {
            fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
                let _ = self.0.recv();
                Ok(buffer.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let (unblock, blocked) = std::sync::mpsc::channel();
        let writer =
            ProtocolWriter::spawn_with(BlockedWriter(blocked), 1, Duration::from_millis(50));
        writer
            .enqueue_line("first")
            .expect("the writer thread takes the first line");
        writer
            .enqueue_line("second")
            .expect("the queue holds one waiting line");
        let error = writer
            .enqueue_line("third")
            .expect_err("a full queue must fail instead of a hang");
        assert!(
            error.contains("failed to write agent protocol message"),
            "{error}"
        );
        drop(unblock);
    }

    #[test]
    fn protocol_writer_reports_the_stdin_failure_after_the_thread_stops() {
        struct FailingWriter;
        impl Write for FailingWriter {
            fn write(&mut self, _buffer: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "stdin gone",
                ))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let writer = ProtocolWriter::spawn_with(FailingWriter, 4, Duration::from_millis(50));
        let deadline = Instant::now() + Duration::from_secs(5);
        let error = loop {
            match writer.enqueue_line("line") {
                Ok(()) => {
                    assert!(Instant::now() < deadline, "the writer thread must stop");
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => break error,
            }
        };
        assert!(error.contains("stdin gone"), "{error}");
    }

    fn flag_text(values: &[OsString]) -> Vec<String> {
        values
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn agent_session_forget_rejects_running_and_removes_exited_record() {
        let mut sessions = HashMap::from([
            ("running".to_string(), "running".to_string()),
            ("exited".to_string(), "exited".to_string()),
        ]);

        let error = remove_stopped_agent_session(&mut sessions, "running", Clone::clone)
            .expect_err("a running session must remain registered");
        assert_eq!(error, "agent session `running` is running");
        assert!(sessions.contains_key("running"));

        remove_stopped_agent_session(&mut sessions, "exited", Clone::clone)
            .expect("an exited session can be forgotten");
        assert!(!sessions.contains_key("exited"));
    }

    #[test]
    fn rehydrated_agent_record_restores_the_persisted_session() {
        let row = AgentSessionRow {
            id: "adopted-session".to_string(),
            agent_kind: "grok".to_string(),
            lane: "grok_api_key".to_string(),
            mode: "terminal_embedded".to_string(),
            ponytail_mode: Some("ultra".to_string()),
            project_id: Some(41),
            conversation_id: Some("conversation-9".to_string()),
            cwd: "/tmp/adopted".to_string(),
            cli_session_id: Some("cli-session-12".to_string()),
            custom_title: Some("Custom".to_string()),
            default_title: "Grok 3".to_string(),
            generated_title: Some("Generated".to_string()),
            ai_vault_title: Some("Vault".to_string()),
            ai_vault_session_id: Some("vault-session-2".to_string()),
            generation: 8,
            status: "running".to_string(),
            created_at: "2026-08-24T10:00:00Z".to_string(),
            last_active_at: "2026-08-24T10:05:00Z".to_string(),
            exit_code: None,
            rtk_db_path: None,
            crux_ledger_path: None,
            headroom_route: None,
            account_id: None,
        };
        let terminal = TerminalSession {
            id: row.id.clone(),
            title: Some("Adopted".to_string()),
            project_id: Some(99),
            conversation_id: None,
            project_name: "Project".to_string(),
            cwd: "/tmp/terminal-metadata".to_string(),
            shell: "zsh".to_string(),
            pid: 4242,
            execution_profile: "full_access".to_string(),
            agent_kind: Some("grok".to_string()),
            status: "running".to_string(),
            cols: 100,
            rows: 24,
            started_at: "2026-08-24T10:00:00Z".to_string(),
            exited_at: None,
            exit_code: None,
            signal: None,
            continued_from: None,
            shell_tab_id: None,
        };

        let savings_paths = SessionSavingsPaths::from_paths(
            &row.id,
            row.rtk_db_path.as_deref(),
            row.crux_ledger_path.as_deref(),
        );
        let (record, lane, route) =
            rehydrated_agent_session_record(&row, &terminal, false, &savings_paths)
                .expect("adopted session should rehydrate");
        // A row from 1.0.0 has no saved route, so the lane tells it.
        assert_eq!(route, HeadroomRoute::Engine);

        assert_eq!(record.id, row.id);
        assert_eq!(record.agent_kind, AgentKind::Grok);
        assert_eq!(record.lane_kind, SessionLaneKind::GrokApiKey);
        assert_eq!(record.mode, SessionMode::TerminalEmbedded);
        assert_eq!(record.ponytail_mode, Some(PonytailMode::Ultra));
        assert_eq!(record.project_id, Some(41));
        assert_eq!(record.conversation_id.as_deref(), Some("conversation-9"));
        assert_eq!(record.cwd, "/tmp/adopted");
        assert_eq!(record.pid, 4242);
        assert_eq!(record.cli_session_id.as_deref(), Some("cli-session-12"));
        assert_eq!(record.custom_title.as_deref(), Some("Custom"));
        assert_eq!(record.default_title, "Grok 3");
        assert_eq!(record.generated_title.as_deref(), Some("Generated"));
        assert_eq!(record.generation, 8);
        assert!(record.savings_sources.proxy);
        assert_eq!(
            record.ai_vault_title,
            Some(AiVaultSessionTitle {
                session_id: "vault-session-2".to_string(),
                title: "Vault".to_string(),
            })
        );
        assert!(matches!(&lane, SessionLane::GrokApiKey { .. }));

        let managed = build_rehydrated_managed_session(
            record,
            lane,
            savings_paths,
            Arc::new(AtomicUsize::new(0)),
            Some(SidecarManager::new(8787)),
        );
        assert!(managed.savings_meter.is_some());
        assert!(managed.terminal_savings.is_some());
        assert_eq!(
            managed.rtk_source_path,
            exec::rtk_session_database_path(&row.id)
        );
        assert_eq!(
            managed.crux_source_path,
            exec::crux_session_ledger_path(&row.id)
        );
    }

    #[test]
    fn legacy_rows_read_the_route_from_the_lane() {
        use HeadroomRoute::{Direct, Engine, Isolated, Workers};
        for (agent_kind, lane_kind, subscription, expected) in [
            (
                AgentKind::Claude,
                SessionLaneKind::ClaudeSubscription,
                true,
                Engine,
            ),
            // The opt-in was off, but the nested Codex home still routed the
            // JEV workers through the engine.
            (
                AgentKind::Claude,
                SessionLaneKind::ClaudeSubscription,
                false,
                Workers,
            ),
            (
                AgentKind::Claude,
                SessionLaneKind::ClaudeApiKey,
                false,
                Engine,
            ),
            (AgentKind::Zai, SessionLaneKind::ZaiGlm, false, Engine),
            (AgentKind::Claude, SessionLaneKind::Custom, false, Engine),
            (AgentKind::Grok, SessionLaneKind::GrokApiKey, false, Engine),
            (
                AgentKind::Codex,
                SessionLaneKind::CodexChatGpt,
                false,
                Engine,
            ),
            (
                AgentKind::Kimi,
                SessionLaneKind::KimiApiKey,
                false,
                Isolated,
            ),
            (
                AgentKind::Kimi,
                SessionLaneKind::KimiSubscription,
                false,
                Isolated,
            ),
            // These lanes had no engine context in 1.0.0.
            (AgentKind::Grok, SessionLaneKind::Custom, false, Direct),
            (AgentKind::Codex, SessionLaneKind::Custom, false, Direct),
        ] {
            assert_eq!(
                rehydrated_headroom_route(None, agent_kind, lane_kind, subscription),
                expected,
                "{agent_kind:?} {lane_kind:?} {subscription}"
            );
        }
    }

    #[test]
    fn a_saved_route_wins_over_the_lane_rule() {
        let route = |stored| {
            rehydrated_headroom_route(
                stored,
                AgentKind::Claude,
                SessionLaneKind::ClaudeApiKey,
                true,
            )
        };
        // A session launched with the engine off went direct.
        assert_eq!(route(Some("direct")), HeadroomRoute::Direct);
        assert_eq!(route(Some("workers")), HeadroomRoute::Workers);
        assert_eq!(route(Some("engine")), HeadroomRoute::Engine);
        // A damaged value falls back to the lane rule.
        assert_eq!(route(Some("bogus")), HeadroomRoute::Engine);
        for route in [
            HeadroomRoute::Direct,
            HeadroomRoute::Engine,
            HeadroomRoute::Workers,
            HeadroomRoute::Isolated,
        ] {
            assert_eq!(
                HeadroomRoute::from_storage_name(route.storage_name()),
                Some(route)
            );
        }
    }

    #[test]
    fn only_shared_engine_routes_need_the_engine_after_a_restart() {
        assert!(HeadroomRoute::Engine.needs_shared_engine());
        assert!(HeadroomRoute::Workers.needs_shared_engine());
        // Kimi's isolated engine stops with the app and its port is not
        // saved, so the shared engine cannot serve it.
        assert!(!HeadroomRoute::Isolated.needs_shared_engine());
        assert!(!HeadroomRoute::Direct.needs_shared_engine());

        assert!(HeadroomRoute::Engine.proxy_source());
        assert!(HeadroomRoute::Isolated.proxy_source());
        assert!(!HeadroomRoute::Workers.proxy_source());
        assert!(!HeadroomRoute::Direct.proxy_source());
    }

    #[test]
    fn a_launch_saves_the_route_of_its_context() {
        let meter = |shutdown_on_exit| SessionSavingsMeter {
            sidecar: SidecarManager::new(4330),
            project: "session-3".to_string(),
            before: Mutex::new(None),
            shutdown_on_exit,
        };
        assert_eq!(HeadroomRoute::of_launch(None, false), HeadroomRoute::Direct);
        assert_eq!(
            HeadroomRoute::of_launch(Some(&meter(false)), true),
            HeadroomRoute::Engine
        );
        assert_eq!(
            HeadroomRoute::of_launch(Some(&meter(false)), false),
            HeadroomRoute::Workers
        );
        assert_eq!(
            HeadroomRoute::of_launch(Some(&meter(true)), true),
            HeadroomRoute::Isolated
        );
        // An engine-off context has no meter: the session went direct.
        assert!(SessionProxyContext::direct()
            .savings_meter("session-3")
            .is_none());
    }

    #[test]
    fn permission_mapping_covers_each_agent_and_halv_policy() {
        let modes = [
            "read_only",
            "ask",
            "on_request",
            "on_failure",
            "never",
            "skip_all",
        ];
        let claude_args = [
            vec![
                "--permission-mode",
                "plan",
                "--disallowedTools=ExitPlanMode",
            ],
            vec!["--permission-mode", "default"],
            vec!["--permission-mode", "auto"],
            vec!["--permission-mode", "acceptEdits"],
            vec!["--permission-mode", "dontAsk"],
            vec!["--dangerously-skip-permissions"],
        ];
        let claude_compatible_args = [
            vec![
                "--permission-mode",
                "plan",
                "--disallowedTools=ExitPlanMode",
            ],
            vec!["--permission-mode", "default"],
            vec!["--permission-mode", "default"],
            vec!["--permission-mode", "acceptEdits"],
            vec!["--permission-mode", "dontAsk"],
            vec!["--dangerously-skip-permissions"],
        ];
        let codex_args = [
            vec!["--sandbox", "read-only", "--ask-for-approval", "never"],
            vec![
                "--sandbox",
                "workspace-write",
                "--ask-for-approval",
                "on-request",
            ],
            vec![
                "--sandbox",
                "workspace-write",
                "--ask-for-approval",
                "on-request",
                "-c",
                "approvals_reviewer=\"auto_review\"",
            ],
            vec![
                "-c",
                "approval_policy=\"on-failure\"",
                "-c",
                "sandbox_mode=\"workspace-write\"",
            ],
            vec![
                "--sandbox",
                "workspace-write",
                "--ask-for-approval",
                "never",
            ],
            vec!["--yolo"],
        ];
        let codex_settings = [
            ("never", "read-only"),
            ("on-request", "workspace-write"),
            ("on-request", "workspace-write"),
            ("on-failure", "workspace-write"),
            ("never", "workspace-write"),
            ("never", "danger-full-access"),
        ];

        for (index, mode) in modes.iter().enumerate() {
            let claude = permission_flags(AgentKind::Claude, mode)
                .expect("Claude permission mode should map");
            assert_eq!(flag_text(&claude.cli_args()), claude_args[index]);
            assert!(claude.config_overrides.is_empty());

            for agent_kind in [AgentKind::Grok, AgentKind::Zai] {
                let flags = permission_flags(agent_kind, mode)
                    .expect("Claude-compatible permission mode should map");
                assert_eq!(flag_text(&flags.cli_args()), claude_compatible_args[index]);
                assert!(flags.config_overrides.is_empty());
            }

            let codex = permission_flags(AgentKind::Codex, mode).expect("Codex mode should map");
            assert_eq!(flag_text(&codex.cli_args()), codex_args[index]);
            let settings = codex
                .codex_settings
                .expect("Codex mode should include app-server settings");
            assert_eq!(
                (settings.approval_policy, settings.sandbox),
                codex_settings[index]
            );
            match *mode {
                "on_request" => assert_eq!(
                    flag_text(&codex.config_overrides),
                    ["approvals_reviewer=\"auto_review\""]
                ),
                "on_failure" => assert_eq!(
                    flag_text(&codex.config_overrides),
                    [
                        "approval_policy=\"on-failure\"",
                        "sandbox_mode=\"workspace-write\"",
                    ]
                ),
                _ => assert!(codex.config_overrides.is_empty()),
            }

            let kimi = permission_flags(AgentKind::Kimi, mode).expect("Kimi mode should map");
            let expected = if *mode == "skip_all" {
                vec!["--yolo"]
            } else {
                Vec::new()
            };
            assert_eq!(flag_text(&kimi.cli_args()), expected);
            assert!(kimi.config_overrides.is_empty());
        }

        assert!(permission_flags(AgentKind::Claude, "unexpected").is_err());
    }

    #[test]
    fn the_rate_limit_hook_must_belong_to_the_refused_session_and_current_turn() {
        let hook = crate::agent_status::StopFailure {
            error: "rate_limit".into(),
            cli_session_id: Some("fixture-session".into()),
            turn_started_at: Some(20_000),
            at: 23_000,
        };
        assert!(limit_hook_agrees(
            &hook,
            Some("fixture-session"),
            Some(22_900)
        ));
        assert!(!limit_hook_agrees(
            &hook,
            Some("other-session"),
            Some(22_900)
        ));
        assert!(!limit_hook_agrees(
            &hook,
            Some("fixture-session"),
            Some(19_999)
        ));
        assert!(!limit_hook_agrees(&hook, Some("fixture-session"), None));
        assert!(!limit_hook_agrees(
            &crate::agent_status::StopFailure {
                turn_started_at: None,
                ..hook
            },
            Some("fixture-session"),
            Some(22_900)
        ));
    }

    #[test]
    fn a_limit_continuation_accepts_only_a_named_claude_resume() {
        let lane = SessionLane::ClaudeSubscription;
        assert!(check_limit_continuation(
            AgentKind::Claude,
            &lane,
            Some("cli-id"),
            Some("acct-b"),
            None
        )
        .is_ok());
        for (agent, id, account, prompt) in [
            (AgentKind::Claude, None, Some("acct-b"), None),
            (AgentKind::Claude, Some("cli-id"), None, None),
            (
                AgentKind::Claude,
                Some("cli-id"),
                Some("acct-b"),
                Some("untrusted prompt"),
            ),
            (AgentKind::Codex, Some("cli-id"), Some("acct-b"), None),
        ] {
            assert!(check_limit_continuation(agent, &lane, id, account, prompt).is_err());
        }
    }

    #[test]
    fn a_limit_continuation_runs_only_from_a_claude_pane_to_claude() {
        assert!(check_limit_continuation_route(AgentKind::Claude, AgentKind::Claude).is_ok());
        for (source, destination) in [
            (AgentKind::Codex, AgentKind::Claude),
            (AgentKind::Codex, AgentKind::Codex),
            (AgentKind::Claude, AgentKind::Codex),
            (AgentKind::Antigravity, AgentKind::Claude),
            (AgentKind::Claude, AgentKind::Antigravity),
            (AgentKind::Gemini, AgentKind::Claude),
        ] {
            assert!(
                check_limit_continuation_route(source, destination).is_err(),
                "{source:?} -> {destination:?}"
            );
        }
    }

    #[test]
    fn a_codex_refusal_survives_a_reload_only_while_the_pane_and_turn_own_it() {
        use codex_limit::tests::{refused, started, user, T0};
        let directory = std::env::temp_dir().join(format!(
            "halv-codex-limit-reload-{:032x}",
            rand::random::<u128>()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let rollout = directory.join("rollout.jsonl");
        let rows = [
            started(T0, "turn-1"),
            user(T0 + 1),
            refused(T0 + 2, "turn-1"),
        ];
        let text = "{\"type\":\"session_meta\",\"payload\":{\"id\":\"rollout-1\",\"cwd\":\"/work/project\"}}\n".to_owned()
            + &rows
                .iter()
                .map(|row| format!("{row}\n"))
                .collect::<String>();
        std::fs::write(&rollout, &text).unwrap();
        let canonical_root = directory.canonicalize().unwrap();
        let bound = codex_limit::BoundRollout::bind(
            &directory,
            canonical_root.clone(),
            canonical_root.join("rollout.jsonl"),
            "rollout-1",
            Path::new("/work/project"),
        )
        .unwrap();
        let managed = gui_session_for_stop_tests(
            AgentKind::Codex,
            SessionLane::CodexChatGpt { proxied: false },
            Some("acct-pane"),
        );
        let mut row = managed.snapshot();
        row.mode = SessionMode::TerminalEmbedded;
        row.cli_session_id = Some("rollout-1".to_string());
        let event = transcript_watcher::TerminalUsageLimit {
            agent_kind: AgentKind::Codex,
            session_id: row.id.clone(),
            cli_session_id: "rollout-1".to_string(),
            account_id: Some("acct-pane".to_string()),
            window: claude_limit::LimitWindow::Unknown,
            resets_at: None,
            refused_at: Some((T0 + 2) * 1_000),
            prompt_known: true,
            tool_activity: false,
            failed_response_had_no_tool_call: None,
            partial_output: Some(false),
            refusal_uuid: "turn-1".to_string(),
            turn_seq: Some(1),
            proof_revision: Some(1),
            proof_lost: false,
            restart_attempted: false,
            manual_resume_available: false,
        };
        assert!(codex_limit_still_current(&row, &event, Some(&bound)));
        assert!(!codex_limit_still_current(&row, &event, None));

        let mut other_account = event.clone();
        other_account.account_id = Some("acct-global".to_string());
        assert!(!codex_limit_still_current(
            &row,
            &other_account,
            Some(&bound)
        ));
        let mut claude = event.clone();
        claude.agent_kind = AgentKind::Claude;
        assert!(!codex_limit_still_current(&row, &claude, Some(&bound)));
        let mut other_rollout = event.clone();
        other_rollout.cli_session_id = "rollout-2".to_string();
        assert!(!codex_limit_still_current(
            &row,
            &other_rollout,
            Some(&bound)
        ));
        let mut other_pane = event.clone();
        other_pane.session_id = "another-pane".to_string();
        assert!(!codex_limit_still_current(&row, &other_pane, Some(&bound)));
        let mut api_key_row = row.clone();
        api_key_row.lane_kind = SessionLaneKind::Custom;
        assert!(!codex_limit_still_current(
            &api_key_row,
            &event,
            Some(&bound)
        ));
        let mut exited = row.clone();
        exited.status = "exited".to_string();
        assert!(!codex_limit_still_current(&exited, &event, Some(&bound)));

        // A partial ordinary record hides the refusal until that record completes.
        let neutral = codex_limit::tests::event(
            T0 + 3,
            serde_json::json!({"type": "thread_settings_applied"}),
        );
        use std::io::Write as _;
        let mut writer = std::fs::OpenOptions::new()
            .append(true)
            .open(&rollout)
            .unwrap();
        write!(writer, "{neutral}").unwrap();
        assert!(!codex_limit_still_current(&row, &event, Some(&bound)));
        writeln!(writer).unwrap();
        drop(writer);
        assert!(codex_limit_still_current(&row, &event, Some(&bound)));
        // Neither a missing path nor a replacement with identical bytes keeps the proof.
        let backup = directory.join("original.jsonl");
        std::fs::rename(&rollout, &backup).unwrap();
        assert!(!codex_limit_still_current(&row, &event, Some(&bound)));
        std::fs::copy(&backup, &rollout).unwrap();
        assert!(!codex_limit_still_current(&row, &event, Some(&bound)));
        std::fs::remove_file(&rollout).unwrap();
        std::fs::rename(backup, &rollout).unwrap();

        // A later turn answers the refusal.
        std::fs::write(&rollout, format!("{text}{}", started(T0 + 60, "turn-2"))).unwrap();
        assert!(!codex_limit_still_current(&row, &event, Some(&bound)));
        std::fs::write(&rollout, format!("{text}{}\n", started(T0 + 60, "turn-2"))).unwrap();
        assert!(!codex_limit_still_current(&row, &event, Some(&bound)));
        drop(bound);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_limit_continuation_pins_the_checked_token_and_only_automatic_adds_a_prompt() {
        for automatic in [false, true] {
            let mut spec = LaunchSpec {
                program: PathBuf::from("claude-fixture"),
                args: ["--settings", "override", "--resume", "cli-id"]
                    .map(OsString::from)
                    .to_vec(),
                env: [
                    ("CLAUDE_CONFIG_DIR", "/b"),
                    ("ANTHROPIC_API_KEY", "fixture"),
                    ("HTTPS_PROXY", "fixture"),
                ]
                .map(|(key, value)| (key.into(), value.into()))
                .to_vec(),
                env_remove: vec![],
            };
            pin_claude_terminal_subscription(
                &mut spec,
                Path::new("/b"),
                "fixture-checked".into(),
                automatic,
                None,
            );
            assert!(spec
                .env
                .contains(&("CLAUDE_CODE_OAUTH_TOKEN".into(), "fixture-checked".into())));
            assert!(spec
                .env
                .contains(&("CLAUDE_CONFIG_DIR".into(), "/b".into())));
            assert!(!spec
                .env
                .iter()
                .any(|(key, _)| key == "ANTHROPIC_API_KEY" || key == "HTTPS_PROXY"));
            assert!(!spec.args.iter().any(|arg| arg == "override"));
            assert_eq!(
                spec.args
                    .iter()
                    .filter(|arg| *arg == LIMIT_CONTINUE_PROMPT)
                    .count(),
                usize::from(automatic)
            );
            assert!(spec
                .args
                .windows(2)
                .any(|args| args[0] == "--resume" && args[1] == "cli-id"));
        }
    }

    #[test]
    fn initial_prompt_arg_rides_only_on_fresh_supported_launches() {
        assert_eq!(
            initial_prompt_arg(AgentKind::Claude, None, Some(" oi ")),
            Some(OsString::from("oi"))
        );
        assert_eq!(
            initial_prompt_arg(AgentKind::Codex, None, Some("oi")),
            Some(OsString::from("oi"))
        );
        assert_eq!(
            initial_prompt_arg(AgentKind::Zai, None, Some("oi")),
            Some(OsString::from("oi"))
        );
        assert_eq!(
            initial_prompt_arg(AgentKind::Grok, None, Some("oi")),
            Some(OsString::from("oi"))
        );
        // A resumed CLI already holds its history; no prompt argument.
        assert_eq!(
            initial_prompt_arg(AgentKind::Claude, Some("cli-id"), Some("oi")),
            None
        );
        // Kimi and Antigravity keep typed delivery.
        assert_eq!(initial_prompt_arg(AgentKind::Kimi, None, Some("oi")), None);
        assert_eq!(
            initial_prompt_arg(AgentKind::Antigravity, None, Some("oi")),
            None
        );
        assert_eq!(
            initial_prompt_arg(AgentKind::Gemini, None, Some("oi")),
            Some(OsString::from("oi"))
        );
        // Blank prompts never become arguments.
        assert_eq!(
            initial_prompt_arg(AgentKind::Claude, None, Some("   ")),
            None
        );
        assert_eq!(initial_prompt_arg(AgentKind::Claude, None, None), None);
    }

    #[test]
    fn custom_title_normalization_trims_and_resets() {
        assert_eq!(
            normalize_title(Some("  Release checks  ".to_string())).as_deref(),
            Some("Release checks")
        );
        assert_eq!(normalize_title(Some("   ".to_string())), None);
        assert_eq!(normalize_title(None), None);
    }

    #[test]
    fn session_shutdown_generation_increments_and_saturates() {
        assert_eq!(next_session_generation(0), 1);
        assert_eq!(next_session_generation(7), 8);
        assert_eq!(next_session_generation(u64::MAX), u64::MAX);
    }

    #[test]
    fn codex_messages_are_queued_then_flushed_in_order() {
        let mut init = CodexInitState::new(Instant::now());
        for message in ["first", "second", "third"] {
            assert_eq!(
                init.queue_message(message)
                    .expect("message should enter initialization queue"),
                CodexMessageDisposition::Queued
            );
        }

        assert!(init.begin_flush());
        let mut flushed = Vec::new();
        while let Some(message) = init.next_queued_message() {
            flushed.push(message);
        }

        assert_eq!(flushed, ["first", "second", "third"]);
        assert_eq!(
            init.queue_message("after init")
                .expect("initialized message should be ready"),
            CodexMessageDisposition::Ready
        );
    }

    #[test]
    fn codex_no_init_timeout_reports_protocol_error_and_stderr() {
        let started_at = Instant::now();
        let mut init = CodexInitState::new(started_at);
        init.queue_message("queued prompt")
            .expect("message should enter initialization queue");
        init.remember_protocol_error("thread/start rejected the request");

        let timeout = init
            .timeout(started_at + CODEX_INIT_TIMEOUT + Duration::from_millis(1))
            .expect("synthetic no-init state should time out");
        let message = codex_init_timeout_message(
            &timeout,
            "startup detail\nfatal app-server initialization failure",
        );

        assert_eq!(timeout.queued_messages, 1);
        assert!(message.contains("did not initialize its thread within 30 seconds"));
        assert!(message.contains("Last protocol error: thread/start rejected the request"));
        assert!(message.contains("App-server stderr tail:"));
        assert!(message.contains("fatal app-server initialization failure"));
        assert!(init.timeout(Instant::now() + CODEX_INIT_TIMEOUT).is_none());
    }

    #[test]
    fn stderr_tail_capture_is_bounded() {
        let mut tail = StderrTail::new(32);
        for line_number in 0..10 {
            tail.push_line(&format!("stderr-line-{line_number}"));
        }
        let output = tail.snapshot();

        assert!(output.len() <= 32);
        assert!(output.contains("stderr-line-9"));
        assert!(!output.contains("stderr-line-0"));
    }

    fn running_sidecar_status(
        spawned_by_us: bool,
        managed_by_halv: bool,
        port: u16,
    ) -> SidecarStatus {
        SidecarStatus::Running {
            spawned_by_us,
            managed_by_halv,
            optimization_paused: false,
            version: Some("v-test".to_string()),
            pinned_version: "v-pin".to_string(),
            port,
        }
    }

    #[test]
    fn shared_proxy_accepts_listener_spawned_this_run() {
        let port = shared_proxy_port_from_status(
            AgentKind::Codex,
            running_sidecar_status(true, false, 4201),
        )
        .expect("this process spawned the listener");

        assert_eq!(port, 4201);
    }

    #[test]
    fn shared_proxy_accepts_marker_detected_adopted_listener() {
        let port = shared_proxy_port_from_status(
            AgentKind::Codex,
            running_sidecar_status(false, true, 4202),
        )
        .expect("Halv detected the adopted listener");

        assert_eq!(port, 4202);
    }

    #[test]
    fn shared_proxy_refuses_foreign_listener() {
        let error = shared_proxy_port_from_status(
            AgentKind::Codex,
            running_sidecar_status(false, false, 4203),
        )
        .expect_err("agent credentials must never use a foreign listener");

        assert!(error.contains("unmanaged listener"));
    }

    #[test]
    fn an_acp_agent_starts_direct_while_the_engine_is_not_ready() {
        let not_ready = [
            SidecarStatus::NotInstalled {
                install_hint: "install the engine".to_string(),
                port: 4204,
            },
            SidecarStatus::Error {
                message: "the engine crashed".to_string(),
                port: 4204,
            },
            SidecarStatus::Starting { port: 4204 },
            SidecarStatus::Installing { port: 4204 },
            running_sidecar_status(false, false, 4204),
        ];
        for status in not_ready {
            assert_eq!(
                shared_proxy_port_or_direct(AgentKind::Acp, status.clone()),
                Ok(None),
                "{status:?}"
            );
            assert!(
                shared_proxy_port_or_direct(AgentKind::Claude, status.clone()).is_err(),
                "the other shared lanes still refuse to start: {status:?}"
            );
        }
        assert_eq!(
            shared_proxy_port_or_direct(AgentKind::Acp, running_sidecar_status(true, false, 4205)),
            Ok(Some(4205))
        );
        assert_eq!(
            shared_proxy_port_or_direct(
                AgentKind::Claude,
                running_sidecar_status(false, true, 4206)
            ),
            Ok(Some(4206))
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_broken_engine_leaves_the_acp_agent_a_direct_context() {
        let resources =
            std::env::temp_dir().join(format!("halv-acp-broken-engine-{}", rand::random::<u64>()));
        let runtime = resources.join("headroom-runtime").join("headroom-runtime");
        std::fs::create_dir_all(runtime.parent().unwrap()).unwrap();
        crate::test_env::write_executable(&runtime, "#!/bin/sh\nexit 1\n");
        let sidecar = SidecarManager::new(0);
        sidecar.set_resource_dir(resources.clone());
        sidecar.set_enabled(true);

        let acp = tauri::async_runtime::block_on(session_proxy_context(
            AgentKind::Acp,
            &SessionLane::Custom { env: Vec::new() },
            &sidecar,
        ))
        .expect("a broken engine must not stop an ACP agent from starting")
        .expect("the ACP lane keeps a context");
        assert!(acp.port.is_none());
        assert!(!acp.routed());
        assert!(acp.savings_meter("session-acp").is_none());

        let claude = tauri::async_runtime::block_on(session_proxy_context(
            AgentKind::Claude,
            &SessionLane::Custom { env: Vec::new() },
            &sidecar,
        ));
        assert!(
            claude.is_err(),
            "the Claude lane still needs a ready engine"
        );
        sidecar.shutdown();
        let _ = std::fs::remove_dir_all(resources);
    }

    #[test]
    fn a_launch_reads_the_subscription_opt_in_from_the_preferences() {
        assert!(!launch_claude_subscription_proxy(None));

        let directory = std::env::temp_dir().join(format!(
            "halv-launch-subscription-proxy-{}",
            rand::random::<u64>()
        ));
        let preferences = PreferencesManager::open(&directory).expect("open preferences");
        preferences.set_headroom_enabled(true).unwrap();
        preferences.set_claude_subscription_proxy(false).unwrap();
        assert!(!launch_claude_subscription_proxy(Some(&preferences)));

        preferences.set_claude_subscription_proxy(true).unwrap();
        assert!(launch_claude_subscription_proxy(Some(&preferences)));

        preferences.set_headroom_enabled(false).unwrap();
        assert!(
            !launch_claude_subscription_proxy(Some(&preferences)),
            "the opt-in needs the engine switch on too"
        );
        let _ = std::fs::remove_dir_all(directory);
    }

    fn spec_args(spec: &LaunchSpec) -> Vec<String> {
        spec.args
            .iter()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect()
    }

    fn spec_env<'a>(spec: &'a LaunchSpec, name: &str) -> Option<&'a str> {
        spec.env
            .iter()
            .find_map(|(key, value)| (key == name).then(|| value.to_str()).flatten())
    }

    fn spec_env_value(environment: &[(OsString, OsString)], name: &str) -> Option<String> {
        environment
            .iter()
            .find_map(|(key, value)| (key == name).then(|| value.to_string_lossy().into_owned()))
    }

    fn test_profile(id: &str, provider: &str, status: &str) -> CredentialProfile {
        CredentialProfile {
            id: id.to_string(),
            provider: provider.to_string(),
            name: format!("{provider} test"),
            kind: "api_key".to_string(),
            priority: 0,
            status: status.to_string(),
            last_validated_at: None,
            metadata_json: None,
            created_at: "2000-01-01T00:00:00Z".to_string(),
            updated_at: "2000-01-01T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn lane_options_serialize_in_agent_and_lane_order() {
        let profiles = vec![
            test_profile("anthropic-active", "anthropic", "active"),
            test_profile("anthropic-disabled", "anthropic", "disabled"),
            test_profile("moonshot-active", "moonshot", "active"),
            test_profile("zai-active", "zai", "active"),
            test_profile("xai-active", "xai", "active"),
        ];
        let options = build_agent_lane_options(
            &profiles,
            AgentLoginPresence {
                antigravity: Some(false),
                claude: Some(true),
                codex: Some(false),
                gemini: Some(true),
                kimi: None,
            },
        );
        let value = serde_json::to_value(options).expect("lane options should serialize");

        assert_eq!(
            value
                .as_array()
                .expect("lane options should be an array")
                .iter()
                .map(|item| item["agentKind"].as_str().unwrap_or_default())
                .collect::<Vec<_>>(),
            [
                "gemini",
                "antigravity",
                "claude",
                "codex",
                "kimi",
                "zai",
                "grok",
            ]
        );
        assert_eq!(value[0]["lanes"][0]["kind"], "custom");
        assert_eq!(value[0]["lanes"][0]["loggedIn"], true);
        assert_eq!(value[1]["lanes"][0]["kind"], "custom");
        assert_eq!(value[1]["lanes"][0]["loggedIn"], false);
        assert_eq!(
            value[2]["lanes"]
                .as_array()
                .expect("Claude lanes should be an array")
                .iter()
                .map(|lane| lane["kind"].as_str().unwrap_or_default())
                .collect::<Vec<_>>(),
            ["claudeSubscription", "claudeApiKey", "custom"]
        );
        assert_eq!(value[2]["lanes"][0]["loggedIn"], true);
        assert_eq!(value[2]["lanes"][1]["loggedIn"], serde_json::Value::Null);
        assert_eq!(
            value[2]["lanes"][1]["credentialProfiles"][0]["id"],
            "anthropic-active"
        );
        assert_eq!(
            value[2]["lanes"][1]["credentialProfiles"]
                .as_array()
                .map(Vec::len),
            Some(1)
        );
        assert_eq!(
            value[3]["lanes"]
                .as_array()
                .expect("Codex lanes should be an array")
                .iter()
                .map(|lane| lane["kind"].as_str().unwrap_or_default())
                .collect::<Vec<_>>(),
            ["codexChatGpt", "custom"]
        );
        assert_eq!(value[3]["lanes"][0]["loggedIn"], false);
        assert_eq!(
            value[4]["lanes"]
                .as_array()
                .expect("Kimi lanes should be an array")
                .iter()
                .map(|lane| lane["kind"].as_str().unwrap_or_default())
                .collect::<Vec<_>>(),
            ["kimiSubscription", "kimiApiKey", "custom"]
        );
        assert_eq!(value[4]["lanes"][0]["loggedIn"], serde_json::Value::Null);
        assert_eq!(
            value[5]["lanes"]
                .as_array()
                .expect("Z.ai lanes should be an array")
                .iter()
                .map(|lane| lane["kind"].as_str().unwrap_or_default())
                .collect::<Vec<_>>(),
            ["zaiGlm", "custom"]
        );
        assert_eq!(
            value[6]["lanes"]
                .as_array()
                .expect("Grok lanes should be an array")
                .iter()
                .map(|lane| lane["kind"].as_str().unwrap_or_default())
                .collect::<Vec<_>>(),
            ["grokApiKey", "custom"]
        );
        assert_eq!(
            value[6]["lanes"][0]["credentialProfiles"][0]["id"],
            "xai-active"
        );
        assert_eq!(SessionLaneKind::GrokApiKey.storage_name(), "grok_api_key");
    }

    #[test]
    fn raw_and_profile_api_key_lanes_deserialize() {
        let raw = serde_json::from_value::<SessionLane>(serde_json::json!({
            "kind": "claudeApiKey",
            "apiKey": "legacy-secret"
        }))
        .expect("legacy raw-key lane should deserialize");
        assert!(matches!(
            raw,
            SessionLane::ClaudeApiKey {
                credential: SessionCredential::ApiKey { api_key },
                ..
            } if api_key == "legacy-secret"
        ));

        let profile = serde_json::from_value::<SessionLane>(serde_json::json!({
            "kind": "zaiGlm",
            "credentialProfileId": "zai-profile"
        }))
        .expect("profile lane should deserialize");
        assert!(matches!(
            profile,
            SessionLane::ZaiGlm {
                credential: SessionCredential::CredentialProfile { credential_profile_id },
                ..
            } if credential_profile_id == "zai-profile"
        ));

        let grok = serde_json::from_value::<SessionLane>(serde_json::json!({
            "kind": "grokApiKey",
            "credentialProfileId": "xai-profile",
            "modelOverrides": {
                "sonnet": "grok-sonnet-test"
            }
        }))
        .expect("Grok profile lane should deserialize");
        assert!(matches!(
            grok,
            SessionLane::GrokApiKey {
                credential: SessionCredential::CredentialProfile { credential_profile_id },
                model_overrides: Some(GrokModelOverrides { sonnet: Some(sonnet), .. }),
            } if credential_profile_id == "xai-profile" && sonnet == "grok-sonnet-test"
        ));
    }

    #[test]
    fn rehydrated_lanes_identify_api_key_providers() {
        for (kind, expected_provider) in [
            (SessionLaneKind::ClaudeSubscription, None),
            (SessionLaneKind::ClaudeApiKey, Some("anthropic")),
            (SessionLaneKind::CodexChatGpt, None),
            (SessionLaneKind::ZaiGlm, Some("zai")),
            (SessionLaneKind::GrokApiKey, Some("xai")),
            (SessionLaneKind::KimiApiKey, Some("moonshot")),
            (SessionLaneKind::KimiSubscription, None),
            (SessionLaneKind::Custom, None),
        ] {
            assert_eq!(
                rehydrated_lane_credential_provider(&kind.rehydrated_lane()),
                expected_provider
            );
        }
    }

    #[test]
    fn rehydrated_api_key_lane_resolves_the_default_profile() {
        let mut default_profile = test_profile("zai-default", "zai", "active");
        default_profile.priority = -5;
        let credential_profiles = vec![test_profile("zai-later", "zai", "active"), default_profile];
        let lane = resolve_rehydrated_lane_credentials_with(
            SessionLaneKind::ZaiGlm.rehydrated_lane(),
            &credential_profiles,
            |profile_id, provider| {
                assert_eq!(profile_id, "zai-default");
                assert_eq!(provider, "zai");
                Ok("refreshed-zai-secret".to_string())
            },
        )
        .expect("rehydrated Z.ai credentials should resolve");

        assert!(matches!(
            lane,
            SessionLane::ZaiGlm {
                credential: SessionCredential::ApiKey { api_key },
                ..
            } if api_key == "refreshed-zai-secret"
        ));
    }

    #[test]
    fn rehydrated_credential_free_lane_skips_profile_resolution() {
        let lane = resolve_rehydrated_lane_credentials_with(
            SessionLaneKind::Custom.rehydrated_lane(),
            &[],
            |_, _| panic!("custom lanes must not resolve credentials"),
        )
        .expect("rehydrated custom lane should remain usable");

        assert_eq!(lane, SessionLane::Custom { env: Vec::new() });
    }

    #[test]
    fn profile_lanes_resolve_secrets_into_adapter_environments() {
        let path = std::env::temp_dir().join(format!(
            "halv-agent-profile-env-{}.sqlite3",
            crate::storage::new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("profile test storage should open");
        for profile in [
            test_profile("anthropic-profile", "anthropic", "active"),
            test_profile("moonshot-profile", "moonshot", "active"),
            test_profile("zai-profile", "zai", "active"),
            test_profile("xai-profile", "xai", "active"),
        ] {
            storage
                .insert_credential_profile(&profile)
                .expect("profile should insert");
        }

        let resolve = |lane| {
            resolve_lane_credentials_with(lane, |profile_id, provider| {
                let (_, secret) = profiles::active_api_key_with(
                    &storage,
                    profile_id,
                    provider,
                    |service, account| {
                        assert_eq!(service, "Halv");
                        assert_eq!(account, format!("{provider}-profile-{profile_id}"));
                        Ok::<_, String>(Some(format!("{provider}-secret")))
                    },
                )?;
                Ok(secret)
            })
            .expect("profile lane should resolve")
        };

        let claude_lane = resolve(
            serde_json::from_value(serde_json::json!({
                "kind": "claudeApiKey",
                "credentialProfileId": "anthropic-profile"
            }))
            .expect("Claude profile lane should deserialize"),
        );
        let claude_spec = claude::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/claude"),
            Path::new("/tmp"),
            &claude_lane,
            "default",
            None,
            None,
            Some(9123),
            "session-123",
            Path::new("/tmp/halv.sqlite3"),
            None,
            PonytailMode::Off,
            false,
            None,
        )
        .expect("Claude profile specification should build");
        assert_eq!(
            spec_env(&claude_spec, "ANTHROPIC_API_KEY"),
            Some("anthropic-secret")
        );
        assert_eq!(
            spec_env(&claude_spec, "ANTHROPIC_BASE_URL"),
            Some("http://127.0.0.1:9123/p/session-123")
        );
        assert_eq!(
            spec_env(&claude_spec, "ANTHROPIC_CUSTOM_HEADERS"),
            Some("X-Headroom-Base-Url: https://api.anthropic.com")
        );

        let kimi_lane = resolve(
            serde_json::from_value(serde_json::json!({
                "kind": "kimiApiKey",
                "credentialProfileId": "moonshot-profile"
            }))
            .expect("Kimi profile lane should deserialize"),
        );
        let kimi_spec = kimi::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/kimi"),
            &kimi_lane,
            "ask",
            None,
            Some(9123),
            "session-123",
            None,
        )
        .expect("Kimi profile specification should build");
        assert_eq!(
            spec_env(&kimi_spec, "KIMI_MODEL_API_KEY"),
            Some("moonshot-secret")
        );

        let zai_lane = resolve(
            serde_json::from_value(serde_json::json!({
                "kind": "zaiGlm",
                "credentialProfileId": "zai-profile"
            }))
            .expect("Z.ai profile lane should deserialize"),
        );
        let zai_spec = claude::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/claude"),
            Path::new("/tmp"),
            &zai_lane,
            "default",
            None,
            None,
            Some(9123),
            "session-123",
            Path::new("/tmp/halv.sqlite3"),
            None,
            PonytailMode::Off,
            false,
            None,
        )
        .expect("Z.ai profile specification should build");
        assert_eq!(
            spec_env(&zai_spec, "ANTHROPIC_AUTH_TOKEN"),
            Some("zai-secret")
        );

        let grok_lane = resolve(
            serde_json::from_value(serde_json::json!({
                "kind": "grokApiKey",
                "credentialProfileId": "xai-profile"
            }))
            .expect("Grok profile lane should deserialize"),
        );
        let grok_spec = claude::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/claude"),
            Path::new("/tmp"),
            &grok_lane,
            "default",
            None,
            None,
            Some(9123),
            "session-123",
            Path::new("/tmp/halv.sqlite3"),
            None,
            PonytailMode::Off,
            false,
            None,
        )
        .expect("Grok profile specification should build");
        assert_eq!(
            spec_env(&grok_spec, "ANTHROPIC_AUTH_TOKEN"),
            Some("xai-secret")
        );
        assert_eq!(
            spec_env(&grok_spec, "ANTHROPIC_CUSTOM_HEADERS"),
            Some("X-Headroom-Base-Url: https://api.x.ai")
        );

        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn registry_enforces_session_cap() {
        let active_sessions = AtomicUsize::new(0);
        for _ in 0..MAX_AGENT_SESSIONS {
            reserve_session_slot(&active_sessions).expect("session slot should be available");
        }
        let error = reserve_session_slot(&active_sessions).expect_err("session cap should apply");
        assert!(error.contains(&format!("All {MAX_AGENT_SESSIONS} agent sessions")));

        active_sessions.fetch_sub(1, Ordering::SeqCst);
        reserve_session_slot(&active_sessions).expect("released session slot should be available");
    }

    #[test]
    fn registry_enforces_session_cap_under_contention() {
        let active_sessions = AtomicUsize::new(0);
        let barrier = std::sync::Barrier::new(MAX_AGENT_SESSIONS * 2);
        let accepted = std::thread::scope(|scope| {
            let workers = (0..MAX_AGENT_SESSIONS * 2)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        reserve_session_slot(&active_sessions).is_ok()
                    })
                })
                .collect::<Vec<_>>();
            workers
                .into_iter()
                .map(|worker| usize::from(worker.join().unwrap()))
                .sum::<usize>()
        });
        assert_eq!(accepted, MAX_AGENT_SESSIONS);
        assert_eq!(active_sessions.load(Ordering::SeqCst), MAX_AGENT_SESSIONS);
        assert!(reserve_session_slot(&AtomicUsize::new(usize::MAX)).is_err());
    }

    #[test]
    fn usage_deltas_add_nested_codex_counters() {
        let mut usage = turn_usage_delta(
            TurnUsage {
                input_tokens: 30,
                output_tokens: 12,
                cache_read_tokens: 20,
                cache_creation_tokens: 8,
                total_cost_usd: None,
            },
            TurnUsage {
                input_tokens: 10,
                output_tokens: 2,
                cache_read_tokens: 5,
                cache_creation_tokens: 3,
                total_cost_usd: None,
            },
        );
        add_usage_tokens(
            &mut usage,
            &TurnUsage {
                input_tokens: 400,
                output_tokens: 80,
                cache_read_tokens: 150,
                cache_creation_tokens: 25,
                total_cost_usd: None,
            },
        );
        assert_eq!(usage.input_tokens, 420);
        assert_eq!(usage.output_tokens, 90);
        assert_eq!(usage.cache_read_tokens, 165);
        assert_eq!(usage.cache_creation_tokens, 30);
    }

    #[test]
    fn agent_launches_carry_the_pane_variables_and_drop_orca_variables() {
        let spec = LaunchSpec {
            program: PathBuf::from("/bin/claude"),
            args: Vec::new(),
            env: vec![
                (
                    OsString::from("HALV_AGENT_SESSION_ID"),
                    OsString::from("stale"),
                ),
                (OsString::from("ORCA_PANE_KEY"), OsString::from("tab:leaf")),
                (OsString::from("PATH"), OsString::from("/bin")),
            ],
            env_remove: vec![OsString::from("ORCA_TAB_ID")],
        };
        let spec = add_agent_status_to_launch_spec(
            spec,
            vec![
                (
                    OsString::from("HALV_AGENT_SESSION_ID"),
                    OsString::from("session-123"),
                ),
                (
                    OsString::from("HALV_AGENT_STATUS_DIR"),
                    OsString::from("/data/agent-status/hooks"),
                ),
            ],
            vec![
                OsString::from("ORCA_PANE_KEY"),
                OsString::from("ORCA_TAB_ID"),
            ],
        );
        assert_eq!(
            spec.env,
            vec![
                (OsString::from("PATH"), OsString::from("/bin")),
                (
                    OsString::from("HALV_AGENT_SESSION_ID"),
                    OsString::from("session-123"),
                ),
                (
                    OsString::from("HALV_AGENT_STATUS_DIR"),
                    OsString::from("/data/agent-status/hooks"),
                ),
            ]
        );
        assert_eq!(
            spec.env_remove,
            vec![
                OsString::from("ORCA_TAB_ID"),
                OsString::from("ORCA_PANE_KEY")
            ]
        );
    }

    #[test]
    fn claude_interactive_spec_keeps_proxied_lane_environment() {
        let mut process_env = crate::test_env::ProcessEnv::lock();
        let lane = SessionLane::ZaiGlm {
            credential: SessionCredential::ApiKey {
                api_key: "secret-value".to_string(),
            },
            model_overrides: None,
        };
        // --resume needs an existing Claude session file for this cwd.
        let config_dir = std::env::temp_dir().join(format!(
            "halv-claude-lane-config-{:016x}",
            std::process::id() as u64 ^ 0x1a4e
        ));
        // The CLI reads the real path of `/tmp`, `/private/tmp` on macOS.
        let project_dir = claude_transcript_directory(&config_dir, Path::new("/tmp"));
        std::fs::create_dir_all(&project_dir).expect("test directory should exist");
        std::fs::write(project_dir.join("resume-123.jsonl"), "{}\n")
            .expect("session fixture should write");
        process_env.set("CLAUDE_CONFIG_DIR", &config_dir);
        let spec = claude::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/claude"),
            Path::new("/tmp"),
            &lane,
            "default",
            Some("resume-123"),
            None,
            Some(9123),
            "session-123",
            Path::new("/tmp/halv.sqlite3"),
            Some(Path::new("/tmp/halv-codex-session-123")),
            PonytailMode::Off,
            false,
            None,
        )
        .expect("Claude interactive specification should build");
        let _ = std::fs::remove_dir_all(&config_dir);
        let spec = add_savings_stack_to_launch_spec(spec, "session-123");
        let args = spec_args(&spec);
        assert_eq!(args[0], "--mcp-config");
        assert!(args[1].starts_with('{'));
        assert_eq!(
            &args[args.len() - 4..],
            ["--permission-mode", "default", "--resume", "resume-123"]
        );
        assert!(!args.iter().any(|argument| argument == "--print"));
        assert_eq!(
            spec_env(&spec, "ANTHROPIC_BASE_URL"),
            Some("http://127.0.0.1:9123/p/session-123")
        );
        assert_eq!(
            spec_env(&spec, "ANTHROPIC_AUTH_TOKEN"),
            Some("secret-value")
        );
        assert_eq!(spec_env(&spec, "HEADROOM_PROJECT"), Some("session-123"));
        assert_eq!(
            spec_env(&spec, "CODEX_HOME"),
            Some("/tmp/halv-codex-session-123")
        );
        assert!(spec
            .env_remove
            .iter()
            .any(|name| name == "ANTHROPIC_API_KEY"));
        assert!(spec_env(&spec, "PATH").is_some());
    }

    #[test]
    fn codex_interactive_spec_removes_app_server_transport() {
        let spec = codex::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/codex"),
            Path::new("/tmp"),
            &SessionLane::CodexChatGpt { proxied: true },
            "default",
            None,
            Some(9123),
            "session-123",
            Path::new("/tmp/halv.sqlite3"),
            PonytailMode::Off,
        )
        .expect("Codex interactive specification should build");
        let spec = add_savings_stack_to_launch_spec(spec, "session-123");
        let args = spec_args(&spec);
        assert!(!args.iter().any(|argument| argument == "app-server"));
        assert!(!args.iter().any(|argument| argument == "--stdio"));
        assert!(!args
            .iter()
            .any(|argument| argument.contains("chatgpt_base_url")));
        assert!(args.iter().any(|argument| {
            argument.contains("openai_base_url=\"http://127.0.0.1:9123/p/session-123/v1\"")
        }));
        assert!(spec_env(&spec, "PATH").is_some());
        assert_eq!(spec_env(&spec, "HEADROOM_PROJECT"), Some("session-123"));
    }

    #[test]
    fn kimi_interactive_spec_keeps_api_key_proxy_environment() {
        let spec = kimi::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/kimi"),
            &SessionLane::KimiApiKey {
                credential: SessionCredential::ApiKey {
                    api_key: "secret-value".to_string(),
                },
            },
            "ask",
            None,
            Some(9123),
            "session-123",
            Some(Path::new("/tmp/halv-codex-session-123")),
        )
        .expect("Kimi interactive specification should build");
        let spec = add_savings_stack_to_launch_spec(spec, "session-123");
        let mut args = spec_args(&spec);
        let agent_index = args
            .iter()
            .position(|argument| argument == "--agent-file")
            .expect("Kimi interactive arguments include agent file");
        args.drain(agent_index..=agent_index + 1);
        assert!(args.is_empty());
        assert_eq!(
            spec_env(&spec, "KIMI_MODEL_BASE_URL"),
            Some("http://127.0.0.1:9123/p/session-123/v1")
        );
        assert_eq!(spec_env(&spec, "KIMI_MODEL_API_KEY"), Some("secret-value"));
        assert!(spec_env(&spec, "PATH").is_some());
        assert_eq!(spec_env(&spec, "HEADROOM_PROJECT"), Some("session-123"));
        assert_eq!(
            spec_env(&spec, "CODEX_HOME"),
            Some("/tmp/halv-codex-session-123")
        );
    }

    #[test]
    fn kimi_interactive_spec_routes_subscription_through_isolated_proxy() {
        let spec = kimi::interactive_launch_spec_with_program(
            PathBuf::from("/tmp/kimi"),
            &SessionLane::KimiSubscription,
            "ask",
            None,
            Some(9123),
            "session-123",
            Some(Path::new("/tmp/halv-codex-session-123")),
        )
        .expect("Kimi subscription specification should build");
        let spec = add_savings_stack_to_launch_spec(spec, "session-123");

        assert_eq!(
            spec_env(&spec, "KIMI_BASE_URL"),
            Some("http://127.0.0.1:9123/p/session-123/v1")
        );
        assert_eq!(spec_env(&spec, "KIMI_MODEL_NAME"), Some("kimi-for-coding"));
        assert_eq!(
            kimi_isolated_upstream(&SessionLane::KimiSubscription),
            Some(kimi::KIMI_SUBSCRIPTION_UPSTREAM)
        );
        assert_eq!(
            kimi::KIMI_SUBSCRIPTION_UPSTREAM,
            "https://api.kimi.com/coding/v1"
        );
        assert!(spec_env(&spec, "PATH").is_some());
        assert_eq!(spec_env(&spec, "HEADROOM_PROJECT"), Some("session-123"));
    }

    #[test]
    fn every_message_lands_a_point_even_without_savings() {
        let mut requests = 0;
        let mut tokens = 0;

        // First message: one request, no compression yet -> boundary zero.
        assert_eq!(
            proxy_savings_sample(&mut requests, 1, &mut tokens, 0),
            Some((0, true))
        );
        // Quiet poll: no new request, no point.
        assert_eq!(proxy_savings_sample(&mut requests, 1, &mut tokens, 0), None);
        // Second message saves tokens -> growth point on a new boundary.
        assert_eq!(
            proxy_savings_sample(&mut requests, 2, &mut tokens, 750),
            Some((750, true))
        );
        // Savings can grow within the same message: no boundary.
        assert_eq!(
            proxy_savings_sample(&mut requests, 2, &mut tokens, 900),
            Some((150, false))
        );
    }

    #[test]
    fn terminal_crux_ledger_prices_each_new_call_once() {
        let path = std::env::temp_dir().join(format!(
            "halv-terminal-crux-savings-{}.jsonl",
            new_uuid_v4()
        ));
        std::fs::write(
            &path,
            concat!(
                "{\"tool\":\"scip_map\",\"saved_tokens\":1}\n",
                "{\"tool\":\"custom_lookup\",\"saved_tokens\":75}\n",
                "{\"tool\":\"scip_index\",\"saved_tokens\":900}\n",
                "{broken\n"
            ),
        )
        .expect("Crux ledger should write");
        let mut previous = 0;
        let mut recorded = Vec::new();
        let first = terminal_crux_tokens_saved_at(&path).expect("Crux ledger should load");
        apply_project_savings_sample(&mut previous, first, |tokens| recorded.push(tokens));

        std::fs::write(
            &path,
            concat!(
                "{\"tool\":\"scip_map\",\"saved_tokens\":1}\n",
                "{\"tool\":\"custom_lookup\",\"saved_tokens\":75}\n",
                "{\"tool\":\"scip_index\",\"saved_tokens\":900}\n",
                "{\"tool\":\"scip_find\",\"saved_tokens\":2}\n"
            ),
        )
        .expect("Crux ledger should update");
        let second = terminal_crux_tokens_saved_at(&path).expect("Crux ledger should reload");
        apply_project_savings_sample(&mut previous, second, |tokens| recorded.push(tokens));
        apply_project_savings_sample(&mut previous, second, |tokens| recorded.push(tokens));

        assert_eq!(recorded, [1_975, 400]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn terminal_crux_index_only_ledger_reports_zero() {
        let path =
            std::env::temp_dir().join(format!("halv-terminal-crux-index-{}.jsonl", new_uuid_v4()));
        std::fs::write(&path, "{\"tool\":\"scip_index\",\"saved_tokens\":900}\n")
            .expect("Crux ledger should write");

        assert_eq!(terminal_crux_tokens_saved_at(&path), Some(0));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn launch_spec_scopes_the_rtk_ledger_to_the_session() {
        let expected = exec::rtk_session_database_path("session-123");
        let spec = add_savings_stack_to_launch_spec(
            LaunchSpec {
                program: PathBuf::from("/tmp/agent"),
                args: vec![],
                env: vec![],
                env_remove: vec![],
            },
            "session-123",
        );
        let spec = add_savings_stack_to_launch_spec(spec, "session-123");
        assert_eq!(spec_env(&spec, exec::RTK_DB_PATH_ENV), expected.to_str(),);
        assert!(expected.ends_with("session-session-123.db"));
        assert_eq!(
            spec_env(&spec, "CRUX_SAVINGS_LEDGER"),
            exec::crux_session_ledger_path("session-123").to_str(),
        );
        for (name, _) in savings_stack_environment_with_rtk(expected) {
            assert_eq!(
                spec.env
                    .iter()
                    .filter(|(candidate, _)| candidate == &name)
                    .count(),
                1,
                "launch environment should contain one {name:?} entry"
            );
        }
    }

    #[test]
    fn savings_stack_environment_exposes_bundled_tools_and_session_ledgers() {
        let environment = savings_stack_environment("session-123");
        let path = environment
            .iter()
            .find_map(|(name, value)| (name == "PATH").then_some(value))
            .expect("agent PATH should exist");
        let paths = std::env::split_paths(path).collect::<Vec<_>>();
        let crux_name = if cfg!(windows) { "crux.exe" } else { "crux" };
        let rtk_name = if cfg!(windows) { "rtk.exe" } else { "rtk" };
        assert!(paths
            .iter()
            .any(|directory| directory.join(crux_name).is_file()));
        assert!(paths
            .iter()
            .any(|directory| directory.join(rtk_name).is_file()));
        assert_eq!(
            spec_env_value(&environment, exec::RTK_DB_PATH_ENV),
            Some(
                exec::rtk_session_database_path("session-123")
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert_eq!(
            spec_env_value(&environment, "CRUX_SAVINGS_LEDGER"),
            Some(
                exec::crux_session_ledger_path("session-123")
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert_eq!(
            spec_env_value(&environment, "RTK_TELEMETRY_DISABLED").as_deref(),
            Some("1")
        );
    }

    #[test]
    fn a_send_that_fails_on_a_terminal_session_keeps_its_title() {
        use std::{
            future::Future,
            task::{Context, Poll, Waker},
        };

        let path = std::env::temp_dir().join(format!(
            "halv-terminal-send-title-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("title fixture storage should open");
        let manager = AgentSessionManager::default();
        let record = AgentSession {
            id: "terminal-codex".to_string(),
            agent_kind: AgentKind::Codex,
            lane_kind: SessionLaneKind::CodexChatGpt,
            mode: SessionMode::TerminalEmbedded,
            ponytail_mode: None,
            project_id: None,
            conversation_id: None,
            conversation_title: None,
            default_title: "Codex 2".to_string(),
            generated_title: None,
            ai_vault_title: None,
            custom_title: None,
            generation: 0,
            model: None,
            cwd: "/tmp/project".to_string(),
            pid: 123,
            status: "running".to_string(),
            cli_session_id: None,
            account_id: None,
            pinned_account_id: None,
            created_at: "2026-12-14T12:00:00Z".to_string(),
            last_active_at: "2026-12-14T12:01:00Z".to_string(),
            exit_code: None,
            terminal_limit_refusal: None,
            acp_modes: None,
            savings_sources: SavingsSources {
                rtk: SavingsSourceState::Missing,
                crux: SavingsSourceState::Missing,
                proxy: false,
            },
        };
        let managed = build_rehydrated_managed_session(
            record,
            SessionLane::CodexChatGpt { proxied: false },
            SessionSavingsPaths::from_paths("terminal-codex", None, None),
            Arc::new(AtomicUsize::new(0)),
            None,
        );
        manager
            .sessions
            .lock()
            .expect("agent sessions lock poisoned")
            .insert("terminal-codex".to_string(), managed.clone());
        let prompt = "Address this code review feedback for snapshot abc:\n\n- a.rs:1 (new): why";

        // A terminal session reads only its PTY, so the protocol send fails.
        let poll = std::pin::pin!(manager.send_naming_session(
            &storage,
            "terminal-codex",
            prompt,
            managed.send_user_message(None, prompt),
        ))
        .poll(&mut Context::from_waker(Waker::noop()));
        assert!(matches!(poll, Poll::Ready(Err(_))), "send: {poll:?}");
        assert_eq!(managed.snapshot().generated_title, None);
        let row = storage
            .get_agent_session("terminal-codex")
            .expect("the session row should read")
            .expect("the session row should exist");
        assert_eq!(row.generated_title, None);

        // A prompt that reaches the agent still names the session.
        let poll = std::pin::pin!(manager.send_naming_session(
            &storage,
            "terminal-codex",
            "Fix the parser",
            async { Ok(()) },
        ))
        .poll(&mut Context::from_waker(Waker::noop()));
        assert!(matches!(poll, Poll::Ready(Ok(()))), "send: {poll:?}");
        assert!(managed.snapshot().generated_title.is_some());
        drop(storage);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_gui_turn_that_waits_for_a_permission_blocks_a_restart() {
        let manager = AgentSessionManager::default();
        let gui_record = |id: &str, mode: SessionMode, status: &str| AgentSession {
            id: id.to_string(),
            agent_kind: AgentKind::Codex,
            lane_kind: SessionLaneKind::CodexChatGpt,
            mode,
            ponytail_mode: None,
            project_id: None,
            conversation_id: None,
            conversation_title: None,
            default_title: "Codex 1".to_string(),
            generated_title: None,
            ai_vault_title: None,
            custom_title: None,
            generation: 0,
            model: None,
            cwd: "/tmp/project".to_string(),
            pid: 123,
            status: status.to_string(),
            cli_session_id: Some("codex-thread".to_string()),
            account_id: None,
            pinned_account_id: None,
            created_at: "2026-10-15T12:00:00Z".to_string(),
            last_active_at: "2026-10-15T12:01:00Z".to_string(),
            exit_code: None,
            terminal_limit_refusal: None,
            acp_modes: None,
            savings_sources: SavingsSources {
                rtk: SavingsSourceState::Missing,
                crux: SavingsSourceState::Missing,
                proxy: false,
            },
        };
        let insert = |record: AgentSession| {
            let id = record.id.clone();
            let managed = build_rehydrated_managed_session(
                record,
                SessionLane::CodexChatGpt { proxied: false },
                SessionSavingsPaths::from_paths(&id, None, None),
                Arc::new(AtomicUsize::new(0)),
                None,
            );
            manager
                .sessions
                .lock()
                .expect("agent sessions lock poisoned")
                .insert(id, managed.clone());
            managed
        };
        let asking = insert(gui_record("gui-asking", SessionMode::Gui, "waiting_input"));
        let idle = insert(gui_record("gui-idle", SessionMode::Gui, "waiting_input"));
        let terminal = insert(gui_record(
            "terminal-asking",
            SessionMode::TerminalEmbedded,
            "waiting_input",
        ));
        assert_eq!(manager.busy_gui_session_count(), 0);

        // A PermissionRequest sets `waiting_input`, as a completed turn does.
        for session in [&asking, &terminal] {
            session
                .adapter_state
                .lock()
                .expect("agent adapter state lock poisoned")
                .register_pending_permission(pending_permission("approval-1"));
        }
        assert_eq!(manager.busy_gui_session_count(), 1);

        idle.set_status("running");
        assert_eq!(manager.busy_gui_session_count(), 2);
        asking.set_status("exited");
        assert_eq!(manager.busy_gui_session_count(), 1);
    }

    #[test]
    fn a_supervisor_protocol_mismatch_keeps_agent_rows_live() {
        let path = std::env::temp_dir().join(format!(
            "halv-supervisor-mismatch-rows-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("mismatch fixture storage should open");
        let now = Utc::now().to_rfc3339();
        for id in ["old-supervisor-agent", "orphan-agent"] {
            storage
                .upsert_agent_session(&AgentSessionRecord {
                    id,
                    agent_kind: "claude",
                    lane: "claude_subscription",
                    mode: "terminal_embedded",
                    ponytail_mode: None,
                    project_id: None,
                    conversation_id: None,
                    cwd: "/tmp",
                    cli_session_id: Some("cli-session"),
                    custom_title: None,
                    default_title: "Claude 1",
                    generated_title: None,
                    ai_vault_title: None,
                    ai_vault_session_id: None,
                    generation: 0,
                    status: "running",
                    created_at: &now,
                    last_active_at: &now,
                    exit_code: None,
                })
                .expect("mismatch fixture session should insert");
        }
        let status = |id: &str| {
            storage
                .get_agent_session(id)
                .expect("the session row should load")
                .expect("the session row should exist")
                .status
        };

        // The app cannot list the old supervisor, so no terminal is running.
        reconcile_supervised_rows(&storage, &HashSet::new(), true)
            .expect("a mismatch should skip the reconcile");
        assert_eq!(status("old-supervisor-agent"), "running");
        assert_eq!(status("orphan-agent"), "running");

        let live = HashSet::from(["old-supervisor-agent".to_string()]);
        reconcile_supervised_rows(&storage, &live, false).expect("the reconcile should run");
        assert_eq!(status("old-supervisor-agent"), "running");
        assert_eq!(status("orphan-agent"), "exited");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn terminal_poll_records_initial_nonzero_headroom_project_savings() {
        let path = std::env::temp_dir().join(format!(
            "halv-terminal-poll-savings-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("savings fixture storage should open");
        let session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        storage
            .upsert_agent_session(&AgentSessionRecord {
                id: &session_id,
                agent_kind: "codex",
                lane: "codex_chatgpt",
                mode: "terminal_embedded",
                ponytail_mode: Some(PonytailMode::Off),
                project_id: None,
                conversation_id: None,
                cwd: "/tmp",
                cli_session_id: None,
                custom_title: None,
                default_title: "Codex 1",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: &now,
                last_active_at: &now,
                exit_code: None,
            })
            .expect("savings fixture session should insert");
        let mut previous = 0;
        let mut recorded = Vec::new();
        apply_project_savings_sample(&mut previous, 55, |tokens| {
            persist_agent_turn(
                &storage,
                &session_id,
                AgentKind::Codex,
                Some("gpt-5"),
                SessionMode::TerminalEmbedded,
                Some(PonytailMode::Off),
                0,
                &TurnUsage::default(),
                Some(MeasuredSavings {
                    tokens_saved: tokens,
                    savings_usd: None,
                    once_tokens: 0,
                }),
                0,
                false,
                &now,
                &TurnPriceContext::default(),
            )
            .expect("poll savings should persist");
            recorded.push(tokens);
        });
        apply_project_savings_sample(&mut previous, 55, |tokens| recorded.push(tokens));
        apply_project_savings_sample(&mut previous, 40, |tokens| recorded.push(tokens));
        apply_project_savings_sample(&mut previous, 52, |tokens| recorded.push(tokens));

        assert_eq!(recorded, [55, 12]);
        assert_eq!(
            storage
                .total_savings()
                .expect("persisted poll savings should load")
                .tokens_saved,
            55
        );
        let event = serde_json::to_value(AgentEvent::SavingsSample {
            savings_tokens: recorded[0],
            savings_source: "measured".to_string(),
            cache_read_tokens: 0,
            turn_boundary: false,
            dollars_usd: 0.0,
        })
        .expect("savings event should serialize");
        assert_eq!(event["savingsTokens"], 55);
        assert_eq!(event["savingsSource"], "measured");
        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    fn insert_terminal_test_session(storage: &Storage, session_id: &str, now: &str) {
        storage
            .upsert_agent_session(&AgentSessionRecord {
                id: session_id,
                agent_kind: "codex",
                lane: "codex_chatgpt",
                mode: "terminal_embedded",
                ponytail_mode: Some(PonytailMode::Off),
                project_id: None,
                conversation_id: None,
                cwd: "/tmp",
                cli_session_id: None,
                custom_title: None,
                default_title: "Codex 1",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: now,
                last_active_at: now,
                exit_code: None,
            })
            .expect("terminal test session should insert");
    }

    #[test]
    fn a_pinned_resume_claim_blocks_only_the_same_native_session() {
        let id = "pinned-test-native-id";
        let claim = ClaudePaneResumeClaim::take(id, None).unwrap();
        assert!(ClaudePaneResumeClaim::take(id, Some("other-source")).is_err());
        assert!(ClaudePaneResumeClaim::take("pinned-test-neighbor", None).is_ok());
        drop(claim);
        assert!(ClaudePaneResumeClaim::take(id, None).is_ok());
    }

    #[test]
    fn saved_terminal_claude_pin_does_not_infer_the_effective_account() {
        let path =
            std::env::temp_dir().join(format!("halv-terminal-pin-{}.sqlite3", new_uuid_v4()));
        let storage = Storage::open(&path).expect("fixture storage should open");
        let launch_record = AgentSessionRecord {
            id: "launch-id",
            agent_kind: "claude",
            lane: "claude_subscription",
            mode: "terminal_embedded",
            ponytail_mode: None,
            project_id: None,
            conversation_id: None,
            cwd: "/test/project",
            cli_session_id: Some("original-cli-id"),
            custom_title: None,
            default_title: "Claude 1",
            generated_title: None,
            ai_vault_title: None,
            ai_vault_session_id: None,
            generation: 0,
            status: "exited",
            created_at: "2026-12-05T00:00:00Z",
            last_active_at: "2026-12-05T00:00:00Z",
            exit_code: Some(0),
        };
        // This is also how a release without pins saves the effective account.
        storage
            .upsert_agent_session_with_account(&launch_record, Some("test-b"))
            .unwrap();
        let mut request = SessionRequest {
            agent_kind: AgentKind::Claude,
            lane: SessionLane::ClaudeSubscription,
            lane_credential_mode: LaneCredentialMode::Resolve,
            permission_mode_source: PermissionModeSource::Requested(None),
            cwd: launch_record.cwd.into(),
            project_id: None,
            conversation: ConversationTag {
                id: None,
                title: None,
                model: None,
            },
            surface_mode: LaunchSurfaceMode::Embedded { cols: 80, rows: 24 },
            initial_prompt: None,
            resume_cli_session_id: launch_record.cli_session_id.map(str::to_owned),
            resume_missing: ResumeMissing::StartFresh,
            previous_session_id: Some(launch_record.id.into()),
            title_state: None,
            account_id: None,
            validate_conversation: true,
            apply_title_state: true,
            touch_conversation_activity: true,
            discovery_mode: SessionDiscoveryMode::FreshOnly,
            post_register_failure_mode: PostRegisterFailureMode::LeaveRunning,
            limit_continuation: None,
        };
        assert_eq!(
            previous_terminal_claude_pin(&storage, &mut request).unwrap(),
            None
        );
        // Crash barrier before the binding transaction: the old layout and
        // source (effective account A, no explicit pin) are unchanged.
        let cli_id = launch_record.cli_session_id.unwrap();
        let pending = TerminalClaudePin {
            account_id: "test-b".into(),
            permission_mode: "read_only".into(),
            subscription_only: true,
        };
        storage
            .upsert_agent_session_with_account(&launch_record, Some("test-a"))
            .unwrap();
        assert!(storage
            .record_terminal_claude_open_intent(cli_id, launch_record.id, &pending)
            .unwrap());
        drop(storage);
        let storage = Storage::open(&path).unwrap();
        assert_eq!(storage.terminal_claude_pin(launch_record.id).unwrap(), None);
        assert_eq!(
            storage
                .latest_terminal_claude_binding(launch_record.id)
                .unwrap(),
            launch_record.id
        );
        assert_eq!(
            previous_terminal_claude_pin(&storage, &mut request).unwrap(),
            Some(pending)
        );
        request.previous_session_id = None;
        assert!(previous_terminal_claude_pin(&storage, &mut request).is_err());
        request.previous_session_id = Some(launch_record.id.into());
        request.initial_prompt = Some("must not replay".into());
        assert!(previous_terminal_claude_pin(&storage, &mut request).is_err());
        request.initial_prompt = None;
        // Crash barrier after commit but before renderer saves the layout:
        // select the native successor without another account switch.
        let replacement = AgentSessionRecord {
            id: "confirmed-replacement",
            ..launch_record
        };
        let pin = TerminalClaudePin {
            account_id: "test-b".into(),
            permission_mode: "read_only".into(),
            subscription_only: true,
        };
        storage
            .upsert_agent_session_launch(
                &replacement,
                Some("test-b"),
                None,
                Some(&pin),
                Some(launch_record.id),
            )
            .unwrap();
        drop(storage);
        let storage = Storage::open(&path).expect("saved pin should reopen");
        assert_eq!(storage.terminal_claude_open_intent(cli_id).unwrap(), None);
        // A save using the old write shape doesn't touch the additive data.
        storage
            .upsert_agent_session_with_account(&launch_record, Some("test-b"))
            .unwrap();
        assert_eq!(
            previous_terminal_claude_pin(&storage, &mut request).unwrap(),
            Some(pin)
        );
        assert_eq!(request.previous_session_id.as_deref(), Some(replacement.id));
        request.account_id = Some("test-a".into());
        assert_eq!(
            previous_terminal_claude_pin(&storage, &mut request).unwrap_err(),
            PINNED_CLAUDE_UNSAFE
        );
        request.account_id = None;
        request.cwd = "/test/other".into();
        assert!(previous_terminal_claude_pin(&storage, &mut request).is_err());
        request.cwd = launch_record.cwd.into();
        request.resume_cli_session_id = None;
        assert!(previous_terminal_claude_pin(&storage, &mut request).is_err());
        request.resume_cli_session_id = launch_record.cli_session_id.map(str::to_owned);
        request.initial_prompt = Some("must not replay".into());
        assert!(previous_terminal_claude_pin(&storage, &mut request).is_err());
        request.initial_prompt = None;
        request.account_id = Some("test-c".into());
        // A live switch must use the separate refusal, Wallet and stop gates.
        for continuation in [
            LimitContinuation::Resume,
            LimitContinuation::ResumeAndContinue,
        ] {
            request.limit_continuation = Some(continuation);
            assert_eq!(
                previous_terminal_claude_pin(&storage, &mut request).unwrap(),
                None
            );
        }
        drop(storage);
        std::fs::remove_file(path).unwrap();
    }

    fn persist_terminal_test_sample(
        storage: &Storage,
        session_id: &str,
        turn_index: &AtomicUsize,
        now: &str,
        sample: TerminalSavingsSample,
    ) {
        persist_agent_turn(
            storage,
            session_id,
            AgentKind::Codex,
            Some("gpt-5"),
            SessionMode::TerminalEmbedded,
            Some(PonytailMode::Off),
            turn_index.fetch_add(1, Ordering::SeqCst),
            &TurnUsage {
                cache_read_tokens: sample.cache_read_tokens,
                ..TurnUsage::default()
            },
            Some(MeasuredSavings {
                tokens_saved: sample.savings_tokens,
                savings_usd: None,
                once_tokens: 0,
            }),
            sample.crux_tokens_saved,
            false,
            now,
            &TurnPriceContext::default(),
        )
        .expect("terminal savings sample should persist");
    }

    #[test]
    fn resumed_terminal_persists_immediate_headroom_then_rtk_and_crux() {
        let path = std::env::temp_dir().join(format!(
            "halv-terminal-resume-savings-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("resume fixture storage should open");
        let previous_session_id = new_uuid_v4();
        let session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        insert_terminal_test_session(&storage, &previous_session_id, &now);
        insert_terminal_test_session(&storage, &session_id, &now);
        for index in 0..2 {
            persist_agent_turn(
                &storage,
                &previous_session_id,
                AgentKind::Codex,
                Some("gpt-5"),
                SessionMode::TerminalEmbedded,
                Some(PonytailMode::Off),
                index,
                &TurnUsage::default(),
                Some(MeasuredSavings {
                    tokens_saved: 10,
                    savings_usd: None,
                    once_tokens: 0,
                }),
                0,
                false,
                &now,
                &TurnPriceContext::default(),
            )
            .expect("previous terminal savings should persist");
        }

        let next_turn_index = storage
            .migrate_agent_session_turns(&previous_session_id, &session_id)
            .expect("resume migration should succeed");
        let turn_index = AtomicUsize::new(next_turn_index);
        let state = Mutex::new(TerminalSavingsState::default());
        let finished = AtomicBool::new(false);
        sample_terminal_savings_once(
            &state,
            &finished,
            false,
            || TerminalSavingsSnapshot {
                proxy: Some((1, 50, 5)),
                rtk: Some(0),
                crux: Some(0),
            },
            |sample| {
                persist_terminal_test_sample(&storage, &session_id, &turn_index, &now, sample);
            },
        );
        sample_terminal_savings_once(
            &state,
            &finished,
            false,
            || TerminalSavingsSnapshot {
                proxy: Some((1, 50, 5)),
                rtk: Some(7),
                crux: Some(9),
            },
            |sample| {
                persist_terminal_test_sample(&storage, &session_id, &turn_index, &now, sample);
            },
        );

        assert_eq!(next_turn_index, 2);
        assert_eq!(turn_index.load(Ordering::SeqCst), 5);
        let totals = storage
            .agent_session_turn_totals()
            .expect("resumed terminal totals should load")
            .into_iter()
            .find(|row| row.session_id == session_id)
            .expect("resumed terminal totals should exist");
        assert_eq!(totals.savings_tokens, 86);
        assert_eq!(totals.crux_tokens_saved, 9);
        assert_eq!(totals.cache_read_tokens, 5);
        let new_event_prefix = format!("agent-turn:{session_id}:");
        assert_eq!(
            storage
                .unreported_savings(500)
                .expect("resume savings queue should load")
                .iter()
                .filter(|event| event.id.starts_with(&new_event_prefix))
                .count(),
            3
        );

        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn final_terminal_sample_persists_once_when_the_poller_races() {
        let path = std::env::temp_dir().join(format!(
            "halv-terminal-final-savings-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&path).expect("final fixture storage should open");
        let session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        insert_terminal_test_session(&storage, &session_id, &now);
        let state = Mutex::new(TerminalSavingsState::default());
        let finished = AtomicBool::new(false);
        let turn_index = AtomicUsize::new(0);
        sample_terminal_savings_once(
            &state,
            &finished,
            false,
            || TerminalSavingsSnapshot {
                proxy: Some((0, 0, 0)),
                rtk: Some(0),
                crux: Some(0),
            },
            |_| panic!("zero baseline must not create a sample"),
        );
        let final_snapshot = TerminalSavingsSnapshot {
            proxy: Some((1, 11, 3)),
            rtk: Some(7),
            crux: Some(5),
        };

        thread::scope(|scope| {
            scope.spawn(|| {
                sample_terminal_savings_once(
                    &state,
                    &finished,
                    false,
                    || final_snapshot,
                    |sample| {
                        persist_terminal_test_sample(
                            &storage,
                            &session_id,
                            &turn_index,
                            &now,
                            sample,
                        );
                    },
                );
            });
            scope.spawn(|| {
                sample_terminal_savings_once(
                    &state,
                    &finished,
                    true,
                    || final_snapshot,
                    |sample| {
                        persist_terminal_test_sample(
                            &storage,
                            &session_id,
                            &turn_index,
                            &now,
                            sample,
                        );
                    },
                );
            });
        });

        assert!(finished.load(Ordering::SeqCst));
        assert_eq!(turn_index.load(Ordering::SeqCst), 3);
        let totals = storage
            .agent_session_turn_totals()
            .expect("final terminal totals should load")
            .into_iter()
            .find(|row| row.session_id == session_id)
            .expect("final terminal totals should exist");
        assert_eq!(totals.savings_tokens, 23);
        assert_eq!(totals.crux_tokens_saved, 5);
        assert_eq!(totals.cache_read_tokens, 3);
        assert_eq!(
            storage
                .unreported_savings(500)
                .expect("final savings queue should load")
                .len(),
            3
        );

        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn agent_savings_settle_requires_zero_grace_but_not_positive_grace() {
        let zero_before = ProjectSavingsTotals {
            tokens_saved: 100,
            savings_usd: Some(1.0),
        };
        let mut zero_tracker = AgentSavingsSettleTracker::default();
        assert!(!zero_tracker.observe(zero_before, zero_before, Duration::ZERO));
        assert!(!zero_tracker.observe(zero_before, zero_before, SAVINGS_SETTLE_DELAY));
        assert!(!zero_tracker.observe(zero_before, zero_before, SAVINGS_SETTLE_DELAY * 2));
        assert!(!zero_tracker.observe(zero_before, zero_before, Duration::from_millis(1_400)));
        assert!(zero_tracker.observe(zero_before, zero_before, Duration::from_millis(1_750)));

        let positive_after = ProjectSavingsTotals {
            tokens_saved: 125,
            savings_usd: Some(1.25),
        };
        let mut positive_tracker = AgentSavingsSettleTracker::default();
        assert!(!positive_tracker.observe(zero_before, positive_after, Duration::ZERO));
        assert!(!positive_tracker.observe(zero_before, positive_after, SAVINGS_SETTLE_DELAY));
        assert!(positive_tracker.observe(zero_before, positive_after, SAVINGS_SETTLE_DELAY * 2));
    }

    #[test]
    fn terminal_samples_use_the_dollar_methods() {
        let path =
            std::env::temp_dir().join(format!("halv-terminal-dollars-{}.sqlite3", new_uuid_v4()));
        let storage = Storage::open(&path).expect("dollar fixture storage should open");
        let session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        storage
            .upsert_agent_session(&AgentSessionRecord {
                id: &session_id,
                agent_kind: "claude",
                lane: "claude_subscription",
                mode: "terminal_embedded",
                ponytail_mode: Some(PonytailMode::Off),
                project_id: None,
                conversation_id: None,
                cwd: "/tmp",
                cli_session_id: None,
                custom_title: None,
                default_title: "Claude 1",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: &now,
                last_active_at: &now,
                exit_code: None,
            })
            .expect("terminal session should insert");
        let context = TurnPriceContext {
            observed_model: Some("claude-opus-5-5".to_string()),
            window_rate: Some(0.30),
            running_rate: Some(0.40),
            cache_write_1h_tokens: 7,
        };
        // A Headroom sample, then an RTK sample. The launch hint is a Codex
        // id; the observed model wins.
        for (index, once_tokens) in [(0, 0), (1, 1_000_000)] {
            persist_agent_turn(
                &storage,
                &session_id,
                AgentKind::Claude,
                Some("gpt-5.6-sol"),
                SessionMode::TerminalEmbedded,
                Some(PonytailMode::Off),
                index,
                &TurnUsage::default(),
                Some(MeasuredSavings {
                    tokens_saved: 1_000_000,
                    savings_usd: None,
                    once_tokens,
                }),
                0,
                false,
                &now,
                &context,
            )
            .expect("terminal turn should persist");
        }
        let connection = rusqlite::Connection::open(&path).expect("fixture should reopen");
        let rows = connection
            .prepare(
                "SELECT savings_usd, usd_method, model, source_kind, price_version,
                        cache_write_1h_tokens
                 FROM agent_session_turns WHERE session_id = ?1 ORDER BY turn_index",
            )
            .expect("rows should prepare")
            .query_map([&session_id], |row| {
                Ok((
                    row.get::<_, f64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })
            .expect("rows should load")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows should decode");
        assert!((rows[0].0 - 0.30).abs() < 1e-12);
        assert_eq!(rows[0].1, "effective_rate");
        assert_eq!(rows[0].2, "claude-opus-5-5");
        assert_eq!(rows[0].3, "headroom");
        assert_eq!(rows[0].4, pricing::current().price_version);
        assert_eq!(rows[0].5, 7);
        assert!((rows[1].0 - 4.00).abs() < 1e-12);
        assert_eq!(rows[1].1, "input_once");
        assert_eq!(rows[1].3, "rtk");
        let totals = storage.total_savings().expect("totals should load");
        assert!((totals.dollars_usd - 4.30).abs() < 1e-9);
        drop(connection);
        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn standalone_gui_turn_enqueues_but_covered_gui_turn_does_not() {
        let path =
            std::env::temp_dir().join(format!("halv-agent-turn-savings-{}.sqlite3", new_uuid_v4()));
        let storage = Storage::open(&path).expect("savings fixture storage should open");
        let terminal_session_id = new_uuid_v4();
        let gui_session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        let insert_session = |session_id: &str, mode: &str| {
            storage.upsert_agent_session(&AgentSessionRecord {
                id: session_id,
                agent_kind: "codex",
                lane: "codex_chatgpt",
                mode,
                ponytail_mode: Some(PonytailMode::Off),
                project_id: None,
                conversation_id: None,
                cwd: "/tmp",
                cli_session_id: None,
                custom_title: None,
                default_title: "Codex 1",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: &now,
                last_active_at: &now,
                exit_code: None,
            })
        };
        insert_session(&terminal_session_id, "terminal_embedded")
            .expect("terminal session should insert");
        insert_session(&gui_session_id, "gui").expect("GUI session should insert");

        persist_agent_turn(
            &storage,
            &terminal_session_id,
            AgentKind::Codex,
            Some("gpt-5"),
            SessionMode::TerminalEmbedded,
            Some(PonytailMode::Off),
            0,
            &TurnUsage::default(),
            Some(MeasuredSavings {
                tokens_saved: 64,
                savings_usd: None,
                once_tokens: 0,
            }),
            0,
            false,
            &now,
            &TurnPriceContext::default(),
        )
        .expect("terminal turn should persist");
        persist_agent_turn(
            &storage,
            &gui_session_id,
            AgentKind::Codex,
            Some("gpt-5"),
            SessionMode::Gui,
            Some(PonytailMode::Off),
            0,
            &TurnUsage::default(),
            Some(MeasuredSavings {
                tokens_saved: 32,
                savings_usd: None,
                once_tokens: 0,
            }),
            0,
            false,
            &now,
            &TurnPriceContext::default(),
        )
        .expect("GUI turn should persist");
        persist_agent_turn(
            &storage,
            &gui_session_id,
            AgentKind::Codex,
            Some("gpt-5"),
            SessionMode::Gui,
            Some(PonytailMode::Off),
            1,
            &TurnUsage::default(),
            Some(MeasuredSavings {
                tokens_saved: 16,
                savings_usd: None,
                once_tokens: 0,
            }),
            0,
            true,
            &now,
            &TurnPriceContext::default(),
        )
        .expect("covered GUI turn should persist");

        let events = storage
            .unreported_savings(500)
            .expect("savings queue should load");
        assert_eq!(events.len(), 2);
        let mut saved_tokens = events
            .iter()
            .map(|event| event.tokens_saved)
            .collect::<Vec<_>>();
        saved_tokens.sort_unstable();
        assert_eq!(saved_tokens, [32, 64]);
        let event_prefix = format!("agent-turn:{terminal_session_id}:");
        let terminal_event = events
            .iter()
            .find(|event| event.id.starts_with(&event_prefix))
            .expect("terminal event should use the session ID");
        let row_id = terminal_event
            .id
            .strip_prefix(&event_prefix)
            .expect("terminal event should use the session id")
            .parse::<i64>()
            .expect("terminal event should use a row id");
        assert!(row_id > 0);
        let gui_event_prefix = format!("agent-turn:{gui_session_id}:");
        assert!(events
            .iter()
            .any(|event| event.id.starts_with(&gui_event_prefix)));

        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn gui_agent_snapshot_prices_headroom_and_crux_with_the_v2_methods() {
        let path =
            std::env::temp_dir().join(format!("halv-gui-agent-savings-{}.sqlite3", new_uuid_v4()));
        let storage = Storage::open(&path).expect("GUI savings fixture should open");
        let conversation_id = storage
            .ensure_conversation(None, "GUI agent savings", "gpt-5.6-sol", None)
            .expect("conversation should insert");
        storage
            .set_conversation_agent_backend(
                &conversation_id,
                Some("codex_session"),
                Some("gpt-5.6-sol"),
            )
            .expect("agent backend should persist");
        let assistant = storage
            .insert_message(NewMessage {
                conversation_id: &conversation_id,
                role: "assistant",
                content: "Done",
                model: Some("gpt-5.6-sol"),
                input_tokens: Some(100),
                output_tokens: Some(20),
                error: false,
                mentions: None,
            })
            .expect("assistant should insert");
        // 750 Headroom tokens and 250 crux tokens; Headroom's own dollar
        // figure is ignored.
        let savings = MeasuredSavings {
            tokens_saved: 1_000,
            savings_usd: Some(9.99),
            once_tokens: 250,
        };
        let non_crux_savings = measured_savings_without_crux(savings, 250);
        assert_eq!(
            non_crux_savings,
            MeasuredSavings {
                tokens_saved: 750,
                savings_usd: Some(9.99),
                once_tokens: 0,
            }
        );
        let priced = price_turn_savings(
            AgentKind::Codex,
            SessionMode::Gui,
            Some("gpt-5.6-sol"),
            &TurnUsage::default(),
            &TurnPriceContext::default(),
            savings,
            250,
        );
        storage
            .insert_priced_savings_snapshot(
                &assistant.id,
                u64_to_i64(non_crux_savings.tokens_saved),
                250,
                &SnapshotDollars {
                    usd: priced.usd,
                    source: priced.source,
                    usd_method: priced.method,
                    price_version: &priced.price_version,
                },
            )
            .expect("GUI savings snapshot should insert");

        let messages = storage
            .get_messages(&conversation_id)
            .expect("GUI savings snapshot should load");
        assert_eq!(messages[0].tokens_saved, Some(1_000));
        // No usage: the default mix prices the Headroom share, and crux
        // tokens count once at the $4.00/M input price.
        let card = pricing::resolve(Some("codex"), Some("gpt-5.6-sol")).card;
        let mix_rate = card.mix_prompt_rate(&pricing::current().default_prompt_mix);
        let expected = (750.0 * mix_rate + 250.0 * 4.00) / 1_000_000.0;
        let saved = messages[0]
            .savings_usd
            .expect("snapshot should have dollars");
        assert!((saved - expected).abs() < 1e-12, "{saved} != {expected}");
        assert_eq!(priced.method, dollars::METHOD_MIXED);
        assert_eq!(messages[0].pricing_source.as_deref(), Some("model_table"));
        let totals = storage.total_savings().expect("GUI savings should total");
        assert_eq!(totals.tokens_saved, 1_000);
        assert_eq!(totals.crux_tokens_saved, 250);

        drop(storage);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn snapshots_and_events_use_the_frontend_contract() {
        let session = AgentSession {
            id: "f47ac10b-58cc-4372-a567-0e02b2c3d479".to_string(),
            agent_kind: AgentKind::Claude,
            lane_kind: SessionLaneKind::ClaudeApiKey,
            mode: SessionMode::Gui,
            ponytail_mode: Some(PonytailMode::Full),
            project_id: Some(42),
            conversation_id: None,
            conversation_title: None,
            default_title: "Claude 1".to_string(),
            generated_title: None,
            ai_vault_title: None,
            custom_title: Some("Release checks".to_string()),
            generation: 0,
            model: None,
            cwd: "/tmp/project".to_string(),
            pid: 123,
            status: "running".to_string(),
            cli_session_id: Some("claude-session".to_string()),
            account_id: None,
            pinned_account_id: None,
            created_at: "2026-08-16T12:00:00Z".to_string(),
            last_active_at: "2026-08-16T12:01:00Z".to_string(),
            exit_code: None,
            terminal_limit_refusal: None,
            acp_modes: None,
            savings_sources: SavingsSources {
                rtk: SavingsSourceState::Present,
                crux: SavingsSourceState::Missing,
                proxy: true,
            },
        };
        let snapshot = serde_json::to_value(session).expect("snapshot should serialize");
        assert_eq!(snapshot["agentKind"], "claude");
        assert_eq!(snapshot["laneKind"], "claudeApiKey");
        assert_eq!(snapshot["ponytailMode"], "full");
        assert_eq!(snapshot["projectId"], 42);
        assert_eq!(snapshot["defaultTitle"], "Claude 1");
        assert_eq!(snapshot["customTitle"], "Release checks");
        assert_eq!(snapshot["generation"], 0);
        assert_eq!(snapshot["savingsSources"]["rtk"], "present");
        assert_eq!(snapshot["savingsSources"]["crux"], "missing");
        assert_eq!(snapshot["savingsSources"]["proxy"], true);
        assert!(snapshot.get("title").is_none());

        let event = serde_json::to_value(AgentEvent::ToolCallStarted {
            name: "Read".to_string(),
            summary_json: "{}".to_string(),
        })
        .expect("event should serialize");
        assert_eq!(event["type"], "toolCallStarted");
        assert_eq!(event["summaryJson"], "{}");

        let event = serde_json::to_value(AgentEvent::SavingsSourcesChanged {
            savings_sources: SavingsSources {
                rtk: SavingsSourceState::Present,
                crux: SavingsSourceState::Present,
                proxy: false,
            },
        })
        .expect("savings sources event should serialize");
        assert_eq!(event["type"], "savingsSourcesChanged");
        assert_eq!(event["savingsSources"]["rtk"], "present");
        assert_eq!(event["savingsSources"]["crux"], "present");
        assert_eq!(event["savingsSources"]["proxy"], false);
        assert!(snapshot.get("acpModes").is_none());

        let event = serde_json::to_value(AgentEvent::AcpModesChanged {
            modes: acp::AcpModes {
                current_mode_id: "ask".into(),
                available_modes: vec![acp::AcpMode {
                    id: "ask".into(),
                    name: "Ask".into(),
                    description: None,
                }],
                revision: 2,
            },
        })
        .expect("ACP modes event should serialize");
        assert_eq!(
            event,
            serde_json::json!({"type":"acpModesChanged","modes":{"currentModeId":"ask","availableModes":[{"id":"ask","name":"Ask"}],"revision":2}})
        );
    }

    #[test]
    fn savings_sources_track_file_creation_and_only_change_once() {
        let root =
            std::env::temp_dir().join(format!("halv-savings-sources-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).expect("source fixture directory should exist");
        let rtk = root.join("session.db");
        let crux = root.join("crux.jsonl");
        let mut current = SavingsSources::from_paths(&rtk, &crux, false, false);
        assert_eq!(current.rtk, SavingsSourceState::Missing);
        assert_eq!(current.crux, SavingsSourceState::Missing);
        assert!(!current.proxy);

        std::fs::write(&rtk, []).expect("RTK source fixture should write");
        let next = SavingsSources::from_paths(&rtk, &crux, false, false);
        assert!(replace_savings_sources(&mut current, next));
        assert_eq!(current.rtk, SavingsSourceState::Present);
        assert_eq!(current.crux, SavingsSourceState::Missing);
        assert!(!replace_savings_sources(&mut current, next));

        std::fs::write(&crux, []).expect("Crux source fixture should write");
        let next = SavingsSources::from_paths(&rtk, &crux, true, false);
        assert!(replace_savings_sources(&mut current, next));
        assert_eq!(current.crux, SavingsSourceState::Present);
        assert!(current.proxy);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn session_savings_paths_prefer_stored_paths() {
        let paths = SessionSavingsPaths::from_paths(
            "session-123",
            Some("/tmp/stored/session.db"),
            Some("/tmp/stored/crux.jsonl"),
        );

        assert_eq!(paths.rtk, Path::new("/tmp/stored/session.db"));
        assert_eq!(paths.crux, Path::new("/tmp/stored/crux.jsonl"));

        let computed = SessionSavingsPaths::from_paths("session-123", None, None);
        assert_eq!(computed.rtk, exec::rtk_session_database_path("session-123"));
        assert_eq!(computed.crux, exec::crux_session_ledger_path("session-123"));
    }

    #[test]
    fn legacy_savings_path_discovery_updates_the_session_row() {
        let database_path = std::env::temp_dir().join(format!(
            "halv-legacy-path-storage-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&database_path).expect("storage should open");
        let session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        storage
            .upsert_agent_session(&AgentSessionRecord {
                id: &session_id,
                agent_kind: "claude",
                lane: "claude_subscription",
                mode: "terminal_embedded",
                ponytail_mode: Some(PonytailMode::Off),
                project_id: None,
                conversation_id: None,
                cwd: "/tmp",
                cli_session_id: None,
                custom_title: None,
                default_title: "Claude 1",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: &now,
                last_active_at: &now,
                exit_code: None,
            })
            .expect("legacy session row should insert");
        let legacy_directory =
            std::env::temp_dir().join(format!("halv-rtk-legacy-{}", new_uuid_v4()));
        std::fs::create_dir_all(&legacy_directory)
            .expect("legacy RTK state directory should create");
        let legacy_directory = legacy_directory
            .canonicalize()
            .expect("legacy RTK state directory should canonicalize");
        let legacy_rtk = legacy_directory.join(format!("session-{session_id}.db"));
        let legacy_crux = legacy_directory.join(format!("crux-session-{session_id}.jsonl"));
        std::fs::write(&legacy_rtk, []).expect("legacy RTK database should write");
        std::fs::write(&legacy_crux, []).expect("legacy Crux ledger should write");

        let row = storage
            .get_agent_session(&session_id)
            .expect("legacy session row should load")
            .expect("legacy session row should exist");
        let paths = resolve_session_savings_paths(&storage, &row);
        let updated = storage
            .get_agent_session(&session_id)
            .expect("updated session row should load")
            .expect("updated session row should exist");

        assert_eq!(paths.rtk, legacy_rtk);
        assert_eq!(paths.crux, legacy_crux);
        assert_eq!(updated.rtk_db_path.as_deref(), paths.rtk.to_str());
        assert_eq!(updated.crux_ledger_path.as_deref(), paths.crux.to_str());
        drop(storage);
        let _ = std::fs::remove_file(database_path);
        let _ = std::fs::remove_dir_all(legacy_directory);
    }

    #[test]
    fn legacy_savings_path_discovery_survives_closed_storage() {
        let database_path = std::env::temp_dir().join(format!(
            "halv-closed-path-storage-{}.sqlite3",
            new_uuid_v4()
        ));
        let storage = Storage::open(&database_path).expect("storage should open");
        let session_id = new_uuid_v4();
        let now = Utc::now().to_rfc3339();
        storage
            .upsert_agent_session(&AgentSessionRecord {
                id: &session_id,
                agent_kind: "claude",
                lane: "claude_subscription",
                mode: "terminal_embedded",
                ponytail_mode: Some(PonytailMode::Off),
                project_id: None,
                conversation_id: None,
                cwd: "/tmp",
                cli_session_id: None,
                custom_title: None,
                default_title: "Claude 1",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: &now,
                last_active_at: &now,
                exit_code: None,
            })
            .expect("legacy session row should insert");
        let row = storage
            .get_agent_session(&session_id)
            .expect("legacy session row should load")
            .expect("legacy session row should exist");
        drop(storage);
        let _ = std::fs::remove_file(&database_path);

        let legacy_directory =
            std::env::temp_dir().join(format!("halv-rtk-legacy-{}", new_uuid_v4()));
        std::fs::create_dir_all(&legacy_directory)
            .expect("legacy RTK state directory should create");
        let legacy_directory = legacy_directory
            .canonicalize()
            .expect("legacy RTK state directory should canonicalize");
        let legacy_rtk = legacy_directory.join(format!("session-{session_id}.db"));
        let legacy_crux = legacy_directory.join(format!("crux-session-{session_id}.jsonl"));
        std::fs::write(&legacy_rtk, []).expect("legacy RTK database should write");
        std::fs::write(&legacy_crux, []).expect("legacy Crux ledger should write");

        let paths = discover_session_savings_paths(&row);

        assert_eq!(paths.rtk, legacy_rtk);
        assert_eq!(paths.crux, legacy_crux);
        let _ = std::fs::remove_dir_all(legacy_directory);
    }

    #[test]
    fn only_a_claude_api_key_session_has_its_own_engine_upstream() {
        let api_key = || SessionCredential::ApiKey {
            api_key: "test-key".to_string(),
        };
        let api_key_lane = |base_url: Option<&str>| SessionLane::ClaudeApiKey {
            credential: api_key(),
            base_url: base_url.map(str::to_string),
        };
        assert_eq!(
            session_engine_upstream(&api_key_lane(None)),
            Some("https://api.anthropic.com")
        );
        assert_eq!(
            session_engine_upstream(&api_key_lane(Some(" http://localhost:4000 "))),
            Some("http://localhost:4000")
        );
        for lane in [
            SessionLane::ClaudeSubscription,
            SessionLane::CodexChatGpt { proxied: true },
            SessionLane::ZaiGlm {
                credential: api_key(),
                model_overrides: None,
            },
            SessionLane::GrokApiKey {
                credential: api_key(),
                model_overrides: None,
            },
            SessionLane::KimiSubscription,
            SessionLane::Custom { env: Vec::new() },
        ] {
            assert_eq!(session_engine_upstream(&lane), None);
        }
        // The default upstream of the API key lane is always in the list.
        assert!(engine_upstream_urls()
            .iter()
            .any(|upstream| upstream == "https://api.anthropic.com"));
    }

    #[test]
    fn engine_off_sessions_start_no_engine_and_keep_the_nested_codex_home_slot() {
        let sidecar = SidecarManager::new(4320);
        sidecar.set_enabled(false);
        let api_key = || SessionCredential::ApiKey {
            api_key: "test-key".to_string(),
        };
        let shared_lanes = [
            (AgentKind::Claude, SessionLane::ClaudeSubscription),
            (
                AgentKind::Claude,
                SessionLane::ClaudeApiKey {
                    credential: api_key(),
                    base_url: None,
                },
            ),
            (
                AgentKind::Zai,
                SessionLane::ZaiGlm {
                    credential: api_key(),
                    model_overrides: None,
                },
            ),
            (
                AgentKind::Grok,
                SessionLane::GrokApiKey {
                    credential: api_key(),
                    model_overrides: None,
                },
            ),
            (
                AgentKind::Codex,
                SessionLane::CodexChatGpt { proxied: true },
            ),
            (
                AgentKind::Codex,
                SessionLane::Custom {
                    env: vec![("OPENAI_API_KEY".to_string(), "test-key".to_string())],
                },
            ),
            (AgentKind::Claude, SessionLane::Custom { env: Vec::new() }),
            (AgentKind::Acp, SessionLane::Custom { env: Vec::new() }),
        ];
        for (agent_kind, lane) in shared_lanes {
            let context =
                tauri::async_runtime::block_on(session_proxy_context(agent_kind, &lane, &sidecar))
                    .expect("an engine-off context should build")
                    .expect("a formerly proxied lane keeps a direct context");
            assert!(context.sidecar.is_none());
            assert!(context.port.is_none());
            assert!(!context.routed());
            assert!(!context.shutdown_on_exit);
            assert!(context.savings_meter("session-1").is_none());
        }
        // Kimi's isolated engine never starts.
        for lane in [
            SessionLane::KimiSubscription,
            SessionLane::KimiApiKey {
                credential: api_key(),
            },
        ] {
            assert!(tauri::async_runtime::block_on(session_proxy_context(
                AgentKind::Kimi,
                &lane,
                &sidecar,
            ))
            .expect("an engine-off Kimi context should build")
            .is_none());
        }
        assert!(matches!(
            tauri::async_runtime::block_on(sidecar.refresh_status()),
            SidecarStatus::Off { port: 4320 }
        ));
        assert!(shared_proxy_port_from_status(
            AgentKind::Claude,
            SidecarStatus::Off { port: 4320 }
        )
        .is_err());
    }

    #[test]
    fn routed_contexts_build_a_savings_meter() {
        let sidecar = SidecarManager::new(4321);
        let routed = SessionProxyContext {
            sidecar: Some(sidecar),
            port: Some(4321),
            shutdown_on_exit: false,
            nested_codex_home: None,
        };
        assert!(routed.routed());
        let meter = routed
            .savings_meter("session-2")
            .expect("a routed context builds a meter");
        assert_eq!(meter.project, "session-2");
        assert!(SessionProxyContext::direct()
            .savings_meter("session-2")
            .is_none());
    }

    #[test]
    fn lane_proxy_sources_match_managed_proxy_routes() {
        assert!(!SessionLane::ClaudeSubscription.uses_proxy(AgentKind::Claude, false));
        assert!(SessionLane::ClaudeSubscription.uses_proxy(AgentKind::Claude, true));
        assert!(SessionLane::KimiSubscription.uses_proxy(AgentKind::Kimi, false));
        assert!(SessionLane::ClaudeApiKey {
            credential: SessionCredential::ApiKey {
                api_key: "test-key".to_string(),
            },
            base_url: None,
        }
        .uses_proxy(AgentKind::Claude, false));
        assert!(SessionLane::Custom {
            env: vec![("OPENAI_API_KEY".to_string(), "test-key".to_string())],
        }
        .uses_proxy(AgentKind::Codex, false));
        assert!(!SessionLane::Custom { env: Vec::new() }.uses_proxy(AgentKind::Codex, false));
        assert!(!SessionLane::Custom { env: Vec::new() }.uses_proxy(AgentKind::Gemini, false));
        assert!(!SessionLane::Custom { env: Vec::new() }.uses_proxy(AgentKind::Antigravity, false));
        assert!(SessionLane::Custom { env: Vec::new() }.uses_proxy(AgentKind::Acp, false));
    }

    #[test]
    fn instruction_state_describes_codex_after_rtk_writes() {
        let root = std::env::temp_dir().join(format!(
            "halv-instruction-sources-{}",
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&root).expect("source fixture directory should exist");
        let rtk = root.join("session.db");
        let crux = root.join("crux.jsonl");

        let instruction = SavingsSources::from_paths(&rtk, &crux, true, true);
        assert_eq!(instruction.rtk, SavingsSourceState::Instruction);
        assert_eq!(
            serde_json::to_value(instruction).expect("instruction state should serialize")["rtk"],
            "instruction"
        );
        std::fs::write(&rtk, []).expect("RTK source fixture should write");
        let after_write = SavingsSources::from_paths(&rtk, &crux, true, true);
        assert_eq!(after_write.rtk, SavingsSourceState::Instruction);

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn conversation_event_mapping_streams_text_tools_usage_and_errors() {
        assert_eq!(humanize_tool_name("commandExecution"), "Command Execution");

        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::TextDelta {
                    text: "ok".to_string(),
                }
            ),
            ConversationEventMapping::Delta("ok".to_string()),
        );
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::ToolCallStarted {
                    name: "Bash".to_string(),
                    summary_json: "{}".to_string(),
                }
            ),
            ConversationEventMapping::Delta("\n\n_Bash._\n\n".to_string(),),
        );
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Codex,
                &AgentEvent::ToolCallStarted {
                    name: "commandExecution".to_string(),
                    summary_json: r#"{"type":"commandExecution","command":"rg TODO","cwd":"/tmp"}"#
                        .to_string(),
                }
            ),
            ConversationEventMapping::Delta("\n\n_Command Execution: rg TODO._\n\n".to_string()),
        );
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::ToolCallStarted {
                    name: "Bash".to_string(),
                    summary_json: r#"{"command":"ls -la"}"#.to_string(),
                }
            ),
            ConversationEventMapping::Delta("\n\n_Bash: ls -la._\n\n".to_string()),
        );

        let long_summary = serde_json::json!({ "command": "x".repeat(97) }).to_string();
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::ToolCallStarted {
                    name: "Bash".to_string(),
                    summary_json: long_summary,
                }
            ),
            ConversationEventMapping::Delta(format!("\n\n_Bash: {}…._\n\n", "x".repeat(96))),
        );
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::ToolCallStarted {
                    name: "Bash".to_string(),
                    summary_json: serde_json::json!({
                        "command": "printf `hello`\n  world"
                    })
                    .to_string(),
                }
            ),
            ConversationEventMapping::Delta("\n\n_Bash: printf hello world._\n\n".to_string()),
        );
        let usage = TurnUsage {
            input_tokens: 10,
            output_tokens: 2,
            cache_read_tokens: 4,
            cache_creation_tokens: 1,
            total_cost_usd: Some(0.01),
        };
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::TurnCompleted {
                    usage: usage.clone(),
                }
            ),
            ConversationEventMapping::Completed(usage),
        );
        assert_eq!(
            map_agent_event_to_conversation(
                AgentKind::Claude,
                &AgentEvent::ProtocolError {
                    message: "bad frame".to_string(),
                }
            ),
            ConversationEventMapping::Error("bad frame".to_string()),
        );
    }

    #[test]
    fn acp_terminal_events_drive_a_command_card() {
        let started = AgentEvent::CommandStarted {
            call_id: "halv-term-1".into(),
            command: "npm test".into(),
            cwd: "/repo".into(),
        };
        assert_eq!(
            command_card_delta(&started),
            Some(
                serde_json::json!({"kind":"tool_call","callId":"halv-term-1","toolKind":"shell","command":"npm test","cwd":"/repo","status":"running"})
            )
        );
        assert_eq!(
            map_agent_event_to_conversation(AgentKind::Acp, &started),
            ConversationEventMapping::Ignore
        );
        assert_eq!(
            command_card_delta(&AgentEvent::CommandOutput {
                call_id: "halv-term-1".into(),
                text: "ok\n".into(),
            }),
            Some(serde_json::json!({"kind":"tool_output","callId":"halv-term-1","tail":"ok\n"}))
        );
        for (exit_code, signal, status) in [
            (Some(0), None, "completed"),
            (Some(1), None, "failed"),
            (None, Some("SIGKILL"), "interrupted"),
        ] {
            assert_eq!(
                command_card_delta(&AgentEvent::CommandFinished {
                    call_id: "halv-term-1".into(),
                    exit_code,
                    signal: signal.map(str::to_owned),
                    wall_time_ms: 1250,
                    truncated: true,
                }),
                Some(
                    serde_json::json!({"kind":"tool_result","callId":"halv-term-1","status":status,"exitCode":exit_code,"wallTimeMs":1250,"truncatedOutput":true})
                )
            );
        }
        assert_eq!(
            command_card_delta(&AgentEvent::TextDelta { text: "x".into() }),
            None
        );
        let mut activity = turn_stop::TurnActivity::default();
        activity.note(&started);
        assert!(activity.saw_tool);
    }

    #[test]
    fn acp_tool_calls_plans_and_thoughts_drive_live_chat_deltas() {
        let created = AgentEvent::AcpToolCall {
            call_id: "call_1".into(),
            title: Some("Edit main.rs".into()),
            tool_kind: Some("edit".into()),
            status: Some("pending".into()),
            locations: Some(vec!["src/main.rs:3".into()]),
            diff: Some("diff --git a/src/main.rs b/src/main.rs\n".into()),
            output: Some(String::new()),
        };
        assert_eq!(
            command_card_delta(&created),
            Some(serde_json::json!({
                "kind":"tool_call","callId":"call_1","toolKind":"acp","command":"Edit main.rs",
                "acpKind":"edit","status":"pending","locations":["src/main.rs:3"],
                "diff":"diff --git a/src/main.rs b/src/main.rs\n","output":""
            }))
        );
        assert_eq!(
            map_agent_event_to_conversation(AgentKind::Acp, &created),
            ConversationEventMapping::Ignore
        );
        // An update sends only what it changes, so the card keeps the rest.
        assert_eq!(
            command_card_delta(&AgentEvent::AcpToolCall {
                call_id: "call_1".into(),
                title: None,
                tool_kind: None,
                status: Some("failed".into()),
                locations: None,
                diff: None,
                output: None,
            }),
            Some(
                serde_json::json!({"kind":"tool_call","callId":"call_1","toolKind":"acp","status":"failed"})
            )
        );
        assert_eq!(
            command_card_delta(&AgentEvent::AcpPlan {
                entries: vec![AcpPlanEntry {
                    step: "Fix the bug".into(),
                    status: "in_progress".into(),
                }],
            }),
            Some(
                serde_json::json!({"kind":"task_list","plan":[{"step":"Fix the bug","status":"in_progress"}]})
            )
        );
        assert_eq!(
            command_card_delta(&AgentEvent::AcpThought { text: "Hmm".into() }),
            Some(serde_json::json!({"kind":"reasoning","text":"Hmm"}))
        );
        let mut activity = turn_stop::TurnActivity::default();
        activity.note(&created);
        assert!(activity.saw_tool);
    }

    #[test]
    fn claude_code_model_aliases_match_the_frontend_wire_contract() {
        assert_eq!(
            CLAUDE_CODE_MODELS,
            [
                ("fable", "Fable 5"),
                ("opus", "Opus 5"),
                ("sonnet", "Sonnet 5"),
                ("haiku", "Haiku 4.5"),
            ],
        );
        assert!(is_claude_code_model("fable"));
        assert!(is_claude_code_model("sonnet"));
        assert!(is_claude_code_model("claude-fable-5"));
        assert!(is_claude_code_model("claude-sonnet-5-20260801"));
        assert!(!is_claude_code_model("gpt-5.5"));
        assert!(!is_claude_code_model("claude"));
        assert!(!is_claude_code_model("claude-"));
        assert_eq!(
            actionable_agent_error(AgentKind::Claude, "Unknown model: fable".to_string()),
            "Claude Code error: Unknown model: fable",
        );
    }

    #[test]
    fn probe_contract_contains_all_known_adapters() {
        let probes = AgentSessionProbes {
            acp: acp::ADAPTER.probe(),
            antigravity: AgentProbe {
                found: false,
                binary: None,
                version: None,
                error: None,
            },
            claude: AgentProbe {
                found: false,
                binary: None,
                version: None,
                error: None,
            },
            codex: AgentProbe {
                found: true,
                binary: Some("/usr/local/bin/codex".to_string()),
                version: Some("codex-cli 0.147.0".to_string()),
                error: None,
            },
            gemini: AgentProbe {
                found: false,
                binary: None,
                version: None,
                error: None,
            },
            kimi: AgentProbe {
                found: false,
                binary: None,
                version: None,
                error: None,
            },
            ghostty: ghostty::GhosttyProbe {
                found: false,
                version: None,
                applescript_ready: false,
            },
        };
        let value = serde_json::to_value(probes).expect("probes should serialize");

        assert!(value.get("acp").is_some());
        assert!(value.get("antigravity").is_some());
        assert!(value.get("claude").is_some());
        assert_eq!(value["codex"]["found"], true);
        assert_eq!(value["codex"]["version"], "codex-cli 0.147.0");
        assert!(value.get("gemini").is_some());
        assert!(value.get("kimi").is_some());
    }
}
