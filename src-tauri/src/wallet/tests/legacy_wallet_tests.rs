//! A `wallet.json` of Halv 1.0.4, and the way back to 1.0.4.

use super::*;

/// The registry of Halv 1.0.4, byte for byte as 1.0.4 saves it
/// (`serde_json::to_string_pretty` of the 1.0.4 `Registry`, and a newline).
const WALLET_1_0_4: &str = include_str!("fixtures/wallet-1.0.4.json");

/// The marker that Halv 1.0.4 writes into an account folder.
fn marker_1_0_4(provider: &str, id: &str) -> String {
    format!(r#"{{"version":1,"provider":"{provider}","id":"{id}"}}"#)
}

/// The rule of Halv 1.0.4 (`Wallet::owns_folder` at v1.0.4): it owns an
/// account folder only when the marker names the folder. Its startup sweep
/// skips every other folder, so it cannot delete it.
fn owned_by_1_0_4(provider: &str, folder: &Path) -> bool {
    let name = folder.file_name().unwrap().to_str().unwrap();
    fs::read(folder.join(MARKER_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .is_some_and(|marker| marker["provider"] == provider && marker["id"] == name)
}

/// Every file below `root` with its bytes, in path order.
fn snapshot_tree(root: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut entries = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(folder) = stack.pop() {
        for entry in fs::read_dir(&folder).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else {
                entries.push((path.clone(), fs::read(&path).unwrap()));
            }
        }
    }
    entries.sort();
    entries
}

/// The registry as Halv 1.0.4 saves it again: only the fields of its
/// `AccountRecord` stay.
fn saved_by_1_0_4(registry: &Path) {
    let mut value: serde_json::Value =
        serde_json::from_slice(&fs::read(registry).unwrap()).unwrap();
    for provider in ["claude", "codex"] {
        for account in value[provider]["accounts"].as_array_mut().unwrap() {
            account.as_object_mut().unwrap().retain(|key, _| {
                [
                    "id",
                    "email",
                    "organizationId",
                    "organizationName",
                    "plan",
                    "createdAt",
                    "updatedAt",
                ]
                .contains(&key.as_str())
            });
        }
    }
    let mut text = serde_json::to_string_pretty(&value).unwrap();
    text.push('\n');
    fs::write(registry, text).unwrap();
}

#[test]
fn a_wallet_of_1_0_4_loads_with_the_same_accounts_and_folders() {
    let scratch = Scratch::new("wallet-1-0-4");
    let root = scratch.0.join(ROOT_DIR);
    fs::create_dir_all(&root).unwrap();
    let registry = root.join(REGISTRY_FILE);
    fs::write(&registry, WALLET_1_0_4).unwrap();
    let accounts = [
        ("claude", "5d3a91c07e2b", "one@example.com", "org-one"),
        ("claude", "a08f4be61c90", "two@example.com", "org-two"),
        ("codex", "e7c2049d18aa", "codex@example.com", "acct-c1"),
    ];
    for (provider, id, email, organization) in accounts {
        let folder = root.join(provider).join(id);
        fs::create_dir_all(folder.join(HOME_DIR)).unwrap();
        fs::write(folder.join(MARKER_FILE), marker_1_0_4(provider, id)).unwrap();
        match provider {
            "claude" => sign_in_claude(&folder.join(HOME_DIR), email, organization),
            _ => sign_in_codex(&folder.join(HOME_DIR), email, organization),
        }
    }
    let before = snapshot_tree(&root);

    let mut wallet = scratch.open();
    let state = wallet.state();

    // No account is lost, and every account keeps its folder.
    let ids = |accounts: &[WalletAccount]| {
        accounts
            .iter()
            .map(|account| {
                (
                    account.id.clone(),
                    account.email.clone(),
                    account.folder_missing,
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&state.claude.accounts),
        vec![
            (
                "5d3a91c07e2b".to_string(),
                "one@example.com".to_string(),
                false
            ),
            (
                "a08f4be61c90".to_string(),
                "two@example.com".to_string(),
                false
            ),
        ]
    );
    assert_eq!(
        ids(&state.codex.accounts),
        vec![(
            "e7c2049d18aa".to_string(),
            "codex@example.com".to_string(),
            false
        )]
    );
    assert_eq!(state.claude.active_id.as_deref(), Some("5d3a91c07e2b"));
    assert_eq!(state.codex.active_id, None);
    assert_eq!(state.claude.accounts[0].plan.as_deref(), Some("max"));
    assert_eq!(state.codex.accounts[0].plan.as_deref(), Some("plus"));
    assert!(!state.recovered);
    assert_eq!(
        wallet.active_home(WalletProvider::Claude),
        ActiveHome::Managed(root.join("claude/5d3a91c07e2b").join(HOME_DIR))
    );
    for (provider, id, _, _) in accounts {
        let provider = match provider {
            "claude" => WalletProvider::Claude,
            _ => WalletProvider::Codex,
        };
        let record = wallet.find(provider, id).unwrap().clone();
        assert_eq!(record.folder, None);
        assert_eq!(
            wallet.account_home(provider, &record),
            root.join(provider.folder()).join(id).join(HOME_DIR)
        );
    }
    // The load writes nothing: the registry and the markers stay as 1.0.4
    // wrote them.
    assert_eq!(fs::read_to_string(&registry).unwrap(), WALLET_1_0_4);
    assert_eq!(snapshot_tree(&root), before);

    // A save keeps the fields of 1.0.4 and adds no new one, so 1.0.4 reads
    // the file again.
    wallet
        .select(WalletProvider::Codex, Some("e7c2049d18aa"))
        .unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    let fixture: serde_json::Value = serde_json::from_str(WALLET_1_0_4).unwrap();
    assert_eq!(saved["claude"], fixture["claude"]);
    assert_eq!(saved["codex"]["accounts"], fixture["codex"]["accounts"]);
    assert_eq!(saved["codex"]["activeId"], "e7c2049d18aa");
}

/// Criterion 4 of the hardening: a sign-in in Halv that keeps the id of an
/// imported account uses a folder with another name. Halv 1.0.4 does not
/// read the `folder` field, so its startup sweep took that folder for a
/// second copy of the account and deleted it, with its Keychain items.
#[test]
fn a_folder_that_kept_an_imported_id_survives_a_downgrade_to_1_0_4() {
    let scratch = Scratch::new("downgrade-1-0-4");
    let root = scratch.0.join(ROOT_DIR);
    let registry = root.join(REGISTRY_FILE);
    let mut wallet = scratch.open();
    let target = "5d3a91c07e2b".to_string();
    let mut placeholder = AccountRecord::new(
        target.clone(),
        AccountIdentity {
            email: "one@example.com".to_string(),
            organization_id: Some("org-one".to_string()),
            organization_name: Some("Org".to_string()),
            claude_account_uuid: None,
            plan: None,
        },
        "2026-11-20T14:03:11+00:00".to_string(),
    );
    placeholder.needs_sign_in = true;
    wallet.registry.claude.accounts.push(placeholder);
    wallet.save().unwrap();

    // A new sign-in has the marker of 1.0.4.
    let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
    let folder = pending.home.parent().unwrap().to_path_buf();
    assert_eq!(
        fs::read_to_string(folder.join(MARKER_FILE)).unwrap(),
        marker_1_0_4("claude", &pending.id)
    );
    sign_in_claude(&pending.home, "one@example.com", "org-one");
    assert!(wallet
        .finish_add(WalletProvider::Claude, &pending.id, Some(&target))
        .unwrap());
    let signed_in = wallet.state().claude;
    assert_eq!(signed_in.accounts.len(), 1);
    assert_eq!(signed_in.accounts[0].id, target);

    // The marker names the account now, so 1.0.4 does not own the folder.
    let marker: serde_json::Value =
        serde_json::from_slice(&fs::read(folder.join(MARKER_FILE)).unwrap()).unwrap();
    assert_eq!(marker["id"], target.as_str());
    assert_eq!(marker["folder"], pending.id.as_str());
    assert!(!owned_by_1_0_4("claude", &folder));
    assert!(wallet.owns_folder(WalletProvider::Claude, &pending.id));

    // 1.0.4 runs and saves the registry without `folder`. A later version
    // links the folder to the account again, and deletes nothing.
    saved_by_1_0_4(&registry);
    let reopened = scratch.open();
    assert_eq!(reopened.state().claude, signed_in);
    assert_eq!(
        reopened.active_home(WalletProvider::Claude),
        ActiveHome::Managed(pending.home.clone())
    );
    assert!(pending.home.join(".claude.json").is_file());
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    assert_eq!(
        saved["claude"]["accounts"][0]["folder"],
        pending.id.as_str()
    );

    // The marker that the first version of the sign-in wrote names the
    // folder. The next start writes the account id into it.
    fs::write(
        folder.join(MARKER_FILE),
        marker_1_0_4("claude", &pending.id),
    )
    .unwrap();
    assert!(owned_by_1_0_4("claude", &folder));
    let migrated = scratch.open();
    assert_eq!(migrated.state().claude, signed_in);
    assert!(!owned_by_1_0_4("claude", &folder));

    // A removal still deletes the folder.
    let mut wallet = migrated;
    wallet.remove(WalletProvider::Claude, &target).unwrap();
    assert!(!folder.exists());
}

/// A finished sign-in folder with the name `name`, as `begin_add` makes it.
/// The file `tag` tells the folders apart.
fn signed_in_folder(wallet: &Wallet, name: &str, tag: &str) -> PathBuf {
    let folder = wallet.account_dir(WalletProvider::Claude, name);
    fs::create_dir_all(folder.join(HOME_DIR)).unwrap();
    wallet
        .write_marker(WalletProvider::Claude, name, name)
        .unwrap();
    sign_in_claude(&folder.join(HOME_DIR), "one@example.com", "org-one");
    fs::write(folder.join(HOME_DIR).join("tag"), tag).unwrap();
    folder
}

fn deleted_keychain_homes() -> Vec<PathBuf> {
    claude::DELETED_KEYCHAIN_HOMES.with(|homes| homes.borrow().clone())
}

/// Sets `needs_sign_in` on the account `id`, as a request for a new
/// sign-in does.
fn ask_for_a_new_sign_in(wallet: &mut Wallet, id: &str) {
    wallet
        .registry
        .claude
        .accounts
        .iter_mut()
        .find(|account| account.id == id)
        .unwrap()
        .needs_sign_in = true;
    wallet.save().unwrap();
}

/// The id of the account in the tests of a new sign-in.
const KEPT_ID: &str = "5d3a91c07e2b";

/// A wallet with the account `KEPT_ID`, imported with a request for a
/// sign-in. The first sign-in in Halv keeps the id, and the login is in the
/// folder `old`. Returns the wallet and the folder `old`.
fn a_kept_account_signed_in_once(scratch: &Scratch, old: &str) -> (Wallet, PathBuf) {
    let claude = WalletProvider::Claude;
    let mut wallet = scratch.open();
    let target = KEPT_ID;
    let mut placeholder = AccountRecord::new(
        target.to_string(),
        AccountIdentity {
            email: "one@example.com".to_string(),
            organization_id: Some("org-one".to_string()),
            organization_name: Some("Org".to_string()),
            claude_account_uuid: None,
            plan: None,
        },
        "2026-11-20T14:03:11+00:00".to_string(),
    );
    placeholder.needs_sign_in = true;
    wallet.registry.claude.accounts.push(placeholder);
    wallet.save().unwrap();

    // The first sign-in in Halv keeps the id, and the login is in `old`.
    let old_folder = signed_in_folder(&wallet, old, "old");
    assert!(wallet.finish_add(claude, old, Some(target)).unwrap());
    assert_eq!(
        wallet.find(claude, target).unwrap().folder.as_deref(),
        Some(old)
    );
    (wallet, old_folder)
}

/// An account that kept its id signs in again, and its login moves from
/// the folder `old` to the folder `new`. Then Halv 1.0.4 saves the
/// registry without `folder`. The next start must link the account to
/// `new`, never to `old`, and must not delete `new` or its Keychain items.
/// The sweep goes through the folders in name order, so the test runs with
/// both orders. The second sign-in comes from "Sign in as" (`with_target`)
/// or from "Add account", which sends no target.
fn a_new_sign_in_of_a_kept_account_survives_1_0_4(old: &str, new: &str, with_target: bool) {
    let claude = WalletProvider::Claude;
    let scratch = Scratch::new("relogin-1-0-4");
    let registry = scratch.0.join(ROOT_DIR).join(REGISTRY_FILE);
    let target = KEPT_ID;
    let (mut wallet, old_folder) = a_kept_account_signed_in_once(&scratch, old);

    // The second sign-in moves the login to `new`.
    ask_for_a_new_sign_in(&mut wallet, target);
    let new_folder = signed_in_folder(&wallet, new, "new");
    assert!(wallet
        .finish_add(claude, new, with_target.then_some(target))
        .unwrap());
    let signed_in = wallet.state().claude;
    assert_eq!(signed_in.accounts.len(), 1);
    assert_eq!(signed_in.accounts[0].id, target);
    assert_eq!(
        wallet.find(claude, target).unwrap().folder.as_deref(),
        Some(new)
    );

    // Only the new folder names the account. The old folder has the marker
    // of 1.0.4 again, so no start can link it to the account.
    let marker: serde_json::Value =
        serde_json::from_slice(&fs::read(new_folder.join(MARKER_FILE)).unwrap()).unwrap();
    assert_eq!(marker["id"], target);
    assert_eq!(marker["folder"], new);
    assert_eq!(
        fs::read_to_string(old_folder.join(MARKER_FILE)).unwrap(),
        marker_1_0_4("claude", old)
    );
    assert!(
        old_folder.exists(),
        "the sweep at the next start deletes it"
    );
    assert_eq!(deleted_keychain_homes(), Vec::<PathBuf>::new());

    // 1.0.4 runs and saves the registry without `folder`. 1.0.4 does not
    // own the new folder, so it leaves it.
    assert!(!owned_by_1_0_4("claude", &new_folder));
    saved_by_1_0_4(&registry);
    let reopened = scratch.open();
    assert_eq!(reopened.state().claude, signed_in);
    assert_eq!(
        reopened.find(claude, target).unwrap().folder.as_deref(),
        Some(new)
    );
    assert_eq!(
        reopened.active_home(claude),
        ActiveHome::Managed(new_folder.join(HOME_DIR))
    );
    assert_eq!(
        fs::read_to_string(new_folder.join(HOME_DIR).join("tag")).unwrap(),
        "new"
    );
    // The sweep deleted the old login and its Keychain items, and only it.
    assert!(!old_folder.exists());
    assert_eq!(deleted_keychain_homes(), vec![old_folder.join(HOME_DIR)]);
}

#[test]
fn a_new_sign_in_of_a_kept_account_survives_1_0_4_when_the_old_folder_sorts_first() {
    a_new_sign_in_of_a_kept_account_survives_1_0_4("1b3c6fc41130", "f4f098a30fc9", true);
}

#[test]
fn a_new_sign_in_of_a_kept_account_survives_1_0_4_when_the_new_folder_sorts_first() {
    a_new_sign_in_of_a_kept_account_survives_1_0_4("f4f098a30fc9", "1b3c6fc41130", true);
}

#[test]
fn a_new_sign_in_without_a_target_survives_1_0_4_when_the_old_folder_sorts_first() {
    a_new_sign_in_of_a_kept_account_survives_1_0_4("1b3c6fc41130", "f4f098a30fc9", false);
}

#[test]
fn a_new_sign_in_without_a_target_survives_1_0_4_when_the_new_folder_sorts_first() {
    a_new_sign_in_of_a_kept_account_survives_1_0_4("f4f098a30fc9", "1b3c6fc41130", false);
}

/// The marker of the new folder cannot change after a new sign-in. Then
/// the old folder must keep the marker that names the account: else no
/// folder names the account, and the sweep of 1.0.4 deletes both logins.
/// The next start writes the marker again and takes the old folder out of
/// use.
#[cfg(unix)]
#[test]
fn a_new_sign_in_keeps_the_old_folder_when_the_new_marker_cannot_change() {
    use std::os::unix::fs::PermissionsExt;

    let claude = WalletProvider::Claude;
    let scratch = Scratch::new("relogin-marker-fails");
    let target = KEPT_ID;
    let (old, new) = ("1b3c6fc41130", "f4f098a30fc9");
    let (mut wallet, old_folder) = a_kept_account_signed_in_once(&scratch, old);
    let old_marker = fs::read_to_string(old_folder.join(MARKER_FILE)).unwrap();

    ask_for_a_new_sign_in(&mut wallet, target);
    let new_folder = signed_in_folder(&wallet, new, "new");
    // A folder without write access: the marker cannot change.
    fs::set_permissions(&new_folder, fs::Permissions::from_mode(0o500)).unwrap();
    // The root user can write to any folder.
    // SAFETY: geteuid reads the effective user ID and has no preconditions.
    if unsafe { libc::geteuid() } == 0 {
        fs::set_permissions(&new_folder, fs::Permissions::from_mode(0o755)).unwrap();
        return;
    }
    assert!(wallet.finish_add(claude, new, None).unwrap());
    assert_eq!(
        wallet.find(claude, target).unwrap().folder.as_deref(),
        Some(new)
    );
    assert_eq!(
        fs::read_to_string(new_folder.join(MARKER_FILE)).unwrap(),
        marker_1_0_4("claude", new)
    );
    // The old folder still names the account, so 1.0.4 cannot delete it.
    assert_eq!(
        fs::read_to_string(old_folder.join(MARKER_FILE)).unwrap(),
        old_marker
    );
    assert!(!owned_by_1_0_4("claude", &old_folder));
    assert_eq!(deleted_keychain_homes(), Vec::<PathBuf>::new());

    // The next start marks the new folder, and deletes the old login.
    fs::set_permissions(&new_folder, fs::Permissions::from_mode(0o755)).unwrap();
    let reopened = scratch.open();
    assert_eq!(
        reopened.active_home(claude),
        ActiveHome::Managed(new_folder.join(HOME_DIR))
    );
    let marker: serde_json::Value =
        serde_json::from_slice(&fs::read(new_folder.join(MARKER_FILE)).unwrap()).unwrap();
    assert_eq!(marker["id"], target);
    assert_eq!(marker["folder"], new);
    assert!(!old_folder.exists());
    assert_eq!(deleted_keychain_homes(), vec![old_folder.join(HOME_DIR)]);
}

/// An account with its login in the folder with its own id signs in again.
/// No marker can take that folder from the account, so Halv deletes it
/// after the registry names the new folder. Then 1.0.4 cannot point the
/// account back to the old login, and the next start links the new folder.
#[test]
fn a_new_sign_in_deletes_an_old_folder_with_the_account_id_after_the_save() {
    let claude = WalletProvider::Claude;
    let scratch = Scratch::new("relogin-own-id");
    let registry = scratch.0.join(ROOT_DIR).join(REGISTRY_FILE);
    let mut wallet = scratch.open();
    let target = "5d3a91c07e2b";
    let old_folder = signed_in_folder(&wallet, target, "old");
    assert!(wallet.sweep_orphans(), "the sweep adopts the folder");
    wallet.save().unwrap();
    assert_eq!(wallet.find(claude, target).unwrap().folder, None);

    ask_for_a_new_sign_in(&mut wallet, target);
    let new = "0a1b2c3d4e5f";
    let new_folder = signed_in_folder(&wallet, new, "new");
    assert!(wallet.finish_add(claude, new, Some(target)).unwrap());

    // The saved registry names the new folder, and the old one is gone.
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    assert_eq!(saved["claude"]["accounts"][0]["id"], target);
    assert_eq!(saved["claude"]["accounts"][0]["folder"], new);
    assert!(!old_folder.exists());
    assert_eq!(deleted_keychain_homes(), vec![old_folder.join(HOME_DIR)]);

    saved_by_1_0_4(&registry);
    let reopened = scratch.open();
    assert_eq!(
        reopened.active_home(claude),
        ActiveHome::Managed(new_folder.join(HOME_DIR))
    );
    assert!(new_folder.join(HOME_DIR).join("tag").is_file());
    assert_eq!(deleted_keychain_homes(), vec![old_folder.join(HOME_DIR)]);
}
