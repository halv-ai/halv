//! Claude Code and Codex sessions of a project that started outside Halv
//! (#834).
//!
//! The list reads the CLI history folders and never writes to them. Each
//! file is read only as far as the session id, its working directory, its
//! start time, and its first prompt. A file that cannot be read, or that has
//! an unknown format, is left out and counted.

use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::{Instant, SystemTime},
};

/// The bytes of a Claude transcript read for its first prompt.
const CLAUDE_PEEK_BYTES: u64 = 256 * 1024;
/// The bytes of a Codex rollout read for its header and first prompt. The
/// header line carries the base instructions and can be long.
const CODEX_PEEK_BYTES: u64 = 1024 * 1024;
const CODEX_MAX_DIRECTORY_DEPTH: usize = 4;
const TITLE_CHARACTERS: usize = 80;

/// The work that makes the list slow. Tests count it, so the speed of the
/// list is checked without a clock that a busy machine slows down.
#[derive(Clone, Copy)]
enum ReadWork {
    FileOpened,
    LineParsed,
    PathResolved,
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ReadWorkCount {
    files_opened: usize,
    lines_parsed: usize,
    paths_resolved: usize,
}

#[cfg(test)]
thread_local! {
    static READ_WORK: std::cell::Cell<ReadWorkCount> =
        const {
            std::cell::Cell::new(ReadWorkCount {
                files_opened: 0,
                lines_parsed: 0,
                paths_resolved: 0,
            })
        };
}

/// Outside tests, the function does nothing.
fn count(work: ReadWork) {
    #[cfg(test)]
    READ_WORK.with(|count| {
        let mut current = count.get();
        match work {
            ReadWork::FileOpened => current.files_opened += 1,
            ReadWork::LineParsed => current.lines_parsed += 1,
            ReadWork::PathResolved => current.paths_resolved += 1,
        }
        count.set(current);
    });
    #[cfg(not(test))]
    let _ = work;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportAgent {
    Claude,
    Codex,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportableSession {
    pub agent_kind: ImportAgent,
    /// The CLI session id that `claude --resume` or `codex resume` takes.
    pub cli_session_id: String,
    pub cwd: String,
    /// RFC 3339, when the history records it.
    pub started_at: Option<String>,
    /// RFC 3339 modification time of the history file.
    pub updated_at: String,
    /// The first prompt, on one line and cut to 80 characters. None when
    /// the session has no prompt that a person typed.
    pub title: Option<String>,
    /// "system" when the session lives in the CLI's own folder and the
    /// active Halv account uses another one. The resume then runs with the
    /// CLI's own folder, so it finds the history.
    pub account_id: Option<String>,
    /// The Halv conversation that already runs this CLI session.
    pub open_conversation_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportableSessionList {
    pub sessions: Vec<ImportableSession>,
    /// History files that could not be read or have an unknown format.
    pub skipped: u32,
    pub elapsed_ms: u64,
}

/// One CLI history folder and the account that reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HistoryRoot {
    pub path: PathBuf,
    pub account_id: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct HistoryRoots {
    /// `projects` folders of Claude Code.
    pub claude: Vec<HistoryRoot>,
    /// `sessions` folders of Codex.
    pub codex: Vec<HistoryRoot>,
}

/// The history folders of the active account first, then the CLI's own
/// folders when they differ.
pub(crate) fn history_roots() -> HistoryRoots {
    let claude_active = crate::wallet::claude_config_dir().map(|dir| dir.join("projects"));
    let claude_system = super::claude::transcript_projects_directory();
    let codex_active = crate::wallet::codex_home().map(|home| home.join("sessions"));
    let codex_system = super::codex::sessions_root();
    HistoryRoots {
        claude: roots_for(claude_active, claude_system),
        codex: roots_for(codex_active, codex_system),
    }
}

fn roots_for(active: Option<PathBuf>, system: Option<PathBuf>) -> Vec<HistoryRoot> {
    let mut roots = Vec::new();
    if let Some(path) = active.clone() {
        roots.push(HistoryRoot {
            path,
            account_id: None,
        });
    }
    if let Some(path) = system {
        let same = active
            .as_deref()
            .is_some_and(|active| same_directory(active, &path));
        if !same {
            roots.push(HistoryRoot {
                path,
                account_id: Some("system".to_string()),
            });
        }
    }
    roots
}

fn same_directory(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

/// Lists the sessions of `cwd`, newest first. `open_sessions` maps the CLI
/// session ids that Halv already runs to their conversation.
pub(crate) fn list_sessions(
    roots: &HistoryRoots,
    cwd: &Path,
    open_sessions: &HashMap<String, Option<String>>,
) -> ImportableSessionList {
    let started = Instant::now();
    let mut list = ImportableSessionList::default();
    let mut seen = HashSet::new();
    let mut project = ProjectDirectory::new(cwd);
    for root in &roots.claude {
        collect_claude(root, &mut project, &mut seen, &mut list);
    }
    for root in &roots.codex {
        collect_codex(root, &mut project, &mut seen, &mut list);
    }
    for session in &mut list.sessions {
        session.open_conversation_id = open_sessions
            .get(&session.cli_session_id.to_ascii_lowercase())
            .cloned()
            .flatten();
    }
    list.sessions
        .sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    list.elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    list
}

/// The project folder, and whether a session recorded in another spelling of
/// a path ran in it. Claude Code names its history folder after the path
/// with every character other than a letter or a digit turned into `-`, so
/// `/x/my-app`, `/x/my_app` and `/x/my/app` share one folder. Each session
/// is kept only when its recorded `cwd` is the project itself, compared as
/// written and then as the real path (`/tmp` and `/private/tmp` on macOS).
struct ProjectDirectory<'a> {
    path: &'a Path,
    real: Option<PathBuf>,
    /// The real path of each recorded `cwd` already compared. Many sessions
    /// share one, so each is resolved once.
    matches: HashMap<String, bool>,
}

impl<'a> ProjectDirectory<'a> {
    fn new(path: &'a Path) -> Self {
        count(ReadWork::PathResolved);
        Self {
            path,
            real: fs::canonicalize(path).ok(),
            matches: HashMap::new(),
        }
    }

    fn contains_session_of(&mut self, recorded: &str) -> bool {
        if let Some(matches) = self.matches.get(recorded) {
            return *matches;
        }
        let matches = Path::new(recorded) == self.path
            || self.real.as_deref().is_some_and(|real| {
                count(ReadWork::PathResolved);
                fs::canonicalize(recorded).is_ok_and(|recorded| recorded == real)
            });
        self.matches.insert(recorded.to_string(), matches);
        matches
    }
}

fn collect_claude(
    root: &HistoryRoot,
    project: &mut ProjectDirectory<'_>,
    seen: &mut HashSet<(ImportAgent, String)>,
    list: &mut ImportableSessionList,
) {
    let folder = super::claude_projects::project_folder(project.path).directory_in(&root.path);
    let Ok(entries) = fs::read_dir(&folder) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            list.skipped += 1;
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let Some(id) = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .filter(|stem| super::codex::is_uuid(stem))
        else {
            list.skipped += 1;
            continue;
        };
        let Some(header) = read_claude(&path) else {
            list.skipped += 1;
            continue;
        };
        // A session of another folder that shares this history folder, or
        // one with no recorded folder, would resume in the wrong place.
        let Some(recorded) = header
            .cwd
            .as_deref()
            .filter(|recorded| project.contains_session_of(recorded))
        else {
            continue;
        };
        if !header.has_prompt || !seen.insert((ImportAgent::Claude, id.to_ascii_lowercase())) {
            continue;
        }
        list.sessions.push(ImportableSession {
            agent_kind: ImportAgent::Claude,
            cli_session_id: id.to_string(),
            cwd: recorded.to_string(),
            started_at: header.started_at,
            updated_at: modified_at(&metadata),
            title: header.title,
            account_id: root.account_id.clone(),
            open_conversation_id: None,
        });
    }
}

#[derive(Default)]
struct SessionHeader {
    cwd: Option<String>,
    started_at: Option<String>,
    title: Option<String>,
    has_prompt: bool,
}

/// The header of a Claude transcript. None when no line of the read part is
/// a JSON object.
fn read_claude(path: &Path) -> Option<SessionHeader> {
    let file = File::open(path).ok()?;
    count(ReadWork::FileOpened);
    let reader = BufReader::new(file.take(CLAUDE_PEEK_BYTES));
    let mut header = SessionHeader::default();
    let mut recognized = false;
    for line in reader.split(b'\n') {
        let Ok(line) = line else {
            break;
        };
        count(ReadWork::LineParsed);
        let Ok(value) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        if !value.is_object() {
            continue;
        }
        recognized = true;
        if header.cwd.is_none() {
            header.cwd = value.get("cwd").and_then(Value::as_str).map(str::to_string);
        }
        if header.started_at.is_none() {
            header.started_at = value
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        if value.get("type").and_then(Value::as_str) != Some("user")
            || value.get("isMeta").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let Some(message) = value.get("message") else {
            continue;
        };
        if let Some(text) = typed_text(message.get("content")) {
            header.has_prompt = true;
            header.title = Some(title_from(&text));
            break;
        }
    }
    recognized.then_some(header)
}

/// The first text a person typed in a message content: a string, or the
/// first `text`/`input_text` part. Text that the CLI adds (command output,
/// environment and instruction blocks) starts with `<` and is skipped.
fn typed_text(content: Option<&Value>) -> Option<String> {
    let candidate = |text: &str| {
        let text = text.trim();
        (!text.is_empty()
            && !text.starts_with('<')
            && !text.starts_with("# AGENTS.md instructions")
            && !text.starts_with("Caveat: The messages below"))
        .then(|| text.to_string())
    };
    match content? {
        Value::String(text) => candidate(text),
        Value::Array(parts) => parts.iter().find_map(|part| {
            let kind = part.get("type").and_then(Value::as_str)?;
            if kind != "text" && kind != "input_text" {
                return None;
            }
            candidate(part.get("text").and_then(Value::as_str)?)
        }),
        _ => None,
    }
}

fn title_from(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut characters = line.chars();
    let cut = characters
        .by_ref()
        .take(TITLE_CHARACTERS)
        .collect::<String>();
    if characters.next().is_some() {
        format!("{}…", cut.trim_end())
    } else {
        cut
    }
}

fn modified_at(metadata: &fs::Metadata) -> String {
    let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    chrono::DateTime::<chrono::Utc>::from(modified).to_rfc3339()
}

fn collect_codex(
    root: &HistoryRoot,
    project: &mut ProjectDirectory<'_>,
    seen: &mut HashSet<(ImportAgent, String)>,
    list: &mut ImportableSessionList,
) {
    let mut paths = Vec::new();
    collect_rollouts(&root.path, 0, &mut paths);
    let cwd_text = project.path.to_string_lossy().into_owned();
    for (path, metadata) in paths {
        let Some((created_at, id)) = super::codex::rollout_created_at_and_session_id(&path) else {
            list.skipped += 1;
            continue;
        };
        let header = match read_codex(&path, project) {
            CodexRollout::Unreadable => {
                list.skipped += 1;
                continue;
            }
            CodexRollout::OtherProject => continue,
            CodexRollout::Session(header) => header,
        };
        if !header.has_prompt || !seen.insert((ImportAgent::Codex, id.to_ascii_lowercase())) {
            continue;
        }
        let started_at = header.started_at.or_else(|| {
            created_at
                .and_local_timezone(chrono::Local)
                .single()
                .map(|local| local.to_rfc3339())
        });
        list.sessions.push(ImportableSession {
            agent_kind: ImportAgent::Codex,
            cli_session_id: id,
            cwd: cwd_text.clone(),
            started_at,
            updated_at: modified_at(&metadata),
            title: header.title,
            account_id: root.account_id.clone(),
            open_conversation_id: None,
        });
    }
}

fn collect_rollouts(directory: &Path, depth: usize, paths: &mut Vec<(PathBuf, fs::Metadata)>) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if metadata.is_dir() {
            if depth < CODEX_MAX_DIRECTORY_DEPTH {
                collect_rollouts(&path, depth + 1, paths);
            }
            continue;
        }
        let is_rollout = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rollout-") && name.ends_with(".jsonl"));
        if metadata.is_file() && is_rollout {
            paths.push((path, metadata));
        }
    }
}

enum CodexRollout {
    /// The first line is not a session header.
    Unreadable,
    /// The session ran in another folder. Only its header line was read.
    OtherProject,
    Session(SessionHeader),
}

/// The header of a Codex rollout: the `session_meta` line, then the first
/// prompt a person typed. Every session of every project lives in one tree,
/// so a rollout of another folder stops after its header line.
fn read_codex(path: &Path, project: &mut ProjectDirectory<'_>) -> CodexRollout {
    let Some((lines, header)) = read_codex_meta(path) else {
        return CodexRollout::Unreadable;
    };
    if !header
        .cwd
        .as_deref()
        .is_some_and(|recorded| project.contains_session_of(recorded))
    {
        return CodexRollout::OtherProject;
    }
    CodexRollout::Session(read_codex_prompt(lines, header))
}

type RolloutLines = std::io::Split<BufReader<std::io::Take<File>>>;

fn read_codex_meta(path: &Path) -> Option<(RolloutLines, SessionHeader)> {
    let file = File::open(path).ok()?;
    count(ReadWork::FileOpened);
    let mut lines = BufReader::new(file.take(CODEX_PEEK_BYTES)).split(b'\n');
    count(ReadWork::LineParsed);
    let first = serde_json::from_slice::<Value>(&lines.next()?.ok()?).ok()?;
    let payload = first.get("payload")?;
    let cwd = payload.get("cwd").and_then(Value::as_str)?;
    let header = SessionHeader {
        cwd: Some(cwd.to_string()),
        started_at: payload
            .get("timestamp")
            .or_else(|| first.get("timestamp"))
            .and_then(Value::as_str)
            .map(str::to_string),
        ..SessionHeader::default()
    };
    Some((lines, header))
}

fn read_codex_prompt(lines: RolloutLines, mut header: SessionHeader) -> SessionHeader {
    let mut fallback = None;
    for line in lines {
        let Ok(line) = line else {
            break;
        };
        count(ReadWork::LineParsed);
        let Ok(value) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let Some(payload) = value.get("payload") else {
            continue;
        };
        let line_type = value.get("type").and_then(Value::as_str);
        let payload_type = payload.get("type").and_then(Value::as_str);
        if line_type == Some("event_msg") && payload_type == Some("user_message") {
            if let Some(text) = typed_text(payload.get("message")) {
                header.title = Some(title_from(&text));
                header.has_prompt = true;
                return header;
            }
        }
        if fallback.is_none()
            && line_type == Some("response_item")
            && payload_type == Some("message")
            && payload.get("role").and_then(Value::as_str) == Some("user")
        {
            fallback = typed_text(payload.get("content"));
        }
    }
    if let Some(text) = fallback {
        header.title = Some(title_from(&text));
        header.has_prompt = true;
    }
    header
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "halv-session-import-{label}-{}-{:x}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn uuid(index: usize) -> String {
        format!("{index:08x}-0000-4000-8000-000000000000")
    }

    fn write(path: &Path, lines: &[String]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = File::create(path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
    }

    fn claude_lines(cwd: &Path, prompt: &str) -> Vec<String> {
        let cwd = cwd.to_string_lossy();
        vec![
            serde_json::json!({"type": "summary", "summary": "Earlier work"}).to_string(),
            serde_json::json!({
                "type": "user", "isMeta": true, "cwd": cwd,
                "timestamp": "2026-11-02T10:00:00.000Z",
                "message": {"role": "user", "content": "<local-command-caveat>x</local-command-caveat>"}
            })
            .to_string(),
            serde_json::json!({
                "type": "user", "cwd": cwd, "timestamp": "2026-11-02T10:00:01.000Z",
                "message": {"role": "user", "content": [{"type": "text", "text": prompt}]}
            })
            .to_string(),
            // The reply after the prompt is not read.
            serde_json::json!({
                "type": "assistant", "cwd": cwd,
                "message": {"role": "assistant", "content": [{"type": "text", "text": "Done."}]}
            })
            .to_string(),
        ]
    }

    fn codex_lines(cwd: &Path, prompt: &str) -> Vec<String> {
        vec![
            serde_json::json!({
                "timestamp": "2026-11-03T09:00:00.000Z", "type": "session_meta",
                "payload": {"id": "x", "timestamp": "2026-11-03T09:00:00.000Z", "cwd": cwd.to_string_lossy()}
            })
            .to_string(),
            serde_json::json!({
                "type": "response_item",
                "payload": {"type": "message", "role": "user", "content": [
                    {"type": "input_text", "text": "<environment_context>\n  <cwd>/x</cwd>\n</environment_context>"}
                ]}
            })
            .to_string(),
            serde_json::json!({
                "type": "event_msg",
                "payload": {"type": "user_message", "message": prompt}
            })
            .to_string(),
            serde_json::json!({
                "type": "event_msg",
                "payload": {"type": "agent_message", "message": "Done."}
            })
            .to_string(),
        ]
    }

    struct Fixture {
        _root: TestDirectory,
        roots: HistoryRoots,
        project: PathBuf,
        other_project: PathBuf,
    }

    impl Fixture {
        fn new(label: &str) -> Self {
            let root = TestDirectory::new(label);
            let project = root.0.join("work").join("halv");
            let other_project = root.0.join("work").join("other");
            fs::create_dir_all(&project).unwrap();
            fs::create_dir_all(&other_project).unwrap();
            let roots = HistoryRoots {
                claude: vec![HistoryRoot {
                    path: root.0.join("claude").join("projects"),
                    account_id: None,
                }],
                codex: vec![HistoryRoot {
                    path: root.0.join("codex").join("sessions"),
                    account_id: None,
                }],
            };
            Self {
                _root: root,
                roots,
                project,
                other_project,
            }
        }

        fn claude_folder(&self, cwd: &Path) -> PathBuf {
            super::super::claude_projects::project_folder(cwd)
                .directory_in(&self.roots.claude[0].path)
        }

        fn add_claude(&self, cwd: &Path, id: &str, prompt: &str) {
            write(
                &self.claude_folder(cwd).join(format!("{id}.jsonl")),
                &claude_lines(cwd, prompt),
            );
        }

        fn add_codex(&self, cwd: &Path, id: &str, prompt: &str) {
            write(
                &self.roots.codex[0]
                    .path
                    .join("2026/11/03")
                    .join(format!("rollout-2026-11-03T09-00-00-{id}.jsonl")),
                &codex_lines(cwd, prompt),
            );
        }
    }

    #[test]
    fn lists_the_claude_and_codex_sessions_of_the_project_only() {
        let fixture = Fixture::new("project");
        fixture.add_claude(&fixture.project, &uuid(1), "Fix the  flaky\nlogin test");
        fixture.add_claude(&fixture.other_project, &uuid(2), "Other project");
        fixture.add_codex(&fixture.project, &uuid(3), "Speed up the build");
        fixture.add_codex(&fixture.other_project, &uuid(4), "Other project");

        let list = list_sessions(&fixture.roots, &fixture.project, &HashMap::new());

        let mut found = list
            .sessions
            .iter()
            .map(|session| {
                (
                    session.agent_kind,
                    session.cli_session_id.clone(),
                    session.title.clone(),
                )
            })
            .collect::<Vec<_>>();
        found.sort_by(|left, right| left.1.cmp(&right.1));
        assert_eq!(
            found,
            vec![
                (
                    ImportAgent::Claude,
                    uuid(1),
                    Some("Fix the flaky login test".to_string())
                ),
                (
                    ImportAgent::Codex,
                    uuid(3),
                    Some("Speed up the build".to_string())
                ),
            ]
        );
        assert_eq!(list.skipped, 0);
        let claude = list
            .sessions
            .iter()
            .find(|session| session.agent_kind == ImportAgent::Claude)
            .unwrap();
        assert_eq!(
            claude.started_at.as_deref(),
            Some("2026-11-02T10:00:00.000Z")
        );
        assert_eq!(claude.cwd, fixture.project.to_string_lossy());
    }

    #[test]
    fn folders_that_share_a_claude_history_folder_list_only_their_own_sessions() {
        let fixture = Fixture::new("collision");
        let base = fixture._root.0.join("x");
        let dash = base.join("my-app");
        let underscore = base.join("my_app");
        let nested = base.join("my").join("app");
        for folder in [&dash, &underscore, &nested] {
            fs::create_dir_all(folder).unwrap();
        }
        // Claude Code writes the three into one history folder.
        assert_eq!(
            fixture.claude_folder(&dash),
            fixture.claude_folder(&underscore)
        );
        assert_eq!(fixture.claude_folder(&dash), fixture.claude_folder(&nested));
        fixture.add_claude(&dash, &uuid(1), "Dash");
        fixture.add_claude(&underscore, &uuid(2), "Underscore");
        fixture.add_claude(&nested, &uuid(3), "Nested");
        // A transcript with no recorded folder cannot be placed.
        write(
            &fixture
                .claude_folder(&dash)
                .join(format!("{}.jsonl", uuid(4))),
            &[serde_json::json!({
                "type": "user",
                "message": {"role": "user", "content": "No folder"}
            })
            .to_string()],
        );

        for (folder, id) in [(&dash, uuid(1)), (&underscore, uuid(2)), (&nested, uuid(3))] {
            let list = list_sessions(&fixture.roots, folder, &HashMap::new());
            let found = list
                .sessions
                .iter()
                .map(|session| (session.cli_session_id.clone(), session.cwd.clone()))
                .collect::<Vec<_>>();
            assert_eq!(found, vec![(id, folder.to_string_lossy().into_owned())]);
            assert_eq!(list.skipped, 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_session_recorded_under_the_real_path_of_the_project_is_listed() {
        let fixture = Fixture::new("real-path");
        let link = fixture._root.0.join("link-to-halv");
        std::os::unix::fs::symlink(&fixture.project, &link).unwrap();
        // The CLI recorded the real path; Halv opened the project through
        // the link (`/tmp` and `/private/tmp` on macOS).
        fixture.add_codex(&fixture.project, &uuid(1), "Codex under the real path");
        fixture.add_codex(&fixture.other_project, &uuid(2), "Other project");
        write(
            &fixture
                .claude_folder(&link)
                .join(format!("{}.jsonl", uuid(3))),
            &claude_lines(&fixture.project, "Claude under the real path"),
        );

        let list = list_sessions(&fixture.roots, &link, &HashMap::new());

        let mut found = list
            .sessions
            .iter()
            .map(|session| session.cli_session_id.clone())
            .collect::<Vec<_>>();
        found.sort();
        assert_eq!(found, vec![uuid(1), uuid(3)]);
    }

    #[test]
    fn a_codex_rollout_belongs_to_the_folder_in_its_header() {
        let fixture = Fixture::new("codex-header");
        let path = fixture._root.0.join("rollout.jsonl");
        let lines = codex_lines(&fixture.other_project, "Elsewhere");
        write(&path, &lines);

        let mut project = ProjectDirectory::new(&fixture.project);
        assert!(matches!(
            read_codex(&path, &mut project),
            CodexRollout::OtherProject
        ));
        let mut other = ProjectDirectory::new(&fixture.other_project);
        let CodexRollout::Session(header) = read_codex(&path, &mut other) else {
            panic!("the rollout of its own folder is read");
        };
        assert_eq!(header.title.as_deref(), Some("Elsewhere"));
    }

    #[test]
    fn marks_sessions_halv_already_runs() {
        let fixture = Fixture::new("open");
        fixture.add_claude(&fixture.project, &uuid(1), "Open in Halv");
        fixture.add_codex(&fixture.project, &uuid(2), "Not in Halv");
        let open = HashMap::from([(uuid(1), Some("conversation-1".to_string()))]);

        let list = list_sessions(&fixture.roots, &fixture.project, &open);

        let by_id = |id: String| {
            list.sessions
                .iter()
                .find(|session| session.cli_session_id == id)
                .unwrap()
                .open_conversation_id
                .clone()
        };
        assert_eq!(by_id(uuid(1)), Some("conversation-1".to_string()));
        assert_eq!(by_id(uuid(2)), None);
    }

    #[test]
    fn skips_and_counts_unreadable_or_unknown_files() {
        let fixture = Fixture::new("invalid");
        fixture.add_claude(&fixture.project, &uuid(1), "Good session");
        let claude = fixture.claude_folder(&fixture.project);
        fs::write(
            claude.join(format!("{}.jsonl", uuid(2))),
            b"not json\n\xff\xfe",
        )
        .unwrap();
        fs::write(claude.join("notes.jsonl"), b"{}\n").unwrap();
        fs::write(claude.join("readme.txt"), b"ignored").unwrap();
        // A transcript with no typed prompt has nothing to resume.
        write(
            &claude.join(format!("{}.jsonl", uuid(3))),
            &[serde_json::json!({"type": "summary", "summary": "x"}).to_string()],
        );
        let codex = fixture.roots.codex[0].path.join("2026/11/03");
        fs::create_dir_all(&codex).unwrap();
        fs::write(
            codex.join(format!("rollout-2026-11-03T09-00-00-{}.jsonl", uuid(4))),
            b"garbage\n",
        )
        .unwrap();
        fs::write(codex.join("rollout-not-a-session.jsonl"), b"{}\n").unwrap();

        let list = list_sessions(&fixture.roots, &fixture.project, &HashMap::new());

        assert_eq!(list.sessions.len(), 1);
        assert_eq!(list.sessions[0].cli_session_id, uuid(1));
        assert_eq!(list.skipped, 4);
    }

    #[test]
    fn a_missing_history_folder_lists_nothing() {
        let fixture = Fixture::new("missing");
        let list = list_sessions(&fixture.roots, &fixture.project, &HashMap::new());
        assert_eq!(
            list,
            ImportableSessionList {
                elapsed_ms: list.elapsed_ms,
                ..Default::default()
            }
        );
    }

    #[test]
    fn the_system_folder_is_listed_once_and_named() {
        let fixture = Fixture::new("roots");
        let active = fixture.roots.claude[0].path.clone();
        let system = fixture._root.0.join("system-claude").join("projects");
        assert_eq!(
            roots_for(Some(active.clone()), Some(active.clone())).len(),
            1
        );
        let roots = roots_for(Some(active.clone()), Some(system.clone()));
        assert_eq!(
            roots,
            vec![
                HistoryRoot {
                    path: active,
                    account_id: None
                },
                HistoryRoot {
                    path: system.clone(),
                    account_id: Some("system".to_string())
                },
            ]
        );

        let mut two = fixture.roots.clone();
        two.claude = roots;
        let id = uuid(9);
        write(
            &super::super::claude_projects::project_folder(&fixture.project)
                .directory_in(&system)
                .join(format!("{id}.jsonl")),
            &claude_lines(&fixture.project, "From the CLI folder"),
        );
        let list = list_sessions(&two, &fixture.project, &HashMap::new());
        assert_eq!(list.sessions.len(), 1);
        assert_eq!(list.sessions[0].account_id.as_deref(), Some("system"));
    }

    #[test]
    fn a_long_prompt_is_cut_on_a_character_boundary() {
        let title = title_from(&"é".repeat(120));
        assert_eq!(title.chars().count(), TITLE_CHARACTERS + 1);
        assert!(title.ends_with('…'));
        assert_eq!(title_from("short"), "short");
    }

    /// 250 Claude and 250 Codex sessions of the project, and 250 Codex
    /// rollouts of another project in the same tree.
    fn fixture_with_500_sessions() -> Fixture {
        let fixture = Fixture::new("perf");
        for index in 0..250 {
            fixture.add_claude(
                &fixture.project,
                &uuid(index),
                &format!("Claude task {index}"),
            );
            fixture.add_codex(
                &fixture.project,
                &uuid(1000 + index),
                &format!("Codex task {index}"),
            );
        }
        // Rollouts of other projects are read too, to find their cwd.
        for index in 0..250 {
            fixture.add_codex(&fixture.other_project, &uuid(2000 + index), "Elsewhere");
        }
        fixture
    }

    /// The list of #200 must stay fast with 500 sessions. A clock limit
    /// failed on busy CI runners, so the test counts the work instead: each
    /// file is opened once, read only up to its first prompt (a rollout of
    /// another project only up to its header line), and each recorded folder
    /// is resolved once. Reading whole transcripts, or resolving the folder
    /// of every session, changes these numbers.
    #[test]
    fn lists_500_sessions_reading_each_file_once_up_to_its_first_prompt() {
        let fixture = fixture_with_500_sessions();
        READ_WORK.with(|work| work.set(ReadWorkCount::default()));

        let list = list_sessions(&fixture.roots, &fixture.project, &HashMap::new());

        assert_eq!(list.sessions.len(), 500);
        assert_eq!(list.skipped, 0);
        let mut titles = list
            .sessions
            .iter()
            .filter_map(|session| session.title.clone())
            .collect::<Vec<_>>();
        titles.sort();
        titles.dedup();
        assert_eq!(titles.len(), 500);
        assert_eq!(
            READ_WORK.with(std::cell::Cell::get),
            ReadWorkCount {
                // 250 transcripts, 250 rollouts of the project, 250 of another.
                files_opened: 750,
                // 3 lines up to the prompt in each file of the project, and
                // the header line of each rollout of the other project.
                lines_parsed: 250 * 3 + 250 * 3 + 250,
                // The project, then the other project's folder once.
                paths_resolved: 2,
            }
        );
    }

    /// Wall-clock check of the same list, run by hand on a quiet machine:
    /// `cargo test --release --lib session_import -- --ignored`.
    #[test]
    #[ignore = "wall-clock benchmark; CI runners are too noisy for a time limit"]
    fn lists_500_sessions_in_under_500_ms() {
        let fixture = fixture_with_500_sessions();

        let started = Instant::now();
        let list = list_sessions(&fixture.roots, &fixture.project, &HashMap::new());
        let elapsed = started.elapsed();

        assert_eq!(list.sessions.len(), 500);
        eprintln!("listed 500 sessions (750 files) in {elapsed:?}");
        assert!(
            elapsed.as_millis() < 500,
            "listing 500 sessions took {elapsed:?}"
        );
    }
}
