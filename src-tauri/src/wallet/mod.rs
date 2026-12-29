//! Account wallet for the Claude Code and Codex CLIs.
//!
//! The user keeps several Claude and ChatGPT logins and picks one active
//! account per provider. Each managed account lives in its own CLI folder
//! (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) under the Halv app data folder. A
//! new CLI launch gets the folder of the active account. A running CLI keeps
//! the folder it started with. "System default" means no managed account:
//! the CLI uses the user's own folder, as before the wallet.
//!
//! The design adapts the managed accounts of Orca (stablyai/orca, MIT).
//! Legacy links stay in the registry until the user signs in again or removes them.

mod claude;
mod claude_reconnect;
mod codex;
mod files;
mod launches;
mod pinned_claude_resume;
mod restart_check;

pub(crate) use claude::read_keychain;
pub(crate) use codex::eligible_subscription_plan;
pub(crate) use pinned_claude_resume::{
    pinned_claude_resume_account, with_current_pinned_claude_account,
};

use crate::agent_sessions::{AgentKind, AgentSessionManager, SessionLaneKind, SessionMode};
use crate::storage::Storage;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Emitter, State};

const ROOT_DIR: &str = "accounts";
const REGISTRY_FILE: &str = "wallet.json";
const CORRUPT_REGISTRY_FILE: &str = "wallet.json.corrupt";
const MARKER_FILE: &str = "account.json";
const HOME_DIR: &str = "home";
const REGISTRY_VERSION: u32 = 1;
/// A sign-in folder without a login is kept this long, because a login
/// terminal can outlive an app restart.
const PENDING_GRACE: Duration = Duration::from_secs(6 * 60 * 60);
pub(crate) const WALLET_CHANGED_EVENT: &str = "wallet-changed";
/// ID reservado para a pasta padrão do CLI. Os IDs da carteira são hexadecimais.
pub(crate) const SYSTEM_ACCOUNT_ID: &str = "system";

static WALLET: Mutex<Option<Wallet>> = Mutex::new(None);
// Order Open and its SQLite binding (or recovery intent) against Wallet
// removal. Take this lock before the Wallet lock and never across an await.
static CLAUDE_PANE_ACCOUNTS: Mutex<Vec<String>> = Mutex::new(Vec::new());
const CLAUDE_ACCOUNT_HAS_SAVED_PANES: &str = "claude_account_has_saved_panes";
pub(crate) const CLAUDE_ACCOUNT_PANES_UNKNOWN: &str = "claude_account_panes_unknown";

pub(crate) fn lock_claude_pane_accounts() -> std::sync::MutexGuard<'static, Vec<String>> {
    CLAUDE_PANE_ACCOUNTS
        .lock()
        .expect("Claude pane account lock poisoned")
}

// Limit continuation checks the destination before stopping the source.
// Keep removal out of that stop-to-Open window without a lock across await.
pub(crate) struct ClaudePaneDestinationHold(String);

pub(crate) fn hold_claude_pane_destination(id: &str) -> ClaudePaneDestinationHold {
    lock_claude_pane_accounts().push(id.to_owned());
    ClaudePaneDestinationHold(id.to_owned())
}

impl Drop for ClaudePaneDestinationHold {
    fn drop(&mut self) {
        let mut accounts = lock_claude_pane_accounts();
        if let Some(index) = accounts.iter().position(|id| id == &self.0) {
            accounts.swap_remove(index);
        }
    }
}
/// Parsed Claude state files, keyed by path. See `cached_identity`.
static CLAUDE_IDENTITIES: Mutex<Option<HashMap<PathBuf, CachedIdentity>>> = Mutex::new(None);
/// The account folder of each agent pane. See `launches.rs`.
static LAUNCHES: Mutex<Option<launches::LaunchRegistry>> = Mutex::new(None);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WalletProvider {
    Claude,
    Codex,
}

impl WalletProvider {
    const ALL: [Self; 2] = [Self::Claude, Self::Codex];

    fn folder(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex",
        }
    }

    fn home_variable(self) -> &'static str {
        match self {
            Self::Claude => "CLAUDE_CONFIG_DIR",
            Self::Codex => "CODEX_HOME",
        }
    }

    pub(crate) fn agent_kind(self) -> AgentKind {
        match self {
            Self::Claude => AgentKind::Claude,
            Self::Codex => AgentKind::Codex,
        }
    }

    fn subscription_lane(self) -> SessionLaneKind {
        match self {
            Self::Claude => SessionLaneKind::ClaudeSubscription,
            Self::Codex => SessionLaneKind::CodexChatGpt,
        }
    }
}

/// The login that a CLI folder holds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct AccountIdentity {
    pub email: String,
    pub claude_account_uuid: Option<String>,
    /// Claude organization UUID, or ChatGPT account (workspace) ID.
    pub organization_id: Option<String>,
    pub organization_name: Option<String>,
    pub plan: Option<String>,
}

impl AccountIdentity {
    /// One email can belong to several organizations or workspaces. Each pair
    /// is a separate account.
    fn same_account(&self, record: &AccountRecord) -> bool {
        self.email.eq_ignore_ascii_case(&record.email)
            && self.organization_id == record.organization_id
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registry {
    #[serde(default = "registry_version")]
    version: u32,
    #[serde(default)]
    claude: ProviderRegistry,
    #[serde(default)]
    codex: ProviderRegistry,
}

fn registry_version() -> u32 {
    REGISTRY_VERSION
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderRegistry {
    #[serde(default)]
    active_id: Option<String>,
    #[serde(default)]
    accounts: Vec<AccountRecord>,
}

impl ProviderRegistry {
    /// Saves the login in the sign-in folder `folder` as an account, and
    /// returns the id of the account.
    ///
    /// A login for an account that waits for a sign-in replaces that
    /// account in place. The account keeps its id and its import source, so
    /// a pane or a session that names the id stays valid. Only the folder
    /// is new. Any other login becomes a new account with the folder name
    /// as its id. Only a sign-in with a target can replace a legacy link.
    ///
    /// The second value is the old folder of the account that the login
    /// replaced, when Halv kept that login in its own folder. It is never
    /// the folder of a linked account.
    fn finish_sign_in(
        &mut self,
        folder: String,
        identity: AccountIdentity,
        now: String,
        target: Option<&str>,
    ) -> (String, Option<String>) {
        let mut matches = self.accounts.iter().enumerate().filter(|(_, account)| {
            target.map_or_else(|| account.linked_home.is_none(), |id| id == account.id)
                && account.waits_for(&identity)
        });
        let matching = matches.next().map(|(index, _)| index);
        let unique = matching.filter(|_| matches.next().is_none());
        let Some(index) = unique else {
            let mut record = AccountRecord::new(folder.clone(), identity, now);
            // Why: an older sign-in folder can have the id of an account.
            while self.accounts.iter().any(|account| account.id == record.id) {
                record.id = new_account_id();
                record.folder = Some(folder.clone());
            }
            let id = record.id.clone();
            self.accounts.push(record);
            return (id, None);
        };
        let waiting = &self.accounts[index];
        let old_folder = (waiting.linked_home.is_none() && waiting.folder_name() != folder)
            .then(|| waiting.folder_name().to_string());
        let mut record =
            AccountRecord::new(waiting.id.clone(), identity, waiting.created_at.clone());
        record.updated_at = now;
        record.orca_id = waiting.orca_id.clone();
        record.folder = Some(folder);
        let id = record.id.clone();
        self.accounts[index] = record;
        (id, old_folder)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountRecord {
    id: String,
    email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claude_account_uuid: Option<String>,
    #[serde(default)]
    organization_id: Option<String>,
    #[serde(default)]
    organization_name: Option<String>,
    #[serde(default)]
    plan: Option<String>,
    created_at: String,
    updated_at: String,
    /// Legacy link. Keep its value for compatibility, but never use it as a CLI folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    linked_home: Option<PathBuf>,
    /// Legacy import ID. Keep it for compatibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    orca_id: Option<String>,
    /// An account that already needed a new sign-in in the old registry.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    needs_sign_in: bool,
    /// The name of the managed folder, when it is not the id. A sign-in
    /// that replaces an imported account keeps the id of that account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
}

impl AccountRecord {
    fn new(id: String, identity: AccountIdentity, created_at: String) -> Self {
        Self {
            id,
            email: identity.email,
            claude_account_uuid: identity.claude_account_uuid,
            organization_id: identity.organization_id,
            organization_name: identity.organization_name,
            plan: identity.plan,
            updated_at: created_at.clone(),
            created_at,
            linked_home: None,
            orca_id: None,
            needs_sign_in: false,
            folder: None,
        }
    }

    /// The name of the account folder below the provider folder.
    fn folder_name(&self) -> &str {
        self.folder.as_deref().unwrap_or(&self.id)
    }

    /// True when Halv keeps the login of the account in its own folder.
    fn managed(&self) -> bool {
        !self.requires_sign_in()
    }

    fn requires_sign_in(&self) -> bool {
        self.needs_sign_in || self.linked_home.is_some()
    }

    /// True when this login can satisfy the sign-in request.
    fn waits_for(&self, identity: &AccountIdentity) -> bool {
        self.requires_sign_in()
            && self
                .email
                .trim()
                .eq_ignore_ascii_case(identity.email.trim())
            && match (&self.organization_id, &identity.organization_id) {
                (Some(saved), Some(login)) => saved == login,
                _ => true,
            }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountMarker {
    version: u32,
    provider: WalletProvider,
    /// The id of the account that uses the folder.
    id: String,
    /// The name of the folder, when it is not `id`. This is the folder of a
    /// sign-in that kept the id of an imported account.
    ///
    /// Why the marker names the account: Halv 1.0.4 owns a folder only when
    /// the marker id is the folder name, and it ignores the `folder` field of
    /// the registry. Its startup sweep would delete such a folder as a second
    /// copy of the account. With the account id here, 1.0.4 leaves the
    /// folder alone, and a later version can link it to the account again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletState {
    pub claude: WalletProviderState,
    pub codex: WalletProviderState,
    /// True when Halv could not read the registry at startup and rebuilt it
    /// from the account folders.
    pub recovered: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletProviderState {
    pub active_id: Option<String>,
    pub system_default: SystemDefaultAccount,
    pub accounts: Vec<WalletAccount>,
    /// The active Codex home has a supported ChatGPT subscription.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub handoff_eligible: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDefaultAccount {
    pub email: Option<String>,
    pub plan: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletAccount {
    pub id: String,
    pub email: String,
    pub organization_name: Option<String>,
    pub plan: Option<String>,
    /// The account folder is gone from disk. The account cannot launch.
    pub folder_missing: bool,
    /// Halv owns the login folder.
    pub managed: bool,
    /// The account needs a new sign-in in Halv.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_sign_in: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletSelectResult {
    pub state: WalletState,
    /// Agent panes that still run another account than the active account.
    pub stale_sessions: Vec<WalletStaleSession>,
}

/// A live agent pane that still runs an account that is no longer active.
/// A restart with the CLI session resumed moves it to the active account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletStaleSession {
    pub session_id: String,
    pub provider: WalletProvider,
    /// The active account when the pane started. `None` is System default.
    pub previous_account_id: Option<String>,
    /// The active account now. `None` is System default.
    pub next_account_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletAddFinishResult {
    pub state: WalletState,
    /// False while the sign-in folder holds no login yet.
    pub added: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletPendingAdd {
    pub pending_id: String,
    pub terminal_id: String,
}

/// The folder a provider's CLI uses for the active account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ActiveHome {
    System,
    Managed(PathBuf),
    /// The active account folder is gone. Halv refuses to launch with it,
    /// because a fallback would run the wrong account.
    Missing(PathBuf),
    /// The selected account needs a new sign-in in Halv.
    NeedsSignIn,
}

/// Environment changes that point a CLI at an account folder.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct AccountEnvironment {
    pub set: Vec<(OsString, OsString)>,
    pub remove: Vec<OsString>,
}

impl AccountEnvironment {
    pub(crate) fn apply(&self, command: &mut std::process::Command) {
        for name in &self.remove {
            command.env_remove(name);
        }
        for (name, value) in &self.set {
            command.env(name, value);
        }
    }

    pub(crate) fn apply_tokio(&self, command: &mut tokio::process::Command) {
        for name in &self.remove {
            command.env_remove(name);
        }
        for (name, value) in &self.set {
            command.env(name, value);
        }
    }

    fn extend(&mut self, other: AccountEnvironment) {
        self.remove.extend(other.remove);
        self.set.extend(other.set);
    }
}

struct PendingAccount {
    id: String,
    home: PathBuf,
}

struct CachedIdentity {
    modified: Option<SystemTime>,
    length: u64,
    identity: Option<AccountIdentity>,
}

/// The user's own CLI folders. Managed accounts share resources and history
/// with them.
#[derive(Debug, Clone, Default)]
struct SystemFolders {
    claude: Option<PathBuf>,
    claude_state: Option<PathBuf>,
    codex: Option<PathBuf>,
}

impl SystemFolders {
    fn from_environment() -> Self {
        Self {
            claude: claude::system_config_dir(),
            claude_state: claude::system_state_file(),
            codex: codex::system_home(),
        }
    }
}

struct Wallet {
    root: PathBuf,
    registry: Registry,
    recovered: bool,
    /// Tests replace the user's folders. `None` reads the environment.
    system: Option<SystemFolders>,
}

impl Wallet {
    /// Opens the wallet below `root`. An unreadable registry is moved aside,
    /// and Halv rebuilds the account list from the account folders on disk.
    fn open(root: PathBuf) -> Self {
        Self::open_with(root, None)
    }

    fn open_with(root: PathBuf, system: Option<SystemFolders>) -> Self {
        let path = root.join(REGISTRY_FILE);
        let mut recovered = false;
        let registry = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Registry>(&bytes) {
                Ok(registry) => sanitize(registry),
                Err(_) => {
                    let backup = root.join(CORRUPT_REGISTRY_FILE);
                    if let Err(error) = fs::rename(&path, &backup) {
                        eprintln!("wallet: could not move the unreadable registry aside: {error}");
                    }
                    recovered = true;
                    Registry::default()
                }
            },
            Err(error) if error.kind() == io::ErrorKind::NotFound => Registry::default(),
            Err(error) => {
                eprintln!("wallet: could not read the account list: {error}");
                recovered = true;
                Registry::default()
            }
        };
        let mut wallet = Self {
            root,
            registry,
            recovered,
            system,
        };
        if wallet.sweep_orphans() {
            if let Err(error) = wallet.save() {
                eprintln!("wallet: could not save the account list: {error}");
            }
        }
        wallet
    }

    fn system_folders(&self) -> SystemFolders {
        self.system
            .clone()
            .unwrap_or_else(SystemFolders::from_environment)
    }

    /// The id of the active account, without the rest of the state.
    fn active_id(&self, provider: WalletProvider) -> Option<String> {
        self.provider(provider).active_id.clone()
    }

    fn provider(&self, provider: WalletProvider) -> &ProviderRegistry {
        match provider {
            WalletProvider::Claude => &self.registry.claude,
            WalletProvider::Codex => &self.registry.codex,
        }
    }

    fn provider_mut(&mut self, provider: WalletProvider) -> &mut ProviderRegistry {
        match provider {
            WalletProvider::Claude => &mut self.registry.claude,
            WalletProvider::Codex => &mut self.registry.codex,
        }
    }

    fn provider_dir(&self, provider: WalletProvider) -> PathBuf {
        self.root.join(provider.folder())
    }

    fn account_dir(&self, provider: WalletProvider, id: &str) -> PathBuf {
        self.provider_dir(provider).join(id)
    }

    fn home(&self, provider: WalletProvider, id: &str) -> PathBuf {
        self.account_dir(provider, id).join(HOME_DIR)
    }

    fn account_home(&self, provider: WalletProvider, record: &AccountRecord) -> PathBuf {
        self.home(provider, record.folder_name())
    }

    /// The managed account that keeps its login in the folder `name`.
    fn folder_owner(&self, provider: WalletProvider, name: &str) -> Option<&AccountRecord> {
        self.provider(provider)
            .accounts
            .iter()
            .find(|account| account.managed() && account.folder_name() == name)
    }

    fn find(&self, provider: WalletProvider, id: &str) -> Option<&AccountRecord> {
        self.provider(provider)
            .accounts
            .iter()
            .find(|account| account.id == id)
    }

    fn save(&self) -> Result<(), String> {
        files::create_private_dir(&self.root)
            .map_err(|error| format!("Halv could not create the account folder: {error}"))?;
        let mut text = serde_json::to_string_pretty(&self.registry)
            .map_err(|error| format!("Halv could not encode the account list: {error}"))?;
        text.push('\n');
        files::write_private_file(&self.root.join(REGISTRY_FILE), text.as_bytes())
            .map_err(|error| format!("Halv could not save the account list: {error}"))
    }

    fn active_home(&self, provider: WalletProvider) -> ActiveHome {
        self.local_home(provider, self.provider(provider).active_id.as_deref())
    }

    fn local_home(&self, provider: WalletProvider, id: Option<&str>) -> ActiveHome {
        let Some(id) = id else {
            return ActiveHome::System;
        };
        self.find(provider, id).map_or_else(
            || ActiveHome::Missing(self.home(provider, id)),
            |record| self.launch_home_for_record(provider, record),
        )
    }

    fn launch_home_for_record(
        &self,
        provider: WalletProvider,
        record: &AccountRecord,
    ) -> ActiveHome {
        if record.requires_sign_in() {
            return ActiveHome::NeedsSignIn;
        }
        let home = self.account_home(provider, record);
        if home.is_dir() {
            ActiveHome::Managed(home)
        } else {
            ActiveHome::Missing(home)
        }
    }

    /// Resolve the folder and ID under the same lock.
    fn active_launch(&self, provider: WalletProvider) -> (ActiveHome, Option<String>) {
        let id = self.provider(provider).active_id.as_deref();
        (
            self.local_home(provider, id),
            Some(id.unwrap_or(SYSTEM_ACCOUNT_ID).to_owned()),
        )
    }

    fn selected_home(
        &self,
        provider: WalletProvider,
        account_id: &str,
    ) -> Result<ActiveHome, String> {
        if account_id == SYSTEM_ACCOUNT_ID {
            return Ok(ActiveHome::System);
        }
        let Some(record) = self
            .find(provider, account_id)
            .filter(|_| valid_account_id(account_id))
        else {
            return Err(format!(
                "Halv could not find this {} account. Choose another account in Settings > Connections.",
                provider.display_name()
            ));
        };
        if record.requires_sign_in() {
            return Err(sign_in_required(provider));
        }
        Ok(self.launch_home_for_record(provider, record))
    }

    /// The folder of a restart target. `None` when the wallet has no such
    /// account. Unlike `selected_home`, an account that needs a new sign-in
    /// gives `NeedsSignIn`, so the restart check can name the reason.
    fn restart_target_home(
        &self,
        provider: WalletProvider,
        account_id: &str,
    ) -> Option<ActiveHome> {
        if account_id == SYSTEM_ACCOUNT_ID {
            return Some(ActiveHome::System);
        }
        let record = self
            .find(provider, account_id)
            .filter(|_| valid_account_id(account_id))?;
        Some(self.launch_home_for_record(provider, record))
    }

    /// Accept historical paths only for native accounts and System default.
    /// Check the path text before any code looks at the folder on disk.
    fn allows_recorded_home(&self, provider: WalletProvider, home: &Path) -> bool {
        if self.is_legacy_home(provider, home) {
            return false;
        }
        let system = self.system_folders();
        let system_home = match provider {
            WalletProvider::Claude => system.claude,
            WalletProvider::Codex => system.codex,
        };
        system_home.as_deref() == Some(home)
            || home
                .parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                .is_some_and(|name| valid_account_id(name) && self.home(provider, name) == home)
    }

    fn is_legacy_home(&self, provider: WalletProvider, home: &Path) -> bool {
        self.provider(provider)
            .accounts
            .iter()
            .any(|account| account.linked_home.as_deref() == Some(home))
    }

    fn state(&self) -> WalletState {
        WalletState {
            claude: self.provider_state(WalletProvider::Claude),
            codex: self.provider_state(WalletProvider::Codex),
            recovered: self.recovered,
        }
    }

    fn provider_state(&self, provider: WalletProvider) -> WalletProviderState {
        let registry = self.provider(provider);
        WalletProviderState {
            active_id: registry.active_id.clone(),
            handoff_eligible: provider == WalletProvider::Codex
                && match self.active_home(provider) {
                    ActiveHome::System => self.system_folders().codex,
                    ActiveHome::Managed(home) => Some(home),
                    _ => None,
                }
                .is_some_and(|home| codex::handoff_eligible(&home)),
            system_default: system_default_account(provider, &self.system_folders()),
            accounts: registry
                .accounts
                .iter()
                .map(|account| {
                    let requires_sign_in = account.requires_sign_in();
                    let home = self.account_home(provider, account);
                    let missing = !requires_sign_in && !home.is_dir();
                    let needs_sign_in = requires_sign_in
                        || (provider == WalletProvider::Claude
                            && self.claude_reconnect_needed(account));
                    // Read the current login only from a native account folder.
                    let live = (!needs_sign_in && !missing)
                        .then(|| live_identity(provider, &home))
                        .flatten();
                    WalletAccount {
                        id: account.id.clone(),
                        email: live
                            .as_ref()
                            .map(|identity| identity.email.clone())
                            .unwrap_or_else(|| account.email.clone()),
                        organization_name: live
                            .as_ref()
                            .map(|identity| identity.organization_name.clone())
                            .unwrap_or_else(|| account.organization_name.clone()),
                        plan: live
                            .and_then(|identity| identity.plan)
                            .or_else(|| account.plan.clone()),
                        folder_missing: missing,
                        managed: account.managed(),
                        needs_sign_in,
                        created_at: account.created_at.clone(),
                    }
                })
                .collect(),
        }
    }

    fn select(&mut self, provider: WalletProvider, account_id: Option<&str>) -> Result<(), String> {
        if let Some(id) = account_id {
            let Some(record) = self.find(provider, id) else {
                return Err(format!(
                    "That {} account is no longer in the wallet.",
                    provider.display_name()
                ));
            };
            if record.requires_sign_in() {
                return Err(sign_in_required(provider));
            }
            if !self.account_home(provider, record).is_dir() {
                return Err(format!(
                    "The folder of this {} account is missing. Remove the account and add it again.",
                    provider.display_name()
                ));
            }
        }
        let previous = self.provider(provider).active_id.clone();
        self.provider_mut(provider).active_id = account_id.map(str::to_string);
        if let Err(error) = self.save() {
            self.provider_mut(provider).active_id = previous;
            return Err(error);
        }
        Ok(())
    }

    fn begin_add(&self, provider: WalletProvider) -> Result<PendingAccount, String> {
        let mut id = new_account_id();
        // Why: the id can become an account id, so it must be free.
        while self.find(provider, &id).is_some()
            || self.is_legacy_home(provider, &self.home(provider, &id))
            || self.account_dir(provider, &id).exists()
        {
            id = new_account_id();
        }
        let account_dir = self.account_dir(provider, &id);
        files::create_private_dir(&self.root)
            .and_then(|()| files::create_private_dir(&self.provider_dir(provider)))
            .and_then(|()| files::create_private_dir(&account_dir))
            .map_err(|error| format!("Halv could not create the account folder: {error}"))?;
        let result = self
            .write_marker(provider, &id, &id)
            .map_err(|error| format!("Halv could not mark the account folder: {error}"))
            .and_then(|()| provision(provider, &account_dir, &self.system_folders()));
        if let Err(error) = result {
            let _ = files::remove_tree(&account_dir);
            return Err(error);
        }
        Ok(PendingAccount {
            home: account_dir.join(HOME_DIR),
            id,
        })
    }

    /// Saves a sign-in folder as an account and makes it active.
    ///
    /// Returns `Ok(false)` while the folder holds no login yet. The folder
    /// stays, because the login terminal can still be running. A cancel or
    /// the startup sweep deletes it.
    fn finish_add(
        &mut self,
        provider: WalletProvider,
        id: &str,
        target_account_id: Option<&str>,
    ) -> Result<bool, String> {
        if !valid_account_id(id)
            || self.is_legacy_home(provider, &self.home(provider, id))
            || !self.owns_folder(provider, id)
        {
            return Err("Halv could not find this sign-in. Start the sign-in again.".to_string());
        }
        if self.folder_owner(provider, id).is_some() {
            return Ok(true);
        }
        if provider == WalletProvider::Claude {
            if let Some(account) = target_account_id
                .and_then(|target| self.find(provider, target))
                .filter(|account| account.managed())
            {
                return self.finish_claude_reconnect(id, account);
            }
        }
        let home = self.home(provider, id);
        let Some(mut identity) = read_identity(provider, &home) else {
            return Ok(false);
        };
        if target_account_id.is_some_and(|target| {
            !self
                .find(provider, target)
                .is_some_and(|account| account.waits_for(&identity))
        }) {
            self.discard_folder(provider, id);
            return Err("wallet-sign-in-mismatch".to_string());
        }
        if let Some(existing) = self.duplicate_of(provider, &identity) {
            let email = existing.email.clone();
            self.discard_folder(provider, id);
            return Err(format!(
                "{email} is already in the {} wallet.",
                provider.display_name()
            ));
        }
        if provider == WalletProvider::Claude {
            let source_state = self.system_folders().claude_state;
            if let Err(error) = claude::finish_sign_in(&home, source_state.as_deref()) {
                eprintln!("wallet: {error}");
            }
            identity.plan = claude::read_plan(&home);
        }
        let now = chrono::Utc::now().to_rfc3339();
        let previous = self.provider(provider).clone();
        let registry = self.provider_mut(provider);
        // `old_folder` is the folder of the old login, when the login
        // replaced an account that waits for a sign-in. That is also true
        // without a target, for example from "Add account".
        let (account_id, old_folder) =
            registry.finish_sign_in(id.to_string(), identity, now, target_account_id);
        registry.active_id = Some(account_id.clone());
        if let Err(error) = self.save() {
            *self.provider_mut(provider) = previous;
            return Err(error);
        }
        let marked = self.mark_kept_folder(provider, id, &account_id);
        // Only after the save, and only when the new folder names the
        // account. Why: if the marker of the new folder did not change, the
        // old folder must keep its marker, or no folder links to the account
        // after a downgrade, and the sweep of 1.0.4 deletes both logins.
        if let (true, Some(old_folder)) = (marked, old_folder) {
            self.retire_folder(provider, &old_folder, &account_id);
        }
        Ok(true)
    }

    fn duplicate_of(
        &self,
        provider: WalletProvider,
        identity: &AccountIdentity,
    ) -> Option<&AccountRecord> {
        self.provider(provider)
            .accounts
            .iter()
            .find(|account| account.managed() && identity.same_account(account))
    }

    /// Deletes a sign-in folder that never became an account.
    fn discard_pending(&self, provider: WalletProvider, id: &str) -> Result<(), String> {
        if !valid_account_id(id)
            || self.find(provider, id).is_some()
            || self.folder_owner(provider, id).is_some()
            || self.is_legacy_home(provider, &self.home(provider, id))
        {
            return Ok(());
        }
        if self.owns_folder(provider, id) {
            self.discard_folder(provider, id);
        }
        Ok(())
    }

    fn discard_folder(&self, provider: WalletProvider, id: &str) {
        if let Err(error) = self.delete_folder(provider, id) {
            eprintln!("wallet: could not delete an unfinished sign-in folder: {error}");
        }
    }

    fn delete_folder(&self, provider: WalletProvider, id: &str) -> io::Result<()> {
        if provider == WalletProvider::Claude {
            claude::delete_keychain_items(&self.home(provider, id));
        }
        files::remove_tree(&self.account_dir(provider, id))
    }

    fn remove_claude_pane_checked(
        &mut self,
        id: &str,
        storage: &Storage,
        pane_ids: &[String],
        unconfirmed_cli_ids: &[String],
    ) -> Result<(), String> {
        if storage
            .claude_account_has_pane_dependency(id, pane_ids, unconfirmed_cli_ids)
            .map_err(|error| {
                eprintln!("wallet: could not verify Claude pane dependencies: {error}");
                CLAUDE_ACCOUNT_PANES_UNKNOWN.to_string()
            })?
        {
            return Err(CLAUDE_ACCOUNT_HAS_SAVED_PANES.into());
        }
        self.remove(WalletProvider::Claude, id)
    }

    /// Removes an account, its folder, and the keychain items it owns. An
    /// active account falls back to System default.
    fn remove(&mut self, provider: WalletProvider, id: &str) -> Result<(), String> {
        let Some(record) = self.find(provider, id) else {
            return Err(format!(
                "That {} account is no longer in the wallet.",
                provider.display_name()
            ));
        };
        let managed = record.managed();
        let folder = record.folder_name().to_string();
        // Why first: no new launch may pick the folder while Halv deletes it.
        if self.provider(provider).active_id.as_deref() == Some(id) {
            self.select(provider, None)?;
        }
        if managed && valid_account_id(&folder) && self.owns_folder(provider, &folder) {
            self.delete_folder(provider, &folder).map_err(|error| {
                eprintln!("wallet: could not delete an account folder: {error}");
                format!(
                    "Halv could not delete the folder of this {} account. Close the sessions that use it, then try again.",
                    provider.display_name()
                )
            })?;
        }
        let previous = self.provider(provider).clone();
        self.provider_mut(provider)
            .accounts
            .retain(|account| account.id != id);
        if let Err(error) = self.save() {
            *self.provider_mut(provider) = previous;
            return Err(error);
        }
        Ok(())
    }

    /// True when `<root>/<provider>/<name>` carries Halv's marker for that
    /// folder.
    fn owns_folder(&self, provider: WalletProvider, name: &str) -> bool {
        self.folder_marker(provider, name).is_some()
    }

    /// Halv's marker of the folder `<root>/<provider>/<name>`.
    fn folder_marker(&self, provider: WalletProvider, name: &str) -> Option<AccountMarker> {
        let marker = self.account_dir(provider, name).join(MARKER_FILE);
        fs::read(marker)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<AccountMarker>(&bytes).ok())
            .filter(|marker| {
                marker.provider == provider
                    && marker.folder.as_deref().unwrap_or(&marker.id) == name
            })
    }

    /// Marks the folder `folder` as the folder of the account `account_id`.
    /// When the two are equal, the marker is the one of Halv 1.0.4.
    fn write_marker(
        &self,
        provider: WalletProvider,
        folder: &str,
        account_id: &str,
    ) -> io::Result<()> {
        let marker = AccountMarker {
            version: REGISTRY_VERSION,
            provider,
            id: account_id.to_string(),
            folder: (folder != account_id).then(|| folder.to_string()),
        };
        let text = serde_json::to_string(&marker).map_err(io::Error::other)?;
        files::write_private_file(
            &self.account_dir(provider, folder).join(MARKER_FILE),
            text.as_bytes(),
        )
    }

    /// Writes the account id into the marker of a sign-in folder that kept
    /// the id of another account. See `AccountMarker::folder`.
    ///
    /// Returns true when the marker of the folder names the account after
    /// the call.
    fn mark_kept_folder(&self, provider: WalletProvider, folder: &str, account_id: &str) -> bool {
        let marker = self.folder_marker(provider, folder);
        if folder == account_id || marker.as_ref().is_none_or(|marker| marker.id == account_id) {
            return marker.is_some_and(|marker| marker.id == account_id);
        }
        if let Err(error) = self.write_marker(provider, folder, account_id) {
            eprintln!("wallet: could not mark the folder of an account: {error}");
            return false;
        }
        true
    }

    /// Takes the old folder `name` of the account `account_id` out of use,
    /// after a new sign-in of the account moved its login to another folder.
    ///
    /// Why: only the current folder of an account can link to it again.
    /// Halv 1.0.4 drops the `folder` field of the registry. If the old
    /// folder still named the account, a later start could link the old
    /// folder to the account again, and delete the new one as a second copy.
    ///
    /// The old folder gets the marker of Halv 1.0.4 again, so it is a usual
    /// sign-in folder. The startup sweep of this version and of 1.0.4
    /// deletes it as a second copy of the account. A folder with the name
    /// of the account id cannot get a marker that leaves the account, so
    /// Halv deletes it now. The caller saved the new folder before.
    fn retire_folder(&self, provider: WalletProvider, name: &str, account_id: &str) {
        if !self
            .folder_marker(provider, name)
            .is_some_and(|marker| marker.id == account_id)
        {
            return;
        }
        if name == account_id {
            self.discard_folder(provider, name);
        } else if let Err(error) = self.write_marker(provider, name, name) {
            eprintln!("wallet: could not mark the old folder of an account: {error}");
        }
    }

    /// `mark_kept_folder` for every account of `provider`. A failed write at
    /// the sign-in gets one more try at each start.
    fn mark_kept_folders(&self, provider: WalletProvider) {
        let kept = self
            .provider(provider)
            .accounts
            .iter()
            .filter(|account| account.managed())
            .filter_map(|account| Some((account.folder.clone()?, account.id.clone())))
            .collect::<Vec<_>>();
        for (folder, id) in kept {
            self.mark_kept_folder(provider, &folder, &id);
        }
    }

    /// Links the folder `name` again to the account that its marker names.
    ///
    /// Halv 1.0.4 drops the `folder` field when it saves the registry. Then
    /// the account names a folder with its id, which does not exist, and its
    /// login stays in the folder of the sign-in. Returns false when the
    /// folder is not that case.
    fn relink_kept_folder(&mut self, provider: WalletProvider, name: &str, owner: &str) -> bool {
        let marked = self
            .folder_marker(provider, name)
            .is_some_and(|marker| marker.id == owner && marker.folder.as_deref() == Some(name));
        if !marked || self.account_dir(provider, owner).exists() {
            return false;
        }
        let Some(account) = self
            .provider_mut(provider)
            .accounts
            .iter_mut()
            .find(|account| account.id == owner && account.managed() && account.folder.is_none())
        else {
            return false;
        };
        account.folder = Some(name.to_string());
        true
    }

    /// Adopts finished sign-in folders that are not in the registry, and
    /// deletes old unfinished ones. Returns true when the registry changed.
    fn sweep_orphans(&mut self) -> bool {
        let mut changed = false;
        for provider in WalletProvider::ALL {
            self.mark_kept_folders(provider);
            let Ok(entries) = fs::read_dir(self.provider_dir(provider)) else {
                continue;
            };
            let mut ids = entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
                .filter(|id| valid_account_id(id))
                .collect::<Vec<_>>();
            ids.sort();
            for id in ids {
                if self.find(provider, &id).is_some()
                    || self.folder_owner(provider, &id).is_some()
                    || self.is_legacy_home(provider, &self.home(provider, &id))
                    || !self.owns_folder(provider, &id)
                {
                    continue;
                }
                let home = self.home(provider, &id);
                match read_identity(provider, &home) {
                    Some(identity) => {
                        let owner = self
                            .duplicate_of(provider, &identity)
                            .map(|account| account.id.clone());
                        match owner {
                            None => {
                                let created = folder_time(&self.account_dir(provider, &id))
                                    .map(|time| {
                                        chrono::DateTime::<chrono::Utc>::from(time).to_rfc3339()
                                    })
                                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
                                let (account_id, _) = self.provider_mut(provider).finish_sign_in(
                                    id.clone(),
                                    identity,
                                    created,
                                    None,
                                );
                                self.mark_kept_folder(provider, &id, &account_id);
                                changed = true;
                            }
                            Some(owner) if self.relink_kept_folder(provider, &id, &owner) => {
                                changed = true;
                            }
                            Some(_) => self.discard_folder(provider, &id),
                        }
                    }
                    None => {
                        let old = folder_time(&self.account_dir(provider, &id))
                            .and_then(|time| time.elapsed().ok())
                            .is_some_and(|age| age > PENDING_GRACE);
                        if old {
                            self.discard_folder(provider, &id);
                        }
                    }
                }
            }
        }
        changed
    }
}

fn folder_time(path: &Path) -> Option<SystemTime> {
    fs::metadata(path.join(MARKER_FILE))
        .and_then(|metadata| metadata.modified())
        .ok()
}

fn sanitize(mut registry: Registry) -> Registry {
    for provider in [&mut registry.claude, &mut registry.codex] {
        let mut seen = std::collections::HashSet::new();
        let mut folders = std::collections::HashSet::new();
        provider.accounts.retain(|account| {
            valid_account_id(&account.id)
                // The folder name becomes a path below the provider folder.
                && account.folder.as_deref().is_none_or(valid_account_id)
                && seen.insert(account.id.clone())
                && (!account.managed() || folders.insert(account.folder_name().to_string()))
        });
        if provider.active_id.as_ref().is_some_and(|id| {
            !provider.accounts.iter().any(|account| {
                &account.id == id && (account.linked_home.is_some() || !account.needs_sign_in)
            })
        }) {
            provider.active_id = None;
        }
    }
    registry.version = REGISTRY_VERSION;
    registry
}

fn sign_in_required(provider: WalletProvider) -> String {
    format!(
        "Sign in to this {} account in Halv before you use it. Select Sign in beside the account.",
        provider.display_name()
    )
}

/// Account ids become folder names, so only a safe alphabet is valid.
fn valid_account_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// A short id keeps the folder paths short. Codex places a socket in its
/// home, and the OS limits socket paths to about 100 bytes.
fn new_account_id() -> String {
    format!("{:012x}", rand::random::<u64>() & 0xffff_ffff_ffff)
}

fn provision(
    provider: WalletProvider,
    account_dir: &Path,
    system: &SystemFolders,
) -> Result<(), String> {
    let home = account_dir.join(HOME_DIR);
    match provider {
        WalletProvider::Claude => claude::provision(&home, account_dir, system.claude.as_deref()),
        WalletProvider::Codex => codex::provision(&home, system.codex.as_deref()),
    }
}

fn read_identity(provider: WalletProvider, home: &Path) -> Option<AccountIdentity> {
    match provider {
        WalletProvider::Claude => claude::read_identity(&claude::state_file(Some(home))?),
        WalletProvider::Codex => codex::read_identity(home),
    }
}

fn system_default_account(
    provider: WalletProvider,
    system: &SystemFolders,
) -> SystemDefaultAccount {
    let identity = match provider {
        WalletProvider::Claude => system.claude_state.as_deref().and_then(cached_identity),
        WalletProvider::Codex => system.codex.as_deref().and_then(codex::read_identity),
    };
    SystemDefaultAccount {
        email: identity.as_ref().map(|identity| identity.email.clone()),
        plan: identity.and_then(|identity| identity.plan),
    }
}

/// A Claude state file can be several megabytes, and every running Claude
/// Code rewrites it. Halv parses it again only when it changed.
fn cached_identity(path: &Path) -> Option<AccountIdentity> {
    let metadata = fs::metadata(path).ok()?;
    let modified = metadata.modified().ok();
    let length = metadata.len();
    let mut guard = CLAUDE_IDENTITIES
        .lock()
        .expect("wallet identity cache lock poisoned");
    let cache = guard.get_or_insert_with(HashMap::new);
    if let Some(cached) = cache.get(path) {
        if cached.modified == modified && cached.length == length {
            return cached.identity.clone();
        }
    }
    let identity = claude::read_identity(path);
    cache.insert(
        path.to_path_buf(),
        CachedIdentity {
            modified,
            length,
            identity: identity.clone(),
        },
    );
    identity
}

/// The login an account folder holds now. A re-login in the folder can
/// change it after the account was added.
fn live_identity(provider: WalletProvider, home: &Path) -> Option<AccountIdentity> {
    match provider {
        WalletProvider::Claude => {
            claude::state_file(Some(home)).and_then(|path| cached_identity(&path))
        }
        WalletProvider::Codex => codex::read_identity(home),
    }
}

/// Loads the wallet from the Halv app data folder. Call once at startup.
pub(crate) fn init(app_data_dir: &Path) {
    let root = app_data_dir.join(ROOT_DIR);
    *LAUNCHES.lock().expect("wallet launch lock poisoned") =
        Some(launches::LaunchRegistry::open(&root, now_ms()));
    *WALLET.lock().expect("wallet lock poisoned") = Some(Wallet::open(root));
}

fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or_default()
}

/// The wallet provider of a subscription pane. Other lanes do not use the
/// wallet.
fn subscription_provider(
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
) -> Option<WalletProvider> {
    WalletProvider::ALL.into_iter().find(|provider| {
        provider.agent_kind() == agent_kind && provider.subscription_lane() == lane_kind
    })
}

/// Registra a pasta do pane com a mesma conta usada no lançamento.
pub(crate) fn record_launch(
    session_id: &str,
    account: &SessionAccount,
    env: &[(OsString, OsString)],
) {
    let home = launches::launch_home(account.provider, env);
    let account_id = match account.id.as_deref() {
        Some(SYSTEM_ACCOUNT_ID) => None,
        Some(id) => Some(id.to_owned()),
        None => with_wallet(|wallet| Ok(wallet.active_id(account.provider)))
            .ok()
            .flatten(),
    };
    if let Some(registry) = LAUNCHES
        .lock()
        .expect("wallet launch lock poisoned")
        .as_mut()
    {
        registry.record(
            session_id,
            account.provider,
            home,
            account_id,
            account.pinned,
            now_ms(),
        );
    }
}

/// Conserva a pasta efetiva do Codex se o supervisor manteve o pane vivo.
#[cfg(any(unix, test))]
pub(crate) fn pinned_codex_launch_home(session_id: &str) -> Option<PathBuf> {
    let home = LAUNCHES
        .lock()
        .expect("wallet launch lock poisoned")
        .as_ref()?
        .pinned_home(session_id, WalletProvider::Codex)?
        .clone();
    match native_recorded_home(WalletProvider::Codex, home)? {
        launches::LaunchHome::Folder(home) => Some(home),
        launches::LaunchHome::System => None,
    }
}

/// Returns the projects directory of the Claude account recorded at launch.
/// Never consult the current wallet selection for a running pane.
pub(crate) fn recorded_claude_projects(session_id: &str) -> Option<PathBuf> {
    let home = recorded_claude_home(session_id)?;
    claude_projects_for_home(native_recorded_home(WalletProvider::Claude, home)?)
}

fn recorded_claude_home(session_id: &str) -> Option<launches::LaunchHome> {
    LAUNCHES.lock().ok()?.as_ref()?.home(session_id).cloned()
}

fn claude_projects_for_home(home: launches::LaunchHome) -> Option<PathBuf> {
    match home {
        launches::LaunchHome::Folder(home) => Some(home.join("projects")),
        launches::LaunchHome::System => {
            claude::default_config_dir().map(|home| home.join("projects"))
        }
    }
}

/// Só as lanes de assinatura de Claude e Codex aceitam uma conta explícita.
pub(crate) fn check_launch_account(
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
    account_id: Option<&str>,
) -> Result<(), String> {
    match account_id {
        None => Ok(()),
        Some(_) if subscription_provider(agent_kind, lane_kind).is_none() => Err(
            "Only a Claude subscription or ChatGPT session can start with a chosen account."
                .to_string(),
        ),
        Some(account_id) if account_id.trim().is_empty() => {
            Err("The chosen account is empty. Choose an account again.".to_string())
        }
        Some(_) => Ok(()),
    }
}

/// The folder that a new launch of `provider` gets now. `None` when Halv
/// cannot launch with the active account, because then a restart would
/// fail.
fn current_launch_home(provider: WalletProvider) -> Option<launches::LaunchHome> {
    match active_home(provider) {
        ActiveHome::System => Some(launches::LaunchHome::System),
        ActiveHome::Managed(home) => Some(launches::LaunchHome::Folder(home)),
        ActiveHome::Missing(_) | ActiveHome::NeedsSignIn => None,
    }
}

/// `current_launch_home` of each provider, read once before the launch
/// registry lock.
fn current_launch_homes() -> impl Fn(WalletProvider) -> Option<launches::LaunchHome> {
    let homes = WalletProvider::ALL.map(|provider| (provider, current_launch_home(provider)));
    move |provider| {
        homes
            .iter()
            .find(|(candidate, _)| *candidate == provider)
            .and_then(|(_, home)| home.clone())
    }
}

/// The live agent panes in Halv's terminals that run another account than
/// the active account. Explicitly pinned panes, chat sessions, and external
/// terminals never participate in a restart on the global account.
fn stale_sessions(manager: &AgentSessionManager) -> Vec<WalletStaleSession> {
    let live = manager
        .list()
        .into_iter()
        .filter(|session| {
            session.mode == SessionMode::TerminalEmbedded
                && session.pinned_account_id.is_none()
                && matches!(
                    session.status.as_str(),
                    "starting" | "running" | "waiting_input"
                )
        })
        .filter_map(|session| {
            subscription_provider(session.agent_kind, session.lane_kind)
                .map(|provider| (session.id, provider))
        })
        .collect::<Vec<_>>();
    if live.is_empty() {
        return Vec::new();
    }
    let homes = current_launch_homes();
    let next_ids = WalletProvider::ALL.map(|provider| {
        let id = with_wallet(|wallet| Ok(wallet.active_id(provider)))
            .ok()
            .flatten();
        (provider, id)
    });
    let stale = LAUNCHES
        .lock()
        .expect("wallet launch lock poisoned")
        .as_ref()
        .map(|registry| registry.stale(&live, &homes))
        .unwrap_or_default();
    stale
        .into_iter()
        .map(|launch| WalletStaleSession {
            next_account_id: next_ids
                .iter()
                .find(|(provider, _)| *provider == launch.provider)
                .and_then(|(_, id)| id.clone()),
            session_id: launch.session_id,
            provider: launch.provider,
            previous_account_id: launch.previous_account_id,
        })
        .collect()
}

fn with_wallet<T>(operation: impl FnOnce(&mut Wallet) -> Result<T, String>) -> Result<T, String> {
    let mut guard = WALLET.lock().expect("wallet lock poisoned");
    let wallet = guard
        .as_mut()
        .ok_or_else(|| "The account wallet is not ready yet.".to_string())?;
    operation(wallet)
}

/// The active folder of a provider. A process without a wallet, such as the
/// savings MCP server, reports System default and reads the inherited
/// environment instead.
pub(crate) fn active_home(provider: WalletProvider) -> ActiveHome {
    WALLET
        .lock()
        .expect("wallet lock poisoned")
        .as_ref()
        .map(|wallet| wallet.active_home(provider))
        .unwrap_or(ActiveHome::System)
}

/// The Claude config folder for usage reads: the active account folder, else
/// `CLAUDE_CONFIG_DIR`, else `~/.claude`.
pub(crate) fn claude_config_dir() -> Option<PathBuf> {
    match active_home(WalletProvider::Claude) {
        ActiveHome::Managed(home) | ActiveHome::Missing(home) => Some(home),
        ActiveHome::NeedsSignIn => None,
        ActiveHome::System => claude::system_config_dir(),
    }
}

/// The Claude state file (`.claude.json`) of the active account.
pub(crate) fn claude_state_file() -> Option<PathBuf> {
    match active_home(WalletProvider::Claude) {
        ActiveHome::Managed(home) | ActiveHome::Missing(home) => claude::state_file(Some(&home)),
        ActiveHome::NeedsSignIn => None,
        ActiveHome::System => claude::system_state_file(),
    }
}

/// The keychain services that can hold the active Claude credential, in
/// read order.
///
/// A managed account reads only its own item, so Halv never shows the usage
/// of another account. System default also tries the plain item name, which Claude
/// Code before 2.1 used for a custom `CLAUDE_CONFIG_DIR`.
pub(crate) fn claude_active_keychain_services() -> Vec<String> {
    claude_keychain_services_for(
        &active_home(WalletProvider::Claude),
        claude::system_keychain_service,
    )
}

fn claude_keychain_services_for(
    active: &ActiveHome,
    system_service: impl FnOnce() -> String,
) -> Vec<String> {
    match active {
        ActiveHome::Managed(home) | ActiveHome::Missing(home) => {
            vec![claude::keychain_service(Some(home))]
        }
        ActiveHome::NeedsSignIn => Vec::new(),
        ActiveHome::System => {
            let service = system_service();
            let plain = claude::KEYCHAIN_SERVICE.to_string();
            if service == plain {
                vec![service]
            } else {
                vec![service, plain]
            }
        }
    }
}

/// The Codex home for usage reads: the active account home, else
/// `CODEX_HOME`, else `~/.codex`.
pub(crate) fn codex_home() -> Option<PathBuf> {
    match active_home(WalletProvider::Codex) {
        ActiveHome::Managed(home) | ActiveHome::Missing(home) => Some(home),
        ActiveHome::NeedsSignIn => None,
        ActiveHome::System => codex::system_home(),
    }
}

/// A cache key that changes when the active account changes.
pub(crate) fn usage_cache_key(provider: WalletProvider) -> String {
    match provider {
        WalletProvider::Claude => format!(
            "{:?}|{:?}",
            claude_config_dir(),
            claude_active_keychain_services()
        ),
        WalletProvider::Codex => format!("{:?}", codex_home()),
    }
}

fn environment_for(provider: WalletProvider, home: &Path) -> AccountEnvironment {
    let remove = match provider {
        WalletProvider::Claude => claude::LAUNCH_ENV_REMOVE
            .iter()
            .map(OsString::from)
            .collect(),
        WalletProvider::Codex => Vec::new(),
    };
    AccountEnvironment {
        set: vec![(
            OsString::from(provider.home_variable()),
            home.as_os_str().to_os_string(),
        )],
        remove,
    }
}

fn environment_for_active(
    provider: WalletProvider,
    active: &ActiveHome,
) -> Result<AccountEnvironment, String> {
    match active {
        ActiveHome::System => Ok(AccountEnvironment::default()),
        ActiveHome::Missing(_) => Err(format!(
            "The folder of the active {} account is missing. Choose another account in Settings > Connections.",
            provider.display_name()
        )),
        ActiveHome::NeedsSignIn => Err(sign_in_required(provider)),
        ActiveHome::Managed(home) => Ok(environment_for(provider, home)),
    }
}

/// Environment changes that a shell or a session of the other provider
/// gives to a CLI that the user starts in it later. Keep the user's login variables.
fn inherited_environment(provider: WalletProvider, active: &ActiveHome) -> AccountEnvironment {
    if let ActiveHome::Managed(home) = active {
        let mut environment = environment_for(provider, home);
        environment.remove.clear();
        environment
    } else {
        AccountEnvironment::default()
    }
}

/// Environment changes for a new CLI launch of `provider` with the active
/// account. An empty result keeps the user's own CLI folder.
pub(crate) fn launch_environment(provider: WalletProvider) -> Result<AccountEnvironment, String> {
    launch_environment_in(
        provider,
        active_home(provider),
        SystemFolders::from_environment,
    )
}

/// Conta e ambiente da sessão, resolvidos juntos antes do launch.
pub(crate) struct SessionAccount {
    provider: WalletProvider,
    pub id: Option<String>,
    pub environment: AccountEnvironment,
    pub pinned: bool,
}

impl SessionAccount {
    /// The exact credential store of the resolved Claude account. Never
    /// consult the active account or an inherited keychain override here.
    pub(crate) fn claude_credential_location(&self) -> Option<(PathBuf, String)> {
        if self.provider != WalletProvider::Claude {
            return None;
        }
        let variable = self.provider.home_variable();
        let config = self
            .environment
            .set
            .iter()
            .find(|(name, _)| name == variable)
            .map(|(_, value)| PathBuf::from(value));
        let config =
            if config.is_some() || self.environment.remove.iter().any(|name| name == variable) {
                config
            } else {
                std::env::var_os(variable)
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from)
            };
        let service = claude::keychain_service(config.as_deref());
        let directory = config.or_else(claude::default_config_dir)?;
        directory.is_absolute().then_some((directory, service))
    }

    pub(crate) fn codex_home(&self) -> Option<PathBuf> {
        if !self.pinned || self.provider != WalletProvider::Codex {
            return None;
        }
        self.environment
            .set
            .iter()
            .find(|(name, _)| name == "CODEX_HOME")
            .map(|(_, value)| PathBuf::from(value))
    }
}

/// `account_id` vale só para este launch. Sem ele, usa a conta ativa sem
/// fixar o pane. Uma conta inválida não cai silenciosamente na ativa.
pub(crate) fn launch_environment_for(
    provider: WalletProvider,
    account_id: Option<&str>,
) -> Result<SessionAccount, String> {
    let guard = WALLET.lock().expect("wallet lock poisoned");
    resolve_launch(guard.as_ref(), provider, account_id)
}

fn resolve_launch(
    wallet: Option<&Wallet>,
    provider: WalletProvider,
    account_id: Option<&str>,
) -> Result<SessionAccount, String> {
    let (home, id) = match (wallet, account_id) {
        (Some(wallet), Some(id)) => (wallet.selected_home(provider, id)?, Some(id.to_owned())),
        (Some(wallet), None) => wallet.active_launch(provider),
        (None, Some(_)) => return Err("The account wallet is not ready yet.".to_string()),
        (None, None) => (ActiveHome::System, None),
    };
    if account_id.is_some() && matches!(home, ActiveHome::Missing(_)) {
        return Err(format!(
            "The folder of this {} account is missing. Choose another account in Settings > Connections.",
            provider.display_name()
        ));
    }
    let environment = if account_id == Some(SYSTEM_ACCOUNT_ID) {
        explicit_system_environment(provider, std::env::var_os(provider.home_variable()))
    } else {
        launch_environment_in(provider, home, || {
            wallet.map(Wallet::system_folders).unwrap_or_default()
        })?
    };
    Ok(SessionAccount {
        provider,
        id,
        environment,
        pinned: account_id.is_some(),
    })
}

// Um supervisor já em execução pode ter herdado um valor diferente do
// Halv atual. A escolha explícita deve fixar o valor ou removê-lo.
fn explicit_system_environment(
    provider: WalletProvider,
    value: Option<OsString>,
) -> AccountEnvironment {
    let name = OsString::from(provider.home_variable());
    match value.filter(|value| !value.is_empty()) {
        Some(value) => AccountEnvironment {
            set: vec![(name, value)],
            remove: Vec::new(),
        },
        None => AccountEnvironment {
            set: Vec::new(),
            remove: vec![name],
        },
    }
}

fn launch_environment_in(
    provider: WalletProvider,
    home: ActiveHome,
    system: impl FnOnce() -> SystemFolders,
) -> Result<AccountEnvironment, String> {
    if let ActiveHome::Managed(folder) = &home {
        // Links and settings can change between launches, so each launch
        // refreshes them. A failure keeps the launch going.
        if let Some(account_dir) = folder.parent() {
            if let Err(error) = provision(provider, account_dir, &system()) {
                eprintln!("wallet: {error}");
            }
        }
    }
    environment_for_active(provider, &home)
}

/// Environment changes for a short probe of the active account, such as
/// `claude auth status`. The probe does not refresh the account folder.
pub(crate) fn probe_environment(provider: WalletProvider) -> Result<AccountEnvironment, String> {
    environment_for_active(provider, &active_home(provider))
}

/// Environment changes for a plain shell terminal.
///
/// A `claude` or `codex` that the user types in a new shell uses the
/// active accounts. The function never fails, so a missing account folder
/// can never stop a shell from opening. It keeps the user's login
/// variables, because the shell can run other tools that need them.
pub(crate) fn shell_environment() -> AccountEnvironment {
    let mut environment = AccountEnvironment::default();
    for provider in WalletProvider::ALL {
        environment.extend(inherited_environment(provider, &active_home(provider)));
    }
    environment
}

pub(crate) fn ensure_claude_pane_launch_account(expected: &SessionAccount) -> Result<(), String> {
    with_wallet(|wallet| wallet.ensure_claude_pane_launch_account(expected))
}

impl Wallet {
    fn ensure_claude_pane_launch_account(
        &mut self,
        expected: &SessionAccount,
    ) -> Result<(), String> {
        let unavailable = || "pinned_claude_account_unavailable".to_string();
        if expected.provider != WalletProvider::Claude || !expected.pinned {
            return Err(unavailable());
        }
        let id = expected.id.as_deref().ok_or_else(unavailable)?;
        if id == SYSTEM_ACCOUNT_ID {
            return Ok(());
        }
        let ActiveHome::Managed(home) = self
            .selected_home(WalletProvider::Claude, id)
            .map_err(|_| unavailable())?
        else {
            return Err(unavailable());
        };
        if !expected
            .claude_credential_location()
            .is_some_and(|(path, _)| path == home)
        {
            return Err(unavailable());
        }
        self.retain_claude_account_uuid(id, &home)
    }
}

/// Identity and resolved config checked before the async subscription preflight.
#[derive(PartialEq)]
pub(crate) struct ClaudeLimitDestination {
    id: String,
    record: Option<AccountRecord>,
    location: (PathBuf, String),
}

impl ClaudeLimitDestination {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }
}

fn resolve_claude_limit_destination(
    wallet: &Wallet,
    id: &str,
) -> Result<(ClaudeLimitDestination, SessionAccount), String> {
    let account = resolve_launch(Some(wallet), WalletProvider::Claude, Some(id))?;
    let location = account
        .claude_credential_location()
        .ok_or("The destination subscription folder is missing.")?;
    let record = wallet.find(WalletProvider::Claude, id).cloned();
    Ok((
        ClaudeLimitDestination {
            id: id.to_string(),
            record,
            location,
        },
        account,
    ))
}

pub(crate) fn claude_limit_destination(id: &str) -> Result<ClaudeLimitDestination, String> {
    with_wallet(|wallet| resolve_claude_limit_destination(wallet, id).map(|(identity, _)| identity))
}

pub(crate) fn with_current_claude_limit_destination<T>(
    expected: &ClaudeLimitDestination,
    source_session_id: &str,
    commit: impl FnOnce(&SessionAccount, Option<&Path>) -> Result<T, String>,
) -> Result<T, String> {
    // Read the launch record before locking the wallet. Check its folder with
    // the same wallet that validates the destination. Do not take either lock
    // again during the commit.
    let home = recorded_claude_home(source_session_id);
    with_wallet(|wallet| {
        commit_current_claude_limit_destination(wallet, expected, |account| {
            let projects = home
                .and_then(|home| {
                    validate_recorded_home(home, |folder| {
                        wallet.allows_recorded_home(WalletProvider::Claude, folder)
                    })
                })
                .and_then(claude_projects_for_home);
            commit(account, projects.as_deref())
        })
    })
}

fn commit_current_claude_limit_destination<T>(
    wallet: &Wallet,
    expected: &ClaudeLimitDestination,
    commit: impl FnOnce(&SessionAccount) -> Result<T, String>,
) -> Result<T, String> {
    let (current, account) = resolve_claude_limit_destination(wallet, expected.id())?;
    if current != *expected {
        return Err("The destination account changed. The current pane stays open.".into());
    }
    commit(&account)
}

/// Resolve a conta da sessão. O outro provedor continua na conta ativa,
/// inclusive quando a conta primária foi escolhida explicitamente.
pub(crate) fn session_account(
    agent_kind: AgentKind,
    lane_kind: SessionLaneKind,
    account_id: Option<&str>,
    nested_codex_home: Option<&Path>,
) -> Result<Option<SessionAccount>, String> {
    check_launch_account(agent_kind, lane_kind, account_id)?;
    // Zai e Grok também usam o adaptador Claude. Mantém o ambiente anterior
    // para chamadas sem ID, sem aceitar seleção explícita para esses agentes.
    let primary = if matches!(agent_kind, AgentKind::Zai | AgentKind::Grok)
        && lane_kind == SessionLaneKind::ClaudeSubscription
    {
        Some(WalletProvider::Claude)
    } else {
        subscription_provider(agent_kind, lane_kind)
    };
    let Some(primary) = primary else {
        return Ok(None);
    };
    let mut account = launch_environment_for(primary, account_id)?;
    let other = match primary {
        WalletProvider::Claude if nested_codex_home.is_some() => return Ok(Some(account)),
        WalletProvider::Claude => WalletProvider::Codex,
        WalletProvider::Codex => WalletProvider::Claude,
    };
    account
        .environment
        .extend(inherited_environment(other, &active_home(other)));
    Ok(Some(account))
}

fn current_state() -> Result<WalletState, String> {
    with_wallet(|wallet| Ok(wallet.state()))
}

fn emit_changed(app: &AppHandle, state: &WalletState) {
    if let Err(error) = app.emit(WALLET_CHANGED_EVENT, state) {
        eprintln!("wallet: could not announce the account change: {error}");
    }
}

#[tauri::command]
pub fn wallet_list() -> Result<WalletState, String> {
    current_state()
}

/// The agent panes that still run an account that is no longer active.
#[tauri::command]
pub fn wallet_stale_sessions(
    manager: State<'_, AgentSessionManager>,
) -> Result<Vec<WalletStaleSession>, String> {
    Ok(stale_sessions(manager.inner()))
}

/// Checks if a pane can restart on an account: the account folder exists,
/// it holds a login, and it has the transcript of the CLI session. The UI
/// runs the check before it stops the pane. Without `account_id` the target
/// is the active account (a restart after an account switch). With it, the
/// target is that account for this pane only, and the active account does
/// not change (a continuation after a usage limit).
#[tauri::command]
pub async fn wallet_restart_check(
    manager: State<'_, AgentSessionManager>,
    storage: State<'_, Storage>,
    session_id: String,
    account_id: Option<String>,
    terminal_limit: Option<bool>,
) -> Result<restart_check::WalletRestartCheck, String> {
    let session = manager
        .list()
        .into_iter()
        .find(|session| session.id == session_id)
        .ok_or_else(|| "The agent session is gone.".to_string())?;
    // A pin belongs to this launch ID and is never changed in place.
    // A replacement has a new ID. Do not authorize a stop on this ID by
    // checking the global account, even if the renderer still has an offer.
    if account_id.is_none() && session.pinned_account_id.is_some() {
        return Err("claude_pane_has_pinned_account".into());
    }
    let Some(provider) = subscription_provider(session.agent_kind, session.lane_kind) else {
        return Err("This session does not use an account from the wallet.".to_string());
    };
    let Some(cli_session_id) = session.cli_session_id.as_deref() else {
        return Ok(restart_check::WalletRestartCheck {
            blocker: Some(restart_check::RestartBlocker::TranscriptMissing),
            fresh: false,
            kept_account_id: None,
            unanswered_switch: None,
            terminal_limit_eligible: false,
            pinned_permission_mode: None,
        });
    };
    // A continuation after a usage limit replaces the pin.
    let pin = if terminal_limit == Some(true) {
        None
    } else {
        crate::agent_sessions::terminal_claude_restart_pin(storage.inner(), &session)?
    };
    let target = match account_id.as_deref() {
        None => active_home(provider),
        Some(account_id) => with_wallet(|wallet| {
            wallet
                .restart_target_home(provider, account_id)
                .ok_or_else(|| {
                    format!(
                        "Halv could not find this {} account. Choose another account in Settings > Connections.",
                        provider.display_name()
                    )
                })
        })?,
    };
    let system = with_wallet(|wallet| Ok(wallet.system_folders()))?;
    let previous = LAUNCHES
        .lock()
        .expect("wallet launch lock poisoned")
        .as_ref()
        .and_then(|registry| registry.home(&session.id).cloned());
    let previous = previous.and_then(|home| native_recorded_home(provider, home));
    let cwd = PathBuf::from(&session.cwd);
    let mut check = restart_check::check(&target, &system, provider, previous.as_ref(), |home| {
        restart_check::transcript_exists(provider, home, &cwd, cli_session_id)
    });
    if account_id.is_none() {
        add_switch_answer(&mut check, &session.id, provider);
    }
    if terminal_limit == Some(true)
        && account_id.is_some()
        && provider == WalletProvider::Claude
        && session.mode == crate::agent_sessions::SessionMode::TerminalEmbedded
        && session.status == "running"
        && account_id != session.account_id
        && check.blocker.is_none()
        && !check.fresh
    {
        let account = session_account(
            AgentKind::Claude,
            session.lane_kind,
            account_id.as_deref(),
            None,
        )?
        .ok_or_else(|| {
            "Halv could not resolve the destination subscription account.".to_string()
        })?;
        crate::agent_sessions::verify_claude_terminal_destination(&account).await?;
        check.terminal_limit_eligible = true;
    }
    if let Some(pin) = pin {
        // The launch makes these checks too, but only after the stop.
        if check.blocker.is_none() && !check.fresh {
            match pinned_claude_resume_account(
                session.agent_kind,
                session.lane_kind,
                &pin.account_id,
                None,
            ) {
                Ok(account) if pin.subscription_only => {
                    crate::agent_sessions::verify_claude_terminal_destination(&account).await?;
                }
                Ok(_) => {}
                Err(error) => {
                    check.blocker =
                        Some(restart_check::pinned_account_blocker(&error).ok_or(error)?);
                }
            }
        }
        check.pinned_permission_mode = Some(pin.permission_mode);
    }
    Ok(check)
}

/// Adds the user's answer to the account switch of a pane: the account that
/// the user kept it on, or the switch that has no answer yet. A new sign-in
/// of the active account has the same id and another folder, and only that
/// sign-in can start a process.
fn add_switch_answer(
    check: &mut restart_check::WalletRestartCheck,
    session_id: &str,
    provider: WalletProvider,
) {
    let homes = current_launch_homes();
    let active = with_wallet(|wallet| Ok(wallet.active_id(provider)))
        .ok()
        .flatten();
    let launches = LAUNCHES.lock().expect("wallet launch lock poisoned");
    let Some(registry) = launches.as_ref() else {
        return;
    };
    check.kept_account_id = registry
        .kept_account(session_id, &homes)
        .filter(|kept| active.as_deref().unwrap_or(SYSTEM_ACCOUNT_ID) != kept);
    check.unanswered_switch = registry
        .unanswered_switch(session_id, provider, active.as_deref(), &homes)
        .map(|launch| WalletStaleSession {
            session_id: launch.session_id,
            provider: launch.provider,
            previous_account_id: launch.previous_account_id,
            next_account_id: active,
        });
}

/// Keeps panes on their account. They ask again after the next switch to
/// another account.
#[tauri::command]
pub fn wallet_keep_sessions(session_ids: Vec<String>) -> Result<(), String> {
    let homes = current_launch_homes();
    if let Some(registry) = LAUNCHES
        .lock()
        .expect("wallet launch lock poisoned")
        .as_mut()
    {
        registry.keep(&session_ids, homes);
    }
    Ok(())
}

#[tauri::command]
pub async fn wallet_select(
    app: AppHandle,
    manager: State<'_, AgentSessionManager>,
    provider: WalletProvider,
    account_id: Option<String>,
) -> Result<WalletSelectResult, String> {
    let state = with_wallet(|wallet| {
        wallet.select(provider, account_id.as_deref())?;
        Ok(wallet.state())
    })?;
    emit_changed(&app, &state);
    Ok(WalletSelectResult {
        stale_sessions: stale_sessions(manager.inner()),
        state,
    })
}

/// Prepares a new account folder and opens the CLI login in a terminal.
#[tauri::command]
pub fn wallet_add_launch(
    app: AppHandle,
    terminals: State<'_, crate::terminal::TerminalManager>,
    provider: WalletProvider,
) -> Result<WalletPendingAdd, String> {
    let pending = with_wallet(|wallet| wallet.begin_add(provider))?;
    let environment = environment_for(provider, &pending.home);
    match crate::agent_sessions::spawn_login_terminal(
        app,
        terminals.inner(),
        provider.agent_kind(),
        &environment,
    ) {
        Ok(terminal_id) => Ok(WalletPendingAdd {
            pending_id: pending.id,
            terminal_id,
        }),
        Err(error) => {
            let _ = with_wallet(|wallet| wallet.discard_pending(provider, &pending.id));
            Err(error)
        }
    }
}

/// Saves the login of a finished sign-in terminal as a wallet account.
#[tauri::command]
pub async fn wallet_add_finish(
    app: AppHandle,
    provider: WalletProvider,
    pending_id: String,
    target_account_id: Option<String>,
) -> Result<WalletAddFinishResult, String> {
    let (added, state) = with_wallet(|wallet| {
        let added = wallet.finish_add(provider, &pending_id, target_account_id.as_deref())?;
        Ok((added, wallet.state()))
    })?;
    if added {
        emit_changed(&app, &state);
    }
    Ok(WalletAddFinishResult { state, added })
}

#[tauri::command]
pub fn wallet_add_cancel(provider: WalletProvider, pending_id: String) -> Result<(), String> {
    with_wallet(|wallet| wallet.discard_pending(provider, &pending_id))
}

#[tauri::command]
pub async fn wallet_remove(
    app: AppHandle,
    storage: State<'_, Storage>,
    terminals: State<'_, crate::terminal::TerminalManager>,
    provider: WalletProvider,
    account_id: String,
) -> Result<WalletState, String> {
    let state = if provider == WalletProvider::Claude {
        let accounts = lock_claude_pane_accounts();
        if accounts.contains(&account_id) {
            return Err(CLAUDE_ACCOUNT_HAS_SAVED_PANES.into());
        }
        with_wallet(|wallet| {
            terminals.with_claude_pane_references(|pane_ids, unconfirmed_cli_ids| {
                wallet.remove_claude_pane_checked(
                    &account_id,
                    &storage,
                    pane_ids,
                    unconfirmed_cli_ids,
                )
            })?;
            Ok(wallet.state())
        })?
    } else {
        with_wallet(|wallet| {
            wallet.remove(provider, &account_id)?;
            Ok(wallet.state())
        })?
    };
    emit_changed(&app, &state);
    Ok(state)
}

/// Require a transcript if the previous launch has one or used an external link.
pub(crate) fn previous_claude_requires_strict_resume(
    session_id: &str,
    cwd: &Path,
    cli_session_id: &str,
) -> bool {
    let previous = LAUNCHES
        .lock()
        .expect("wallet launch lock poisoned")
        .as_ref()
        .and_then(|registry| registry.home(session_id).cloned());
    let Some(previous) = previous else {
        return false;
    };
    let previous = native_recorded_home(WalletProvider::Claude, previous);
    if previous.is_none() {
        // Halv cannot know if the external folder holds a transcript.
        return true;
    }
    let home = match previous {
        Some(launches::LaunchHome::Folder(home)) => Some(home),
        Some(launches::LaunchHome::System) => {
            with_wallet(|wallet| Ok(wallet.system_folders().claude))
                .ok()
                .flatten()
        }
        None => None,
    };
    home.is_some_and(|home| {
        crate::agent_sessions::claude_transcript_exists(&home, cwd, cli_session_id)
    })
}

fn native_recorded_home(
    provider: WalletProvider,
    home: launches::LaunchHome,
) -> Option<launches::LaunchHome> {
    validate_recorded_home(home, |folder| {
        with_wallet(|wallet| Ok(wallet.allows_recorded_home(provider, folder))).unwrap_or(false)
    })
}

fn validate_recorded_home(
    home: launches::LaunchHome,
    allows_folder: impl FnOnce(&Path) -> bool,
) -> Option<launches::LaunchHome> {
    match &home {
        launches::LaunchHome::System => Some(home),
        launches::LaunchHome::Folder(folder) if allows_folder(folder) => Some(home),
        _ => None,
    }
}

/// Native Claude folders that can hold transcripts outside the launch folder.
pub(crate) fn claude_history_folders() -> Vec<PathBuf> {
    with_wallet(|wallet| Ok(wallet.claude_history_folders())).unwrap_or_default()
}

impl Wallet {
    fn claude_history_folders(&self) -> Vec<PathBuf> {
        let provider = WalletProvider::Claude;
        self.system_folders()
            .claude
            .into_iter()
            .chain(
                self.provider(provider)
                    .accounts
                    .iter()
                    .filter(|account| account.managed())
                    .map(|account| self.account_home(provider, account)),
            )
            .filter(|folder| !self.is_legacy_home(provider, folder))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    mod claude_pane_removal_tests;
    mod legacy_wallet_tests;
    mod linked_reconnect_tests;
    mod pinned_claude_resume_tests;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("halv-wallet-{name}-{:016x}", rand::random::<u64>()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Scratch {
        fn open(&self) -> Wallet {
            let system = self.0.join("system");
            let claude = system.join(".claude");
            let codex = system.join(".codex");
            fs::create_dir_all(&claude).unwrap();
            fs::create_dir_all(&codex).unwrap();
            Wallet::open_with(
                self.0.join(ROOT_DIR),
                Some(SystemFolders {
                    claude_state: Some(system.join(".claude.json")),
                    claude: Some(claude),
                    codex: Some(codex),
                }),
            )
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sign_in_claude(home: &Path, email: &str, organization: &str) {
        fs::write(
            home.join(".claude.json"),
            json!({
                "oauthAccount": {
                    "emailAddress": email,
                    "organizationUuid": organization,
                    "organizationName": "Org"
                }
            })
            .to_string(),
        )
        .unwrap();
    }

    fn sign_in_codex(home: &Path, email: &str, account: &str) {
        use base64::Engine;
        let payload = json!({
            "email": email,
            "https://api.openai.com/auth": {
                "chatgpt_account_id": account,
                "chatgpt_plan_type": "plus"
            }
        });
        let token = format!(
            "e30.{}.sig",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string())
        );
        fs::write(
            home.join("auth.json"),
            json!({ "tokens": { "id_token": token, "account_id": account } }).to_string(),
        )
        .unwrap();
    }

    fn add_codex(wallet: &mut Wallet, email: &str, account: &str) -> Result<String, String> {
        let pending = wallet.begin_add(WalletProvider::Codex)?;
        sign_in_codex(&pending.home, email, account);
        assert!(wallet.finish_add(WalletProvider::Codex, &pending.id, None)?);
        Ok(pending.id)
    }

    #[test]
    fn only_subscription_panes_get_a_launch_record() {
        assert_eq!(
            subscription_provider(AgentKind::Claude, SessionLaneKind::ClaudeSubscription),
            Some(WalletProvider::Claude)
        );
        assert_eq!(
            subscription_provider(AgentKind::Codex, SessionLaneKind::CodexChatGpt),
            Some(WalletProvider::Codex)
        );
        assert_eq!(
            subscription_provider(AgentKind::Claude, SessionLaneKind::ClaudeApiKey),
            None
        );
        assert_eq!(
            subscription_provider(AgentKind::Codex, SessionLaneKind::Custom),
            None
        );
    }

    #[test]
    fn an_empty_wallet_uses_the_system_default() {
        let scratch = Scratch::new("empty");
        let wallet = scratch.open();
        assert_eq!(
            wallet.active_home(WalletProvider::Claude),
            ActiveHome::System
        );
        assert_eq!(
            wallet.active_home(WalletProvider::Codex),
            ActiveHome::System
        );
        let state = wallet.state();
        assert!(state.claude.accounts.is_empty());
        assert!(state.codex.accounts.is_empty());
        assert!(!state.recovered);
        assert_eq!(
            environment_for_active(WalletProvider::Claude, &ActiveHome::System).unwrap(),
            AccountEnvironment::default()
        );
    }

    #[test]
    fn a_finished_sign_in_becomes_the_active_account() {
        let scratch = Scratch::new("add");
        let mut wallet = scratch.open();
        let id = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();

        let state = wallet.state();
        assert_eq!(state.codex.active_id.as_deref(), Some(id.as_str()));
        assert_eq!(state.codex.accounts.len(), 1);
        assert_eq!(state.codex.accounts[0].email, "one@example.com");
        assert_eq!(state.codex.accounts[0].plan.as_deref(), Some("plus"));
        let home = wallet.home(WalletProvider::Codex, &id);
        assert_eq!(
            wallet.active_home(WalletProvider::Codex),
            ActiveHome::Managed(home.clone())
        );
        let environment =
            environment_for_active(WalletProvider::Codex, &ActiveHome::Managed(home.clone()))
                .unwrap();
        assert_eq!(
            environment.set,
            vec![(OsString::from("CODEX_HOME"), home.into_os_string())]
        );

        let reopened = scratch.open();
        assert_eq!(
            reopened.state().codex.active_id.as_deref(),
            Some(id.as_str())
        );
    }

    #[test]
    fn an_unfinished_sign_in_waits_until_a_cancel() {
        let scratch = Scratch::new("unfinished");
        let mut wallet = scratch.open();
        let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
        let folder = wallet.account_dir(WalletProvider::Claude, &pending.id);
        assert!(folder.is_dir());

        let added = wallet
            .finish_add(WalletProvider::Claude, &pending.id, None)
            .unwrap();

        assert!(!added);
        assert!(folder.is_dir(), "a running login keeps its folder");
        assert!(wallet.state().claude.accounts.is_empty());
        wallet
            .discard_pending(WalletProvider::Claude, &pending.id)
            .unwrap();
        assert!(!folder.exists());
    }

    #[test]
    fn a_duplicate_identity_is_refused() {
        let scratch = Scratch::new("duplicate");
        let mut wallet = scratch.open();
        add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        let pending = wallet.begin_add(WalletProvider::Codex).unwrap();
        sign_in_codex(&pending.home, "ONE@example.com", "acct-1");

        let error = wallet
            .finish_add(WalletProvider::Codex, &pending.id, None)
            .unwrap_err();

        assert!(error.contains("already in the Codex wallet"));
        assert!(!wallet
            .account_dir(WalletProvider::Codex, &pending.id)
            .exists());
        assert_eq!(wallet.state().codex.accounts.len(), 1);

        // The same email in another workspace is a separate account.
        add_codex(&mut wallet, "one@example.com", "acct-2").unwrap();
        assert_eq!(wallet.state().codex.accounts.len(), 2);
    }

    #[test]
    fn removing_the_active_account_falls_back_to_the_system_default() {
        let scratch = Scratch::new("remove");
        let mut wallet = scratch.open();
        let first = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        let second = add_codex(&mut wallet, "two@example.com", "acct-2").unwrap();
        assert_eq!(
            wallet.state().codex.active_id.as_deref(),
            Some(second.as_str())
        );

        wallet.remove(WalletProvider::Codex, &second).unwrap();

        let state = wallet.state();
        assert_eq!(state.codex.active_id, None);
        assert_eq!(state.codex.accounts.len(), 1);
        assert_eq!(state.codex.accounts[0].id, first);
        assert!(!wallet.account_dir(WalletProvider::Codex, &second).exists());
        assert_eq!(
            wallet.active_home(WalletProvider::Codex),
            ActiveHome::System
        );
    }

    #[test]
    fn select_switches_between_accounts_and_the_system_default() {
        let scratch = Scratch::new("select");
        let mut wallet = scratch.open();
        let first = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        add_codex(&mut wallet, "two@example.com", "acct-2").unwrap();

        wallet.select(WalletProvider::Codex, Some(&first)).unwrap();
        assert_eq!(
            wallet.state().codex.active_id.as_deref(),
            Some(first.as_str())
        );
        wallet.select(WalletProvider::Codex, None).unwrap();
        assert_eq!(wallet.state().codex.active_id, None);
        assert!(wallet.select(WalletProvider::Codex, Some("abc")).is_err());
        assert!(wallet.select(WalletProvider::Claude, Some(&first)).is_err());
    }

    #[test]
    fn a_missing_folder_blocks_the_launch_and_the_selection() {
        let scratch = Scratch::new("missing");
        let mut wallet = scratch.open();
        let first = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        let second = add_codex(&mut wallet, "two@example.com", "acct-2").unwrap();
        files::remove_tree(&wallet.home(WalletProvider::Codex, &second)).unwrap();

        let active = wallet.active_home(WalletProvider::Codex);
        assert!(matches!(active, ActiveHome::Missing(_)));
        assert!(environment_for_active(WalletProvider::Codex, &active).is_err());
        let state = wallet.state();
        assert!(state
            .codex
            .accounts
            .iter()
            .any(|account| account.folder_missing));

        files::remove_tree(&wallet.home(WalletProvider::Codex, &first)).unwrap();
        wallet.select(WalletProvider::Codex, None).unwrap();
        assert!(wallet.select(WalletProvider::Codex, Some(&first)).is_err());
        wallet.remove(WalletProvider::Codex, &first).unwrap();
        assert_eq!(wallet.state().codex.accounts.len(), 1);
    }

    #[test]
    fn a_corrupt_registry_is_rebuilt_from_the_account_folders() {
        let scratch = Scratch::new("corrupt");
        let root = scratch.0.join(ROOT_DIR);
        let mut wallet = scratch.open();
        let id = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        fs::write(root.join(REGISTRY_FILE), "{ not json").unwrap();

        let recovered = scratch.open();

        let state = recovered.state();
        assert!(state.recovered);
        assert_eq!(state.codex.active_id, None);
        assert_eq!(state.codex.accounts.len(), 1);
        assert_eq!(state.codex.accounts[0].id, id);
        assert!(root.join(CORRUPT_REGISTRY_FILE).is_file());
        let saved = fs::read_to_string(root.join(REGISTRY_FILE)).unwrap();
        assert!(serde_json::from_str::<Registry>(&saved).is_ok());
    }

    #[test]
    fn a_registry_with_bad_entries_is_cleaned() {
        let record = |id: &str| {
            AccountRecord::new(
                id.to_string(),
                AccountIdentity {
                    email: format!("{id}@example.com"),
                    ..AccountIdentity::default()
                },
                String::new(),
            )
        };
        let registry = sanitize(Registry {
            version: 0,
            claude: ProviderRegistry {
                active_id: Some("../escape".to_string()),
                accounts: vec![record("../escape")],
            },
            codex: ProviderRegistry {
                active_id: Some("waiting".to_string()),
                accounts: vec![
                    // Legacy path text does not become a path Halv can use.
                    AccountRecord {
                        linked_home: Some(PathBuf::from("codex-accounts/c1/home")),
                        ..record("relative")
                    },
                    AccountRecord {
                        needs_sign_in: true,
                        ..record("waiting")
                    },
                    // A folder name is a path segment below the wallet.
                    AccountRecord {
                        folder: Some("../../escape".to_string()),
                        ..record("unsafe-folder")
                    },
                    AccountRecord {
                        folder: Some("shared".to_string()),
                        ..record("first")
                    },
                    // Two accounts never use one folder.
                    record("shared"),
                ],
            },
        });
        assert!(registry.claude.accounts.is_empty());
        assert_eq!(registry.claude.active_id, None);
        assert_eq!(
            registry
                .codex
                .accounts
                .iter()
                .map(|account| account.id.as_str())
                .collect::<Vec<_>>(),
            ["relative", "waiting", "first"]
        );
        // A placeholder is never the active account.
        assert_eq!(registry.codex.active_id, None);
        assert_eq!(registry.version, REGISTRY_VERSION);
    }

    #[test]
    fn a_replaced_wallet_identity_cannot_commit_a_terminal_limit_restart() {
        let scratch = Scratch::new("claude-restart-identity");
        let mut wallet = scratch.open();
        let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
        sign_in_claude(&pending.home, "fixture@example.test", "org-fixture");
        assert!(wallet
            .finish_add(WalletProvider::Claude, &pending.id, None)
            .unwrap());
        let id = pending.id;
        let (expected, _) = resolve_claude_limit_destination(&wallet, &id).unwrap();
        commit_current_claude_limit_destination(&wallet, &expected, |account| {
            assert_eq!(account.id.as_deref(), Some(id.as_str()));
            Ok(())
        })
        .unwrap();
        let record = wallet
            .provider_mut(WalletProvider::Claude)
            .accounts
            .iter_mut()
            .find(|row| row.id == id)
            .unwrap();
        record.organization_id = Some("org-changed-during-preflight".into());
        assert!(
            commit_current_claude_limit_destination::<()>(&wallet, &expected, |_| panic!(
                "must not stop"
            ))
            .is_err()
        );
    }

    #[test]
    fn claude_accounts_get_their_own_config_folder() {
        let scratch = Scratch::new("claude");
        let mut wallet = scratch.open();
        let pending = wallet.begin_add(WalletProvider::Claude).unwrap();
        sign_in_claude(&pending.home, "dev@example.com", "org-1");

        wallet
            .finish_add(WalletProvider::Claude, &pending.id, None)
            .unwrap();

        let state = wallet.state();
        assert_eq!(state.claude.accounts[0].email, "dev@example.com");
        let saved_state: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(pending.home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(saved_state["hasCompletedOnboarding"], json!(true));
        let environment = environment_for(WalletProvider::Claude, &pending.home);
        assert_eq!(
            environment.set,
            vec![(
                OsString::from("CLAUDE_CONFIG_DIR"),
                pending.home.as_os_str().to_os_string()
            )]
        );
        assert!(environment
            .remove
            .contains(&OsString::from("ANTHROPIC_API_KEY")));
        assert!(environment
            .remove
            .contains(&OsString::from("CLAUDE_SECURESTORAGE_CONFIG_DIR")));
    }

    #[test]
    fn an_orphan_sign_in_with_a_login_is_adopted() {
        let scratch = Scratch::new("orphan");
        let wallet = scratch.open();
        let pending = wallet.begin_add(WalletProvider::Codex).unwrap();
        sign_in_codex(&pending.home, "late@example.com", "acct-9");
        let unfinished = wallet.begin_add(WalletProvider::Codex).unwrap();

        let reopened = scratch.open();

        let state = reopened.state();
        assert_eq!(state.codex.accounts.len(), 1);
        assert_eq!(state.codex.accounts[0].email, "late@example.com");
        assert_eq!(state.codex.active_id, None);
        // A recent unfinished sign-in can still be in progress, so it stays.
        assert!(reopened
            .account_dir(WalletProvider::Codex, &unfinished.id)
            .is_dir());
    }

    #[test]
    fn a_managed_claude_account_reads_only_its_own_keychain_item() {
        let home = PathBuf::from("/tmp/halv-accounts/claude/0123456789ab/home");
        let managed = claude_keychain_services_for(&ActiveHome::Managed(home.clone()), || {
            unreachable!("a managed account never reads the system item")
        });
        assert_eq!(managed, vec![claude::keychain_service(Some(&home))]);
        assert_ne!(managed[0], claude::KEYCHAIN_SERVICE);

        let plain = claude_keychain_services_for(&ActiveHome::System, || {
            claude::KEYCHAIN_SERVICE.to_string()
        });
        assert_eq!(plain, vec![claude::KEYCHAIN_SERVICE.to_string()]);
        let custom = claude_keychain_services_for(&ActiveHome::System, || {
            "Claude Code-credentials-0badf00d".to_string()
        });
        assert_eq!(
            custom,
            vec![
                "Claude Code-credentials-0badf00d".to_string(),
                claude::KEYCHAIN_SERVICE.to_string()
            ]
        );
    }

    #[test]
    fn account_ids_are_safe_folder_names() {
        for _ in 0..32 {
            let id = new_account_id();
            assert_eq!(id.len(), 12);
            assert!(valid_account_id(&id));
        }
        assert!(!valid_account_id(""));
        assert!(!valid_account_id("../x"));
        assert!(!valid_account_id("A"));
        assert!(!valid_account_id("a/b"));
    }

    fn codex_home_variable(environment: &AccountEnvironment) -> Option<&OsString> {
        environment
            .set
            .iter()
            .find(|(name, _)| name == "CODEX_HOME")
            .map(|(_, value)| value)
    }

    #[test]
    fn a_named_account_launches_in_its_own_folder_and_keeps_the_active_one() {
        let scratch = Scratch::new("named-account");
        let mut wallet = scratch.open();
        let first = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        let second = add_codex(&mut wallet, "two@example.com", "acct-2").unwrap();
        assert_eq!(
            wallet.active_id(WalletProvider::Codex),
            Some(second.clone())
        );

        let home = wallet.selected_home(WalletProvider::Codex, &first).unwrap();
        assert_eq!(
            home,
            ActiveHome::Managed(wallet.home(WalletProvider::Codex, &first))
        );
        let launch = resolve_launch(Some(&wallet), WalletProvider::Codex, Some(&first)).unwrap();
        assert_eq!(launch.id.as_deref(), Some(first.as_str()));
        assert!(launch.pinned);
        assert_eq!(
            codex_home_variable(&launch.environment),
            Some(&wallet.home(WalletProvider::Codex, &first).into_os_string())
        );
        // O lançamento não altera o registro.
        assert_eq!(
            wallet.active_id(WalletProvider::Codex),
            Some(second.clone())
        );
        let launch = resolve_launch(Some(&wallet), WalletProvider::Codex, None).unwrap();
        assert!(!launch.pinned);
        assert_eq!(launch.id.as_deref(), Some(second.as_str()));
        assert_eq!(
            codex_home_variable(&launch.environment),
            Some(&wallet.home(WalletProvider::Codex, &second).into_os_string())
        );

        assert_eq!(
            wallet
                .selected_home(WalletProvider::Codex, SYSTEM_ACCOUNT_ID)
                .unwrap(),
            ActiveHome::System
        );
        for unknown in ["0123456789ab", "../escape", ""] {
            assert!(
                wallet
                    .selected_home(WalletProvider::Codex, unknown)
                    .is_err(),
                "`{unknown}` is no account"
            );
        }
        // Um ID de outro provedor não identifica uma conta Claude.
        assert!(wallet
            .selected_home(WalletProvider::Claude, &first)
            .is_err());

        fs::remove_dir_all(wallet.account_dir(WalletProvider::Codex, &first)).unwrap();
        assert_eq!(
            wallet.selected_home(WalletProvider::Codex, &first).unwrap(),
            ActiveHome::Missing(wallet.home(WalletProvider::Codex, &first))
        );

        wallet.select(WalletProvider::Codex, None).unwrap();
        assert_eq!(
            wallet.active_launch(WalletProvider::Codex),
            (ActiveHome::System, Some(SYSTEM_ACCOUNT_ID.to_owned()))
        );
    }

    #[test]
    fn an_explicit_launch_refuses_an_account_that_needs_sign_in_even_with_a_folder() {
        let scratch = Scratch::new("named-needs-sign-in");
        let mut wallet = scratch.open();
        let provider = WalletProvider::Claude;
        let id = "waiting";
        let mut record = AccountRecord::new(id.into(), AccountIdentity::default(), String::new());
        record.needs_sign_in = true;
        wallet.provider_mut(provider).accounts.push(record);
        fs::create_dir_all(wallet.home(provider, id)).unwrap();

        let error = resolve_launch(Some(&wallet), provider, Some(id))
            .err()
            .expect("an explicit launch cannot use a sign-in placeholder");
        assert!(
            error.starts_with("Sign in to this Claude account in Halv"),
            "{error}"
        );
    }

    #[test]
    fn an_explicit_system_launch_overrides_the_supervisor_home() {
        let environment = explicit_system_environment(WalletProvider::Codex, None);
        assert_eq!(environment.remove, vec![OsString::from("CODEX_HOME")]);
        let environment =
            explicit_system_environment(WalletProvider::Claude, Some("/tmp/system-claude".into()));
        assert_eq!(
            environment.set,
            vec![("CLAUDE_CONFIG_DIR".into(), "/tmp/system-claude".into())]
        );
        assert!(environment.remove.is_empty());
    }

    #[test]
    fn only_a_subscription_launch_can_name_an_account() {
        assert!(
            check_launch_account(AgentKind::Claude, SessionLaneKind::ClaudeApiKey, None).is_ok()
        );
        assert!(check_launch_account(
            AgentKind::Claude,
            SessionLaneKind::ClaudeSubscription,
            Some("a1b2c3d4e5f6")
        )
        .is_ok());
        assert!(check_launch_account(
            AgentKind::Codex,
            SessionLaneKind::CodexChatGpt,
            Some(SYSTEM_ACCOUNT_ID)
        )
        .is_ok());
        assert!(check_launch_account(
            AgentKind::Claude,
            SessionLaneKind::ClaudeApiKey,
            Some("a1b2c3d4e5f6")
        )
        .is_err());
        assert!(check_launch_account(
            AgentKind::Kimi,
            SessionLaneKind::KimiSubscription,
            Some("x")
        )
        .is_err());
        assert!(
            check_launch_account(AgentKind::Codex, SessionLaneKind::CodexChatGpt, Some("  "))
                .is_err()
        );
        // Uma lane fora da carteira não tem conta para salvar.
        assert!(
            session_account(AgentKind::Claude, SessionLaneKind::ClaudeApiKey, None, None)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_restart_target_is_one_account_and_the_active_one_stays() {
        let scratch = Scratch::new("restart-target");
        let mut wallet = scratch.open();
        let first = add_codex(&mut wallet, "one@example.com", "acct-1").unwrap();
        let second = add_codex(&mut wallet, "two@example.com", "acct-2").unwrap();
        let provider = WalletProvider::Codex;
        assert_eq!(
            wallet.restart_target_home(provider, &first),
            Some(ActiveHome::Managed(wallet.home(provider, &first)))
        );
        assert_eq!(
            wallet.restart_target_home(provider, SYSTEM_ACCOUNT_ID),
            Some(ActiveHome::System)
        );
        for unknown in ["0123456789ab", "../escape", ""] {
            assert_eq!(wallet.restart_target_home(provider, unknown), None);
        }
        assert_eq!(wallet.active_id(provider), Some(second.clone()));
        // The check of a target account reads that account, not the active one.
        let target = wallet.restart_target_home(provider, &first).unwrap();
        let first_home = wallet.home(provider, &first);
        let check =
            restart_check::check(&target, &wallet.system_folders(), provider, None, |home| {
                home == first_home
            });
        assert_eq!(check.blocker, None);
        let check = restart_check::check(
            &wallet.active_home(provider),
            &wallet.system_folders(),
            provider,
            None,
            |home| home == first_home,
        );
        assert_eq!(
            check.blocker,
            Some(restart_check::RestartBlocker::TranscriptMissing)
        );
        // An account that waits for a new sign-in is signed out.
        let mut record =
            AccountRecord::new("waiting".into(), AccountIdentity::default(), String::new());
        record.needs_sign_in = true;
        wallet.provider_mut(provider).accounts.push(record);
        let waiting = wallet.restart_target_home(provider, "waiting").unwrap();
        assert_eq!(waiting, ActiveHome::NeedsSignIn);
        assert_eq!(
            restart_check::check(&waiting, &wallet.system_folders(), provider, None, |_| true)
                .blocker,
            Some(restart_check::RestartBlocker::SignedOut)
        );
    }
}
