//! The reply that a Retry deletes, with the rows that go away with it. If the
//! Retry stores no new reply, Halv puts all of them back.

use super::{refresh_conversation_after_message_delete, Storage, StorageResult};
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};

/// The tables that hold the reply, parents first, and the column that points
/// to a message.
const REPLY_TABLES: [(&str, &str); 5] = [
    ("messages", "id"),
    ("message_attachments", "message_id"),
    ("savings_snapshots", "message_id"),
    ("agent_message_usage", "message_id"),
    ("turn_tool_calls", "anchor_message_id"),
];

#[derive(Debug)]
pub(crate) struct ReplacedReply {
    pub(super) conversation_id: String,
    pub(super) user_message_id: String,
    pub(super) user_content: String,
    pub(super) assistant_ids: Vec<String>,
    tables: Vec<SavedRows>,
}

#[derive(Debug)]
struct SavedRows {
    insert: String,
    rows: Vec<Vec<Value>>,
}

impl ReplacedReply {
    pub(super) fn read(
        connection: &Connection,
        conversation_id: &str,
        user_message_id: String,
        user_content: String,
        assistant_ids: Vec<String>,
    ) -> rusqlite::Result<Self> {
        // The tool calls of the reply point to the user message. The IDs are
        // newest first, and the rows must go back oldest first.
        let message_ids = || assistant_ids.iter().rev().chain([&user_message_id]);
        let tables = REPLY_TABLES
            .into_iter()
            .map(|(table, column)| {
                let ids = message_ids().filter(|id| table != "messages" || *id != &user_message_id);
                SavedRows::read(connection, table, column, ids)
            })
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self {
            conversation_id: conversation_id.to_string(),
            user_message_id,
            user_content,
            assistant_ids,
            tables,
        })
    }
}

impl Storage {
    /// Puts the reply back if its user message still has no reply. Returns
    /// whether it did.
    pub(crate) fn restore_replaced_reply(&self, reply: &ReplacedReply) -> StorageResult<bool> {
        let mut connection = self.connection.lock().expect("storage lock poisoned");
        let transaction = connection.transaction()?;
        let last_message: Option<String> = transaction
            .query_row(
                "SELECT id FROM messages WHERE conversation_id = ?1
                 ORDER BY rowid DESC LIMIT 1",
                params![reply.conversation_id],
                |row| row.get(0),
            )
            .optional()?;
        if last_message.as_ref() != Some(&reply.user_message_id) {
            return Ok(false);
        }
        for saved in &reply.tables {
            let mut statement = transaction.prepare(&saved.insert)?;
            for row in &saved.rows {
                statement.execute(params_from_iter(row))?;
            }
        }
        // The deletion archived the savings, and the totals count both tables.
        for id in &reply.assistant_ids {
            transaction.execute(
                "DELETE FROM archived_savings_snapshots WHERE message_id = ?1",
                params![id],
            )?;
        }
        refresh_conversation_after_message_delete(&transaction, &reply.conversation_id)?;
        transaction.commit()?;
        Ok(true)
    }
}

impl SavedRows {
    fn read<'a>(
        connection: &Connection,
        table: &str,
        column: &str,
        ids: impl Iterator<Item = &'a String>,
    ) -> rusqlite::Result<Self> {
        let mut statement =
            connection.prepare(&format!("SELECT * FROM {table} WHERE {column} = ?1"))?;
        let columns = statement.column_names().collect::<Vec<_>>().join(", ");
        let count = statement.column_count();
        let values = vec!["?"; count].join(", ");
        let mut rows = Vec::new();
        for id in ids {
            let saved = statement.query_map(params![id], |row| {
                (0..count).map(|index| row.get(index)).collect()
            })?;
            for row in saved {
                rows.push(row?);
            }
        }
        drop(statement);
        Ok(Self {
            insert: format!("INSERT INTO {table} ({columns}) VALUES ({values})"),
            rows,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::turn_tool_calls::ToolCallStart;
    use super::super::{NewMessage, PricingSource};
    use super::*;

    const DUMPS: [&str; 7] = [
        "SELECT * FROM messages ORDER BY rowid",
        "SELECT * FROM message_attachments ORDER BY id",
        "SELECT * FROM savings_snapshots ORDER BY message_id",
        "SELECT * FROM archived_savings_snapshots ORDER BY message_id",
        "SELECT * FROM agent_message_usage ORDER BY message_id",
        "SELECT * FROM turn_tool_calls ORDER BY id",
        "SELECT id, updated_at FROM conversations ORDER BY id",
    ];

    fn storage() -> (Storage, String) {
        let database = Connection::open_in_memory().unwrap();
        super::super::run_migrations(&database).unwrap();
        let storage = Storage::from_test_connection(database, "2026-12-03T12:00:00Z");
        let conversation = storage
            .ensure_conversation(None, "Retry", "sonnet", None)
            .unwrap();
        (storage, conversation)
    }

    fn message(storage: &Storage, conversation: &str, role: &str, content: &str) -> String {
        storage
            .insert_message(NewMessage {
                conversation_id: conversation,
                role,
                content,
                model: Some("sonnet"),
                input_tokens: Some(12),
                output_tokens: Some(6),
                error: false,
                mentions: None,
            })
            .unwrap()
            .id
    }

    fn call(storage: &Storage, conversation: &str, user: &str, call_id: &str) {
        storage
            .save_tool_call(ToolCallStart {
                conversation_id: conversation,
                turn_id: user,
                anchor_message_id: user,
                call_id,
                tool_kind: Some("shell"),
                command: Some("pnpm test"),
                cwd: Some("/repo"),
                status: Some("completed"),
                justification: None,
                warning: None,
                file_changes: None,
            })
            .unwrap();
    }

    fn call_ids(storage: &Storage, conversation: &str) -> Vec<String> {
        storage
            .list_turn_tool_calls(conversation)
            .unwrap()
            .into_iter()
            .map(|call| call.call_id)
            .collect()
    }

    fn contents(storage: &Storage, conversation: &str) -> Vec<String> {
        storage
            .get_messages(conversation)
            .unwrap()
            .into_iter()
            .map(|message| message.content)
            .collect()
    }

    fn dump(storage: &Storage) -> Vec<Vec<Vec<Value>>> {
        let connection = storage.connection.lock().unwrap();
        DUMPS
            .iter()
            .map(|sql| {
                let mut statement = connection.prepare(sql).unwrap();
                let count = statement.column_count();
                let rows = statement
                    .query_map([], |row| (0..count).map(|index| row.get(index)).collect())
                    .unwrap();
                rows.collect::<rusqlite::Result<_>>().unwrap()
            })
            .collect()
    }

    /// Two replies to one user message, with a row in each table.
    fn answered() -> (Storage, String, String) {
        let (storage, conversation) = storage();
        let user = message(&storage, &conversation, "user", "Prompt");
        call(&storage, &conversation, &user, "first");
        call(&storage, &conversation, &user, "second");
        for (content, day) in [("Error", 1), ("Reply", 2)] {
            let id = message(&storage, &conversation, "assistant", content);
            storage
                .insert_savings_snapshot_with_crux(
                    &id,
                    Some(30),
                    Some(0.03),
                    Some(PricingSource::Headroom),
                    9,
                )
                .unwrap();
            storage
                .upsert_agent_message_usage(&id, 45, "usage")
                .unwrap();
            let connection = storage.connection.lock().unwrap();
            connection
                .execute(
                    "UPDATE messages SET created_at = ?1 WHERE id = ?2",
                    params![format!("2026-12-04T10:0{day}:00+00:00"), id],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO message_attachments
                        (id, message_id, position, name, media_type, size_bytes, data)
                     VALUES (?1, ?2, 0, 'a.png', 'image/png', 1, x'01')",
                    params![content, id],
                )
                .unwrap();
            super::super::refresh_conversation_after_message_delete(&connection, &conversation)
                .unwrap();
        }
        (storage, conversation, user)
    }

    #[test]
    fn a_restored_reply_has_all_its_rows_and_can_be_replaced_again() {
        let (storage, conversation, _) = answered();
        let before = dump(&storage);
        for _ in 0..2 {
            let reply = storage
                .take_trailing_assistant(&conversation)
                .unwrap()
                .unwrap();
            assert_eq!(contents(&storage, &conversation), ["Prompt"]);
            assert!(call_ids(&storage, &conversation).is_empty());

            // Another conversation can take the row numbers of the reply.
            let other = storage
                .ensure_conversation(None, "Other", "sonnet", None)
                .unwrap();
            message(&storage, &other, "user", "Other");
            assert!(storage.restore_replaced_reply(&reply).unwrap());
            assert!(!storage.restore_replaced_reply(&reply).unwrap());
            storage
                .connection
                .lock()
                .unwrap()
                .execute("DELETE FROM conversations WHERE id = ?1", params![other])
                .unwrap();
            assert_eq!(dump(&storage), before);
        }
    }

    #[test]
    fn a_restored_reply_keeps_the_calls_of_the_stopped_retry() {
        let (storage, conversation, user) = answered();
        let reply = storage
            .take_trailing_assistant(&conversation)
            .unwrap()
            .unwrap();
        call(&storage, &conversation, &user, "retry");
        assert!(storage.restore_replaced_reply(&reply).unwrap());
        assert_eq!(
            call_ids(&storage, &conversation),
            ["first", "second", "retry"]
        );
    }

    #[test]
    fn a_reply_stays_deleted_after_a_new_reply_or_without_its_user_message() {
        let (storage, conversation, _) = answered();
        let reply = storage
            .take_trailing_assistant(&conversation)
            .unwrap()
            .unwrap();
        message(&storage, &conversation, "assistant", "New");
        let after = dump(&storage);
        assert!(!storage.restore_replaced_reply(&reply).unwrap());
        assert_eq!(dump(&storage), after);

        let (storage, conversation, _) = answered();
        let reply = storage
            .take_trailing_assistant(&conversation)
            .unwrap()
            .unwrap();
        storage
            .connection
            .lock()
            .unwrap()
            .execute("DELETE FROM messages", [])
            .unwrap();
        let after = dump(&storage);
        assert!(!storage.restore_replaced_reply(&reply).unwrap());
        assert_eq!(dump(&storage), after);
    }
}
