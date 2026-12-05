//! Reconnect a native Claude account without replacing its profile folder.

use super::{
    claude, files,
    pinned_claude_resume::{has_local_login, usable_oauth},
    valid_account_id, AccountRecord, Wallet, WalletProvider,
};
use serde_json::{Map, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const CLAUDE: WalletProvider = WalletProvider::Claude;
const MISMATCH: &str = "wallet-sign-in-mismatch";
const NO_PROOF: &str = "wallet-sign-in-identity-unavailable";
const UNAVAILABLE: &str = "Halv could not reconnect this Claude account safely.";
const OAUTH: &str = "claudeAiOauth";
const CREDENTIALS: &str = ".credentials.json";

impl Wallet {
    /// A full logout can erase the state file's account UUID. Keep it in
    /// the Wallet before launching a new explicit pane pin, but only from
    /// this managed profile's own usable login and matching account state.
    pub(super) fn retain_claude_account_uuid(
        &mut self,
        id: &str,
        home: &Path,
    ) -> Result<(), String> {
        let Some(index) = self
            .provider(CLAUDE)
            .accounts
            .iter()
            .position(|a| a.id == id)
        else {
            return Ok(());
        };
        let account = &self.provider(CLAUDE).accounts[index];
        if account.claude_account_uuid.is_some()
            || self.owned_claude_home(account.folder_name(), id).as_deref() != Some(home)
        {
            return Ok(());
        }
        let Some(identity) = claude::state_file(Some(home))
            .and_then(|path| read_optional(&path).ok().flatten())
            .and_then(|text| serde_json::from_str(&text).ok())
            .and_then(|state| claude::identity_from_state(&state))
        else {
            return Ok(());
        };
        let Some(uuid) = identity.claude_account_uuid else {
            return Ok(());
        };
        if !account.email.trim().eq_ignore_ascii_case(&identity.email)
            || account
                .organization_id
                .as_ref()
                .is_some_and(|saved| identity.organization_id.as_ref() != Some(saved))
            || !LoginStore::read(home, &claude::keychain_service(Some(home)))
                .is_ok_and(|login| login.usable())
        {
            return Ok(());
        }
        self.provider_mut(CLAUDE).accounts[index].claude_account_uuid = Some(uuid);
        if let Err(error) = self.save() {
            self.provider_mut(CLAUDE).accounts[index].claude_account_uuid = None;
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn claude_reconnect_needed(&self, account: &AccountRecord) -> bool {
        account.managed()
            && self
                .owned_claude_home(account.folder_name(), &account.id)
                .is_some_and(|home| !has_local_login(&home, &claude::keychain_service(Some(&home))))
    }

    fn owned_claude_home(&self, folder: &str, owner: &str) -> Option<PathBuf> {
        if !valid_account_id(folder) || !valid_account_id(owner) {
            return None;
        }
        let provider_dir = self.provider_dir(CLAUDE);
        let account_dir = self.account_dir(CLAUDE, folder);
        let home = self.home(CLAUDE, folder);
        // Shared history links inside the folder are fine. The home and its
        // parents within the wallet must not redirect to a different profile.
        (home.is_absolute()
            && [&self.root, &provider_dir, &account_dir, &home]
                .into_iter()
                .all(|path| fs::symlink_metadata(path).is_ok_and(|data| data.is_dir()))
            && !self.is_legacy_home(CLAUDE, &home)
            && fs::symlink_metadata(account_dir.join(super::MARKER_FILE))
                .is_ok_and(|data| data.is_file())
            && self
                .folder_marker(CLAUDE, folder)
                .is_some_and(|marker| marker.id == owner))
        .then_some(home)
    }

    pub(super) fn finish_claude_reconnect(
        &self,
        pending_id: &str,
        account: &AccountRecord,
    ) -> Result<bool, String> {
        let pending = self
            .owned_claude_home(pending_id, pending_id)
            .ok_or(UNAVAILABLE)?;
        let target = self
            .owned_claude_home(account.folder_name(), &account.id)
            .ok_or(UNAVAILABLE)?;
        let result = reconnect(account, &pending, &target);
        // Only the temporary sign-in folder is disposable. Keep an unfinished
        // login for the next Save, just as in the normal Add flow.
        if matches!(result, Ok(true) | Err(MISMATCH | NO_PROOF)) {
            self.discard_folder(CLAUDE, pending_id);
        }
        result.map_err(str::to_owned)
    }
}

fn reconnect(account: &AccountRecord, pending: &Path, target: &Path) -> Result<bool, &'static str> {
    let pending_service = claude::keychain_service(Some(pending));
    let target_service = claude::keychain_service(Some(target));
    if pending_service == target_service {
        return Err(UNAVAILABLE);
    }
    let mut target_login = LoginStore::read(target, &target_service)?;
    if target_login.usable() {
        // The target may have signed in since the Wallet listed it.
        return Err(MISMATCH);
    }
    let pending_state_path = claude::state_file(Some(pending)).ok_or(UNAVAILABLE)?;
    let Some(pending_state) = read_optional(&pending_state_path)? else {
        return Ok(false);
    };
    let pending_state: Value = serde_json::from_str(&pending_state).map_err(|_| UNAVAILABLE)?;
    let Some(identity) = claude::identity_from_state(&pending_state) else {
        return Ok(false);
    };
    let mut pending_login = LoginStore::read(pending, &pending_service)?;
    if !pending_login.usable() {
        return Ok(false);
    }

    let state_path = claude::state_file(Some(target)).ok_or(UNAVAILABLE)?;
    let previous_state = read_optional(&state_path)?;
    let mut state: Value = match &previous_state {
        Some(text) => serde_json::from_str(text).map_err(|_| UNAVAILABLE)?,
        None => Value::Object(Map::new()),
    };
    let new_account = &pending_state["oauthAccount"];
    let old_account = state.get("oauthAccount").filter(|value| !value.is_null());
    let local_uuid = old_account.and_then(account_uuid);
    let saved_uuid = account.claude_account_uuid.as_deref();
    // A name, email or organization is not a stable user identity. A
    // legacy record may instead prove the UUID with its surviving state.
    let Some(expected_uuid) = saved_uuid.or(local_uuid) else {
        return Err(NO_PROOF);
    };
    if !identity.email.eq_ignore_ascii_case(&account.email)
        || account.organization_id.as_ref().is_some_and(|saved| {
            saved.trim().is_empty() || identity.organization_id.as_ref() != Some(saved)
        })
        || account_uuid(new_account) != Some(expected_uuid)
        || matches!((saved_uuid, local_uuid), (Some(saved), Some(local)) if saved != local)
        || (old_account.is_some()
            && !claude::identity_from_state(&state).is_some_and(|old| {
                old.email.eq_ignore_ascii_case(&account.email)
                    && old
                        .organization_id
                        .as_ref()
                        .is_none_or(|org| identity.organization_id.as_ref() == Some(org))
            }))
    {
        return Err(MISMATCH);
    }

    // Keep unrelated fields of the current store. Only Claude OAuth moves
    // from the checked sign-in; no settings, projects, or other state move.
    let oauth = pending_login.data.remove(OAUTH).ok_or(UNAVAILABLE)?;
    target_login.data.insert(OAUTH.into(), oauth);
    let bytes =
        zeroize::Zeroizing::new(serde_json::to_vec(&target_login.data).map_err(|_| UNAVAILABLE)?);
    let install = || {
        if !keychain::install(
            &pending_service,
            pending_login.keychain,
            &target_service,
            target_login.keychain,
            &bytes,
        )? {
            files::write_private_file(&target.join(CREDENTIALS), &bytes)
                .map_err(|_| UNAVAILABLE)?;
        }
        Ok(true)
    };

    // Keep an existing state file byte-for-byte if it still names the
    // account. After logout removes that entry, restore only the login data.
    if old_account.is_some() {
        return install();
    }
    let state = state.as_object_mut().ok_or(UNAVAILABLE)?;
    state.insert("oauthAccount".into(), new_account.clone());
    state
        .entry("hasCompletedOnboarding")
        .or_insert(Value::Bool(true));
    let updated = serde_json::to_vec(&state).map_err(|_| UNAVAILABLE)?;
    files::write_private_file(&state_path, &updated).map_err(|_| UNAVAILABLE)?;
    let result = install();
    if result.is_err() && fs::read(&state_path).is_ok_and(|bytes| bytes == updated) {
        let rollback = match previous_state {
            Some(text) => files::write_private_file(&state_path, text.as_bytes()),
            None => fs::remove_file(&state_path),
        };
        if rollback.is_err() {
            eprintln!("wallet: could not restore Claude state after an unsuccessful reconnect");
        }
    }
    result
}

fn account_uuid(account: &Value) -> Option<&str> {
    account
        .get("accountUuid")?
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

struct LoginStore {
    keychain: bool,
    data: Map<String, Value>,
}

impl LoginStore {
    fn read(home: &Path, service: &str) -> Result<Self, &'static str> {
        let keychain_value = claude::read_keychain(service).map_err(|()| UNAVAILABLE)?;
        let keychain = keychain_value.is_some();
        let contents = match keychain_value {
            Some(contents) => Some(contents),
            None => read_optional(&home.join(CREDENTIALS))?,
        };
        let data = contents
            .map(zeroize::Zeroizing::new)
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Ok(Self { keychain, data })
    }

    fn usable(&self) -> bool {
        self.data.get(OAUTH).is_some_and(usable_oauth)
    }
}

fn read_optional(path: &Path) -> Result<Option<String>, &'static str> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => {
            fs::read_to_string(path).map(Some).map_err(|_| UNAVAILABLE)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(UNAVAILABLE),
    }
}

#[cfg(all(target_os = "macos", not(test)))]
mod keychain;

#[cfg(any(not(target_os = "macos"), test))]
mod keychain {
    pub(super) fn install(
        _: &str,
        _: bool,
        _: &str,
        _: bool,
        _: &[u8],
    ) -> Result<bool, &'static str> {
        Ok(false)
    }
}
