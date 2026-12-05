use super::*;
use crate::wallet::pinned_claude_resume::resolve;

fn add_claude(wallet: &mut Wallet, email: &str, org: &str) -> String {
    let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
    sign_in_claude(&pending.home, email, org);
    write_oauth(&pending.home, json!({ "accessToken": "fixture-only" }));
    assert!(wallet
        .finish_add(WalletProvider::Claude, &pending.id, None)
        .unwrap());
    pending.id
}

fn write_oauth(home: &Path, oauth: serde_json::Value) {
    fs::write(
        home.join(".credentials.json"),
        json!({ "claudeAiOauth": oauth }).to_string(),
    )
    .unwrap();
}

fn resume(wallet: &Wallet, id: &str) -> Result<SessionAccount, String> {
    resolve(
        wallet,
        AgentKind::Claude,
        SessionLaneKind::ClaudeSubscription,
        id,
        None,
        None,
    )
}

#[test]
fn resumes_exact_inactive_id_after_wallet_reopen() {
    let scratch = Scratch::new("pinned-reopen");
    let mut wallet = scratch.open();
    let pinned = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let active = add_claude(&mut wallet, "active@example.invalid", "org-b");
    drop(wallet);

    let wallet = scratch.open();
    assert_eq!(wallet.active_id(WalletProvider::Claude), Some(active));
    let account = resume(&wallet, &pinned).unwrap();
    assert!(account.pinned);
    assert_eq!(account.id.as_deref(), Some(pinned.as_str()));
    assert_eq!(
        account.environment,
        environment_for(
            WalletProvider::Claude,
            &wallet.home(WalletProvider::Claude, &pinned)
        )
    );
}

#[test]
fn refuses_missing_folder_without_falling_back_or_recreating_it() {
    let scratch = Scratch::new("pinned-folder");
    let mut wallet = scratch.open();
    let pinned = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    add_claude(&mut wallet, "active@example.invalid", "org-b");
    let home = wallet.home(WalletProvider::Claude, &pinned);
    files::remove_tree(&home).unwrap();
    let error = resume(&wallet, &pinned).err().unwrap();
    assert!(error == "pinned_claude_account_unavailable", "{error}");
    assert!(!home.exists());
}

#[test]
fn stale_state_does_not_count_as_a_login() {
    let scratch = Scratch::new("pinned-signed-out");
    let mut wallet = scratch.open();
    let pinned = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let home = wallet.home(WalletProvider::Claude, &pinned);
    fs::remove_file(home.join(".credentials.json")).unwrap();
    assert!(resume(&wallet, &pinned)
        .err()
        .unwrap()
        .contains("pinned_claude_account_needs_login"));
}

#[test]
fn rejects_provable_identity_change_without_leaking_identity() {
    let scratch = Scratch::new("pinned-other-identity");
    let mut wallet = scratch.open();
    let id = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let home = wallet.home(WalletProvider::Claude, &id);
    for (email, org) in [
        ("elsewhere@example.invalid", "org-a"),
        ("pinned@example.invalid", "org-b"),
    ] {
        sign_in_claude(&home, email, org);
        let error = resume(&wallet, &id).err().unwrap();
        assert!(error == "pinned_claude_account_identity_changed", "{error}");
        assert!(!error.contains("example.invalid"));
        assert!(!error.contains(home.to_str().unwrap()));
    }
}

#[test]
fn rejects_unknown_wrong_provider_and_non_subscription_pins() {
    let scratch = Scratch::new("pinned-membership");
    let mut wallet = scratch.open();
    let id = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let codex = add_codex(&mut wallet, "codex@example.invalid", "codex-a").unwrap();
    for unknown in ["", "removed", "../system", &format!(" {id}"), &codex] {
        assert!(resume(&wallet, unknown).is_err(), "accepted {unknown:?}");
    }
    for (agent, lane) in [
        (AgentKind::Claude, SessionLaneKind::ClaudeApiKey),
        (AgentKind::Zai, SessionLaneKind::ClaudeSubscription),
        (AgentKind::Codex, SessionLaneKind::CodexChatGpt),
    ] {
        assert!(resolve(&wallet, agent, lane, &id, None, None).is_err());
    }
}

#[test]
fn system_pin_uses_only_its_config_and_local_login() {
    let scratch = Scratch::new("pinned-system");
    let mut wallet = scratch.open();
    add_claude(&mut wallet, "active@example.invalid", "org-a");
    let home = wallet.system_folders().claude.unwrap();
    assert!(resume(&wallet, SYSTEM_ACCOUNT_ID).is_err());
    write_oauth(&home, json!({ "accessToken": "fixture-only" }));
    let account = resume(&wallet, SYSTEM_ACCOUNT_ID).unwrap();
    assert!(account.pinned);
    assert_eq!(account.id.as_deref(), Some(SYSTEM_ACCOUNT_ID));
    assert!(!account
        .environment
        .set
        .iter()
        .any(|(name, _)| name == "CLAUDE_CONFIG_DIR"));
    assert!(account
        .environment
        .remove
        .iter()
        .any(|name| name == "CLAUDE_CONFIG_DIR"));
    assert!(account
        .environment
        .remove
        .iter()
        .any(|name| name == "ANTHROPIC_API_KEY"));

    let custom = scratch.0.join("system-override");
    let resolve_custom = || {
        resolve(
            &wallet,
            AgentKind::Claude,
            SessionLaneKind::ClaudeSubscription,
            SYSTEM_ACCOUNT_ID,
            Some(custom.clone().into_os_string()),
            None,
        )
    };
    assert!(resolve_custom().is_err());
    fs::create_dir(&custom).unwrap();
    assert!(resolve_custom().is_err());
    write_oauth(&custom, json!({ "accessToken": "fixture-only" }));
    assert!(resolve_custom()
        .unwrap()
        .environment
        .set
        .contains(&(OsString::from("CLAUDE_CONFIG_DIR"), custom.into_os_string(),)));
}

#[test]
fn reconnect_can_change_the_folder_but_not_the_pinned_id() {
    let scratch = Scratch::new("pinned-reconnect");
    let mut wallet = scratch.open();
    let provider = WalletProvider::Claude;
    let id = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let old_home = wallet.home(provider, &id);
    wallet.provider_mut(provider).accounts[0].needs_sign_in = true;
    assert!(resume(&wallet, &id).is_err());

    let wrong = wallet.begin_add(provider).unwrap();
    sign_in_claude(&wrong.home, "other@example.invalid", "org-a");
    assert!(wallet.finish_add(provider, &wrong.id, Some(&id)).is_err());
    assert!(resume(&wallet, &id).is_err());
    let pending = wallet.begin_add(provider).unwrap();
    sign_in_claude(&pending.home, "PINNED@example.invalid", "org-a");
    write_oauth(&pending.home, json!({ "accessToken": "fixture-only" }));
    assert!(wallet.finish_add(provider, &pending.id, Some(&id)).unwrap());

    let account = resume(&scratch.open(), &id).unwrap();
    assert_eq!(account.id.as_deref(), Some(id.as_str()));
    assert_eq!(
        account.environment,
        environment_for(provider, &pending.home)
    );
    assert!(!old_home.exists());
}

#[test]
fn missing_identity_evidence_is_not_an_identity_change() {
    let scratch = Scratch::new("pinned-partial-identity");
    let mut wallet = scratch.open();
    let id = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let home = wallet.home(WalletProvider::Claude, &id);
    fs::write(
        home.join(".claude.json"),
        r#"{"oauthAccount":{"emailAddress":"PINNED@example.invalid"}}"#,
    )
    .unwrap();
    assert!(resume(&wallet, &id).is_ok());
}

#[test]
fn expired_credential_needs_a_refresh_token() {
    let scratch = Scratch::new("pinned-expired");
    let mut wallet = scratch.open();
    let id = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let home = wallet.home(WalletProvider::Claude, &id);
    write_oauth(
        &home,
        json!({ "accessToken": "fixture-only", "expiresAt": 1 }),
    );
    assert!(resume(&wallet, &id).is_err());
    write_oauth(
        &home,
        json!({ "accessToken": "fixture-only", "expiresAt": "1", "refreshToken": "fixture-refresh" }),
    );
    assert!(resume(&wallet, &id).is_ok());
}

#[cfg(unix)]
#[test]
fn managed_folder_cannot_point_at_another_profile() {
    let scratch = Scratch::new("pinned-redirect");
    let mut wallet = scratch.open();
    let id = add_claude(&mut wallet, "pinned@example.invalid", "org-a");
    let home = wallet.home(WalletProvider::Claude, &id);
    let moved = scratch.0.join("moved-home");
    fs::rename(&home, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &home).unwrap();
    assert!(resume(&wallet, &id).is_err());
}
