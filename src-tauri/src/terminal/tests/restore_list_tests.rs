use super::*;
use crate::storage::{AgentSessionRecord, TerminalClaudePin};
use crate::terminal::restore_list::TerminalRestoreSnapshot;

const SCOPE: &str = "halv.terminal-layout.v1:panel:global";
const CLI: &str = "fixture-cli";

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> (Self, Storage) {
        let dir =
            Self(std::env::temp_dir().join(format!("halv-list-{:016x}", rand::random::<u64>())));
        let storage = Storage::open(dir.0.join("test.db")).unwrap();
        (dir, storage)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn row(id: &str, status: &str) -> TerminalSession {
    let mut row = test_terminal_record(id, Some("claude"), status, None);
    row.project_id = None;
    row.conversation_id = None;
    row
}

fn save(storage: &Storage, row: &TerminalSession, previous: Option<&str>) {
    let pin = TerminalClaudePin {
        account_id: "fixture-account".into(),
        permission_mode: "read_only".into(),
        subscription_only: true,
    };
    storage
        .upsert_agent_session_launch(
            &AgentSessionRecord {
                id: &row.id,
                agent_kind: "claude",
                lane: "claude_subscription",
                mode: "terminal_embedded",
                ponytail_mode: None,
                project_id: None,
                conversation_id: None,
                cwd: &row.cwd,
                cli_session_id: Some(CLI),
                custom_title: None,
                default_title: "Claude",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: &row.status,
                created_at: &row.started_at,
                last_active_at: &row.started_at,
                exit_code: row.exit_code,
            },
            Some(&pin.account_id),
            None,
            Some(&pin),
            previous,
        )
        .unwrap();
}

fn request(id: &str) -> TerminalRestoreRequest {
    TerminalRestoreRequest {
        scope: SCOPE.into(),
        sources: vec![TerminalRestoreSource {
            session_id: id.into(),
            cwd: "/tmp".into(),
            project_id: None,
            conversation_id: None,
            cli_session_id: Some(CLI.into()),
        }],
    }
}

#[test]
fn restore_list_uses_a_binding_committed_after_row_capture() {
    let (_fixture, storage) = Fixture::new();
    let request = request("before-commit");
    let source = row("before-commit", "running");
    let successor = row("after-commit", "running");
    save(&storage, &source, None);
    let manager = TerminalManager::default();
    let snapshot = manager
        .restore_list_with(&storage, &request, || {
            let observed = vec![(source.clone(), false), (successor.clone(), true)];
            save(&storage, &successor, Some(&source.id));
            observed
        })
        .unwrap();
    assert_eq!(snapshot.rows, vec![successor.clone()]);
    assert_eq!(snapshot.bindings[0].source_session_id, source.id);
    assert_eq!(snapshot.bindings[0].session_id, successor.id);
    assert_eq!(snapshot.bindings[0].cli_session_id, CLI);
    assert!(snapshot.held_source_ids.is_empty());
    assert!(snapshot.pending_source_ids.is_empty());
}

#[test]
fn restore_list_hides_uncommitted_in_process_rows_and_polls_only_for_a_claim() {
    use crate::agent_sessions::ClaudePaneResumeClaim;

    let (_fixture, storage) = Fixture::new();
    let source = row("in-process-source", "exited");
    let replacement = row("in-process-open", "running");
    let unrelated = row("unrelated", "running");
    save(&storage, &source, None);
    save(&storage, &unrelated, None); // Same CLI ID, but no link.
    let manager = TerminalManager::default();
    let request = request(&source.id);
    let snapshot = || {
        manager
            .restore_list_with(&storage, &request, || {
                vec![
                    (source.clone(), false),
                    (replacement.clone(), true),
                    (unrelated.clone(), false),
                ]
            })
            .unwrap()
    };
    let unrelated_claim = ClaudePaneResumeClaim::take(CLI, Some(&unrelated.id)).unwrap();
    let mismatched = snapshot();
    assert!(mismatched.held_source_ids.is_empty());
    assert!(mismatched.pending_source_ids.is_empty());
    assert!(mismatched.bindings.is_empty());
    assert_eq!(mismatched.rows, vec![source.clone(), unrelated.clone()]);
    drop(unrelated_claim);

    let claim = ClaudePaneResumeClaim::take(CLI, Some(&source.id)).unwrap();
    let pending = snapshot();
    assert_eq!(pending.held_source_ids, vec![source.id.clone()]);
    assert_eq!(pending.pending_source_ids, vec![source.id.clone()]);
    assert!(pending.bindings.is_empty());
    assert_eq!(pending.rows, mismatched.rows);
    drop(claim);

    let pin = TerminalClaudePin {
        account_id: "fixture-account".into(),
        permission_mode: "read_only".into(),
        subscription_only: true,
    };
    assert!(storage
        .record_terminal_claude_open_intent(CLI, &unrelated.id, &pin)
        .unwrap());
    assert!(snapshot().held_source_ids.is_empty());
    // Uses a separate database to keep the existing intent admission rule.
    let (_fixture, exact_storage) = Fixture::new();
    save(&exact_storage, &source, None);
    assert!(exact_storage
        .record_terminal_claude_open_intent(CLI, &source.id, &pin)
        .unwrap());
    let held = manager
        .restore_list_with(&exact_storage, &request, || {
            vec![(source.clone(), false), (replacement.clone(), true)]
        })
        .unwrap();
    assert_eq!(held.held_source_ids, vec![source.id.clone()]);
    assert!(held.pending_source_ids.is_empty());
    assert_eq!(held.rows, vec![source]);
}

#[test]
fn restore_list_keeps_confirmed_exited_or_missing_successors() {
    let (_fixture, storage) = Fixture::new();
    let source = row("cold-source", "exited");
    let successor = row("cold-successor", "exited");
    save(&storage, &source, None);
    save(&storage, &successor, Some(&source.id));
    let manager = TerminalManager::default();
    let mut request = request(&source.id);
    request.sources[0].cli_session_id = None; // Legacy layout.
    for observed in [vec![(successor.clone(), true)], vec![]] {
        let snapshot = manager
            .restore_list_with(&storage, &request, || observed.clone())
            .unwrap();
        assert_eq!(
            snapshot.rows,
            observed.into_iter().map(|(row, _)| row).collect::<Vec<_>>()
        );
        assert_eq!(snapshot.bindings[0].session_id, successor.id);
        assert_eq!(snapshot.bindings[0].cli_session_id, CLI);
        assert!(snapshot.held_source_ids.is_empty());
    }
}

#[test]
fn restore_list_does_not_publish_linked_rows_without_exact_proof() {
    let (_fixture, storage) = Fixture::new();
    let source = row("mismatch-source", "exited");
    let successor = row("mismatch-successor", "running");
    let neighbor = row("mismatch-neighbor", "running");
    save(&storage, &source, None);
    save(&storage, &successor, Some(&source.id));
    save(&storage, &neighbor, None);
    let manager = TerminalManager::default();
    for request in [
        TerminalRestoreRequest {
            scope: "halv.terminal-layout.v1:project:4".into(),
            ..request(&source.id)
        },
        TerminalRestoreRequest {
            sources: vec![TerminalRestoreSource {
                cwd: "/wrong".into(),
                ..request(&source.id).sources.remove(0)
            }],
            ..request(&source.id)
        },
        TerminalRestoreRequest {
            sources: vec![TerminalRestoreSource {
                cli_session_id: Some("wrong-cli".into()),
                ..request(&source.id).sources.remove(0)
            }],
            ..request(&source.id)
        },
    ] {
        let snapshot = manager
            .restore_list_with(&storage, &request, || {
                vec![(successor.clone(), true), (neighbor.clone(), false)]
            })
            .unwrap();
        assert!(snapshot.bindings.is_empty());
        assert_eq!(snapshot.rows, vec![neighbor.clone()]);
    }
    let request = request(&source.id);
    let invalid_terminal = TerminalSession {
        cwd: "/wrong".into(),
        ..successor.clone()
    };
    let snapshot = manager
        .restore_list_with(&storage, &request, || vec![(invalid_terminal, true)])
        .unwrap();
    assert!(snapshot.bindings.is_empty());
    assert!(snapshot.rows.is_empty());
    assert_eq!(snapshot.held_source_ids, vec![source.id.clone()]);
}

#[cfg(unix)]
#[test]
fn restore_list_reconciles_unix_journal_and_binding_in_the_same_read() {
    let (_fixture, storage) = Fixture::new();
    let source = row("unix-source", "exited");
    let successor = row("unix-successor", "running");
    save(&storage, &source, None);
    let manager = TerminalManager::default();
    manager.unconfirmed_opens.load(
        Arc::new(unconfirmed_opens::test_store::MemoryStore::default()),
        || None,
        None,
    );
    manager
        .record_unconfirmed_open(UnconfirmedOpen {
            id: successor.id.clone(),
            supervisor_pid: 23,
            cli_session_id: CLI.into(),
        })
        .unwrap();
    let request = request(&source.id);
    let snapshot = |commit| {
        manager
            .restore_list_with(&storage, &request, || {
                // Use only the journal gate, without the in-process flag.
                let captured = vec![(successor.clone(), false)];
                if commit {
                    save(&storage, &successor, Some(&source.id));
                }
                captured
            })
            .unwrap()
    };
    let unresolved = snapshot(false);
    assert!(unresolved.rows.is_empty());
    assert!(unresolved.bindings.is_empty());
    assert_eq!(unresolved.held_source_ids, vec![source.id.clone()]);
    assert!(unresolved.pending_source_ids.is_empty());
    let committed = snapshot(true);
    assert_eq!(committed.rows, vec![successor.clone()]);
    assert_eq!(committed.bindings[0].session_id, successor.id);
    assert!(committed.held_source_ids.is_empty());
}

#[cfg(unix)]
#[test]
fn restore_list_rechecks_a_committed_successor_not_in_the_first_row_capture() {
    let (_fixture, storage) = Fixture::new();
    let source = row("capture-source", "exited");
    let successor = row("capture-successor", "running");
    save(&storage, &source, None);
    let manager = TerminalManager::default();
    insert_test_terminal(&manager, source.clone(), "");
    let request = request(&source.id);
    let snapshot = manager
        .restore_list_with(&storage, &request, || {
            let captured = vec![(source.clone(), false)];
            insert_test_terminal(&manager, successor.clone(), "");
            save(&storage, &successor, Some(&source.id));
            captured
        })
        .unwrap();
    assert_eq!(snapshot.rows, vec![successor.clone()]);
    assert_eq!(snapshot.bindings[0].session_id, successor.id);
}

#[test]
fn restore_list_does_not_authorize_the_tail_of_a_partial_chain() {
    let (_fixture, storage) = Fixture::new();
    let source = row("chain-source", "exited");
    let middle = TerminalSession {
        cwd: "/wrong".into(),
        ..row("chain-middle", "exited")
    };
    let tail = row("chain-tail", "running");
    save(&storage, &source, None);
    save(&storage, &middle, Some(&source.id));
    save(&storage, &tail, Some(&middle.id));
    let manager = TerminalManager::default();
    let snapshot = manager
        .restore_list_with(&storage, &request(&source.id), || {
            vec![(middle, true), (tail, true)]
        })
        .unwrap();
    assert!(snapshot.rows.is_empty());
    assert!(snapshot.bindings.is_empty());
    assert_eq!(snapshot.held_source_ids, vec![source.id]);
    assert!(snapshot.pending_source_ids.is_empty());
}

#[test]
fn terminal_list_wire_format_is_untagged_and_optional() {
    let request: TerminalRestoreRequest = serde_json::from_value(serde_json::json!({
        "scope": SCOPE, "sources": [{"sessionId": "source", "cwd": "/tmp",
            "projectId": null, "conversationId": null, "cliSessionId": null}]
    }))
    .unwrap();
    assert_eq!(request.sources[0].session_id, "source");
    assert_eq!(
        serde_json::to_value(TerminalList::Rows(vec![])).unwrap(),
        serde_json::json!([])
    );
    assert_eq!(
        serde_json::to_value(TerminalList::Restore(TerminalRestoreSnapshot {
            rows: vec![],
            bindings: vec![],
            held_source_ids: vec!["source".into()],
            pending_source_ids: vec![],
        }))
        .unwrap(),
        serde_json::json!({"rows": [], "bindings": [], "heldSourceIds": ["source"], "pendingSourceIds": []})
    );
}
