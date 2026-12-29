//! The check before an account restart of an agent pane.
//!
//! An account restart stops the CLI of a pane and resumes the same CLI
//! session with the active account. The check runs before the stop. A
//! restart that cannot resume the conversation keeps the pane on the old
//! account, and the UI shows the reason.

use super::{
    cached_identity, codex, launches::LaunchHome, live_identity, ActiveHome, SystemFolders,
    WalletProvider, WalletStaleSession,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
};

/// Why a pane cannot restart on the active account now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RestartBlocker {
    /// The folder of the active account is gone.
    AccountFolderMissing,
    /// The folder of the active account holds no login.
    SignedOut,
    /// The old account has the transcript of the CLI session, but the
    /// active account does not. A resume would start an empty conversation.
    TranscriptMissing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletRestartCheck {
    /// `None` when the pane can restart.
    pub blocker: Option<RestartBlocker>,
    /// The CLI session ran no turn, so no account has its transcript. The
    /// restart starts it again under the same id and loses nothing.
    pub fresh: bool,
    /// The account that the user kept the pane on, when it is not the
    /// active one. Only a check of the active account has it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_account_id: Option<String>,
    /// The account switch that the user did not answer for this pane yet.
    /// Only a check of the active account has it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unanswered_switch: Option<WalletStaleSession>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub terminal_limit_eligible: bool,
    /// The permission of the pin that the new process gets. With another
    /// permission, the new process opens read-only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_permission_mode: Option<String>,
}

impl WalletRestartCheck {
    fn blocked(blocker: RestartBlocker) -> Self {
        Self {
            blocker: Some(blocker),
            fresh: false,
            kept_account_id: None,
            unanswered_switch: None,
            terminal_limit_eligible: false,
            pinned_permission_mode: None,
        }
    }
}

/// Checks the folder, the login, and the transcript of the active account.
/// `previous` is the folder that the pane got at launch, or `None` when
/// Halv has no record. `transcript` tells if a folder of the provider holds
/// the transcript of the pane.
pub(super) fn check(
    active: &ActiveHome,
    system: &SystemFolders,
    provider: WalletProvider,
    previous: Option<&LaunchHome>,
    transcript: impl Fn(&Path) -> bool,
) -> WalletRestartCheck {
    let target = match active {
        ActiveHome::Missing(_) => None,
        ActiveHome::NeedsSignIn => return WalletRestartCheck::blocked(RestartBlocker::SignedOut),
        ActiveHome::Managed(home) => Some(home.clone()),
        ActiveHome::System => system_home(provider, system),
    };
    let Some(target) = target.filter(|home| home.is_dir()) else {
        return WalletRestartCheck::blocked(RestartBlocker::AccountFolderMissing);
    };
    let signed_in = match active {
        ActiveHome::System => system_signed_in(provider, system, &target),
        _ => account_signed_in(provider, &target),
    };
    if !signed_in {
        return WalletRestartCheck::blocked(RestartBlocker::SignedOut);
    }
    if transcript(&target) {
        return WalletRestartCheck {
            blocker: None,
            fresh: false,
            kept_account_id: None,
            unanswered_switch: None,
            terminal_limit_eligible: false,
            pinned_permission_mode: None,
        };
    }
    // Without a transcript in the old folder too, the session ran no turn.
    let previous = previous.and_then(|home| match home {
        LaunchHome::System => system_home(provider, system),
        LaunchHome::Folder(path) => Some(path.clone()),
    });
    match previous {
        Some(previous) if !transcript(&previous) => WalletRestartCheck {
            blocker: None,
            fresh: true,
            kept_account_id: None,
            unanswered_switch: None,
            terminal_limit_eligible: false,
            pinned_permission_mode: None,
        },
        _ => WalletRestartCheck::blocked(RestartBlocker::TranscriptMissing),
    }
}

/// The blocker for an account that the launch of a pinned pane refuses. A
/// folder with another login no longer has the login of the pin.
pub(super) fn pinned_account_blocker(error: &str) -> Option<RestartBlocker> {
    match error {
        "pinned_claude_account_unavailable" => Some(RestartBlocker::AccountFolderMissing),
        "pinned_claude_account_needs_login" | "pinned_claude_account_identity_changed" => {
            Some(RestartBlocker::SignedOut)
        }
        _ => None,
    }
}

/// True when the folder of a provider holds the transcript of the session.
pub(super) fn transcript_exists(
    provider: WalletProvider,
    home: &Path,
    cwd: &Path,
    cli_session_id: &str,
) -> bool {
    match provider {
        WalletProvider::Claude => {
            crate::agent_sessions::claude_transcript_exists(home, cwd, cli_session_id)
        }
        WalletProvider::Codex => crate::agent_sessions::codex_rollout_exists(home, cli_session_id),
    }
}

fn system_home(provider: WalletProvider, system: &SystemFolders) -> Option<PathBuf> {
    match provider {
        WalletProvider::Claude => system.claude.clone(),
        WalletProvider::Codex => system.codex.clone(),
    }
}

/// A Halv account folder. Halv keeps the login of a Codex account
/// in `auth.json`.
fn account_signed_in(provider: WalletProvider, home: &Path) -> bool {
    match provider {
        WalletProvider::Claude => live_identity(provider, home).is_some(),
        WalletProvider::Codex => codex_auth_file_signed_in(home),
    }
}

/// The user's own folder. A login can also come from the environment of the
/// Halv process, or from a keyring that Halv cannot read without a prompt.
fn system_signed_in(provider: WalletProvider, system: &SystemFolders, home: &Path) -> bool {
    match provider {
        WalletProvider::Claude => {
            system
                .claude_state
                .as_deref()
                .and_then(cached_identity)
                .is_some()
                || [
                    "CLAUDE_CODE_OAUTH_TOKEN",
                    "ANTHROPIC_API_KEY",
                    "ANTHROPIC_AUTH_TOKEN",
                ]
                .iter()
                .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()))
        }
        WalletProvider::Codex => codex_auth_file_signed_in(home) || codex_keyring_login(home),
    }
}

/// `auth.json` holds ChatGPT tokens or an API key.
fn codex_auth_file_signed_in(home: &Path) -> bool {
    if codex::read_identity(home).is_some() {
        return true;
    }
    fs::read_to_string(home.join("auth.json"))
        .ok()
        .and_then(|contents| serde_json::from_str::<Value>(&contents).ok())
        .is_some_and(|auth| {
            auth.get("OPENAI_API_KEY")
                .and_then(Value::as_str)
                .is_some_and(|key| !key.trim().is_empty())
        })
}

/// Codex keeps the login in the system keyring. Halv cannot see it, so the
/// check lets the restart go.
fn codex_keyring_login(home: &Path) -> bool {
    fs::read_to_string(home.join("config.toml"))
        .ok()
        .and_then(|text| text.parse::<toml::Table>().ok())
        .and_then(|config| {
            config
                .get("cli_auth_credentials_store")
                .and_then(|value| value.as_str().map(str::to_string))
        })
        .is_some_and(|store| store != "file")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SESSION: &str = "22222222-2222-4222-8222-222222222222";

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path = env::temp_dir().join(format!(
                "halv-restart-check-{name}-{:016x}",
                rand::random::<u64>()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn folder(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(&path).unwrap();
            path
        }

        fn system(&self) -> SystemFolders {
            SystemFolders {
                claude: Some(self.folder("system/.claude")),
                claude_state: Some(self.0.join("system/.claude.json")),
                codex: Some(self.folder("system/.codex")),
            }
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sign_in_claude(state_file: &Path) {
        fs::write(
            state_file,
            json!({ "oauthAccount": { "emailAddress": "next@example.com" } }).to_string(),
        )
        .unwrap();
    }

    fn sign_in_codex(home: &Path) {
        fs::write(
            home.join("auth.json"),
            json!({ "OPENAI_API_KEY": "fixture-key" }).to_string(),
        )
        .unwrap();
    }

    fn write_claude_transcript(config_dir: &Path, cwd: &Path) {
        let project = crate::agent_sessions::claude_transcript_directory(config_dir, cwd);
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join(format!("{SESSION}.jsonl")), "{}\n").unwrap();
    }

    fn write_codex_rollout(home: &Path) {
        let day = home.join("sessions/2026/11/30");
        fs::create_dir_all(&day).unwrap();
        fs::write(
            day.join(format!("rollout-2026-11-30T10-00-00-{SESSION}.jsonl")),
            "{}\n",
        )
        .unwrap();
    }

    struct RestartPane<'a> {
        provider: WalletProvider,
        cwd: &'a Path,
        previous: Option<&'a LaunchHome>,
    }

    fn claude_pane<'a>(cwd: &'a Path, previous: Option<&'a LaunchHome>) -> RestartPane<'a> {
        RestartPane {
            provider: WalletProvider::Claude,
            cwd,
            previous,
        }
    }

    fn run(
        active: &ActiveHome,
        system: &SystemFolders,
        pane: &RestartPane<'_>,
    ) -> WalletRestartCheck {
        check(active, system, pane.provider, pane.previous, |home| {
            transcript_exists(pane.provider, home, pane.cwd, SESSION)
        })
    }

    fn ready() -> WalletRestartCheck {
        WalletRestartCheck {
            blocker: None,
            fresh: false,
            kept_account_id: None,
            unanswered_switch: None,
            terminal_limit_eligible: false,
            pinned_permission_mode: None,
        }
    }

    #[test]
    fn a_claude_account_with_the_transcript_can_restart() {
        let scratch = Scratch::new("claude-ready");
        let cwd = scratch.folder("project");
        let old = scratch.folder("accounts/old/home");
        let next = scratch.folder("accounts/next/home");
        sign_in_claude(&next.join(".claude.json"));
        write_claude_transcript(&old, &cwd);
        write_claude_transcript(&next, &cwd);
        let previous = LaunchHome::Folder(old);
        let result = run(
            &ActiveHome::Managed(next),
            &scratch.system(),
            &claude_pane(&cwd, Some(&previous)),
        );
        assert_eq!(result, ready());
    }

    #[test]
    fn a_missing_account_folder_blocks_the_restart() {
        let scratch = Scratch::new("folder");
        let cwd = scratch.folder("project");
        let gone = scratch.0.join("accounts/gone/home");
        let system = scratch.system();
        let pane = claude_pane(&cwd, None);
        for active in [
            ActiveHome::Missing(gone.clone()),
            // The folder went away after the wallet read it.
            ActiveHome::Managed(gone.clone()),
        ] {
            assert_eq!(
                run(&active, &system, &pane).blocker,
                Some(RestartBlocker::AccountFolderMissing),
                "{active:?}"
            );
        }
    }

    #[test]
    fn an_account_without_a_login_blocks_the_restart() {
        let scratch = Scratch::new("signed-out");
        let cwd = scratch.folder("project");
        let next = scratch.folder("accounts/next/home");
        write_claude_transcript(&next, &cwd);
        let system = scratch.system();
        let result = run(
            &ActiveHome::Managed(next.clone()),
            &system,
            &claude_pane(&cwd, None),
        );
        assert_eq!(result.blocker, Some(RestartBlocker::SignedOut));

        let codex = scratch.folder("accounts/codex/home");
        write_codex_rollout(&codex);
        let pane = RestartPane {
            provider: WalletProvider::Codex,
            ..claude_pane(&cwd, None)
        };
        assert_eq!(
            run(&ActiveHome::Managed(codex.clone()), &system, &pane).blocker,
            Some(RestartBlocker::SignedOut)
        );
        sign_in_codex(&codex);
        assert_eq!(run(&ActiveHome::Managed(codex), &system, &pane), ready());
    }

    #[test]
    fn a_transcript_only_in_the_old_account_blocks_the_restart() {
        let scratch = Scratch::new("transcript");
        let cwd = scratch.folder("project");
        let old = scratch.folder("accounts/old/home");
        let next = scratch.folder("accounts/next/home");
        sign_in_claude(&next.join(".claude.json"));
        write_claude_transcript(&old, &cwd);
        let previous = LaunchHome::Folder(old);
        let result = run(
            &ActiveHome::Managed(next.clone()),
            &scratch.system(),
            &claude_pane(&cwd, Some(&previous)),
        );
        assert_eq!(result.blocker, Some(RestartBlocker::TranscriptMissing));

        // Without a launch record, Halv cannot prove that no turn ran.
        let result = run(
            &ActiveHome::Managed(next),
            &scratch.system(),
            &claude_pane(&cwd, None),
        );
        assert_eq!(result.blocker, Some(RestartBlocker::TranscriptMissing));
    }

    #[test]
    fn a_legacy_account_blocks_restart_without_looking_for_transcripts() {
        let result = check(
            &ActiveHome::NeedsSignIn,
            &SystemFolders::default(),
            WalletProvider::Claude,
            None,
            |_| panic!("a legacy account cannot restart"),
        );
        assert_eq!(result.blocker, Some(RestartBlocker::SignedOut));
    }

    #[test]
    fn an_account_that_a_pinned_launch_refuses_blocks_the_restart() {
        for (error, blocker) in [
            (
                "pinned_claude_account_unavailable",
                Some(RestartBlocker::AccountFolderMissing),
            ),
            (
                "pinned_claude_account_needs_login",
                Some(RestartBlocker::SignedOut),
            ),
            (
                "pinned_claude_account_identity_changed",
                Some(RestartBlocker::SignedOut),
            ),
            ("pinned_claude_account_unsafe", None),
        ] {
            assert_eq!(pinned_account_blocker(error), blocker, "{error}");
        }
    }

    #[test]
    fn a_session_that_ran_no_turn_restarts_fresh() {
        let scratch = Scratch::new("fresh");
        let cwd = scratch.folder("project");
        let old = scratch.folder("accounts/old/home");
        let next = scratch.folder("accounts/next/home");
        sign_in_claude(&next.join(".claude.json"));
        let previous = LaunchHome::Folder(old);
        let result = run(
            &ActiveHome::Managed(next),
            &scratch.system(),
            &claude_pane(&cwd, Some(&previous)),
        );
        assert_eq!(
            result,
            WalletRestartCheck {
                blocker: None,
                fresh: true,
                kept_account_id: None,
                unanswered_switch: None,
                terminal_limit_eligible: false,
                pinned_permission_mode: None,
            }
        );
    }

    #[test]
    fn the_system_default_reads_the_user_folders() {
        let scratch = Scratch::new("system");
        let cwd = scratch.folder("project");
        let system = scratch.system();
        let old = scratch.folder("accounts/old/home");
        write_claude_transcript(&old, &cwd);
        let previous = LaunchHome::Folder(old);
        let pane = claude_pane(&cwd, Some(&previous));
        // `SystemFolders` replaces the user's folders, but the check also
        // reads login variables of the process.
        let token_login = [
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
        ]
        .iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()));
        if !token_login {
            assert_eq!(
                run(&ActiveHome::System, &system, &pane).blocker,
                Some(RestartBlocker::SignedOut)
            );
        }
        sign_in_claude(system.claude_state.as_deref().unwrap());
        assert_eq!(
            run(&ActiveHome::System, &system, &pane).blocker,
            Some(RestartBlocker::TranscriptMissing)
        );
        write_claude_transcript(system.claude.as_deref().unwrap(), &cwd);
        assert_eq!(run(&ActiveHome::System, &system, &pane), ready());
    }

    #[test]
    fn a_codex_keyring_login_counts_for_the_system_default() {
        let scratch = Scratch::new("codex-keyring");
        let cwd = scratch.folder("project");
        let system = scratch.system();
        let home = system.codex.clone().unwrap();
        write_codex_rollout(&home);
        let pane = RestartPane {
            provider: WalletProvider::Codex,
            ..claude_pane(&cwd, None)
        };
        assert_eq!(
            run(&ActiveHome::System, &system, &pane).blocker,
            Some(RestartBlocker::SignedOut)
        );
        fs::write(
            home.join("config.toml"),
            "cli_auth_credentials_store = \"keyring\"\n",
        )
        .unwrap();
        assert_eq!(run(&ActiveHome::System, &system, &pane), ready());
    }

    #[test]
    fn a_codex_rollout_in_a_linked_history_counts() {
        let scratch = Scratch::new("codex-linked");
        let shared = scratch.folder("system/.codex");
        write_codex_rollout(&shared);
        let next = scratch.folder("accounts/next/home");
        sign_in_codex(&next);
        #[cfg(unix)]
        {
            let cwd = scratch.folder("project");
            std::os::unix::fs::symlink(shared.join("sessions"), next.join("sessions")).unwrap();
            let pane = RestartPane {
                provider: WalletProvider::Codex,
                ..claude_pane(&cwd, None)
            };
            assert_eq!(
                run(&ActiveHome::Managed(next), &scratch.system(), &pane),
                ready()
            );
        }
    }
}
