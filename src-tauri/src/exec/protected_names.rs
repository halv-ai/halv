//! Finds a protected directory by another name of the same directory.
//!
//! The write rules refuse the top-level `.git`, `.codex`, `.halv`, and
//! `.agents` directories of each write root. The checks in `mod.rs` compare
//! the bytes of the path. A file system can open the same directory by other
//! names:
//! - another case of the name, on a file system without case (APFS and NTFS
//!   by default). This also applies when the directory does not exist yet,
//!   because the first write creates the directory with the name of the
//!   write, and later reads open it by the usual name.
//! - another path to the root, for example the `/System/Volumes/Data`
//!   firmlink on macOS, a bind mount on Linux, or an administrative share on
//!   Windows.
//!
//! These checks only add refusals. They never make a path writable, and they
//! never put a path inside a root.

use std::path::{Component, Path, PathBuf};

use super::PROTECTED_ROOT_NAMES;

/// True when `path` is under a protected directory of one of `roots` by a
/// name that the byte comparison does not find. `path` must be absolute and
/// lexically normalized.
pub(super) fn path_is_protected_by_other_name(path: &Path, roots: &[PathBuf]) -> bool {
    if roots
        .iter()
        .any(|root| first_name_below_is_protected(path, root))
    {
        return true;
    }

    // Compare existing directories by file identity. An ancestor of the path
    // can be a root or a protected directory under another path.
    let mut root_ids = Vec::new();
    let mut protected_ids = Vec::new();
    for root in roots {
        if let Some(id) = file_identity(root) {
            root_ids.push(id);
        }
        for name in PROTECTED_ROOT_NAMES {
            if let Some(id) = file_identity(&root.join(name)) {
                protected_ids.push(id);
            }
        }
    }
    if root_ids.is_empty() && protected_ids.is_empty() {
        return false;
    }
    path.ancestors().any(|ancestor| {
        let Some(id) = file_identity(ancestor) else {
            return false;
        };
        protected_ids.contains(&id)
            || (root_ids.contains(&id) && first_name_below_is_protected(path, ancestor))
    })
}

/// True when the first name of `path` below `root` is a protected name in
/// any form that the file system treats as the same name.
fn first_name_below_is_protected(path: &Path, root: &Path) -> bool {
    match path
        .strip_prefix(root)
        .ok()
        .and_then(|rest| rest.components().next())
    {
        Some(Component::Normal(name)) => protected_name_matches(name, cfg!(windows)),
        _ => false,
    }
}

/// True when the file system can open `name` as a protected directory.
/// `windows_names` adds the name rules of Windows: it removes dots and spaces
/// at the end of a name, and `.git:stream` and `.git::$INDEX_ALLOCATION` open
/// `.git`.
fn protected_name_matches(name: &std::ffi::OsStr, windows_names: bool) -> bool {
    let name = name.to_string_lossy();
    let mut name: &str = &name;
    if windows_names {
        if let Some((base, _)) = name.split_once(':') {
            name = base;
        }
        name = name.trim_end_matches(['.', ' ']);
    }
    let folded = name.chars().map(fold_letter).collect::<String>();
    PROTECTED_ROOT_NAMES.contains(&folded.as_str())
}

/// Maps a letter to the ASCII lowercase letter that a file system without
/// case can treat as the same letter. Besides the ASCII letters, these are
/// the letters with a simple Unicode case mapping to an ASCII letter. APFS
/// opens `.agentſ` as `.agents`. Other letters stay the same, so they do not
/// match a protected name.
fn fold_letter(letter: char) -> char {
    match letter {
        // Latin capital letter I with dot above, Latin small letter dotless i.
        '\u{0130}' | '\u{0131}' => 'i',
        // Latin small letter long s.
        '\u{017F}' => 's',
        // Kelvin sign.
        '\u{212A}' => 'k',
        _ => letter.to_ascii_lowercase(),
    }
}

/// The device and file number of an existing file. Two paths with the same
/// identity open the same file.
#[cfg(unix)]
pub(super) fn file_identity(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.dev(), metadata.ino()))
}

/// The volume serial number and file index of an existing file. Two paths
/// with the same identity open the same file.
#[cfg(windows)]
pub(super) fn file_identity(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };
    // Access 0 reads only the attributes. FILE_FLAG_BACKUP_SEMANTICS lets
    // a directory open.
    let file = std::fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: the handle stays open while `file` lives, and `info` is a
    // valid pointer to a buffer of the correct type.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return None;
    }
    // SAFETY: the call returned success, so it filled `info`.
    let info = unsafe { info.assume_init() };
    Some((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

#[cfg(not(any(unix, windows)))]
pub(super) fn file_identity(_path: &Path) -> Option<(u64, u64)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{
        apply_patch, assess_patch_safety, ApprovalPolicy, PatchSafety, WorkspaceRoots,
    };
    use crate::storage::new_uuid_v4;
    use std::ffi::OsStr;

    const RESTRICTED_POLICIES: [ApprovalPolicy; 4] = [
        ApprovalPolicy::Ask,
        ApprovalPolicy::OnRequest,
        ApprovalPolicy::OnFailure,
        ApprovalPolicy::Never,
    ];

    /// A new project directory with a canonical path.
    fn project(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("halv-{label}-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("project should create");
        root.canonicalize().expect("project should canonicalize")
    }

    fn add_patch(path: &str) -> apply_patch::ParsedPatch {
        apply_patch::parse_patch(&format!(
            "*** Begin Patch\n*** Add File: {path}\n+text\n*** End Patch\n"
        ))
        .expect("patch should parse")
    }

    fn update_patch(path: &str) -> apply_patch::ParsedPatch {
        apply_patch::parse_patch(&format!(
            "*** Begin Patch\n*** Update File: {path}\n@@\n-old\n+new\n*** End Patch\n"
        ))
        .expect("patch should parse")
    }

    fn move_patch(from: &str, to: &str) -> apply_patch::ParsedPatch {
        apply_patch::parse_patch(&format!(
            "*** Begin Patch\n*** Update File: {from}\n*** Move to: {to}\n@@\n-old\n+new\n*** End Patch\n"
        ))
        .expect("patch should parse")
    }

    fn assert_denied_as_protected(
        patch: &apply_patch::ParsedPatch,
        cwd: &Path,
        roots: &WorkspaceRoots,
        label: &str,
    ) {
        for policy in RESTRICTED_POLICIES {
            match assess_patch_safety(patch, cwd, roots, policy) {
                PatchSafety::Denied(reason) if reason.contains("protected") => {}
                other => {
                    panic!("{label} under {policy:?} should be denied as protected: {other:?}")
                }
            }
        }
    }

    fn assert_safe_inside_root(
        patch: &apply_patch::ParsedPatch,
        cwd: &Path,
        roots: &WorkspaceRoots,
        label: &str,
    ) {
        for policy in RESTRICTED_POLICIES {
            let expected = if matches!(policy, ApprovalPolicy::Ask) {
                PatchSafety::RequiresApproval(Vec::new())
            } else {
                PatchSafety::AutoApproved
            };
            assert_eq!(
                assess_patch_safety(patch, cwd, roots, policy),
                expected,
                "{label} under {policy:?}"
            );
        }
    }

    #[test]
    fn protected_name_matches_other_forms_of_the_same_name() {
        for name in [
            ".git",
            ".GIT",
            ".Git",
            ".gIT",
            ".codex",
            ".CODEX",
            ".Codex",
            ".halv",
            ".HALV",
            ".Halv",
            ".agents",
            ".AGENTS",
            ".Agents",
            // Letters with a simple Unicode case mapping to an ASCII letter.
            ".agent\u{017F}",
            ".AGENT\u{017F}",
            ".g\u{0131}t",
            ".G\u{0130}T",
        ] {
            assert!(
                protected_name_matches(OsStr::new(name), false),
                "{name:?} should match"
            );
            assert!(
                protected_name_matches(OsStr::new(name), true),
                "{name:?} should match with the Windows rules"
            );
        }

        // Windows removes dots and spaces at the end of a name and opens a
        // stream of the directory. Other systems keep these as other names.
        for name in [
            ".git.",
            ".git ",
            ".git. .",
            ".Codex.",
            ".git::$INDEX_ALLOCATION",
            ".agents:x",
        ] {
            assert!(
                protected_name_matches(OsStr::new(name), true),
                "{name:?} should match with the Windows rules"
            );
            assert!(
                !protected_name_matches(OsStr::new(name), false),
                "{name:?} should not match without the Windows rules"
            );
        }

        for name in [
            ".gitignore",
            ".github",
            ".gitmodules",
            ".git-blame-ignore-revs",
            "git",
            ".gi",
            ".gits",
            ".codex-notes",
            ".halvrc",
            ".agents.md",
            ".agent",
            "agents",
            ".",
            "..",
            "...",
            "",
            // Other letters stay other letters. APFS treats these as other
            // names (measured on macOS).
            ".gi\u{0307}t",
            ".\u{0261}it",
            ".\u{FF47}it",
            ".git\u{200C}",
        ] {
            for windows_names in [false, true] {
                assert!(
                    !protected_name_matches(OsStr::new(name), windows_names),
                    "{name:?} should not match (Windows rules: {windows_names})"
                );
            }
        }
    }

    #[test]
    fn patch_safety_denies_other_cases_of_absent_protected_directories() {
        let root = project("protected-case-absent");
        std::fs::write(root.join("notes.txt"), "old\n").expect("fixture should write");
        let roots = WorkspaceRoots::new(vec![root.clone()]);

        for path in [
            ".GIT/config",
            ".Git/HEAD",
            ".CODEX/config.toml",
            ".Codex/config.toml",
            ".HALV/prompts/review.md",
            ".Halv/config.json",
            ".AGENTS/AGENTS.md",
            ".Agents/skills/x/SKILL.md",
            ".agent\u{017F}/AGENTS.md",
        ] {
            assert_denied_as_protected(&add_patch(path), &root, &roots, &format!("Add {path}"));
            assert_denied_as_protected(
                &move_patch("notes.txt", path),
                &root,
                &roots,
                &format!("Move to {path}"),
            );
            let absolute = root.join(path);
            assert_denied_as_protected(
                &add_patch(&absolute.to_string_lossy()),
                &root,
                &roots,
                &format!("Add {}", absolute.display()),
            );

            let resolved = roots
                .resolve_write_path(&absolute)
                .expect("path should resolve");
            assert!(resolved.is_protected, "{path} should be protected");
            assert!(!resolved.is_writable, "{path} should not be writable");
            assert!(!roots.contains_writable_path(&absolute));
            assert!(roots.is_protected_path(&absolute));
            let error = roots
                .approved_patch_roots(&root, &[path.to_string()])
                .expect_err("an approval must not add a protected path");
            assert!(error.contains("protected"), "{error}");
        }

        // The fixture did not create a protected directory.
        for name in PROTECTED_ROOT_NAMES {
            assert!(!root.join(name).exists());
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn patch_safety_denies_other_cases_of_existing_protected_directories() {
        let root = project("protected-case-present");
        for name in PROTECTED_ROOT_NAMES {
            std::fs::create_dir_all(root.join(name)).expect("fixture should create");
            std::fs::write(root.join(name).join("config"), "old\n").expect("fixture should write");
        }
        let roots = WorkspaceRoots::new(vec![root.clone()]);

        for path in [
            ".GIT/config",
            ".Codex/config",
            ".HALV/config",
            ".Agents/config",
        ] {
            assert_denied_as_protected(
                &update_patch(path),
                &root,
                &roots,
                &format!("Update {path}"),
            );
            assert_denied_as_protected(&add_patch(&format!("{path}.new")), &root, &roots, path);
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn patch_safety_keeps_safe_names_inside_the_root() {
        let root = project("protected-case-safe");
        std::fs::create_dir_all(root.join(".git")).expect("fixture should create");
        let roots = WorkspaceRoots::new(vec![root.clone()]);

        let mut paths = vec![
            "src/main.rs",
            ".gitignore",
            ".github/workflows/ci.yml",
            ".gitmodules",
            ".codex-notes.md",
            ".agents.md",
            ".halvrc",
            "docs/GIT/notes.md",
        ];
        // APFS and ext4 keep these as other names (measured on macOS).
        // Windows removes the dot or the space at the end.
        if !cfg!(windows) {
            paths.extend([".git./notes.md", ".git /notes.md"]);
        }
        for path in paths {
            assert_safe_inside_root(&add_patch(path), &root, &roots, path);
            let resolved = roots
                .resolve_write_path(&root.join(path))
                .expect("path should resolve");
            assert!(resolved.is_writable && !resolved.is_protected, "{path}");
        }
        let _ = std::fs::remove_dir_all(root);
    }

    /// A path through a symbolic link is refused by `resolve_write_path`, but
    /// it lets the identity check run without a firmlink or a bind mount.
    #[cfg(unix)]
    #[test]
    fn identity_finds_protected_directories_through_another_path() {
        let base = project("protected-identity");
        let root = base.join("project");
        std::fs::create_dir_all(root.join(".git")).expect("fixture should create");
        std::os::unix::fs::symlink(&root, base.join("root-link")).expect("link should create");
        std::os::unix::fs::symlink(root.join(".git"), base.join("git-link"))
            .expect("link should create");
        let roots = vec![root.clone()];

        for path in [
            base.join("root-link/.git/config"),
            base.join("root-link/.git"),
            base.join("root-link/.Codex/config.toml"),
            base.join("root-link/.HALV/x"),
            base.join("git-link/hooks/pre-commit"),
        ] {
            assert!(
                path_is_protected_by_other_name(&path, &roots),
                "{} should be protected",
                path.display()
            );
        }
        for path in [
            base.join("root-link/src/main.rs"),
            base.join("root-link"),
            base.join("other/.git/config"),
            base.join(".git/config"),
            root.join("src/.git/config"),
        ] {
            assert!(
                !path_is_protected_by_other_name(&path, &roots),
                "{} should not be protected",
                path.display()
            );
        }
        let _ = std::fs::remove_dir_all(base);
    }

    /// macOS opens the data volume at `/` and at `/System/Volumes/Data`.
    #[cfg(target_os = "macos")]
    #[test]
    fn patch_safety_denies_protected_directories_through_the_data_volume() {
        let root = project("protected-data-volume");
        std::fs::create_dir_all(root.join(".git/hooks")).expect("fixture should create");
        std::fs::write(root.join(".git/config"), "old\n").expect("fixture should write");
        std::fs::write(root.join("notes.txt"), "old\n").expect("fixture should write");
        let roots = WorkspaceRoots::for_cwd(&root);
        let alias = Path::new("/System/Volumes/Data").join(root.strip_prefix("/").unwrap());
        if file_identity(&alias).is_none() || file_identity(&alias) != file_identity(&root) {
            println!(
                "DATA_VOLUME_PROOF skipped: {} is not the project",
                alias.display()
            );
            let _ = std::fs::remove_dir_all(root);
            return;
        }
        println!("DATA_VOLUME_PROOF ran: {}", alias.display());

        for path in [
            alias.join(".git/config"),
            alias.join(".git/hooks/pre-commit"),
            alias.join(".GIT/hooks/post-checkout"),
            alias.join(".Codex/config.toml"),
            alias.join(".agents/AGENTS.md"),
        ] {
            let text = path.to_string_lossy().to_string();
            assert_denied_as_protected(&add_patch(&text), &root, &roots, &text);
            assert_denied_as_protected(&move_patch("notes.txt", &text), &root, &roots, &text);
            let resolved = roots
                .resolve_write_path(&path)
                .expect("path should resolve");
            assert!(resolved.is_protected && !resolved.is_writable, "{text}");
            let error = roots
                .approved_patch_roots(&root, std::slice::from_ref(&text))
                .expect_err("an approval must not add a protected path");
            assert!(error.contains("protected"), "{error}");
        }
        let existing = alias.join(".git/config").to_string_lossy().to_string();
        assert_denied_as_protected(&update_patch(&existing), &root, &roots, &existing);

        // The other path to the root stays outside the roots: it still needs
        // an approval, and the approval adds only that file.
        let notes = alias.join("notes.txt");
        let text = notes.to_string_lossy().to_string();
        let resolved = roots
            .resolve_write_path(&notes)
            .expect("path should resolve");
        assert!(!resolved.is_protected && !resolved.is_writable);
        let patch = add_patch(&text);
        for policy in [
            ApprovalPolicy::Ask,
            ApprovalPolicy::OnRequest,
            ApprovalPolicy::OnFailure,
        ] {
            assert_eq!(
                assess_patch_safety(&patch, &root, &roots, policy),
                PatchSafety::RequiresApproval(vec![text.clone()]),
                "{policy:?}"
            );
        }
        assert!(matches!(
            assess_patch_safety(&patch, &root, &roots, ApprovalPolicy::Never),
            PatchSafety::Denied(reason) if reason.contains("policy is never")
        ));
        let approved = roots
            .approved_patch_roots(&root, std::slice::from_ref(&text))
            .expect("an outside path can be approved");
        assert!(
            approved
                .resolve_write_path(&notes)
                .expect("path should resolve")
                .is_writable
        );
        for path in [alias.join("other.txt"), alias.join(".git/config")] {
            assert!(
                !approved
                    .resolve_write_path(&path)
                    .expect("path should resolve")
                    .is_writable,
                "{} must stay not writable",
                path.display()
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }
}
