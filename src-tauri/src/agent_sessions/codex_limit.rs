//! Usage limit refusals in the rollout of a Codex terminal pane.
//!
//! Codex CLI 0.174 (`codex-rs/protocol`, `codex-rs/history`) writes one
//! JSON record per line: `{"timestamp", "type", "payload"}`. A turn starts
//! with `event_msg` `task_started` and ends with `event_msg` `task_complete`
//! (serde also accepts `turn_started` and `turn_complete`). A refused turn
//! keeps its terminal error in `task_complete.error`:
//! `{"message": …, "codex_error_info": "usage_limit_exceeded"}`. The live
//! `error` event does not go into the rollout. `rate_limit_exceeded` (a 429)
//! and the spend limits of API keys do not produce a quota notice.
//!
//! The error has no reset time. A `token_count` record of the same turn can
//! carry `rate_limits.{primary,secondary}.resets_at` (Unix seconds). Halv
//! uses only a window at 100 % or more of that turn, else the reset is
//! unknown.
//!
//! The scan never reads message text. It keeps the turn id, the record time,
//! and flags for the prompt, tools, and assistant output of the turn.

use super::claude_limit::LimitWindow;
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::SystemTime,
};

/// The `codex_error_info` of a refusal at the subscription usage limit.
pub(crate) const USAGE_LIMIT_EXCEEDED: &str = "usage_limit_exceeded";

/// How much of the end of a rollout the current-refusal check reads.
pub(crate) const ROLLOUT_TAIL_BYTES: u64 = 2 * 1024 * 1024;

/// One refused Codex turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodexRefusal {
    pub turn_id: String,
    /// Unix milliseconds of the `task_complete` record.
    pub at: u64,
    pub started_at: u64,
    pub window: LimitWindow,
    /// Unix milliseconds. `None` when the turn did not report a reset.
    pub resets_at: Option<u64>,
    /// The scan saw `task_started` and a user prompt of this same turn.
    pub prompt_known: bool,
    /// A tool call, a tool result, or an unknown item is in the turn. The
    /// scan fails closed: an item that it does not know counts as a tool.
    pub tool_activity: bool,
    /// The turn has assistant output.
    pub partial_output: bool,
}

#[derive(Debug, Clone, Default)]
struct OpenTurn {
    id: String,
    started_at: u64,
    prompt: bool,
    tool: bool,
    partial: bool,
    /// The latest reset of a window at 100 % or more, in Unix milliseconds.
    reset: Option<(u64, LimitWindow)>,
}

/// The refusal scan of one rollout. Feed it each complete record in order.
#[derive(Debug, Default)]
pub(crate) struct CodexRefusalScan {
    turn: Option<OpenTurn>,
    pending: Option<CodexRefusal>,
    thread_id: Option<String>,
}

/// Response items that are neither a tool nor assistant output.
const NEUTRAL_ITEMS: &[&str] = &[
    "reasoning",
    "additional_tools",
    "configuration_update",
    "compaction",
    "compaction_summary",
    "compaction_trigger",
    "context_compaction",
];

/// Events that record a tool, a patch, or a review.
const TOOL_EVENTS: &[&str] = &[
    "exec_command_end",
    "patch_apply_end",
    "mcp_tool_call_end",
    "web_search_end",
    "image_generation_end",
    "view_image_tool_call",
    "entered_review_mode",
    "exited_review_mode",
    "sub_agent_activity",
];

/// Events with no tool and no assistant output.
const NEUTRAL_EVENTS: &[&str] = &[
    "agent_reasoning",
    "agent_reasoning_raw_content",
    "context_compacted",
    "thread_settings_applied",
    "thread_goal_updated",
];

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

pub(super) fn is_turn_start(kind: &str) -> bool {
    matches!(kind, "task_started" | "turn_started")
}

pub(super) fn is_turn_end(kind: &str) -> bool {
    matches!(kind, "task_complete" | "turn_complete")
}

/// True when a turn payload has the typed subscription usage limit error.
pub(super) fn has_usage_limit_error(payload: &Value) -> bool {
    payload
        .get("error")
        .and_then(|error| text(error, "codex_error_info"))
        == Some(USAGE_LIMIT_EXCEEDED)
}

/// True when a `task_complete` payload holds a subscription usage limit.
pub(super) fn is_usage_limit_refusal(payload: &Value) -> bool {
    payload["error"]["message"].is_string() && has_usage_limit_error(payload)
}

/// The latest reset of a window at 100 % or more in a `token_count`.
fn exhausted_reset(payload: &Value) -> Option<(u64, LimitWindow)> {
    let limits = payload.get("rate_limits")?;
    if text(limits, "limit_id") != Some("codex") {
        return None;
    }
    ["primary", "secondary"]
        .iter()
        .filter_map(|name| limits.get(*name))
        .filter(|window| {
            window
                .get("used_percent")
                .and_then(Value::as_f64)
                .is_some_and(|used| used >= 100.0)
        })
        .filter_map(|window| {
            let seconds = window.get("resets_at").and_then(Value::as_i64)?;
            let millis = u64::try_from(seconds).ok()?.checked_mul(1_000)?;
            let kind = match window.get("window_minutes").and_then(Value::as_i64) {
                Some(300) => LimitWindow::Session,
                Some(10_080) => LimitWindow::Weekly,
                _ => LimitWindow::Unknown,
            };
            (millis > 0).then_some((millis, kind))
        })
        .max_by_key(|(millis, _)| *millis)
}

// Legacy records can omit the thread. An explicit ID must match the rollout.
fn event_matches_thread(payload: &Value, thread_id: Option<&str>) -> bool {
    payload
        .get("thread_id")
        .is_none_or(|value| value.as_str().is_some_and(|id| Some(id) == thread_id))
}

impl CodexRefusalScan {
    pub(super) fn thread_id(&self) -> Option<&str> {
        self.thread_id.as_deref()
    }

    pub(super) fn break_chain(&mut self) {
        self.turn = None;
        self.pending = None;
    }

    /// Feeds one complete record with its time (Unix ms).
    pub(crate) fn feed(&mut self, value: &Value, at: Option<u64>) {
        let payload = value.get("payload").unwrap_or(&Value::Null);
        let kind = text(payload, "type").unwrap_or_default();
        match text(value, "type").unwrap_or_default() {
            "event_msg" => self.feed_event(kind, payload, at),
            "session_meta" => {
                let id = text(payload, "id");
                if self.thread_id() != id {
                    self.break_chain();
                }
                self.thread_id = id.map(str::to_string);
            }
            "response_item" => {
                let Some(turn) = self.turn.as_mut() else {
                    return;
                };
                if kind == "message" {
                    if text(payload, "role") == Some("assistant") {
                        turn.partial = true;
                    }
                    // A user, developer, or system message can be context
                    // that Codex adds. Only the user prompt events mark a
                    // prompt.
                } else if kind == "agent_message" {
                    turn.partial = true;
                } else if !NEUTRAL_ITEMS.contains(&kind) {
                    // Tools and unknown items.
                    turn.tool = true;
                }
            }
            _ => {}
        }
    }

    fn feed_event(&mut self, kind: &str, payload: &Value, at: Option<u64>) {
        if !event_matches_thread(payload, self.thread_id()) {
            return;
        }
        let id = text(payload, "turn_id").filter(|id| !id.is_empty());
        if is_turn_start(kind) {
            self.pending = None;
            self.turn = id.zip(at).map(|(id, started_at)| OpenTurn {
                id: id.to_owned(),
                started_at,
                ..OpenTurn::default()
            });
            return;
        }
        if kind == "thread_rolled_back" {
            self.break_chain();
            return;
        }
        if is_turn_end(kind) || kind == "turn_aborted" {
            // A late finish of another turn must not consume the open turn.
            if !self.turn.as_ref().is_some_and(|turn| id == Some(&turn.id)) {
                if id.is_none() {
                    self.break_chain();
                }
                return;
            }
            let turn = self.turn.take().expect("the turn matched");
            self.pending = None;
            let Some(at) = at.filter(|at| *at >= turn.started_at) else {
                return;
            };
            if !is_usage_limit_refusal(payload) {
                return;
            }
            let reset = turn.reset.filter(|(millis, _)| *millis > at);
            self.pending = Some(CodexRefusal {
                turn_id: turn.id,
                at,
                started_at: turn.started_at,
                window: reset.map_or(LimitWindow::Unknown, |(_, window)| window),
                resets_at: reset.map(|(millis, _)| millis),
                prompt_known: turn.prompt,
                tool_activity: turn.tool,
                partial_output: turn.partial || payload["last_agent_message"].is_string(),
            });
            return;
        }
        let thread_id = self.thread_id.as_deref();
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        match kind {
            "user_message" => turn.prompt = true,
            "agent_message" => turn.partial = true,
            "token_count" => {
                turn.reset = if at.is_some_and(|at| at >= turn.started_at) {
                    exhausted_reset(payload)
                } else {
                    None
                };
            }
            "item_completed" => {
                if id != Some(&turn.id)
                    || thread_id.is_none()
                    || text(payload, "thread_id") != thread_id
                {
                    return;
                }
                let item = payload.get("item").unwrap_or(&Value::Null);
                match text(item, "type") {
                    Some("UserMessage") => turn.prompt = true,
                    Some("AgentMessage" | "Plan") => turn.partial = true,
                    Some("Reasoning" | "ContextCompaction") => {}
                    // Tools and unknown items.
                    _ => turn.tool = true,
                }
            }
            kind if TOOL_EVENTS.contains(&kind) => turn.tool = true,
            kind if NEUTRAL_EVENTS.contains(&kind) => {}
            // An event that this scan does not know. Fail closed.
            _ => turn.tool = true,
        }
    }

    /// The refusal of this read that no later turn answered.
    pub(super) fn take(&mut self) -> Option<CodexRefusal> {
        self.pending.take()
    }
}

/// Unix milliseconds of a rollout record.
pub(super) fn record_at(value: &Value) -> Option<u64> {
    let stamp = text(value, "timestamp")?;
    chrono::DateTime::parse_from_rfc3339(stamp)
        .ok()
        .and_then(|time| u64::try_from(time.timestamp_millis()).ok())
}

/// One explicit resume's rollout. Both live observation and reload use this
/// proof. Keep the original handle open so its file ID cannot be reused.
#[derive(Debug)]
pub(super) struct BoundRollout {
    root: PathBuf,
    canonical_root: PathBuf,
    path: PathBuf,
    thread_id: String,
    cwd: PathBuf,
    _original: fs::File,
    file_id: (u64, u64),
    snapshot: Mutex<RolloutSnapshot>,
    refresh_notice: AtomicBool,
}

type FileRevision = (u64, SystemTime, Option<(i64, i64)>);
type TurnPosition = (u64, u64);

#[derive(Debug, Default)]
struct RolloutSnapshot {
    revision: Option<FileRevision>,
    refusal: Option<CodexRefusal>,
    /// Time and position of the newest complete turn start in the bound file.
    last_turn: TurnPosition,
}

fn file_revision(metadata: &fs::Metadata) -> io::Result<FileRevision> {
    #[cfg(unix)]
    let changed = {
        use std::os::unix::fs::MetadataExt;
        Some((metadata.ctime(), metadata.ctime_nsec()))
    };
    #[cfg(not(unix))]
    let changed = None;
    Ok((metadata.len(), metadata.modified()?, changed))
}

#[cfg(unix)]
fn file_id(file: &fs::File) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn file_id(file: &fs::File) -> io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    // SAFETY: this call borrows a live handle and fills the supplied buffer.
    let mut info = unsafe { std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((u64::from(info.dwVolumeSerialNumber), index))
}

#[cfg(not(any(unix, windows)))]
fn file_id(_file: &fs::File) -> io::Result<(u64, u64)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "no file identity",
    ))
}

/// Limit the one-time search even when the sessions folder is very large.
const RESUME_SEARCH_ENTRIES: usize = 32_768;

/// Search only the official YYYY/MM/DD tree in the launch home. Reject
/// ambiguous names before inspecting any header. Do not follow links inside
/// the tree or accept a partial search as proof of uniqueness.
fn find_resume_path(root: &Path, thread_id: &str, budget: usize) -> Option<PathBuf> {
    fn walk(
        directory: &Path,
        depth: usize,
        thread_id: &str,
        remaining: &mut usize,
        found: &mut Option<PathBuf>,
    ) -> Option<()> {
        for entry in fs::read_dir(directory).ok()? {
            *remaining = remaining.checked_sub(1)?;
            let entry = entry.ok()?;
            if depth < 3 {
                let name = entry.file_name();
                let valid_name = name.to_str().is_some_and(|name| {
                    name.len() == if depth == 0 { 4 } else { 2 }
                        && name.bytes().all(|byte| byte.is_ascii_digit())
                });
                if valid_name {
                    let kind = entry.file_type().ok()?;
                    if kind.is_symlink() {
                        return None;
                    }
                    if kind.is_dir() {
                        let path = entry.path();
                        if path.canonicalize().ok()? != path {
                            return None;
                        }
                        walk(&path, depth + 1, thread_id, remaining, found)?;
                    }
                }
            } else {
                let path = entry.path();
                if super::codex::rollout_created_at_and_session_id(&path)
                    .is_some_and(|(_, id)| id.eq_ignore_ascii_case(thread_id))
                {
                    if !entry.file_type().ok()?.is_file() || found.is_some() {
                        return None;
                    }
                    *found = Some(path);
                }
            }
        }
        Some(())
    }
    let mut remaining = budget;
    let mut found = None;
    walk(root, 0, thread_id, &mut remaining, &mut found)?;
    found
}

impl BoundRollout {
    pub(super) fn resolve(root: &Path, thread_id: &str, cwd: &Path) -> Option<Self> {
        let canonical_root = root.canonicalize().ok()?;
        let path = find_resume_path(&canonical_root, thread_id, RESUME_SEARCH_ENTRIES)?;
        Self::bind(root, canonical_root, path, thread_id, cwd)
    }

    pub(super) fn bind(
        root: &Path,
        canonical_root: PathBuf,
        path: PathBuf,
        thread_id: &str,
        cwd: &Path,
    ) -> Option<Self> {
        if !path.starts_with(&canonical_root) || path.canonicalize().ok()? != path {
            return None;
        }
        let (original, _) = super::claude::open_transcript(&path).ok()?;
        let file_id = file_id(&original).ok()?;
        Some(Self {
            root: root.to_owned(),
            canonical_root,
            path,
            thread_id: thread_id.to_owned(),
            cwd: cwd.to_owned(),
            _original: original,
            file_id,
            snapshot: Mutex::default(),
            refresh_notice: AtomicBool::new(false),
        })
    }

    fn open_current(&self) -> Option<fs::File> {
        if self.root.canonicalize().ok()? != self.canonical_root
            || self.path.canonicalize().ok()? != self.path
        {
            return None;
        }
        let (file, _) = super::claude::open_transcript(&self.path).ok()?;
        (file_id(&file).ok()? == self.file_id).then_some(file)
    }

    pub(super) fn thread_id(&self) -> &str {
        &self.thread_id
    }

    pub(super) fn request_notice_refresh(&self) {
        self.refresh_notice.store(true, Ordering::Release);
    }

    pub(super) fn take_notice_refresh(&self) -> bool {
        self.refresh_notice.swap(false, Ordering::AcqRel)
    }

    pub(super) fn current_refusal(&self) -> Option<CodexRefusal> {
        // Serialize the watcher and list reads of this rollout, not of other panes.
        let mut snapshot = self.snapshot.lock().ok()?;
        let file = self.open_current()?;
        let revision = file_revision(&file.metadata().ok()?).ok()?;
        if snapshot.revision == Some(revision) {
            return snapshot.refusal.clone();
        }
        let (mut refusal, last_turn) =
            scan_rollout_tail(file, revision.0, &self.thread_id, &self.cwd).ok()?;
        // Do not cache a read that overlapped a write or a path replacement.
        let current = self.open_current()?;
        if file_revision(&current.metadata().ok()?).ok()? != revision {
            return None;
        }
        // A shorter or rewritten rollout cannot revive a turn that a later
        // start already answered. A partial append does not move this mark
        // unless the scan saw a complete start record before the partial line.
        if last_turn < snapshot.last_turn {
            refusal = None;
        }
        snapshot.last_turn = snapshot.last_turn.max(last_turn);
        snapshot.revision = Some(revision);
        snapshot.refusal = refusal.clone();
        refusal
    }
}

/// Read the header and a bounded tail from one file handle. Start a fresh
/// scan on each revision, so a rewrite cannot inherit an open turn.
fn scan_rollout_tail(
    file: fs::File,
    length: u64,
    thread_id: &str,
    cwd: &Path,
) -> io::Result<(Option<CodexRefusal>, TurnPosition)> {
    use std::io::{BufRead, Read, Seek, SeekFrom};
    let mut reader = io::BufReader::new(file);
    let mut header = String::new();
    reader.by_ref().take(64 * 1024).read_line(&mut header)?;
    if !header.ends_with('\n') {
        return Ok((None, (0, 0)));
    }
    let Ok(value) = serde_json::from_str::<Value>(&header) else {
        return Ok((None, (0, 0)));
    };
    if text(&value, "type") != Some("session_meta")
        || text(&value["payload"], "id") != Some(thread_id)
        || text(&value["payload"], "cwd").map(Path::new) != Some(cwd)
    {
        return Ok((None, (0, 0)));
    }
    let mut scan = CodexRefusalScan::default();
    scan.feed(&value, None);
    let start = length.saturating_sub(ROLLOUT_TAIL_BYTES);
    let offset = start.max(header.len() as u64);
    reader.seek(SeekFrom::Start(offset))?;
    let mut reader = reader.take(length.saturating_sub(offset));
    let mut line = String::new();
    let mut position = offset;
    let mut last_turn = (0, 0);
    if start > header.len() as u64 {
        position += reader.read_line(&mut line)? as u64;
    }
    loop {
        line.clear();
        let count = reader.read_line(&mut line)?;
        if count == 0 {
            break;
        }
        position += count as u64;
        if !line.ends_with('\n') {
            return Ok((None, last_turn));
        }
        if let Ok(value) = serde_json::from_str::<Value>(&line) {
            let payload = &value["payload"];
            if text(&value, "type") == Some("event_msg")
                && text(payload, "type").is_some_and(is_turn_start)
                && event_matches_thread(payload, scan.thread_id())
            {
                if let Some(at) = record_at(&value) {
                    last_turn = (at, position);
                }
            }
            scan.feed(&value, record_at(&value));
        } else {
            scan.break_chain();
        }
    }
    if scan.thread_id() != Some(thread_id) {
        return Ok((None, (0, 0)));
    }
    Ok((scan.take(), last_turn))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    fn scan_rollout(rollout: &Value) -> Option<CodexRefusal> {
        let mut scan = CodexRefusalScan::default();
        for record in rollout["records"].as_array().unwrap() {
            scan.feed(record, record_at(record));
        }
        assert_eq!(scan.thread_id(), rollout["thread"].as_str());
        scan.take()
    }

    #[test]
    fn official_app_server_rollout_distinguishes_first_turn_refusal_from_generic_429() {
        let fixtures: Value =
            serde_json::from_str(include_str!("fixtures/codex-0.174-first-turn.json")).unwrap();
        let first = &fixtures[0];
        let other_session = &fixtures[1];
        assert_ne!(first["thread"], other_session["thread"]);
        assert_ne!(first["turn"], other_session["turn"]);
        let refused = scan_rollout(first).expect("typed refusal in the first native rollout");
        assert_eq!(Some(refused.turn_id.as_str()), first["turn"].as_str());
        assert!(refused.prompt_known);
        assert!(!refused.tool_activity);
        assert!(!refused.partial_output);
        assert!(scan_rollout(other_session).is_none());
    }

    #[test]
    fn native_rollout_replays_cannot_supply_a_refusal_for_the_other_turn() {
        let fixtures: Value =
            serde_json::from_str(include_str!("fixtures/codex-0.174-first-turn.json")).unwrap();
        let typed = &fixtures[0];
        let mut other = fixtures[1].clone();
        let refusal = typed["records"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["payload"]["type"] == "task_complete")
            .unwrap();
        let other_records = other["records"].as_array_mut().unwrap();
        let end = other_records
            .iter()
            .position(|row| row["payload"]["type"] == "task_complete")
            .unwrap();
        other_records.insert(end, refusal.clone());
        assert!(scan_rollout(&other).is_none());

        // Even a matching turn ID cannot establish ownership of a foreign record.
        let mut foreign = refusal.clone();
        foreign["payload"]["turn_id"] = other["turn"].clone();
        foreign["payload"]["thread_id"] = typed["thread"].clone();
        other["records"]
            .as_array_mut()
            .unwrap()
            .insert(end, foreign);
        assert!(scan_rollout(&other).is_none());

        let mut duplicate = typed.clone();
        duplicate["records"]
            .as_array_mut()
            .unwrap()
            .push(refusal.clone());
        assert_eq!(scan_rollout(typed), scan_rollout(&duplicate));
    }

    #[test]
    fn native_rollout_with_partial_output_or_a_tool_is_marked_unsafe() {
        let fixtures: Value =
            serde_json::from_str(include_str!("fixtures/codex-0.174-first-turn.json")).unwrap();
        for (payload, expected) in [
            (
                json!({"type": "message", "role": "assistant"}),
                (true, false),
            ),
            (json!({"type": "function_call"}), (false, true)),
        ] {
            let mut rollout = fixtures[0].clone();
            let records = rollout["records"].as_array_mut().unwrap();
            let end = records
                .iter()
                .position(|row| row["payload"]["type"] == "task_complete")
                .unwrap();
            let stamp = records[end]["timestamp"].clone();
            records.insert(
                end,
                json!({
                    "timestamp": stamp, "type": "response_item", "payload": payload
                }),
            );
            let refusal = scan_rollout(&rollout).unwrap();
            assert_eq!((refusal.partial_output, refusal.tool_activity), expected);
        }
    }

    #[test]
    fn a_foreign_turn_start_cannot_advance_the_bound_rollout_marker() {
        let root = std::env::temp_dir().join(format!(
            "codex-foreign-turn-{:032x}",
            rand::random::<u128>()
        ));
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let path = root.join("rollout.jsonl");
        let cwd = root.join("work");
        let head = json!({"type": "session_meta", "payload": {"id": "bound", "cwd": cwd}});
        let original = format!(
            "{head}\n{}\n{}\n{}\n",
            started(T0, "first"),
            user(T0 + 1),
            refused(T0 + 2, "first")
        );
        let mut later = started(T0 + 3, "later");
        later["payload"]["thread_id"] = json!("other");
        fs::write(&path, format!("{original}{later}\n")).unwrap();
        let rollout = BoundRollout::bind(&root, root.clone(), path.clone(), "bound", &cwd).unwrap();
        let expected = rollout.current_refusal().unwrap();
        fs::write(&path, &original).unwrap();
        assert_eq!(rollout.current_refusal(), Some(expected));

        later["payload"]["thread_id"] = json!("bound");
        fs::write(&path, format!("{original}{later}\n")).unwrap();
        assert!(rollout.current_refusal().is_none());
        fs::write(&path, original).unwrap();
        assert!(rollout.current_refusal().is_none());
        drop(rollout);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_resume_lookup_rejects_a_duplicate_id_or_an_exhausted_budget() {
        const THREAD: &str = "00000000-0000-4000-8000-000000000001";
        let root =
            std::env::temp_dir().join(format!("codex-lookup-{:032x}", rand::random::<u128>()));
        fs::create_dir_all(root.join("2025/12/31")).unwrap();
        let root = root.canonicalize().unwrap();
        let old = root.join(format!(
            "2025/12/31/rollout-2025-12-31T12-00-00-{THREAD}.jsonl"
        ));
        fs::write(&old, "").unwrap();
        assert_eq!(find_resume_path(&root, THREAD, 4), Some(old));
        assert_eq!(find_resume_path(&root, THREAD, 3), None);

        fs::create_dir_all(root.join("2026/01/01")).unwrap();
        let duplicate = root.join(format!(
            "2026/01/01/rollout-2026-01-01T12-00-00-{THREAD}.jsonl"
        ));
        fs::write(duplicate, "").unwrap();
        assert_eq!(find_resume_path(&root, THREAD, 8), None);
        fs::remove_dir_all(root).unwrap();
    }

    // 2026-12-04T12:00:00Z
    pub(crate) const T0: u64 = 1_796_385_600;

    fn stamp(seconds: u64) -> String {
        chrono::DateTime::from_timestamp(seconds as i64, 0)
            .expect("fixture time is valid")
            .to_rfc3339()
    }

    pub(crate) fn event(seconds: u64, payload: Value) -> Value {
        json!({"timestamp": stamp(seconds), "type": "event_msg", "payload": payload})
    }

    pub(crate) fn item(seconds: u64, payload: Value) -> Value {
        json!({"timestamp": stamp(seconds), "type": "response_item", "payload": payload})
    }

    pub(crate) fn started(seconds: u64, turn: &str) -> Value {
        event(seconds, json!({"type": "task_started", "turn_id": turn}))
    }

    pub(crate) fn user(seconds: u64) -> Value {
        event(
            seconds,
            json!({"type": "user_message", "message": "fixture prompt"}),
        )
    }

    pub(crate) fn complete(seconds: u64, turn: &str, info: Option<Value>) -> Value {
        let mut payload =
            json!({"type": "task_complete", "turn_id": turn, "last_agent_message": null});
        if let Some(info) = info {
            payload["error"] = json!({"message": "fixture", "codex_error_info": info});
        }
        event(seconds, payload)
    }

    pub(crate) fn refused(seconds: u64, turn: &str) -> Value {
        complete(seconds, turn, Some(json!(USAGE_LIMIT_EXCEEDED)))
    }

    pub(crate) fn token_count(seconds: u64, used: f64, minutes: i64, resets: Option<i64>) -> Value {
        event(
            seconds,
            json!({"type": "token_count", "info": null, "rate_limits": {
                "limit_id": "codex",
                "primary": {"used_percent": used, "window_minutes": minutes, "resets_at": resets},
                "secondary": null,
                "credits": {"has_credits": false, "unlimited": false, "balance": "0"},
                "spend_control_reached": null,
                "plan_type": "plus"
            }}),
        )
    }

    fn at(value: &Value) -> Option<u64> {
        let stamp = value.get("timestamp")?.as_str()?;
        chrono::DateTime::parse_from_rfc3339(stamp)
            .ok()
            .and_then(|time| u64::try_from(time.timestamp_millis()).ok())
    }

    fn scan(rows: &[Value]) -> Vec<CodexRefusal> {
        let mut scan = CodexRefusalScan::default();
        scan.feed(
            &json!({"type": "session_meta", "payload": {"id": "thread"}}),
            None,
        );
        for row in rows {
            scan.feed(row, at(row));
        }
        scan.take().into_iter().collect()
    }

    #[test]
    fn a_typed_refusal_of_a_known_prompt_is_clean_and_has_no_reset() {
        let found = scan(&[
            started(T0, "turn-1"),
            user(T0 + 1),
            refused(T0 + 2, "turn-1"),
        ]);
        assert_eq!(
            found,
            vec![CodexRefusal {
                turn_id: "turn-1".into(),
                at: (T0 + 2) * 1_000,
                started_at: T0 * 1_000,
                window: LimitWindow::Unknown,
                resets_at: None,
                prompt_known: true,
                tool_activity: false,
                partial_output: false,
            }]
        );
    }

    #[test]
    fn the_v2_aliases_are_read() {
        let found = scan(&[
            event(T0, json!({"type": "turn_started", "turn_id": "t"})),
            user(T0 + 1),
            event(
                T0 + 2,
                json!({"type": "turn_complete", "turn_id": "t",
                    "error": {"message": "x", "codex_error_info": USAGE_LIMIT_EXCEEDED}}),
            ),
        ]);
        assert_eq!(found.len(), 1);
        assert!(found[0].prompt_known);
    }

    #[test]
    fn rate_limits_transport_errors_and_healthy_turns_never_trigger() {
        for info in [
            json!("rate_limit_exceeded"),
            json!({"http_connection_failed": {"http_status_code": 429}}),
            json!({"response_too_many_failed_attempts": {"http_status_code": 429}}),
            json!({"response_stream_disconnected": {"http_status_code": 429}}),
            json!("server_overloaded"),
            json!("api_key_spend_limit_exceeded"),
            json!("usageLimitExceeded"),
            json!({"usage_limit_exceeded": {}}),
            json!("other"),
        ] {
            let rows = [
                started(T0, "t"),
                user(T0 + 1),
                complete(T0 + 2, "t", Some(info.clone())),
            ];
            assert!(scan(&rows).is_empty(), "{info} must not trigger");
        }
        assert!(scan(&[started(T0, "t"), user(T0 + 1), complete(T0 + 2, "t", None)]).is_empty());
        // A matched abort with this same typed error is also notice-only.
        let aborted = event(
            T0 + 2,
            json!({"type": "turn_aborted", "turn_id": "t", "reason": "interrupted",
                "error": {"message": "x", "codex_error_info": USAGE_LIMIT_EXCEEDED}}),
        );
        assert_eq!(scan(&[started(T0, "t"), user(T0 + 1), aborted]).len(), 1);
        // A refusal in another record type is not read.
        let wrong = item(
            T0 + 2,
            json!({"type": "task_complete", "turn_id": "t",
            "error": {"codex_error_info": USAGE_LIMIT_EXCEEDED}}),
        );
        assert!(scan(&[started(T0, "t"), user(T0 + 1), wrong]).is_empty());
    }

    #[test]
    fn a_refusal_without_a_turn_id_is_dropped() {
        let payload = json!({"type": "task_complete",
            "error": {"message": "x", "codex_error_info": USAGE_LIMIT_EXCEEDED}});
        assert!(scan(&[started(T0, "t"), user(T0 + 1), event(T0 + 2, payload)]).is_empty());
    }

    #[test]
    fn the_reset_comes_only_from_an_exhausted_window_of_the_same_turn() {
        let resets = (T0 + 3_600) as i64;
        let with_reset = scan(&[
            started(T0, "turn-1"),
            user(T0 + 1),
            token_count(T0 + 1, 100.0, 300, Some(resets)),
            refused(T0 + 2, "turn-1"),
        ]);
        assert_eq!(with_reset[0].resets_at, Some(resets as u64 * 1_000));
        assert_eq!(with_reset[0].window, LimitWindow::Session);
        // Weekly window.
        let weekly = scan(&[
            started(T0, "turn-1"),
            token_count(T0 + 1, 104.0, 10_080, Some(resets)),
            refused(T0 + 2, "turn-1"),
        ]);
        assert_eq!(weekly[0].window, LimitWindow::Weekly);
        // A window below 100 %, no reset, a reset in the past, or a reset
        // from an earlier turn gives an unknown reset.
        for rows in [
            vec![
                started(T0, "turn-1"),
                token_count(T0 + 1, 99.0, 300, Some(resets)),
                refused(T0 + 2, "turn-1"),
            ],
            vec![
                started(T0, "turn-1"),
                token_count(T0 + 1, 100.0, 300, None),
                refused(T0 + 2, "turn-1"),
            ],
            vec![
                started(T0, "turn-1"),
                token_count(T0 + 1, 100.0, 300, Some(T0 as i64 - 10)),
                refused(T0 + 2, "turn-1"),
            ],
            vec![
                started(T0 - 60, "turn-0"),
                token_count(T0 - 59, 100.0, 300, Some(resets)),
                complete(T0 - 58, "turn-0", None),
                started(T0, "turn-1"),
                refused(T0 + 2, "turn-1"),
            ],
        ] {
            let found = scan(&rows);
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].resets_at, None);
            assert_eq!(found[0].window, LimitWindow::Unknown);
        }
    }

    #[test]
    fn a_tool_call_without_output_marks_tool_activity() {
        for kind in [
            "function_call",
            "custom_tool_call",
            "local_shell_call",
            "web_search_call",
            "image_generation_call",
            "tool_search_call",
            "tool_search_output",
            "function_call_output",
            "some_future_item",
        ] {
            let found = scan(&[
                started(T0, "turn-1"),
                user(T0 + 1),
                item(T0 + 1, json!({"type": kind, "call_id": "c1"})),
                refused(T0 + 2, "turn-1"),
            ]);
            assert!(found[0].tool_activity, "{kind}");
            assert!(!found[0].partial_output, "{kind}");
            assert!(found[0].prompt_known, "{kind}");
        }
        for kind in [
            "exec_command_end",
            "patch_apply_end",
            "mcp_tool_call_end",
            "unknown_event",
        ] {
            let found = scan(&[
                started(T0, "turn-1"),
                user(T0 + 1),
                event(T0 + 1, json!({"type": kind})),
                refused(T0 + 2, "turn-1"),
            ]);
            assert!(found[0].tool_activity, "{kind}");
        }
        let found = scan(&[
            started(T0, "turn-1"),
            user(T0 + 1),
            event(
                T0 + 1,
                json!({"type": "item_completed", "thread_id": "thread", "turn_id": "turn-1", "item": {"type": "CommandExecution"}}),
            ),
            refused(T0 + 2, "turn-1"),
        ]);
        assert!(found[0].tool_activity);
    }

    #[test]
    fn reasoning_and_context_are_neutral_and_paginated_prompts_count() {
        let found = scan(&[
            started(T0, "turn-1"),
            item(
                T0,
                json!({"type": "message", "role": "developer", "content": []}),
            ),
            item(
                T0,
                json!({"type": "message", "role": "user", "content": []}),
            ),
            event(
                T0 + 1,
                json!({"type": "item_completed", "thread_id": "thread", "turn_id": "turn-1", "item": {"type": "UserMessage"}}),
            ),
            item(T0 + 1, json!({"type": "reasoning", "summary": []})),
            event(T0 + 1, json!({"type": "agent_reasoning", "text": "x"})),
            refused(T0 + 2, "turn-1"),
        ]);
        assert_eq!(found.len(), 1);
        assert!(found[0].prompt_known);
        assert!(!found[0].tool_activity);
        assert!(!found[0].partial_output);
        // A user role response item alone is context, not a prompt.
        let context_only = scan(&[
            started(T0, "turn-1"),
            item(
                T0,
                json!({"type": "message", "role": "user", "content": []}),
            ),
            refused(T0 + 2, "turn-1"),
        ]);
        assert!(!context_only[0].prompt_known);
    }

    #[test]
    fn assistant_output_marks_partial_output() {
        for row in [
            item(
                T0 + 1,
                json!({"type": "message", "role": "assistant", "content": []}),
            ),
            event(T0 + 1, json!({"type": "agent_message", "message": "x"})),
            event(
                T0 + 1,
                json!({"type": "item_completed", "thread_id": "thread", "turn_id": "turn-1", "item": {"type": "AgentMessage"}}),
            ),
        ] {
            let found = scan(&[
                started(T0, "turn-1"),
                user(T0 + 1),
                row,
                refused(T0 + 2, "turn-1"),
            ]);
            assert!(found[0].partial_output);
            assert!(!found[0].tool_activity);
        }
    }

    #[test]
    fn a_late_refusal_does_not_consume_a_newer_turn() {
        let rows = [
            started(T0, "old"),
            started(T0 + 1, "new"),
            refused(T0 + 2, "old"),
        ];
        assert!(scan(&rows).is_empty());
        let mut rows = rows.to_vec();
        rows.push(refused(T0 + 3, "new"));
        assert_eq!(scan(&rows)[0].turn_id, "new");
        assert!(scan(&[refused(T0, "orphan")]).is_empty());
    }

    #[test]
    fn a_later_turn_in_the_same_read_answers_the_refusal() {
        assert!(scan(&[
            started(T0, "turn-1"),
            user(T0 + 1),
            refused(T0 + 2, "turn-1"),
            started(T0 + 60, "turn-2"),
        ])
        .is_empty());
        // In two reads, the first read already reported it.
        let mut state = CodexRefusalScan::default();
        for row in [
            started(T0, "turn-1"),
            user(T0 + 1),
            refused(T0 + 2, "turn-1"),
        ] {
            state.feed(&row, at(&row));
        }
        assert!(state.take().is_some());
        state.feed(&started(T0 + 60, "turn-2"), Some((T0 + 60) * 1_000));
        assert!(state.take().is_none());
    }
}
