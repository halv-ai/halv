//! The folder below `<Claude config dir>/projects` that holds the
//! transcripts of a working directory.
//!
//! Claude Code 2.1.327 to 2.1.335 name the folder with this rule (function
//! `eU` in the CLI bundle, checked against folders that the CLI made):
//!
//! 1. Take the real path of the working directory (`realpath`, no links),
//!    in Unicode NFC.
//! 2. Replace each UTF-16 code unit that is not `A-Z`, `a-z`, or `0-9` with
//!    `-`. Thus a character outside the BMP, such as an emoji, gives `--`.
//! 3. If the result has more than 200 characters, keep the first 200, then
//!    add `-` and a hash of the path from step 1. The hash is the 32-bit
//!    Java string hash of the UTF-16 code units, as an absolute value in
//!    base 36.
//!
//! The name has only ASCII letters, digits, and `-`. Thus it cannot be `..`,
//! hold a separator, or start a drive or an absolute path, and the joined
//! path stays below `projects`.

use std::borrow::Cow;
use std::fs;
use std::path::{Path, PathBuf};

use icu_normalizer::ComposingNormalizerBorrowed;

/// The largest length of the replaced path in a folder name. Claude Code
/// cuts a longer name and adds a hash.
const FOLDER_NAME_LIMIT: usize = 200;

/// The folder of the transcripts of `cwd` below `projects_directory`.
pub(super) fn project_directory_in(projects_directory: &Path, cwd: &Path) -> PathBuf {
    projects_directory.join(folder_name(&cli_working_directory(cwd)))
}

/// The working directory as the Claude Code CLI reads it. The CLI starts in
/// `cwd` and reads the real path of its working directory, so a link in
/// `cwd` does not change the folder. A path that does not exist stays as it
/// is.
fn cli_working_directory(cwd: &Path) -> String {
    let real = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let text = real.to_string_lossy();
    if cfg!(windows) {
        without_verbatim_prefix(&text).into_owned()
    } else {
        text.into_owned()
    }
}

/// Removes the `\\?\` prefix that `fs::canonicalize` adds on Windows.
/// Node.js, which the CLI runs on, gives `C:\…` and `\\server\share\…`.
fn without_verbatim_prefix(path: &str) -> Cow<'_, str> {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return Cow::Owned(format!(r"\\{rest}"));
    }
    match path.strip_prefix(r"\\?\") {
        Some(rest) if is_drive_path(rest) => Cow::Borrowed(rest),
        _ => Cow::Borrowed(path),
    }
}

fn is_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// The name of the transcript folder of the working directory `cwd`. `cwd`
/// is the path that the CLI reads (see `cli_working_directory`).
pub(super) fn folder_name(cwd: &str) -> String {
    let cwd = ComposingNormalizerBorrowed::new_nfc().normalize(cwd);
    let mut name = String::with_capacity(cwd.len());
    for character in cwd.chars() {
        if character.is_ascii_alphanumeric() {
            name.push(character);
        } else {
            // The CLI replaces each UTF-16 code unit.
            for _ in 0..character.len_utf16() {
                name.push('-');
            }
        }
    }
    if name.is_empty() {
        // No working directory has an empty path. `-` keeps the folder below
        // `projects`, as the name of `/` does.
        name.push('-');
    }
    if name.len() <= FOLDER_NAME_LIMIT {
        return name;
    }
    // The name is ASCII, so the cut is on a character boundary.
    name.truncate(FOLDER_NAME_LIMIT);
    name.push('-');
    name.push_str(&base36(java_string_hash(&cwd).unsigned_abs()));
    name
}

/// `hash = hash * 31 + unit` over the UTF-16 code units, with 32-bit
/// wrapping, as `(hash << 5) - hash + unit | 0` in JavaScript.
fn java_string_hash(text: &str) -> i32 {
    text.encode_utf16().fold(0_i32, |hash, unit| {
        hash.wrapping_mul(31).wrapping_add(i32::from(unit))
    })
}

/// `value.toString(36)` in JavaScript.
fn base36(mut value: u32) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(DIGITS[(value % 36) as usize]);
        value /= 36;
        if value == 0 {
            break;
        }
    }
    digits.reverse();
    String::from_utf8(digits).expect("base 36 digits are ASCII")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The CLI made these folders on macOS with 2.1.332 and 2.1.335, below
    /// another parent folder. Each name is the name of the parent folder plus
    /// the suffix here. The long names come from the `eU` function of the
    /// 2.1.332 bundle, run in Node.js. That function gave the same names as
    /// the CLI for each folder of the run, the long one too.
    const W: &str = "/Users/me/work";
    const W_NAME: &str = "-Users-me-work";

    #[test]
    fn folder_names_match_the_claude_cli() {
        let cases = [
            ("proj_under", "-proj-under"),
            ("with space", "-with-space"),
            ("dash-name", "-dash-name"),
            ("at@sign", "-at-sign"),
            ("plus+sign", "-plus-sign"),
            ("paren(x)", "-paren-x-"),
            ("MixedCase", "-MixedCase"),
            ("acentua\u{e7}\u{e3}o", "-acentua--o"),
            // NFD: the CLI composes `a` and U+0303 into one character.
            ("acentuaca\u{303}o", "-acentuac-o"),
            ("\u{65e5}\u{672c}\u{8a9e}", "----"),
            ("rocket\u{1f680}", "-rocket--"),
            (".dotted.name", "--dotted-name"),
            ("t~h#c,c=c'", "-t-h-c-c-c-"),
        ];
        for (leaf, suffix) in cases {
            assert_eq!(
                folder_name(&format!("{W}/{leaf}")),
                format!("{W_NAME}{suffix}"),
                "folder of {leaf:?}"
            );
        }
    }

    #[test]
    fn a_long_folder_name_is_cut_and_gets_the_hash_of_the_cli() {
        let name = folder_name(&format!("{W}/very_long_folder_name_{}", "x".repeat(230)));
        let cut = format!(
            "{W_NAME}-very-long-folder-name-{}",
            "x".repeat(FOLDER_NAME_LIMIT - W_NAME.len() - 23)
        );
        assert_eq!(cut.len(), FOLDER_NAME_LIMIT);
        assert_eq!(name, format!("{cut}-mei3wa"));

        // 200 characters stay as they are. 201 characters get the hash.
        let exact = format!("/{}", "a".repeat(FOLDER_NAME_LIMIT - 1));
        assert_eq!(folder_name(&exact), format!("-{}", "a".repeat(199)));
        let over = format!("/{}", "a".repeat(FOLDER_NAME_LIMIT));
        assert_eq!(folder_name(&over), format!("-{}-b6ymvl", "a".repeat(199)));

        // The hash reads the NFC form of the path.
        let nfc = format!("/Users/me/{}", "\u{fc}".repeat(250));
        let nfd = format!("/Users/me/{}", "u\u{308}".repeat(250));
        let expected = format!("-Users-me-{}-ywta1r", "-".repeat(190));
        assert_eq!(folder_name(&nfc), expected);
        assert_eq!(folder_name(&nfd), expected);

        // A character outside the BMP is two UTF-16 code units.
        let emoji = format!("/Users/me/{}", "\u{1f680}".repeat(120));
        assert_eq!(
            folder_name(&emoji),
            format!("-Users-me-{}-7zqwaf", "-".repeat(190))
        );
    }

    #[test]
    fn the_hash_matches_javascript() {
        assert_eq!(java_string_hash(""), 0);
        assert_eq!(java_string_hash("a"), 97);
        // "polygenelubricants".hashCode() is i32::MIN in Java.
        assert_eq!(java_string_hash("polygenelubricants"), i32::MIN);
        // Math.abs(-2147483648).toString(36) in JavaScript.
        assert_eq!(base36(i32::MIN.unsigned_abs()), "zik0zk");
        assert_eq!(base36(0), "0");
        assert_eq!(base36(35), "z");
        assert_eq!(base36(36), "10");
        // UTF-16 code units: U+1F680 is 0xD83D 0xDE80.
        assert_eq!(
            java_string_hash("\u{1f680}"),
            0xd83d_i32.wrapping_mul(31).wrapping_add(0xde80)
        );
    }

    #[test]
    fn windows_paths_use_the_form_of_node() {
        // Not checked against the CLI on Windows. Node.js gives these forms.
        assert_eq!(folder_name(r"C:\Users\me\my_proj"), "C--Users-me-my-proj");
        assert_eq!(
            without_verbatim_prefix(r"\\?\C:\Users\me\my_proj"),
            r"C:\Users\me\my_proj"
        );
        assert_eq!(
            without_verbatim_prefix(r"\\?\UNC\server\share\proj"),
            r"\\server\share\proj"
        );
        assert_eq!(
            without_verbatim_prefix(r"\\?\Volume{x}\a"),
            r"\\?\Volume{x}\a"
        );
        assert_eq!(without_verbatim_prefix("/Users/me"), "/Users/me");
        assert_eq!(folder_name(r"\\server\share\proj"), "--server-share-proj");
    }

    #[test]
    fn a_folder_name_never_leaves_the_projects_folder() {
        let projects = Path::new("/config/projects");
        for cwd in [
            "..",
            "../..",
            "/",
            "",
            r"C:\",
            "C:",
            r"\\?\C:\x",
            "/a/../../etc",
            "a/./b",
        ] {
            let directory = project_directory_in(projects, Path::new(cwd));
            assert_eq!(directory.parent(), Some(projects), "cwd {cwd:?}");
            let name = directory.file_name().and_then(|name| name.to_str());
            assert!(
                name.is_some_and(|name| !name.is_empty()
                    && name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')),
                "cwd {cwd:?} gave {name:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_the_working_directory_gives_the_folder_of_the_real_path() {
        let root = std::env::temp_dir().join(format!(
            "halv-claude-projects-{}",
            crate::storage::new_uuid_v4()
        ));
        let real = root.join("real_proj");
        fs::create_dir_all(&real).unwrap();
        let link = root.join("link_proj");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let projects = Path::new("/config/projects");
        let expected = projects.join(folder_name(
            &fs::canonicalize(&real).unwrap().to_string_lossy(),
        ));
        assert_eq!(project_directory_in(projects, &real), expected);
        assert_eq!(project_directory_in(projects, &link), expected);
        let _ = fs::remove_dir_all(root);
    }
}
