use super::*;

const ORCA_SESSION: &str = "44444444-4444-4444-8444-444444444444";

/// An Orca profile with SQLite state and five accounts:
/// - Claude `a1`: a ready folder with a login, and its own `projects`.
/// - Claude `a2`: a ready folder with a login. Its `projects` links to
///   the user's Claude folder, as Orca's setup makes it.
/// - Claude `a3`: no folder, as in Orca 1.4.x.
/// - Codex `c1`: a home with a login.
/// - Codex `c2`: a home that is gone.
fn orca_import_fixture(scratch: &Scratch) -> PathBuf {
    let root = scratch.0.join("orca");
    let system_projects = scratch.0.join("system/.claude/projects");
    fs::create_dir_all(&system_projects).unwrap();
    for (id, email, linked) in [
        ("a1", "one@example.com", false),
        ("a2", "two@example.com", true),
    ] {
        let home = root.join("claude-profiles").join(id).join("home");
        fs::create_dir_all(&home).unwrap();
        fs::write(home.parent().unwrap().join("profile.json"), "{}").unwrap();
        sign_in_claude(&home, email, &format!("org-{id}"));
        write_claude_oauth_fixture(&home);
        if linked {
            #[cfg(unix)]
            std::os::unix::fs::symlink(&system_projects, home.join("projects")).unwrap();
        } else {
            fs::create_dir_all(home.join("projects")).unwrap();
        }
    }
    let codex_home = root.join("codex-accounts/c1/home");
    fs::create_dir_all(&codex_home).unwrap();
    sign_in_codex(&codex_home, "codex@example.com", "acct-c1");
    orca::write_sqlite_profile(
        &root,
        &json!({
            "claudeManagedAccounts": [
                { "id": "a1", "email": "one@example.com", "organizationUuid": "org-a1",
                  "managedAuthPath": root.join("claude-accounts/a1/auth"),
                  "managedAuthRuntime": "host", "createdAt": 1 },
                { "id": "a2", "email": "two@example.com", "organizationUuid": "org-a2",
                  "managedAuthRuntime": "host", "createdAt": 2 },
                { "id": "a3", "email": "three@example.com",
                  "managedAuthPath": root.join("claude-accounts/a3/auth"),
                  "managedAuthRuntime": "host", "createdAt": 3 },
                { "id": "w1", "email": "wsl@example.com", "managedAuthRuntime": "wsl", "createdAt": 4 }
            ],
            "activeClaudeManagedAccountIdsByRuntime": { "host": "a1", "wsl": {} },
            "codexManagedAccounts": [
                { "id": "c1", "email": "codex@example.com", "managedHomePath": codex_home, "createdAt": 5 },
                { "id": "c2", "email": "gone@example.com",
                  "managedHomePath": root.join("codex-accounts/c2/home"), "createdAt": 6 }
            ],
            "activeCodexManagedAccountIdsByRuntime": { "host": "c1", "wsl": {} }
        }),
    );
    root
}

fn write_claude_oauth_fixture(home: &Path) {
    fs::write(
        home.join(".credentials.json"),
        json!({ "claudeAiOauth": { "refreshToken": "fixture-only" } }).to_string(),
    )
    .unwrap();
}

/// A wallet with Halv as the owner and the Orca fixture as Orca's data.
fn halv_wallet_with_orca(scratch: &Scratch) -> Wallet {
    let root = orca_import_fixture(scratch);
    let mut wallet = scratch.open();
    wallet.orca = Some(root);
    wallet.orca_installed = orca_app_never_checked;
    wallet
        .set_owner(Some(AccountsOwner::Halv), || Ok(()))
        .unwrap();
    wallet
}

/// Every file below `root` with its bytes, and every link with its
/// target, so a test can prove that Halv changed nothing in it.
fn snapshot_tree(root: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut entries = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(folder) = stack.pop() {
        for entry in fs::read_dir(&folder).unwrap().flatten() {
            let path = entry.path();
            let kind = fs::symlink_metadata(&path).unwrap().file_type();
            if kind.is_symlink() {
                let target = fs::read_link(&path).unwrap();
                entries.push((path, target.to_string_lossy().as_bytes().to_vec()));
            } else if kind.is_dir() {
                entries.push((path.clone(), Vec::new()));
                stack.push(path);
            } else {
                entries.push((path.clone(), fs::read(&path).unwrap()));
            }
        }
    }
    entries.sort();
    entries
}

fn account<'a>(state: &'a WalletProviderState, email: &str) -> &'a WalletAccount {
    state
        .accounts
        .iter()
        .find(|account| account.email == email)
        .unwrap_or_else(|| panic!("{email} is not in the wallet"))
}

#[test]
fn an_orca_import_links_folders_and_asks_for_a_sign_in_without_one() {
    let scratch = Scratch::new("orca-import");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    let orca_before = snapshot_tree(&root);

    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(
        counts,
        orca_import::WalletOrcaImportCounts {
            linked: 3,
            needs_sign_in: 2,
            unchanged: 0
        }
    );
    // Halv read Orca's files only: no byte, link, or SQLite side file
    // changed in Orca's folder.
    assert_eq!(snapshot_tree(&root), orca_before);

    let state = wallet.state();
    assert_eq!(state.store, WalletStoreKind::Halv);
    // The import keeps the active accounts of Halv.
    assert_eq!(state.claude.active_id, None);
    assert_eq!(state.codex.active_id, None);
    // A WSL account belongs to Windows.
    assert_eq!(state.claude.accounts.len(), 3);
    assert_eq!(state.codex.accounts.len(), 2);
    for email in ["one@example.com", "two@example.com"] {
        let imported = account(&state.claude, email);
        assert!(imported.linked && !imported.needs_sign_in && !imported.missing);
    }
    let claude_placeholder = account(&state.claude, "three@example.com");
    assert!(claude_placeholder.needs_sign_in && !claude_placeholder.linked);
    assert!(!claude_placeholder.missing);
    assert!(account(&state.codex, "codex@example.com").linked);
    assert!(account(&state.codex, "gone@example.com").needs_sign_in);

    // A linked Claude account launches in Orca's folder, with Orca's
    // variables, and Halv adds nothing to the folder.
    let one = account(&state.claude, "one@example.com").id.clone();
    wallet.select(WalletProvider::Claude, Some(&one)).unwrap();
    // The variables hold the path with the separator of this platform.
    let home = root.join("claude-profiles").join("a1").join("home");
    let active = wallet.active_home(WalletProvider::Claude);
    assert_eq!(active, ActiveHome::Linked(home.clone()));
    let environment = environment_for_active(WalletProvider::Claude, &active).unwrap();
    assert_eq!(
        environment.set,
        vec![
            (
                OsString::from("CLAUDE_CONFIG_DIR"),
                home.clone().into_os_string()
            ),
            (
                OsString::from("ORCA_CLAUDE_INJECTED_CONFIG_DIR"),
                home.into_os_string()
            ),
        ]
    );
    let codex = account(&state.codex, "codex@example.com").id.clone();
    wallet.select(WalletProvider::Codex, Some(&codex)).unwrap();
    assert_eq!(
        wallet.active_home(WalletProvider::Codex),
        ActiveHome::Linked(root.join("codex-accounts/c1/home"))
    );
    assert_eq!(snapshot_tree(&root), orca_before);

    // A placeholder cannot become the active account.
    let error = wallet
        .select(WalletProvider::Claude, Some(&claude_placeholder.id))
        .unwrap_err();
    assert!(error.contains("Sign in"), "{error}");
    assert_eq!(
        wallet.state().claude.active_id.as_deref(),
        Some(one.as_str())
    );
}

#[test]
fn profile_login_distinguishes_absent_unavailable_and_external_storage() {
    use claude::{profile_login_from, ProfileLogin};

    let scratch = Scratch::new("claude-login-probe");
    let home = &scratch.0;
    assert_eq!(
        profile_login_from(home, false, |_| ProfileLogin::Absent),
        ProfileLogin::Absent
    );
    assert_eq!(
        profile_login_from(home, false, |_| ProfileLogin::Unverified),
        ProfileLogin::Unverified
    );
    assert_eq!(
        profile_login_from(home, true, |_| panic!("do not query external storage")),
        ProfileLogin::Unverified
    );

    let path = home.join(".credentials.json");
    fs::write(&path, "{").unwrap();
    assert_eq!(
        profile_login_from(home, false, |_| ProfileLogin::Absent),
        ProfileLogin::Unverified
    );
    fs::write(&path, r#"{"claudeAiOauth":{"subscriptionType":"max"}}"#).unwrap();
    assert_eq!(
        profile_login_from(home, false, |_| ProfileLogin::Absent),
        ProfileLogin::Absent
    );
    for key in ["accessToken", "refreshToken"] {
        fs::write(
            &path,
            format!(r#"{{"claudeAiOauth":{{"{key}":"fixture-only"}}}}"#),
        )
        .unwrap();
        assert_eq!(
            profile_login_from(home, false, |_| panic!("file already holds a login")),
            ProfileLogin::Present
        );
    }
}

#[test]
fn a_claude_profile_with_only_identity_requires_sign_in() {
    let scratch = Scratch::new("orca-import-identity-only");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    let home = root.join("claude-profiles/a3/home");
    fs::create_dir_all(&home).unwrap();
    fs::write(root.join("claude-profiles/a3/profile.json"), "{}").unwrap();
    sign_in_claude(&home, "three@example.com", "org-a3");
    let original = snapshot_tree(&root);

    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.needs_sign_in, 2);
    let imported = account(&wallet.state().claude, "three@example.com").clone();
    assert!(imported.needs_sign_in && !imported.linked && !imported.missing);
    let error = wallet
        .select(WalletProvider::Claude, Some(&imported.id))
        .unwrap_err();
    assert!(error.contains("Sign in"), "{error}");
    assert_eq!(wallet.state().claude.active_id, None);
    assert_eq!(snapshot_tree(&root), original);
}

#[test]
fn reimport_after_claude_loses_its_login_keeps_the_link_but_rejects_selection() {
    let scratch = Scratch::new("orca-reimport-signed-out");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    let home = root.join("claude-profiles/a1/home");
    let credentials = home.join(".credentials.json");
    wallet.import_from_orca().unwrap();
    let before = wallet.state().claude;
    let one = &account(&before, "one@example.com").id;
    let two = &account(&before, "two@example.com").id;
    wallet.select(WalletProvider::Claude, Some(one)).unwrap();

    fs::remove_file(credentials).unwrap();
    let orca_before = snapshot_tree(&root);
    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.needs_sign_in, 1);
    assert_eq!(counts.unchanged, 4);
    let after = wallet.state().claude;
    let signed_out = account(&after, "one@example.com");
    assert_eq!(&signed_out.id, one);
    assert!(signed_out.needs_sign_in && signed_out.linked && !signed_out.missing);
    assert_eq!(after.accounts.len(), before.accounts.len());
    assert_eq!(after.active_id, None);
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::System
    );
    assert!(wallet
        .select(WalletProvider::Claude, Some(one))
        .unwrap_err()
        .contains("Sign in"));
    assert_eq!(
        wallet
            .find(WalletProvider::Claude, one)
            .unwrap()
            .linked_home
            .as_ref(),
        Some(&home)
    );

    // Reopening and repeating preserve the same record and other active accounts.
    let registry = scratch.0.join(ROOT_DIR).join(REGISTRY_FILE);
    let persisted = fs::read(&registry).unwrap();
    let mut reopened = scratch.open();
    reopened.orca = Some(root.clone());
    reopened.orca_installed = orca_app_never_checked;
    reopened
        .set_owner(Some(AccountsOwner::Halv), || Ok(()))
        .unwrap();
    assert!(account(&reopened.state().claude, "one@example.com").needs_sign_in);
    assert_eq!(reopened.import_from_orca().unwrap().unchanged, 5);
    assert_eq!(fs::read(&registry).unwrap(), persisted);
    reopened.select(WalletProvider::Claude, Some(two)).unwrap();
    assert_eq!(reopened.import_from_orca().unwrap().unchanged, 5);
    assert_eq!(reopened.state().claude.active_id.as_ref(), Some(two));
    assert_eq!(snapshot_tree(&root), orca_before);

    // A usable credential can restore the same wallet ID and linked folder.
    write_claude_oauth_fixture(&home);
    assert_eq!(reopened.import_from_orca().unwrap().linked, 1);
    assert_eq!(reopened.state().claude.active_id.as_ref(), Some(two));
    reopened.select(WalletProvider::Claude, Some(one)).unwrap();
    assert_eq!(
        reopened.active_home(WalletProvider::Claude),
        ActiveHome::Linked(home)
    );
}

#[test]
fn reimport_keeps_claude_readiness_unchanged_when_the_probe_is_inconclusive() {
    use claude::{profile_login_from, ProfileLogin};

    let scratch = Scratch::new("orca-reimport-inconclusive");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    let credentials = root.join("claude-profiles/a1/home/.credentials.json");
    let store = orca::read_store_for_import(&orca::store_file(&root).unwrap(), &root).unwrap();
    wallet.import_from_orca().unwrap();
    let state = wallet.state().claude;
    let id = &account(&state, "one@example.com").id;
    wallet.select(WalletProvider::Claude, Some(id)).unwrap();
    fs::remove_file(credentials).unwrap();

    let import_with_uncertain_probe = |wallet: &mut Wallet, external| {
        wallet
            .import_orca_store(&root, &store, |home| {
                profile_login_from(home, external, |_| {
                    assert!(!external, "external storage must not be queried");
                    ProfileLogin::Unverified
                })
            })
            .unwrap()
    };
    for external in [false, true] {
        assert_eq!(
            import_with_uncertain_probe(&mut wallet, external).unchanged,
            5
        );
        let state = wallet.state().claude;
        assert!(!account(&state, "one@example.com").needs_sign_in);
        assert_eq!(state.active_id.as_ref(), Some(id));
    }

    assert_eq!(wallet.import_from_orca().unwrap().needs_sign_in, 1);
    for external in [false, true] {
        assert_eq!(
            import_with_uncertain_probe(&mut wallet, external).unchanged,
            5
        );
        assert!(account(&wallet.state().claude, "one@example.com").needs_sign_in);
    }
}

#[test]
fn import_reads_legacy_json_without_a_live_mirror() {
    let scratch = Scratch::new("orca-legacy-import");
    let mut wallet = orca_wallet(&scratch, true);
    let root = scratch.0.join("orca");
    sign_in_codex(
        &root.join("codex-accounts/c1/home"),
        "codex@example.com",
        "acct-c1",
    );
    orca::mirror_snapshot(
        &root,
        &json!({
            "claude": { "accounts": [{ "id": "other", "email": "mirror@example.com" }] },
            "codex": { "accounts": [] }
        }),
    );
    wallet
        .set_owner(Some(AccountsOwner::Halv), || Ok(()))
        .unwrap();
    let original = snapshot_tree(&root);

    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.linked, 1);
    assert_eq!(counts.needs_sign_in, 1);
    let state = wallet.state();
    assert!(account(&state.claude, "one@example.com").needs_sign_in);
    assert!(account(&state.codex, "codex@example.com").linked);
    assert_eq!(snapshot_tree(&root), original);
}

#[test]
fn import_rejects_sqlite_with_a_wal_without_changing_it() {
    let scratch = Scratch::new("orca-wal-import");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    for side in ["-wal", "-shm"] {
        fs::write(
            root.join(format!("profiles/work/profile-state.db{side}")),
            b"fixture",
        )
        .unwrap();
    }
    let original = snapshot_tree(&root);

    assert_eq!(
        wallet.import_from_orca().unwrap_err(),
        orca_import::ORCA_STORE_UNREADABLE
    );
    assert_eq!(snapshot_tree(&root), original);
    assert!(wallet.state().claude.accounts.is_empty());
}

#[test]
fn a_second_orca_import_adds_no_account() {
    let scratch = Scratch::new("orca-import-twice");
    let mut wallet = halv_wallet_with_orca(&scratch);
    wallet.import_from_orca().unwrap();
    let registry = scratch.0.join(ROOT_DIR).join(REGISTRY_FILE);
    let first = fs::read(&registry).unwrap();
    let first_state = wallet.state();

    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(
        counts,
        orca_import::WalletOrcaImportCounts {
            linked: 0,
            needs_sign_in: 0,
            unchanged: 5
        }
    );
    assert_eq!(fs::read(&registry).unwrap(), first);
    assert_eq!(wallet.state(), first_state);

    // A restart reads the same registry, and a third import finds the
    // accounts by their Orca id again.
    let mut reopened = scratch.open();
    reopened.orca = Some(scratch.0.join("orca"));
    reopened.orca_installed = orca_app_never_checked;
    reopened
        .set_owner(Some(AccountsOwner::Halv), || Ok(()))
        .unwrap();
    assert_eq!(reopened.import_from_orca().unwrap().unchanged, 5);
    assert_eq!(fs::read(&registry).unwrap(), first);
}

#[test]
fn an_orca_account_already_in_halv_is_not_imported_again() {
    let scratch = Scratch::new("orca-import-known");
    let mut wallet = halv_wallet_with_orca(&scratch);
    // The user added the same ChatGPT login in Halv before.
    let id = add_codex(&mut wallet, "codex@example.com", "acct-c1").unwrap();

    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.linked, 2);
    assert_eq!(counts.unchanged, 1);
    let codex = wallet.state().codex;
    assert_eq!(codex.accounts.len(), 2);
    assert_eq!(account(&codex, "codex@example.com").id, id);
    assert!(!account(&codex, "codex@example.com").linked);
}

#[test]
fn a_sign_in_in_halv_replaces_the_imported_placeholder() {
    let scratch = Scratch::new("orca-import-sign-in");
    let mut wallet = halv_wallet_with_orca(&scratch);
    wallet.import_from_orca().unwrap();

    let target = account(&wallet.state().claude, "three@example.com")
        .id
        .clone();
    let wrong = wallet.begin_add(WalletProvider::Claude).unwrap();
    sign_in_claude(&wrong.home, "other@example.com", "org-a4");
    assert_eq!(
        wallet
            .finish_add(WalletProvider::Claude, &wrong.id, Some(&target))
            .unwrap_err(),
        "wallet-sign-in-mismatch"
    );
    assert!(!wrong.home.exists());
    assert!(account(&wallet.state().claude, "three@example.com").needs_sign_in);
    assert_eq!(wallet.state().claude.active_id, None);

    let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
    sign_in_claude(&pending.home, "three@example.com", "org-a3");
    assert!(wallet
        .finish_add(WalletProvider::Claude, &pending.id, Some(&target))
        .unwrap());
    let claude = wallet.state().claude;
    assert_eq!(claude.accounts.len(), 3);
    let signed_in = account(&claude, "three@example.com");
    // The account keeps its id and its place. Only the folder is new.
    assert_eq!(signed_in.id, target);
    assert_ne!(pending.id, target);
    assert_eq!(claude.accounts[2].id, target);
    assert!(!signed_in.needs_sign_in && !signed_in.linked && !signed_in.missing);
    assert_eq!(claude.active_id.as_deref(), Some(target.as_str()));
    // A second save of the same sign-in changes nothing.
    assert!(wallet
        .finish_add(WalletProvider::Claude, &pending.id, Some(&target))
        .unwrap());
    assert_eq!(wallet.state().claude, claude);
    // A cancel of the saved sign-in keeps the folder of the account.
    wallet
        .discard_pending(WalletProvider::Claude, &pending.id)
        .unwrap();
    assert!(pending.home.is_dir());
    // A restart finds the account in its folder, and adopts no second one.
    let reopened = scratch.open();
    assert_eq!(reopened.state().claude, claude);
    assert_eq!(
        reopened.active_home(WalletProvider::Claude),
        ActiveHome::Managed(pending.home.clone())
    );

    // Orca now has a profile with this identity, but no usable login.
    // The source ID carried over at sign-in must not invalidate Halv's login.
    let root = scratch.0.join("orca");
    let source = root.join("claude-profiles/a3");
    let source_home = source.join("home");
    fs::create_dir_all(&source_home).unwrap();
    fs::write(source.join("profile.json"), "{}").unwrap();
    sign_in_claude(&source_home, "three@example.com", "org-a3");
    write_claude_oauth_fixture(&pending.home);
    let source_before = snapshot_tree(&root);
    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.needs_sign_in, 0);
    assert_eq!(counts.unchanged, 5);
    assert_eq!(wallet.state().claude, claude);
    wallet
        .select(WalletProvider::Claude, Some(&target))
        .unwrap();
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Managed(pending.home.clone())
    );
    assert_eq!(snapshot_tree(&root), source_before);

    // The removal deletes the folder of the sign-in, not a folder with
    // the name of the id.
    wallet.remove(WalletProvider::Claude, &target).unwrap();
    assert!(!pending.home.exists());
    assert_eq!(wallet.state().claude.accounts.len(), 2);
    assert_eq!(snapshot_tree(&root), source_before);
}

/// A pane of the linked account `a1`, which has its own `projects` folder:
/// the transcript of its CLI session, and the record of its launch.
fn pane_of_the_first_claude_account(
    scratch: &Scratch,
    wallet: &mut Wallet,
) -> (String, PathBuf, PathBuf, launches::LaunchRegistry) {
    let home = scratch.0.join("orca/claude-profiles/a1/home");
    let id = account(&wallet.state().claude, "one@example.com")
        .id
        .clone();
    wallet.select(WalletProvider::Claude, Some(&id)).unwrap();
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Linked(home.clone())
    );
    let cwd = scratch.0.join("project");
    fs::create_dir_all(&cwd).unwrap();
    let project = crate::agent_sessions::claude_transcript_directory(&home, &cwd);
    fs::create_dir_all(&project).unwrap();
    fs::write(
        project.join(format!("{ORCA_SESSION}.jsonl")),
        "{\"type\":\"user\"}\n",
    )
    .unwrap();
    let mut panes = launches::LaunchRegistry::default();
    panes.record(
        "pane",
        WalletProvider::Claude,
        launches::LaunchHome::Folder(home.clone()),
        Some(id.clone()),
        false,
        1,
    );
    (id, home, cwd, panes)
}

/// Criterion 1 and 2 of the follow-up: after a sign-out in Orca and a
/// sign-in in Halv, the account keeps its id, and the pane resumes its
/// conversation on the account.
#[test]
fn a_pane_of_a_signed_out_link_resumes_after_the_sign_in_in_halv() {
    let scratch = Scratch::new("orca-resume-after-sign-in");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    wallet.import_from_orca().unwrap();
    let (id, home, cwd, panes) = pane_of_the_first_claude_account(&scratch, &mut wallet);
    let recorded = || panes.folders(WalletProvider::Claude);
    // While an account owns the folder, the user can switch to it.
    assert!(wallet.orphaned_claude_folders(recorded()).is_empty());
    fs::remove_file(home.join(".credentials.json")).unwrap();
    assert_eq!(wallet.import_from_orca().unwrap().needs_sign_in, 1);
    assert!(wallet.orphaned_claude_folders(recorded()).is_empty());
    let orca_before = snapshot_tree(&root);

    let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
    sign_in_claude(&pending.home, "one@example.com", "org-a1");
    assert!(wallet
        .finish_add(WalletProvider::Claude, &pending.id, Some(&id))
        .unwrap());

    // The account keeps its id, so a pane that names the id still launches.
    let claude = wallet.state().claude;
    let signed_in = account(&claude, "one@example.com");
    assert_eq!(signed_in.id, id);
    assert!(!signed_in.needs_sign_in && !signed_in.linked && !signed_in.missing);
    assert_eq!(claude.active_id.as_deref(), Some(id.as_str()));
    let pinned = resolve_launch(Some(&wallet), WalletProvider::Claude, Some(&id)).unwrap();
    assert!(pinned.pinned);
    assert_eq!(pinned.id.as_deref(), Some(id.as_str()));
    assert_eq!(
        launches::launch_home(WalletProvider::Claude, &pinned.environment.set),
        launches::LaunchHome::Folder(pending.home.clone())
    );

    // No account owns Orca's folder now, and only that folder has the
    // transcript. The restart check lets the pane go, and the launch
    // copies the transcript into the folder of the account.
    let orphaned = wallet.orphaned_claude_folders(recorded());
    assert_eq!(orphaned, vec![home.clone()]);
    let transcript = |folder: &Path| {
        restart_check::transcript_exists(WalletProvider::Claude, folder, &cwd, ORCA_SESSION)
    };
    assert!(!transcript(&pending.home));
    let previous = launches::LaunchHome::Folder(home.clone());
    let check = |adoptable| {
        restart_check::check(
            &wallet.active_home(WalletProvider::Claude),
            &wallet.system_folders(),
            WalletProvider::Claude,
            Some(&previous),
            transcript,
            adoptable,
        )
    };
    assert_eq!(
        check(false).blocker,
        Some(restart_check::RestartBlocker::TranscriptMissing)
    );
    assert_eq!(
        check(orphaned.iter().any(|folder| transcript(folder))).blocker,
        None
    );
    assert!(crate::agent_sessions::adopt_claude_transcript(
        &pending.home,
        &orphaned,
        &cwd,
        ORCA_SESSION
    )
    .unwrap());
    assert!(transcript(&pending.home));
    assert_eq!(snapshot_tree(&root), orca_before);
}

/// Criterion 1 of the follow-up: after the removal of the account, the
/// pane resumes its conversation on the active account.
#[test]
fn a_pane_of_a_removed_link_resumes_on_the_active_account() {
    let scratch = Scratch::new("orca-resume-after-removal");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    wallet.import_from_orca().unwrap();
    let (id, home, cwd, mut panes) = pane_of_the_first_claude_account(&scratch, &mut wallet);
    // Panes in the user's folder, in a Halv folder, and in the folder of
    // another linked account never count.
    let managed = wallet.begin_add(WalletProvider::Claude).unwrap();
    for (pane, folder) in [
        ("managed", managed.home.clone()),
        ("linked", root.join("claude-profiles/a2/home")),
        ("system", scratch.0.join("system/.claude")),
        ("relative", PathBuf::from("claude-profiles/a1/home")),
    ] {
        panes.record(
            pane,
            WalletProvider::Claude,
            launches::LaunchHome::Folder(folder),
            None,
            false,
            1,
        );
    }
    panes.record(
        "codex",
        WalletProvider::Codex,
        launches::LaunchHome::Folder(root.join("codex-accounts/c9/home")),
        None,
        false,
        1,
    );
    let orca_before = snapshot_tree(&root);

    wallet.remove(WalletProvider::Claude, &id).unwrap();
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::System
    );
    // The removed account has a clear launch error. No account takes its place.
    let error = resolve_launch(Some(&wallet), WalletProvider::Claude, Some(&id))
        .err()
        .unwrap();
    assert!(
        error.contains("could not find this Claude account"),
        "{error}"
    );

    let orphaned = wallet.orphaned_claude_folders(panes.folders(WalletProvider::Claude));
    assert_eq!(orphaned, vec![home.clone()]);
    let system = wallet.system_folders().claude.unwrap();
    assert!(
        crate::agent_sessions::adopt_claude_transcript(&system, &orphaned, &cwd, ORCA_SESSION)
            .unwrap()
    );
    assert!(crate::agent_sessions::claude_transcript_exists(
        &system,
        &cwd,
        ORCA_SESSION
    ));
    // Halv only read Orca's folder.
    assert_eq!(snapshot_tree(&root), orca_before);

    // With Orca as the owner, the user selects the account in Orca. Only an
    // explicit `orca` makes Orca the owner.
    wallet.orca_installed = |_| true;
    wallet.owner = Some(AccountsOwner::Orca);
    assert_eq!(wallet.state().store, WalletStoreKind::Orca);
    assert!(wallet
        .orphaned_claude_folders(panes.folders(WalletProvider::Claude))
        .is_empty());
}

/// Criterion 4 of the follow-up: a linked Codex home that lost its login
/// asks for a sign-in, as a Claude profile does.
#[test]
fn reimport_after_codex_loses_its_login_asks_for_a_sign_in() {
    let scratch = Scratch::new("orca-reimport-codex-signed-out");
    let mut wallet = halv_wallet_with_orca(&scratch);
    let root = scratch.0.join("orca");
    let home = root.join("codex-accounts/c1/home");
    wallet.import_from_orca().unwrap();
    let id = account(&wallet.state().codex, "codex@example.com")
        .id
        .clone();
    wallet.select(WalletProvider::Codex, Some(&id)).unwrap();
    let saved = fs::read(home.join("auth.json")).unwrap();

    // A keyring can hold the login. Halv cannot tell, so nothing changes.
    fs::remove_file(home.join("auth.json")).unwrap();
    fs::write(
        home.join("config.toml"),
        "cli_auth_credentials_store = \"keyring\"\n",
    )
    .unwrap();
    assert_eq!(wallet.import_from_orca().unwrap().unchanged, 5);
    assert!(!account(&wallet.state().codex, "codex@example.com").needs_sign_in);
    assert_eq!(wallet.state().codex.active_id.as_ref(), Some(&id));

    // With the login in a file, the missing file proves the sign-out.
    fs::write(
        home.join("config.toml"),
        "cli_auth_credentials_store = \"file\"\n",
    )
    .unwrap();
    let orca_before = snapshot_tree(&root);
    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.needs_sign_in, 1);
    assert_eq!(counts.unchanged, 4);
    let codex = wallet.state().codex;
    let signed_out = account(&codex, "codex@example.com");
    assert_eq!(signed_out.id, id);
    assert!(signed_out.needs_sign_in && signed_out.linked && !signed_out.missing);
    assert_eq!(codex.accounts.len(), 2);
    assert_eq!(codex.active_id, None);
    assert!(wallet
        .select(WalletProvider::Codex, Some(&id))
        .unwrap_err()
        .contains("Sign in"));
    let error = resolve_launch(Some(&wallet), WalletProvider::Codex, Some(&id))
        .err()
        .unwrap();
    assert!(error.contains("Sign in"), "{error}");
    // A second import changes nothing.
    assert_eq!(wallet.import_from_orca().unwrap().unchanged, 5);
    assert_eq!(snapshot_tree(&root), orca_before);

    // A login in Orca's home restores the same account and folder.
    fs::write(home.join("auth.json"), &saved).unwrap();
    assert_eq!(wallet.import_from_orca().unwrap().linked, 1);
    wallet.select(WalletProvider::Codex, Some(&id)).unwrap();
    assert_eq!(
        wallet.active_home(WalletProvider::Codex),
        ActiveHome::Linked(home.clone())
    );

    // A sign-in in Halv keeps the id too.
    fs::remove_file(home.join("auth.json")).unwrap();
    assert_eq!(wallet.import_from_orca().unwrap().needs_sign_in, 1);
    let pending = wallet.begin_add(WalletProvider::Codex).unwrap();
    sign_in_codex(&pending.home, "codex@example.com", "acct-c1");
    assert!(wallet
        .finish_add(WalletProvider::Codex, &pending.id, Some(&id))
        .unwrap());
    let codex = wallet.state().codex;
    assert_eq!(account(&codex, "codex@example.com").id, id);
    assert_eq!(codex.active_id.as_ref(), Some(&id));
    assert_eq!(
        wallet.active_home(WalletProvider::Codex),
        ActiveHome::Managed(pending.home)
    );
    assert_eq!(wallet.import_from_orca().unwrap().unchanged, 5);
}

#[test]
fn a_placeholder_becomes_linked_when_orca_sets_up_its_folder() {
    let scratch = Scratch::new("orca-import-upgrade");
    let mut wallet = halv_wallet_with_orca(&scratch);
    wallet.import_from_orca().unwrap();
    let root = scratch.0.join("orca");
    let home = root.join("claude-profiles/a3/home");
    fs::create_dir_all(&home).unwrap();
    fs::write(root.join("claude-profiles/a3/profile.json"), "{}").unwrap();
    sign_in_claude(&home, "three@example.com", "org-a3");
    write_claude_oauth_fixture(&home);

    let counts = wallet.import_from_orca().unwrap();
    assert_eq!(counts.linked, 1);
    assert_eq!(counts.unchanged, 4);
    let three = account(&wallet.state().claude, "three@example.com").clone();
    assert!(three.linked && !three.needs_sign_in);
    wallet
        .select(WalletProvider::Claude, Some(&three.id))
        .unwrap();
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Linked(home)
    );
}

#[test]
fn removing_a_linked_account_keeps_the_orca_folder() {
    let scratch = Scratch::new("orca-import-remove");
    let mut wallet = halv_wallet_with_orca(&scratch);
    wallet.import_from_orca().unwrap();
    let root = scratch.0.join("orca");
    let orca_before = snapshot_tree(&root);
    let state = wallet.state();
    let one = account(&state.claude, "one@example.com").id.clone();
    let three = account(&state.claude, "three@example.com").id.clone();
    wallet.select(WalletProvider::Claude, Some(&one)).unwrap();

    wallet.remove(WalletProvider::Claude, &one).unwrap();
    wallet.remove(WalletProvider::Claude, &three).unwrap();
    let claude = wallet.state().claude;
    assert_eq!(claude.active_id, None);
    assert_eq!(claude.accounts.len(), 1);
    assert_eq!(snapshot_tree(&root), orca_before);
}

#[test]
fn the_import_makes_halv_the_owner_only_after_it_worked() {
    use crate::preferences::{accounts_owner_in_file, preferences_path, PreferencesManager};

    // Orca's data without the Orca app: Halv's registry is in use, but
    // the owner is still the default.
    let scratch = Scratch::new("orca-import-owner");
    let root = orca_import_fixture(&scratch);
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    wallet.orca_installed = |_| false;
    let prefs = PreferencesManager::open(&scratch.0).unwrap();
    let path = preferences_path(&scratch.0);
    assert_eq!(wallet.owner, None);
    assert!(wallet.state().orca_import);

    // A failed import keeps the default owner.
    let orca_file = root.join("profiles/work/profile-state.db");
    let saved = fs::read(&orca_file).unwrap();
    fs::write(&orca_file, b"not a database").unwrap();
    assert!(import_orca_and_take_ownership(&mut wallet, || prefs
        .set_accounts_owner(AccountsOwner::Halv))
    .is_err());
    assert_eq!(wallet.owner, None);
    assert_eq!(accounts_owner_in_file(&path), None);
    fs::write(&orca_file, saved).unwrap();

    // O store pode existir sem conter contas importáveis.
    let empty = orca::parse_store(&json!({"settings": {}}), &root);
    assert_eq!(
        wallet
            .import_orca_store(&root, &empty, claude::profile_login)
            .unwrap_err(),
        orca_import::NO_ORCA_ACCOUNTS
    );
    // Se a preferência não for gravada, um novo import ainda encontra a
    // carteira original, tanto em memória como em disco.
    let before = wallet.registry.clone();
    assert!(
        import_orca_and_take_ownership(&mut wallet, || Err::<(), _>("sem acesso".into())).is_err()
    );
    assert_eq!(wallet.registry, before);
    // Reabrir o registro também normaliza a versão inicial da carteira.
    assert_eq!(scratch.open().registry, sanitize(before));
    assert_eq!(wallet.owner, None);
    assert_eq!(accounts_owner_in_file(&path), None);

    let counts = import_orca_and_take_ownership(&mut wallet, || {
        prefs.set_accounts_owner(AccountsOwner::Halv)
    })
    .unwrap();
    assert_eq!(counts.linked, 3);
    assert_eq!(wallet.owner, Some(AccountsOwner::Halv));
    assert_eq!(accounts_owner_in_file(&path), Some(AccountsOwner::Halv));
    // The Orca app on this computer does not take the accounts back.
    wallet.orca_installed = orca_app_never_checked;
    assert_eq!(wallet.state().store, WalletStoreKind::Halv);
}

#[test]
fn the_import_needs_halv_as_the_owner_and_orca_data() {
    let scratch = Scratch::new("orca-import-refused");
    // Orca owns the accounts: Settings offers no import, and a call
    // changes nothing.
    let mut wallet = orca_wallet(&scratch, true);
    assert_eq!(wallet.state().store, WalletStoreKind::Orca);
    assert!(!wallet.state().orca_import);
    assert_eq!(
        wallet.import_from_orca().unwrap_err(),
        orca_import::ORCA_OWNS_ACCOUNTS
    );
    assert!(wallet.provider(WalletProvider::Claude).accounts.is_empty());

    // Halv as the owner: Settings offers the import without a look at
    // Orca's files. Without Orca's data, the import says so.
    let mut wallet = scratch.open();
    wallet.orca = Some(scratch.0.join("no-orca"));
    wallet.orca_installed = orca_app_never_checked;
    assert!(!wallet.state().orca_import, "the default owner looks first");
    wallet
        .set_owner(Some(AccountsOwner::Halv), || Ok(()))
        .unwrap();
    assert!(wallet.state().orca_import);
    assert_eq!(
        wallet.import_from_orca().unwrap_err(),
        orca_import::NO_ORCA_ACCOUNTS
    );
    wallet.orca = None;
    assert!(!wallet.state().orca_import);
}

/// Item 7 do escopo: reproduz o layout de `shareClaudeProfileHistory`
/// no Orca (5e0391545). Sem o link de `projects`, a pasta da conta não
/// vê as transcrições do usuário; a retomada não pode começar do zero.
#[test]
fn only_an_orca_folder_with_the_projects_link_sees_the_user_transcripts() {
    let scratch = Scratch::new("orca-import-history");
    let root = orca_import_fixture(&scratch);
    let cwd = scratch.0.join("project");
    fs::create_dir_all(&cwd).unwrap();
    let system = scratch.0.join("system/.claude");
    let project = crate::agent_sessions::claude_transcript_directory(&system, &cwd);
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join(format!("{ORCA_SESSION}.jsonl")), "{}\n").unwrap();

    let unlinked = root.join("claude-profiles/a1/home");
    #[cfg(unix)]
    let linked = root.join("claude-profiles/a2/home");
    assert!(crate::agent_sessions::claude_transcript_exists(
        &system,
        &cwd,
        ORCA_SESSION
    ));
    #[cfg(unix)]
    assert!(crate::agent_sessions::claude_transcript_exists(
        &linked,
        &cwd,
        ORCA_SESSION
    ));
    assert!(!crate::agent_sessions::claude_transcript_exists(
        &unlinked,
        &cwd,
        ORCA_SESSION
    ));
}

/// The first start of 1.0.5 on a profile where Orca owned the accounts.
#[test]
fn the_first_start_imports_orca_once_without_touching_orca() {
    use crate::preferences::{accounts_owner_in_file, preferences_path, PreferencesManager};

    let scratch = Scratch::new("orca-start-import");
    let root = orca_import_fixture(&scratch);
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    // Orca is installed, but without a saved owner Halv never looks for it.
    wallet.orca_installed = orca_app_never_checked;
    let prefs = PreferencesManager::open(&scratch.0).unwrap();
    let path = preferences_path(&scratch.0);
    let orca_before = snapshot_tree(&root);
    assert_eq!(wallet.owner, None);
    assert_eq!(wallet.state().store, WalletStoreKind::Halv);

    let outcome = wallet.import_orca_at_start(|| prefs.set_accounts_owner(AccountsOwner::Halv));
    assert_eq!(
        outcome,
        orca_import::StartImport::Imported(orca_import::WalletOrcaImportCounts {
            linked: 3,
            needs_sign_in: 2,
            unchanged: 0
        })
    );
    // Read-only: no byte, link, or SQLite side file changed in Orca's folder.
    assert_eq!(snapshot_tree(&root), orca_before);
    assert_eq!(wallet.owner, Some(AccountsOwner::Halv));
    assert_eq!(accounts_owner_in_file(&path), Some(AccountsOwner::Halv));

    // Orca's accounts stay in the list, and Orca's active accounts stay
    // active, so new panes keep their account after the update.
    let state = wallet.state();
    assert_eq!(state.store, WalletStoreKind::Halv);
    assert_eq!(state.orca_import_error, None);
    assert_eq!(state.claude.accounts.len(), 3);
    assert_eq!(state.codex.accounts.len(), 2);
    let claude = account(&state.claude, "one@example.com");
    assert_eq!(state.claude.active_id.as_deref(), Some(claude.id.as_str()));
    let codex = account(&state.codex, "codex@example.com");
    assert_eq!(state.codex.active_id.as_deref(), Some(codex.id.as_str()));
    assert_eq!(
        wallet.active_home(WalletProvider::Codex),
        ActiveHome::Linked(root.join("codex-accounts/c1/home"))
    );
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Linked(root.join("claude-profiles/a1/home"))
    );

    // The saved owner stops the import at the next start.
    let registry = wallet.registry.clone();
    assert_eq!(
        wallet.import_orca_at_start(|| -> Result<(), String> {
            panic!("a second start must not save the owner again")
        }),
        orca_import::StartImport::Skipped
    );
    assert_eq!(wallet.registry, registry);
    assert_eq!(snapshot_tree(&root), orca_before);
}

#[test]
fn a_repeated_start_import_is_idempotent() {
    let scratch = Scratch::new("orca-start-import-twice");
    let root = orca_import_fixture(&scratch);
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    wallet.orca_installed = orca_app_never_checked;
    // A failed save of the owner keeps the default, so the next start
    // runs the import again.
    let first = wallet.import_orca_at_start(|| Err::<(), _>("disk full".to_string()));
    assert!(matches!(first, orca_import::StartImport::Imported(_)));
    assert_eq!(wallet.owner, None);
    let registry = wallet.registry.clone();

    let mut reopened = scratch.open();
    reopened.orca = Some(root);
    reopened.orca_installed = orca_app_never_checked;
    assert_eq!(
        reopened.import_orca_at_start(|| Ok(())),
        orca_import::StartImport::Imported(orca_import::WalletOrcaImportCounts {
            linked: 0,
            needs_sign_in: 0,
            unchanged: 5
        })
    );
    assert_eq!(reopened.registry, sanitize(registry));
    assert_eq!(reopened.owner, Some(AccountsOwner::Halv));
}

#[test]
fn a_failed_start_import_keeps_the_error_and_offers_the_import() {
    use crate::preferences::{accounts_owner_in_file, preferences_path, PreferencesManager};

    let scratch = Scratch::new("orca-start-import-failed");
    let root = orca_import_fixture(&scratch);
    // A running Orca keeps a write-ahead log. Halv does not read the store
    // then, so it cannot change Orca's files.
    let wal = root.join("profiles/work/profile-state.db-wal");
    fs::write(&wal, b"").unwrap();
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    wallet.orca_installed = orca_app_never_checked;
    let prefs = PreferencesManager::open(&scratch.0).unwrap();
    let path = preferences_path(&scratch.0);
    let orca_before = snapshot_tree(&root);

    let outcome = wallet.import_orca_at_start(|| prefs.set_accounts_owner(AccountsOwner::Halv));
    assert_eq!(
        outcome,
        orca_import::StartImport::Failed(orca_import::ORCA_STORE_UNREADABLE.to_string())
    );
    assert_eq!(snapshot_tree(&root), orca_before);
    // Nothing is saved, so the next start tries again.
    assert_eq!(wallet.owner, None);
    assert_eq!(accounts_owner_in_file(&path), None);
    // The accounts do not go away silently: the UI gets the reason and
    // the offer to import.
    let state = wallet.state();
    assert_eq!(state.store, WalletStoreKind::Halv);
    assert_eq!(
        state.orca_import_error.as_deref(),
        Some(orca_import::ORCA_STORE_UNREADABLE)
    );
    assert!(state.orca_import);
    let json = serde_json::to_value(&state).unwrap();
    assert_eq!(json["orcaImportError"], orca_import::ORCA_STORE_UNREADABLE);

    // "Import from Orca" after Orca quits clears the error.
    fs::remove_file(&wal).unwrap();
    let counts = import_orca_and_take_ownership(&mut wallet, || {
        prefs.set_accounts_owner(AccountsOwner::Halv)
    })
    .unwrap();
    assert_eq!(counts.linked, 3);
    let state = wallet.state();
    assert_eq!(state.orca_import_error, None);
    assert!(serde_json::to_value(&state)
        .unwrap()
        .get("orcaImportError")
        .is_none());
    assert_eq!(accounts_owner_in_file(&path), Some(AccountsOwner::Halv));
}

/// The focus of the main window runs a failed start import again. After
/// the user quits Orca, Orca's accounts come back without a click.
#[test]
fn a_failed_start_import_runs_again_after_orca_quits() {
    use crate::preferences::{accounts_owner_in_file, preferences_path, PreferencesManager};

    let scratch = Scratch::new("orca-start-import-retry");
    let root = orca_import_fixture(&scratch);
    let wal = root.join("profiles/work/profile-state.db-wal");
    fs::write(&wal, b"").unwrap();
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    wallet.orca_installed = orca_app_never_checked;
    let prefs = PreferencesManager::open(&scratch.0).unwrap();
    let path = preferences_path(&scratch.0);
    let orca_before = snapshot_tree(&root);
    // No failure yet: a focus does nothing.
    assert!(!wallet.start_import_retry_due());

    let save = || prefs.set_accounts_owner(AccountsOwner::Halv);
    assert!(matches!(
        wallet.import_orca_at_start(save),
        orca_import::StartImport::Failed(_)
    ));
    assert!(wallet.start_import_retry_due());
    // Orca still runs: the retry fails the same way and changes nothing.
    assert!(matches!(
        wallet.import_orca_at_start(save),
        orca_import::StartImport::Failed(_)
    ));
    assert!(wallet.start_import_retry_due());
    assert!(wallet.provider(WalletProvider::Claude).accounts.is_empty());
    assert_eq!(accounts_owner_in_file(&path), None);
    assert_eq!(snapshot_tree(&root), orca_before);

    // Orca quits. The next retry imports, keeps Orca's active accounts,
    // and saves Halv as the owner, so no later focus retries.
    fs::remove_file(&wal).unwrap();
    assert!(matches!(
        wallet.import_orca_at_start(save),
        orca_import::StartImport::Imported(_)
    ));
    assert!(!wallet.start_import_retry_due());
    let state = wallet.state();
    assert_eq!(state.orca_import_error, None);
    assert_eq!(state.claude.accounts.len(), 3);
    let codex = account(&state.codex, "codex@example.com");
    assert_eq!(state.codex.active_id.as_deref(), Some(codex.id.as_str()));
    assert_eq!(accounts_owner_in_file(&path), Some(AccountsOwner::Halv));
}

/// "Import from Orca" after a failed start import takes the place of the
/// start import, so it keeps the accounts that Orca had active. Without
/// them, Claude moves to the system default and Codex has no account.
#[test]
fn import_from_orca_after_a_failed_start_keeps_orca_active_accounts() {
    use crate::preferences::{accounts_owner_in_file, preferences_path, PreferencesManager};

    let scratch = Scratch::new("orca-import-after-failed-start");
    let root = orca_import_fixture(&scratch);
    let wal = root.join("profiles/work/profile-state.db-wal");
    fs::write(&wal, b"").unwrap();
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    wallet.orca_installed = orca_app_never_checked;
    let prefs = PreferencesManager::open(&scratch.0).unwrap();
    let path = preferences_path(&scratch.0);
    let with_wal = snapshot_tree(&root);

    assert!(matches!(
        wallet.import_orca_at_start(|| prefs.set_accounts_owner(AccountsOwner::Halv)),
        orca_import::StartImport::Failed(_)
    ));
    // A click while Orca still runs fails the same way and keeps the error.
    assert_eq!(
        import_orca_and_take_ownership(&mut wallet, || {
            prefs.set_accounts_owner(AccountsOwner::Halv)
        })
        .unwrap_err(),
        orca_import::ORCA_STORE_UNREADABLE
    );
    assert!(wallet.start_import_retry_due());
    assert_eq!(accounts_owner_in_file(&path), None);
    assert_eq!(snapshot_tree(&root), with_wal);

    // Orca quits, and the user clicks "Import from Orca" before a focus
    // retry runs.
    fs::remove_file(&wal).unwrap();
    let orca_before = snapshot_tree(&root);
    let counts = import_orca_and_take_ownership(&mut wallet, || {
        prefs.set_accounts_owner(AccountsOwner::Halv)
    })
    .unwrap();
    assert_eq!(counts.linked, 3);
    assert_eq!(snapshot_tree(&root), orca_before);
    assert!(!wallet.start_import_retry_due());
    assert_eq!(accounts_owner_in_file(&path), Some(AccountsOwner::Halv));
    let state = wallet.state();
    assert_eq!(state.orca_import_error, None);
    let claude = account(&state.claude, "one@example.com");
    assert_eq!(state.claude.active_id.as_deref(), Some(claude.id.as_str()));
    let codex = account(&state.codex, "codex@example.com");
    assert_eq!(state.codex.active_id.as_deref(), Some(codex.id.as_str()));
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Linked(root.join("claude-profiles/a1/home"))
    );
    assert_eq!(
        wallet.active_home(WalletProvider::Codex),
        ActiveHome::Linked(root.join("codex-accounts/c1/home"))
    );
    // The active accounts are saved, not only kept in memory.
    let reopened = scratch.open().state();
    assert_eq!(reopened.claude.active_id, state.claude.active_id);
    assert_eq!(reopened.codex.active_id, state.codex.active_id);

    // A later import with Halv as the owner keeps the user's choice.
    wallet
        .select(WalletProvider::Claude, None)
        .expect("the system default can be selected");
    import_orca_and_take_ownership(&mut wallet, || {
        prefs.set_accounts_owner(AccountsOwner::Halv)
    })
    .unwrap();
    assert_eq!(wallet.state().claude.active_id, None);
}

/// Without a failed start import, "Import from Orca" adds Orca's accounts
/// but does not change the active account.
#[test]
fn a_plain_import_from_orca_does_not_change_the_active_account() {
    let scratch = Scratch::new("orca-import-keeps-active");
    let mut wallet = halv_wallet_with_orca(&scratch);
    import_orca_and_take_ownership(&mut wallet, || Ok(())).unwrap();
    let state = wallet.state();
    assert_eq!(state.claude.active_id, None);
    assert_eq!(state.codex.active_id, None);
}

#[test]
fn the_start_import_runs_only_without_a_saved_owner_and_with_orca_data() {
    let scratch = Scratch::new("orca-start-import-skip");
    // An explicit `orca` keeps Orca as the owner.
    let mut wallet = orca_wallet(&scratch, true);
    let never = || -> Result<(), String> { panic!("no owner is saved") };
    assert_eq!(
        wallet.import_orca_at_start(never),
        orca_import::StartImport::Skipped
    );
    assert_eq!(wallet.owner, Some(AccountsOwner::Orca));
    assert_eq!(wallet.state().store, WalletStoreKind::Orca);

    // An explicit `halv` already had its chance to import.
    wallet
        .set_owner(Some(AccountsOwner::Halv), || Ok(()))
        .unwrap();
    assert_eq!(
        wallet.import_orca_at_start(never),
        orca_import::StartImport::Skipped
    );
    assert!(wallet.provider(WalletProvider::Codex).accounts.is_empty());

    // No Orca data on this computer.
    let mut wallet = scratch.open();
    wallet.orca = Some(scratch.0.join("no-orca"));
    wallet.orca_installed = orca_app_never_checked;
    assert_eq!(
        wallet.import_orca_at_start(never),
        orca_import::StartImport::Skipped
    );
    assert_eq!(wallet.owner, None);

    // Orca's store without accounts: nothing to import, and Halv saves
    // the owner so it does not read the store again.
    let empty = scratch.0.join("empty-orca");
    fs::create_dir_all(&empty).unwrap();
    fs::write(empty.join("orca-data.json"), r#"{ "settings": {} }"#).unwrap();
    wallet.orca = Some(empty);
    let mut saved = false;
    assert_eq!(
        wallet.import_orca_at_start(|| {
            saved = true;
            Ok(())
        }),
        orca_import::StartImport::Empty
    );
    assert!(saved);
    assert_eq!(wallet.owner, Some(AccountsOwner::Halv));
    assert_eq!(wallet.state().orca_import_error, None);
}

/// "Add account" in the default Halv mode, with Orca installed: Halv's own
/// sign-in flow, no Orca call, and no write to Orca's files.
#[test]
fn halv_mode_adds_claude_and_codex_accounts_without_orca() {
    let scratch = Scratch::new("halv-add-with-orca");
    let root = orca_import_fixture(&scratch);
    let mut wallet = scratch.open();
    wallet.orca = Some(root.clone());
    wallet.orca_installed = orca_app_never_checked;
    let orca_before = snapshot_tree(&root);
    // `wallet_add_launch` and `wallet_add_finish` take the Orca path only
    // with an Orca route. The default owner has none.
    assert_eq!(wallet.orca_root(), None);

    let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
    assert!(pending.home.starts_with(scratch.0.join(ROOT_DIR)));
    sign_in_claude(&pending.home, "new-claude@example.com", "org-new");
    assert!(wallet
        .finish_add(WalletProvider::Claude, &pending.id, None)
        .unwrap());
    let codex_id = add_codex(&mut wallet, "new-codex@example.com", "acct-new").unwrap();

    let state = wallet.state();
    assert_eq!(state.store, WalletStoreKind::Halv);
    assert_eq!(state.claude.active_id.as_deref(), Some(pending.id.as_str()));
    assert_eq!(
        account(&state.claude, "new-claude@example.com").id,
        pending.id
    );
    assert_eq!(state.codex.active_id.as_deref(), Some(codex_id.as_str()));
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Managed(wallet.home(WalletProvider::Claude, &pending.id))
    );
    assert_eq!(snapshot_tree(&root), orca_before);
}
