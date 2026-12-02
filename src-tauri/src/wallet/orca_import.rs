//! Importação das contas do Orca para o registro do Halv.
//!
//! Lê o store salvo e as pastas das contas, sem usar RPC nem iniciar o Orca.
//! Guarda a referência à pasta quando há login próprio. Caso contrário,
//! pede um novo login no Halv, sem copiar a credencial do perfil padrão.

use super::{
    claude, codex, new_account_id, orca, AccountIdentity, AccountRecord, AccountsOwner, Wallet,
    WalletProvider, WalletState,
};
use serde::Serialize;
use std::path::{Path, PathBuf};

pub(super) const NO_ORCA_ACCOUNTS: &str = "Halv found no Orca accounts on this computer.";
pub(super) const ORCA_STORE_UNREADABLE: &str =
    "Halv could not read Orca's accounts. Quit Orca, then try again.";
pub(super) const ORCA_OWNS_ACCOUNTS: &str =
    "Orca manages the accounts now. Turn on Manage accounts in Halv only, then import.";

/// Alterações feitas em uma importação.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletOrcaImportCounts {
    /// Contas que ganharam um vínculo nesta importação.
    pub linked: u32,
    /// Contas novas ou atualizadas que precisam de login no Halv.
    pub needs_sign_in: u32,
    /// Contas do Orca que não mudaram nesta importação.
    pub unchanged: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletOrcaImportResult {
    pub state: WalletState,
    pub counts: WalletOrcaImportCounts,
}

/// What the automatic Orca import at startup did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum StartImport {
    /// A saved owner exists, or Orca left no saved store on this computer.
    Skipped,
    /// Orca's store has no accounts. Halv saves `halv` as the owner.
    Empty,
    Imported(WalletOrcaImportCounts),
    /// The import failed. The wallet keeps the error for the UI.
    Failed(String),
}

/// Como o Halv pode importar uma conta do Orca.
enum Candidate {
    Linked {
        home: PathBuf,
        identity: AccountIdentity,
        verified: bool,
    },
    NeedsSignIn {
        identity: AccountIdentity,
        confirmed_absence: bool,
    },
}

impl Wallet {
    /// With an explicit `halv` owner, or after a failed import at startup,
    /// the UI offers the import without a look at Orca's store. Without a
    /// saved owner, the offer needs Orca's saved store. The read happens
    /// only after the click.
    pub(super) fn orca_import_offered(&self) -> bool {
        let Some(root) = self.orca.as_deref() else {
            return false;
        };
        if self.orca_enabled() {
            return false;
        }
        self.orca_import_error.is_some()
            || self.owner == Some(AccountsOwner::Halv)
            || orca::store_file(root).is_some()
    }

    /// Importa a partir do store salvo, sem consultar o Orca em execução.
    ///
    /// After a failed import at startup, this import takes its place. Then
    /// it also keeps the accounts that Orca had active, as the import at
    /// startup does. Why: without them, Claude moves to the system default
    /// and Codex has no account after the click on "Import from Orca".
    pub(super) fn import_from_orca(&mut self) -> Result<WalletOrcaImportCounts, String> {
        let replaces_start_import = self.start_import_retry_due();
        let (root, store) = self.saved_orca_store()?;
        let counts = self.import_orca_store(&root, &store, claude::profile_login)?;
        if replaces_start_import {
            self.adopt_orca_active(&store);
        }
        Ok(counts)
    }

    /// Reads Orca's saved store for an import. No RPC, no Orca start.
    fn saved_orca_store(&self) -> Result<(PathBuf, orca::OrcaStore), String> {
        if self.orca_root().is_some() {
            return Err(ORCA_OWNS_ACCOUNTS.to_string());
        }
        let root = self.orca.clone().ok_or(NO_ORCA_ACCOUNTS)?;
        let file = orca::store_file(&root).ok_or(NO_ORCA_ACCOUNTS)?;
        let store = orca::read_store_for_import(&file, &root).ok_or(ORCA_STORE_UNREADABLE)?;
        Ok((root, store))
    }

    /// True when the import at startup failed and no owner is saved yet.
    /// Then a focus of the main window runs the same import again.
    pub(super) fn start_import_retry_due(&self) -> bool {
        self.owner.is_none() && self.orca_import_error.is_some()
    }

    /// The import at the first start without a saved owner. See
    /// `wallet::import_orca_at_start`. `save` writes `halv` as the owner.
    pub(super) fn import_orca_at_start<T>(
        &mut self,
        save: impl FnOnce() -> Result<T, String>,
    ) -> StartImport {
        if self.owner.is_some() {
            return StartImport::Skipped;
        }
        let Some(root) = self.orca.clone() else {
            return StartImport::Skipped;
        };
        if orca::store_file(&root).is_none() {
            return StartImport::Skipped;
        }
        let imported = self.saved_orca_store().and_then(|(root, store)| {
            let counts = self.import_orca_store(&root, &store, claude::profile_login)?;
            self.adopt_orca_active(&store);
            Ok(counts)
        });
        let outcome = match imported {
            Ok(counts) => StartImport::Imported(counts),
            Err(error) if error == NO_ORCA_ACCOUNTS => StartImport::Empty,
            Err(error) => {
                self.orca_import_error = Some(error.clone());
                return StartImport::Failed(error);
            }
        };
        self.orca_import_error = None;
        // Why: the saved owner stops later imports at startup. A failed save
        // only repeats the import at the next start, and the import is
        // idempotent.
        if let Err(error) = self.set_owner(Some(AccountsOwner::Halv), save) {
            eprintln!("wallet: could not save Halv as the owner of the accounts: {error}");
        }
        outcome
    }

    /// Keeps the account that Orca had active, so new panes use the same
    /// account after the update. Halv's own choice wins, and an account that
    /// needs a new sign-in stays inactive.
    fn adopt_orca_active(&mut self, store: &orca::OrcaStore) {
        let previous = self.registry.clone();
        for provider in WalletProvider::ALL {
            let Some(orca_id) = store.provider(provider).active_id.as_deref() else {
                continue;
            };
            let registry = self.provider_mut(provider);
            if registry.active_id.is_some() {
                continue;
            }
            registry.active_id = registry
                .accounts
                .iter()
                .find(|record| {
                    record.orca_id.as_deref() == Some(orca_id)
                        && record.linked_home.is_some()
                        && !record.needs_sign_in
                })
                .map(|record| record.id.clone());
        }
        if self.registry != previous {
            if let Err(error) = self.save() {
                eprintln!("wallet: could not keep Orca's active account: {error}");
                self.registry = previous;
            }
        }
    }

    pub(super) fn import_orca_store(
        &mut self,
        root: &Path,
        store: &orca::OrcaStore,
        profile_login: impl Fn(&Path) -> claude::ProfileLogin,
    ) -> Result<WalletOrcaImportCounts, String> {
        let previous = self.registry.clone();
        let mut counts = WalletOrcaImportCounts::default();
        let now = chrono::Utc::now().to_rfc3339();
        for provider in WalletProvider::ALL {
            for account in &store.provider(provider).accounts {
                let Some(candidate) = candidate(root, provider, account, &profile_login) else {
                    continue;
                };
                self.import_account(provider, &account.id, candidate, &now, &mut counts);
            }
        }
        if counts == WalletOrcaImportCounts::default() {
            return Err(NO_ORCA_ACCOUNTS.to_string());
        }
        if self.registry != previous {
            if let Err(error) = self.save() {
                self.registry = previous;
                return Err(error);
            }
        }
        Ok(counts)
    }

    fn import_account(
        &mut self,
        provider: WalletProvider,
        orca_id: &str,
        candidate: Candidate,
        now: &str,
        counts: &mut WalletOrcaImportCounts,
    ) {
        if let Some(index) = self
            .provider(provider)
            .accounts
            .iter()
            .position(|record| record.orca_id.as_deref() == Some(orca_id))
        {
            let current = &self.provider(provider).accounts[index];
            match candidate {
                Candidate::NeedsSignIn {
                    confirmed_absence: true,
                    ..
                } if current.linked_home.is_some() && !current.needs_sign_in => {
                    let registry = self.provider_mut(provider);
                    let record = &mut registry.accounts[index];
                    // Keep the folder for transcript lookup, but do not launch with it.
                    record.needs_sign_in = true;
                    record.updated_at = now.to_string();
                    if registry.active_id.as_ref() == Some(&record.id) {
                        registry.active_id = None;
                    }
                    counts.needs_sign_in += 1;
                    return;
                }
                Candidate::Linked {
                    home,
                    identity,
                    verified,
                } => {
                    let moved = current
                        .linked_home
                        .as_ref()
                        .is_some_and(|old| old != &home && !old.is_dir());
                    let placeholder = current.needs_sign_in && current.linked_home.is_none();
                    // An inconclusive probe cannot reverse a confirmed sign-out.
                    if placeholder
                        || (current.needs_sign_in && verified)
                        || (moved && !current.needs_sign_in)
                    {
                        let duplicate = self
                            .duplicate_of(provider, &identity)
                            .is_some_and(|record| record.id != current.id);
                        let accounts = &mut self.provider_mut(provider).accounts;
                        if !duplicate {
                            link(&mut accounts[index], home, identity, now);
                            counts.linked += 1;
                            return;
                        }
                        if placeholder {
                            accounts.remove(index);
                        }
                    }
                }
                Candidate::NeedsSignIn { .. } => {}
            }
            counts.unchanged += 1;
            return;
        }
        let identity = match &candidate {
            Candidate::Linked { identity, .. } | Candidate::NeedsSignIn { identity, .. } => {
                identity
            }
        };
        let known = self.duplicate_of(provider, identity).is_some()
            || (matches!(candidate, Candidate::NeedsSignIn { .. })
                && self
                    .provider(provider)
                    .accounts
                    .iter()
                    .any(|record| record.waits_for(identity)));
        if known {
            counts.unchanged += 1;
            return;
        }
        let mut id = new_account_id();
        while self.find(provider, &id).is_some() || self.account_dir(provider, &id).exists() {
            id = new_account_id();
        }
        let registry = self.provider_mut(provider);
        let record = match candidate {
            Candidate::Linked { home, identity, .. } => {
                // O login já disponível na pasta substitui o pedido de login.
                registry
                    .accounts
                    .retain(|record| !record.waits_for(&identity));
                let mut record = AccountRecord::new(id, identity.clone(), now.to_string());
                link(&mut record, home, identity, now);
                counts.linked += 1;
                record
            }
            Candidate::NeedsSignIn { identity, .. } => {
                let mut record = AccountRecord::new(id, identity, now.to_string());
                record.needs_sign_in = true;
                counts.needs_sign_in += 1;
                record
            }
        };
        registry.accounts.push(AccountRecord {
            orca_id: Some(orca_id.to_string()),
            ..record
        });
    }
}

fn link(record: &mut AccountRecord, home: PathBuf, identity: AccountIdentity, now: &str) {
    record.email = identity.email;
    record.organization_id = identity.organization_id;
    record.organization_name = identity.organization_name;
    record.plan = identity.plan.or(record.plan.take());
    record.linked_home = Some(home);
    record.needs_sign_in = false;
    record.updated_at = now.to_string();
}

/// Uma conta ligada precisa de um caminho absoluto e login próprio.
/// Sem pasta utilizável, o e-mail identifica a conta que pede login.
fn candidate(
    root: &Path,
    provider: WalletProvider,
    account: &orca::OrcaAccount,
    profile_login: impl FnOnce(&Path) -> claude::ProfileLogin,
) -> Option<Candidate> {
    let linked = match provider {
        WalletProvider::Claude => {
            let home = claude_folder(root, &account.id);
            orca::claude_profile_ready(&home)
                .then(|| claude::state_file(Some(&home)))
                .flatten()
                .and_then(|state| claude::read_identity(&state))
                .map(|identity| (home, identity))
        }
        WalletProvider::Codex => (account.path.is_absolute() && account.path.is_dir())
            .then(|| codex::read_identity(&account.path))
            .flatten()
            .map(|identity| (account.path.clone(), identity)),
    };
    if let Some((home, mut identity)) = linked.filter(|(home, _)| home.is_absolute()) {
        identity.organization_name = identity
            .organization_name
            .or_else(|| account.organization_name.clone());
        let login = match provider {
            WalletProvider::Claude => profile_login(&home),
            // The identity comes from the tokens in `auth.json`.
            WalletProvider::Codex => claude::ProfileLogin::Present,
        };
        if login == claude::ProfileLogin::Absent {
            return Some(Candidate::NeedsSignIn {
                identity,
                confirmed_absence: true,
            });
        }
        // External or unreadable storage does not prove that the profile
        // needs a new login. Keep Orca’s folder without copying credentials.
        return Some(Candidate::Linked {
            home,
            identity,
            verified: login == claude::ProfileLogin::Present,
        });
    }
    // A Codex home that is there, and that keeps its login in a file, can
    // prove that the login is gone. A home that is not there proves nothing,
    // because its drive can be offline.
    let confirmed_absence = provider == WalletProvider::Codex
        && account.path.is_absolute()
        && account.path.is_dir()
        && codex::profile_login(&account.path) == claude::ProfileLogin::Absent;
    let email = account.email.trim();
    (!email.is_empty()).then(|| Candidate::NeedsSignIn {
        identity: AccountIdentity {
            email: email.to_string(),
            organization_id: account.organization_id.clone(),
            organization_name: account.organization_name.clone(),
            plan: None,
        },
        confirmed_absence,
    })
}

/// Preserva o texto do caminho registrado pelo Orca. O Claude Code usa
/// esse texto para identificar o item correspondente no chaveiro.
fn claude_folder(root: &Path, id: &str) -> PathBuf {
    let home = orca::claude_profile_home(root, id);
    match orca::claude_route(root) {
        orca::ClaudeRoute::Profile(pointer) if pointer == home => pointer,
        _ => home,
    }
}
