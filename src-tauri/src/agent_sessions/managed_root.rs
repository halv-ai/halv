//! The folder of the agent CLIs that Halv installs.
//!
//! On macOS the folder is `<runtime>/bin`, next to the app data directory
//! (see `app_data::runtime_dir_for`). Halv 1.0.4 and older installed the
//! CLIs in `<app data>/bin`. The first run of such a CLI starts a
//! Gatekeeper scan of the `ai.halv.app` folder, and the scan stops the app
//! with SIGBUS. At startup, before a probe or a launch, Halv moves those
//! CLIs to the new folder. Windows and Linux keep `<app data>/bin`.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use chrono::DateTime;
use serde::Deserialize;

const BIN_DIRECTORY_NAME: &str = "bin";
const CURRENT_FILE_NAME: &str = "current.json";
const AGENT_DIRECTORY_NAMES: [&str; 2] = ["claude", "codex"];

/// The managed CLI folder for this app data directory. `use_runtime_dir`
/// is true on macOS only.
pub(crate) fn managed_root_for(app_data_dir: &Path, use_runtime_dir: bool) -> Option<PathBuf> {
    if use_runtime_dir {
        crate::app_data::runtime_dir_for(app_data_dir).map(|root| root.join(BIN_DIRECTORY_NAME))
    } else {
        Some(app_data_dir.join(BIN_DIRECTORY_NAME))
    }
}

/// Gives the managed CLI folder, ready for an install. On macOS the
/// function creates the runtime folder and its `bin` folder for the owner
/// only. It refuses a symbolic link and a folder of another user.
pub(crate) fn ensure(app_data_dir: &Path) -> Result<PathBuf, String> {
    ensure_for(app_data_dir, cfg!(target_os = "macos"))
}

fn ensure_for(app_data_dir: &Path, use_runtime_dir: bool) -> Result<PathBuf, String> {
    let root = managed_root_for(app_data_dir, use_runtime_dir).ok_or_else(|| {
        format!(
            "no runtime folder for the app data directory {}",
            app_data_dir.display()
        )
    })?;
    if use_runtime_dir {
        let runtime_dir = root
            .parent()
            .ok_or_else(|| format!("no parent folder for {}", root.display()))?;
        for folder in [runtime_dir, root.as_path()] {
            ensure_private_dir(folder).map_err(|error| format!("{}: {error}", folder.display()))?;
        }
    }
    Ok(root)
}

/// The result of the move of the CLIs from the old folder.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Migration {
    /// Version folders that moved to the new folder.
    pub(crate) moved: Vec<PathBuf>,
    /// Old version folders that Halv removed: the new folder had the same
    /// version, or the folder was a stopped install (`.tmp-`).
    pub(crate) removed: Vec<PathBuf>,
    /// Old entries that stay: symbolic links and unknown entries.
    pub(crate) skipped: Vec<PathBuf>,
    /// Errors. The old folder of an agent with an error stays as it is.
    pub(crate) errors: Vec<String>,
}

/// Gives the managed CLI folder, and on macOS moves the CLIs from
/// `<app data>/bin`. Call it at startup before any probe or launch of an
/// agent CLI.
///
/// When the move of an agent fails, its old folder stays, and Halv does not
/// run a CLI from it. The user can install the CLI again.
pub(crate) fn prepare(app_data_dir: &Path) -> Result<(PathBuf, Migration), String> {
    let use_runtime_dir = cfg!(target_os = "macos");
    let root = ensure_for(app_data_dir, use_runtime_dir)?;
    let migration = if use_runtime_dir {
        migrate(&app_data_dir.join(BIN_DIRECTORY_NAME), &root)
    } else {
        Migration::default()
    };
    Ok((root, migration))
}

/// Moves `<legacy>/claude` and `<legacy>/codex` into `root`. A second call
/// does nothing. When `root` already has a version, Halv keeps it and
/// removes the old copy.
pub(crate) fn migrate(legacy_root: &Path, root: &Path) -> Migration {
    let mut migration = Migration::default();
    // A link as the old `bin` folder would lead the move outside the app
    // data directory, so Halv leaves it as it is.
    match fs::symlink_metadata(legacy_root) {
        Ok(metadata) => {
            if let Err(error) = check_owned_dir(&metadata) {
                migration
                    .errors
                    .push(format!("{}: {error}", legacy_root.display()));
                return migration;
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return migration,
        Err(error) => {
            migration
                .errors
                .push(format!("{}: {error}", legacy_root.display()));
            return migration;
        }
    }
    for name in AGENT_DIRECTORY_NAMES {
        let legacy = legacy_root.join(name);
        if let Err(error) = migrate_agent(&legacy, &root.join(name), &mut migration) {
            migration
                .errors
                .push(format!("{}: {error}", legacy.display()));
        }
    }
    // The old folder can keep other files, for example a Headroom binary.
    // `remove_dir` removes only an empty folder.
    let _ = fs::remove_dir(legacy_root);
    migration
}

fn migrate_agent(legacy: &Path, target: &Path, migration: &mut Migration) -> io::Result<()> {
    match fs::symlink_metadata(legacy) {
        Ok(metadata) => check_owned_dir(&metadata)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    ensure_private_dir(target)?;

    let mut has_current = false;
    for entry in fs::read_dir(legacy)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            migration.skipped.push(path);
            continue;
        };
        // `DirEntry::file_type` does not follow a symbolic link.
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            migration.skipped.push(path);
        } else if name == CURRENT_FILE_NAME && file_type.is_file() {
            has_current = true;
        } else if name.contains(".tmp-") {
            remove_entry(&path, file_type.is_dir())?;
            migration.removed.push(path);
        } else if file_type.is_dir() && is_version_name(name) {
            let destination = target.join(name);
            match fs::symlink_metadata(&destination) {
                Ok(_) => {
                    fs::remove_dir_all(&path)?;
                    migration.removed.push(path);
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    fs::rename(&path, &destination)?;
                    migration.moved.push(destination);
                }
                Err(error) => return Err(error),
            }
        } else {
            migration.skipped.push(path);
        }
    }

    // The record moves after the version folders, so that it never names a
    // version that is not in the new folder yet.
    if has_current {
        let legacy_current = legacy.join(CURRENT_FILE_NAME);
        let target_current = target.join(CURRENT_FILE_NAME);
        if legacy_record_wins(&legacy_current, &target_current) {
            fs::rename(&legacy_current, &target_current)?;
        } else {
            fs::remove_file(&legacy_current)?;
        }
    }

    match fs::remove_dir(legacy) {
        Ok(()) => Ok(()),
        // Skipped entries stay in the old folder.
        Err(_)
            if migration
                .skipped
                .iter()
                .any(|path| path.starts_with(legacy)) =>
        {
            Ok(())
        }
        Err(error) => Err(error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallRecord {
    installed_at: String,
}

/// True when the old `current.json` must replace the new one: the new one
/// is missing or unreadable, or the old one names a later install (for
/// example after a return to Halv 1.0.4 that installed a new version).
fn legacy_record_wins(legacy: &Path, target: &Path) -> bool {
    let installed_at = |path: &Path| {
        let contents = fs::read_to_string(path).ok()?;
        let record = serde_json::from_str::<InstallRecord>(&contents).ok()?;
        DateTime::parse_from_rfc3339(&record.installed_at).ok()
    };
    match (installed_at(legacy), installed_at(target)) {
        (_, None) => fs::symlink_metadata(target).is_err() || installed_at(legacy).is_some(),
        (Some(legacy), Some(target)) => legacy > target,
        (None, Some(_)) => false,
    }
}

/// The names of the version folders that an install writes. The check
/// matches `install::validate_version`.
fn is_version_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}

fn remove_entry(path: &Path, is_dir: bool) -> io::Result<()> {
    if is_dir {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

/// Creates a folder for the owner only, or checks an existing folder. The
/// function refuses a symbolic link and a folder of another user. The
/// parent folder must exist.
fn ensure_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    };
    #[cfg(not(unix))]
    let created = fs::create_dir(path);
    match created {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    check_owned_dir(&fs::symlink_metadata(path)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // The check above refused a symbolic link, so this call changes
        // the folder itself.
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn check_owned_dir(metadata: &fs::Metadata) -> io::Result<()> {
    if metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the folder is a symbolic link",
        ));
    }
    if !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the path is not a folder",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid reads the effective user ID and has no
        // preconditions.
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "another user owns the folder",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "halv-managed-root-{label}-{}",
                rand::random::<u64>()
            ));
            fs::create_dir_all(path.join("Application Support/ai.halv.app"))
                .expect("scratch folder should exist");
            Self(path)
        }

        #[cfg(unix)]
        fn app_data_dir(&self) -> PathBuf {
            self.0.join("Application Support/ai.halv.app")
        }

        #[cfg(unix)]
        fn runtime_bin(&self) -> PathBuf {
            self.0.join("Application Support/ai.halv.runtime/bin")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    fn write_cli(path: &Path, contents: &str) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(path.parent().expect("cli parent")).expect("cli folder");
        fs::write(path, contents).expect("cli should write");
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("cli mode");
    }

    fn write_record(agent_root: &Path, version: &str, binary: &str, installed_at: &str) {
        fs::create_dir_all(agent_root).expect("agent folder");
        fs::write(
            agent_root.join(CURRENT_FILE_NAME),
            format!(
                "{{\"version\":\"{version}\",\"binary\":\"{version}/{binary}\",\"installedAt\":\"{installed_at}\"}}"
            ),
        )
        .expect("record should write");
    }

    #[cfg(unix)]
    fn record_version(agent_root: &Path) -> String {
        let contents = fs::read_to_string(agent_root.join(CURRENT_FILE_NAME)).expect("record");
        serde_json::from_str::<serde_json::Value>(&contents).expect("record json")["version"]
            .as_str()
            .expect("record version")
            .to_string()
    }

    /// Writes the layout of Halv 1.0.4: `<app data>/bin/{claude,codex}`.
    #[cfg(unix)]
    fn write_legacy_install(app_data_dir: &Path) {
        let legacy = app_data_dir.join("bin");
        write_cli(&legacy.join("claude/2.1.332/claude"), "claude 2.1.332");
        write_record(
            &legacy.join("claude"),
            "2.1.332",
            "claude",
            "2026-11-30T10:00:00+00:00",
        );
        write_cli(&legacy.join("codex/0.172.0/bin/codex"), "codex 0.172.0");
        write_cli(&legacy.join("codex/0.172.0/bin/rg"), "rg");
        write_record(
            &legacy.join("codex"),
            "0.172.0",
            "bin/codex",
            "2026-11-30T10:00:00+00:00",
        );
        fs::create_dir_all(legacy.join("claude/2.1.333.tmp-4242")).expect("stopped install");
    }

    #[test]
    fn the_managed_root_is_the_runtime_bin_on_macos_and_the_app_data_bin_elsewhere() {
        let app_data_dir = Path::new("/Users/me/Library/Application Support/ai.halv.app");
        assert_eq!(
            managed_root_for(app_data_dir, true),
            Some(PathBuf::from(
                "/Users/me/Library/Application Support/ai.halv.runtime/bin"
            ))
        );
        let fresh = Path::new("/Users/me/Library/Application Support/ai.halv.app-fresh");
        assert_eq!(
            managed_root_for(fresh, true),
            Some(PathBuf::from(
                "/Users/me/Library/Application Support/ai.halv.runtime-fresh/bin"
            ))
        );
        // Windows and Linux keep the folder of Halv 1.0.4.
        for app_data_dir in [
            Path::new("/home/me/.local/share/ai.halv.app"),
            Path::new("C:\\Users\\me\\AppData\\Roaming\\ai.halv.app"),
        ] {
            assert_eq!(
                managed_root_for(app_data_dir, false),
                Some(app_data_dir.join("bin"))
            );
        }
        assert_eq!(
            managed_root_for(app_data_dir, cfg!(target_os = "macos")),
            Some(if cfg!(target_os = "macos") {
                PathBuf::from("/Users/me/Library/Application Support/ai.halv.runtime/bin")
            } else {
                app_data_dir.join("bin")
            })
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_runtime_folders_are_created_for_the_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = Scratch::new("private");
        let root = ensure_for(&scratch.app_data_dir(), true).expect("root should prepare");
        assert_eq!(root, scratch.runtime_bin());
        for folder in [root.parent().expect("runtime folder"), root.as_path()] {
            let mode = fs::metadata(folder).expect("folder").permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{}", folder.display());
        }
        // A second call keeps the folders, and repairs a wider mode.
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).expect("mode");
        assert_eq!(ensure_for(&scratch.app_data_dir(), true), Ok(root.clone()));
        let mode = fs::metadata(&root).expect("folder").permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        // Windows and Linux create no runtime folder.
        let other = ensure_for(&scratch.app_data_dir(), false).expect("root");
        assert_eq!(other, scratch.app_data_dir().join("bin"));
        assert!(!other.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symbolic_link_as_runtime_folder_is_refused() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("link-root");
        let elsewhere = scratch.0.join("elsewhere");
        fs::create_dir_all(&elsewhere).expect("other folder");
        symlink(
            &elsewhere,
            scratch.0.join("Application Support/ai.halv.runtime"),
        )
        .expect("runtime link");
        write_legacy_install(&scratch.app_data_dir());

        assert!(ensure_for(&scratch.app_data_dir(), true).is_err());
        assert!(fs::read_dir(&elsewhere)
            .expect("other folder")
            .next()
            .is_none());

        // A link as `bin` below a real runtime folder is refused too.
        fs::remove_file(scratch.0.join("Application Support/ai.halv.runtime"))
            .expect("link should remove");
        fs::create_dir(scratch.0.join("Application Support/ai.halv.runtime"))
            .expect("runtime folder");
        symlink(&elsewhere, scratch.runtime_bin()).expect("bin link");
        assert!(ensure_for(&scratch.app_data_dir(), true).is_err());
        assert!(fs::read_dir(&elsewhere)
            .expect("other folder")
            .next()
            .is_none());
        // The old CLIs stay where they are.
        assert!(scratch
            .app_data_dir()
            .join("bin/claude/2.1.332/claude")
            .is_file());
    }

    #[cfg(unix)]
    #[test]
    fn the_cli_folders_move_to_the_runtime_folder_once() {
        let scratch = Scratch::new("move");
        let app_data_dir = scratch.app_data_dir();
        write_legacy_install(&app_data_dir);
        let root = ensure_for(&app_data_dir, true).expect("root");

        let migration = migrate(&app_data_dir.join("bin"), &root);
        assert_eq!(migration.errors, Vec::<String>::new());
        assert_eq!(migration.skipped, Vec::<PathBuf>::new());
        assert_eq!(migration.moved.len(), 2);
        assert_eq!(
            migration.removed,
            vec![app_data_dir.join("bin/claude/2.1.333.tmp-4242")]
        );
        assert_eq!(
            fs::read_to_string(root.join("claude/2.1.332/claude")).expect("claude"),
            "claude 2.1.332"
        );
        assert!(root.join("codex/0.172.0/bin/codex").is_file());
        assert!(root.join("codex/0.172.0/bin/rg").is_file());
        assert_eq!(record_version(&root.join("claude")), "2.1.332");
        assert_eq!(record_version(&root.join("codex")), "0.172.0");
        // Nothing stays in the old folder.
        assert!(!app_data_dir.join("bin").exists());

        // A second start does nothing.
        assert_eq!(
            migrate(&app_data_dir.join("bin"), &root),
            Migration::default()
        );
        assert!(root.join("claude/2.1.332/claude").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn an_existing_version_in_the_runtime_folder_is_kept() {
        let scratch = Scratch::new("keep");
        let app_data_dir = scratch.app_data_dir();
        let root = ensure_for(&app_data_dir, true).expect("root");
        // The runtime folder has 2.1.332 from an earlier start of this build.
        write_cli(&root.join("claude/2.1.332/claude"), "runtime copy");
        write_record(
            &root.join("claude"),
            "2.1.332",
            "claude",
            "2026-12-01T10:00:00+00:00",
        );
        // Halv 1.0.4 ran again and installed 2.1.332 and 2.1.340.
        let legacy = app_data_dir.join("bin");
        write_cli(&legacy.join("claude/2.1.332/claude"), "old copy");
        write_cli(&legacy.join("claude/2.1.340/claude"), "claude 2.1.340");
        write_record(
            &legacy.join("claude"),
            "2.1.340",
            "claude",
            "2026-12-02T10:00:00+00:00",
        );

        let migration = migrate(&legacy, &root);
        assert_eq!(migration.errors, Vec::<String>::new());
        assert_eq!(migration.moved, vec![root.join("claude/2.1.340")]);
        assert_eq!(migration.removed, vec![legacy.join("claude/2.1.332")]);
        assert_eq!(
            fs::read_to_string(root.join("claude/2.1.332/claude")).expect("claude"),
            "runtime copy"
        );
        // The later install of Halv 1.0.4 becomes the current version.
        assert_eq!(record_version(&root.join("claude")), "2.1.340");
        assert!(!legacy.exists());
    }

    #[test]
    fn an_older_old_record_does_not_replace_the_new_one() {
        let scratch = Scratch::new("record");
        let legacy = scratch.0.join("legacy");
        let target = scratch.0.join("target");
        write_record(&legacy, "1.0.0", "claude", "2026-11-01T10:00:00+00:00");
        write_record(&target, "2.0.0", "claude", "2026-12-01T10:00:00+00:00");
        assert!(!legacy_record_wins(
            &legacy.join(CURRENT_FILE_NAME),
            &target.join(CURRENT_FILE_NAME)
        ));
        write_record(&legacy, "3.0.0", "claude", "2026-12-02T10:00:00+00:00");
        assert!(legacy_record_wins(
            &legacy.join(CURRENT_FILE_NAME),
            &target.join(CURRENT_FILE_NAME)
        ));
        // A missing new record takes the old one.
        assert!(legacy_record_wins(
            &legacy.join(CURRENT_FILE_NAME),
            &scratch.0.join("missing").join(CURRENT_FILE_NAME)
        ));
        // An unreadable old record never replaces a readable new one.
        fs::write(legacy.join(CURRENT_FILE_NAME), "not json").expect("record");
        assert!(!legacy_record_wins(
            &legacy.join(CURRENT_FILE_NAME),
            &target.join(CURRENT_FILE_NAME)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn the_migration_does_not_follow_symbolic_links() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("links");
        let app_data_dir = scratch.app_data_dir();
        let legacy = app_data_dir.join("bin");
        let outside = scratch.0.join("outside");
        write_cli(&outside.join("9.9.9/claude"), "outside");
        write_cli(&outside.join("codex/1.0.0/bin/codex"), "outside codex");
        // An agent folder that is a link, and a version folder that is a link.
        fs::create_dir_all(&legacy).expect("legacy folder");
        symlink(outside.join("codex"), legacy.join("codex")).expect("agent link");
        write_cli(&legacy.join("claude/2.1.332/claude"), "claude");
        symlink(outside.join("9.9.9"), legacy.join("claude/9.9.9")).expect("version link");
        let root = ensure_for(&app_data_dir, true).expect("root");

        let migration = migrate(&legacy, &root);
        assert_eq!(migration.errors.len(), 1, "{:?}", migration.errors);
        assert!(migration.errors[0].contains("codex"));
        assert_eq!(migration.skipped, vec![legacy.join("claude/9.9.9")]);
        assert_eq!(migration.moved, vec![root.join("claude/2.1.332")]);
        // The links stay, and nothing moved through them.
        assert!(fs::symlink_metadata(legacy.join("codex"))
            .expect("agent link")
            .file_type()
            .is_symlink());
        assert!(!root.join("codex").exists());
        assert!(!root.join("claude/9.9.9").exists());
        assert!(outside.join("9.9.9/claude").is_file());
        assert!(outside.join("codex/1.0.0/bin/codex").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn an_old_bin_folder_that_is_a_link_is_not_moved() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new("bin-link");
        let app_data_dir = scratch.app_data_dir();
        let outside = scratch.0.join("outside");
        write_legacy_install(&outside);
        symlink(outside.join("bin"), app_data_dir.join("bin")).expect("bin link");
        let root = ensure_for(&app_data_dir, true).expect("root");

        let migration = migrate(&app_data_dir.join("bin"), &root);
        assert_eq!(migration.errors.len(), 1, "{:?}", migration.errors);
        assert!(migration.moved.is_empty());
        assert!(outside.join("bin/claude/2.1.332/claude").is_file());
        assert!(outside.join("bin/codex/0.172.0/bin/codex").is_file());
        assert!(!root.join("claude").exists());
        assert!(fs::symlink_metadata(app_data_dir.join("bin"))
            .expect("bin link")
            .file_type()
            .is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_move_keeps_the_old_folder_and_gives_an_error() {
        let scratch = Scratch::new("fail");
        let app_data_dir = scratch.app_data_dir();
        write_legacy_install(&app_data_dir);
        let root = ensure_for(&app_data_dir, true).expect("root");
        // A file blocks the runtime agent folder.
        fs::write(root.join("claude"), "blocker").expect("blocker");

        let migration = migrate(&app_data_dir.join("bin"), &root);
        fs::remove_file(root.join("claude")).expect("blocker should remove");
        assert_eq!(migration.errors.len(), 1, "{:?}", migration.errors);
        assert!(migration.errors[0].contains("claude"));
        // The old CLI stays as it is, and the other agent moved.
        assert!(app_data_dir.join("bin/claude/2.1.332/claude").is_file());
        assert!(app_data_dir.join("bin/claude/current.json").is_file());
        assert!(root.join("codex/0.172.0/bin/codex").is_file());

        // The next start completes the move.
        let migration = migrate(&app_data_dir.join("bin"), &root);
        assert_eq!(migration.errors, Vec::<String>::new());
        assert!(root.join("claude/2.1.332/claude").is_file());
        assert!(!app_data_dir.join("bin").exists());
    }

    #[cfg(unix)]
    #[test]
    fn other_files_in_the_old_bin_folder_stay() {
        let scratch = Scratch::new("headroom");
        let app_data_dir = scratch.app_data_dir();
        write_legacy_install(&app_data_dir);
        write_cli(&app_data_dir.join("bin/headroom"), "headroom");
        let root = ensure_for(&app_data_dir, true).expect("root");

        let migration = migrate(&app_data_dir.join("bin"), &root);
        assert_eq!(migration.errors, Vec::<String>::new());
        assert!(app_data_dir.join("bin/headroom").is_file());
        assert!(!app_data_dir.join("bin/claude").exists());
        assert!(!app_data_dir.join("bin/codex").exists());
    }
}
