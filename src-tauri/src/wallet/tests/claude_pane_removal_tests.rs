use super::*;
use crate::storage::{AgentSessionRecord, Storage, TerminalClaudePin};

use crate::terminal_state::{TerminalPaneStateInput, TerminalPersistence};

const PROVIDER: WalletProvider = WalletProvider::Claude;
const CLI_ID: &str = "49a7e726-9e7b-4bf0-b151-94bfaf562c1d";

fn add_claude(wallet: &mut Wallet, email: &str) -> String {
    let add = wallet.begin_add(PROVIDER).unwrap();
    sign_in_claude(&add.home, email, email);
    fs::write(add.home.join(".credentials.json"), b"fixture credential").unwrap();
    assert!(wallet.finish_add(PROVIDER, &add.id, None).unwrap());
    add.id
}

fn pin(id: &str) -> TerminalClaudePin {
    TerminalClaudePin {
        account_id: id.into(),
        permission_mode: "read_only".into(),
        subscription_only: true,
    }
}

fn save_session(
    storage: &Storage,
    session_id: &str,
    account_id: &str,
    binding: Option<&TerminalClaudePin>,
    replaces: Option<&str>,
) {
    storage
        .upsert_agent_session_launch(
            &AgentSessionRecord {
                id: session_id,
                agent_kind: "claude",
                lane: "claude_subscription",
                mode: "terminal_embedded",
                ponytail_mode: None,
                project_id: None,
                conversation_id: None,
                cwd: "/fixture/project",
                cli_session_id: Some(CLI_ID),
                custom_title: None,
                default_title: "Claude",
                generated_title: None,
                ai_vault_title: None,
                ai_vault_session_id: None,
                generation: 0,
                status: "running",
                created_at: "2026-01-01T00:00:00Z",
                last_active_at: "2026-01-01T00:00:00Z",
                exit_code: None,
            },
            Some(account_id),
            None,
            binding,
            replaces,
        )
        .unwrap();
}

#[cfg(unix)]
fn check_blocked_removal(shared: bool, pending: bool) {
    let scratch = Scratch::new("remove-pane-account");
    let mut wallet = scratch.open();
    let storage = Storage::open(scratch.0.join("db.sqlite")).unwrap();
    let other = add_claude(&mut wallet, "a@example.invalid");
    let target = add_claude(&mut wallet, "b@example.invalid");
    let target_pin = pin(&target);
    let home = wallet.home(PROVIDER, &target);
    let projects = home.join("projects");
    let shared_projects = wallet.system_folders().claude.unwrap().join("projects");
    assert!(fs::symlink_metadata(&projects).unwrap().is_symlink());
    fs::write(shared_projects.join("shared.jsonl"), b"shared history").unwrap();
    if !shared {
        fs::remove_file(&projects).unwrap();
        fs::create_dir(&projects).unwrap();
    }
    let transcript = projects.join(format!("{CLI_ID}.jsonl"));
    fs::write(&transcript, b"exact transcript bytes\n").unwrap();

    save_session(&storage, "saved-source", &other, None, None);
    if pending {
        assert!(storage
            .record_terminal_claude_open_intent(CLI_ID, "saved-source", &target_pin)
            .unwrap());
    } else {
        // SQLite can commit a replacement while the layout still names the source.
        save_session(
            &storage,
            "replacement",
            &target,
            Some(&target_pin),
            Some("saved-source"),
        );
    }
    let registry = fs::read(wallet.root.join(REGISTRY_FILE)).unwrap();
    let marker = fs::read(wallet.account_dir(PROVIDER, &target).join(MARKER_FILE)).unwrap();
    let credential = fs::read(home.join(".credentials.json")).unwrap();
    claude::DELETED_KEYCHAIN_HOMES.with(|homes| homes.borrow_mut().clear());
    let result =
        wallet.remove_claude_pane_checked(&target, &storage, &["saved-source".into()], &[]);
    assert_eq!(result, Err("claude_account_has_saved_panes".into()));
    claude::DELETED_KEYCHAIN_HOMES.with(|homes| assert!(homes.borrow().is_empty()));
    assert_eq!(wallet.active_id(PROVIDER).as_deref(), Some(target.as_str()));
    assert_eq!(fs::read(wallet.root.join(REGISTRY_FILE)).unwrap(), registry);
    assert_eq!(
        fs::read(wallet.account_dir(PROVIDER, &target).join(MARKER_FILE)).unwrap(),
        marker
    );
    assert_eq!(
        fs::read(home.join(".credentials.json")).unwrap(),
        credential
    );
    assert_eq!(fs::read(&transcript).unwrap(), b"exact transcript bytes\n");
    assert_eq!(
        fs::symlink_metadata(&projects).unwrap().is_symlink(),
        shared
    );
    assert_eq!(
        fs::read(shared_projects.join("shared.jsonl")).unwrap(),
        b"shared history"
    );
    assert_eq!(
        storage.terminal_claude_pin("replacement").unwrap(),
        (!pending).then(|| pin(&target))
    );
    assert_eq!(
        storage.terminal_claude_open_intent(CLI_ID).unwrap(),
        pending.then(|| ("saved-source".into(), pin(&target)))
    );
}

#[cfg(unix)]
#[test]
fn saved_pane_rejects_removal_before_deleting_private_projects() {
    check_blocked_removal(false, false);
}

#[cfg(unix)]
#[test]
fn pending_pane_rejects_removal_without_touching_shared_projects_link() {
    check_blocked_removal(true, true);
}

fn saved_pane(id: &str) -> TerminalPaneStateInput {
    serde_json::from_value(json!({
        "paneId": "fixture-pane",
        "sessionId": id,
        "projectName": "fixture",
        "cwd": "/fixture/project",
        "executionProfile": "full_access",
        "agentKind": "claude",
        "laneKind": "claudeSubscription",
        "cliSessionId": CLI_ID,
        "cols": 80,
        "rows": 24,
    }))
    .unwrap()
}

#[test]
fn closing_the_saved_pane_allows_removal_without_erasing_historical_rows() {
    let scratch = Scratch::new("remove-closed-pane");
    let mut wallet = scratch.open();
    let storage = Storage::open(scratch.0.join("db.sqlite")).unwrap();
    let mut layout = TerminalPersistence::open(&scratch.0).unwrap();
    let target = add_claude(&mut wallet, "closed@example.invalid");
    let home = wallet.home(PROVIDER, &target);
    save_session(
        &storage,
        "closed-source",
        &target,
        Some(&pin(&target)),
        None,
    );
    // A different saved pane using this account implicitly is not pinned.
    save_session(&storage, "implicit", &target, None, None);
    // Neither an orphaned intent nor a CLI ID match creates a dependency.
    assert!(storage
        .record_terminal_claude_open_intent(CLI_ID, "missing-source", &pin(&target))
        .unwrap());
    layout
        .save_panel(
            "closed-scope".into(),
            json!({}),
            vec![saved_pane("closed-source")],
            &HashMap::new(),
        )
        .unwrap();
    layout
        .save_panel(
            "other-scope".into(),
            json!({}),
            vec![saved_pane("implicit")],
            &HashMap::new(),
        )
        .unwrap();
    let remove = |wallet: &mut Wallet, layout: &TerminalPersistence| {
        wallet.remove_claude_pane_checked(
            &target,
            &storage,
            &layout.saved_session_ids().unwrap(),
            &[],
        )
    };
    assert_eq!(
        remove(&mut wallet, &layout),
        Err(CLAUDE_ACCOUNT_HAS_SAVED_PANES.into())
    );
    // The detached close writes an empty native layout, but keeps the rows.
    layout
        .save_panel("closed-scope".into(), json!({}), vec![], &HashMap::new())
        .unwrap();
    let layout = TerminalPersistence::open(&scratch.0).unwrap();
    claude::DELETED_KEYCHAIN_HOMES.with(|homes| homes.borrow_mut().clear());
    remove(&mut wallet, &layout).unwrap();
    assert!(wallet.find(PROVIDER, &target).is_none());
    assert_eq!(wallet.active_id(PROVIDER), None);
    assert!(!home.exists());
    claude::DELETED_KEYCHAIN_HOMES.with(|homes| assert_eq!(&*homes.borrow(), &[home]));
    assert_eq!(
        storage.terminal_claude_pin("closed-source").unwrap(),
        Some(pin(&target))
    );
    assert_eq!(
        storage.terminal_claude_open_intent(CLI_ID).unwrap(),
        Some(("missing-source".into(), pin(&target)))
    );
}

#[test]
fn continuation_holds_each_destination_until_open_can_commit() {
    let id = "fixture-stop-to-open-destination";
    let first = hold_claude_pane_destination(id);
    let second = hold_claude_pane_destination(id);
    let is_held = || {
        lock_claude_pane_accounts()
            .iter()
            .any(|account| account == id)
    };
    assert!(is_held());
    drop(first);
    assert!(is_held());
    drop(second);
    assert!(!is_held());
}

#[test]
fn proven_pending_open_protects_destination_without_a_saved_layout() {
    let scratch = Scratch::new("remove-journaled-pane");
    let mut wallet = scratch.open();
    let storage = Storage::open(scratch.0.join("db.sqlite")).unwrap();
    let target = add_claude(&mut wallet, "pending@example.invalid");
    save_session(&storage, "source", SYSTEM_ACCOUNT_ID, None, None);
    assert!(storage
        .record_terminal_claude_open_intent(CLI_ID, "source", &pin(&target))
        .unwrap());
    assert_eq!(
        wallet.remove_claude_pane_checked(&target, &storage, &[], &[CLI_ID.into()]),
        Err(CLAUDE_ACCOUNT_HAS_SAVED_PANES.into())
    );
    // A historical intent without the native journal or a pane is stale.
    wallet
        .remove_claude_pane_checked(&target, &storage, &[], &[])
        .unwrap();
    assert!(wallet.find(PROVIDER, &target).is_none());
}

#[test]
fn binding_commit_that_wins_the_gate_blocks_real_removal() {
    use std::sync::{mpsc, TryLockError};
    let scratch = Scratch::new("remove-after-commit");
    let mut wallet = scratch.open();
    let storage = Storage::open(scratch.0.join("db.sqlite")).unwrap();
    let target = add_claude(&mut wallet, "committing@example.invalid");
    let home = wallet.home(PROVIDER, &target);
    let (contended, ready) = mpsc::channel();
    let gate = lock_claude_pane_accounts();
    std::thread::scope(|scope| {
        let storage = &storage;
        let target = &target;
        let waiter = scope.spawn(move || {
            let would_block = matches!(
                CLAUDE_PANE_ACCOUNTS.try_lock(),
                Err(TryLockError::WouldBlock)
            );
            contended.send(would_block).unwrap();
            let _gate = lock_claude_pane_accounts();
            wallet.remove_claude_pane_checked(target, storage, &["opening".into()], &[])
        });
        let was_contended = ready.recv_timeout(Duration::from_secs(5));
        save_session(storage, "opening", target, Some(&pin(target)), None);
        drop(gate);
        assert!(was_contended.unwrap());
        assert_eq!(
            waiter.join().unwrap(),
            Err(CLAUDE_ACCOUNT_HAS_SAVED_PANES.into())
        );
    });
    assert!(home.join(".credentials.json").is_file());
}

#[test]
fn removal_that_wins_the_gate_invalidates_a_prepared_binding() {
    use std::sync::{mpsc, TryLockError};
    let scratch = Scratch::new("remove-before-commit");
    let wallet = Mutex::new(scratch.open());
    let target = add_claude(&mut wallet.lock().unwrap(), "removed@example.invalid");
    let storage = Storage::open(scratch.0.join("db.sqlite")).unwrap();
    let prepared = resolve_launch(Some(&wallet.lock().unwrap()), PROVIDER, Some(&target)).unwrap();
    let (contended, ready) = mpsc::channel();
    let gate = lock_claude_pane_accounts();
    std::thread::scope(|scope| {
        let wallet = &wallet;
        let storage = &storage;
        let target = &target;
        let waiter = scope.spawn(move || {
            let would_block = matches!(
                CLAUDE_PANE_ACCOUNTS.try_lock(),
                Err(TryLockError::WouldBlock)
            );
            contended.send(would_block).unwrap();
            let _gate = lock_claude_pane_accounts();
            wallet
                .lock()
                .unwrap()
                .ensure_claude_pane_launch_account(&prepared)?;
            save_session(storage, "opening", target, Some(&pin(target)), None);
            Ok::<_, String>(())
        });
        let was_contended = ready.recv_timeout(Duration::from_secs(5));
        let result = wallet
            .lock()
            .unwrap()
            .remove_claude_pane_checked(target, storage, &[], &[]);
        drop(gate);
        assert!(was_contended.unwrap());
        result.unwrap();
        assert_eq!(
            waiter.join().unwrap(),
            Err("pinned_claude_account_unavailable".into())
        );
    });
    assert!(storage.terminal_claude_pin("opening").unwrap().is_none());
}
