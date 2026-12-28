use super::{
    adapter::{
        AdapterProcess, AdapterState, AgentAdapter, AgentProbe, CanonicalMode,
        InteractiveLaunchContext, InteractiveTranscript, InteractiveTranscriptDiscovery,
        InteractiveTranscriptQuery, LaunchContext, ParsedTurn, PermissionFlags, TurnKind,
    },
    cli_binary::{self, HostOs},
    file_fingerprint, AgentEvent, AgentKind, FileFingerprint, LaunchSpec, SessionLane, SharedCheck,
    TurnUsage,
};
use crate::host_env;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    env,
    ffi::OsString,
    fs,
    io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc},
    thread,
    time::{Duration, Instant, SystemTime},
};

#[cfg(test)]
use std::sync::{Mutex, OnceLock};

const GEMINI_BINARY_NAME: &str = "gemini";
const ANTIGRAVITY_BINARY_NAME: &str = "agy";
const GEMINI_JSONL_METADATA_MAX_BYTES: u64 = 64 * 1024;
const GEMINI_LEGACY_JSON_MAX_BYTES: u64 = 8 * 1024 * 1024;
const ANTIGRAVITY_DISCOVERY_LIMITATION: &str = "Antigravity only documents a latest-conversation ID per workspace. Its cache has no per-entry start time or transcript path, so Halv cannot prove which pane owns the ID.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GoogleCli {
    Gemini,
    Antigravity,
}

impl GoogleCli {
    fn agent_kind(self) -> AgentKind {
        match self {
            Self::Gemini => AgentKind::Gemini,
            Self::Antigravity => AgentKind::Antigravity,
        }
    }

    fn binary_name(self) -> &'static str {
        match self {
            Self::Gemini => GEMINI_BINARY_NAME,
            Self::Antigravity => ANTIGRAVITY_BINARY_NAME,
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Gemini => "Gemini CLI",
            Self::Antigravity => "Antigravity CLI",
        }
    }
}

pub(super) struct GoogleAdapter {
    cli: GoogleCli,
}

pub(super) static GEMINI_ADAPTER: GoogleAdapter = GoogleAdapter {
    cli: GoogleCli::Gemini,
};
pub(super) static ANTIGRAVITY_ADAPTER: GoogleAdapter = GoogleAdapter {
    cli: GoogleCli::Antigravity,
};

pub(super) struct GoogleAdapterState {
    cli: GoogleCli,
    parser: GoogleEventParser,
    launch_config: Option<GoogleLaunchConfig>,
}

struct GoogleLaunchConfig {
    cli: GoogleCli,
    binary: PathBuf,
    cwd: PathBuf,
    permission_mode: CanonicalMode,
    model: Option<String>,
    effort: Option<String>,
}

impl AgentAdapter for GoogleAdapter {
    fn kind(&self) -> AgentKind {
        self.cli.agent_kind()
    }

    fn probe(&self) -> AgentProbe {
        probe(self.cli)
    }

    fn binary(&self) -> Option<PathBuf> {
        find_binary(self.cli)
    }

    fn permission_flags(&self, mode: CanonicalMode) -> Result<PermissionFlags, String> {
        Ok(permission_flags(self.cli, mode))
    }

    fn login_launch_spec(&self) -> Result<LaunchSpec, String> {
        let program = find_binary(self.cli).ok_or_else(|| {
            format!(
                "{} was not found in PATH or a supported install location",
                self.cli.display_name()
            )
        })?;
        Ok(LaunchSpec {
            program,
            args: Vec::new(),
            env: Vec::new(),
            env_remove: Vec::new(),
        })
    }

    fn interactive_launch_spec(
        &self,
        ctx: &InteractiveLaunchContext<'_>,
    ) -> Result<LaunchSpec, String> {
        validate_lane(self.cli, ctx.lane)?;
        let program = find_binary(self.cli).ok_or_else(|| {
            format!(
                "{} was not found in PATH or a supported install location",
                self.cli.display_name()
            )
        })?;
        Ok(google_interactive_spec(
            self.cli,
            program,
            GooglePaneLaunch {
                permission_mode: ctx.permission_mode,
                resume_cli_session_id: ctx.resume_cli_session_id,
                model: ctx.model,
                session_id: ctx.project,
                agent_status: ctx.agent_status,
            },
            antigravity_accepts_settings,
        ))
    }

    fn start(
        &self,
        ctx: &LaunchContext<'_>,
        state: &mut AdapterState,
    ) -> Result<AdapterProcess, String> {
        let AdapterState::Google(state) = state else {
            return Err(format!(
                "{} received incompatible session state",
                self.cli.display_name()
            ));
        };
        validate_lane(self.cli, ctx.lane)?;
        let binary = find_binary(self.cli).ok_or_else(|| {
            format!(
                "{} was not found in PATH or a supported install location",
                self.cli.display_name()
            )
        })?;
        state.launch_config = Some(GoogleLaunchConfig {
            cli: self.cli,
            binary,
            cwd: ctx.cwd.to_path_buf(),
            permission_mode: ctx.permission_mode,
            model: trimmed_owned(ctx.model),
            effort: trimmed_owned(ctx.effort),
        });
        Ok(AdapterProcess::deferred())
    }

    fn new_state(
        &self,
        resumed: bool,
        _permission_mode: CanonicalMode,
        _started_at: std::time::Instant,
        _initializing: bool,
    ) -> AdapterState {
        AdapterState::Google(GoogleAdapterState {
            cli: self.cli,
            parser: GoogleEventParser::new(self.cli, resumed),
            launch_config: None,
        })
    }

    fn parse_line(&self, state: &mut AdapterState, line: &str) -> ParsedTurn {
        let AdapterState::Google(state) = state else {
            return ParsedTurn {
                events: vec![AgentEvent::ProtocolError {
                    message: format!(
                        "{} received incompatible parser state",
                        self.cli.display_name()
                    ),
                }],
                ..ParsedTurn::default()
            };
        };
        if state.cli != self.cli {
            return ParsedTurn {
                events: vec![AgentEvent::ProtocolError {
                    message: "Google CLI adapter state used the wrong provider".to_string(),
                }],
                ..ParsedTurn::default()
            };
        }
        ParsedTurn {
            events: state.parser.parse_line(line),
            ..ParsedTurn::default()
        }
    }

    fn encode_user_message(
        &self,
        _state: &mut AdapterState,
        _text: &str,
        turn: TurnKind<'_>,
    ) -> Result<Option<String>, String> {
        match turn {
            TurnKind::Start { .. } => Ok(None),
            TurnKind::Steer { .. } | TurnKind::Queued { .. } => Err(format!(
                "{} does not support steering an active turn",
                self.cli.display_name()
            )),
        }
    }

    fn start_turn(
        &self,
        state: &mut AdapterState,
        text: &str,
        resume_cli_session_id: Option<&str>,
    ) -> Result<AdapterProcess, String> {
        let AdapterState::Google(state) = state else {
            return Err(format!(
                "{} received incompatible session state",
                self.cli.display_name()
            ));
        };
        let config = state.launch_config.as_ref().ok_or_else(|| {
            format!(
                "the {} launch configuration is unavailable",
                self.cli.display_name()
            )
        })?;
        AdapterProcess::per_turn(
            config.spawn_turn(text, resume_cli_session_id)?,
            self.cli.display_name(),
        )
    }

    fn is_per_turn(&self) -> bool {
        true
    }

    fn assigned_interactive_session_id(&self, _resume_cli_session_id: Option<&str>) -> bool {
        false
    }

    fn accepts_initial_prompt(&self) -> bool {
        self.cli == GoogleCli::Gemini
    }

    fn initial_prompt_args(&self, prompt: &str) -> Vec<OsString> {
        match self.cli {
            GoogleCli::Gemini => vec!["--prompt-interactive".into(), prompt.into()],
            GoogleCli::Antigravity => Vec::new(),
        }
    }

    fn discover_interactive_transcripts(
        &self,
        query: InteractiveTranscriptQuery<'_>,
    ) -> Result<InteractiveTranscriptDiscovery, String> {
        match self.cli {
            GoogleCli::Gemini => Ok(InteractiveTranscriptDiscovery::Found(
                discover_gemini_transcripts(query),
            )),
            GoogleCli::Antigravity => Ok(InteractiveTranscriptDiscovery::Unsupported(
                ANTIGRAVITY_DISCOVERY_LIMITATION,
            )),
        }
    }
}

impl GoogleLaunchConfig {
    fn spawn_turn(
        &self,
        prompt: &str,
        resume_cli_session_id: Option<&str>,
    ) -> Result<Child, String> {
        let mut command = headless_command(
            self.cli,
            &self.binary,
            &self.cwd,
            self.permission_mode,
            prompt,
            resume_cli_session_id,
            self.model.as_deref(),
            self.effort.as_deref(),
        );
        command
            .spawn()
            .map_err(|error| format!("failed to start {}: {error}", self.cli.display_name()))
    }
}

fn trimmed_owned(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn validate_lane(cli: GoogleCli, lane: &SessionLane) -> Result<(), String> {
    if matches!(lane, SessionLane::Custom { env } if env.is_empty()) {
        return Ok(());
    }
    Err(format!(
        "the {} provider requires its built-in account lane",
        cli.display_name()
    ))
}

fn permission_flags(cli: GoogleCli, mode: CanonicalMode) -> PermissionFlags {
    let mut flags = PermissionFlags::empty();
    match (cli, mode) {
        (GoogleCli::Gemini, CanonicalMode::ReadOnly | CanonicalMode::Never) => {
            flags.args.extend(["--approval-mode".into(), "plan".into()]);
        }
        (GoogleCli::Gemini, CanonicalMode::SkipAll) => {
            flags.args.extend(["--approval-mode".into(), "yolo".into()]);
        }
        (GoogleCli::Gemini, CanonicalMode::OnFailure) => {
            flags
                .args
                .extend(["--approval-mode".into(), "auto_edit".into()]);
        }
        (GoogleCli::Antigravity, CanonicalMode::ReadOnly | CanonicalMode::Never) => {
            flags.args.push("--mode=plan".into());
        }
        (GoogleCli::Antigravity, CanonicalMode::SkipAll) => {
            flags.args.push("--dangerously-skip-permissions".into());
        }
        (GoogleCli::Antigravity, CanonicalMode::OnFailure) => {
            flags.args.push("--mode=accept-edits".into());
        }
        (_, CanonicalMode::Ask | CanonicalMode::OnRequest) => {}
    }
    flags
}

struct GooglePaneLaunch<'a> {
    permission_mode: CanonicalMode,
    resume_cli_session_id: Option<&'a str>,
    model: Option<&'a str>,
    session_id: &'a str,
    agent_status: bool,
}

fn google_interactive_spec(
    cli: GoogleCli,
    program: PathBuf,
    launch: GooglePaneLaunch<'_>,
    accepts_settings: impl FnOnce(&Path) -> bool,
) -> LaunchSpec {
    let wants_capture = cli == GoogleCli::Antigravity && launch.agent_status && cfg!(unix);
    let capture_conversation = wants_capture && accepts_settings(&program);
    let mut spec = interactive_launch_spec_with_program(
        cli,
        program,
        launch.permission_mode,
        launch.resume_cli_session_id,
        launch.model,
        None,
    );
    if capture_conversation {
        add_antigravity_conversation_capture(&mut spec, launch.session_id);
    }
    if wants_capture && !captures_antigravity_conversation(&spec) {
        eprintln!(
            "agy opens without --settings: its conversation id will not be saved, so the pane may not resume after Halv reopens"
        );
        spec.env
            .push((ANTIGRAVITY_UNCAPTURED_ENV.into(), "1".into()));
    }
    if cli == GoogleCli::Antigravity && launch.agent_status {
        add_antigravity_status_reports(&mut spec);
    }
    spec
}

const ANTIGRAVITY_STATUS_ENV: &str = "AGY_CLI_OSC7501";

/// agy reports its state with OSC 7501 only to a terminal that answers its
/// `ESC ] 7501 ; ?` probe. xterm.js does not answer it, so the pane turns the
/// reports on with the variable that agy reads in place of the answer.
fn add_antigravity_status_reports(spec: &mut LaunchSpec) {
    spec.env.push((ANTIGRAVITY_STATUS_ENV.into(), "on".into()));
}

fn interactive_launch_spec_with_program(
    cli: GoogleCli,
    program: PathBuf,
    permission_mode: CanonicalMode,
    resume_cli_session_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> LaunchSpec {
    let mut args = permission_flags(cli, permission_mode).args;
    add_resume_args(&mut args, cli, resume_cli_session_id);
    add_model_args(&mut args, cli, model, effort, || {
        antigravity_models(&program)
    });
    LaunchSpec {
        program,
        args,
        env: Vec::new(),
        env_remove: Vec::new(),
    }
}

#[allow(clippy::too_many_arguments)]
fn headless_command(
    cli: GoogleCli,
    binary: &Path,
    cwd: &Path,
    permission_mode: CanonicalMode,
    prompt: &str,
    resume_cli_session_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Command {
    let mut command = Command::new(binary);
    command.args(permission_flags(cli, permission_mode).args);
    let mut args = Vec::new();
    add_resume_args(&mut args, cli, resume_cli_session_id);
    add_model_args(&mut args, cli, model, effort, || antigravity_models(binary));
    command
        .args(args)
        .arg("--prompt")
        .arg(prompt)
        .arg("--output-format")
        .arg("stream-json")
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    command
}

const ANTIGRAVITY_STATE_ENV: &str = "HALV_AGY_STATE";
// Marks a Halv pane whose agy opens without the capture, so the launcher can
// tell the user that the conversation may not resume.
const ANTIGRAVITY_UNCAPTURED_ENV: &str = "HALV_AGY_UNCAPTURED";
const ANTIGRAVITY_STATE_MAX_BYTES: u64 = 64 * 1024;
// agy runs the title command with `sh -c` and pipes its state JSON, which
// holds the id of the conversation on screen, to it on each state change.
// The command prints nothing, so the pane keeps the title Halv gives it.
const ANTIGRAVITY_TITLE_COMMAND: &str =
    r#"cat > "$HALV_AGY_STATE.tmp" && mv -f "$HALV_AGY_STATE.tmp" "$HALV_AGY_STATE""#;

const ANTIGRAVITY_CONVERSATION_ID_MAX_LEN: usize = 128;

/// The file where the agy of pane `session_id` writes its state.
pub(super) fn antigravity_state_path(session_id: &str) -> PathBuf {
    antigravity_state_directory(env::var_os("XDG_RUNTIME_DIR"), env::temp_dir())
        .join(format!("{session_id}.json"))
}

// On Linux without TMPDIR the temp dir is the shared /tmp, so the folder name
// carries the user id and is checked before use.
fn antigravity_state_directory(runtime_dir: Option<OsString>, temp_dir: PathBuf) -> PathBuf {
    let base = runtime_dir
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or(temp_dir);
    base.join(antigravity_state_directory_name())
}

#[cfg(unix)]
fn antigravity_state_directory_name() -> String {
    // SAFETY: getuid has no preconditions and cannot fail.
    format!("halv-agy-{}", unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn antigravity_state_directory_name() -> String {
    "halv-agy".to_string()
}

/// Creates the state folder with mode 0700, or accepts it when it is a real
/// folder owned by this user. A symlink or a folder of another user is
/// refused, so Halv never changes the mode of, or writes into, a folder that
/// someone else placed there.
#[cfg(unix)]
fn ensure_antigravity_state_directory(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => {
            return Err(format!(
                "failed to create the agy state folder `{}`: {error}",
                path.display()
            ))
        }
    }
    let metadata = fs::symlink_metadata(path).map_err(|error| {
        format!(
            "failed to read the agy state folder `{}`: {error}",
            path.display()
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!(
            "the agy state folder `{}` is not a plain folder",
            path.display()
        ));
    }
    // SAFETY: getuid has no preconditions and cannot fail.
    if metadata.uid() != unsafe { libc::getuid() } {
        return Err(format!(
            "the agy state folder `{}` belongs to another user",
            path.display()
        ));
    }
    if metadata.mode() & 0o077 != 0 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|error| {
            format!(
                "failed to protect the agy state folder `{}`: {error}",
                path.display()
            )
        })?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn ensure_antigravity_state_directory(_path: &Path) -> Result<(), String> {
    Err("agy conversation capture is unix only".to_string())
}

/// Interactive agy has no flag that names a new conversation and its cache
/// keeps only the latest id per folder, so the pane reports its own id: a
/// title command, set with `--settings` for this session only, copies the
/// state that agy pipes to it into the pane's state file.
fn add_antigravity_conversation_capture(spec: &mut LaunchSpec, session_id: &str) {
    let path = antigravity_state_path(session_id);
    let Some(parent) = path.parent() else {
        return;
    };
    if let Err(error) = ensure_antigravity_state_directory(parent) {
        eprintln!("agy conversation capture is off: {error}");
        return;
    }
    // `enabled` is set too, in case agy merges this over a user's settings
    // that turn the title off.
    let settings = serde_json::json!({
        "title": {
            "enabled": true,
            "type": "command",
            "command": ANTIGRAVITY_TITLE_COMMAND,
        }
    });
    spec.args.push("--settings".into());
    spec.args.push(settings.to_string().into());
    spec.env
        .push((ANTIGRAVITY_STATE_ENV.into(), path.into_os_string()));
}

/// Whether this launch reports its conversation id through the state file.
pub(super) fn captures_antigravity_conversation(spec: &LaunchSpec) -> bool {
    spec.env
        .iter()
        .any(|(name, _)| name == ANTIGRAVITY_STATE_ENV)
}

/// Whether a Halv pane launch wanted the conversation capture but agy opens
/// without it, so the saved conversation may not come back on reopen.
pub(super) fn antigravity_launch_is_uncaptured(spec: &LaunchSpec) -> bool {
    spec.env
        .iter()
        .any(|(name, _)| name == ANTIGRAVITY_UNCAPTURED_ENV)
}

/// Any process in the pane can write the state file, and the id goes back to
/// agy as an argument, so only a plain id that cannot read as a flag passes.
pub(super) fn is_plain_antigravity_conversation_id(id: &str) -> bool {
    let mut characters = id.chars();
    id.len() <= ANTIGRAVITY_CONVERSATION_ID_MAX_LEN
        && characters
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        && characters
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

/// The conversation id in the state file of an agy pane. `None` before the
/// first conversation starts, when agy reports an empty id.
pub(super) fn read_antigravity_conversation_id(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(ANTIGRAVITY_STATE_MAX_BYTES)
        .read_to_string(&mut text)
        .ok()?;
    let state: Value = serde_json::from_str(&text).ok()?;
    let id = state.get("conversation_id")?.as_str()?;
    is_plain_antigravity_conversation_id(id).then(|| id.to_string())
}

/// Removes the state files that earlier runs of Halv left behind, such as
/// after a crash or a forced quit. On macOS a terminal can outlive the app in
/// the supervisor, and a second instance can run next to this one, so only a
/// file last written before `cutoff` goes (see `stale_antigravity_state_cutoff`).
#[cfg(unix)]
pub(super) fn remove_stale_antigravity_state(cutoff: SystemTime) {
    let directory = antigravity_state_directory(env::var_os("XDG_RUNTIME_DIR"), env::temp_dir());
    remove_stale_antigravity_state_in(&directory, cutoff);
}

/// The time before which a state file belongs to no live pane: the start of
/// the oldest running supervised terminal, or the start of the sweep when none
/// runs. A live pane writes its file after its terminal starts. `None` when a
/// start time cannot be read, so the sweep keeps every file.
#[cfg(any(unix, test))]
pub(super) fn stale_antigravity_state_cutoff(
    sweep_started: SystemTime,
    running_starts: &[String],
) -> Option<SystemTime> {
    let mut cutoff = sweep_started;
    for start in running_starts {
        cutoff = cutoff.min(parse_rfc3339_system_time(start)?);
    }
    Some(cutoff)
}

#[cfg(any(unix, test))]
fn remove_stale_antigravity_state_in(directory: &Path, cutoff: SystemTime) {
    // `symlink_metadata` keeps a symlinked folder from being followed.
    let is_plain_folder = fs::symlink_metadata(directory)
        .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        .unwrap_or(false);
    if !is_plain_folder {
        return;
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let is_file = entry.file_type().is_ok_and(|kind| kind.is_file());
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !is_file || !(name.ends_with(".json") || name.ends_with(".json.tmp")) {
            continue;
        }
        let is_stale = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|modified| modified < cutoff);
        if is_stale {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Removes the state file of an agy pane and its partial copy.
pub(super) fn remove_antigravity_state(path: &Path) {
    let _ = fs::remove_file(path);
    let mut partial = path.as_os_str().to_os_string();
    partial.push(".tmp");
    let _ = fs::remove_file(PathBuf::from(partial));
}

/// Whether an agy launch asks to resume an id that agy never receives, so
/// the pane opens a new conversation and the user must be told.
pub(super) fn antigravity_resume_id_is_ignored(session_id: Option<&str>) -> bool {
    session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some_and(|value| !is_plain_antigravity_conversation_id(value))
}

fn add_resume_args(args: &mut Vec<OsString>, cli: GoogleCli, session_id: Option<&str>) {
    let Some(session_id) = session_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    match cli {
        GoogleCli::Gemini => args.extend(["--resume".into(), session_id.into()]),
        GoogleCli::Antigravity => {
            // One `--conversation=<id>` token, as with `--mode=`, so the id is
            // never read as a separate flag.
            if is_plain_antigravity_conversation_id(session_id) {
                args.push(format!("--conversation={session_id}").into());
            } else {
                eprintln!("ignored an agy conversation id that is not a plain id");
            }
        }
    }
}

fn add_model_args(
    args: &mut Vec<OsString>,
    cli: GoogleCli,
    model: Option<&str>,
    effort: Option<&str>,
    antigravity_models: impl FnOnce() -> Option<Arc<HashSet<String>>>,
) {
    if let Some(model) = google_model(cli, model, antigravity_models) {
        args.extend(["--model".into(), model.into()]);
    }
    if cli == GoogleCli::Antigravity {
        if let Some(effort) = effort
            .map(str::trim)
            .filter(|value| matches!(*value, "low" | "medium" | "high"))
        {
            args.extend(["--effort".into(), effort.into()]);
        }
    }
}

fn google_model(
    cli: GoogleCli,
    model: Option<&str>,
    antigravity_models: impl FnOnce() -> Option<Arc<HashSet<String>>>,
) -> Option<&str> {
    let model = model.map(str::trim).filter(|value| !value.is_empty())?;
    match cli {
        GoogleCli::Gemini => {
            let model = model
                .strip_prefix("gemini-cli/")
                .or_else(|| model.strip_prefix("gemini/"))
                .unwrap_or(model);
            (model == "auto" || model.starts_with("gemini-")).then_some(model)
        }
        GoogleCli::Antigravity => antigravity_model(model, antigravity_models),
    }
}

// `agy --model` takes only the slugs that `agy models` lists for the signed-in
// plan, and an unknown slug makes agy exit 1. A Halv chat id such as
// `claude-opus-5-5` may be missing from that list, so a bare id goes through
// only when the list has it. An `antigravity/` id was chosen for agy on purpose.
fn antigravity_model(
    model: &str,
    available: impl FnOnce() -> Option<Arc<HashSet<String>>>,
) -> Option<&str> {
    if let Some(slug) = model
        .strip_prefix("antigravity/")
        .or_else(|| model.strip_prefix("agy/"))
    {
        return is_antigravity_slug(slug).then_some(slug);
    }
    if !is_antigravity_slug(model) {
        return None;
    }
    available()
        .filter(|models| models.contains(model))
        .map(|_| model)
}

fn is_antigravity_slug(model: &str) -> bool {
    model.starts_with("gemini-") || model.starts_with("claude-") || model.starts_with("gpt-oss-")
}

const ANTIGRAVITY_MODELS_TIMEOUT: Duration = Duration::from_secs(3);
// A cold agy start can take longer than `agy models` does once it is warm.
const ANTIGRAVITY_HELP_TIMEOUT: Duration = Duration::from_secs(6);
const ANTIGRAVITY_HELP_ATTEMPTS: usize = 2;
const ANTIGRAVITY_HELP_FAILURE_TTL: Duration = Duration::from_secs(30);
const ANTIGRAVITY_MODELS_TTL: Duration = Duration::from_secs(5 * 60);
const ANTIGRAVITY_MODELS_MAX_BYTES: u64 = 256 * 1024;

static ANTIGRAVITY_MODELS: SharedCheck<FileFingerprint, Option<Arc<HashSet<String>>>> =
    SharedCheck::new(ANTIGRAVITY_MODELS_TTL);
static ANTIGRAVITY_SETTINGS_FLAG: SharedCheck<FileFingerprint, Option<bool>> =
    SharedCheck::new(ANTIGRAVITY_MODELS_TTL);

/// The model slugs that `agy models` lists, or `None` when it fails or is slow.
fn antigravity_models(binary: &Path) -> Option<Arc<HashSet<String>>> {
    ANTIGRAVITY_MODELS.get(file_fingerprint(binary), || {
        list_antigravity_models(binary, ANTIGRAVITY_MODELS_TIMEOUT).map(Arc::new)
    })
}

fn list_antigravity_models(binary: &Path, timeout: Duration) -> Option<HashSet<String>> {
    let text = run_antigravity(binary, "models", timeout)?;
    let models = parse_antigravity_models(&text);
    (!models.is_empty()).then_some(models)
}

/// Whether `agy --help` lists `--settings`, the per-session settings
/// override that carries the title command of a Halv pane. An agy without it
/// exits on the unknown flag, so the launch leaves the flag out.
///
/// A failed or slow run says nothing about the flag, so it is kept only for a
/// short time: the launch right after the warm reuses it instead of running
/// agy again on the runtime thread, and a later pane tries again. A completed
/// answer is kept for the full TTL.
fn antigravity_accepts_settings(binary: &Path) -> bool {
    antigravity_accepts_settings_with(&ANTIGRAVITY_SETTINGS_FLAG, binary)
}

fn antigravity_accepts_settings_with(
    cache: &SharedCheck<FileFingerprint, Option<bool>>,
    binary: &Path,
) -> bool {
    cache
        .get_keeping(
            file_fingerprint(binary),
            || {
                (0..ANTIGRAVITY_HELP_ATTEMPTS).find_map(|_| {
                    run_antigravity(binary, "--help", ANTIGRAVITY_HELP_TIMEOUT)
                        .map(|text| help_lists_settings_flag(&text))
                })
            },
            |answer| {
                if answer.is_some() {
                    ANTIGRAVITY_MODELS_TTL
                } else {
                    ANTIGRAVITY_HELP_FAILURE_TTL
                }
            },
        )
        .unwrap_or(false)
}

fn help_lists_settings_flag(text: &str) -> bool {
    strip_ansi(text)
        .split(|character: char| character.is_whitespace() || matches!(character, ',' | '='))
        .any(|word| word == "--settings")
}

/// The directory agy runs its checks in. The temporary directory can be
/// missing, and a spawn in a missing directory fails before agy starts.
fn antigravity_working_directory() -> PathBuf {
    let temporary = env::temp_dir();
    if temporary.is_dir() {
        return temporary;
    }
    home_directory()
        .filter(|home| home.is_dir())
        .unwrap_or_else(|| PathBuf::from(std::path::MAIN_SEPARATOR_STR))
}

/// The stdout of `agy <argument>`, or `None` when it fails or is slow.
fn run_antigravity(binary: &Path, argument: &str, timeout: Duration) -> Option<String> {
    let mut command = Command::new(binary);
    command
        .arg(argument)
        .current_dir(antigravity_working_directory())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    let mut child = spawn_retrying_busy(&mut command)?;
    let stdout = child.stdout.take()?;
    // A reader thread keeps a full pipe from stalling agy. A child that agy
    // leaves behind may hold the pipe open, so the result is awaited with a
    // deadline instead of a join.
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut text = String::new();
        let read = stdout
            .take(ANTIGRAVITY_MODELS_MAX_BYTES)
            .read_to_string(&mut text);
        let _ = sender.send(read.map(|_| text));
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    receiver.recv_timeout(remaining).ok()?.ok()
}

// On Linux, a fork in another thread can still hold a just-written agy open
// for writing until it execs, and the spawn fails with "Text file busy".
fn spawn_retrying_busy(command: &mut Command) -> Option<Child> {
    for _ in 0..20 {
        match command.spawn() {
            Err(error) if error.kind() == io::ErrorKind::ExecutableFileBusy => {
                thread::sleep(Duration::from_millis(10));
            }
            result => return result.ok(),
        }
    }
    None
}

/// Warms the `agy models` list on a blocking thread, so a launch from async
/// code reads the cached list instead of running agy on a runtime thread.
pub(super) async fn warm_antigravity_models() {
    let _ = tauri::async_runtime::spawn_blocking(|| {
        if let Some(binary) = find_binary(GoogleCli::Antigravity) {
            antigravity_models(&binary);
            antigravity_accepts_settings(&binary);
        }
    })
    .await;
}

/// Reads the slug at the start of each `agy models` line, such as
/// `- gemini-3.8-flash-high Gemini 3.8 Flash (High)`. A slug later in a line
/// is prose, for example an error that agy prints with exit code 0.
fn parse_antigravity_models(text: &str) -> HashSet<String> {
    strip_ansi(text)
        .lines()
        .filter_map(|line| {
            let line = line.trim_start();
            let line = line
                .strip_prefix(['-', '*', '•'])
                .map_or(line, str::trim_start);
            line.split_whitespace().next()
        })
        .filter(|word| {
            is_antigravity_slug(word)
                && word.chars().all(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '-' | '.' | '_')
                })
        })
        .map(str::to_string)
        .collect()
}

fn strip_ansi(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut characters = text.chars();
    while let Some(character) = characters.next() {
        if character != '\u{1b}' {
            plain.push(character);
            continue;
        }
        if characters.next() == Some('[') {
            for code in characters.by_ref() {
                if ('@'..='~').contains(&code) {
                    break;
                }
            }
        }
    }
    plain
}

fn discover_gemini_transcripts(
    query: InteractiveTranscriptQuery<'_>,
) -> Vec<InteractiveTranscript> {
    let Some(runtime_directory) = gemini_runtime_directory() else {
        return Vec::new();
    };
    discover_gemini_transcripts_in(&runtime_directory, query)
}

fn discover_gemini_transcripts_in(
    runtime_directory: &Path,
    query: InteractiveTranscriptQuery<'_>,
) -> Vec<InteractiveTranscript> {
    let Some(project_hash) = gemini_project_hash(query.cwd) else {
        return Vec::new();
    };
    let Ok(projects) = fs::read_dir(runtime_directory.join("tmp")) else {
        return Vec::new();
    };
    let mut transcripts = Vec::new();
    for project in projects.flatten() {
        let Ok(entries) = fs::read_dir(project.path().join("chats")) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !matches!(
                path.extension().and_then(|value| value.to_str()),
                Some("json" | "jsonl")
            ) {
                continue;
            }
            let Some(transcript) = read_gemini_transcript(&path, &project_hash) else {
                continue;
            };
            if transcript.started_at >= query.started_at {
                transcripts.push(transcript);
            }
        }
    }
    transcripts.sort_by_key(|transcript| transcript.started_at);
    transcripts.dedup_by(|left, right| left.cli_session_id == right.cli_session_id);
    transcripts
}

fn read_gemini_transcript(path: &Path, project_hash: &str) -> Option<InteractiveTranscript> {
    let metadata = read_gemini_metadata(path)?;
    if metadata.get("projectHash").and_then(Value::as_str) != Some(project_hash) {
        return None;
    }
    let cli_session_id = metadata
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_string();
    let started_at = metadata
        .get("startTime")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_system_time)?;
    let modified_at = metadata
        .get("lastUpdated")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_system_time)
        .or_else(|| fs::metadata(path).ok()?.modified().ok())?;
    Some(InteractiveTranscript {
        cli_session_id,
        path: path.to_path_buf(),
        started_at,
        modified_at,
    })
}

fn read_gemini_metadata(path: &Path) -> Option<Value> {
    match path.extension().and_then(|value| value.to_str()) {
        Some("jsonl") => {
            let file = fs::File::open(path).ok()?;
            let mut first_line = String::new();
            let bytes_read = BufReader::new(file)
                .take(GEMINI_JSONL_METADATA_MAX_BYTES + 1)
                .read_line(&mut first_line)
                .ok()?;
            if bytes_read == 0 || bytes_read as u64 > GEMINI_JSONL_METADATA_MAX_BYTES {
                return None;
            }
            serde_json::from_str(&first_line).ok()
        }
        Some("json") => {
            let file = fs::File::open(path).ok()?;
            let mut document = Vec::new();
            file.take(GEMINI_LEGACY_JSON_MAX_BYTES + 1)
                .read_to_end(&mut document)
                .ok()?;
            if document.is_empty() || document.len() as u64 > GEMINI_LEGACY_JSON_MAX_BYTES {
                return None;
            }
            serde_json::from_slice(&document).ok()
        }
        _ => None,
    }
}

pub(super) fn gemini_project_hash(cwd: &Path) -> Option<String> {
    let cwd = cwd.to_str()?;
    let mut hasher = Sha256::new();
    hasher.update(cwd.as_bytes());
    Some(crate::lower_hex::lower_hex(&hasher.finalize()))
}

fn gemini_runtime_directory() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(runtime_directory) = test_gemini_runtime_directory() {
        return Some(runtime_directory);
    }
    let home = env::var_os("GEMINI_CLI_HOME")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)?;
    if env::var("SANDBOX").ok().as_deref() == Some("sandbox-exec") {
        Some(home.join(".cache/.gemini"))
    } else {
        Some(home.join(".gemini"))
    }
}

#[cfg(test)]
static TEST_GEMINI_RUNTIME_DIRECTORY: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
#[cfg(test)]
static TEST_GEMINI_RUNTIME_SERIAL: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(test)]
fn test_gemini_runtime_directory() -> Option<PathBuf> {
    TEST_GEMINI_RUNTIME_DIRECTORY
        .get_or_init(Default::default)
        .lock()
        .ok()?
        .clone()
}

#[cfg(test)]
pub(super) fn with_test_gemini_runtime_directory<T>(
    runtime_directory: PathBuf,
    operation: impl FnOnce() -> T,
) -> T {
    struct Reset;

    impl Drop for Reset {
        fn drop(&mut self) {
            if let Ok(mut value) = TEST_GEMINI_RUNTIME_DIRECTORY
                .get_or_init(Default::default)
                .lock()
            {
                *value = None;
            }
        }
    }

    let _serial = TEST_GEMINI_RUNTIME_SERIAL
        .get_or_init(Default::default)
        .lock()
        .expect("Gemini runtime override should serialize");
    {
        let mut value = TEST_GEMINI_RUNTIME_DIRECTORY
            .get_or_init(Default::default)
            .lock()
            .expect("Gemini runtime override should lock");
        assert!(value.is_none(), "Gemini runtime override is already active");
        *value = Some(runtime_directory);
    }
    let reset = Reset;
    let result = operation();
    drop(reset);
    result
}

fn parse_rfc3339_system_time(value: &str) -> Option<SystemTime> {
    let parsed = DateTime::parse_from_rfc3339(value).ok()?;
    Some(parsed.with_timezone(&Utc).into())
}

fn probe(cli: GoogleCli) -> AgentProbe {
    let Some(binary) = find_binary(cli) else {
        return AgentProbe {
            found: false,
            binary: None,
            version: None,
            error: None,
        };
    };
    let binary_text = binary.to_string_lossy().into_owned();
    let mut command = Command::new(&binary);
    command.arg("--version");
    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    match command.output() {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let version = if stdout.is_empty() {
                (!stderr.is_empty()).then_some(stderr.clone())
            } else {
                Some(stdout)
            };
            AgentProbe {
                found: true,
                binary: Some(binary_text),
                version,
                error: (!output.status.success()).then(|| {
                    if stderr.is_empty() {
                        format!(
                            "{} --version exited with {}",
                            cli.binary_name(),
                            output.status
                        )
                    } else {
                        stderr
                    }
                }),
            }
        }
        Err(error) => {
            let error = format!("failed to run {binary_text} --version: {error}");
            AgentProbe {
                found: true,
                binary: Some(binary_text),
                version: None,
                error: Some(error),
            }
        }
    }
}

pub(super) fn gemini_login_status() -> Option<bool> {
    login_status(GoogleCli::Gemini)
}

pub(super) fn antigravity_login_status() -> Option<bool> {
    login_status(GoogleCli::Antigravity)
}

fn login_status(cli: GoogleCli) -> Option<bool> {
    find_binary(cli)?;
    let home = home_directory()?;
    match cli {
        GoogleCli::Gemini => gemini_login_status_from_home(&home),
        GoogleCli::Antigravity => {
            Some(home.join(".gemini/antigravity-cli/settings.json").is_file())
        }
    }
}

fn gemini_login_status_from_home(home: &Path) -> Option<bool> {
    let settings = read_json(&home.join(".gemini/settings.json"));
    let selected_type = settings
        .as_ref()
        .and_then(|value| value.pointer("/security/auth/selectedType"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            env::var("GEMINI_DEFAULT_AUTH_TYPE")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    let has_api_key = ["GEMINI_API_KEY", "GOOGLE_API_KEY"]
        .iter()
        .any(|name| env::var(name).is_ok_and(|value| !value.trim().is_empty()));
    let oauth_credentials = read_json(&home.join(".gemini/oauth_creds.json"));
    let has_oauth_credentials = oauth_credentials
        .as_ref()
        .is_some_and(gemini_oauth_credentials_ready);
    let has_application_credentials = env::var("GOOGLE_APPLICATION_CREDENTIALS")
        .ok()
        .map(|value| PathBuf::from(value.trim()))
        .is_some_and(|path| path.is_file())
        || home
            .join(".config/gcloud/application_default_credentials.json")
            .is_file();
    gemini_auth_ready(
        selected_type.as_deref(),
        has_api_key,
        has_oauth_credentials,
        has_application_credentials,
    )
}

fn read_json(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|contents| serde_json::from_str(&contents).ok())
}

fn gemini_oauth_credentials_ready(value: &Value) -> bool {
    ["refresh_token", "access_token"].iter().any(|name| {
        value
            .get(name)
            .and_then(Value::as_str)
            .is_some_and(|token| !token.trim().is_empty())
    })
}

fn gemini_auth_ready(
    selected_type: Option<&str>,
    has_api_key: bool,
    has_oauth_credentials: bool,
    has_application_credentials: bool,
) -> Option<bool> {
    match selected_type {
        Some("oauth-personal") => Some(has_oauth_credentials),
        Some("gemini-api-key") => Some(has_api_key),
        Some("vertex-ai" | "USE_VERTEX_AI" | "COMPUTE_ADC") => Some(has_application_credentials),
        Some("cloud-shell") => None,
        Some(_) => None,
        None => Some(false),
    }
}

fn find_binary(cli: GoogleCli) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = env::var_os("PATH") {
        for directory in env::split_paths(&path) {
            add_binary_candidate(&mut candidates, &directory, cli.binary_name());
        }
    }
    if let Some(home) = home_directory() {
        for directory in [
            home.join(".local/bin"),
            home.join(".npm-global/bin"),
            home.join(".volta/bin"),
            home.join(".local/share/mise/shims"),
            home.join(".asdf/shims"),
            home.join(".bun/bin"),
            home.join("Library/pnpm"),
        ] {
            add_binary_candidate(&mut candidates, &directory, cli.binary_name());
        }
        super::claude::add_versioned_binary_candidates(
            &mut candidates,
            &home.join(".nvm/versions/node"),
            Path::new(&format!("bin/{}", cli.binary_name())),
        );
        super::claude::add_versioned_binary_candidates(
            &mut candidates,
            &home.join(".local/share/fnm/node-versions"),
            Path::new(&format!("installation/bin/{}", cli.binary_name())),
        );
    }
    for directory in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        add_binary_candidate(&mut candidates, Path::new(directory), cli.binary_name());
    }
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .find(|candidate| seen.insert(candidate.clone()) && cli_binary::is_executable(candidate))
}

fn add_binary_candidate(candidates: &mut Vec<PathBuf>, directory: &Path, name: &str) {
    cli_binary::push_candidates(candidates, directory, name, HostOs::current());
}

fn home_directory() -> Option<PathBuf> {
    #[cfg(windows)]
    let value: Option<OsString> = env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let value: Option<OsString> = env::var_os("HOME");
    value.map(PathBuf::from)
}

#[derive(Default)]
struct GoogleEventParser {
    cli: Option<GoogleCli>,
    session_initialized: bool,
    emitted_text: bool,
    previous_usage: TurnUsage,
    tool_names: HashMap<String, String>,
}

impl GoogleEventParser {
    fn new(cli: GoogleCli, session_initialized: bool) -> Self {
        Self {
            cli: Some(cli),
            session_initialized,
            ..Self::default()
        }
    }

    fn parse_line(&mut self, line: &str) -> Vec<AgentEvent> {
        let value = match serde_json::from_str::<Value>(line) {
            Ok(value) => value,
            Err(error) => {
                let name = self.cli.map_or("Google CLI", GoogleCli::display_name);
                return vec![AgentEvent::ProtocolError {
                    message: format!("invalid {name} stream JSON: {error}"),
                }];
            }
        };
        match self.cli {
            Some(GoogleCli::Gemini) => self.parse_gemini(&value),
            Some(GoogleCli::Antigravity) => self.parse_antigravity(&value),
            None => Vec::new(),
        }
    }

    fn parse_gemini(&mut self, value: &Value) -> Vec<AgentEvent> {
        match value.get("type").and_then(Value::as_str) {
            Some("init") => self.session_init(
                value.get("session_id").and_then(Value::as_str),
                value.get("model").and_then(Value::as_str),
            ),
            Some("message") if value.get("role").and_then(Value::as_str) == Some("assistant") => {
                self.text_event(value.get("content").and_then(Value::as_str))
            }
            Some("tool_use") => {
                let name = value
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let id = value
                    .get("tool_id")
                    .or_else(|| value.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or(&name)
                    .to_string();
                self.tool_names.insert(id, name.clone());
                vec![AgentEvent::ToolCallStarted {
                    name,
                    summary_json: json_summary(
                        value.get("parameters").or_else(|| value.get("args")),
                    ),
                }]
            }
            Some("tool_result") => {
                let id = value
                    .get("tool_id")
                    .or_else(|| value.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let name = self
                    .tool_names
                    .remove(id)
                    .or_else(|| {
                        value
                            .get("tool_name")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| "tool".to_string());
                vec![AgentEvent::ToolCallCompleted { name }]
            }
            Some("error") => vec![AgentEvent::ProtocolError {
                message: error_message(value).unwrap_or_else(|| "Gemini CLI error".to_string()),
            }],
            Some("result") => self.finish_turn(value.get("stats"), value.get("response")),
            _ => Vec::new(),
        }
    }

    fn parse_antigravity(&mut self, value: &Value) -> Vec<AgentEvent> {
        match value.get("event").and_then(Value::as_str) {
            Some("init") => self.session_init(
                value.get("conversation_id").and_then(Value::as_str),
                value
                    .get("init")
                    .and_then(|init| init.get("model"))
                    .and_then(Value::as_str),
            ),
            Some("step_update") => {
                let step = value.get("step_update").unwrap_or(&Value::Null);
                match step.get("step_type").and_then(Value::as_str) {
                    Some("agent_response") => {
                        self.text_event(step.get("text_delta").and_then(Value::as_str))
                    }
                    Some("tool") => self.antigravity_tool_events(step),
                    _ => Vec::new(),
                }
            }
            Some("result") => {
                let result = value.get("result").unwrap_or(&Value::Null);
                let mut events = Vec::new();
                if result.get("status").and_then(Value::as_str) != Some("SUCCESS") {
                    events.push(AgentEvent::ProtocolError {
                        message: error_message(result)
                            .unwrap_or_else(|| "Antigravity CLI turn failed".to_string()),
                    });
                }
                events.extend(self.finish_turn(result.get("usage"), result.get("response")));
                events
            }
            _ => Vec::new(),
        }
    }

    fn session_init(&mut self, session_id: Option<&str>, model: Option<&str>) -> Vec<AgentEvent> {
        if self.session_initialized {
            return Vec::new();
        }
        let Some(session_id) = session_id.filter(|value| !value.trim().is_empty()) else {
            return Vec::new();
        };
        self.session_initialized = true;
        vec![AgentEvent::SessionInit {
            cli_session_id: session_id.to_string(),
            model: model.unwrap_or("Gemini").to_string(),
        }]
    }

    fn text_event(&mut self, text: Option<&str>) -> Vec<AgentEvent> {
        let Some(text) = text.filter(|text| !text.is_empty()) else {
            return Vec::new();
        };
        self.emitted_text = true;
        vec![AgentEvent::TextDelta {
            text: text.to_string(),
        }]
    }

    fn antigravity_tool_events(&mut self, step: &Value) -> Vec<AgentEvent> {
        let name = step
            .get("tool_name")
            .or_else(|| step.get("tool_info").and_then(|info| info.get("name")))
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_string();
        let id = step
            .get("step_index")
            .and_then(Value::as_u64)
            .map(|value| value.to_string())
            .unwrap_or_else(|| name.clone());
        let state = step.get("state").and_then(Value::as_str);
        let mut events = Vec::new();
        if !self.tool_names.contains_key(&id) {
            self.tool_names.insert(id.clone(), name.clone());
            events.push(AgentEvent::ToolCallStarted {
                name: name.clone(),
                summary_json: json_summary(
                    step.get("tool_info")
                        .and_then(|info| info.get("parameters")),
                ),
            });
        }
        if state == Some("DONE") {
            let name = self.tool_names.remove(&id).unwrap_or(name);
            events.push(AgentEvent::ToolCallCompleted { name });
        }
        events
    }

    fn finish_turn(&mut self, usage: Option<&Value>, response: Option<&Value>) -> Vec<AgentEvent> {
        let mut events = Vec::new();
        if !self.emitted_text {
            if let Some(response) = response
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                events.push(AgentEvent::TextDelta {
                    text: response.to_string(),
                });
            }
        }
        let total = parse_usage(usage);
        let usage = usage_delta(&total, &self.previous_usage);
        self.previous_usage = total;
        self.emitted_text = false;
        self.tool_names.clear();
        events.push(AgentEvent::TurnCompleted { usage });
        events
    }
}

fn json_summary(value: Option<&Value>) -> String {
    value
        .map(Value::to_string)
        .unwrap_or_else(|| "{}".to_string())
}

fn error_message(value: &Value) -> Option<String> {
    value
        .get("error")
        .and_then(|error| match error {
            Value::String(message) => Some(message.clone()),
            Value::Object(_) => error
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string),
            _ => None,
        })
        .or_else(|| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
}

fn parse_usage(value: Option<&Value>) -> TurnUsage {
    let value = value.unwrap_or(&Value::Null);
    let models = value.get("models").and_then(Value::as_object);
    let model_total = |names: &[&str]| {
        models
            .map(|models| {
                models
                    .values()
                    .map(|model| token_value(model, names))
                    .sum::<u64>()
            })
            .unwrap_or_default()
    };
    let input_tokens = token_value(value, &["input_tokens", "prompt_tokens", "input"]);
    let output_tokens = token_value(value, &["output_tokens", "completion_tokens", "output"]);
    let cache_read_tokens = token_value(
        value,
        &[
            "cache_read_tokens",
            "cached_tokens",
            "cached_content_tokens",
        ],
    );
    TurnUsage {
        input_tokens: input_tokens.max(model_total(&[
            "input_tokens",
            "prompt_tokens",
            "prompt",
            "input",
        ])),
        output_tokens: output_tokens.max(model_total(&[
            "output_tokens",
            "completion_tokens",
            "candidates",
            "output",
        ])),
        cache_read_tokens: cache_read_tokens.max(model_total(&[
            "cache_read_tokens",
            "cached_tokens",
            "cached",
        ])),
        cache_creation_tokens: 0,
        total_cost_usd: value.get("total_cost_usd").and_then(Value::as_f64),
    }
}

fn token_value(value: &Value, names: &[&str]) -> u64 {
    names
        .iter()
        .find_map(|name| {
            value.get(name).and_then(|value| {
                value
                    .as_u64()
                    .or_else(|| value.get("total").and_then(Value::as_u64))
            })
        })
        .unwrap_or_default()
}

fn usage_delta(total: &TurnUsage, previous: &TurnUsage) -> TurnUsage {
    TurnUsage {
        input_tokens: total.input_tokens.saturating_sub(previous.input_tokens),
        output_tokens: total.output_tokens.saturating_sub(previous.output_tokens),
        cache_read_tokens: total
            .cache_read_tokens
            .saturating_sub(previous.cache_read_tokens),
        cache_creation_tokens: total
            .cache_creation_tokens
            .saturating_sub(previous.cache_creation_tokens),
        total_cost_usd: total.total_cost_usd,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Gemini CLI names its project folders by this hash, so the text must
    // stay the same across sha2 versions.
    #[test]
    fn gemini_project_hash_is_the_lowercase_sha256_of_the_path() {
        assert_eq!(
            gemini_project_hash(Path::new("/Users/halv/project")).as_deref(),
            Some("9ab77df2d34ed610a6324a8a421f3cd172dc555cfcdeebf0f095f5d36650cf8f")
        );
    }

    struct TestDirectory {
        path: PathBuf,
    }

    impl TestDirectory {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "halv-google-{name}-{:032x}",
                rand::random::<u128>()
            ));
            fs::create_dir_all(&path).expect("test directory should be created");
            Self { path }
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn at(value: &str) -> SystemTime {
        parse_rfc3339_system_time(value).expect("test timestamp should be valid")
    }

    fn write_gemini_transcript(
        runtime: &Path,
        project_directory: &str,
        cwd: &Path,
        filename: &str,
        session_id: &str,
        start_time: &str,
        last_updated: &str,
    ) -> PathBuf {
        let chats = runtime.join("tmp").join(project_directory).join("chats");
        fs::create_dir_all(&chats).expect("chat directory should be created");
        let path = chats.join(filename);
        let metadata = serde_json::json!({
            "sessionId": session_id,
            "projectHash": gemini_project_hash(cwd).expect("cwd should be UTF-8"),
            "startTime": start_time,
            "lastUpdated": last_updated,
        });
        fs::write(&path, format!("{metadata}\n{{\"id\":\"message-1\"}}\n"))
            .expect("transcript should be written");
        path
    }

    fn args(spec: &LaunchSpec) -> Vec<String> {
        spec.args
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn gemini_interactive_launch_maps_permissions_resume_and_model() {
        let spec = interactive_launch_spec_with_program(
            GoogleCli::Gemini,
            PathBuf::from("/tmp/gemini"),
            CanonicalMode::ReadOnly,
            Some("gemini-session"),
            Some("gemini-cli/gemini-3-pro-preview"),
            None,
        );
        assert_eq!(
            args(&spec),
            [
                "--approval-mode",
                "plan",
                "--resume",
                "gemini-session",
                "--model",
                "gemini-3-pro-preview",
            ]
        );
    }

    #[test]
    fn google_launch_ignores_a_parent_codex_model() {
        let gemini = interactive_launch_spec_with_program(
            GoogleCli::Gemini,
            PathBuf::from("/tmp/gemini"),
            CanonicalMode::Ask,
            None,
            Some("gpt-5.5"),
            None,
        );
        let antigravity = interactive_launch_spec_with_program(
            GoogleCli::Antigravity,
            PathBuf::from("/tmp/agy"),
            CanonicalMode::Ask,
            None,
            Some("codex-cli/gpt-5.5"),
            None,
        );
        assert!(args(&gemini).is_empty());
        assert!(args(&antigravity).is_empty());
    }

    #[test]
    fn antigravity_strips_its_conversation_model_prefix() {
        let spec = interactive_launch_spec_with_program(
            GoogleCli::Antigravity,
            PathBuf::from("/tmp/agy"),
            CanonicalMode::Ask,
            None,
            Some("antigravity/claude-sonnet-4-6"),
            None,
        );
        assert_eq!(args(&spec), ["--model", "claude-sonnet-4-6"]);
    }

    fn model_list(models: &[&str]) -> Option<Arc<HashSet<String>>> {
        Some(Arc::new(
            models.iter().map(|model| model.to_string()).collect(),
        ))
    }

    #[test]
    fn antigravity_drops_a_bare_model_missing_from_agy_models() {
        assert_eq!(
            antigravity_model("claude-opus-5-5", || model_list(&["gemini-helium"])),
            None
        );
    }

    #[test]
    fn antigravity_passes_a_bare_model_listed_by_agy_models() {
        assert_eq!(
            antigravity_model("claude-opus-5-5", || {
                model_list(&["gemini-helium", "claude-opus-5-5"])
            }),
            Some("claude-opus-5-5")
        );
    }

    #[test]
    fn antigravity_passes_an_explicit_prefix_without_asking_agy() {
        for model in ["antigravity/claude-opus-5-5", "agy/claude-opus-5-5"] {
            assert_eq!(
                antigravity_model(model, || panic!("an explicit model needs no list")),
                Some("claude-opus-5-5")
            );
        }
        assert_eq!(
            antigravity_model("antigravity/--yolo", || panic!("no list")),
            None
        );
    }

    #[test]
    fn antigravity_drops_a_bare_model_when_agy_models_fails() {
        assert_eq!(antigravity_model("claude-opus-5-5", || None), None);
        assert_eq!(antigravity_model("gemini-helium", || None), None);
    }

    fn sorted(models: HashSet<String>) -> Vec<String> {
        let mut models = models.into_iter().collect::<Vec<_>>();
        models.sort();
        models
    }

    #[test]
    fn agy_models_parsing_reads_the_first_token_of_each_line() {
        let list = "Available models:\n\
                    - gemini-3.8-flash-high Gemini 3.8 Flash (High)\n\
                    \u{1b}[32m- claude-sonnet-5-5\u{1b}[0m Claude Sonnet 5.5 (default), like gemini-helium\n\
                    \x20 * gpt-oss-120b GPT-OSS 120B\n\
                    gemini-4-neon\n";
        assert_eq!(
            sorted(parse_antigravity_models(list)),
            [
                "claude-sonnet-5-5",
                "gemini-3.8-flash-high",
                "gemini-4-neon",
                "gpt-oss-120b"
            ]
        );
    }

    #[test]
    fn agy_models_parsing_ignores_slugs_inside_an_error_message() {
        let error = "Error: gemini-3.8-flash-high is not available on your plan.\n\
                     Sign in again to use claude-opus-5-5 or gpt-oss-120b.\n\
                     gemini-helium: unknown model\n";
        assert!(parse_antigravity_models(error).is_empty());
    }

    #[cfg(unix)]
    fn fake_agy(directory: &TestDirectory, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = directory.path.join("agy");
        fs::write(&path, format!("#!/bin/sh\n{script}\n")).expect("fake agy should be written");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
            .expect("fake agy should be executable");
        path
    }

    #[cfg(unix)]
    fn antigravity_launch_args(program: PathBuf, model: &str) -> Vec<String> {
        args(&interactive_launch_spec_with_program(
            GoogleCli::Antigravity,
            program,
            CanonicalMode::Ask,
            None,
            Some(model),
            None,
        ))
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_launch_checks_the_model_against_agy_models() {
        let directory = TestDirectory::new("agy-models");
        let program = fake_agy(
            &directory,
            r#"[ "$1" = models ] || exit 2
printf 'gemini-helium\ngemini-4-neon\n'"#,
        );
        assert!(antigravity_launch_args(program.clone(), "claude-opus-5-5").is_empty());
        assert_eq!(
            antigravity_launch_args(program, "gemini-helium"),
            ["--model", "gemini-helium"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_launch_omits_the_model_when_agy_models_fails() {
        let directory = TestDirectory::new("agy-models-fail");
        let failing = fake_agy(&directory, "echo claude-opus-5-5; exit 1");
        assert!(antigravity_launch_args(failing, "claude-opus-5-5").is_empty());
        let missing = directory.path.join("missing-agy");
        assert!(antigravity_launch_args(missing, "claude-opus-5-5").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn agy_models_with_exit_code_zero_and_an_error_lists_nothing() {
        let directory = TestDirectory::new("agy-models-error");
        let program = fake_agy(
            &directory,
            r#"echo "Error: you are signed out. Sign in to use gemini-helium or claude-opus-5-5.""#,
        );
        assert_eq!(
            list_antigravity_models(&program, Duration::from_secs(3)),
            None
        );
        assert!(antigravity_launch_args(program, "gemini-helium").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn agy_models_gives_up_after_its_timeout() {
        let directory = TestDirectory::new("agy-models-slow");
        let slow = fake_agy(&directory, "sleep 5; echo claude-opus-5-5");
        let started = Instant::now();
        assert_eq!(
            list_antigravity_models(&slow, Duration::from_millis(200)),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(unix)]
    fn agy_failing_help_times(directory: &TestDirectory, failures: usize) -> PathBuf {
        let counter = directory.path.join("help-runs");
        fake_agy(
            directory,
            &format!(
                r#"[ "$1" = --help ] || exit 2
echo run >> '{counter}'
runs=$(wc -l < '{counter}')
[ "$runs" -gt {failures} ] || exit 1
echo '  --settings string   Override settings'"#,
                counter = counter.display(),
            ),
        )
    }

    #[cfg(unix)]
    fn agy_help_runs(directory: &TestDirectory) -> usize {
        fs::read_to_string(directory.path.join("help-runs")).map_or(0, |runs| runs.lines().count())
    }

    #[cfg(unix)]
    fn settings_cache() -> SharedCheck<FileFingerprint, Option<bool>> {
        SharedCheck::new(ANTIGRAVITY_MODELS_TTL)
    }

    #[cfg(unix)]
    #[test]
    fn agy_help_check_retries_a_failed_run() {
        let directory = TestDirectory::new("agy-help-retry");
        let program = agy_failing_help_times(&directory, 1);
        assert!(antigravity_accepts_settings_with(
            &settings_cache(),
            &program
        ));
    }

    #[cfg(unix)]
    #[test]
    fn agy_help_check_runs_once_between_the_warm_and_the_launch_when_it_fails() {
        let directory = TestDirectory::new("agy-help-failure");
        let program = agy_failing_help_times(&directory, usize::MAX);
        let cache = settings_cache();
        assert!(!antigravity_accepts_settings_with(&cache, &program));
        assert!(!antigravity_accepts_settings_with(&cache, &program));
        assert_eq!(agy_help_runs(&directory), ANTIGRAVITY_HELP_ATTEMPTS);
    }

    #[cfg(unix)]
    #[test]
    fn agy_help_check_remembers_a_completed_answer() {
        let directory = TestDirectory::new("agy-help-answer");
        let program = agy_failing_help_times(&directory, 0);
        let cache = settings_cache();
        assert!(antigravity_accepts_settings_with(&cache, &program));
        assert!(antigravity_accepts_settings_with(&cache, &program));
        assert_eq!(agy_help_runs(&directory), 1);
    }

    #[test]
    fn agy_checks_run_in_a_directory_that_exists() {
        assert!(antigravity_working_directory().is_dir());
    }

    #[test]
    fn gemini_uses_the_documented_interactive_prompt_flag() {
        assert_eq!(
            GEMINI_ADAPTER
                .initial_prompt_args("inspect this project")
                .iter()
                .map(|value| value.to_string_lossy())
                .collect::<Vec<_>>(),
            ["--prompt-interactive", "inspect this project"]
        );
        assert!(ANTIGRAVITY_ADAPTER
            .initial_prompt_args("inspect this project")
            .is_empty());
    }

    #[test]
    fn antigravity_interactive_launch_maps_full_access_and_resume() {
        let spec = interactive_launch_spec_with_program(
            GoogleCli::Antigravity,
            PathBuf::from("/tmp/agy"),
            CanonicalMode::SkipAll,
            Some("agy-session"),
            Some("default"),
            Some("high"),
        );
        assert_eq!(
            args(&spec),
            [
                "--dangerously-skip-permissions",
                "--conversation=agy-session",
                "--effort",
                "high",
            ]
        );
    }

    #[test]
    fn google_clis_map_auto_edit_permissions() {
        assert_eq!(
            permission_flags(GoogleCli::Gemini, CanonicalMode::OnFailure).args,
            ["--approval-mode", "auto_edit"]
                .into_iter()
                .map(OsString::from)
                .collect::<Vec<_>>()
        );
        assert_eq!(
            permission_flags(GoogleCli::Antigravity, CanonicalMode::OnFailure).args,
            [OsString::from("--mode=accept-edits")]
        );
    }

    #[test]
    fn gemini_login_requires_selected_auth_and_matching_credentials() {
        assert_eq!(gemini_auth_ready(None, true, true, true), Some(false));
        assert_eq!(
            gemini_auth_ready(Some("oauth-personal"), false, false, false),
            Some(false)
        );
        assert_eq!(
            gemini_auth_ready(Some("oauth-personal"), false, true, false),
            Some(true)
        );
        assert_eq!(
            gemini_auth_ready(Some("gemini-api-key"), true, false, false),
            Some(true)
        );
        assert_eq!(
            gemini_auth_ready(Some("vertex-ai"), false, false, true),
            Some(true)
        );
        assert_eq!(
            gemini_auth_ready(Some("future-auth"), false, false, false),
            None
        );
    }

    #[test]
    fn gemini_oauth_credentials_require_a_non_empty_token() {
        assert!(!gemini_oauth_credentials_ready(&serde_json::json!({})));
        assert!(!gemini_oauth_credentials_ready(&serde_json::json!({
            "refresh_token": "  "
        })));
        assert!(gemini_oauth_credentials_ready(&serde_json::json!({
            "refresh_token": "refresh-token"
        })));
    }

    #[test]
    fn gemini_discovery_uses_cwd_start_time_and_full_resume_id() {
        let directory = TestDirectory::new("transcript-discovery");
        let runtime = directory.path.join(".gemini");
        let cwd = directory.path.join("workspace");
        let other_cwd = directory.path.join("other-workspace");
        fs::create_dir_all(&cwd).expect("workspace should be created");
        fs::create_dir_all(&other_cwd).expect("other workspace should be created");

        let resume_id = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
        let expected_path = write_gemini_transcript(
            &runtime,
            "workspace",
            &cwd,
            "session-2026-09-30T12-00-a1b2c3d4.jsonl",
            resume_id,
            "2026-09-30T12:00:02Z",
            "2026-09-30T12:01:00Z",
        );
        write_gemini_transcript(
            &runtime,
            "other-workspace",
            &other_cwd,
            "session-2026-09-30T12-00-bbbbbbbb.jsonl",
            "bbbbbbbb-1111-2222-3333-444444444444",
            "2026-09-30T12:00:03Z",
            "2026-09-30T12:01:00Z",
        );
        write_gemini_transcript(
            &runtime,
            "legacy-workspace-hash",
            &cwd,
            "session-2026-09-30T11-59-cccccccc.jsonl",
            "cccccccc-1111-2222-3333-444444444444",
            "2026-09-30T11:59:40Z",
            "2026-09-30T12:01:00Z",
        );

        let transcripts = discover_gemini_transcripts_in(
            &runtime,
            InteractiveTranscriptQuery {
                cwd: &cwd,
                started_at: at("2026-09-30T12:00:00Z"),
            },
        );

        assert_eq!(
            transcripts,
            [InteractiveTranscript {
                cli_session_id: resume_id.to_string(),
                path: expected_path,
                started_at: at("2026-09-30T12:00:02Z"),
                modified_at: at("2026-09-30T12:01:00Z"),
            }]
        );
    }

    #[test]
    fn gemini_discovery_reads_a_pretty_printed_legacy_json_document() {
        let directory = TestDirectory::new("legacy-json-transcript");
        let runtime = directory.path.join(".gemini");
        let cwd = directory.path.join("workspace");
        fs::create_dir_all(&cwd).expect("workspace should be created");
        let chats = runtime.join("tmp/workspace/chats");
        fs::create_dir_all(&chats).expect("chat directory should be created");
        let path = chats.join("session-2026-09-30T12-00-dddddddd.json");
        let document = serde_json::json!({
            "sessionId": "dddddddd-1111-2222-3333-444444444444",
            "projectHash": gemini_project_hash(&cwd).expect("cwd should be UTF-8"),
            "startTime": "2026-09-30T12:00:02Z",
            "lastUpdated": "2026-09-30T12:00:10Z",
            "messages": [{"id": "message-1", "type": "user", "content": "hello"}],
        });
        fs::write(
            &path,
            serde_json::to_string_pretty(&document).expect("document should serialize"),
        )
        .expect("legacy transcript should be written");

        let transcripts = discover_gemini_transcripts_in(
            &runtime,
            InteractiveTranscriptQuery {
                cwd: &cwd,
                started_at: at("2026-09-30T12:00:00Z"),
            },
        );

        assert_eq!(
            transcripts,
            [InteractiveTranscript {
                cli_session_id: "dddddddd-1111-2222-3333-444444444444".to_string(),
                path,
                started_at: at("2026-09-30T12:00:02Z"),
                modified_at: at("2026-09-30T12:00:10Z"),
            }]
        );
    }

    #[test]
    fn gemini_legacy_json_reader_enforces_its_document_limit() {
        let directory = TestDirectory::new("legacy-json-limit");
        let path = directory.path.join("oversized.json");
        fs::write(&path, vec![b' '; GEMINI_LEGACY_JSON_MAX_BYTES as usize + 1])
            .expect("oversized fixture should be written");

        assert_eq!(read_gemini_metadata(&path), None);
    }

    #[test]
    fn antigravity_reports_the_safe_discovery_limit() {
        let cwd = Path::new("/tmp/workspace");
        let result = ANTIGRAVITY_ADAPTER
            .discover_interactive_transcripts(InteractiveTranscriptQuery {
                cwd,
                started_at: SystemTime::UNIX_EPOCH,
            })
            .expect("discovery status should be available");
        assert_eq!(
            result,
            InteractiveTranscriptDiscovery::Unsupported(ANTIGRAVITY_DISCOVERY_LIMITATION)
        );
    }

    #[test]
    fn gemini_stream_maps_session_text_tools_and_usage() {
        let mut parser = GoogleEventParser::new(GoogleCli::Gemini, false);
        assert_eq!(
            parser.parse_line(r#"{"type":"init","session_id":"gemini-1","model":"gemini-3-pro"}"#,),
            [AgentEvent::SessionInit {
                cli_session_id: "gemini-1".to_string(),
                model: "gemini-3-pro".to_string(),
            }]
        );
        assert_eq!(
            parser.parse_line(
                r#"{"type":"message","role":"assistant","content":"hello","delta":true}"#,
            ),
            [AgentEvent::TextDelta {
                text: "hello".to_string(),
            }]
        );
        assert_eq!(
            parser.parse_line(
                r#"{"type":"tool_use","tool_id":"tool-1","tool_name":"read_file","parameters":{"path":"README.md"}}"#,
            ),
            [AgentEvent::ToolCallStarted {
                name: "read_file".to_string(),
                summary_json: r#"{"path":"README.md"}"#.to_string(),
            }]
        );
        assert_eq!(
            parser.parse_line(r#"{"type":"tool_result","tool_id":"tool-1"}"#),
            [AgentEvent::ToolCallCompleted {
                name: "read_file".to_string(),
            }]
        );
        assert_eq!(
            parser.parse_line(
                r#"{"type":"result","stats":{"input_tokens":120,"output_tokens":30,"cached_tokens":40}}"#,
            ),
            [AgentEvent::TurnCompleted {
                usage: TurnUsage {
                    input_tokens: 120,
                    output_tokens: 30,
                    cache_read_tokens: 40,
                    ..TurnUsage::default()
                },
            }]
        );
    }

    #[test]
    fn antigravity_stream_maps_response_tool_and_cumulative_usage() {
        let mut parser = GoogleEventParser::new(GoogleCli::Antigravity, false);
        assert_eq!(
            parser.parse_line(
                r#"{"event":"init","conversation_id":"agy-1","init":{"model":"gemini-pro"}}"#,
            ),
            [AgentEvent::SessionInit {
                cli_session_id: "agy-1".to_string(),
                model: "gemini-pro".to_string(),
            }]
        );
        assert_eq!(
            parser.parse_line(r#"{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"pwd"}}}}"#),
            [
                AgentEvent::ToolCallStarted {
                    name: "run_command".to_string(),
                    summary_json: r#"{"CommandLine":"pwd"}"#.to_string(),
                },
                AgentEvent::ToolCallCompleted {
                    name: "run_command".to_string(),
                },
            ]
        );
        assert_eq!(
            parser.parse_line(r#"{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"done"}}"#),
            [AgentEvent::TextDelta {
                text: "done".to_string(),
            }]
        );
        assert_eq!(
            parser.parse_line(r#"{"event":"result","result":{"status":"SUCCESS","response":"done","usage":{"input_tokens":100,"output_tokens":20,"cache_read_tokens":10}}}"#),
            [AgentEvent::TurnCompleted {
                usage: TurnUsage {
                    input_tokens: 100,
                    output_tokens: 20,
                    cache_read_tokens: 10,
                    ..TurnUsage::default()
                },
            }]
        );
        assert_eq!(
            parser.parse_line(r#"{"event":"result","result":{"status":"SUCCESS","response":"next","usage":{"input_tokens":150,"output_tokens":35,"cache_read_tokens":25}}}"#),
            [
                AgentEvent::TextDelta {
                    text: "next".to_string(),
                },
                AgentEvent::TurnCompleted {
                    usage: TurnUsage {
                        input_tokens: 50,
                        output_tokens: 15,
                        cache_read_tokens: 15,
                        ..TurnUsage::default()
                    },
                },
            ]
        );
    }

    #[test]
    fn only_empty_custom_lane_is_accepted() {
        assert!(validate_lane(GoogleCli::Gemini, &SessionLane::Custom { env: Vec::new() }).is_ok());
        assert!(validate_lane(
            GoogleCli::Antigravity,
            &SessionLane::Custom {
                env: vec![("TOKEN".to_string(), "secret".to_string())],
            }
        )
        .is_err());
    }
    #[test]
    fn agy_help_lists_the_settings_flag_only_as_a_whole_word() {
        assert!(help_lists_settings_flag(
            "Flags:\n  --settings string   Override settings.json keys for this session only\n"
        ));
        assert!(help_lists_settings_flag(
            "\u{1b}[1m--settings\u{1b}[0m=<json>"
        ));
        assert!(!help_lists_settings_flag(
            "  --settings-file string\n  --sandbox\n"
        ));
        assert!(!help_lists_settings_flag(
            "Usage: agy [flags]\n  --conversation string\n"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_capture_sets_a_session_only_title_command() {
        let mut spec = interactive_launch_spec_with_program(
            GoogleCli::Antigravity,
            PathBuf::from("/tmp/agy"),
            CanonicalMode::ReadOnly,
            None,
            None,
            None,
        );
        add_antigravity_conversation_capture(&mut spec, "pane-capture-test");
        let args = args(&spec);
        let flag = args
            .iter()
            .position(|arg| arg == "--settings")
            .expect("the launch should pass --settings");
        let settings: Value =
            serde_json::from_str(&args[flag + 1]).expect("the settings should be JSON");
        assert_eq!(settings["title"]["enabled"], true);
        assert_eq!(settings["title"]["type"], "command");
        assert_eq!(settings["title"]["command"], ANTIGRAVITY_TITLE_COMMAND);
        assert!(captures_antigravity_conversation(&spec));
        let path = antigravity_state_path("pane-capture-test");
        assert!(spec
            .env
            .iter()
            .any(|(name, value)| name == ANTIGRAVITY_STATE_ENV && value == path.as_os_str()));
    }

    #[test]
    fn antigravity_state_gives_only_a_plain_conversation_id() {
        let directory = TestDirectory::new("agy-state");
        let path = directory.path.join("state.json");
        let read = |text: &str| {
            fs::write(&path, text).expect("state should be written");
            read_antigravity_conversation_id(&path)
        };
        assert_eq!(
            read(r#"{"cwd":"/w","session_id":"3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41","conversation_id":"3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41"}"#)
                .as_deref(),
            Some("3c587aa5-f234-4b1e-9d04-3a1f8c2b9e41")
        );
        assert_eq!(read(r#"{"cwd":"/w","conversation_id":""}"#), None);
        assert_eq!(read(r#"{"conversation_id":"--model x"}"#), None);
        assert_eq!(
            read(r#"{"conversation_id":"--dangerously-skip-permissions"}"#),
            None
        );
        assert_eq!(read(r#"{"conversation_id":"-abc"}"#), None);
        assert_eq!(read(r#"{"conversation_id":"abc def"}"#), None);
        assert_eq!(read(r#"{"conversation_id":"abc\n"}"#), None);
        assert_eq!(read(r#"{"conversation_id":" abc"}"#), None);
        let long = format!(r#"{{"conversation_id":"{}"}}"#, "a".repeat(129));
        assert_eq!(read(&long), None);
        let longest = "a".repeat(128);
        assert_eq!(
            read(&format!(r#"{{"conversation_id":"{longest}"}}"#)).as_deref(),
            Some(longest.as_str())
        );
        assert_eq!(read(r#"{"conversation_id":"#), None);
        assert_eq!(read(r#"{"session_id":"only-the-old-name"}"#), None);
        fs::remove_file(&path).expect("state should be removed");
        assert_eq!(read_antigravity_conversation_id(&path), None);
    }

    // agy pipes its state JSON to the title command with `sh -c` and sets the
    // title from what it prints.
    #[cfg(unix)]
    #[test]
    fn antigravity_title_command_saves_the_piped_state_and_prints_nothing() {
        use std::io::Write;

        let directory = TestDirectory::new("agy-title");
        let path = directory.path.join("pane.json");
        let run = |state: &str| {
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(ANTIGRAVITY_TITLE_COMMAND)
                .env(ANTIGRAVITY_STATE_ENV, &path)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("sh should start");
            child
                .stdin
                .take()
                .expect("stdin should be piped")
                .write_all(state.as_bytes())
                .expect("state should be piped");
            let output = child.wait_with_output().expect("sh should finish");
            assert!(output.status.success());
            assert!(
                output.stdout.is_empty(),
                "the title command printed a title"
            );
        };
        run(r#"{"conversation_id":""}"#);
        assert_eq!(read_antigravity_conversation_id(&path), None);
        run(r#"{"conversation_id":"ec33ebf9-0cba-4100-8142-c61503f6c587"}"#);
        assert_eq!(
            read_antigravity_conversation_id(&path).as_deref(),
            Some("ec33ebf9-0cba-4100-8142-c61503f6c587")
        );
        // A /resume inside agy moves the pane to another conversation.
        run(r#"{"conversation_id":"0f6f107f-c720-4c9a-8e12-7d4b1f9a2c08"}"#);
        assert_eq!(
            read_antigravity_conversation_id(&path).as_deref(),
            Some("0f6f107f-c720-4c9a-8e12-7d4b1f9a2c08")
        );
        remove_antigravity_state(&path);
        assert!(!path.exists());
    }

    // The saved id goes back to agy on a cold relaunch.
    #[test]
    fn a_captured_antigravity_id_resumes_with_conversation() {
        let spec = interactive_launch_spec_with_program(
            GoogleCli::Antigravity,
            PathBuf::from("/tmp/agy"),
            CanonicalMode::ReadOnly,
            Some("ec33ebf9-0cba-4100-8142-c61503f6c587"),
            None,
            None,
        );
        assert!(args(&spec)
            .iter()
            .any(|arg| arg == "--conversation=ec33ebf9-0cba-4100-8142-c61503f6c587"));
    }

    fn left_in(directory: &Path) -> Vec<String> {
        let mut left: Vec<String> = fs::read_dir(directory)
            .expect("folder should be readable")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        left
    }

    fn write_state_file(path: &Path, modified: SystemTime) {
        fs::write(path, "{}").expect("file should be written");
        fs::File::options()
            .write(true)
            .open(path)
            .and_then(|file| file.set_modified(modified))
            .expect("mtime should be set");
    }

    #[test]
    fn startup_sweep_removes_only_stale_agy_state_files() {
        let directory = TestDirectory::new("agy-sweep");
        for name in ["dead-1.json", "dead-1.json.tmp", "dead-2.json", "keep.txt"] {
            fs::write(directory.path.join(name), "{}").expect("file should be written");
        }
        fs::create_dir(directory.path.join("nested.json")).expect("folder should be created");
        let cutoff = SystemTime::now() + Duration::from_secs(60);
        remove_stale_antigravity_state_in(&directory.path, cutoff);
        assert_eq!(left_in(&directory.path), ["keep.txt", "nested.json"]);
        // A missing folder is not an error.
        remove_stale_antigravity_state_in(&directory.path.join("missing"), cutoff);
    }

    // On macOS a pane can outlive the app in the supervisor, or belong to a
    // second instance: its file was written after its terminal started.
    #[test]
    fn startup_sweep_keeps_the_state_of_a_live_supervised_pane() {
        let directory = TestDirectory::new("agy-sweep-live");
        let sweep_started = at("2026-12-20T12:00:00Z");
        let live_started = "2026-12-20T11:00:00Z".to_string();
        write_state_file(
            &directory.path.join("dead.json"),
            at("2026-12-20T10:59:59Z"),
        );
        write_state_file(
            &directory.path.join("dead.json.tmp"),
            at("2026-12-20T09:00:00Z"),
        );
        write_state_file(
            &directory.path.join("live.json"),
            at("2026-12-20T11:00:00Z"),
        );
        write_state_file(
            &directory.path.join("live.json.tmp"),
            at("2026-12-20T11:30:00Z"),
        );
        let cutoff = stale_antigravity_state_cutoff(sweep_started, &[live_started])
            .expect("start time should parse");
        assert_eq!(cutoff, at("2026-12-20T11:00:00Z"));
        remove_stale_antigravity_state_in(&directory.path, cutoff);
        assert_eq!(left_in(&directory.path), ["live.json", "live.json.tmp"]);
    }

    #[test]
    fn startup_sweep_cutoff_is_the_oldest_live_start_or_the_sweep_start() {
        let sweep_started = at("2026-12-20T12:00:00Z");
        assert_eq!(
            stale_antigravity_state_cutoff(sweep_started, &[]),
            Some(sweep_started)
        );
        assert_eq!(
            stale_antigravity_state_cutoff(
                sweep_started,
                &["2026-12-20T11:00:00Z".into(), "2026-12-20T10:00:00Z".into()]
            ),
            Some(at("2026-12-20T10:00:00Z"))
        );
        // A terminal started after the sweep began does not move it later.
        assert_eq!(
            stale_antigravity_state_cutoff(sweep_started, &["2026-12-20T13:00:00Z".into()]),
            Some(sweep_started)
        );
        // An unreadable start time could hide a live pane, so nothing goes.
        assert_eq!(
            stale_antigravity_state_cutoff(sweep_started, &["not a time".into()]),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn startup_sweep_never_follows_a_symlink() {
        use std::os::unix::fs::symlink;

        let root = TestDirectory::new("agy-sweep-symlink");
        let target = root.path.join("target");
        fs::create_dir(&target).expect("folder should be created");
        fs::write(target.join("victim.json"), "{}").expect("file should be written");
        fs::write(target.join("victim.json.tmp"), "{}").expect("file should be written");
        let cutoff = SystemTime::now() + Duration::from_secs(60);

        // The state folder itself is a symlink: its target is left alone.
        let linked_folder = root.path.join("halv-agy-linked");
        symlink(&target, &linked_folder).expect("symlink should be created");
        remove_stale_antigravity_state_in(&linked_folder, cutoff);
        assert_eq!(left_in(&target), ["victim.json", "victim.json.tmp"]);

        // A `*.json` symlink inside a real folder: neither it nor its target goes.
        let folder = root.path.join("halv-agy-real");
        fs::create_dir(&folder).expect("folder should be created");
        symlink(target.join("victim.json"), folder.join("link.json"))
            .expect("symlink should be created");
        symlink(&target, folder.join("link-dir.json")).expect("symlink should be created");
        remove_stale_antigravity_state_in(&folder, cutoff);
        assert_eq!(left_in(&folder), ["link-dir.json", "link.json"]);
        assert_eq!(left_in(&target), ["victim.json", "victim.json.tmp"]);
    }

    #[test]
    fn only_an_invalid_agy_resume_id_is_reported_as_ignored() {
        assert!(!antigravity_resume_id_is_ignored(None));
        assert!(!antigravity_resume_id_is_ignored(Some("  ")));
        assert!(!antigravity_resume_id_is_ignored(Some("3f2a-91_b")));
        for id in ["--model=x", "abc def", "-c"] {
            assert!(antigravity_resume_id_is_ignored(Some(id)), "{id}");
        }
    }

    // Any process in the pane can write the state file, so an id that could
    // read as a flag, or is not one plain token, never reaches agy.
    #[test]
    fn an_unsafe_antigravity_id_is_never_passed_to_agy() {
        let long = "a".repeat(129);
        for id in [
            "--dangerously-skip-permissions",
            "-c",
            "abc def",
            "abc\n--model=x",
            "abc\tdef",
            "abc;rm",
            long.as_str(),
        ] {
            for mode in [CanonicalMode::ReadOnly, CanonicalMode::SkipAll] {
                let launch = |resume| {
                    args(&interactive_launch_spec_with_program(
                        GoogleCli::Antigravity,
                        PathBuf::from("/tmp/agy"),
                        mode,
                        resume,
                        None,
                        None,
                    ))
                };
                assert_eq!(
                    launch(Some(id)),
                    launch(None),
                    "{id:?} reached the agy arguments"
                );
            }
            let headless = headless_command(
                GoogleCli::Antigravity,
                Path::new("/tmp/agy"),
                Path::new("/tmp"),
                CanonicalMode::ReadOnly,
                "hi",
                Some(id),
                None,
                None,
            );
            assert!(
                headless
                    .get_args()
                    .all(|arg| !arg.to_string_lossy().starts_with("--conversation")),
                "{id:?} reached the headless agy arguments"
            );
        }
    }

    #[cfg(unix)]
    fn antigravity_pane_spec(
        resume: Option<&str>,
        agent_status: bool,
        accepts_settings: bool,
    ) -> LaunchSpec {
        google_interactive_spec(
            GoogleCli::Antigravity,
            PathBuf::from("/tmp/agy"),
            GooglePaneLaunch {
                permission_mode: CanonicalMode::ReadOnly,
                resume_cli_session_id: resume,
                model: None,
                session_id: "pane-wiring-test",
                agent_status,
            },
            |_| accepts_settings,
        )
    }

    // The pane launch turns the capture on only for Halv panes whose agy
    // lists `--settings`; the launcher watches only launches that capture.
    #[cfg(unix)]
    #[test]
    fn antigravity_pane_launch_wires_the_capture_only_when_supported() {
        let spec = antigravity_pane_spec(None, true, true);
        assert!(args(&spec).iter().any(|arg| arg == "--settings"));
        assert!(captures_antigravity_conversation(&spec));

        for spec in [
            antigravity_pane_spec(None, false, true),
            antigravity_pane_spec(None, true, false),
        ] {
            assert!(!args(&spec).iter().any(|arg| arg == "--settings"));
            assert!(!captures_antigravity_conversation(&spec));
        }
    }

    // A Halv pane that wants the capture but cannot confirm `--settings` owes
    // the user a notice; a pane that never asked for it, or that has it, does not.
    #[cfg(unix)]
    #[test]
    fn only_a_wanted_but_missing_capture_is_flagged_as_uncaptured() {
        assert!(antigravity_launch_is_uncaptured(&antigravity_pane_spec(
            None, true, false
        )));
        assert!(!antigravity_launch_is_uncaptured(&antigravity_pane_spec(
            None, true, true
        )));
        assert!(!antigravity_launch_is_uncaptured(&antigravity_pane_spec(
            None, false, false
        )));
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_pane_launch_keeps_the_resume_flag_with_capture() {
        let resumed =
            antigravity_pane_spec(Some("ec33ebf9-0cba-4100-8142-c61503f6c587"), true, true);
        assert!(args(&resumed)
            .iter()
            .any(|arg| arg == "--conversation=ec33ebf9-0cba-4100-8142-c61503f6c587"));
        assert!(captures_antigravity_conversation(&resumed));
    }

    #[cfg(unix)]
    fn reports_status(spec: &LaunchSpec) -> bool {
        spec.env
            .iter()
            .any(|(name, value)| name == ANTIGRAVITY_STATUS_ENV && value == "on")
    }

    // Agent status reads the OSC 7501 reports of agy, which agy writes only
    // with the variable set (or to a terminal that answers its probe).
    #[cfg(unix)]
    #[test]
    fn antigravity_pane_launch_turns_on_status_reports_with_agent_status() {
        assert!(reports_status(&antigravity_pane_spec(None, true, true)));
        // agy without `--settings` still reports its state.
        assert!(reports_status(&antigravity_pane_spec(None, true, false)));
        assert!(!reports_status(&antigravity_pane_spec(None, false, true)));
        let gemini = google_interactive_spec(
            GoogleCli::Gemini,
            PathBuf::from("/tmp/gemini"),
            GooglePaneLaunch {
                permission_mode: CanonicalMode::Ask,
                resume_cli_session_id: None,
                model: None,
                session_id: "pane-gemini-test",
                agent_status: true,
            },
            |_| true,
        );
        assert!(!reports_status(&gemini));
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_state_directory_prefers_the_runtime_dir_and_is_per_user() {
        let temp = PathBuf::from("/tmp");
        let name = antigravity_state_directory_name();
        assert_eq!(
            antigravity_state_directory(Some("/run/user/1000".into()), temp.clone()),
            PathBuf::from("/run/user/1000").join(&name)
        );
        assert_eq!(
            antigravity_state_directory(None, temp.clone()),
            temp.join(&name)
        );
        assert_eq!(
            antigravity_state_directory(Some("relative".into()), temp.clone()),
            temp.join(&name)
        );
        assert_eq!(name, format!("halv-agy-{}", unsafe { libc::getuid() }));
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_state_directory_refuses_a_symlink_and_tightens_its_own() {
        use std::os::unix::fs::PermissionsExt;

        let directory = TestDirectory::new("agy-state-dir");
        let fresh = directory.path.join("fresh");
        ensure_antigravity_state_directory(&fresh).expect("a new folder should be created");
        let mode = |path: &Path| {
            fs::symlink_metadata(path)
                .expect("folder should exist")
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!(mode(&fresh), 0o700);

        let loose = directory.path.join("loose");
        fs::create_dir(&loose).expect("folder should be created");
        fs::set_permissions(&loose, fs::Permissions::from_mode(0o755)).expect("mode should be set");
        ensure_antigravity_state_directory(&loose).expect("an own folder should be accepted");
        assert_eq!(mode(&loose), 0o700);

        let target = directory.path.join("target");
        fs::create_dir(&target).expect("folder should be created");
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755))
            .expect("mode should be set");
        let link = directory.path.join("link");
        std::os::unix::fs::symlink(&target, &link).expect("symlink should be created");
        assert!(ensure_antigravity_state_directory(&link).is_err());
        assert_eq!(mode(&target), 0o755, "the symlink target was changed");

        let file = directory.path.join("file");
        fs::write(&file, "").expect("file should be written");
        assert!(ensure_antigravity_state_directory(&file).is_err());
    }
}
