use super::{
    adapter::{InteractiveTranscriptDiscovery, InteractiveTranscriptQuery},
    claude, claude_limit, codex, codex_limit, AgentEvent, AgentKind, AgentSessionManager,
    EmbeddedTurnOutcome, SessionLaneKind, SessionMode,
};
use crate::storage::Storage;
use chrono::NaiveDate;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tauri::AppHandle;
use tauri::{Emitter, Manager};

/// The event that reports a usage limit refusal in a Claude or Codex pane.
pub(crate) const TERMINAL_USAGE_LIMIT_EVENT: &str = "terminal-usage-limit";

const TRANSCRIPT_POLL_INTERVAL: Duration = Duration::from_secs(2);
/// While a Codex pane runs a turn or waits for the user, the watcher reads
/// the rollouts this often. Turn ends and answers then show sooner.
const ACTIVE_CODEX_POLL_INTERVAL: Duration = Duration::from_millis(500);
const TRANSCRIPT_DISCOVERY_INTERVAL: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum TranscriptKind {
    Claude,
    Codex,
    Gemini,
}

impl TranscriptKind {
    fn from_agent_kind(agent_kind: AgentKind) -> Option<Self> {
        match agent_kind {
            AgentKind::Claude => Some(Self::Claude),
            AgentKind::Codex => Some(Self::Codex),
            AgentKind::Gemini => Some(Self::Gemini),
            AgentKind::Acp
            | AgentKind::Antigravity
            | AgentKind::Grok
            | AgentKind::Kimi
            | AgentKind::Zai => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GroupKey {
    kind: TranscriptKind,
    cwd: PathBuf,
    codex_sessions: Option<PathBuf>,
}

#[derive(Debug, Clone)]
struct TrackedSession {
    id: String,
    group: GroupKey,
    cli_session_id: Option<String>,
    started_at: SystemTime,
    codex_limit_root: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy)]
struct TranscriptTimes {
    created_at: SystemTime,
    modified_at: SystemTime,
}

#[derive(Debug)]
struct Transcript {
    id: String,
    path: PathBuf,
    times: TranscriptTimes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Adoption {
    session_id: String,
    cli_session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AmbiguousGroup {
    candidate_count: usize,
    silent_session_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CodexTurnEvent {
    Started {
        turn_id: Option<String>,
    },
    Finished {
        turn_id: Option<String>,
        outcome: EmbeddedTurnOutcome,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct EmbeddedTurnUpdate {
    session_id: String,
    cli_session_id: String,
    event: CodexTurnEvent,
    /// For the first read of a rollout: the rollout time (Unix ms) of its
    /// last turn event. The agent status treats an event from before the
    /// pane was tracked as history.
    first_read_at: Option<u64>,
}

#[derive(Debug, Default)]
struct CodexTranscriptCursor {
    offset: u64,
    initialized: bool,
    /// Unix milliseconds of the last tool result in the last read.
    tool_output_at: Option<u64>,
    /// Unix milliseconds of the last turn event in the last read.
    turn_event_at: Option<u64>,
}

/// A tool result in the rollout of a running Codex pane. After an approval
/// or a question, it means that the user answered.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CodexToolOutput {
    session_id: String,
    at: u64,
}

/// The read position of the refusal scan in one Claude transcript.
#[derive(Debug, Default)]
struct ClaudeLimitCursor {
    offset: u64,
    initialized: bool,
}

/// A new usage limit refusal in the transcript of a tracked Claude pane.
#[derive(Debug, Clone, PartialEq, Eq)]
struct UsageLimitHit {
    session_id: String,
    cli_session_id: String,
    path: PathBuf,
    refusal: claude_limit::LimitRefusal,
}

/// A new usage limit refusal in the rollout of a tracked Codex pane.
#[derive(Debug, Clone)]
struct CodexUsageLimitHit {
    session_id: String,
    cli_session_id: String,
    rollout: Arc<codex_limit::BoundRollout>,
    refusal: codex_limit::CodexRefusal,
}

/// The payload of `terminal-usage-limit`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalUsageLimit {
    /// The CLI of the pane: `claude` or `codex`.
    pub agent_kind: AgentKind,
    pub session_id: String,
    pub cli_session_id: String,
    /// The wallet account of the pane launch. `system` is System default.
    pub account_id: Option<String>,
    pub window: claude_limit::LimitWindow,
    /// Unix milliseconds. `None` when the CLI did not report a reset.
    pub resets_at: Option<u64>,
    /// Unix milliseconds of the refusal record.
    pub refused_at: Option<u64>,
    pub prompt_known: bool,
    pub tool_activity: bool,
    pub failed_response_had_no_tool_call: Option<bool>,
    /// Codex only: the refused turn has assistant output.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_output: Option<bool>,
    /// Claude: the refusal record uuid. Codex: the refused turn id.
    pub refusal_uuid: String,
    /// Codex only: the turn number of the pane status when Halv saw the
    /// refusal. A later turn of the pane answers it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_seq: Option<u64>,
    /// Codex only: the order of proof changes for this pane.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proof_revision: Option<u64>,
    /// Codex only: this event withdraws the proof of this refusal.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub proof_lost: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub restart_attempted: bool,
    /// A late partial answer vetoed the automatic stop. Allow one explicit resume.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub manual_resume_available: bool,
}

#[derive(Debug, Default)]
struct PollResult {
    adoptions: Vec<Adoption>,
    ambiguous_groups: Vec<AmbiguousGroup>,
    memory_sources: Vec<super::memories::MemorySource>,
    embedded_turn_updates: Vec<EmbeddedTurnUpdate>,
    codex_tool_outputs: Vec<CodexToolOutput>,
    usage_limits: Vec<UsageLimitHit>,
    codex_usage_limits: Vec<CodexUsageLimitHit>,
    codex_lost_limits: Vec<CodexUsageLimitHit>,
}

#[derive(Debug, Default)]
struct TranscriptRoots {
    claude_projects: Option<PathBuf>,
    codex_sessions: Option<PathBuf>,
}

impl TranscriptRoots {
    fn system() -> Self {
        Self {
            claude_projects: claude::transcript_projects_directory(),
            codex_sessions: codex::sessions_root(),
        }
    }
}

#[derive(Debug, Default)]
struct TranscriptWatcherState {
    previous_modified: HashMap<PathBuf, SystemTime>,
    initialized_groups: HashSet<GroupKey>,
    codex_cursors: HashMap<PathBuf, CodexTranscriptCursor>,
    codex_paths_by_cli_session_id: HashMap<(GroupKey, String), PathBuf>,
    tracked_session_ids: HashSet<String>,
    /// The Claude transcript folder name of each tracked working directory.
    /// Why: the name needs the real path of the directory. A directory on a
    /// network mount that does not answer can block that read, so the
    /// watcher reads it once and not on each discovery.
    claude_folder_names: HashMap<PathBuf, String>,
    /// The refusal scan position of each tracked Claude transcript.
    claude_limit_cursors: HashMap<PathBuf, ClaudeLimitCursor>,
    /// The CLI session id and the transcript of each tracked Claude pane.
    /// Discovery fills it. The fast poll reads only these paths.
    claude_limit_paths: HashMap<String, (String, PathBuf)>,
    /// `session id` + `refusal uuid` of each reported Claude refusal.
    reported_refusals: HashSet<String>,
    /// The current proof of each Codex notice. Only changes reach the UI.
    codex_visible_proofs: HashMap<String, CodexUsageLimitHit>,
    /// One lookup per explicit launch, including an unsuccessful lookup.
    codex_resume_rollouts: HashMap<String, Option<Arc<codex_limit::BoundRollout>>>,
}

fn has_single_codex_owner(sessions: &[TrackedSession], cli_session_id: &str) -> bool {
    sessions
        .iter()
        .filter(|session| {
            session.group.kind == TranscriptKind::Codex
                && session.cli_session_id.as_deref() == Some(cli_session_id)
        })
        .take(2)
        .count()
        == 1
}

impl TranscriptWatcherState {
    fn tracked_session_membership_changed(&mut self, sessions: &[TrackedSession]) -> bool {
        let next = sessions
            .iter()
            .map(|session| session.id.clone())
            .collect::<HashSet<_>>();
        if next == self.tracked_session_ids {
            return false;
        }
        self.tracked_session_ids = next;
        true
    }

    fn poll<F>(
        &mut self,
        sessions: &[TrackedSession],
        roots: &TranscriptRoots,
        today: NaiveDate,
        read_times: &F,
    ) -> PollResult
    where
        F: Fn(&Path) -> Option<TranscriptTimes>,
    {
        let used_ids = sessions
            .iter()
            .filter_map(|session| session.cli_session_id.as_deref())
            .filter(|session_id| !session_id.is_empty())
            .collect::<HashSet<_>>();
        let mut groups = HashMap::<GroupKey, Vec<&TrackedSession>>::new();
        for session in sessions {
            groups
                .entry(session.group.clone())
                .or_default()
                .push(session);
        }

        let claude_cwds = groups
            .keys()
            .filter(|group| group.kind == TranscriptKind::Claude)
            .map(|group| group.cwd.clone())
            .collect::<HashSet<_>>();
        let mut result = PollResult::default();
        let mut next_modified = HashMap::new();
        let mut next_initialized = HashSet::new();
        let mut active_codex_paths = HashSet::new();
        let mut active_codex_ids = HashSet::new();
        let mut active_claude_paths = HashSet::new();

        for (group, group_sessions) in groups {
            let Some(started_at) = group_sessions
                .iter()
                .map(|session| session.started_at)
                .min()
            else {
                continue;
            };
            let claude_folder = (group.kind == TranscriptKind::Claude
                && roots.claude_projects.is_some())
            .then(|| self.claude_folder_name(&group.cwd));
            let Some(transcripts) = scan_group(
                &group,
                roots,
                claude_folder.as_deref(),
                today,
                started_at,
                read_times,
            ) else {
                continue;
            };
            let was_initialized = self.initialized_groups.contains(&group);
            next_initialized.insert(group.clone());
            for transcript in &transcripts {
                next_modified.insert(transcript.path.clone(), transcript.times.modified_at);
            }
            let memory_kind = match group.kind {
                TranscriptKind::Codex => Some(AgentKind::Codex),
                TranscriptKind::Claude => Some(AgentKind::Claude),
                TranscriptKind::Gemini => None,
            };
            if let Some(memory_kind) = memory_kind {
                for session in &group_sessions {
                    if let Some(transcript) = session
                        .cli_session_id
                        .as_ref()
                        .and_then(|id| transcripts.iter().find(|transcript| &transcript.id == id))
                    {
                        result.memory_sources.push(super::memories::MemorySource {
                            session_id: session.id.clone(),
                            kind: memory_kind,
                            path: transcript.path.clone(),
                        });
                    }
                }
            }
            let mut adopted = None;
            if was_initialized || group.kind == TranscriptKind::Gemini {
                let silent_sessions = group_sessions
                    .iter()
                    .copied()
                    .filter(|session| {
                        let Some(current_id) = session.cli_session_id.as_deref() else {
                            return group.kind == TranscriptKind::Gemini;
                        };
                        let current = transcripts
                            .iter()
                            .find(|transcript| transcript.id == current_id);
                        match current {
                            Some(transcript) => self
                                .previous_modified
                                .get(&transcript.path)
                                .is_some_and(|previous| transcript.times.modified_at <= *previous),
                            // An old Codex rollout can fall outside the two-day scan.
                            // Its unchanged identifier still marks this session as silent.
                            None => true,
                        }
                    })
                    .collect::<Vec<_>>();

                let candidate_sessions = if silent_sessions.len() == 1 {
                    silent_sessions.clone()
                } else {
                    group_sessions.clone()
                };
                let candidates = transcripts
                    .iter()
                    .filter(|transcript| !used_ids.contains(transcript.id.as_str()))
                    .filter(|transcript| {
                        self.previous_modified
                            .get(&transcript.path)
                            .is_none_or(|previous| transcript.times.modified_at > *previous)
                    })
                    .filter(|transcript| {
                        candidate_sessions.iter().any(|session| {
                            if group.kind == TranscriptKind::Gemini {
                                transcript.times.created_at >= session.started_at
                            } else {
                                transcript.times.created_at > session.started_at
                            }
                        })
                    })
                    .collect::<Vec<_>>();

                if candidates.len() == 1 && silent_sessions.len() == 1 {
                    adopted = Some(Adoption {
                        session_id: silent_sessions[0].id.clone(),
                        cli_session_id: candidates[0].id.clone(),
                    });
                    result
                        .adoptions
                        .push(adopted.as_ref().expect("adoption was set").clone());
                } else if !candidates.is_empty() {
                    result.ambiguous_groups.push(AmbiguousGroup {
                        candidate_count: candidates.len(),
                        silent_session_count: silent_sessions.len(),
                    });
                }
            }

            if group.kind == TranscriptKind::Claude {
                for session in &group_sessions {
                    let adopted_id = adopted
                        .as_ref()
                        .filter(|adoption| adoption.session_id == session.id)
                        .map(|adoption| adoption.cli_session_id.as_str());
                    let Some(cli_session_id) = adopted_id.or(session.cli_session_id.as_deref())
                    else {
                        continue;
                    };
                    let Some(transcript) = transcripts
                        .iter()
                        .find(|transcript| transcript.id == cli_session_id)
                    else {
                        continue;
                    };
                    active_claude_paths.insert(transcript.path.clone());
                    self.claude_limit_paths.insert(
                        session.id.clone(),
                        (cli_session_id.to_string(), transcript.path.clone()),
                    );
                    self.scan_claude_limits(session, cli_session_id, &transcript.path, &mut result);
                }
            }
            if group.kind != TranscriptKind::Codex {
                continue;
            }
            for session in group_sessions {
                let adopted_id = adopted
                    .as_ref()
                    .filter(|adoption| adoption.session_id == session.id)
                    .map(|adoption| adoption.cli_session_id.as_str());
                let Some(cli_session_id) = adopted_id.or(session.cli_session_id.as_deref()) else {
                    continue;
                };
                let Some(transcript) = transcripts
                    .iter()
                    .find(|transcript| transcript.id == cli_session_id)
                else {
                    continue;
                };
                active_codex_paths.insert(transcript.path.clone());
                active_codex_ids.insert((session.group.clone(), cli_session_id.to_string()));
                self.codex_paths_by_cli_session_id.insert(
                    (session.group.clone(), cli_session_id.to_string()),
                    transcript.path.clone(),
                );
                let Some((was_cursor_initialized, events)) = read_codex_turn_events(
                    &transcript.path,
                    self.codex_cursors
                        .entry(transcript.path.clone())
                        .or_default(),
                ) else {
                    continue;
                };
                let current_process_transcript =
                    adopted_id.is_some() || transcript.times.created_at >= session.started_at;
                push_tool_output(
                    &mut result,
                    &self.codex_cursors,
                    &transcript.path,
                    &session.id,
                    was_cursor_initialized,
                );
                let first_read_at = first_read_turn_at(
                    &self.codex_cursors,
                    &transcript.path,
                    was_cursor_initialized,
                );
                let events = if was_cursor_initialized {
                    events
                } else {
                    initial_codex_turn_events(events, current_process_transcript)
                };
                result
                    .embedded_turn_updates
                    .extend(events.into_iter().map(|event| EmbeddedTurnUpdate {
                        session_id: session.id.clone(),
                        cli_session_id: cli_session_id.to_string(),
                        event,
                        first_read_at,
                    }));
            }
        }

        self.previous_modified = next_modified;
        self.claude_folder_names
            .retain(|cwd, _| claude_cwds.contains(cwd));
        self.initialized_groups = next_initialized;
        self.codex_cursors
            .retain(|path, _| active_codex_paths.contains(path));
        self.codex_paths_by_cli_session_id
            .retain(|cli_session_id, _| active_codex_ids.contains(cli_session_id));
        self.claude_limit_cursors
            .retain(|path, _| active_claude_paths.contains(path));
        let tracked = sessions
            .iter()
            .map(|session| session.id.as_str())
            .collect::<HashSet<_>>();
        self.claude_limit_paths
            .retain(|session_id, _| tracked.contains(session_id.as_str()));
        self.codex_resume_rollouts
            .retain(|session_id, _| tracked.contains(session_id.as_str()));
        self.codex_visible_proofs
            .retain(|session_id, _| tracked.contains(session_id.as_str()));
        self.collect_codex_refusals(sessions, &mut result);
        self.reported_refusals.retain(|key| {
            key.split_once('\n')
                .is_some_and(|(session_id, _)| tracked.contains(session_id))
        });
        result
    }

    /// Reads the new records of a Claude transcript and keeps the usage limit
    /// refusals of the current pane process. A refusal from before the
    /// process started is history: a resumed transcript holds the refusal
    /// that the restart answered.
    fn scan_claude_limits(
        &mut self,
        session: &TrackedSession,
        cli_session_id: &str,
        path: &Path,
        result: &mut PollResult,
    ) {
        let cursor = self
            .claude_limit_cursors
            .entry(path.to_path_buf())
            .or_default();
        let Some((was_initialized, refusals)) = read_claude_refusals(path, cursor) else {
            return;
        };
        let started_at = session
            .started_at
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        for refusal in refusals {
            let current = match refusal.at {
                Some(at) => at >= started_at,
                None => was_initialized,
            };
            if !current {
                continue;
            }
            if !self
                .reported_refusals
                .insert(format!("{}\n{}", session.id, refusal.uuid))
            {
                continue;
            }
            result.usage_limits.push(UsageLimitHit {
                session_id: session.id.clone(),
                cli_session_id: cli_session_id.to_string(),
                path: path.to_path_buf(),
                refusal,
            });
        }
    }

    /// Only an explicit resume can supply a source. Keep this scan separate
    /// from the heuristic status watcher, which does not prove ownership.
    fn collect_codex_refusals(&mut self, sessions: &[TrackedSession], result: &mut PollResult) {
        for session in sessions {
            match self.codex_refusal(session, sessions) {
                Some(hit) => {
                    let refresh = hit.rollout.take_notice_refresh();
                    if !refresh
                        && self
                            .codex_visible_proofs
                            .get(&session.id)
                            .is_some_and(|previous| {
                                previous.cli_session_id == hit.cli_session_id
                                    && previous.refusal == hit.refusal
                            })
                    {
                        continue;
                    }
                    self.codex_visible_proofs
                        .insert(session.id.clone(), hit.clone());
                    result.codex_usage_limits.push(hit);
                }
                None => {
                    if let Some(hit) = self.codex_visible_proofs.remove(&session.id) {
                        result.codex_lost_limits.push(hit);
                    }
                }
            }
        }
    }

    fn codex_refusal(
        &mut self,
        session: &TrackedSession,
        sessions: &[TrackedSession],
    ) -> Option<CodexUsageLimitHit> {
        let root = session.codex_limit_root.as_ref()?;
        let cli_session_id = session.cli_session_id.as_ref()?;
        if !has_single_codex_owner(sessions, cli_session_id) {
            return None;
        }
        let rollout = self
            .codex_resume_rollouts
            .entry(session.id.clone())
            .or_insert_with(|| {
                codex_limit::BoundRollout::resolve(root, cli_session_id, &session.group.cwd)
                    .map(Arc::new)
            })
            .as_ref()?;
        if rollout.thread_id() != cli_session_id {
            return None;
        }
        let refusal = rollout.current_refusal()?;
        let started_at = session
            .started_at
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_millis();
        (u128::from(refusal.started_at) >= started_at).then(|| CodexUsageLimitHit {
            session_id: session.id.clone(),
            cli_session_id: cli_session_id.clone(),
            rollout: Arc::clone(rollout),
            refusal,
        })
    }

    /// The Claude transcript folder name of `cwd`. The cache keeps only a
    /// name from the real path, so a directory that is missing now gets
    /// the name of its real path when it is back.
    fn claude_folder_name(&mut self, cwd: &Path) -> String {
        if let Some(name) = self.claude_folder_names.get(cwd) {
            return name.clone();
        }
        let folder = super::claude_projects::project_folder(cwd);
        if folder.resolved() {
            self.claude_folder_names
                .insert(cwd.to_path_buf(), folder.name().to_string());
        }
        folder.name().to_string()
    }

    fn poll_cached_codex_activity(&mut self, sessions: &[TrackedSession]) -> PollResult {
        let mut result = PollResult::default();
        let mut active_codex_paths = HashSet::new();
        let mut active_codex_ids = HashSet::new();

        for session in sessions
            .iter()
            .filter(|session| session.group.kind == TranscriptKind::Codex)
        {
            let Some(cli_session_id) = session.cli_session_id.as_deref() else {
                continue;
            };
            let Some(path) = self
                .codex_paths_by_cli_session_id
                .get(&(session.group.clone(), cli_session_id.to_string()))
                .cloned()
            else {
                continue;
            };
            active_codex_paths.insert(path.clone());
            active_codex_ids.insert((session.group.clone(), cli_session_id.to_string()));
            let Some((was_cursor_initialized, events)) =
                read_codex_turn_events(&path, self.codex_cursors.entry(path.clone()).or_default())
            else {
                continue;
            };
            push_tool_output(
                &mut result,
                &self.codex_cursors,
                &path,
                &session.id,
                was_cursor_initialized,
            );
            let first_read_at =
                first_read_turn_at(&self.codex_cursors, &path, was_cursor_initialized);
            let events = if was_cursor_initialized {
                events
            } else {
                initial_codex_turn_events(events, false)
            };
            result
                .embedded_turn_updates
                .extend(events.into_iter().map(|event| EmbeddedTurnUpdate {
                    session_id: session.id.clone(),
                    cli_session_id: cli_session_id.to_string(),
                    event,
                    first_read_at,
                }));
        }

        self.codex_cursors
            .retain(|path, _| active_codex_paths.contains(path));
        self.codex_paths_by_cli_session_id
            .retain(|cli_session_id, _| active_codex_ids.contains(cli_session_id));

        for session in sessions
            .iter()
            .filter(|session| session.group.kind == TranscriptKind::Claude)
        {
            let Some((cli_session_id, path)) = self.claude_limit_paths.get(&session.id).cloned()
            else {
                continue;
            };
            if session.cli_session_id.as_deref() != Some(cli_session_id.as_str()) {
                continue;
            }
            self.scan_claude_limits(session, &cli_session_id, &path, &mut result);
        }
        self.collect_codex_refusals(sessions, &mut result);
        result
    }
}

pub(crate) fn spawn_transcript_watcher(app: AppHandle, manager: AgentSessionManager) {
    let state = Arc::new(Mutex::new(TranscriptWatcherState::default()));
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(ACTIVE_CODEX_POLL_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_discovery = None;
        let mut last_poll: Option<Instant> = None;
        loop {
            interval.tick().await;
            let now = Instant::now();
            let due = last_poll
                .is_none_or(|last| now.saturating_duration_since(last) >= TRANSCRIPT_POLL_INTERVAL)
                || crate::agent_status::codex_active(&app);
            if !due {
                continue;
            }
            last_poll = Some(now);
            let discover = last_discovery.is_none_or(|last| {
                now.saturating_duration_since(last) >= TRANSCRIPT_DISCOVERY_INTERVAL
            });
            if discover {
                last_discovery = Some(now);
            }
            let app = app.clone();
            let manager = manager.clone();
            let state = state.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                poll_transcripts(&app, &manager, &state, discover)
            })
            .await;
        }
    });
}

fn poll_transcripts(
    app: &AppHandle,
    manager: &AgentSessionManager,
    state: &Mutex<TranscriptWatcherState>,
    discover: bool,
) {
    let sessions = tracked_sessions(manager);
    // Stamp before reading transcripts, not after a concurrent input could
    // have been accepted during the scan.
    let inputs = app
        .try_state::<crate::terminal::TerminalManager>()
        .map(|terminals| {
            sessions
                .iter()
                .filter(|session| session.group.kind == TranscriptKind::Claude)
                .filter_map(|session| {
                    terminals
                        .input_stamp(&session.id)
                        .map(|stamp| (session.id.clone(), stamp))
                })
                .collect::<HashMap<_, _>>()
        });
    let result = {
        let Ok(mut state) = state.lock() else {
            return;
        };
        let membership_changed = state.tracked_session_membership_changed(&sessions);
        let discover = discover || membership_changed;
        if discover {
            state.poll(
                &sessions,
                &TranscriptRoots::system(),
                chrono::Local::now().date_naive(),
                &filesystem_times,
            )
        } else {
            state.poll_cached_codex_activity(&sessions)
        }
    };
    for ambiguity in result.ambiguous_groups {
        eprintln!(
            "[debug] transcript watcher declined an ambiguous group: {} candidates, {} silent sessions",
            ambiguity.candidate_count, ambiguity.silent_session_count
        );
    }
    for adoption in result.adoptions {
        adopt_cli_session_id(app, manager, &adoption);
    }
    for source in result.memory_sources {
        super::memories::schedule(app, source);
    }
    for update in result.embedded_turn_updates {
        emit_embedded_turn_update(app, manager, &update);
    }
    for output in result.codex_tool_outputs {
        crate::agent_status::note_rollout_activity(app, &output.session_id, output.at);
    }
    for hit in result.usage_limits {
        let input = inputs
            .as_ref()
            .and_then(|inputs| inputs.get(&hit.session_id))
            .copied();
        emit_usage_limit(app, manager, &hit, input);
    }
    for hit in result.codex_lost_limits {
        emit_codex_proof_loss(app, manager, &hit);
    }
    for hit in result.codex_usage_limits {
        if !emit_codex_usage_limit(app, manager, &hit) {
            // A concurrent append can hide the proof between read and emit.
            emit_codex_proof_loss(app, manager, &hit);
            if let Ok(mut state) = state.lock() {
                state.codex_visible_proofs.remove(&hit.session_id);
            }
        }
    }
}

/// Reports a usage limit refusal of a running Claude subscription pane.
/// The chain before the refusal comes from the end of the transcript only.
fn emit_usage_limit(
    app: &AppHandle,
    manager: &AgentSessionManager,
    hit: &UsageLimitHit,
    input: Option<crate::terminal::TerminalInputStamp>,
) {
    let Ok(managed) = manager.get(&hit.session_id) else {
        return;
    };
    let account_id = {
        let Ok(record) = managed.record.lock() else {
            return;
        };
        if record.status != "running"
            || record.mode != SessionMode::TerminalEmbedded
            || record.agent_kind != AgentKind::Claude
            || record.lane_kind != SessionLaneKind::ClaudeSubscription
            || record.cli_session_id.as_deref() != Some(hit.cli_session_id.as_str())
        {
            return;
        }
        record.account_id.clone()
    };
    let Some(payload) = usage_limit_payload(hit, account_id) else {
        return;
    };
    let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or_default();
    if let Ok(mut limits) = manager.terminal_account_limits.lock() {
        limits.retain(|_, expiry| *expiry > now);
        if let Some(resets_at) = payload.resets_at.filter(|resets_at| *resets_at > now) {
            let blocked = limits
                .entry(payload.account_id.as_deref().unwrap_or("system").to_owned())
                .or_default();
            *blocked = (*blocked).max(resets_at);
        }
    }
    if let Ok(mut observed) = managed.terminal_limit.lock() {
        *observed = Some(super::ObservedTerminalLimit {
            event: payload.clone(),
            input: input.filter(|stamp| {
                payload
                    .refused_at
                    .is_some_and(|at| stamp.predates_refusal(at))
            }),
            turn: super::limit_turn_status(app, &hit.session_id).map(|entry| entry.turn_seq),
            rollout: None,
        });
    }
    if let Err(error) = app.emit(TERMINAL_USAGE_LIMIT_EVENT, &payload) {
        eprintln!("transcript watcher could not report a usage limit: {error}");
    }
}

/// The wallet account of a running Codex terminal pane whose rollout is
/// `cli_session_id`. It is the account of the pane launch, never the active
/// account of the wallet. `None` when the pane cannot own this refusal.
pub(super) fn codex_limit_account(
    record: &super::AgentSession,
    cli_session_id: &str,
) -> Option<Option<String>> {
    (record.status == "running"
        && record.mode == SessionMode::TerminalEmbedded
        && record.agent_kind == AgentKind::Codex
        && record.lane_kind == SessionLaneKind::CodexChatGpt
        && record.cli_session_id.as_deref() == Some(cli_session_id))
    .then(|| record.account_id.clone())
}

/// Withdraws the previous proof for this pane and rollout. Keep the
/// refusal identity so a recovery can reuse its original status turn.
fn emit_codex_proof_loss(app: &AppHandle, manager: &AgentSessionManager, hit: &CodexUsageLimitHit) {
    let Ok(managed) = manager.get(&hit.session_id) else {
        return;
    };
    let Ok(mut observed) = managed.terminal_limit.lock() else {
        return;
    };
    let Some(previous) = observed.as_mut() else {
        return;
    };
    if previous.event.agent_kind != AgentKind::Codex
        || previous.event.cli_session_id != hit.cli_session_id
        || !previous
            .rollout
            .as_ref()
            .is_some_and(|rollout| Arc::ptr_eq(rollout, &hit.rollout))
    {
        return;
    }
    let payload = withdraw_codex_limit(previous);
    drop(observed);
    emit_codex_limit_update(app, &payload);
}

pub(super) fn withdraw_codex_limit(
    previous: &mut super::ObservedTerminalLimit,
) -> TerminalUsageLimit {
    if !previous.event.proof_lost {
        previous.event.proof_lost = true;
        previous.event.proof_revision = next_codex_proof_revision(Some(previous));
    }
    previous.event.clone()
}

fn next_codex_proof_revision(previous: Option<&super::ObservedTerminalLimit>) -> Option<u64> {
    Some(
        previous
            .and_then(|limit| limit.event.proof_revision)
            .unwrap_or(0)
            + 1,
    )
}

fn emit_codex_limit_update(app: &AppHandle, payload: &TerminalUsageLimit) {
    if let Err(error) = app.emit(TERMINAL_USAGE_LIMIT_EVENT, payload) {
        eprintln!("transcript watcher could not report a usage limit: {error}");
    }
}

/// Reports a usage limit refusal of a running Codex ChatGPT pane. The
/// report only shows a notice: Halv does not stop, resume, or type in the
/// pane, and it does not mark any account as limited.
fn emit_codex_usage_limit(
    app: &AppHandle,
    manager: &AgentSessionManager,
    hit: &CodexUsageLimitHit,
) -> bool {
    let Ok(managed) = manager.get(&hit.session_id) else {
        return false;
    };
    let account_id = {
        let Ok(record) = managed.record.lock() else {
            return false;
        };
        if !managed
            .codex_limit_resume
            .get()
            .is_some_and(|(id, _)| id == &hit.cli_session_id)
        {
            return false;
        }
        let Some(account_id) = codex_limit_account(&record, &hit.cli_session_id) else {
            return false;
        };
        account_id
    };
    let turn = super::limit_turn_status(app, &hit.session_id).map(|entry| entry.turn_seq);
    let mut payload = codex_usage_limit_payload(
        &hit.session_id,
        &hit.cli_session_id,
        &hit.refusal,
        account_id,
        turn,
    );
    let Ok(mut observed) = managed.terminal_limit.lock() else {
        return false;
    };
    if hit.rollout.current_refusal().as_ref() != Some(&hit.refusal) {
        return false;
    }
    payload.proof_revision = next_codex_proof_revision(observed.as_ref());
    if let Some(previous) = observed.as_ref().filter(|previous| {
        previous.event.agent_kind == AgentKind::Codex
            && previous.event.cli_session_id == payload.cli_session_id
            && previous.event.account_id == payload.account_id
            && previous.event.refusal_uuid == payload.refusal_uuid
            && previous.event.refused_at == payload.refused_at
    }) {
        payload.turn_seq = previous.event.turn_seq;
    }
    *observed = Some(super::ObservedTerminalLimit {
        event: payload.clone(),
        // No input stamp: a limit continuation can never use this refusal.
        input: None,
        turn: payload.turn_seq,
        rollout: Some(Arc::clone(&hit.rollout)),
    });
    drop(observed);
    emit_codex_limit_update(app, &payload);
    true
}

fn codex_usage_limit_payload(
    session_id: &str,
    cli_session_id: &str,
    refusal: &codex_limit::CodexRefusal,
    account_id: Option<String>,
    turn_seq: Option<u64>,
) -> TerminalUsageLimit {
    TerminalUsageLimit {
        agent_kind: AgentKind::Codex,
        session_id: session_id.to_owned(),
        cli_session_id: cli_session_id.to_owned(),
        account_id,
        window: refusal.window,
        resets_at: refusal.resets_at,
        refused_at: Some(refusal.at),
        prompt_known: refusal.prompt_known,
        tool_activity: refusal.tool_activity,
        failed_response_had_no_tool_call: None,
        partial_output: Some(refusal.partial_output),
        refusal_uuid: refusal.turn_id.clone(),
        turn_seq,
        proof_revision: None,
        proof_lost: false,
        restart_attempted: false,
        manual_resume_available: false,
    }
}

fn usage_limit_payload(
    hit: &UsageLimitHit,
    account_id: Option<String>,
) -> Option<TerminalUsageLimit> {
    let rows = claude_limit::read_tail_rows(&hit.path, claude_limit::TRANSCRIPT_TAIL_BYTES).ok()?;
    let chain = claude_limit::refusal_chain(&rows, &hit.refusal);
    Some(TerminalUsageLimit {
        agent_kind: AgentKind::Claude,
        session_id: hit.session_id.clone(),
        cli_session_id: hit.cli_session_id.clone(),
        account_id,
        window: hit.refusal.window,
        resets_at: Some(hit.refusal.resets_at),
        refused_at: hit.refusal.at,
        prompt_known: chain.prompt_known,
        tool_activity: chain.tool_activity,
        failed_response_had_no_tool_call: hit.refusal.failed_response_had_no_tool_call,
        partial_output: Some(chain.partial_output),
        refusal_uuid: hit.refusal.uuid.clone(),
        turn_seq: None,
        proof_revision: None,
        proof_lost: false,
        restart_attempted: false,
        manual_resume_available: false,
    })
}

/// Reads the new complete records of a Claude transcript and returns its
/// usage limit refusals. The first read starts at most
/// `TRANSCRIPT_TAIL_BYTES` before the end. The flag tells if the cursor
/// read this transcript before.
fn read_claude_refusals(
    path: &Path,
    cursor: &mut ClaudeLimitCursor,
) -> Option<(bool, Vec<claude_limit::LimitRefusal>)> {
    let (mut file, file_len) = claude::open_transcript(path).ok()?;
    if file_len < cursor.offset || file_len - cursor.offset > claude_limit::TRANSCRIPT_TAIL_BYTES {
        cursor.offset = 0;
        cursor.initialized = false;
    }
    let was_initialized = cursor.initialized;
    let mut skip_partial = false;
    if !was_initialized {
        cursor.offset = file_len.saturating_sub(claude_limit::TRANSCRIPT_TAIL_BYTES);
        skip_partial = cursor.offset > 0;
    }
    file.seek(SeekFrom::Start(cursor.offset)).ok()?;
    let mut reader = BufReader::new(file.take(claude_limit::TRANSCRIPT_TAIL_BYTES));
    let mut refusals = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        let Ok(bytes_read) = reader.read_line(&mut line) else {
            break;
        };
        if bytes_read == 0 || !line.ends_with('\n') {
            break;
        }
        cursor.offset = cursor.offset.saturating_add(bytes_read as u64);
        if skip_partial {
            skip_partial = false;
            continue;
        }
        if !line.contains(claude_limit::REFUSAL_MARKER) {
            continue;
        }
        if let Some(refusal) = serde_json::from_str::<Value>(&line)
            .ok()
            .as_ref()
            .and_then(claude_limit::parse_refusal)
        {
            refusals.push(refusal);
        }
    }
    cursor.initialized = true;
    Some((was_initialized, refusals))
}

/// The rollout time of the last turn event of a first read, if any.
fn first_read_turn_at(
    cursors: &HashMap<PathBuf, CodexTranscriptCursor>,
    path: &Path,
    was_cursor_initialized: bool,
) -> Option<u64> {
    if was_cursor_initialized {
        return None;
    }
    cursors.get(path).and_then(|cursor| cursor.turn_event_at)
}

/// Reports the last tool result of a live read. The first read of a
/// rollout is history.
fn push_tool_output(
    result: &mut PollResult,
    cursors: &HashMap<PathBuf, CodexTranscriptCursor>,
    path: &Path,
    session_id: &str,
    was_cursor_initialized: bool,
) {
    let Some(at) = cursors
        .get(path)
        .and_then(|cursor| cursor.tool_output_at)
        .filter(|_| was_cursor_initialized)
    else {
        return;
    };
    result.codex_tool_outputs.push(CodexToolOutput {
        session_id: session_id.to_string(),
        at,
    });
}

pub(super) fn recent_memory_sources(
    app: &AppHandle,
) -> Result<Vec<super::memories::MemorySource>, String> {
    let storage = app.state::<Storage>();
    let rows = storage
        .recent_memory_agent_sessions()
        .map_err(|e| e.to_string())?;
    let mut sessions = Vec::new();
    for row in rows {
        let kind = match row.kind.as_str() {
            "codex" => TranscriptKind::Codex,
            "claude" => TranscriptKind::Claude,
            _ => continue,
        };
        let Ok(started_at) = chrono::DateTime::parse_from_rfc3339(&row.created_at) else {
            continue;
        };
        sessions.push(TrackedSession {
            id: row.id,
            group: GroupKey {
                kind,
                cwd: PathBuf::from(row.cwd),
                codex_sessions: None,
            },
            cli_session_id: Some(row.cli_session_id),
            started_at: started_at.with_timezone(&chrono::Utc).into(),
            codex_limit_root: None,
        });
    }
    let mut state = TranscriptWatcherState::default();
    let mut sources = state
        .poll(
            &sessions,
            &TranscriptRoots::system(),
            chrono::Local::now().date_naive(),
            &filesystem_times,
        )
        .memory_sources;
    sources.sort_by_key(|source| {
        sessions
            .iter()
            .position(|session| session.id == source.session_id)
            .unwrap_or(usize::MAX)
    });
    sources.truncate(8);
    Ok(sources)
}

fn tracked_sessions(manager: &AgentSessionManager) -> Vec<TrackedSession> {
    let system_root = codex::sessions_root().and_then(|root| root.canonicalize().ok());
    let Ok(sessions) = manager.sessions.lock() else {
        return Vec::new();
    };
    sessions
        .values()
        .filter_map(|managed| {
            let record = managed.record.lock().ok()?;
            if record.status != "running"
                || record.mode != SessionMode::TerminalEmbedded
                || record.cwd.trim().is_empty()
            {
                return None;
            }
            let kind = TranscriptKind::from_agent_kind(record.agent_kind)?;
            let started_at = chrono::DateTime::parse_from_rfc3339(&record.created_at).ok()?;
            let started_at: SystemTime = started_at.with_timezone(&chrono::Utc).into();
            Some(TrackedSession {
                id: record.id.clone(),
                group: GroupKey {
                    kind,
                    cwd: PathBuf::from(&record.cwd),
                    codex_sessions: managed
                        .codex_launch_home
                        .as_ref()
                        .map(|home| {
                            let root = home.join("sessions");
                            root.canonicalize().unwrap_or(root)
                        })
                        .filter(|root| system_root.as_ref() != Some(root)),
                },
                cli_session_id: record.cli_session_id.clone(),
                started_at,
                codex_limit_root: managed
                    .codex_limit_resume
                    .get()
                    .filter(|(id, _)| codex_limit_account(&record, id).is_some())
                    .map(|(_, root)| root.clone()),
            })
        })
        .collect()
}

fn adopt_cli_session_id(app: &AppHandle, manager: &AgentSessionManager, adoption: &Adoption) {
    let claimed = {
        let Ok(sessions) = manager.sessions.lock() else {
            return;
        };
        let candidate_is_used = sessions.values().any(|managed| {
            let Ok(record) = managed.record.lock() else {
                return false;
            };
            record.status == "running"
                && record.mode == SessionMode::TerminalEmbedded
                && !record.cwd.trim().is_empty()
                && TranscriptKind::from_agent_kind(record.agent_kind).is_some()
                && record.cli_session_id.as_deref() == Some(adoption.cli_session_id.as_str())
        });
        if candidate_is_used {
            return;
        }
        let Some(managed) = sessions.get(&adoption.session_id).cloned() else {
            return;
        };
        let can_adopt = managed.record.lock().is_ok_and(|record| {
            record.status == "running"
                && record.mode == SessionMode::TerminalEmbedded
                && !record.cwd.trim().is_empty()
                && TranscriptKind::from_agent_kind(record.agent_kind).is_some()
        });
        if !can_adopt {
            return;
        }
        managed.set_cli_session_id(&adoption.cli_session_id);
        managed
    };

    claimed.persist(app);
    let model = claimed.snapshot().model.unwrap_or_default();
    claimed.emit(
        app,
        AgentEvent::SessionInit {
            cli_session_id: adoption.cli_session_id.clone(),
            model,
        },
    );
}

fn emit_embedded_turn_update(
    app: &AppHandle,
    manager: &AgentSessionManager,
    update: &EmbeddedTurnUpdate,
) {
    let managed = {
        let Ok(sessions) = manager.sessions.lock() else {
            return;
        };
        let Some(managed) = sessions.get(&update.session_id).cloned() else {
            return;
        };
        let matches_current_process = managed.record.lock().is_ok_and(|record| {
            record.status == "running"
                && record.mode == SessionMode::TerminalEmbedded
                && record.agent_kind == AgentKind::Codex
                && record.cli_session_id.as_deref() == Some(update.cli_session_id.as_str())
        });
        if !matches_current_process {
            return;
        }
        managed
    };

    let event = match &update.event {
        CodexTurnEvent::Started { turn_id } => AgentEvent::EmbeddedTurnStarted {
            turn_id: turn_id.clone(),
        },
        CodexTurnEvent::Finished { turn_id, outcome } => AgentEvent::EmbeddedTurnFinished {
            turn_id: turn_id.clone(),
            outcome: *outcome,
        },
    };
    crate::agent_status::note_rollout_turn(
        app,
        &update.session_id,
        match &update.event {
            CodexTurnEvent::Started { .. } => crate::agent_status::RolloutTurn::Started,
            CodexTurnEvent::Finished { outcome, .. } => {
                crate::agent_status::RolloutTurn::Finished {
                    aborted: *outcome == EmbeddedTurnOutcome::Aborted,
                }
            }
        },
        update.first_read_at,
    );
    // This event describes work inside the still-running TUI process. Bypass
    // handle_event so persisted process status remains `running` until exit.
    managed.emit(app, event);
}

fn read_codex_turn_events(
    path: &Path,
    cursor: &mut CodexTranscriptCursor,
) -> Option<(bool, Vec<CodexTurnEvent>)> {
    let (mut file, file_len) = claude::open_transcript(path).ok()?;
    if file_len < cursor.offset {
        cursor.offset = 0;
        cursor.initialized = false;
    }
    file.seek(SeekFrom::Start(cursor.offset)).ok()?;
    let was_initialized = cursor.initialized;
    cursor.tool_output_at = None;
    cursor.turn_event_at = None;
    let mut reader = BufReader::new(file);
    let mut events = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        let bytes_read = reader.read_line(&mut line).ok()?;
        if bytes_read == 0 {
            break;
        }
        // Writers append one complete JSON object per line. Retain the cursor
        // before a partial tail so the next poll can parse it after completion.
        if !line.ends_with('\n') {
            cursor.initialized = true;
            return Some((was_initialized, events));
        }
        cursor.offset = cursor.offset.saturating_add(bytes_read as u64);
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let (event, tool_output_at, line_at) = parse_codex_value(&value);
        if let Some(event) = event {
            events.push(event);
            cursor.turn_event_at = line_at;
        }
        if tool_output_at.is_some() {
            cursor.tool_output_at = tool_output_at;
        }
    }
    cursor.initialized = true;
    Some((was_initialized, events))
}

#[cfg(test)]
fn parse_codex_turn_event(line: &str) -> Option<CodexTurnEvent> {
    parse_codex_line(line).0
}

/// The turn event of one rollout line, the time of a tool result, and the
/// time of the line.
#[cfg(test)]
fn parse_codex_line(line: &str) -> (Option<CodexTurnEvent>, Option<u64>, Option<u64>) {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return (None, None, None);
    };
    parse_codex_value(&value)
}

fn parse_codex_value(value: &Value) -> (Option<CodexTurnEvent>, Option<u64>, Option<u64>) {
    let at = codex_limit::record_at(value);
    let tool_output_at = at.filter(|_| codex_tool_output(value));
    (codex_turn_event(value), tool_output_at, at)
}

/// True for a tool result line, such as the output of a command that the
/// user approved.
fn codex_tool_output(value: &Value) -> bool {
    value.get("type").and_then(Value::as_str) == Some("response_item")
        && value
            .get("payload")
            .and_then(|payload| payload.get("type"))
            .and_then(Value::as_str)
            .is_some_and(|kind| kind.ends_with("_call_output"))
}

fn codex_turn_event(value: &Value) -> Option<CodexTurnEvent> {
    if value.get("type").and_then(Value::as_str) != Some("event_msg") {
        return None;
    }
    let payload = value.get("payload")?;
    let turn_id = payload
        .get("turn_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    match payload.get("type").and_then(Value::as_str)? {
        kind if codex_limit::is_turn_start(kind) => Some(CodexTurnEvent::Started { turn_id }),
        kind if codex_limit::is_turn_end(kind) => Some(CodexTurnEvent::Finished {
            turn_id,
            // Codex includes a terminal error when the turn fails. Only the
            // separate quota parser checks for a typed subscription refusal.
            outcome: if payload.get("error").is_some_and(|error| !error.is_null()) {
                EmbeddedTurnOutcome::Aborted
            } else {
                EmbeddedTurnOutcome::Completed
            },
        }),
        "turn_aborted" => Some(CodexTurnEvent::Finished {
            turn_id,
            outcome: EmbeddedTurnOutcome::Aborted,
        }),
        _ => None,
    }
}

fn initial_codex_turn_events(
    events: Vec<CodexTurnEvent>,
    current_process_transcript: bool,
) -> Vec<CodexTurnEvent> {
    let Some(last) = events.last() else {
        return Vec::new();
    };
    if matches!(last, CodexTurnEvent::Started { .. }) {
        return vec![last.clone()];
    }
    if !current_process_transcript {
        // A completed turn already present when HALV starts is history. Do not
        // turn it into a fresh unread response or onboarding completion.
        return Vec::new();
    }
    let CodexTurnEvent::Finished {
        turn_id: finished_turn_id,
        ..
    } = last
    else {
        return Vec::new();
    };
    let started = match finished_turn_id {
        Some(finished_turn_id) => events.iter().rev().skip(1).find(|event| {
            matches!(
                event,
                CodexTurnEvent::Started { turn_id: Some(turn_id) }
                    if turn_id == finished_turn_id
            )
        }),
        None => events
            .get(events.len().saturating_sub(2))
            .filter(|event| matches!(event, CodexTurnEvent::Started { .. })),
    };
    match started {
        Some(started) => vec![started.clone(), last.clone()],
        None => Vec::new(),
    }
}

/// `claude_folder` is the transcript folder name of a Claude group.
fn scan_group<F>(
    group: &GroupKey,
    roots: &TranscriptRoots,
    claude_folder: Option<&str>,
    today: NaiveDate,
    started_at: SystemTime,
    read_times: &F,
) -> Option<Vec<Transcript>>
where
    F: Fn(&Path) -> Option<TranscriptTimes>,
{
    match group.kind {
        TranscriptKind::Claude => scan_claude(roots, claude_folder?, read_times),
        TranscriptKind::Codex => scan_codex(group, roots, today, read_times),
        TranscriptKind::Gemini => scan_gemini(group, started_at),
    }
}

fn scan_gemini(group: &GroupKey, started_at: SystemTime) -> Option<Vec<Transcript>> {
    let discovery = super::adapter_for(AgentKind::Gemini)
        .discover_interactive_transcripts(InteractiveTranscriptQuery {
            cwd: &group.cwd,
            started_at,
        })
        .ok()?;
    match discovery {
        InteractiveTranscriptDiscovery::Found(transcripts) => Some(
            transcripts
                .into_iter()
                .map(|transcript| Transcript {
                    id: transcript.cli_session_id,
                    path: transcript.path,
                    times: TranscriptTimes {
                        created_at: transcript.started_at,
                        modified_at: transcript.modified_at,
                    },
                })
                .collect(),
        ),
        InteractiveTranscriptDiscovery::Unsupported(_) => None,
    }
}

fn scan_claude<F>(
    roots: &TranscriptRoots,
    folder_name: &str,
    read_times: &F,
) -> Option<Vec<Transcript>>
where
    F: Fn(&Path) -> Option<TranscriptTimes>,
{
    let projects_directory = roots.claude_projects.as_deref()?;
    let entries = fs::read_dir(projects_directory.join(folder_name)).ok()?;
    let mut transcripts = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        let Some(times) = read_times(&path) else {
            continue;
        };
        transcripts.push(Transcript {
            id: id.to_string(),
            path,
            times,
        });
    }
    Some(transcripts)
}

fn scan_codex<F>(
    group: &GroupKey,
    roots: &TranscriptRoots,
    today: NaiveDate,
    read_times: &F,
) -> Option<Vec<Transcript>>
where
    F: Fn(&Path) -> Option<TranscriptTimes>,
{
    let sessions_directory = group
        .codex_sessions
        .as_deref()
        .or(roots.codex_sessions.as_deref())?;
    let mut transcripts = Vec::new();
    for date in [Some(today), today.pred_opt()].into_iter().flatten() {
        let directory = sessions_directory.join(date.format("%Y/%m/%d").to_string());
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some((_, id)) = codex::rollout_created_at_and_session_id(&path) else {
                continue;
            };
            if !strict_rollout_matches_cwd(&path, &group.cwd) {
                continue;
            }
            let Some(times) = read_times(&path) else {
                continue;
            };
            transcripts.push(Transcript { id, path, times });
        }
    }
    Some(transcripts)
}

fn strict_rollout_matches_cwd(path: &Path, cwd: &Path) -> bool {
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let mut first_line = String::new();
    let Ok(bytes_read) = BufReader::new(file).read_line(&mut first_line) else {
        return false;
    };
    if bytes_read == 0 {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(&first_line) else {
        return false;
    };
    value
        .get("payload")
        .and_then(|payload| payload.get("cwd"))
        .and_then(Value::as_str)
        .is_some_and(|recorded| Path::new(recorded) == cwd)
}

fn filesystem_times(path: &Path) -> Option<TranscriptTimes> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    Some(TranscriptTimes {
        created_at: metadata.created().ok()?,
        modified_at: metadata.modified().ok()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write as _, time::UNIX_EPOCH};

    const TODAY: NaiveDate = match NaiveDate::from_ymd_opt(2026, 8, 22) {
        Some(date) => date,
        None => panic!("test date must be valid"),
    };

    struct TestDirectory {
        path: PathBuf,
    }

    impl TestDirectory {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "halv-transcript-watcher-{name}-{:032x}",
                rand::random::<u128>()
            ));
            fs::create_dir_all(&path).expect("test directory should be created");
            Self { path }
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[derive(Default)]
    struct TestTimes {
        values: HashMap<PathBuf, TranscriptTimes>,
    }

    impl TestTimes {
        fn set(&mut self, path: &Path, created_at: u64, modified_at: u64) {
            self.values.insert(
                path.to_path_buf(),
                TranscriptTimes {
                    created_at: at(created_at),
                    modified_at: at(modified_at),
                },
            );
        }

        fn read(&self, path: &Path) -> Option<TranscriptTimes> {
            self.values.get(path).copied()
        }
    }

    fn at(seconds: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(seconds)
    }

    fn roots(directory: &TestDirectory) -> TranscriptRoots {
        TranscriptRoots {
            claude_projects: Some(directory.path.join("claude/projects")),
            codex_sessions: Some(directory.path.join("codex/sessions")),
        }
    }

    fn claude_session(
        id: &str,
        cwd: &Path,
        cli_session_id: &str,
        started_at: u64,
    ) -> TrackedSession {
        TrackedSession {
            id: id.to_string(),
            group: GroupKey {
                kind: TranscriptKind::Claude,
                cwd: cwd.to_path_buf(),
                codex_sessions: None,
            },
            cli_session_id: Some(cli_session_id.to_string()),
            started_at: at(started_at),
            codex_limit_root: None,
        }
    }

    fn codex_session(
        id: &str,
        cwd: &Path,
        cli_session_id: &str,
        started_at: u64,
    ) -> TrackedSession {
        TrackedSession {
            id: id.to_string(),
            group: GroupKey {
                kind: TranscriptKind::Codex,
                cwd: cwd.to_path_buf(),
                codex_sessions: None,
            },
            cli_session_id: Some(cli_session_id.to_string()),
            started_at: at(started_at),
            codex_limit_root: None,
        }
    }

    fn codex_resume_session(
        roots: &TranscriptRoots,
        id: &str,
        cwd: &Path,
        cli_session_id: &str,
        started_at: u64,
    ) -> TrackedSession {
        let mut session = codex_session(id, cwd, cli_session_id, started_at);
        session.codex_limit_root = roots.codex_sessions.clone();
        session
    }

    fn gemini_session(
        id: &str,
        cwd: &Path,
        cli_session_id: Option<&str>,
        started_at: u64,
    ) -> TrackedSession {
        TrackedSession {
            id: id.to_string(),
            group: GroupKey {
                kind: TranscriptKind::Gemini,
                cwd: cwd.to_path_buf(),
                codex_sessions: None,
            },
            cli_session_id: cli_session_id.map(str::to_string),
            started_at: at(started_at),
            codex_limit_root: None,
        }
    }

    fn write_gemini_transcript(runtime: &Path, cwd: &Path, session_id: &str) -> PathBuf {
        let chats = runtime.join("tmp/workspace/chats");
        fs::create_dir_all(&chats).expect("Gemini chat directory should be created");
        let path = chats.join(format!("session-110-{}.jsonl", &session_id[..8]));
        let metadata = serde_json::json!({
            "sessionId": session_id,
            "projectHash": super::super::google::gemini_project_hash(cwd)
                .expect("cwd should be UTF-8"),
            "startTime": "1970-01-01T00:01:50Z",
            "lastUpdated": "1970-01-01T00:02:00Z",
        });
        fs::write(&path, format!("{metadata}\n")).expect("Gemini transcript should be written");
        path
    }

    fn write_claude_transcript(roots: &TranscriptRoots, cwd: &Path, session_id: &str) -> PathBuf {
        let projects = roots
            .claude_projects
            .as_deref()
            .expect("Claude projects directory should exist");
        let project = claude::transcript_project_directory_in(projects, cwd);
        fs::create_dir_all(&project).expect("Claude project directory should be created");
        let path = project.join(format!("{session_id}.jsonl"));
        fs::write(&path, b"{}\n").expect("Claude transcript should be written");
        path
    }

    fn write_codex_transcript(
        roots: &TranscriptRoots,
        cwd: &Path,
        session_id: &str,
        events: &str,
    ) -> PathBuf {
        let sessions = roots
            .codex_sessions
            .as_deref()
            .expect("Codex sessions directory should exist")
            .join(TODAY.format("%Y/%m/%d").to_string());
        fs::create_dir_all(&sessions).expect("Codex date directory should be created");
        let path = sessions.join(format!("rollout-2026-08-22T10-00-00-{session_id}.jsonl"));
        fs::write(
            &path,
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"{}\",\"id\":\"{session_id}\"}}}}\n{events}",
                cwd.display()
            ),
        )
        .expect("Codex transcript should be written");
        path
    }

    #[test]
    fn session_membership_change_requests_one_immediate_discovery() {
        let cwd = Path::new("/work/project");
        let first = codex_session("pane-1", cwd, "codex-1", 100);
        let second = codex_session("pane-2", cwd, "codex-2", 101);
        let mut watcher = TranscriptWatcherState::default();

        assert!(watcher.tracked_session_membership_changed(std::slice::from_ref(&first)));
        assert!(!watcher.tracked_session_membership_changed(std::slice::from_ref(&first)));
        assert!(watcher.tracked_session_membership_changed(&[first.clone(), second]));
        assert!(watcher.tracked_session_membership_changed(&[first]));
    }

    #[test]
    fn gemini_adopts_a_full_resume_id_for_an_id_less_pane_on_first_poll() {
        let directory = TestDirectory::new("gemini-id-less");
        let runtime = directory.path.join(".gemini");
        let cwd = Path::new("/work/project");
        let cli_session_id = "11111111-1111-4111-8111-111111111111";
        write_gemini_transcript(&runtime, cwd, cli_session_id);
        let session = gemini_session("pane-1", cwd, None, 100);
        let roots = roots(&directory);
        let mut watcher = TranscriptWatcherState::default();

        let result = super::super::google::with_test_gemini_runtime_directory(runtime, || {
            watcher.poll(&[session], &roots, TODAY, &filesystem_times)
        });

        assert_eq!(
            result.adoptions,
            [Adoption {
                session_id: "pane-1".to_string(),
                cli_session_id: cli_session_id.to_string(),
            }]
        );
        assert!(result.memory_sources.is_empty());
    }

    #[test]
    fn gemini_adopts_a_transcript_written_right_after_the_spawn() {
        let directory = TestDirectory::new("gemini-right-after-spawn");
        let runtime = directory.path.join(".gemini");
        let cwd = Path::new("/work/project");
        let cli_session_id = "22222222-2222-4222-8222-222222222222";
        write_gemini_transcript(&runtime, cwd, cli_session_id);
        // The session is stamped with the spawn time, so a transcript the CLI
        // writes at startup (startTime 110 s) is not older than the session.
        let spawned_at = 110;
        let session = gemini_session("pane-1", cwd, None, spawned_at);
        let roots = roots(&directory);
        let mut watcher = TranscriptWatcherState::default();

        let result = super::super::google::with_test_gemini_runtime_directory(runtime, || {
            watcher.poll(&[session], &roots, TODAY, &filesystem_times)
        });

        assert_eq!(
            result.adoptions,
            [Adoption {
                session_id: "pane-1".to_string(),
                cli_session_id: cli_session_id.to_string(),
            }]
        );
    }

    #[test]
    fn gemini_replaces_a_stale_resume_id_on_first_poll() {
        let directory = TestDirectory::new("gemini-stale-resume");
        let runtime = directory.path.join(".gemini");
        let cwd = Path::new("/work/project");
        let cli_session_id = "22222222-2222-4222-8222-222222222222";
        write_gemini_transcript(&runtime, cwd, cli_session_id);
        let session = gemini_session("pane-1", cwd, Some("stale-session"), 100);
        let roots = roots(&directory);
        let mut watcher = TranscriptWatcherState::default();

        let result = super::super::google::with_test_gemini_runtime_directory(runtime, || {
            watcher.poll(&[session], &roots, TODAY, &filesystem_times)
        });

        assert_eq!(
            result.adoptions,
            [Adoption {
                session_id: "pane-1".to_string(),
                cli_session_id: cli_session_id.to_string(),
            }]
        );
    }

    /// The watcher reads the real path of a working directory once while a
    /// pane in it is tracked, not on each discovery. Why: a network mount
    /// that does not answer can block that read.
    #[cfg(unix)]
    #[test]
    fn the_claude_folder_of_a_working_directory_is_read_once_per_tracked_directory() {
        let directory = TestDirectory::new("folder-cache");
        let roots = roots(&directory);
        let first = directory.path.join("first");
        let second = directory.path.join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        let in_first = write_claude_transcript(&roots, &first, "in-first");
        let in_second = write_claude_transcript(&roots, &second, "in-second");
        let cwd = directory.path.join("link");
        std::os::unix::fs::symlink(&first, &cwd).unwrap();
        let session = |cli_session_id| vec![claude_session("pane-1", &cwd, cli_session_id, 100)];
        let sources = |result: PollResult| {
            result
                .memory_sources
                .into_iter()
                .map(|source| source.path)
                .collect::<Vec<_>>()
        };
        let mut watcher = TranscriptWatcherState::default();

        let result = watcher.poll(&session("in-first"), &roots, TODAY, &filesystem_times);
        assert_eq!(sources(result), vec![in_first]);

        // The link now points to another directory. The pane still runs in
        // the first one, and the watcher keeps its folder.
        fs::remove_file(&cwd).unwrap();
        std::os::unix::fs::symlink(&second, &cwd).unwrap();
        let result = watcher.poll(&session("in-second"), &roots, TODAY, &filesystem_times);
        assert!(sources(result).is_empty());

        // A poll without the pane drops the name, so the next pane in that
        // directory reads the real path again.
        watcher.poll(&[], &roots, TODAY, &filesystem_times);
        assert!(watcher.claude_folder_names.is_empty());
        let result = watcher.poll(&session("in-second"), &roots, TODAY, &filesystem_times);
        assert_eq!(sources(result), vec![in_second]);

        // A directory that does not exist is not kept, so its real path is
        // read again when it is back.
        let missing = directory.path.join("missing");
        let sessions = vec![claude_session("pane-2", &missing, "none", 100)];
        watcher.poll(&sessions, &roots, TODAY, &filesystem_times);
        assert!(!watcher.claude_folder_names.contains_key(&missing));
    }

    #[test]
    fn adopts_one_advancing_transcript_for_one_silent_session() {
        let directory = TestDirectory::new("one-candidate");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let old = write_claude_transcript(&roots, cwd, "old-session");
        let new = write_claude_transcript(&roots, cwd, "new-session");
        let sessions = vec![claude_session("pane-1", cwd, "old-session", 100)];
        let mut times = TestTimes::default();
        times.set(&old, 90, 120);
        times.set(&new, 110, 130);
        let mut watcher = TranscriptWatcherState::default();

        watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        times.set(&new, 110, 140);
        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        assert_eq!(
            result.adoptions,
            vec![Adoption {
                session_id: "pane-1".to_string(),
                cli_session_id: "new-session".to_string(),
            }]
        );
    }

    #[test]
    fn declines_two_sessions_and_two_new_transcripts() {
        let directory = TestDirectory::new("ambiguous");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let old_one = write_claude_transcript(&roots, cwd, "old-one");
        let old_two = write_claude_transcript(&roots, cwd, "old-two");
        let new_one = write_claude_transcript(&roots, cwd, "new-one");
        let new_two = write_claude_transcript(&roots, cwd, "new-two");
        let sessions = vec![
            claude_session("pane-1", cwd, "old-one", 100),
            claude_session("pane-2", cwd, "old-two", 100),
        ];
        let mut times = TestTimes::default();
        times.set(&old_one, 90, 120);
        times.set(&old_two, 90, 120);
        times.set(&new_one, 110, 130);
        times.set(&new_two, 111, 131);
        let mut watcher = TranscriptWatcherState::default();

        watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        times.set(&new_one, 110, 140);
        times.set(&new_two, 111, 141);
        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        assert!(result.adoptions.is_empty());
        assert_eq!(
            result.ambiguous_groups,
            vec![AmbiguousGroup {
                candidate_count: 2,
                silent_session_count: 2,
            }]
        );
    }

    #[test]
    fn rejects_a_transcript_created_before_the_session_started() {
        let directory = TestDirectory::new("old-candidate");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let old = write_claude_transcript(&roots, cwd, "old-session");
        let candidate = write_claude_transcript(&roots, cwd, "candidate");
        let sessions = vec![claude_session("pane-1", cwd, "old-session", 100)];
        let mut times = TestTimes::default();
        times.set(&old, 80, 120);
        times.set(&candidate, 99, 130);
        let mut watcher = TranscriptWatcherState::default();

        watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        times.set(&candidate, 99, 140);
        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        assert!(result.adoptions.is_empty());
    }

    #[test]
    fn rejects_another_tracked_sessions_current_id() {
        let directory = TestDirectory::new("used-candidate");
        let roots = roots(&directory);
        let first_cwd = Path::new("/work/first");
        let second_cwd = Path::new("/work/second");
        let old = write_claude_transcript(&roots, first_cwd, "old-session");
        let used = write_claude_transcript(&roots, first_cwd, "used-session");
        let sessions = vec![
            claude_session("pane-1", first_cwd, "old-session", 100),
            claude_session("pane-2", second_cwd, "used-session", 100),
        ];
        let mut times = TestTimes::default();
        times.set(&old, 90, 120);
        times.set(&used, 110, 130);
        let mut watcher = TranscriptWatcherState::default();

        watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        times.set(&used, 110, 140);
        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        assert!(result.adoptions.is_empty());
    }

    #[test]
    fn skips_a_missing_claude_project_directory() {
        let directory = TestDirectory::new("missing-project");
        let roots = roots(&directory);
        let sessions = vec![claude_session(
            "pane-1",
            Path::new("/work/missing"),
            "old-session",
            100,
        )];
        let times = TestTimes::default();
        let mut watcher = TranscriptWatcherState::default();

        let first = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        let second = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        assert!(first.adoptions.is_empty());
        assert!(second.adoptions.is_empty());
    }

    #[test]
    fn codex_adopts_when_the_old_rollout_is_outside_the_scan_window() {
        let directory = TestDirectory::new("codex-old-rollout");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let sessions_directory = roots
            .codex_sessions
            .as_deref()
            .expect("Codex sessions directory should exist")
            .join(TODAY.format("%Y/%m/%d").to_string());
        fs::create_dir_all(&sessions_directory).expect("Codex date directory should be created");
        let new_id = "11111111-1111-4111-8111-111111111111";
        let rollout =
            sessions_directory.join(format!("rollout-2026-08-22T10-00-00-{new_id}.jsonl"));
        fs::write(
            &rollout,
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"{}\"}}}}\n",
                cwd.display()
            ),
        )
        .expect("Codex rollout should be written");
        let sessions = vec![TrackedSession {
            id: "pane-1".to_string(),
            group: GroupKey {
                kind: TranscriptKind::Codex,
                cwd: cwd.to_path_buf(),
                codex_sessions: None,
            },
            cli_session_id: Some("old-codex-session".to_string()),
            started_at: at(100),
            codex_limit_root: None,
        }];
        let mut times = TestTimes::default();
        times.set(&rollout, 110, 130);
        let mut watcher = TranscriptWatcherState::default();

        watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        times.set(&rollout, 110, 140);
        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        assert_eq!(
            result.adoptions,
            vec![Adoption {
                session_id: "pane-1".to_string(),
                cli_session_id: new_id.to_string(),
            }]
        );
    }

    #[test]
    fn tool_results_in_the_rollout_carry_their_time() {
        assert_eq!(
            parse_codex_line(
                r#"{"timestamp":"2026-10-14T17:49:59.581Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":"ok"}}"#,
            ),
            (None, Some(1_792_000_199_581), Some(1_792_000_199_581))
        );
        assert_eq!(
            parse_codex_line(
                r#"{"timestamp":"2026-10-14T17:49:59.581Z","type":"response_item","payload":{"type":"function_call","name":"exec"}}"#,
            ),
            (None, None, Some(1_792_000_199_581))
        );
        assert_eq!(
            parse_codex_line(
                r#"{"timestamp":"bad","type":"response_item","payload":{"type":"function_call_output"}}"#,
            ),
            (None, None, None)
        );
    }

    #[test]
    fn a_first_read_reports_the_time_of_its_last_turn_event() {
        let path = std::env::temp_dir().join(format!(
            "halv-rollout-first-read-{}-{}.jsonl",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::write(
            &path,
            concat!(
                "{\"timestamp\":\"2026-10-14T17:49:49.845Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"t1\"}}\n",
                "{\"timestamp\":\"2026-10-14T17:49:59.581Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"t1\"}}\n",
            ),
        )
        .unwrap();
        let mut cursors = HashMap::new();
        let (initialized, events) =
            read_codex_turn_events(&path, cursors.entry(path.clone()).or_default()).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(
            first_read_turn_at(&cursors, &path, initialized),
            Some(1_792_000_199_581)
        );
        // A later read is live: it has no history time.
        let (initialized, _) =
            read_codex_turn_events(&path, cursors.entry(path.clone()).or_default()).unwrap();
        assert_eq!(first_read_turn_at(&cursors, &path, initialized), None);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn a_live_read_reports_its_last_tool_result() {
        let path = std::env::temp_dir().join(format!(
            "halv-rollout-activity-{}-{}.jsonl",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::write(
            &path,
            "{\"timestamp\":\"2026-10-14T17:49:49.845Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n",
        )
        .unwrap();
        let mut cursors = HashMap::new();
        let mut result = PollResult::default();
        let (initialized, _) =
            read_codex_turn_events(&path, cursors.entry(path.clone()).or_default()).unwrap();
        push_tool_output(&mut result, &cursors, &path, "pane", initialized);
        assert!(result.codex_tool_outputs.is_empty());

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        std::io::Write::write_all(
            &mut file,
            b"{\"timestamp\":\"2026-10-14T17:49:59.581Z\",\"type\":\"response_item\",\"payload\":{\"type\":\"function_call_output\"}}\n",
        )
        .unwrap();
        let (initialized, _) =
            read_codex_turn_events(&path, cursors.entry(path.clone()).or_default()).unwrap();
        push_tool_output(&mut result, &cursors, &path, "pane", initialized);
        assert_eq!(
            result.codex_tool_outputs,
            [CodexToolOutput {
                session_id: "pane".to_string(),
                at: 1_792_000_199_581,
            }]
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn parses_codex_turn_lifecycle_and_preserves_aborted_outcome() {
        assert_eq!(
            parse_codex_turn_event(
                r#"{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1","started_at":1}}"#,
            ),
            Some(CodexTurnEvent::Started {
                turn_id: Some("turn-1".to_string()),
            })
        );
        assert_eq!(
            parse_codex_turn_event(
                r#"{"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1","completed_at":2}}"#,
            ),
            Some(CodexTurnEvent::Finished {
                turn_id: Some("turn-1".to_string()),
                outcome: EmbeddedTurnOutcome::Completed,
            })
        );
        assert_eq!(
            parse_codex_turn_event(
                r#"{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"turn-2","reason":"interrupted"}}"#,
            ),
            Some(CodexTurnEvent::Finished {
                turn_id: Some("turn-2".to_string()),
                outcome: EmbeddedTurnOutcome::Aborted,
            })
        );
        assert_eq!(
            parse_codex_turn_event(
                r#"{"type":"response_item","payload":{"type":"task_complete","turn_id":"turn-1"}}"#,
            ),
            None
        );
        assert_eq!(
            serde_json::to_value(AgentEvent::EmbeddedTurnStarted {
                turn_id: Some("turn-1".to_string()),
            })
            .expect("embedded start should serialize"),
            serde_json::json!({
                "type": "embeddedTurnStarted",
                "turnId": "turn-1",
            })
        );
        assert_eq!(
            serde_json::to_value(AgentEvent::EmbeddedTurnFinished {
                turn_id: Some("turn-1".to_string()),
                outcome: EmbeddedTurnOutcome::Aborted,
            })
            .expect("embedded finish should serialize"),
            serde_json::json!({
                "type": "embeddedTurnFinished",
                "turnId": "turn-1",
                "outcome": "aborted",
            })
        );
    }

    #[test]
    fn codex_v1_typed_usage_limit_is_not_a_completed_turn() {
        assert_codex_usage_limit_is_aborted("task_complete");
    }

    #[test]
    fn codex_v2_typed_usage_limit_is_not_a_completed_turn() {
        assert_codex_usage_limit_is_aborted("turn_complete");
    }

    fn assert_codex_usage_limit_is_aborted(kind: &str) {
        let mut record = serde_json::json!({
            "type": "event_msg",
            "payload": { "type": kind, "turn_id": "turn-1" },
        });
        let finished = |outcome| {
            Some(CodexTurnEvent::Finished {
                turn_id: Some("turn-1".to_string()),
                outcome,
            })
        };
        assert_eq!(
            codex_turn_event(&record),
            finished(EmbeddedTurnOutcome::Completed)
        );

        record["payload"]["error"] = serde_json::json!({
            "message": "Synthetic refusal",
            "codex_error_info": "usage_limit_exceeded",
        });
        assert_eq!(
            codex_turn_event(&record),
            finished(EmbeddedTurnOutcome::Aborted)
        );
        // The turn still failed if the error has no message for a notice.
        record["payload"]["error"]["message"] = Value::Null;
        assert_eq!(
            codex_turn_event(&record),
            finished(EmbeddedTurnOutcome::Aborted)
        );
    }

    #[test]
    fn codex_task_complete_with_terminal_error_aborts_without_quota_notice() {
        assert_codex_terminal_error_aborts_without_quota_notice("task_complete");
    }

    #[test]
    fn codex_turn_complete_with_terminal_error_aborts_without_quota_notice() {
        assert_codex_terminal_error_aborts_without_quota_notice("turn_complete");
    }

    fn assert_codex_terminal_error_aborts_without_quota_notice(kind: &str) {
        let started = serde_json::json!({
            "type": "event_msg",
            "payload": { "type": "task_started", "turn_id": "turn-1" },
        });
        let prompt =
            serde_json::json!({ "type": "event_msg", "payload": { "type": "user_message" } });
        for error in [
            serde_json::json!({ "message": "HTTP 429", "codex_error_info": "rate_limit_exceeded" }),
            serde_json::json!({
                "message": "HTTP 429: usage limit exceeded",
                "codex_error_info": { "response_too_many_failed_attempts": { "http_status_code": 429 } },
            }),
            serde_json::json!({ "message": "Unexpected terminal failure" }),
        ] {
            let completed = serde_json::json!({
                "type": "event_msg",
                "payload": { "type": kind, "turn_id": "turn-1", "error": error },
            });
            let mut scan = codex_limit::CodexRefusalScan::default();
            scan.feed(&started, Some(1_000));
            scan.feed(&prompt, Some(2_000));
            scan.feed(&completed, Some(3_000));
            assert!(scan.take().is_none(), "{kind}: {error}");
            assert_eq!(
                codex_turn_event(&completed),
                Some(CodexTurnEvent::Finished {
                    turn_id: Some("turn-1".to_string()),
                    outcome: EmbeddedTurnOutcome::Aborted,
                }),
                "{kind}: {error}",
            );
        }
    }

    #[test]
    fn codex_completion_without_terminal_error_is_completed() {
        for kind in ["task_complete", "turn_complete"] {
            let mut record = serde_json::json!({
                "type": "event_msg",
                "payload": { "type": kind, "turn_id": "turn-1" },
            });
            let expected = Some(CodexTurnEvent::Finished {
                turn_id: Some("turn-1".to_string()),
                outcome: EmbeddedTurnOutcome::Completed,
            });
            assert_eq!(codex_turn_event(&record), expected, "{kind}: missing error");
            record["payload"]["error"] = Value::Null;
            assert_eq!(codex_turn_event(&record), expected, "{kind}: null error");
        }
    }

    #[test]
    fn incremental_reader_waits_for_a_complete_jsonl_record() {
        let directory = TestDirectory::new("codex-partial-line");
        let path = directory.path.join("rollout.jsonl");
        fs::write(
            &path,
            b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"turn-1\"}}\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"",
        )
        .expect("partial Codex transcript should be written");
        let mut cursor = CodexTranscriptCursor::default();

        let (initialized, first) =
            read_codex_turn_events(&path, &mut cursor).expect("transcript should be readable");
        assert!(!initialized);
        assert_eq!(
            first,
            vec![CodexTurnEvent::Started {
                turn_id: Some("turn-1".to_string()),
            }]
        );

        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("transcript should reopen");
        writeln!(file, ",\"turn_id\":\"turn-1\"}}}}").expect("partial record should be completed");
        let (initialized, second) =
            read_codex_turn_events(&path, &mut cursor).expect("transcript should be readable");
        assert!(initialized);
        assert_eq!(
            second,
            vec![CodexTurnEvent::Finished {
                turn_id: Some("turn-1".to_string()),
                outcome: EmbeddedTurnOutcome::Completed,
            }]
        );
    }

    #[test]
    fn hydration_does_not_replay_a_historic_completion() {
        let events = vec![
            CodexTurnEvent::Started {
                turn_id: Some("historic-turn".to_string()),
            },
            CodexTurnEvent::Finished {
                turn_id: Some("historic-turn".to_string()),
                outcome: EmbeddedTurnOutcome::Completed,
            },
        ];

        assert!(initial_codex_turn_events(events.clone(), false).is_empty());
        assert_eq!(initial_codex_turn_events(events.clone(), true), events);
        assert_eq!(
            initial_codex_turn_events(
                vec![CodexTurnEvent::Started {
                    turn_id: Some("active-turn".to_string()),
                }],
                false,
            ),
            vec![CodexTurnEvent::Started {
                turn_id: Some("active-turn".to_string()),
            }]
        );
    }

    #[test]
    fn known_new_rollout_replays_a_fast_first_turn() {
        let directory = TestDirectory::new("codex-known-new-fast-turn");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let cli_session_id = "11111111-1111-4111-8111-111111111111";
        let path = write_codex_transcript(
            &roots,
            cwd,
            cli_session_id,
            concat!(
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"turn-1\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"turn-1\"}}\n"
            ),
        );
        let session = codex_session("pane-1", cwd, cli_session_id, 100);
        let mut times = TestTimes::default();
        times.set(&path, 100, 101);
        let mut watcher = TranscriptWatcherState::default();

        let result = watcher.poll(&[session], &roots, TODAY, &|path| times.read(path));

        assert_eq!(
            result.embedded_turn_updates,
            vec![
                EmbeddedTurnUpdate {
                    session_id: "pane-1".to_string(),
                    cli_session_id: cli_session_id.to_string(),
                    event: CodexTurnEvent::Started {
                        turn_id: Some("turn-1".to_string()),
                    },
                    first_read_at: None,
                },
                EmbeddedTurnUpdate {
                    session_id: "pane-1".to_string(),
                    cli_session_id: cli_session_id.to_string(),
                    event: CodexTurnEvent::Finished {
                        turn_id: Some("turn-1".to_string()),
                        outcome: EmbeddedTurnOutcome::Completed,
                    },
                    first_read_at: None,
                },
            ]
        );
    }

    #[test]
    fn known_resumed_rollout_drops_its_historic_finish() {
        let directory = TestDirectory::new("codex-known-old-resume");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let cli_session_id = "11111111-1111-4111-8111-111111111111";
        let path = write_codex_transcript(
            &roots,
            cwd,
            cli_session_id,
            concat!(
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"historic-turn\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"historic-turn\"}}\n"
            ),
        );
        let session = codex_session("pane-1", cwd, cli_session_id, 100);
        let mut times = TestTimes::default();
        times.set(&path, 99, 101);
        let mut watcher = TranscriptWatcherState::default();

        let result = watcher.poll(&[session], &roots, TODAY, &|path| times.read(path));

        assert!(result.embedded_turn_updates.is_empty());
    }

    #[test]
    fn cached_activity_poll_reads_only_new_transcript_records() {
        let directory = TestDirectory::new("codex-cached-activity");
        let path = directory.path.join("rollout.jsonl");
        fs::write(
            &path,
            b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\",\"turn_id\":\"turn-1\"}}\n",
        )
        .expect("Codex transcript should be written");
        let session = TrackedSession {
            id: "pane-1".to_string(),
            group: GroupKey {
                kind: TranscriptKind::Codex,
                cwd: PathBuf::from("/work/project"),
                codex_sessions: None,
            },
            cli_session_id: Some("codex-session-1".to_string()),
            started_at: at(100),
            codex_limit_root: None,
        };
        let mut watcher = TranscriptWatcherState::default();
        watcher.codex_paths_by_cli_session_id.insert(
            (session.group.clone(), "codex-session-1".to_string()),
            path.clone(),
        );

        let started = watcher.poll_cached_codex_activity(std::slice::from_ref(&session));
        assert_eq!(
            started.embedded_turn_updates,
            vec![EmbeddedTurnUpdate {
                session_id: "pane-1".to_string(),
                cli_session_id: "codex-session-1".to_string(),
                event: CodexTurnEvent::Started {
                    turn_id: Some("turn-1".to_string()),
                },
                first_read_at: None,
            }]
        );

        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("transcript should reopen");
        file.write_all(
            b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\",\"turn_id\":\"turn-1\"}}\n",
        )
        .expect("completion should append");

        let finished = watcher.poll_cached_codex_activity(&[session]);
        assert_eq!(
            finished.embedded_turn_updates,
            vec![EmbeddedTurnUpdate {
                session_id: "pane-1".to_string(),
                cli_session_id: "codex-session-1".to_string(),
                event: CodexTurnEvent::Finished {
                    turn_id: Some("turn-1".to_string()),
                    outcome: EmbeddedTurnOutcome::Completed,
                },
                first_read_at: None,
            }]
        );
    }

    #[test]
    fn adopts_a_new_codex_rollout_on_its_first_observed_poll() {
        let directory = TestDirectory::new("codex-new-rollout");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let sessions = vec![TrackedSession {
            id: "pane-1".to_string(),
            group: GroupKey {
                kind: TranscriptKind::Codex,
                cwd: cwd.to_path_buf(),
                codex_sessions: None,
            },
            cli_session_id: Some("old-codex-session".to_string()),
            started_at: at(100),
            codex_limit_root: None,
        }];
        let mut times = TestTimes::default();
        let mut watcher = TranscriptWatcherState::default();

        watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));

        let sessions_directory = roots
            .codex_sessions
            .as_deref()
            .expect("Codex sessions directory should exist")
            .join(TODAY.format("%Y/%m/%d").to_string());
        fs::create_dir_all(&sessions_directory).expect("Codex date directory should be created");
        let new_id = "11111111-1111-4111-8111-111111111111";
        let rollout =
            sessions_directory.join(format!("rollout-2026-08-22T10-00-00-{new_id}.jsonl"));
        fs::write(
            &rollout,
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":\"{}\"}}}}\n",
                cwd.display()
            ),
        )
        .expect("Codex rollout should be written");
        times.set(&rollout, 110, 130);

        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        assert_eq!(
            result.adoptions,
            vec![Adoption {
                session_id: "pane-1".to_string(),
                cli_session_id: new_id.to_string(),
            }]
        );
    }

    fn jsonl(rows: &[Value]) -> String {
        rows.iter().map(|row| format!("{row}\n")).collect()
    }

    // The refusal fixture is at 2026-12-04T12:00:05Z (Unix 1_796_385_605).
    const REFUSAL_SECONDS: u64 = 1_796_385_605;

    #[test]
    fn a_live_usage_limit_refusal_is_reported_once_with_its_chain() {
        use claude_limit::tests::{attachment, prompt, refusal};
        let directory = TestDirectory::new("claude-limit-live");
        let roots = roots(&directory);
        let cwd = directory.path.join("work");
        fs::create_dir_all(&cwd).unwrap();
        let path = write_claude_transcript(&roots, &cwd, "claude-1");
        fs::write(&path, jsonl(&[prompt("p", None, "Add a flag")])).unwrap();
        let mut times = TestTimes::default();
        times.set(&path, REFUSAL_SECONDS - 10, REFUSAL_SECONDS - 5);
        let session = claude_session("pane-1", &cwd, "claude-1", REFUSAL_SECONDS - 10);
        let sessions = [session];
        let mut watcher = TranscriptWatcherState::default();

        let first = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        assert!(first.usage_limits.is_empty());

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(
            jsonl(&[
                attachment("a", "p"),
                refusal("r", "a", "seven_day", Some(true)),
            ])
            .as_bytes(),
        )
        .unwrap();
        let live = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(live.usage_limits.len(), 1);
        let hit = &live.usage_limits[0];
        assert_eq!(hit.session_id, "pane-1");
        assert_eq!(hit.cli_session_id, "claude-1");
        let payload = usage_limit_payload(hit, Some("acct-a".to_string())).unwrap();
        assert_eq!(
            payload,
            TerminalUsageLimit {
                agent_kind: AgentKind::Claude,
                session_id: "pane-1".to_string(),
                cli_session_id: "claude-1".to_string(),
                account_id: Some("acct-a".to_string()),
                window: claude_limit::LimitWindow::Weekly,
                resets_at: Some(1_796_817_600_000),
                refused_at: Some(REFUSAL_SECONDS * 1_000),
                prompt_known: true,
                tool_activity: false,
                failed_response_had_no_tool_call: Some(true),
                partial_output: Some(false),
                refusal_uuid: "r".to_string(),
                turn_seq: None,
                proof_revision: None,
                proof_lost: false,
                restart_attempted: false,
                manual_resume_available: false,
            }
        );
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["agentKind"], "claude");
        assert_eq!(json["window"], "weekly");
        assert_eq!(json["resetsAt"], 1_796_817_600_000u64);
        assert_eq!(json["refusalUuid"], "r");
        assert_eq!(json["partialOutput"], false);
        // The Codex sequence stays out of a Claude payload.
        assert!(json.get("turnSeq").is_none());

        // The same refusal is not reported again, by the fast poll or by a
        // later discovery that reads the transcript again.
        assert!(watcher
            .poll_cached_codex_activity(&sessions)
            .usage_limits
            .is_empty());
        watcher.claude_limit_cursors.clear();
        assert!(watcher
            .poll(&sessions, &roots, TODAY, &|path| times.read(path))
            .usage_limits
            .is_empty());
    }

    #[test]
    fn a_refusal_before_the_pane_process_started_is_history() {
        use claude_limit::tests::{prompt, refusal};
        let directory = TestDirectory::new("claude-limit-history");
        let roots = roots(&directory);
        let cwd = directory.path.join("work");
        fs::create_dir_all(&cwd).unwrap();
        let path = write_claude_transcript(&roots, &cwd, "claude-1");
        fs::write(
            &path,
            jsonl(&[
                prompt("p", None, "Add a flag"),
                refusal("r", "p", "seven_day", Some(true)),
            ]),
        )
        .unwrap();
        let mut times = TestTimes::default();
        times.set(&path, REFUSAL_SECONDS - 10, REFUSAL_SECONDS + 30);
        // A restart resumed the session after the refusal.
        let resumed = [claude_session(
            "pane-2",
            &cwd,
            "claude-1",
            REFUSAL_SECONDS + 20,
        )];
        let mut watcher = TranscriptWatcherState::default();
        assert!(watcher
            .poll(&resumed, &roots, TODAY, &|path| times.read(path))
            .usage_limits
            .is_empty());

        // The pane that ran the refused turn reports it on its first read.
        let current = [claude_session(
            "pane-1",
            &cwd,
            "claude-1",
            REFUSAL_SECONDS - 10,
        )];
        let mut watcher = TranscriptWatcherState::default();
        let result = watcher.poll(&current, &roots, TODAY, &|path| times.read(path));
        assert_eq!(result.usage_limits.len(), 1);
        assert_eq!(result.usage_limits[0].refusal.uuid, "r");
    }

    #[test]
    fn the_refusal_scan_waits_for_a_complete_record() {
        use claude_limit::tests::{prompt, refusal};
        let directory = TestDirectory::new("claude-limit-partial");
        let path = directory.path.join("claude-1.jsonl");
        let line = jsonl(&[refusal("r", "p", "five_hour", None)]);
        let (head, tail) = line.split_at(line.len() / 2);
        fs::write(&path, jsonl(&[prompt("p", None, "Hi")]) + head).unwrap();
        let mut cursor = ClaudeLimitCursor::default();
        let (initialized, refusals) = read_claude_refusals(&path, &mut cursor).unwrap();
        assert!(!initialized);
        assert!(refusals.is_empty());
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(tail.as_bytes()).unwrap();
        let (initialized, refusals) = read_claude_refusals(&path, &mut cursor).unwrap();
        assert!(initialized);
        assert_eq!(refusals.len(), 1);
        assert_eq!(refusals[0].window, claude_limit::LimitWindow::Session);
    }

    const R1: &str = "11111111-1111-4111-8111-111111111111";
    const R2: &str = "22222222-2222-4222-8222-222222222222";

    fn codex_rows(rows: &[Value]) -> String {
        jsonl(rows)
    }

    fn append(path: &Path, text: &str) {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn a_live_codex_refusal_is_reported_once_per_pane_rollout_and_turn() {
        use codex_limit::tests::{refused, started, user, T0};
        let directory = TestDirectory::new("codex-limit-live");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let path = write_codex_transcript(&roots, cwd, R1, "");
        let mut times = TestTimes::default();
        times.set(&path, T0 - 5, T0 - 5);
        let sessions = [codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10)];
        let mut watcher = TranscriptWatcherState::default();
        assert!(watcher
            .poll(&sessions, &roots, TODAY, &|path| times.read(path))
            .codex_usage_limits
            .is_empty());

        append(&path, &codex_rows(&[started(T0, "turn-1"), user(T0 + 1)]));
        assert!(watcher
            .poll_cached_codex_activity(&sessions)
            .codex_usage_limits
            .is_empty());
        append(&path, &codex_rows(&[refused(T0 + 2, "turn-1")]));
        let live = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(live.codex_usage_limits.len(), 1);
        let hit = &live.codex_usage_limits[0];
        assert_eq!(hit.session_id, "pane-1");
        assert_eq!(hit.cli_session_id, R1);
        assert_eq!(hit.refusal.turn_id, "turn-1");
        assert!(hit.refusal.prompt_known);
        // The Claude refusal list stays empty.
        assert!(live.usage_limits.is_empty());
        // The turn still ends in the pane status as before.
        assert!(live.embedded_turn_updates.iter().any(|update| matches!(
            &update.event,
            CodexTurnEvent::Finished { turn_id: Some(id), .. } if id == "turn-1"
        )));

        // The same refusal is not reported again, by the fast poll or by a
        // later discovery that reads the rollout again.
        assert!(watcher
            .poll_cached_codex_activity(&sessions)
            .codex_usage_limits
            .is_empty());
        watcher.codex_cursors.clear();
        assert!(watcher
            .poll(&sessions, &roots, TODAY, &|path| times.read(path))
            .codex_usage_limits
            .is_empty());
    }

    #[test]
    fn an_explicit_codex_resume_reports_a_new_refusal_in_an_older_rollout() {
        use codex_limit::tests::{refused, started, T0};
        let directory = TestDirectory::new("codex-old-resume");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let recent = write_codex_transcript(
            &roots,
            cwd,
            R1,
            &codex_rows(&[started(T0 - 60, "history"), refused(T0 - 55, "history")]),
        );
        let path = roots
            .codex_sessions
            .as_ref()
            .unwrap()
            .join("2025/12/31")
            .join(format!("rollout-2025-12-31T10-00-00-{R1}.jsonl"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::rename(recent, &path).unwrap();
        let mut times = TestTimes::default();
        times.set(&path, T0 - 600, T0 - 55);
        let sessions = [codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10)];
        let mut watcher = TranscriptWatcherState::default();
        assert!(watcher
            .poll(&sessions, &roots, TODAY, &|p| times.read(p))
            .codex_usage_limits
            .is_empty());
        append(
            &path,
            &codex_rows(&[started(T0, "current"), refused(T0 + 2, "current")]),
        );
        let result = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(
            result.codex_usage_limits.len(),
            1,
            "must watch the original rollout"
        );
        assert_eq!(result.codex_usage_limits[0].refusal.turn_id, "current");
    }

    #[test]
    fn a_visible_codex_refusal_reports_loss_and_recovery_from_the_bound_rollout() {
        use codex_limit::tests::{event, refused, started, T0};
        let directory = TestDirectory::new("codex-proof-changes");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let recent = write_codex_transcript(
            &roots,
            cwd,
            R1,
            &codex_rows(&[started(T0, "refused"), refused(T0 + 1, "refused")]),
        );
        let path = roots
            .codex_sessions
            .as_ref()
            .unwrap()
            .join(format!("2025/12/31/rollout-2025-12-31T10-00-00-{R1}.jsonl"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::rename(recent, &path).unwrap();
        let sessions = [codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10)];
        let mut watcher = TranscriptWatcherState::default();
        let initial = watcher.poll(&sessions, &roots, TODAY, &|_| None);
        assert_eq!(initial.codex_usage_limits.len(), 1);

        let neutral = codex_rows(&[event(
            T0 + 2,
            serde_json::json!({"type": "agent_reasoning"}),
        )]);
        append(&path, &neutral);
        let stable = watcher.poll_cached_codex_activity(&sessions);
        assert!(stable.codex_usage_limits.is_empty());
        assert!(stable.codex_lost_limits.is_empty());
        let (partial, rest) = neutral.split_at(neutral.len() / 2);
        append(&path, partial);
        let lost = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(lost.codex_lost_limits.len(), 1);
        assert_eq!(lost.codex_lost_limits[0].refusal.turn_id, "refused");
        assert!(watcher
            .poll_cached_codex_activity(&sessions)
            .codex_lost_limits
            .is_empty());
        append(&path, rest);
        let recovered = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(recovered.codex_usage_limits.len(), 1);
        assert_eq!(
            initial.codex_usage_limits[0].refusal,
            recovered.codex_usage_limits[0].refusal
        );

        // A list can see the partial record between two watcher ticks.
        let rollout = &initial.codex_usage_limits[0].rollout;
        append(&path, partial);
        assert!(rollout.current_refusal().is_none());
        rollout.request_notice_refresh();
        append(&path, rest);
        let refreshed = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(refreshed.codex_usage_limits.len(), 1);
        assert_eq!(
            refreshed.codex_usage_limits[0].refusal,
            initial.codex_usage_limits[0].refusal
        );

        let original = path.with_extension("original");
        fs::rename(&path, &original).unwrap();
        fs::copy(&original, &path).unwrap();
        assert_eq!(
            watcher
                .poll_cached_codex_activity(&sessions)
                .codex_lost_limits
                .len(),
            1
        );
        fs::remove_file(&path).unwrap();
        let missing = watcher.poll_cached_codex_activity(&sessions);
        assert!(missing.codex_usage_limits.is_empty());
        assert!(missing.codex_lost_limits.is_empty());
        fs::rename(&original, &path).unwrap();
        assert_eq!(
            watcher
                .poll_cached_codex_activity(&sessions)
                .codex_usage_limits
                .len(),
            1
        );

        let old_length = fs::metadata(&path).unwrap().len();
        append(&path, &codex_rows(&[started(T0 + 3, "later")]));
        let superseded = watcher.poll_cached_codex_activity(&sessions);
        assert!(
            superseded.embedded_turn_updates.is_empty(),
            "not in status discovery"
        );
        assert_eq!(superseded.codex_lost_limits.len(), 1);
        assert_eq!(superseded.codex_lost_limits[0].refusal.turn_id, "refused");
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(old_length)
            .unwrap();
        assert!(watcher
            .poll_cached_codex_activity(&sessions)
            .codex_usage_limits
            .is_empty());
    }

    #[test]
    fn a_codex_replacement_cannot_finish_the_bound_rollouts_open_turn() {
        use codex_limit::tests::{refused, started, T0};
        for remove_first in [false, true] {
            let directory = TestDirectory::new("codex-replaced-rollout");
            let roots = roots(&directory);
            let cwd = Path::new("/work/project");
            let path =
                write_codex_transcript(&roots, cwd, R1, &codex_rows(&[started(T0, "current")]));
            let mut times = TestTimes::default();
            times.set(&path, T0 - 60, T0);
            let sessions = [codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10)];
            let mut watcher = TranscriptWatcherState::default();
            assert!(watcher
                .poll(&sessions, &roots, TODAY, &|p| times.read(p))
                .codex_usage_limits
                .is_empty());
            let backup = path.with_extension("backup");
            fs::rename(&path, &backup).unwrap();
            if remove_first {
                assert!(watcher
                    .poll_cached_codex_activity(&sessions)
                    .codex_usage_limits
                    .is_empty());
            }
            // Even an exact copy of the old prefix cannot inherit its proof.
            fs::copy(backup, &path).unwrap();
            append(&path, &codex_rows(&[refused(T0 + 2, "current")]));
            assert!(watcher
                .poll_cached_codex_activity(&sessions)
                .codex_usage_limits
                .is_empty());
            assert!(watcher
                .poll(&sessions, &roots, TODAY, &|p| times.read(p))
                .codex_usage_limits
                .is_empty());
        }
    }

    #[test]
    fn a_codex_refusal_needs_an_explicit_unambiguous_rollout_binding() {
        use codex_limit::tests::{refused, started, T0};
        let directory = TestDirectory::new("codex-limit-binding");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let path = write_codex_transcript(
            &roots,
            cwd,
            R1,
            &jsonl(&[started(T0, "turn"), refused(T0 + 2, "turn")]),
        );
        let mut times = TestTimes::default();
        times.set(&path, T0 - 5, T0 + 2);
        let bound = codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10);
        let mut inferred = bound.clone();
        inferred.codex_limit_root = None;
        let result = TranscriptWatcherState::default()
            .poll(&[inferred], &roots, TODAY, &|path| times.read(path));
        assert!(result.codex_usage_limits.is_empty());
        let duplicate = codex_resume_session(&roots, "pane-2", cwd, R1, T0 - 10);
        let result = TranscriptWatcherState::default().poll(
            &[bound.clone(), duplicate],
            &roots,
            TODAY,
            &|path| times.read(path),
        );
        assert!(result.codex_usage_limits.is_empty());
        let content = fs::read_to_string(&path).unwrap().replace(R1, R2);
        fs::write(&path, content).unwrap();
        let result = TranscriptWatcherState::default()
            .poll(&[bound], &roots, TODAY, &|path| times.read(path));
        assert!(result.codex_usage_limits.is_empty());
    }

    #[test]
    fn a_codex_refusal_goes_only_to_the_pane_of_its_rollout() {
        use codex_limit::tests::{refused, started, user, T0};
        let directory = TestDirectory::new("codex-limit-panes");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let first = write_codex_transcript(&roots, cwd, R1, "");
        let second = write_codex_transcript(
            &roots,
            cwd,
            R2,
            &codex_rows(&[
                started(T0, "turn-1"),
                user(T0 + 1),
                refused(T0 + 2, "turn-1"),
            ]),
        );
        let mut times = TestTimes::default();
        times.set(&first, T0 - 5, T0 - 5);
        times.set(&second, T0 - 5, T0 + 2);
        let sessions = [
            codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10),
            codex_resume_session(&roots, "pane-2", cwd, R2, T0 - 10),
        ];
        let mut watcher = TranscriptWatcherState::default();
        let result = watcher.poll(&sessions, &roots, TODAY, &|path| times.read(path));
        assert_eq!(result.codex_usage_limits.len(), 1);
        assert_eq!(result.codex_usage_limits[0].session_id, "pane-2");
        assert_eq!(result.codex_usage_limits[0].cli_session_id, R2);
        // The same turn id in the rollout of the first pane is its own refusal.
        append(
            &first,
            &codex_rows(&[started(T0 + 10, "turn-1"), refused(T0 + 12, "turn-1")]),
        );
        let result = watcher.poll_cached_codex_activity(&sessions);
        assert_eq!(result.codex_usage_limits.len(), 1);
        assert_eq!(result.codex_usage_limits[0].session_id, "pane-1");
    }

    #[test]
    fn a_codex_refusal_before_the_pane_started_or_without_a_time_is_history() {
        use codex_limit::tests::{refused, started, user, T0};
        let directory = TestDirectory::new("codex-limit-history");
        let roots = roots(&directory);
        let cwd = Path::new("/work/project");
        let rows = codex_rows(&[
            started(T0, "turn-1"),
            user(T0 + 1),
            refused(T0 + 2, "turn-1"),
        ]);
        let path = write_codex_transcript(&roots, cwd, R1, &rows);
        let mut times = TestTimes::default();
        times.set(&path, T0 - 5, T0 + 30);
        // `codex resume` started a new pane process after the refusal.
        let resumed = [codex_resume_session(&roots, "pane-2", cwd, R1, T0 + 20)];
        let mut watcher = TranscriptWatcherState::default();
        assert!(watcher
            .poll(&resumed, &roots, TODAY, &|path| times.read(path))
            .codex_usage_limits
            .is_empty());
        // The pane that ran the refused turn reports it on its first read,
        // as after an app restart.
        let current = [codex_resume_session(&roots, "pane-1", cwd, R1, T0 - 10)];
        let mut watcher = TranscriptWatcherState::default();
        let result = watcher.poll(&current, &roots, TODAY, &|path| times.read(path));
        assert_eq!(result.codex_usage_limits.len(), 1);

        // A refusal record without a time is never reported.
        let untimed = refused(T0 + 50, "turn-2")
            .to_string()
            .replace("\"timestamp\"", "\"ts_missing\"");
        append(
            &path,
            &format!(
                "{}{untimed}\n",
                codex_rows(&[started(T0 + 40, "turn-2"), user(T0 + 41)])
            ),
        );
        assert!(watcher
            .poll_cached_codex_activity(&current)
            .codex_usage_limits
            .is_empty());
    }

    #[test]
    fn a_codex_payload_uses_the_pane_account_and_reports_an_unknown_reset() {
        use super::super::tests::gui_session_for_stop_tests;
        let managed = gui_session_for_stop_tests(
            AgentKind::Codex,
            super::super::SessionLane::CodexChatGpt { proxied: false },
            Some("acct-pane"),
        );
        let mut record = managed.snapshot();
        record.mode = SessionMode::TerminalEmbedded;
        record.cli_session_id = Some("rollout-1".to_string());
        // The account of the pane launch, whatever account is active.
        assert_eq!(
            codex_limit_account(&record, "rollout-1"),
            Some(Some("acct-pane".to_string()))
        );
        let mut system = record.clone();
        system.account_id = None;
        assert_eq!(codex_limit_account(&system, "rollout-1"), Some(None));
        // Another rollout, lane, CLI, mode, or status cannot own the refusal.
        assert_eq!(codex_limit_account(&record, "rollout-2"), None);
        for change in [
            |record: &mut super::super::AgentSession| record.lane_kind = SessionLaneKind::Custom,
            |record: &mut super::super::AgentSession| record.agent_kind = AgentKind::Claude,
            |record: &mut super::super::AgentSession| record.mode = SessionMode::Gui,
            |record: &mut super::super::AgentSession| record.status = "exited".to_string(),
        ] {
            let mut changed = record.clone();
            change(&mut changed);
            assert_eq!(codex_limit_account(&changed, "rollout-1"), None);
        }

        let refusal = codex_limit::CodexRefusal {
            turn_id: "turn-1".to_string(),
            at: 1_796_385_602_000,
            started_at: 1_796_385_600_000,
            window: claude_limit::LimitWindow::Unknown,
            resets_at: None,
            prompt_known: true,
            tool_activity: true,
            partial_output: false,
        };
        let payload = codex_usage_limit_payload(
            "pane-1",
            "rollout-1",
            &refusal,
            Some("acct-pane".to_string()),
            Some(4),
        );
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "agentKind": "codex",
                "sessionId": "pane-1",
                "cliSessionId": "rollout-1",
                "accountId": "acct-pane",
                "window": "unknown",
                "resetsAt": null,
                "refusedAt": 1_796_385_602_000u64,
                "promptKnown": true,
                "toolActivity": true,
                "failedResponseHadNoToolCall": null,
                "partialOutput": false,
                "refusalUuid": "turn-1",
                "turnSeq": 4,
            })
        );
    }
}
