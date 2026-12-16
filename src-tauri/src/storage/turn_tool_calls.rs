//! The commands and tool calls of the chat turns (migration
//! 0063_turn_tool_calls). The transcript shows them with the user message of
//! their turn, also after a new turn starts and after the app restarts.
//!
//! Rules:
//! - A row belongs to the user message that its turn answers. When Halv
//!   deletes that message, or deletes its reply for a retry, it deletes the
//!   row.
//! - A row keeps only the end of a long output and the start of a long
//!   command.
//! - A row can stay `running` when the turn stops before the call ends. The
//!   window shows such a call as interrupted.

use super::{now_string, Storage, StorageError, StorageResult};
use crate::exec::apply_patch::PatchFileChange;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::borrow::Cow;

pub(super) const MIGRATION_TURN_TOOL_CALLS: &str = "0063_turn_tool_calls";

/// The maximum number of characters that a row keeps of one output. The
/// transcript loads the rows of all the turns, so this limit is lower than
/// the limit of a live card.
pub(crate) const SAVED_OUTPUT_TAIL_CHARS: usize = 4_000;

/// The maximum number of characters that a row keeps of one command. A shell
/// command can contain a full file.
const SAVED_COMMAND_CHARS: usize = 4_000;

/// The start, or an update, of one tool call.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ToolCallStart<'a> {
    pub conversation_id: &'a str,
    pub turn_id: &'a str,
    pub anchor_message_id: &'a str,
    pub call_id: &'a str,
    pub tool_kind: Option<&'a str>,
    pub command: Option<&'a str>,
    pub cwd: Option<&'a str>,
    pub status: Option<&'a str>,
    pub justification: Option<&'a str>,
    pub warning: Option<&'a str>,
    pub file_changes: Option<&'a [PatchFileChange]>,
}

/// The result of one tool call.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ToolCallFinish<'a> {
    pub conversation_id: &'a str,
    pub turn_id: &'a str,
    pub call_id: &'a str,
    pub status: Option<&'a str>,
    pub tail: &'a str,
    pub exit_code: Option<i32>,
    pub wall_time_ms: Option<u64>,
    pub truncated_output: bool,
    pub rtk_route: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnToolCall {
    pub turn_id: String,
    pub anchor_message_id: String,
    pub call_id: String,
    pub tool_kind: String,
    pub command: String,
    pub cwd: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub justification: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_changes: Option<Vec<PatchFileChange>>,
    pub tail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wall_time_ms: Option<i64>,
    pub truncated_output: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rtk_route: Option<String>,
    pub created_at: String,
}

pub(super) fn apply_turn_tool_calls_migration(connection: &Connection) -> StorageResult<()> {
    // `id` keeps the order in which the calls started.
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS turn_tool_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            anchor_message_id TEXT NOT NULL,
            call_id TEXT NOT NULL,
            tool_kind TEXT NOT NULL,
            command TEXT NOT NULL,
            cwd TEXT NOT NULL,
            status TEXT NOT NULL,
            justification TEXT NULL,
            warning TEXT NULL,
            file_changes_json TEXT NULL,
            tail TEXT NOT NULL DEFAULT '',
            exit_code INTEGER NULL,
            wall_time_ms INTEGER NULL,
            truncated_output INTEGER NOT NULL DEFAULT 0
                CHECK (truncated_output IN (0, 1)),
            rtk_route TEXT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (conversation_id, turn_id, call_id),
            FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_turn_tool_calls_anchor
            ON turn_tool_calls(conversation_id, anchor_message_id);",
    )?;
    connection.execute(
        "INSERT OR IGNORE INTO migrations (version, applied_at) VALUES (?1, ?2)",
        params![MIGRATION_TURN_TOOL_CALLS, now_string()],
    )?;
    Ok(())
}

pub(super) fn delete_tool_calls_of_user_message(
    connection: &Connection,
    conversation_id: &str,
    user_message_id: &str,
) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM turn_tool_calls
         WHERE conversation_id = ?1 AND anchor_message_id = ?2",
        params![conversation_id, user_message_id],
    )?;
    Ok(())
}

/// The first `limit` characters of `text`, with an ellipsis if it is longer.
fn keep_head(text: &str, limit: usize) -> Cow<'_, str> {
    match text.char_indices().nth(limit) {
        Some((end, _)) => Cow::Owned(format!("{}…", &text[..end])),
        None => Cow::Borrowed(text),
    }
}

/// Keeps the last `limit` characters of `text` and tells if it removed some.
pub(crate) fn keep_tail(text: &mut String, limit: usize) -> bool {
    // A string has no more characters than bytes.
    if text.len() <= limit {
        return false;
    }
    let Some((start, _)) = text.char_indices().rev().nth(limit.saturating_sub(1)) else {
        return false;
    };
    if start == 0 {
        return false;
    }
    text.drain(..start);
    true
}

impl Storage {
    /// Saves the start of a tool call. A later event of the same call updates
    /// the row and keeps the values that the event does not have.
    pub(crate) fn save_tool_call(&self, call: ToolCallStart<'_>) -> StorageResult<()> {
        let file_changes_json = call
            .file_changes
            .map(serde_json::to_string)
            .transpose()
            .map_err(|error| StorageError::Validation(error.to_string()))?;
        let command = call
            .command
            .map(|command| keep_head(command, SAVED_COMMAND_CHARS));
        let connection = self.connection.lock().expect("storage lock poisoned");
        connection.execute(
            "INSERT INTO turn_tool_calls (
                conversation_id, turn_id, anchor_message_id, call_id, tool_kind, command,
                cwd, status, justification, warning, file_changes_json, created_at
             ) VALUES (
                ?1, ?2, ?3, ?4, COALESCE(?5, 'shell'), COALESCE(?6, ''),
                COALESCE(?7, ''), COALESCE(?8, 'running'), ?9, ?10, ?11, ?12
             )
             ON CONFLICT(conversation_id, turn_id, call_id) DO UPDATE SET
                tool_kind = COALESCE(?5, tool_kind),
                command = COALESCE(?6, command),
                cwd = COALESCE(?7, cwd),
                status = COALESCE(?8, status),
                justification = COALESCE(?9, justification),
                warning = COALESCE(?10, warning),
                file_changes_json = COALESCE(?11, file_changes_json)",
            params![
                call.conversation_id,
                call.turn_id,
                call.anchor_message_id,
                call.call_id,
                call.tool_kind,
                command,
                call.cwd,
                call.status,
                call.justification,
                call.warning,
                file_changes_json,
                now_string()
            ],
        )?;
        Ok(())
    }

    /// Saves the result of a tool call. A call with no row stays unsaved.
    pub(crate) fn finish_tool_call(&self, call: ToolCallFinish<'_>) -> StorageResult<()> {
        let connection = self.connection.lock().expect("storage lock poisoned");
        connection.execute(
            "UPDATE turn_tool_calls SET
                status = COALESCE(?4, status),
                tail = ?5,
                exit_code = COALESCE(?6, exit_code),
                wall_time_ms = COALESCE(?7, wall_time_ms),
                truncated_output = ?8,
                rtk_route = COALESCE(?9, rtk_route)
             WHERE conversation_id = ?1 AND turn_id = ?2 AND call_id = ?3",
            params![
                call.conversation_id,
                call.turn_id,
                call.call_id,
                call.status,
                call.tail,
                call.exit_code,
                call.wall_time_ms
                    .map(|value| i64::try_from(value).unwrap_or(i64::MAX)),
                call.truncated_output,
                call.rtk_route
            ],
        )?;
        Ok(())
    }

    /// The tool calls of a conversation, in the order in which they started.
    pub fn list_turn_tool_calls(&self, conversation_id: &str) -> StorageResult<Vec<TurnToolCall>> {
        let connection = self.connection.lock().expect("storage lock poisoned");
        let mut statement = connection.prepare(
            "SELECT turn_id, anchor_message_id, call_id, tool_kind, command, cwd, status,
                    justification, warning, file_changes_json, tail, exit_code, wall_time_ms,
                    truncated_output, rtk_route, created_at
             FROM turn_tool_calls
             WHERE conversation_id = ?1
             ORDER BY id ASC",
        )?;
        let rows = statement.query_map(params![conversation_id], |row| {
            // One bad row must not hide the other calls, so it loses only its
            // file list.
            let file_changes = row.get::<_, Option<String>>(9)?.and_then(|json| {
                serde_json::from_str(&json)
                    .map_err(|error| eprintln!("Halv could not read the files of a call: {error}"))
                    .ok()
            });
            Ok(TurnToolCall {
                turn_id: row.get(0)?,
                anchor_message_id: row.get(1)?,
                call_id: row.get(2)?,
                tool_kind: row.get(3)?,
                command: row.get(4)?,
                cwd: row.get(5)?,
                status: row.get(6)?,
                justification: row.get(7)?,
                warning: row.get(8)?,
                file_changes,
                tail: row.get(10)?,
                exit_code: row.get(11)?,
                wall_time_ms: row.get(12)?,
                truncated_output: row.get(13)?,
                rtk_route: row.get(14)?,
                created_at: row.get(15)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::apply_patch::PatchChangeType;
    use crate::storage::{new_uuid_v4, NewMessage};
    use std::path::PathBuf;

    struct TestStorage {
        storage: Storage,
        path: PathBuf,
        conversation_id: String,
    }

    impl Drop for TestStorage {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    impl TestStorage {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("halv-tool-calls-{name}-{}.db", new_uuid_v4()));
            let storage = Storage::open(&path).expect("storage should open");
            let conversation_id = storage
                .ensure_conversation(None, "Commands", "gpt-5.5", None)
                .expect("conversation should insert");
            Self {
                storage,
                path,
                conversation_id,
            }
        }

        fn message(&self, role: &str) -> String {
            self.storage
                .insert_message(NewMessage {
                    conversation_id: &self.conversation_id,
                    role,
                    content: role,
                    model: Some("gpt-5.5"),
                    input_tokens: None,
                    output_tokens: None,
                    error: false,
                    mentions: None,
                })
                .expect("message should insert")
                .id
        }

        fn call<'a>(&'a self, user_message_id: &'a str, call_id: &'a str) -> ToolCallStart<'a> {
            ToolCallStart {
                conversation_id: &self.conversation_id,
                turn_id: user_message_id,
                anchor_message_id: user_message_id,
                call_id,
                tool_kind: Some("shell"),
                command: Some("pnpm test"),
                cwd: Some("/repo"),
                status: Some("running"),
                justification: None,
                warning: None,
                file_changes: None,
            }
        }

        fn saved_call_ids(&self) -> Vec<String> {
            self.storage
                .list_turn_tool_calls(&self.conversation_id)
                .expect("tool calls should list")
                .into_iter()
                .map(|call| call.call_id)
                .collect()
        }
    }

    #[test]
    fn an_update_keeps_the_order_and_the_values_that_it_does_not_have() {
        let test = TestStorage::new("update");
        let user = test.message("user");
        let changes = [PatchFileChange {
            path: "src/app.ts".to_string(),
            change_type: PatchChangeType::Update,
            requires_approval: true,
            approved: false,
        }];
        test.storage
            .save_tool_call(ToolCallStart {
                status: Some("awaiting_approval"),
                justification: Some("Needs the network"),
                file_changes: Some(&changes),
                ..test.call(&user, "first")
            })
            .unwrap();
        test.storage
            .save_tool_call(test.call(&user, "second"))
            .unwrap();
        test.storage
            .save_tool_call(ToolCallStart {
                tool_kind: None,
                command: None,
                cwd: None,
                ..test.call(&user, "first")
            })
            .unwrap();
        test.storage
            .finish_tool_call(ToolCallFinish {
                conversation_id: &test.conversation_id,
                turn_id: &user,
                call_id: "first",
                status: Some("completed"),
                tail: "2 passed",
                exit_code: Some(0),
                wall_time_ms: Some(1_200),
                truncated_output: false,
                rtk_route: Some("tracked"),
            })
            .unwrap();

        let calls = test
            .storage
            .list_turn_tool_calls(&test.conversation_id)
            .unwrap();
        assert_eq!(test.saved_call_ids(), ["first", "second"]);
        assert_eq!(calls[0].command, "pnpm test");
        assert_eq!(calls[0].cwd, "/repo");
        assert_eq!(calls[0].status, "completed");
        assert_eq!(calls[0].justification.as_deref(), Some("Needs the network"));
        assert_eq!(calls[0].file_changes.as_deref(), Some(&changes[..]));
        assert_eq!(calls[0].tail, "2 passed");
        assert_eq!(calls[0].exit_code, Some(0));
        assert_eq!(calls[0].wall_time_ms, Some(1_200));
        assert_eq!(calls[0].rtk_route.as_deref(), Some("tracked"));
        assert_eq!(calls[1].status, "running");
    }

    #[test]
    fn the_calls_go_away_with_their_message_or_their_retried_reply() {
        let test = TestStorage::new("delete");
        let first = test.message("user");
        test.message("assistant");
        let second = test.message("user");
        test.message("assistant");
        for (user, call_id) in [(&first, "first"), (&second, "second")] {
            test.storage
                .save_tool_call(test.call(user, call_id))
                .unwrap();
        }

        test.storage
            .delete_trailing_assistant(&test.conversation_id)
            .unwrap();
        assert_eq!(test.saved_call_ids(), ["first"]);

        test.storage
            .save_tool_call(test.call(&second, "retry"))
            .unwrap();
        test.storage
            .delete_messages_from(&test.conversation_id, &second)
            .unwrap();
        assert_eq!(test.saved_call_ids(), ["first"]);

        test.storage
            .delete_conversation(&test.conversation_id)
            .unwrap();
        assert!(test.saved_call_ids().is_empty());
    }

    #[test]
    fn a_bad_file_list_does_not_hide_the_calls() {
        let test = TestStorage::new("bad-files");
        let user = test.message("user");
        for call_id in ["first", "second"] {
            test.storage
                .save_tool_call(test.call(&user, call_id))
                .unwrap();
        }
        test.storage
            .connection
            .lock()
            .unwrap()
            .execute(
                "UPDATE turn_tool_calls SET file_changes_json = '{' WHERE call_id = 'first'",
                [],
            )
            .unwrap();

        let calls = test
            .storage
            .list_turn_tool_calls(&test.conversation_id)
            .unwrap();
        assert_eq!(test.saved_call_ids(), ["first", "second"]);
        assert_eq!(calls[0].file_changes, None);
    }

    #[test]
    fn a_long_command_keeps_its_start() {
        let test = TestStorage::new("long-command");
        let user = test.message("user");
        let command = "ã".repeat(SAVED_COMMAND_CHARS + 1);
        test.storage
            .save_tool_call(ToolCallStart {
                command: Some(&command),
                ..test.call(&user, "first")
            })
            .unwrap();

        let calls = test
            .storage
            .list_turn_tool_calls(&test.conversation_id)
            .unwrap();
        assert_eq!(
            calls[0].command,
            format!("{}…", "ã".repeat(SAVED_COMMAND_CHARS))
        );
        assert_eq!(keep_head("ação", 4), "ação");
    }

    #[test]
    fn keep_tail_counts_characters_and_not_bytes() {
        let mut text = "ação".to_string();
        assert!(!keep_tail(&mut text, 4));
        assert_eq!(text, "ação");
        assert!(keep_tail(&mut text, 2));
        assert_eq!(text, "ão");
    }
}
