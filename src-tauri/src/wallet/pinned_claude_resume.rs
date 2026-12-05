//! Strict account selection for a relaunch with an existing Claude pin.

use super::{
    claude, environment_for, explicit_system_environment, inherited_environment, now_ms,
    read_identity, subscription_provider, valid_account_id, AgentKind, SessionAccount,
    SessionLaneKind, Wallet, WalletProvider, HOME_DIR, SYSTEM_ACCOUNT_ID, WALLET,
};
use serde_json::Value;
use std::{ffi::OsString, fs, path::Path};

/// Use the exact account ID from the prior session. An error blocks the
/// relaunch; this resolver must not be retried on the active account.
pub(crate) fn pinned_claude_resume_account(
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
    account_id: &str,
    nested_codex_home: Option<&Path>,
) -> Result<SessionAccount, String> {
    let guard = WALLET.lock().expect("wallet lock poisoned");
    let wallet = guard
        .as_ref()
        .ok_or_else(|| "pinned_claude_account_unsafe".to_string())?;
    resolve(
        wallet,
        agent_kind,
        lane_kind,
        account_id,
        std::env::var_os(WalletProvider::Claude.home_variable()),
        nested_codex_home,
    )
}

pub(super) fn resolve(
    wallet: &Wallet,
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
    account_id: &str,
    system_config: Option<OsString>,
    nested_codex_home: Option<&Path>,
) -> Result<SessionAccount, String> {
    let provider = WalletProvider::Claude;
    if subscription_provider(agent_kind, lane_kind) != Some(provider) {
        return Err("pinned_claude_account_unsafe".to_string());
    }
    let folder_missing = || "pinned_claude_account_unavailable".to_string();
    let (home, service, mut environment) = if account_id == SYSTEM_ACCOUNT_ID {
        let config = system_config.filter(|value| !value.is_empty());
        let service = claude::keychain_service(config.as_deref().map(Path::new));
        let environment = explicit_system_environment(provider, config.clone());
        let home = config
            .map(Into::into)
            .or_else(|| {
                wallet
                    .system
                    .as_ref()
                    .map_or_else(claude::default_config_dir, |folders| folders.claude.clone())
            })
            .filter(|home| home.is_absolute() && home.is_dir())
            .ok_or_else(folder_missing)?;
        (home, service, environment)
    } else {
        let record = wallet
            .find(provider, account_id)
            .filter(|record| valid_account_id(account_id) && valid_account_id(record.folder_name()))
            .ok_or_else(folder_missing)?;
        let provider_dir = wallet.provider_dir(provider);
        let account_dir = provider_dir.join(record.folder_name());
        let home = account_dir.join(HOME_DIR);
        // History inside this home can be shared. The home itself cannot be
        // a link to a different profile. Do not create or provision it here.
        if !home.is_absolute()
            || [&provider_dir, &account_dir, &home]
                .into_iter()
                .any(|path| !fs::symlink_metadata(path).is_ok_and(|data| data.is_dir()))
        {
            return Err(folder_missing());
        }
        if record.requires_sign_in() {
            return Err("pinned_claude_account_needs_login".to_string());
        }
        // The display cache is not evidence for a new launch. Missing fields
        // do not prove a change; compare the fields we have on both sides.
        if read_identity(provider, &home).is_some_and(|identity| {
            (!record.email.trim().is_empty() && !record.email.trim().eq_ignore_ascii_case(&identity.email))
                || matches!((&record.organization_id, &identity.organization_id), (Some(saved), Some(current)) if saved != current)
                || matches!((&record.claude_account_uuid, &identity.claude_account_uuid), (Some(saved), Some(current)) if saved != current)
        }) {
            return Err("pinned_claude_account_identity_changed".to_string());
        }
        let service = claude::keychain_service(Some(&home));
        let environment = environment_for(provider, &home);
        (home, service, environment)
    };

    if !has_local_login(&home, &service) {
        return Err("pinned_claude_account_needs_login".to_string());
    }
    if account_id == SYSTEM_ACCOUNT_ID {
        // Use the selected login store even if the supervisor inherited
        // other auth variables. Keep the System config path semantics.
        environment
            .remove
            .extend(claude::LAUNCH_ENV_REMOVE.iter().map(OsString::from));
    }
    if nested_codex_home.is_none() {
        let codex = WalletProvider::Codex;
        environment.extend(inherited_environment(codex, &wallet.active_home(codex)));
    }
    Ok(SessionAccount {
        provider,
        id: Some(account_id.to_owned()),
        environment,
        pinned: true,
    })
}

/// Recheck the same Wallet profile at the spawn boundary. The callback must
/// not take the Wallet lock, including indirectly through shell environment.
pub(crate) fn with_current_pinned_claude_account<T>(
    expected: &SessionAccount,
    commit: impl FnOnce(&SessionAccount) -> Result<T, String>,
) -> Result<T, String> {
    let guard = WALLET.lock().expect("wallet lock poisoned");
    let wallet = guard.as_ref().ok_or("pinned_claude_account_unsafe")?;
    let id = expected
        .id
        .as_deref()
        .ok_or("pinned_claude_account_unsafe")?;
    let current = resolve(
        wallet,
        AgentKind::Claude,
        SessionLaneKind::ClaudeSubscription,
        id,
        std::env::var_os(WalletProvider::Claude.home_variable()),
        // Only the Claude credential location is checked at commit.
        Some(Path::new("")),
    )?;
    if current.claude_credential_location() != expected.claude_credential_location() {
        return Err("pinned_claude_account_unsafe".into());
    }
    commit(&current)
}

/// Read only this profile's store. State metadata can survive logout and is
/// not proof of a login. This does not check remote revocation.
pub(super) fn has_local_login(home: &Path, service: &str) -> bool {
    let contents = match claude::read_keychain(service) {
        Ok(Some(contents)) => contents,
        Ok(None) => {
            let Ok(contents) = fs::read_to_string(home.join(".credentials.json")) else {
                return false;
            };
            contents
        }
        Err(()) => return false,
    };
    serde_json::from_str::<Value>(&contents)
        .is_ok_and(|credentials| usable_oauth(&credentials["claudeAiOauth"]))
}

pub(super) fn usable_oauth(oauth: &Value) -> bool {
    let has_token = |field| {
        oauth[field]
            .as_str()
            .is_some_and(|token| !token.trim().is_empty())
    };
    if !has_token("accessToken") {
        return false;
    }
    let Some(expires) = oauth.get("expiresAt") else {
        return true;
    };
    expires
        .as_u64()
        .or_else(|| expires.as_str()?.parse::<u64>().ok())
        .is_some_and(|expires| expires > now_ms() || has_token("refreshToken"))
}
