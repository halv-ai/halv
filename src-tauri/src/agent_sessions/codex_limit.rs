//! Usage limit refusals in the rollout of a Codex terminal pane.
//!
//! Codex CLI 0.174 (`codex-rs/protocol`, `codex-rs/history`) writes one
//! JSON record per line: `{"timestamp", "type", "payload"}`. A turn starts
//! with `event_msg` `task_started` and ends with `event_msg` `task_complete`
//! (serde also accepts `turn_started` and `turn_complete`). A refused turn
//! keeps its terminal error in `task_complete.error`:
//! `{"message": …, "codex_error_info": "usage_limit_exceeded"}`. The live
//! `error` event does not go into the rollout. `rate_limit_exceeded` (a 429)
//! and the spend limits of API keys are other errors, and Halv ignores them.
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
use std::{io, path::Path};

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

/// True when a `task_complete` payload holds a subscription usage limit.
pub(super) fn is_usage_limit_refusal(payload: &Value) -> bool {
    payload["error"]["message"].is_string()
        && payload
            .get("error")
            .and_then(|error| error.get("codex_error_info"))
            .and_then(Value::as_str)
            == Some(USAGE_LIMIT_EXCEEDED)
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

/// Recheck the exact refused turn without reading unbounded history. If its
/// start is outside the tail or a record is incomplete, do not restore it.
pub(super) fn rollout_refusal_is_current(
    path: &Path,
    thread_id: &str,
    turn_id: &str,
    refused_at: Option<u64>,
) -> io::Result<bool> {
    use std::io::{BufRead, Read, Seek, SeekFrom};
    let (file, length) = super::claude::open_transcript(path)?;
    let mut reader = io::BufReader::new(file);
    let mut header = String::new();
    reader
        .by_ref()
        .take(ROLLOUT_TAIL_BYTES)
        .read_line(&mut header)?;
    let Ok(header) = serde_json::from_str::<Value>(&header) else {
        return Ok(false);
    };
    if text(&header, "type") != Some("session_meta")
        || text(&header["payload"], "id") != Some(thread_id)
    {
        return Ok(false);
    }
    let mut scan = CodexRefusalScan::default();
    scan.feed(&header, None);
    let start = length.saturating_sub(ROLLOUT_TAIL_BYTES);
    reader.seek(SeekFrom::Start(start))?;
    let mut reader = reader.take(ROLLOUT_TAIL_BYTES);
    let mut line = String::new();
    if start > 0 {
        reader.read_line(&mut line)?;
    }
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        if !line.ends_with('\n') {
            return Ok(false);
        }
        if let Ok(value) = serde_json::from_str::<Value>(&line) {
            scan.feed(&value, record_at(&value));
        } else {
            scan.break_chain();
        }
    }
    Ok(scan.thread_id() == Some(thread_id)
        && scan
            .take()
            .is_some_and(|refusal| refusal.turn_id == turn_id && Some(refusal.at) == refused_at))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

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
