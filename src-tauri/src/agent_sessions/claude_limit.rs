//! The usage limit refusal of a Claude Code pane, read from its transcript.
//!
//! When the subscription refuses a request at a usage limit, Claude Code
//! writes a synthetic assistant record to the transcript of the session:
//! `isApiErrorMessage: true`, `error: "rate_limit"`,
//! `apiError: "usage_limit_reached"`, and the limit in
//! `apiErrorParams.rate_limit_info` (`status: "rejected"`, `resetsAt` in Unix
//! seconds, `rateLimitType`). Halv reads that record to offer, or to start, a
//! continuation of the pane on another account or in Codex.
//!
//! The module also builds the short continuation context of a pane. It reads
//! the end of the transcript only, and it keeps the user prompts and the
//! assistant text. Tool calls, tool output, thinking, attachments and the
//! synthetic refusal never go into the context.

use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};

/// The largest part of a transcript, from its end, that Halv reads for the
/// refusal chain and for the continuation context.
pub(crate) const TRANSCRIPT_TAIL_BYTES: u64 = 2 * 1024 * 1024;

/// The refusal chain walk stops after this number of records.
const MAX_CHAIN_STEPS: usize = 4_096;

/// The context keeps this number of messages from the end.
const MAX_CONTEXT_MESSAGES: usize = 40;

/// The context clips each message to this number of characters. The UI
/// applies the smaller handoff limits.
const MAX_CONTEXT_MESSAGE_CHARS: usize = 4_000;

/// A cheap test before the JSON parse of a transcript line.
pub(super) const REFUSAL_MARKER: &str = "usage_limit_reached";

/// The usage window of a refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LimitWindow {
    /// `seven_day` and the model variants of it.
    Weekly,
    /// `five_hour`.
    Session,
    Unknown,
}

/// One usage limit refusal record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LimitRefusal {
    pub uuid: String,
    pub parent_uuid: Option<String>,
    /// Unix milliseconds of the record, when it has a valid timestamp.
    pub at: Option<u64>,
    pub window: LimitWindow,
    /// Unix milliseconds.
    pub resets_at: u64,
    /// `None` when the CLI did not write the field (older versions).
    pub failed_response_had_no_tool_call: Option<bool>,
}

/// Reads a usage limit refusal from one transcript record. Any other
/// record, a refusal of a subagent, or a refusal without a reset time gives
/// `None`.
pub(super) fn parse_refusal(value: &Value) -> Option<LimitRefusal> {
    let text = |key: &str| value.get(key).and_then(Value::as_str);
    if text("type") != Some("assistant")
        || value.get("isApiErrorMessage").and_then(Value::as_bool) != Some(true)
        || text("error") != Some("rate_limit")
        || text("apiError") != Some("usage_limit_reached")
        || value.get("isSidechain").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let info = value.pointer("/apiErrorParams/rate_limit_info")?;
    if info.get("status").and_then(Value::as_str) != Some("rejected") {
        return None;
    }
    let resets_at = info
        .get("resetsAt")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)?;
    // The CLI writes seconds. A value in milliseconds stays as it is.
    let resets_at = if resets_at < 100_000_000_000.0 {
        resets_at * 1_000.0
    } else {
        resets_at
    };
    if resets_at > 8.64e15 {
        return None;
    }
    let window = match info.get("rateLimitType").and_then(Value::as_str) {
        Some(kind) if kind.starts_with("seven_day") => LimitWindow::Weekly,
        Some("five_hour") => LimitWindow::Session,
        _ => LimitWindow::Unknown,
    };
    let uuid = text("uuid").filter(|uuid| !uuid.is_empty())?.to_string();
    Some(LimitRefusal {
        uuid,
        parent_uuid: text("parentUuid").map(str::to_string),
        at: record_at(value),
        window,
        resets_at: resets_at as u64,
        failed_response_had_no_tool_call: value
            .get("failedResponseHadNoToolCall")
            .and_then(Value::as_bool),
    })
}

/// Unix milliseconds of a transcript record.
pub(super) fn record_at(value: &Value) -> Option<u64> {
    let timestamp = value.get("timestamp")?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .and_then(|time| u64::try_from(time.timestamp_millis()).ok())
}

/// What the chain of records before a refusal tells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct RefusalChain {
    /// The chain reaches the user prompt of the refused turn.
    pub prompt_known: bool,
    /// A tool call or a tool result is between that prompt and the refusal.
    pub tool_activity: bool,
}

enum RecordKind {
    Prompt,
    Tool,
    Other,
}

fn content_parts(value: &Value) -> Option<&Vec<Value>> {
    value.pointer("/message/content").and_then(Value::as_array)
}

fn has_part(value: &Value, kind: &str) -> bool {
    content_parts(value).is_some_and(|parts| {
        parts
            .iter()
            .any(|part| part.get("type").and_then(Value::as_str) == Some(kind))
    })
}

/// The text of a user prompt record, or `None` for any other record.
fn prompt_text(value: &Value) -> Option<String> {
    if value.get("type").and_then(Value::as_str) != Some("user")
        || value.get("isMeta").and_then(Value::as_bool) == Some(true)
        || value.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || value
            .get("promptId")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        || has_part(value, "tool_result")
    {
        return None;
    }
    let content = value.pointer("/message/content")?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let text = text.trim();
    // Slash commands and local shell commands are not requests to the model.
    if text.is_empty()
        || text.starts_with("<command-")
        || text.starts_with("<local-command-")
        || text.starts_with("<bash-")
    {
        return None;
    }
    Some(text.to_string())
}

fn classify(value: &Value) -> RecordKind {
    match value.get("type").and_then(Value::as_str) {
        Some("user") if has_part(value, "tool_result") => RecordKind::Tool,
        Some("user") if prompt_text(value).is_some() => RecordKind::Prompt,
        Some("assistant") if has_part(value, "tool_use") => RecordKind::Tool,
        _ => RecordKind::Other,
    }
}

/// Follows `parentUuid` from the refusal back to the user prompt of the
/// refused turn. `rows` are the records at the end of the transcript.
pub(crate) fn refusal_chain(rows: &[Value], refusal: &LimitRefusal) -> RefusalChain {
    let by_uuid = rows
        .iter()
        .filter_map(|row| Some((row.get("uuid")?.as_str()?, row)))
        .collect::<HashMap<_, _>>();
    let mut chain = RefusalChain::default();
    let mut parent = refusal.parent_uuid.clone();
    for _ in 0..MAX_CHAIN_STEPS {
        let Some(record) = parent.as_deref().and_then(|uuid| by_uuid.get(uuid)) else {
            // The chain leaves the part that Halv read. The prompt is unknown.
            return chain;
        };
        match classify(record) {
            RecordKind::Prompt => {
                chain.prompt_known = true;
                return chain;
            }
            RecordKind::Tool => chain.tool_activity = true,
            RecordKind::Other => {}
        }
        parent = record
            .get("parentUuid")
            .and_then(Value::as_str)
            .map(str::to_string);
    }
    chain
}

/// Reads the complete JSON records in the last `max_bytes` of a transcript.
/// A partial first or last line is dropped.
pub(crate) fn read_tail_rows(path: &Path, max_bytes: u64) -> io::Result<Vec<Value>> {
    let (mut file, length) = super::claude::open_transcript(path)?;
    let start = length.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start))?;
    let mut buffer = Vec::new();
    file.take(max_bytes).read_to_end(&mut buffer)?;
    let text = String::from_utf8_lossy(&buffer);
    // A valid JSON object without its newline may still be in flight.
    let complete_end = text.rfind('\n').map_or(0, |end| end + 1);
    let mut lines = text[..complete_end].split_terminator('\n');
    if start > 0 {
        lines.next();
    }
    Ok(lines
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect())
}

/// One message of the continuation context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LimitContextMessage {
    pub role: &'static str,
    pub content: String,
}

/// The continuation context of a pane at its usage limit.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalLimitContext {
    /// User prompts and assistant text, oldest first.
    pub messages: Vec<LimitContextMessage>,
    /// The agent used a tool after the last user prompt.
    pub tool_activity: bool,
}

fn clip(text: &str) -> String {
    match text.char_indices().nth(MAX_CONTEXT_MESSAGE_CHARS) {
        Some((end, _)) => text[..end].to_string(),
        None => text.to_string(),
    }
}

/// Correlates a handoff with the current refusal, not the latest user text in
/// the file. A later main-chain turn or an ambiguous parent chain invalidates
/// the handoff. Include only ancestors of the refusal in the context.
pub(super) fn context_for_current_refusal(
    rows: &[Value],
    cli_session_id: &str,
    refusal_uuid: &str,
    session_started_at: u64,
    now: u64,
) -> Option<TerminalLimitContext> {
    let mut rows = rows
        .iter()
        .filter(|row| {
            row.get("sessionId").and_then(Value::as_str) == Some(cli_session_id)
                && row.get("isSidechain").and_then(Value::as_bool) != Some(true)
                && row.get("isMeta").and_then(Value::as_bool) != Some(true)
                && matches!(
                    row.get("type").and_then(Value::as_str),
                    Some("user" | "assistant" | "attachment")
                )
        })
        .collect::<Vec<_>>();
    let tail = rows.iter().rfind(|row| {
        matches!(
            row.get("type").and_then(Value::as_str),
            Some("user" | "assistant")
        )
    })?;
    let refusal = parse_refusal(tail)?;
    if refusal.uuid != refusal_uuid
        || !refusal
            .at
            .is_some_and(|at| (session_started_at..=now).contains(&at))
        || refusal.resets_at <= now
    {
        return None;
    }
    let mut by_uuid = HashMap::new();
    for row in rows.drain(..) {
        if let Some(id) = row.get("uuid").and_then(Value::as_str) {
            if by_uuid.insert(id, row).is_some() {
                return None;
            }
        }
    }
    let mut parent = refusal.parent_uuid.as_deref();
    let mut chain = Vec::new();
    let mut prompt_known = false;
    let mut tool_activity = refusal.failed_response_had_no_tool_call == Some(false);
    for _ in 0..MAX_CHAIN_STEPS {
        let Some(row) = parent.and_then(|id| by_uuid.remove(id)) else {
            break;
        };
        if !prompt_known {
            match classify(row) {
                RecordKind::Prompt => prompt_known = true,
                RecordKind::Tool => tool_activity = true,
                RecordKind::Other => {}
            }
        }
        chain.push(row);
        parent = row.get("parentUuid").and_then(Value::as_str);
    }
    if !prompt_known {
        return None;
    }
    let mut context = limit_context(chain.into_iter().rev());
    context.tool_activity |= tool_activity;
    Some(context)
}

/// Builds the context from the records at the end of a transcript.
pub(crate) fn limit_context<'a>(rows: impl IntoIterator<Item = &'a Value>) -> TerminalLimitContext {
    let mut context = TerminalLimitContext::default();
    for row in rows {
        if row.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || row.get("isApiErrorMessage").and_then(Value::as_bool) == Some(true)
            || row.get("isMeta").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        match row.get("type").and_then(Value::as_str) {
            Some("user") => {
                if has_part(row, "tool_result") {
                    context.tool_activity = true;
                } else if let Some(text) = prompt_text(row) {
                    context.messages.push(LimitContextMessage {
                        role: "user",
                        content: clip(&text),
                    });
                    context.tool_activity = false;
                }
            }
            Some("assistant") => {
                if row.pointer("/message/model").and_then(Value::as_str) == Some("<synthetic>") {
                    continue;
                }
                let Some(parts) = content_parts(row) else {
                    continue;
                };
                if has_part(row, "tool_use") {
                    context.tool_activity = true;
                }
                let text = parts
                    .iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n");
                let text = text.trim();
                if !text.is_empty() {
                    context.messages.push(LimitContextMessage {
                        role: "assistant",
                        content: clip(text),
                    });
                }
            }
            _ => {}
        }
    }
    let extra = context.messages.len().saturating_sub(MAX_CONTEXT_MESSAGES);
    context.messages.drain(..extra);
    context
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    // Synthetic records with the shape of Claude Code 2.1.316 to 2.1.332.
    // No record comes from a real transcript.
    pub(crate) fn prompt(uuid: &str, parent: Option<&str>, text: &str) -> Value {
        json!({
            "type": "user",
            "uuid": uuid,
            "parentUuid": parent,
            "promptId": format!("prompt-{uuid}"),
            "isSidechain": false,
            "timestamp": "2026-12-04T12:00:00.000Z",
            "message": { "role": "user", "content": text },
        })
    }

    pub(crate) fn attachment(uuid: &str, parent: &str) -> Value {
        json!({
            "type": "attachment",
            "uuid": uuid,
            "parentUuid": parent,
            "attachment": { "type": "todo_reminder", "content": [] },
        })
    }

    pub(crate) fn assistant_text(uuid: &str, parent: &str, text: &str) -> Value {
        json!({
            "type": "assistant",
            "uuid": uuid,
            "parentUuid": parent,
            "message": {
                "role": "assistant",
                "model": "claude-fixture",
                "content": [
                    { "type": "thinking", "thinking": "THINKING-FIXTURE" },
                    { "type": "text", "text": text },
                ],
            },
        })
    }

    pub(crate) fn tool_use(uuid: &str, parent: &str) -> Value {
        json!({
            "type": "assistant",
            "uuid": uuid,
            "parentUuid": parent,
            "message": {
                "role": "assistant",
                "model": "claude-fixture",
                "content": [{ "type": "tool_use", "id": "toolu_1", "name": "Bash", "input": { "command": "cat secrets.env" } }],
            },
        })
    }

    pub(crate) fn tool_result(uuid: &str, parent: &str) -> Value {
        json!({
            "type": "user",
            "uuid": uuid,
            "parentUuid": parent,
            "promptId": "prompt-tool",
            "message": {
                "role": "user",
                "content": [{ "type": "tool_result", "tool_use_id": "toolu_1", "content": "TOKEN=sk-fixture-not-a-secret" }],
            },
        })
    }

    pub(crate) fn refusal(
        uuid: &str,
        parent: &str,
        kind: &str,
        no_tool_call: Option<bool>,
    ) -> Value {
        let mut value = json!({
            "type": "assistant",
            "uuid": uuid,
            "parentUuid": parent,
            "isSidechain": false,
            "isApiErrorMessage": true,
            "error": "rate_limit",
            "apiError": "usage_limit_reached",
            "apiErrorStatus": 429,
            "timestamp": "2026-12-04T12:00:05.000Z",
            "apiErrorParams": {
                "rate_limit_info": {
                    "status": "rejected",
                    "resetsAt": 1_796_817_600,
                    "rateLimitType": kind,
                    "overageStatus": "rejected",
                    "overageDisabledReason": "org_level_disabled",
                },
            },
            "message": {
                "role": "assistant",
                "model": "<synthetic>",
                "content": [{ "type": "text", "text": "You've hit your weekly limit · resets Dec 9, 12pm" }],
            },
        });
        if let Some(flag) = no_tool_call {
            value["failedResponseHadNoToolCall"] = json!(flag);
        }
        value
    }

    #[test]
    fn a_refusal_record_gives_its_window_reset_and_flags() {
        let value = refusal("r", "a", "seven_day", Some(true));
        let parsed = parse_refusal(&value).expect("refusal");
        assert_eq!(parsed.uuid, "r");
        assert_eq!(parsed.parent_uuid.as_deref(), Some("a"));
        assert_eq!(parsed.window, LimitWindow::Weekly);
        assert_eq!(parsed.resets_at, 1_796_817_600_000);
        assert_eq!(parsed.at, Some(1_796_385_605_000));
        assert_eq!(parsed.failed_response_had_no_tool_call, Some(true));

        let five_hour = parse_refusal(&refusal("r", "a", "five_hour", None)).unwrap();
        assert_eq!(five_hour.window, LimitWindow::Session);
        assert_eq!(five_hour.failed_response_had_no_tool_call, None);
        let opus = parse_refusal(&refusal("r", "a", "seven_day_opus", None)).unwrap();
        assert_eq!(opus.window, LimitWindow::Weekly);
        let other = parse_refusal(&refusal("r", "a", "overage", None)).unwrap();
        assert_eq!(other.window, LimitWindow::Unknown);
    }

    #[test]
    fn other_errors_and_subagent_refusals_are_not_refusals() {
        let base = refusal("r", "a", "seven_day", Some(true));
        for (pointer, replacement) in [
            ("/isApiErrorMessage", json!(false)),
            ("/error", json!("server_error")),
            ("/apiError", json!("overloaded")),
            ("/isSidechain", json!(true)),
            ("/type", json!("user")),
            ("/apiErrorParams/rate_limit_info/status", json!("allowed")),
            ("/apiErrorParams/rate_limit_info/resetsAt", json!(null)),
            ("/uuid", json!("")),
        ] {
            let mut value = base.clone();
            *value.pointer_mut(pointer).expect(pointer) = replacement;
            assert_eq!(parse_refusal(&value), None, "{pointer}");
        }
        assert_eq!(parse_refusal(&prompt("p", None, "hi")), None);
    }

    #[test]
    fn the_chain_finds_the_prompt_across_attachments() {
        let rows = vec![
            prompt("p", None, "Add a flag"),
            attachment("a1", "p"),
            attachment("a2", "a1"),
            refusal("r", "a2", "seven_day", Some(true)),
        ];
        let parsed = parse_refusal(&rows[3]).unwrap();
        assert_eq!(
            refusal_chain(&rows, &parsed),
            RefusalChain {
                prompt_known: true,
                tool_activity: false
            }
        );
    }

    #[test]
    fn the_chain_reports_tool_activity_in_the_refused_turn() {
        let rows = vec![
            prompt("p", None, "Run the tests"),
            tool_use("t", "p"),
            tool_result("tr", "t"),
            refusal("r", "tr", "seven_day", Some(true)),
        ];
        let parsed = parse_refusal(&rows[3]).unwrap();
        assert_eq!(
            refusal_chain(&rows, &parsed),
            RefusalChain {
                prompt_known: true,
                tool_activity: true
            }
        );
    }

    #[test]
    fn a_chain_that_leaves_the_tail_has_no_known_prompt() {
        let rows = vec![
            attachment("a1", "outside"),
            refusal("r", "a1", "seven_day", Some(true)),
        ];
        let parsed = parse_refusal(&rows[1]).unwrap();
        assert!(!refusal_chain(&rows, &parsed).prompt_known);
        // A loop in the chain ends at the step limit.
        let looped = vec![
            attachment("a1", "a2"),
            attachment("a2", "a1"),
            refusal("r", "a1", "seven_day", None),
        ];
        let parsed = parse_refusal(&looped[2]).unwrap();
        assert!(!refusal_chain(&looped, &parsed).prompt_known);
    }

    #[test]
    fn the_context_keeps_prompts_and_text_only() {
        let rows = vec![
            prompt("p1", None, "Add a --dry-run flag to scripts/deploy.sh"),
            assistant_text("a1", "p1", "Done. The flag skips the upload."),
            prompt("cmd", Some("a1"), "<command-name>/clear</command-name>"),
            prompt("p2", Some("a1"), "Now add a test for it"),
            tool_use("t", "p2"),
            tool_result("tr", "t"),
            json!({ "type": "attachment", "uuid": "at", "parentUuid": "tr", "attachment": { "type": "file", "content": "ATTACHMENT-FIXTURE" } }),
            refusal("r", "at", "seven_day", Some(false)),
        ];
        let context = limit_context(&rows);
        assert_eq!(
            context.messages,
            vec![
                LimitContextMessage {
                    role: "user",
                    content: "Add a --dry-run flag to scripts/deploy.sh".to_string()
                },
                LimitContextMessage {
                    role: "assistant",
                    content: "Done. The flag skips the upload.".to_string()
                },
                LimitContextMessage {
                    role: "user",
                    content: "Now add a test for it".to_string()
                },
            ]
        );
        assert!(context.tool_activity);
        let text = serde_json::to_string(&context).unwrap();
        for secret in [
            "sk-fixture",
            "secrets.env",
            "THINKING-FIXTURE",
            "ATTACHMENT-FIXTURE",
            "You've hit your",
            "/clear",
        ] {
            assert!(!text.contains(secret), "{secret}");
        }
    }

    #[test]
    fn a_new_prompt_clears_the_tool_activity_of_the_context() {
        let rows = vec![
            prompt("p1", None, "Run it"),
            tool_use("t", "p1"),
            tool_result("tr", "t"),
            prompt("p2", Some("tr"), "Summarize"),
            refusal("r", "p2", "five_hour", Some(true)),
        ];
        let context = limit_context(&rows);
        assert!(!context.tool_activity);
        assert_eq!(context.messages.last().unwrap().content, "Summarize");
    }

    #[test]
    fn the_context_clips_long_messages_and_keeps_the_last_ones() {
        let long = "é".repeat(MAX_CONTEXT_MESSAGE_CHARS + 50);
        let mut rows = vec![prompt("long", None, &long)];
        for index in 0..(MAX_CONTEXT_MESSAGES + 5) {
            rows.push(prompt(
                &format!("p{index}"),
                None,
                &format!("request {index}"),
            ));
        }
        let context = limit_context(&rows);
        assert_eq!(context.messages.len(), MAX_CONTEXT_MESSAGES);
        assert_eq!(context.messages[0].content, "request 5");
        let only_long = limit_context(&rows[..1]);
        assert_eq!(
            only_long.messages[0].content.chars().count(),
            MAX_CONTEXT_MESSAGE_CHARS
        );
    }

    #[test]
    fn only_the_current_refusal_supplies_handoff_context() {
        let in_session = |mut row: Value| {
            row["sessionId"] = json!("cli-a");
            row
        };
        let rows = vec![
            in_session(prompt("prior", None, "Earlier request")),
            in_session(prompt("ask", Some("prior"), "Refused request")),
            in_session(tool_use("tool", "ask")),
            in_session(tool_result("result", "tool")),
            in_session(attachment("attach", "result")),
            in_session(refusal("refused", "attach", "seven_day", Some(false))),
        ];
        let start = 1_796_385_600_000;
        let now = start + 6_000;
        let get = |rows: &[Value], cli: &str, id: &str, started_at, now| {
            context_for_current_refusal(rows, cli, id, started_at, now)
        };
        let context = get(&rows, "cli-a", "refused", start, now).unwrap();
        assert!(context.tool_activity);
        let included = context
            .messages
            .iter()
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>();
        assert_eq!(included, ["Earlier request", "Refused request"]);
        assert!(get(&rows, "cli-b", "refused", start, now).is_none());
        assert!(get(&rows, "cli-a", "other", start, now).is_none());
        assert!(get(&rows, "cli-a", "refused", now, now).is_none());
        assert!(get(&rows, "cli-a", "refused", start, 1_796_817_600_000).is_none());
        let mut advanced = rows;
        advanced.push(in_session(prompt(
            "new",
            Some("refused"),
            "Unrelated request",
        )));
        assert!(get(&advanced, "cli-a", "refused", start, now).is_none());
    }

    #[test]
    fn the_tail_reader_drops_partial_lines() {
        let root =
            std::env::temp_dir().join(format!("halv-claude-limit-tail-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("tail.jsonl");
        let first = serde_json::to_string(&prompt("p1", None, "first")).unwrap();
        let second = serde_json::to_string(&prompt("p2", None, "second")).unwrap();
        std::fs::write(&path, format!("{first}\n{second}\n{{\"partial\":")).unwrap();
        let all = read_tail_rows(&path, TRANSCRIPT_TAIL_BYTES).unwrap();
        assert_eq!(all.len(), 2);
        // A window that starts inside the first line drops that line.
        let window = (second.len() + 20) as u64;
        let tail = read_tail_rows(&path, window).unwrap();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0]["uuid"], "p2");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
