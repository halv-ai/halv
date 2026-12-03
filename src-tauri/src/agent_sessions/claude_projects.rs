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
//!
//! On a resume, the CLI also reads a folder that has the same first 200
//! characters and another hash (function `lAe` of the 2.1.332 bundle). It
//! uses such a folder only when a transcript in it records a working
//! directory with the same name before the cut. See
//! `ProjectFolder::transcript_in_other_folder`.

use std::borrow::Cow;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

use icu_normalizer::ComposingNormalizerBorrowed;
use serde_json::Value;

/// The largest length of the replaced path in a folder name. Claude Code
/// cuts a longer name and adds a hash.
const FOLDER_NAME_LIMIT: usize = 200;

/// The CLI reads this number of bytes at the start and at the end of a
/// transcript to find its working directory.
const TRANSCRIPT_PEEK_BYTES: u64 = 64 * 1024;

/// The folder of the transcripts of `cwd` below `projects_directory`.
pub(super) fn project_directory_in(projects_directory: &Path, cwd: &Path) -> PathBuf {
    project_folder(cwd).directory_in(projects_directory)
}

/// The transcript folder of one working directory, as the CLI names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ProjectFolder {
    /// The folder name.
    name: String,
    /// The name before the cut and the hash.
    replaced: String,
    /// True when the real path of the working directory was read.
    resolved: bool,
}

/// The transcript folder of `cwd`. This reads the real path of `cwd` once.
pub(super) fn project_folder(cwd: &Path) -> ProjectFolder {
    let (path, resolved) = cli_working_directory(cwd);
    let path = nfc(&path);
    let replaced = replaced_name(&path);
    let name = cut_name(&replaced, &path);
    ProjectFolder {
        name,
        replaced,
        resolved,
    }
}

impl ProjectFolder {
    /// The folder name below `projects`.
    pub(super) fn name(&self) -> &str {
        &self.name
    }

    /// False when the real path of the working directory was not read, for
    /// example because the directory does not exist. Then the name comes
    /// from the path as it is.
    pub(super) fn resolved(&self) -> bool {
        self.resolved
    }

    pub(super) fn directory_in(&self, projects_directory: &Path) -> PathBuf {
        projects_directory.join(&self.name)
    }

    /// The file `file_name` in another folder below `projects_directory`
    /// that the CLI reads on a resume, if any.
    ///
    /// Only a name above 200 characters has such folders. The CLI uses a
    /// folder when:
    ///
    /// - its name starts with the first 200 characters of the name and `-`,
    ///   and is not the name itself;
    /// - it is a directory, not a link;
    /// - one of its `.jsonl` files records a working directory with the same
    ///   name before the cut.
    ///
    /// Thus an older CLI that put another hash after the cut can still
    /// resume its sessions. Halv also requires a name of only ASCII letters,
    /// digits, and `-`, as the CLI makes, and a regular file that is not
    /// empty, as the CLI reads.
    pub(super) fn transcript_in_other_folder(
        &self,
        projects_directory: &Path,
        file_name: &str,
    ) -> Option<PathBuf> {
        // `file_name` must not lead out of the folder.
        let mut components = Path::new(file_name).components();
        if self.replaced.len() <= FOLDER_NAME_LIMIT
            || !matches!(components.next(), Some(Component::Normal(_)))
            || components.next().is_some()
        {
            return None;
        }
        let prefix = format!("{}-", &self.replaced[..FOLDER_NAME_LIMIT]);
        fs::read_dir(projects_directory)
            .ok()?
            .flatten()
            .filter(|entry| {
                // `DirEntry::file_type` does not follow a link.
                entry.file_type().is_ok_and(|kind| kind.is_dir())
                    && entry.file_name().to_str().is_some_and(|name| {
                        name != self.name
                            && name.starts_with(&prefix)
                            && name
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                    })
            })
            .find_map(|entry| {
                let folder = entry.path();
                let file = folder.join(file_name);
                let metadata = fs::symlink_metadata(&file).ok()?;
                (metadata.is_file() && metadata.len() > 0 && self.owns(&folder, &file))
                    .then_some(file)
            })
    }

    /// True when a `.jsonl` file in `folder` records a working directory
    /// with the same name before the cut. `first` is read first.
    fn owns(&self, folder: &Path, first: &Path) -> bool {
        let records_this_cwd = |path: &Path| {
            recorded_cwd(path).is_some_and(|cwd| replaced_name(&nfc(&cwd)) == self.replaced)
        };
        if records_this_cwd(first) {
            return true;
        }
        let Ok(entries) = fs::read_dir(folder) else {
            return false;
        };
        entries.flatten().any(|entry| {
            let path = entry.path();
            path != first
                && entry.file_type().is_ok_and(|kind| kind.is_file())
                && path.extension().and_then(|value| value.to_str()) == Some("jsonl")
                && records_this_cwd(&path)
        })
    }
}

/// The working directory as the Claude Code CLI reads it, and true when the
/// real path was read. The CLI starts in `cwd` and reads the real path of
/// its working directory, so a link in `cwd` does not change the folder. A
/// path that does not exist stays as it is.
fn cli_working_directory(cwd: &Path) -> (String, bool) {
    let (real, resolved) = match fs::canonicalize(cwd) {
        Ok(real) => (real, true),
        Err(_) => (cwd.to_path_buf(), false),
    };
    let text = real.to_string_lossy();
    let text = if cfg!(windows) {
        without_verbatim_prefix(&text).into_owned()
    } else {
        text.into_owned()
    };
    (text, resolved)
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
#[cfg(test)]
pub(super) fn folder_name(cwd: &str) -> String {
    let cwd = nfc(cwd);
    cut_name(&replaced_name(&cwd), &cwd)
}

fn nfc(text: &str) -> Cow<'_, str> {
    ComposingNormalizerBorrowed::new_nfc().normalize(text)
}

/// Steps 1 and 2 of the rule for the NFC path `cwd`.
fn replaced_name(cwd: &str) -> String {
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
    name
}

/// Step 3 of the rule: `replaced` is the name of the NFC path `cwd` before
/// the cut.
fn cut_name(replaced: &str, cwd: &str) -> String {
    let mut name = replaced.to_string();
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
    name.push_str(&base36(java_string_hash(cwd).unsigned_abs()));
    name
}

/// The working directory that the transcript `path` records, as the CLI
/// reads it (functions `KSe`, `yZ`, and `zSe` of the 2.1.332 bundle): the
/// `relocatedCwd` of the last `relocated` record in the last 64 KiB, else
/// the first `cwd` in the first 64 KiB. The read does not follow a link.
fn recorded_cwd(path: &Path) -> Option<String> {
    let (mut file, size) = super::claude::open_transcript(path).ok()?;
    let head = read_up_to(&mut file, TRANSCRIPT_PEEK_BYTES).ok()?;
    if head.is_empty() {
        return None;
    }
    let head = String::from_utf8_lossy(&head).into_owned();
    let tail = if size > TRANSCRIPT_PEEK_BYTES {
        file.seek(SeekFrom::Start(size - TRANSCRIPT_PEEK_BYTES))
            .ok()?;
        String::from_utf8_lossy(&read_up_to(&mut file, TRANSCRIPT_PEEK_BYTES).ok()?).into_owned()
    } else {
        head.clone()
    };
    let relocated = tail
        .rsplit('\n')
        .filter(|line| {
            line.contains("\"relocatedCwd\":") && line.contains("\"type\":\"relocated\"")
        })
        .find_map(|line| {
            let value = serde_json::from_str::<Value>(line).ok()?;
            if value.get("type").and_then(Value::as_str) != Some("relocated") {
                return None;
            }
            value.get("relocatedCwd")?.as_str().map(str::to_string)
        });
    relocated.or_else(|| {
        head.split('\n')
            .filter(|line| line.contains("\"cwd\":"))
            .find_map(|line| {
                serde_json::from_str::<Value>(line)
                    .ok()?
                    .get("cwd")?
                    .as_str()
                    .map(str::to_string)
            })
    })
}

fn read_up_to(file: &mut File, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes)?;
    Ok(bytes)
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

    const ID: &str = "88888888-8888-4888-8888-888888888888";

    struct Projects(PathBuf);

    impl Projects {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "halv-claude-other-hash-{}",
                crate::storage::new_uuid_v4()
            ));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }

        /// Writes `<ID>.jsonl` with `lines` in the folder `name`.
        fn transcript(&self, name: &str, lines: &[Value]) -> PathBuf {
            let folder = self.0.join(name);
            fs::create_dir_all(&folder).unwrap();
            let file = folder.join(format!("{ID}.jsonl"));
            let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
            fs::write(&file, text).unwrap();
            file
        }
    }

    impl Drop for Projects {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn long_cwd() -> String {
        format!("{W}/very_long_project_name_{}", "x".repeat(230))
    }

    fn cwd_line(cwd: &str) -> Value {
        serde_json::json!({ "type": "user", "cwd": cwd })
    }

    /// The checks of the CLI 2.1.332 (`lAe`, `s7t`, `oe`). The cases with a
    /// note match a run of that CLI with a folder renamed by hand.
    #[test]
    fn a_long_path_finds_its_transcript_in_a_folder_with_another_hash() {
        let cwd = long_cwd();
        let folder = project_folder(Path::new(&cwd));
        assert!(!folder.resolved());
        assert_eq!(folder.name(), folder_name(&cwd));
        let prefix = &folder.name()[..FOLDER_NAME_LIMIT];
        let other = format!("{prefix}-zzzzzz");
        let file = format!("{ID}.jsonl");

        // The CLI resumed the session in the renamed folder.
        let projects = Projects::new();
        let transcript = projects.transcript(&other, &[cwd_line(&cwd)]);
        assert_eq!(
            folder.transcript_in_other_folder(&projects.0, &file),
            Some(transcript)
        );

        // The CLI compares the names before the cut, so `-` for `_` is the
        // same directory for it.
        let projects = Projects::new();
        let transcript = projects.transcript(&other, &[cwd_line(&cwd.replace('_', "-"))]);
        assert_eq!(
            folder.transcript_in_other_folder(&projects.0, &file),
            Some(transcript)
        );

        // "No conversation found": the transcript records another directory.
        let projects = Projects::new();
        projects.transcript(&other, &[cwd_line("/Users/me/other")]);
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);

        // Another transcript of the folder can record the directory.
        let projects = Projects::new();
        let transcript = projects.transcript(&other, &[serde_json::json!({ "type": "summary" })]);
        fs::write(
            projects.0.join(&other).join("other.jsonl"),
            format!("{}\n", cwd_line(&cwd)),
        )
        .unwrap();
        assert_eq!(
            folder.transcript_in_other_folder(&projects.0, &file),
            Some(transcript)
        );

        // The last `relocated` record wins over the first `cwd`.
        let relocated = |to: &str| serde_json::json!({ "type": "relocated", "relocatedCwd": to });
        let projects = Projects::new();
        let transcript = projects.transcript(
            &other,
            &[
                cwd_line("/Users/me/old"),
                relocated("/Users/me/x"),
                relocated(&cwd),
            ],
        );
        assert_eq!(
            folder.transcript_in_other_folder(&projects.0, &file),
            Some(transcript)
        );
        let projects = Projects::new();
        projects.transcript(&other, &[cwd_line(&cwd), relocated("/Users/me/new")]);
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);

        // The CLI reads only the first 64 KiB for `cwd`.
        let projects = Projects::new();
        let padding = serde_json::json!({ "type": "user", "text": "p".repeat(70 * 1024) });
        projects.transcript(&other, &[padding, cwd_line(&cwd)]);
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);
    }

    #[test]
    fn only_a_folder_that_the_cli_reads_counts() {
        let cwd = long_cwd();
        let folder = project_folder(Path::new(&cwd));
        let prefix = folder.name()[..FOLDER_NAME_LIMIT].to_string();
        let file = format!("{ID}.jsonl");
        let line = [cwd_line(&cwd)];

        // The folder of the hash itself is not another folder.
        let projects = Projects::new();
        projects.transcript(folder.name(), &line);
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);

        // The prefix needs the `-` after the 200 characters, and the name
        // has only the characters of a CLI folder.
        for name in [
            format!("{prefix}zzzzzz"),
            format!("{prefix}-zz_zz"),
            format!("{prefix}-zz.zz"),
            format!("{}-zzzzzz", &prefix[..199]),
        ] {
            let projects = Projects::new();
            projects.transcript(&name, &line);
            assert_eq!(
                folder.transcript_in_other_folder(&projects.0, &file),
                None,
                "folder {name}"
            );
        }

        // An empty transcript does not count, as for the CLI.
        let projects = Projects::new();
        let transcript = projects.transcript(&format!("{prefix}-zzzzzz"), &line);
        fs::write(&transcript, "").unwrap();
        fs::write(
            transcript.with_file_name("other.jsonl"),
            format!("{}\n", cwd_line(&cwd)),
        )
        .unwrap();
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);

        // A file name must stay in the folder.
        let projects = Projects::new();
        projects.transcript(&format!("{prefix}-zzzzzz"), &line);
        for name in ["../x.jsonl", "", ".", "..", "/etc/passwd", "a/b.jsonl"] {
            assert_eq!(
                folder.transcript_in_other_folder(&projects.0, name),
                None,
                "file {name:?}"
            );
        }

        // A path of 200 characters or less has no other folder.
        let short = format!("/{}", "a".repeat(FOLDER_NAME_LIMIT - 1));
        let short_folder = project_folder(Path::new(&short));
        assert_eq!(short_folder.name().len(), FOLDER_NAME_LIMIT);
        let projects = Projects::new();
        projects.transcript(
            &format!("{}-zzzzzz", short_folder.name()),
            &[cwd_line(&short)],
        );
        assert_eq!(
            short_folder.transcript_in_other_folder(&projects.0, &file),
            None
        );
    }

    /// The guards of #85: no link is followed, and nothing outside
    /// `projects` is read.
    #[cfg(unix)]
    #[test]
    fn a_folder_with_another_hash_never_follows_a_link() {
        use std::os::unix::fs::symlink;

        let cwd = long_cwd();
        let folder = project_folder(Path::new(&cwd));
        let other = format!("{}-zzzzzz", &folder.name()[..FOLDER_NAME_LIMIT]);
        let file = format!("{ID}.jsonl");
        let outside = Projects::new();
        let real = outside.transcript("real", &[cwd_line(&cwd)]);

        // A link in the place of the folder.
        let projects = Projects::new();
        symlink(real.parent().unwrap(), projects.0.join(&other)).unwrap();
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);

        // A link in the place of the transcript.
        let projects = Projects::new();
        fs::create_dir_all(projects.0.join(&other)).unwrap();
        symlink(&real, projects.0.join(&other).join(&file)).unwrap();
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);

        // A link to a transcript that records the directory does not make
        // the folder one of the directory.
        let projects = Projects::new();
        projects.transcript(&other, &[cwd_line("/Users/me/other")]);
        symlink(&real, projects.0.join(&other).join("link.jsonl")).unwrap();
        assert_eq!(folder.transcript_in_other_folder(&projects.0, &file), None);
    }
}
