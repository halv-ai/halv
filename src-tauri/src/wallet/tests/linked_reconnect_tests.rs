use super::*;
use crate::preferences::{preferences_path, PreferencesManager};

const CLAUDE: WalletProvider = WalletProvider::Claude;
const CODEX: WalletProvider = WalletProvider::Codex;
const LEGACY_CLAUDE: &str = "legacy-claude";
const LEGACY_CODEX: &str = "legacy-codex";
const NATIVE_CODEX: &str = "native-codex";

/// Materialize the absolute paths in a v1.0.6 registry in an isolated tree.
fn legacy_fixture(scratch: &Scratch) -> (PathBuf, PathBuf, serde_json::Value) {
    let claude = scratch.0.join("external/claude/home");
    let codex = scratch.0.join("external/codex/home");
    fs::create_dir_all(&claude).unwrap();
    fs::create_dir_all(&codex).unwrap();
    sign_in_claude(&claude, "not-the-registry@example.com", "org-external");
    sign_in_codex(&codex, "not-the-registry@example.com", "acct-external");
    let root = scratch.0.join(ROOT_DIR);
    let native = root.join("codex").join(NATIVE_CODEX).join(HOME_DIR);
    fs::create_dir_all(&native).unwrap();
    sign_in_codex(&native, "native@example.com", "acct-native");
    let mut fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/wallet-1.0.6.json")).unwrap();
    fixture["claude"]["accounts"][0]["linkedHome"] = json!(claude);
    fixture["codex"]["accounts"][1]["linkedHome"] = json!(codex);
    fs::write(
        root.join(REGISTRY_FILE),
        serde_json::to_vec(&fixture).unwrap(),
    )
    .unwrap();
    (claude, codex, fixture)
}

#[test]
fn an_active_legacy_link_reports_registry_identity_and_cannot_launch() {
    let scratch = Scratch::new("legacy-read");
    let (external, _, _) = legacy_fixture(&scratch);
    let registry = scratch.0.join(ROOT_DIR).join(REGISTRY_FILE);
    let before = fs::read(&registry).unwrap();
    let mut wallet = scratch.open();
    let state = wallet.state();
    let account = &state.claude.accounts[0];
    assert!(account.needs_sign_in);
    assert!(!account.folder_missing);
    assert!(!account.managed);
    let wire = serde_json::to_value(account).unwrap();
    assert_eq!(wire["needsSignIn"], true);
    assert_eq!(wire["folderMissing"], false);
    assert_eq!(wire["managed"], false);
    assert!(wire.get("linked").is_none());
    assert_eq!(account.email, "legacy@example.com");
    assert_eq!(account.organization_name.as_deref(), Some("Legacy Org"));
    assert_eq!(state.claude.active_id.as_deref(), Some(LEGACY_CLAUDE));
    assert_eq!(
        wallet.select(CLAUDE, Some(LEGACY_CLAUDE)),
        Err(sign_in_required(CLAUDE))
    );
    for id in [None, Some(LEGACY_CLAUDE)] {
        assert_eq!(
            resolve_launch(Some(&wallet), CLAUDE, id).err(),
            Some(sign_in_required(CLAUDE))
        );
    }
    // An absent external folder must give the same result.
    fs::remove_dir_all(external).unwrap();
    assert_eq!(wallet.state(), state);
    assert_eq!(fs::read(registry).unwrap(), before);
}

#[test]
fn a_legacy_owner_does_not_hide_a_native_wallet() {
    let scratch = Scratch::new("legacy-owner");
    let (_, _, fixture) = legacy_fixture(&scratch);
    let path = preferences_path(&scratch.0);
    let accounts = json!({"owner": "orca", "unused": {"keep": true}});
    fs::write(
        &path,
        serde_json::to_vec(&json!({"accounts": accounts})).unwrap(),
    )
    .unwrap();
    let preferences = PreferencesManager::open(&scratch.0).unwrap();
    let updated = preferences.set_show_dot_shortcut(true).unwrap();
    assert!(serde_json::to_value(updated)
        .unwrap()
        .get("accounts")
        .is_none());
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["accounts"], accounts);

    let mut wallet = scratch.open();
    let state = wallet.state();
    assert_eq!(state.codex.active_id.as_deref(), Some(NATIVE_CODEX));
    let active = resolve_launch(Some(&wallet), CODEX, None).unwrap();
    assert_eq!(active.id.as_deref(), Some(NATIVE_CODEX));
    assert_eq!(
        launches::launch_home(CODEX, &active.environment.set),
        launches::LaunchHome::Folder(wallet.home(CODEX, NATIVE_CODEX))
    );
    wallet.select(CODEX, None).unwrap();
    let saved: serde_json::Value =
        serde_json::from_slice(&fs::read(wallet.root.join(REGISTRY_FILE)).unwrap()).unwrap();
    assert_eq!(saved["version"], fixture["version"]);
    assert_eq!(saved["claude"], fixture["claude"]);
    assert_eq!(saved["codex"]["accounts"], fixture["codex"]["accounts"]);
    assert_eq!(saved["codex"]["activeId"], serde_json::Value::Null);
}

#[test]
fn a_targeted_reconnect_keeps_the_id_and_order_in_a_new_native_folder() {
    let scratch = Scratch::new("legacy-reconnect");
    let (_, external, fixture) = legacy_fixture(&scratch);
    let bytes = fs::read(external.join("auth.json")).unwrap();
    let mut wallet = scratch.open();
    let pending = wallet.begin_add(CODEX).unwrap();
    assert!(!wallet
        .finish_add(CODEX, &pending.id, Some(LEGACY_CODEX))
        .unwrap());
    sign_in_codex(&pending.home, "legacy@example.com", "other-workspace");
    assert_eq!(
        wallet.finish_add(CODEX, &pending.id, Some(LEGACY_CODEX)),
        Err("wallet-sign-in-mismatch".to_string())
    );
    assert!(!pending.home.exists());
    let pending = wallet.begin_add(CODEX).unwrap();
    assert_ne!(pending.id, LEGACY_CODEX);
    assert_eq!(pending.home, wallet.home(CODEX, &pending.id));
    sign_in_codex(&pending.home, "legacy@example.com", "acct-legacy");
    assert!(wallet
        .finish_add(CODEX, &pending.id, Some(LEGACY_CODEX))
        .unwrap());
    assert!(wallet
        .finish_add(CODEX, &pending.id, Some(LEGACY_CODEX))
        .unwrap());
    let reopened = scratch.open();
    let state = reopened.state().codex;
    assert_eq!(state.active_id.as_deref(), Some(LEGACY_CODEX));
    assert_eq!(
        state
            .accounts
            .iter()
            .map(|account| account.id.as_str())
            .collect::<Vec<_>>(),
        [NATIVE_CODEX, LEGACY_CODEX]
    );
    assert!(!state.accounts[1].needs_sign_in);
    assert!(!state.accounts[1].folder_missing);
    let launch = resolve_launch(Some(&reopened), CODEX, Some(LEGACY_CODEX)).unwrap();
    assert_eq!(launch.codex_home(), Some(pending.home.clone()));
    let saved: serde_json::Value =
        serde_json::from_slice(&fs::read(reopened.root.join(REGISTRY_FILE)).unwrap()).unwrap();
    let record = &saved["codex"]["accounts"][1];
    assert_eq!(
        record["createdAt"],
        fixture["codex"]["accounts"][1]["createdAt"]
    );
    assert_eq!(record["orcaId"], "c1");
    assert_eq!(record["folder"], pending.id);
    assert!(record.get("linkedHome").is_none());
    assert_eq!(fs::read(external.join("auth.json")).unwrap(), bytes);
}

#[test]
fn adding_an_account_deduplicates_native_accounts_without_replacing_a_link() {
    let scratch = Scratch::new("legacy-dedupe");
    let mut wallet = {
        legacy_fixture(&scratch);
        scratch.open()
    };
    assert!(add_codex(&mut wallet, "NATIVE@example.com", "acct-native").is_err());
    let id = add_codex(&mut wallet, "legacy@example.com", "acct-legacy").unwrap();
    assert_ne!(id, LEGACY_CODEX);
    assert!(wallet
        .find(CODEX, LEGACY_CODEX)
        .unwrap()
        .linked_home
        .is_some());
    assert!(wallet.find(CODEX, &id).unwrap().managed());
    let claude = wallet.begin_add(CLAUDE).unwrap();
    sign_in_claude(&claude.home, "legacy@example.com", "org-legacy");
    assert!(wallet.finish_add(CLAUDE, &claude.id, None).unwrap());
    assert!(wallet
        .find(CLAUDE, LEGACY_CLAUDE)
        .unwrap()
        .linked_home
        .is_some());
}

#[test]
fn removing_an_active_legacy_link_leaves_its_folder_and_reopens_on_default() {
    let scratch = Scratch::new("legacy-remove");
    let (external, _, _) = legacy_fixture(&scratch);
    let state_file = external.join(".claude.json");
    let before = fs::read(&state_file).unwrap();
    let mut wallet = scratch.open();
    wallet.remove(CLAUDE, LEGACY_CLAUDE).unwrap();
    let reopened = scratch.open();
    assert!(reopened.state().claude.accounts.is_empty());
    assert_eq!(reopened.active_home(CLAUDE), ActiveHome::System);
    assert!(resolve_launch(Some(&reopened), CLAUDE, Some(LEGACY_CLAUDE)).is_err());
    assert_eq!(fs::read(state_file).unwrap(), before);
}

#[test]
fn a_fresh_wallet_exposes_only_native_state() {
    let scratch = Scratch::new("fresh-native");
    let wallet = scratch.open();
    let state = serde_json::to_value(wallet.state()).unwrap();
    assert_eq!(state.as_object().unwrap().len(), 3);
    assert_eq!(state["recovered"], false);
    for provider in ["claude", "codex"] {
        assert_eq!(state[provider]["activeId"], serde_json::Value::Null);
        assert_eq!(state[provider]["accounts"], json!([]));
    }
    assert!(!wallet.root.exists());
}

#[test]
fn a_claude_reconnect_ignores_the_old_folder_even_after_reopen() {
    let scratch = Scratch::new("legacy-history");
    let (external, _, _) = legacy_fixture(&scratch);
    let state_file = external.join(".claude.json");
    let before = fs::read(&state_file).unwrap();
    let mut wallet = scratch.open();
    assert!(!wallet.allows_recorded_home(CLAUDE, &external));
    let pending = wallet.begin_add(CLAUDE).unwrap();
    sign_in_claude(&pending.home, "legacy@example.com", "org-legacy");
    assert!(wallet
        .finish_add(CLAUDE, &pending.id, Some(LEGACY_CLAUDE))
        .unwrap());
    let wallet = scratch.open();
    assert_eq!(
        wallet.active_home(CLAUDE),
        ActiveHome::Managed(pending.home.clone())
    );
    assert!(wallet.allows_recorded_home(CLAUDE, &pending.home));
    assert!(!wallet.allows_recorded_home(CLAUDE, &external));
    assert_eq!(
        wallet.claude_history_folders(),
        vec![wallet.system_folders().claude.unwrap(), pending.home]
    );
    assert_eq!(fs::read(state_file).unwrap(), before);
}
