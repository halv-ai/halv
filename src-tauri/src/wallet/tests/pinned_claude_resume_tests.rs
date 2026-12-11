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

#[cfg(unix)]
fn fake_cli_login(home: &Path, email: &str, org: &str, user: &str, credentials: bool) {
    let mut command = std::process::Command::new("/bin/sh");
    command.env_clear().arg("-c").arg(
        r#"set -eu
        printf '{"oauthAccount":{"emailAddress":"%s","organizationUuid":"%s","accountUuid":"%s"}}' \
          "$1" "$2" "$3" > "$CLAUDE_CONFIG_DIR/.claude.json"
        if [ "$4" = yes ]; then
          printf '%s' '{"claudeAiOauth":{"accessToken":"synthetic-only"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
        fi"#,
    );
    command.args([
        "fake-claude",
        email,
        org,
        user,
        if credentials { "yes" } else { "no" },
    ]);
    environment_for(WalletProvider::Claude, home).apply(&mut command);
    assert!(command.status().unwrap().success());
}

#[cfg(unix)]
#[test]
fn reconnect_signed_out_native_account_in_place_without_switching() {
    let scratch = Scratch::new("native-reconnect");
    let mut wallet = scratch.open();
    let provider = WalletProvider::Claude;
    let pinned = wallet.begin_add(provider).unwrap();
    fake_cli_login(
        &pinned.home,
        "pinned@example.invalid",
        "org-b",
        "user-b",
        true,
    );
    assert!(wallet.finish_add(provider, &pinned.id, None).unwrap());
    let active = add_claude(&mut wallet, "active@example.invalid", "org-a");
    let active_home = wallet.home(provider, &active);
    let system = wallet.system_folders();
    let shared = system.claude.unwrap();
    let system_state = system.claude_state.unwrap();
    fs::write(&system_state, b"{\"theme\":\"fixture\"}").unwrap();
    fs::write(shared.join("sessions/shared.jsonl"), b"shared transcript").unwrap();
    fs::remove_file(pinned.home.join("projects")).unwrap();
    fs::create_dir(pinned.home.join("projects")).unwrap();
    fs::write(
        pinned.home.join("projects/private.jsonl"),
        b"private transcript",
    )
    .unwrap();
    fs::write(pinned.home.join("settings.json"), b"personal settings").unwrap();
    let active_credentials = fs::read(active_home.join(".credentials.json")).unwrap();
    let state_path = pinned.home.join(".claude.json");
    let mut state: serde_json::Value =
        serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    state["localData"] = json!({"retained": true});
    fs::write(&state_path, state.to_string()).unwrap();
    let registry = wallet.root.join(REGISTRY_FILE);
    let before = fs::read(&registry).unwrap();

    fs::remove_file(pinned.home.join(".credentials.json")).unwrap();
    assert!(!wallet
        .find(provider, &pinned.id)
        .unwrap()
        .requires_sign_in());
    assert_eq!(
        resume(&wallet, &pinned.id).err().as_deref(),
        Some("pinned_claude_account_needs_login")
    );
    let listed = wallet.provider_state(provider);
    let account = listed
        .accounts
        .iter()
        .find(|account| account.id == pinned.id)
        .unwrap();
    assert_eq!(serde_json::to_value(account).unwrap()["needsSignIn"], true);
    assert!(account.managed && !account.folder_missing);
    assert_eq!(listed.active_id.as_deref(), Some(active.as_str()));

    for (email, org, user) in [
        ("active@example.invalid", "org-a", "user-a"),
        ("pinned@example.invalid", "org-a", "user-b"),
        ("pinned@example.invalid", "", "user-b"),
        ("pinned@example.invalid", "org-b", "different-user"),
    ] {
        let pending = wallet.begin_add(provider).unwrap();
        fake_cli_login(&pending.home, email, org, user, true);
        assert_eq!(
            wallet.finish_add(provider, &pending.id, Some(&pinned.id)),
            Err("wallet-sign-in-mismatch".into())
        );
        assert!(!pending.home.exists());
        assert!(!pinned.home.join(".credentials.json").exists());
        assert_eq!(fs::read(&state_path).unwrap(), state.to_string().as_bytes());
        assert_eq!(fs::read(&registry).unwrap(), before);
    }

    let pending = wallet.begin_add(provider).unwrap();
    fake_cli_login(
        &pending.home,
        "PINNED@example.invalid",
        "org-b",
        "user-b",
        false,
    );
    assert!(!wallet
        .finish_add(provider, &pending.id, Some(&pinned.id))
        .unwrap());
    assert!(!pinned.home.join(".credentials.json").exists());
    fake_cli_login(
        &pending.home,
        "PINNED@example.invalid",
        "org-b",
        "user-b",
        true,
    );
    assert!(wallet
        .finish_add(provider, &pending.id, Some(&pinned.id))
        .unwrap());
    assert!(!pending.home.exists());
    let wallet = scratch.open();
    assert_eq!(wallet.active_id(provider).as_deref(), Some(active.as_str()));
    assert_eq!(fs::read(&registry).unwrap(), before);
    assert_eq!(
        resume(&wallet, &pinned.id).unwrap().environment,
        environment_for(provider, &pinned.home)
    );
    assert!(!wallet
        .provider_state(provider)
        .accounts
        .iter()
        .any(|account| account.needs_sign_in));
    assert_eq!(
        fs::read(pinned.home.join("projects/private.jsonl")).unwrap(),
        b"private transcript"
    );
    assert!(!active_home.join("projects/private.jsonl").exists());
    assert!(!shared.join("projects/private.jsonl").exists());
    assert_eq!(
        fs::read_link(pinned.home.join("sessions")).unwrap(),
        shared.join("sessions")
    );
    assert_eq!(
        fs::read(pinned.home.join("sessions/shared.jsonl")).unwrap(),
        b"shared transcript"
    );
    assert_eq!(
        fs::read(pinned.home.join("settings.json")).unwrap(),
        b"personal settings"
    );
    assert_eq!(fs::read(&state_path).unwrap(), state.to_string().as_bytes());
    assert_eq!(
        fs::read(active_home.join(".credentials.json")).unwrap(),
        active_credentials
    );
    assert_eq!(fs::read(system_state).unwrap(), b"{\"theme\":\"fixture\"}");
    assert!(!shared.join(".credentials.json").exists());
    claude::DELETED_KEYCHAIN_HOMES.with(|homes| {
        let homes = homes.borrow();
        assert!(homes.contains(&pending.home));
        assert!(!homes.contains(&pinned.home));
        assert!(!homes.contains(&active_home));
    });
}

const LEGACY_ACTIVE: &str = "111111111111";
const LEGACY_PINNED: &str = "222222222222";
const LEGACY_PINNED_EMAIL: &str = "pinned@example.invalid";
const LEGACY_PINNED_ORG: &str = "org-b";
const LEGACY_PINNED_UUID: &str = "65b25d58-f931-4da0-a065-27700f43bba5";
const LOGGED_OUT_STATE: &str = r#"{"localData":{"keep":true}}"#;

fn legacy_native_wallet(scratch: &Scratch) -> Wallet {
    let wallet = scratch.open();
    let provider = WalletProvider::Claude;
    for id in [LEGACY_ACTIVE, LEGACY_PINNED] {
        fs::create_dir_all(wallet.home(provider, id)).unwrap();
        wallet.write_marker(provider, id, id).unwrap();
    }
    // The v1.0.7 AccountRecord has no claudeAccountUuid field. Neither
    // record was created through this version's finish_add.
    let accounts = [
        [LEGACY_ACTIVE, "active@example.invalid", "org-a"],
        [LEGACY_PINNED, LEGACY_PINNED_EMAIL, LEGACY_PINNED_ORG],
    ]
    .map(|[id, email, org]| {
        json!({
            "id": id, "email": email, "organizationId": org,
            "organizationName": "Org", "plan": null,
            "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z"
        })
    });
    fs::write(
        wallet.root.join(REGISTRY_FILE),
        json!({
            "version": 1,
            "claude": {"activeId": LEGACY_ACTIVE, "accounts": accounts},
            "codex": {"activeId": null, "accounts": []}
        })
        .to_string(),
    )
    .unwrap();
    scratch.open()
}

fn write_legacy_profile_identity(home: &Path, email: &str, org: &str, uuid: &str) {
    fs::write(
        home.join(".claude.json"),
        json!({"oauthAccount": {
            "emailAddress": email, "organizationUuid": org, "accountUuid": uuid
        }})
        .to_string(),
    )
    .unwrap();
}

#[test]
fn legacy_profile_first_explicit_launch_survives_complete_logout() {
    let scratch = Scratch::new("legacy-explicit-launch-reconnect");
    let mut wallet = legacy_native_wallet(&scratch);
    let provider = WalletProvider::Claude;
    let home = wallet.home(provider, LEGACY_PINNED);
    write_legacy_profile_identity(
        &home,
        LEGACY_PINNED_EMAIL,
        LEGACY_PINNED_ORG,
        LEGACY_PINNED_UUID,
    );
    write_oauth(&home, json!({"accessToken": "fixture-before-logout"}));
    let credentials = home.join(".credentials.json");
    let state = home.join(".claude.json");
    let registry = wallet.root.join(REGISTRY_FILE);
    let previous_credentials = fs::read(&credentials).unwrap();
    let previous_state = fs::read(&state).unwrap();
    let previous_registry = fs::read(&registry).unwrap();
    let native_id = "4f7b81c1-7cd6-43d2-b80a-dd7a293d7f52";
    let transcript = format!("projects/-fixture-project/{native_id}.jsonl");
    fs::create_dir_all(home.join("projects/-fixture-project")).unwrap();
    let history = b"private transcript of the explicit launch";

    let active_home = wallet.home(provider, LEGACY_ACTIVE);
    write_legacy_profile_identity(
        &active_home,
        "active@example.invalid",
        "org-a",
        "d4e61ff8-b289-4d6b-88ef-4e8406233cac",
    );
    write_oauth(&active_home, json!({"accessToken": "fixture-active"}));
    // Wallet reads, the effective account, and old-pin resume do not seed
    // proof. Only the commit check for a new explicit pin does.
    assert!(!wallet.provider_state(provider).accounts[1].needs_sign_in);
    let active = resolve_launch(Some(&wallet), provider, None).unwrap();
    assert_eq!(active.id.as_deref(), Some(LEGACY_ACTIVE));
    assert!(!active.pinned);
    assert!(resume(&wallet, LEGACY_PINNED).is_ok());
    let account = resolve_launch(Some(&wallet), provider, Some(LEGACY_PINNED)).unwrap();
    assert_eq!(fs::read(&registry).unwrap(), previous_registry);
    assert!(account.pinned);
    assert_eq!(account.claude_credential_location().unwrap().0, home);
    wallet.ensure_claude_pane_launch_account(&account).unwrap();
    fs::write(home.join(&transcript), history).unwrap();
    assert_eq!(fs::read(&credentials).unwrap(), previous_credentials);
    assert_eq!(fs::read(&state).unwrap(), previous_state);

    // Complete CLI logout removes both the OAuth credentials and account
    // state. Reopen the Wallet to require durable proof, not a process cache.
    fs::remove_file(&credentials).unwrap();
    fs::write(&state, LOGGED_OUT_STATE).unwrap();
    drop(wallet);
    let mut wallet = scratch.open();
    assert_eq!(
        resume(&wallet, LEGACY_PINNED).err().as_deref(),
        Some("pinned_claude_account_needs_login")
    );
    assert!(wallet.provider_state(provider).accounts[1].needs_sign_in);

    let other = wallet.begin_add(provider).unwrap();
    write_legacy_profile_identity(
        &other.home,
        LEGACY_PINNED_EMAIL,
        LEGACY_PINNED_ORG,
        "65b25d58-f931-4da0-a065-27700f43bba6",
    );
    write_oauth(&other.home, json!({"accessToken": "fixture-other-user"}));
    assert_eq!(
        wallet.finish_add(provider, &other.id, Some(LEGACY_PINNED)),
        Err("wallet-sign-in-mismatch".into())
    );
    assert!(!credentials.exists());
    assert_eq!(fs::read_to_string(&state).unwrap(), LOGGED_OUT_STATE);

    let pending = wallet.begin_add(provider).unwrap();
    write_legacy_profile_identity(
        &pending.home,
        LEGACY_PINNED_EMAIL,
        LEGACY_PINNED_ORG,
        LEGACY_PINNED_UUID,
    );
    write_oauth(&pending.home, json!({"accessToken": "fixture-reconnected"}));
    assert_eq!(
        wallet.finish_add(provider, &pending.id, Some(LEGACY_PINNED)),
        Ok(true)
    );
    let wallet = scratch.open();
    assert_eq!(wallet.active_id(provider).as_deref(), Some(LEGACY_ACTIVE));
    let resumed_home = resume(&wallet, LEGACY_PINNED)
        .unwrap()
        .claude_credential_location()
        .unwrap()
        .0;
    assert_eq!(resumed_home, home);
    assert_eq!(fs::read(resumed_home.join(&transcript)).unwrap(), history);
    assert!(!active_home.join(&transcript).exists());
    let mut expected: serde_json::Value = serde_json::from_slice(&previous_registry).unwrap();
    expected["claude"]["accounts"][1]["claudeAccountUuid"] = json!(LEGACY_PINNED_UUID);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(registry).unwrap()).unwrap(),
        expected
    );
}

#[test]
fn legacy_profile_without_proof_cannot_reconnect_after_complete_logout() {
    let provider = WalletProvider::Claude;
    for (email, org, uuid, has_credentials) in [
        (
            LEGACY_PINNED_EMAIL,
            LEGACY_PINNED_ORG,
            LEGACY_PINNED_UUID,
            false,
        ),
        (LEGACY_PINNED_EMAIL, LEGACY_PINNED_ORG, " ", true),
        (
            "other@example.invalid",
            LEGACY_PINNED_ORG,
            LEGACY_PINNED_UUID,
            true,
        ),
        (LEGACY_PINNED_EMAIL, "other-org", LEGACY_PINNED_UUID, true),
    ] {
        let scratch = Scratch::new("legacy-no-proof");
        let mut wallet = legacy_native_wallet(&scratch);
        let home = wallet.home(provider, LEGACY_PINNED);
        write_legacy_profile_identity(&home, email, org, uuid);
        if has_credentials {
            write_oauth(&home, json!({"accessToken": "fixture-only"}));
        }
        let registry = wallet.root.join(REGISTRY_FILE);
        let before = fs::read(&registry).unwrap();
        let account = resolve_launch(Some(&wallet), provider, Some(LEGACY_PINNED)).unwrap();
        wallet.ensure_claude_pane_launch_account(&account).unwrap();
        assert_eq!(fs::read(&registry).unwrap(), before);

        let credentials = home.join(".credentials.json");
        if has_credentials {
            fs::remove_file(&credentials).unwrap();
        }
        let state = home.join(".claude.json");
        fs::write(&state, LOGGED_OUT_STATE).unwrap();
        let pending = wallet.begin_add(provider).unwrap();
        write_legacy_profile_identity(
            &pending.home,
            LEGACY_PINNED_EMAIL,
            LEGACY_PINNED_ORG,
            LEGACY_PINNED_UUID,
        );
        write_oauth(&pending.home, json!({"accessToken": "fixture-only"}));
        assert_eq!(
            wallet.finish_add(provider, &pending.id, Some(LEGACY_PINNED)),
            Err("wallet-sign-in-identity-unavailable".into())
        );
        assert!(!pending.home.exists());
        assert!(!credentials.exists());
        assert_eq!(fs::read_to_string(&state).unwrap(), LOGGED_OUT_STATE);
        assert_eq!(fs::read(&registry).unwrap(), before);
        assert_eq!(
            resume(&wallet, LEGACY_PINNED).err().as_deref(),
            Some("pinned_claude_account_needs_login")
        );
    }
}

#[test]
fn native_reconnect_keeps_shared_projects_and_restores_only_missing_login_state() {
    let scratch = Scratch::new("native-reconnect-shared-projects");
    let mut wallet = scratch.open();
    let provider = WalletProvider::Claude;
    let first = wallet.begin_add(provider).unwrap();
    let email = "pinned@example.invalid";
    let authenticate = |home: &Path| {
        fs::write(
            home.join(".claude.json"),
            json!({"oauthAccount": {
                "emailAddress": email, "organizationUuid": "org-b", "accountUuid": "user-b"
            }})
            .to_string(),
        )
        .unwrap();
        write_oauth(home, json!({"accessToken": "fixture-fresh"}));
    };
    authenticate(&first.home);
    assert!(wallet.finish_add(provider, &first.id, None).unwrap());
    let id = first.id;
    let home = first.home;
    let shared = wallet.system_folders().claude.unwrap().join("projects");
    fs::write(shared.join("shared.jsonl"), b"transcript").unwrap();
    let state_file = home.join(".claude.json");
    fs::write(&state_file, b"{\"projectData\":{\"keep\":true}}").unwrap();
    let credentials = home.join(".credentials.json");
    fs::write(
        &credentials,
        json!({
            "claudeAiOauth": {"accessToken": "fixture-expired", "expiresAt": 1},
            "unrelated": {"keep": true}
        })
        .to_string(),
    )
    .unwrap();
    assert!(wallet.provider_state(provider).accounts[0].needs_sign_in);

    let pending = wallet.begin_add(provider).unwrap();
    authenticate(&pending.home);
    assert!(wallet.finish_add(provider, &pending.id, Some(&id)).unwrap());
    assert_eq!(
        fs::canonicalize(home.join("projects")).unwrap(),
        fs::canonicalize(shared).unwrap()
    );
    assert_eq!(
        fs::read(home.join("projects/shared.jsonl")).unwrap(),
        b"transcript"
    );
    let state: serde_json::Value = serde_json::from_slice(&fs::read(state_file).unwrap()).unwrap();
    assert_eq!(state["projectData"]["keep"], true);
    assert!(resume(&wallet, &id).is_ok());
    let before = fs::read(&credentials).unwrap();
    let store: serde_json::Value = serde_json::from_slice(&before).unwrap();
    assert_eq!(store["unrelated"]["keep"], true);

    let pending = wallet.begin_add(provider).unwrap();
    sign_in_claude(&pending.home, "pinned@example.invalid", "org-b");
    write_oauth(&pending.home, json!({"accessToken": "fixture-replacement"}));
    assert!(wallet.finish_add(provider, &pending.id, Some(&id)).is_err());
    assert!(fs::read(credentials).unwrap() == before);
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
    fs::remove_file(home.join(".credentials.json")).unwrap();
    let moved = scratch.0.join("moved-home");
    fs::rename(&home, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &home).unwrap();
    assert!(resume(&wallet, &id).is_err());

    let provider = WalletProvider::Claude;
    assert!(!wallet.provider_state(provider).accounts[0].needs_sign_in);
    let pending = wallet.begin_add(provider).unwrap();
    sign_in_claude(&pending.home, "pinned@example.invalid", "org-a");
    write_oauth(&pending.home, json!({ "accessToken": "fixture-fresh" }));
    assert!(wallet.finish_add(provider, &pending.id, Some(&id)).is_err());
    assert!(!moved.join(".credentials.json").exists());
}
