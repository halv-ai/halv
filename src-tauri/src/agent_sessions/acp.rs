use super::{
    adapter::{InteractiveLaunchContext, LaunchContext, ParsedTurn, PermissionFlags, TurnKind},
    cli_binary, AcpPlanEntry, AdapterProcess, AdapterState, AgentAdapter, AgentEvent, AgentKind,
    AgentProbe, AgentSessionResult, CanonicalMode, CodexInitState, CodexMessageDisposition,
    LaunchSpec,
};
pub(super) mod terminal;

use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    io::Write,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, RwLock,
    },
    time::Instant,
};

pub(super) struct AcpAdapter {
    command: RwLock<String>,
    /// The acpClientFs feature flag of the main window. A session announces
    /// the file methods only if it was on when the session started, and every
    /// session checks it again on each request, so turning it off also stops
    /// the agents that are already running.
    client_fs: &'static AtomicBool,
    /// The acpClientTerminal feature flag, read the same way. Off, running
    /// sessions refuse new commands and the commands already running die.
    client_terminal: &'static AtomicBool,
}

impl AcpAdapter {
    const fn new(
        command: String,
        client_fs: &'static AtomicBool,
        client_terminal: &'static AtomicBool,
    ) -> Self {
        Self {
            command: RwLock::new(command),
            client_fs,
            client_terminal,
        }
    }
}

static CLIENT_FS: AtomicBool = AtomicBool::new(false);
static CLIENT_TERMINAL: AtomicBool = AtomicBool::new(false);

pub(super) static ADAPTER: AcpAdapter =
    AcpAdapter::new(String::new(), &CLIENT_FS, &CLIENT_TERMINAL);

pub(crate) fn configure(command: &str) {
    *ADAPTER.command.write().unwrap() = command.to_owned();
}

/// Turns the ACP file system methods on or off (feature flag acpClientFs in
/// src/featureFlags.ts). Off takes effect at once, also in running sessions.
#[tauri::command]
pub(crate) fn agent_acp_set_client_fs(
    webview: tauri::Webview,
    enabled: bool,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Only the main Halv window can change ACP settings.".into());
    }
    ADAPTER.client_fs.store(enabled, Ordering::Relaxed);
    Ok(())
}

/// Turns the ACP terminal methods on or off (feature flag acpClientTerminal in
/// src/featureFlags.ts). Off takes effect at once: running sessions refuse new
/// commands, and the commands already running are killed.
#[tauri::command]
pub(crate) fn agent_acp_set_client_terminal(
    webview: tauri::Webview,
    enabled: bool,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Only the main Halv window can change ACP settings.".into());
    }
    ADAPTER.client_terminal.store(enabled, Ordering::Relaxed);
    Ok(())
}

fn split(command: &str) -> AgentSessionResult<(String, Vec<String>)> {
    let mut words = shell_words::split(command)
        .map_err(|e| format!("Invalid ACP agent command: {e}"))?
        .into_iter();
    let program = words
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("Set the ACP agent command in Settings → AI connections.")?;
    Ok((program, words.collect()))
}

impl AcpAdapter {
    fn command(&self) -> AgentSessionResult<(PathBuf, Vec<String>)> {
        let (name, args) = split(&self.command.read().unwrap())?;
        let mut candidates = Vec::new();
        if Path::new(&name).is_absolute() {
            candidates.push(PathBuf::from(&name));
        } else if Path::new(&name).components().count() == 1 {
            for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .filter(|p| p.is_absolute())
            {
                cli_binary::push_candidates(
                    &mut candidates,
                    &dir,
                    &name,
                    cli_binary::HostOs::current(),
                );
            }
        }
        let program = candidates
            .into_iter()
            .find(|p| cli_binary::is_executable(p))
            .ok_or_else(|| {
                format!("ACP agent program '{name}' was not found or is not executable.")
            })?;
        Ok((program, args))
    }

    fn spawn(
        &self,
        cwd: &Path,
        state: &mut State,
        route: Option<SavingsRoute<'_>>,
    ) -> AgentSessionResult<AdapterProcess> {
        let (program, args) = self.command()?;
        let launch = cli_binary::launch_for(&program);
        // Windows implicitly runs unresolved batch files through cmd.exe.
        if cfg!(windows)
            && launch.program.extension().is_some_and(|ext| {
                ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat")
            })
        {
            return Err("Use the ACP executable directly instead of a batch file.".into());
        }
        let mut command = std::process::Command::new(launch.program);
        command.args(launch.args);
        crate::process::hide_console(&mut command);
        crate::exec::configure_process_group(&mut command);
        crate::host_env::apply_to_command(&mut command);
        if let Some(route) = route {
            route.apply(&mut command, |name| env::var(name).ok());
        }
        let child = command
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start ACP agent {}: {e}", program.display()))?;
        let mut process = AdapterProcess::persistent(child, "ACP agent")?;
        process.track_family()?;
        state.cwd = cwd.to_owned();
        state.client_fs = self.client_fs.load(Ordering::Relaxed);
        state.fs_switch = self.client_fs;
        state.client_terminal = self.client_terminal.load(Ordering::Relaxed);
        state.terminal_switch = self.client_terminal;
        let fs = state.client_fs;
        let init = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": {"readTextFile": fs, "writeTextFile": fs},
                    "terminal": state.client_terminal
                },
                "clientInfo": {"name": "halv", "version": env!("CARGO_PKG_VERSION")}
            }
        });
        if let Err(error) = writeln!(process.stdin.as_mut().unwrap(), "{init}") {
            process.stop();
            return Err(format!("Failed to initialize ACP agent: {error}"));
        }
        Ok(process)
    }
}

/// The Halv Engine port and session prefix of an ACP agent. There is none
/// while the engine is off, and the agent then keeps its environment as is.
#[derive(Clone, Copy)]
struct SavingsRoute<'a> {
    port: u16,
    project: &'a str,
    claude_subscription_proxy: bool,
}

const OPENAI_DEFAULT_BASE_URL: &str = "https://api.openai.com/v1";

impl SavingsRoute<'_> {
    /// Points the Anthropic and OpenAI formats of the agent at the engine, as
    /// the Claude and Codex lanes do. `inherited` reads the environment that
    /// the agent would get without Halv.
    fn apply(
        self,
        command: &mut std::process::Command,
        inherited: impl Fn(&str) -> Option<String>,
    ) {
        // Halv cannot tell whether the agent signs in with a Claude
        // subscription, so without an Anthropic key it routes that format only
        // when the user opted the subscription into the engine.
        let anthropic_key = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]
            .iter()
            .any(|name| inherited(name).is_some_and(|value| !value.trim().is_empty()));
        if anthropic_key || self.claude_subscription_proxy {
            let upstream =
                super::claude::anthropic_upstream(inherited("ANTHROPIC_BASE_URL").as_deref());
            super::claude::apply_anthropic_route(command, Some(self.port), self.project, &upstream);
            command.env(
                "ANTHROPIC_CUSTOM_HEADERS",
                custom_headers(inherited("ANTHROPIC_CUSTOM_HEADERS").as_deref(), &upstream),
            );
        }
        // The engine sends the OpenAI format only to its own OpenAI target, so
        // an agent with another OpenAI base URL keeps going there direct.
        let openai = inherited("OPENAI_BASE_URL").unwrap_or_default();
        let openai = openai.trim().trim_end_matches('/');
        if openai.is_empty() || openai == OPENAI_DEFAULT_BASE_URL {
            command.env(
                "OPENAI_BASE_URL",
                super::codex::headroom_openai_base_url(self.port, self.project),
            );
        }
        command.env("HEADROOM_PROJECT", self.project);
    }
}

/// The user's `ANTHROPIC_CUSTOM_HEADERS` lines with the engine upstream added.
/// A line of the user for the same header gives way to the one of Halv.
fn custom_headers(user: Option<&str>, upstream: &str) -> String {
    let mut lines = user
        .unwrap_or_default()
        .lines()
        .filter(|line| {
            let name = line.split(':').next().unwrap_or_default().trim();
            !line.trim().is_empty() && !name.eq_ignore_ascii_case("X-Headroom-Base-Url")
        })
        .collect::<Vec<_>>();
    let halv = format!("X-Headroom-Base-Url: {upstream}");
    lines.push(&halv);
    lines.join("\n")
}

/// One mode the agent announced in session/new or session/load.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpMode {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// The modes of the agent itself (`modes` of session/new or session/load), not the access that
/// Halv applies. `revision` grows with each change, so the window keeps the
/// newest state when a session list and an event cross.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModes {
    pub current_mode_id: String,
    pub available_modes: Vec<AcpMode>,
    pub revision: u64,
}

impl AcpModes {
    /// None when the agent announced no modes or a current mode it did not list.
    fn parse(value: &Value) -> Option<Self> {
        let available_modes = value["availableModes"]
            .as_array()?
            .iter()
            .filter_map(|mode| {
                let id = mode["id"].as_str().filter(|id| !id.is_empty())?;
                Some(AcpMode {
                    id: id.to_owned(),
                    name: mode["name"]
                        .as_str()
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .unwrap_or(id)
                        .to_owned(),
                    description: mode["description"]
                        .as_str()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(str::to_owned),
                })
            })
            .collect::<Vec<_>>();
        let current_mode_id = value["currentModeId"].as_str()?.to_owned();
        available_modes
            .iter()
            .any(|mode| mode.id == current_mode_id)
            .then_some(Self {
                current_mode_id,
                available_modes,
                revision: 1,
            })
    }

    /// False when the mode is already current or the agent never listed it.
    fn switch_to(&mut self, id: &str) -> bool {
        if self.current_mode_id == id || !self.available_modes.iter().any(|mode| mode.id == id) {
            return false;
        }
        self.current_mode_id = id.to_owned();
        self.revision += 1;
        true
    }
}

/// The ids of session/set_mode requests start far above the prompt ids, so a
/// mode change never answers for a prompt or the other way round.
const MODE_REQUEST_IDS: u64 = 1 << 40;

/// What a session/set_mode request sends back to the window that asked.
pub(super) type ModeReply = mpsc::Receiver<Result<(), String>>;

pub(super) struct State {
    pub(super) init: CodexInitState,
    cwd: PathBuf,
    mode: CanonicalMode,
    /// The session announced fs/read_text_file and fs/write_text_file.
    client_fs: bool,
    /// The live acpClientFs flag. Off, the announced methods answer an error.
    fs_switch: &'static AtomicBool,
    /// The session announced the terminal/* methods.
    client_terminal: bool,
    /// The live acpClientTerminal flag. Off, terminal/create answers an error
    /// and the running commands die.
    terminal_switch: &'static AtomicBool,
    pub(super) terminals: Arc<terminal::Terminals>,
    /// The MCP servers that session/new and session/load hand to the agent.
    mcp_servers: Vec<Value>,
    /// The agent session of the conversation, saved from an earlier launch.
    pub(super) resume: Option<String>,
    /// The agent can open a saved session again.
    loads_sessions: bool,
    /// The session that session/load is opening. It becomes `session` only
    /// when the load answers, so the history that the agent replays meanwhile
    /// is not shown again: the conversation already has it.
    loading: Option<String>,
    /// The conversation had a saved session, but session/new started over
    /// without its context: the agent cannot load sessions or the load failed.
    context_lost: bool,
    session: Option<String>,
    request: u64,
    pending: bool,
    pub(super) failure: Option<String>,
    modes: Option<AcpModes>,
    /// session/set_mode requests waiting for the agent, by request id.
    mode_requests: HashMap<u64, (String, mpsc::Sender<Result<(), String>>)>,
    next_mode_request: u64,
}

impl Drop for State {
    fn drop(&mut self) {
        self.terminals.kill_all();
    }
}

/// `cancelled` means the whole prompt turn was cancelled, so a single tool is
/// refused by selecting the agent's one-off reject option. `reject_always`
/// is never picked: it would persist a choice the user never made.
fn decline(params: &Value) -> Value {
    params["options"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|option| option["kind"] == "reject_once")
        .and_then(|option| option.get("optionId"))
        .map_or_else(
            || json!({"outcome": "cancelled"}),
            |id| json!({"outcome": "selected", "optionId": id}),
        )
}

/// The most a read sends back. The agent asks for a part with line and limit.
const READ_MAX_BYTES: u64 = 10 * 1024 * 1024;
const INVALID_REQUEST: i64 = -32600;
const INVALID_PARAMS: i64 = -32602;
const INTERNAL_ERROR: i64 = -32603;
const RESOURCE_NOT_FOUND: i64 = -32002;
const TERMINAL_METHODS: [&str; 5] = [
    "terminal/create",
    "terminal/output",
    "terminal/wait_for_exit",
    "terminal/kill",
    "terminal/release",
];

#[derive(Debug, PartialEq)]
struct FsError {
    code: i64,
    message: String,
}

impl FsError {
    fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Resolves an absolute path of the agent to the real path inside `root`.
/// Symlinks are followed before the check, so a link that leaves the project
/// is refused like `..`. A path that does not exist yet resolves through its
/// nearest existing parent, which must also be inside the project.
fn resolve_in_root(root: &Path, raw: &str) -> Result<PathBuf, FsError> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(FsError::new(INVALID_PARAMS, "The path must be absolute."));
    }
    if path.components().any(|c| c == Component::ParentDir) {
        return Err(FsError::new(
            INVALID_PARAMS,
            "The path must not contain '..'.",
        ));
    }
    let root = root.canonicalize().map_err(|e| {
        FsError::new(
            INTERNAL_ERROR,
            format!("The project folder is not available: {e}"),
        )
    })?;
    let mut existing = path;
    let mut missing = Vec::new();
    while fs::symlink_metadata(existing).is_err() {
        let (Some(parent), Some(name)) = (existing.parent(), existing.file_name()) else {
            break;
        };
        missing.push(name);
        existing = parent;
    }
    let mut resolved = existing.canonicalize().map_err(|_| outside_root())?;
    resolved.extend(missing.into_iter().rev());
    if resolved.starts_with(&root) {
        Ok(resolved)
    } else {
        Err(outside_root())
    }
}

fn outside_root() -> FsError {
    FsError::new(
        INVALID_PARAMS,
        "The path is outside the project folder of this session.",
    )
}

/// Files that control execution or approval: version control internals and
/// hooks, agent and editor settings, and MCP configuration. The protocol asks
/// the client to get the user's approval before writing them, and Halv does
/// not grant permissions to ACP agents yet.
fn needs_approval(relative: &Path) -> bool {
    const ANYWHERE: &[&str] = &[".git", ".hg", ".svn", ".jj", ".mcp.json", ".envrc"];
    const TOP_LEVEL: &[&str] = &[
        ".claude",
        ".codex",
        ".gemini",
        ".cursor",
        ".vscode",
        ".idea",
        ".zed",
        ".halv",
        ".husky",
        ".githooks",
        ".lefthook",
        "lefthook.yml",
        "lefthook.yaml",
        ".lefthook.yml",
        ".lefthook.yaml",
        "lefthook-local.yml",
        "lefthook-local.yaml",
        ".lefthook-local.yml",
        ".lefthook-local.yaml",
        ".pre-commit-config.yaml",
    ];
    let names = relative
        .components()
        .filter_map(|c| match c {
            Component::Normal(name) => Some(fold_name(stream_owner(&name.to_string_lossy()))),
            _ => None,
        })
        .collect::<Vec<_>>();
    let is = |name: &str, list: &[&str]| list.contains(&name);
    names.iter().any(|name| is(name, ANYWHERE))
        || names.first().is_some_and(|name| is(name, TOP_LEVEL))
}

/// NTFS opens `name:stream` and `name::$DATA` as a stream of `name`, so only
/// the part before the first colon names the file being written.
fn stream_owner(name: &str) -> &str {
    name.split(':').next().unwrap_or(name)
}

/// A colon past the drive letter names an NTFS alternate data stream, which
/// would write somewhere other than the file the agent named. The whole string
/// is checked: on Windows `a:hidden` parses as the drive `A:`, so no component
/// would hold the colon. A path relative to the project never has a drive.
fn names_ntfs_stream(relative: &Path) -> bool {
    relative.as_os_str().to_string_lossy().contains(':')
}

/// A file name as a case-insensitive file system may match it. APFS and NTFS
/// fold Unicode case, so `ſ` (U+017F) opens `s`, the Kelvin sign opens `k` and
/// `ﬁ` opens `fi`; HFS+ also skips invisible format characters, and Windows
/// drops trailing dots and spaces. Folding more than a file system does only
/// declines more writes.
fn fold_name(name: &str) -> String {
    let folded = name
        .chars()
        .filter(|c| {
            !matches!(c,
                '\u{00AD}' | '\u{034F}' | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}' | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}')
        })
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .collect::<String>();
    folded.trim_end_matches(['.', ' ']).to_owned()
}

fn optional_count(params: &Value, key: &str, min: u64) -> Result<Option<usize>, FsError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .filter(|n| *n >= min)
            .map(|n| Some(usize::try_from(n).unwrap_or(usize::MAX)))
            .ok_or_else(|| {
                FsError::new(
                    INVALID_PARAMS,
                    format!("'{key}' must be a whole number of at least {min}."),
                )
            }),
    }
}

/// `line` is 1-based. Each line keeps its own line ending.
fn slice_lines(text: &str, line: Option<usize>, limit: Option<usize>) -> String {
    if line.is_none() && limit.is_none() {
        return text.to_owned();
    }
    let lines = text.split_inclusive('\n').skip(line.map_or(0, |l| l - 1));
    lines.take(limit.unwrap_or(usize::MAX)).collect()
}

fn read_text_file(root: &Path, params: &Value) -> Result<Value, FsError> {
    let raw = params["path"]
        .as_str()
        .ok_or_else(|| FsError::new(INVALID_PARAMS, "'path' is required."))?;
    let line = optional_count(params, "line", 1)?;
    let limit = optional_count(params, "limit", 0)?;
    let path = resolve_in_root(root, raw)?;
    let metadata = fs::metadata(&path)
        .map_err(|_| FsError::new(RESOURCE_NOT_FOUND, format!("File not found: {raw}")))?;
    if !metadata.is_file() {
        return Err(FsError::new(INVALID_PARAMS, format!("Not a file: {raw}")));
    }
    if metadata.len() > READ_MAX_BYTES {
        return Err(FsError::new(
            INVALID_PARAMS,
            format!("The file is larger than {READ_MAX_BYTES} bytes."),
        ));
    }
    let bytes = fs::read(&path)
        .map_err(|e| FsError::new(INTERNAL_ERROR, format!("Failed to read {raw}: {e}")))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| FsError::new(INVALID_PARAMS, format!("Not a UTF-8 text file: {raw}")))?;
    Ok(json!({"content": slice_lines(&text, line, limit)}))
}

/// The sandbox of an ACP command in each access mode, as the native chat runs
/// a command that changes files (`shell_sandbox_mode` in chat/mod.rs): only
/// Full access runs without one. Ask and read-only sessions need the user's
/// approval for each command, and Halv cannot ask for it yet, so None.
fn terminal_sandbox(mode: CanonicalMode) -> Option<crate::exec::SandboxMode> {
    use crate::exec::SandboxMode;
    match mode {
        CanonicalMode::Ask | CanonicalMode::ReadOnly => None,
        CanonicalMode::OnRequest | CanonicalMode::OnFailure => Some(SandboxMode::WorkspaceWrite),
        CanonicalMode::Never => Some(SandboxMode::ReadOnly),
        CanonicalMode::SkipAll => Some(SandboxMode::DangerFullAccess),
    }
}

impl State {
    /// No prompt, mode change or command is in progress, and the agent can
    /// load the session again.
    pub(super) fn is_idle_and_resumable(&self) -> bool {
        self.loads_sessions
            && !self.pending
            && self.mode_requests.is_empty()
            && !self.terminals.any_running()
    }

    fn file_request(
        &self,
        method: &str,
        params: &Value,
        out: &mut ParsedTurn,
    ) -> Result<Value, FsError> {
        if self.session.is_none() || params["sessionId"].as_str() != self.session.as_deref() {
            return Err(FsError::new(INVALID_PARAMS, "Unknown session."));
        }
        if !self.fs_switch.load(Ordering::Relaxed) {
            return Err(FsError::new(
                INVALID_REQUEST,
                "File access for ACP agents was turned off in Halv.",
            ));
        }
        if method == "fs/read_text_file" {
            return read_text_file(&self.cwd, params);
        }
        let raw = params["path"]
            .as_str()
            .ok_or_else(|| FsError::new(INVALID_PARAMS, "'path' is required."))?;
        let content = params["content"]
            .as_str()
            .ok_or_else(|| FsError::new(INVALID_PARAMS, "'content' must be text."))?;
        let path = resolve_in_root(&self.cwd, raw)?;
        let root = self.cwd.canonicalize().map_err(|_| outside_root())?;
        let relative = path.strip_prefix(&root).map_err(|_| outside_root())?;
        if self.mode == CanonicalMode::ReadOnly || needs_approval(relative) {
            out.events.push(AgentEvent::TextDelta {
                text: format!("\n\nThe ACP agent asked to write {}. Halv does not grant permissions to ACP agents yet, so the request was declined.\n\n", relative.display()),
            });
            return Err(FsError::new(
                INVALID_PARAMS,
                "The user did not approve this write.",
            ));
        }
        if cfg!(windows) && names_ntfs_stream(relative) {
            return Err(FsError::new(
                INVALID_PARAMS,
                "The path must not name an NTFS stream (':').",
            ));
        }
        if path.is_dir() {
            return Err(FsError::new(INVALID_PARAMS, format!("Not a file: {raw}")));
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                FsError::new(
                    INTERNAL_ERROR,
                    format!("Failed to create the folder of {raw}: {e}"),
                )
            })?;
        }
        fs::write(&path, content)
            .map_err(|e| FsError::new(INTERNAL_ERROR, format!("Failed to write {raw}: {e}")))?;
        Ok(json!({}))
    }

    /// Ok(None) means terminal/wait_for_exit answers when the command exits.
    fn terminal_request(
        &self,
        method: &str,
        params: &Value,
        id: &Value,
        out: &mut ParsedTurn,
    ) -> Result<Option<Value>, FsError> {
        if self.session.is_none() || params["sessionId"].as_str() != self.session.as_deref() {
            return Err(FsError::new(INVALID_PARAMS, "Unknown session."));
        }
        let terminals = &self.terminals;
        match method {
            "terminal/create" => {
                let request = terminal::Request::parse(&self.cwd, params)?;
                let Some(sandbox) = terminal_sandbox(self.mode) else {
                    let shown = terminal::display_command(&request.command, &request.args);
                    out.events.push(AgentEvent::TextDelta {
                        text: format!("\n\nThe ACP agent asked to run `{shown}`. Halv does not grant permissions to ACP agents yet, so the request was declined.\n\n"),
                    });
                    return Err(FsError::new(
                        INVALID_PARAMS,
                        "The user did not approve this command.",
                    ));
                };
                let roots = crate::exec::WorkspaceRoots::for_cwd(&self.cwd);
                terminals
                    .create(request, sandbox, &roots, self.terminal_switch)
                    .map(Some)
            }
            "terminal/output" => terminals.output(params).map(Some),
            "terminal/wait_for_exit" => terminals.wait_for_exit(params, id),
            "terminal/kill" => terminals.kill(params).map(Some),
            _ => terminals.release(params).map(Some),
        }
    }

    fn parse(&mut self, msg: Value, out: &mut ParsedTurn) -> AgentSessionResult<()> {
        let params = &msg["params"];
        if let Some(method) = msg["method"].as_str() {
            if let Some(id) = msg.get("id") {
                let answer = |result: Result<Value, FsError>| match result {
                    Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
                    Err(FsError { code, message }) => {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
                    }
                };
                let reply = if method == "session/request_permission" {
                    let title = params["toolCall"]["title"].as_str().unwrap_or("a tool");
                    out.events.push(AgentEvent::TextDelta { text: format!("\n\nThe ACP agent asked for permission to run {title}. Halv does not grant permissions to ACP agents yet, so the request was declined.\n\n") });
                    Some(json!({"jsonrpc":"2.0","id":id,"result":{"outcome":decline(params)}}))
                } else if self.client_fs
                    && (method == "fs/read_text_file" || method == "fs/write_text_file")
                {
                    Some(answer(self.file_request(method, params, out)))
                } else if self.client_terminal && TERMINAL_METHODS.contains(&method) {
                    if method == "terminal/create" && !self.terminal_switch.load(Ordering::Relaxed)
                    {
                        Some(answer(Err(FsError::new(
                            INVALID_REQUEST,
                            "Commands for ACP agents were turned off in Halv.",
                        ))))
                    } else {
                        self.terminal_request(method, params, id, out)
                            .transpose()
                            .map(answer)
                    }
                } else {
                    Some(
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
                    )
                };
                out.responses.extend(reply.map(|reply| reply.to_string()));
            } else if method == "session/update"
                && self.session.is_some()
                && params["sessionId"].as_str() == self.session.as_deref()
            {
                let update = &params["update"];
                // The agent may change its own mode at any time, also between turns.
                if update["sessionUpdate"] == "current_mode_update" {
                    if let (Some(modes), Some(id)) =
                        (self.modes.as_mut(), update["currentModeId"].as_str())
                    {
                        if modes.switch_to(id) {
                            out.events.push(AgentEvent::AcpModesChanged {
                                modes: modes.clone(),
                            });
                        }
                    }
                } else if self.pending {
                    out.events.extend(session_update(&self.cwd, update));
                }
            }
            return Ok(());
        }
        if let Some((mode, reply)) = msg["id"]
            .as_u64()
            .and_then(|id| self.mode_requests.remove(&id))
        {
            let result = match msg.get("error") {
                Some(error) => Err(error["message"]
                    .as_str()
                    .unwrap_or("the request failed")
                    .to_owned()),
                None => {
                    if let Some(modes) = self.modes.as_mut() {
                        if modes.switch_to(&mode) {
                            out.events.push(AgentEvent::AcpModesChanged {
                                modes: modes.clone(),
                            });
                        }
                    }
                    Ok(())
                }
            };
            // The window may have stopped waiting; the mode still counts.
            let _ = reply.send(result);
            return Ok(());
        }
        if !self.pending || msg["id"].as_u64() != Some(self.request) {
            return Ok(());
        }
        self.pending = false;
        if let (Some(id), Some(error)) = (&self.loading, msg.get("error")) {
            // The agent lost the session or cannot load it: start a new one,
            // and the window says that the earlier context is gone.
            eprintln!(
                "ACP agent could not load session {id}, starting a new one: {}",
                error["message"].as_str().unwrap_or("request failed")
            );
            self.loading = None;
            self.context_lost = true;
            self.request = 3;
            self.pending = true;
            out.responses.push(self.new_session().to_string());
            return Ok(());
        }
        if let Some(error) = msg.get("error") {
            return Err(format!(
                "ACP agent error: {}",
                error["message"].as_str().unwrap_or("request failed")
            ));
        }
        let result = &msg["result"];
        match self.request {
            1 => {
                if result["protocolVersion"] != 1 {
                    return Err(format!(
                        "Unsupported ACP protocol version {}. Halv supports version 1.",
                        result["protocolVersion"]
                    ));
                }
                self.request = 2;
                self.pending = true;
                self.loads_sessions = result["agentCapabilities"]["loadSession"] == true;
                let saved = self.resume.take();
                let resume = saved.clone().filter(|_| self.loads_sessions);
                self.context_lost = saved.is_some() && resume.is_none();
                let open = match resume {
                    Some(id) => {
                        let load = json!({
                            "jsonrpc": "2.0", "id": 2, "method": "session/load",
                            "params": {"sessionId": id, "cwd": self.cwd, "mcpServers": self.mcp_servers}
                        });
                        self.loading = Some(id);
                        load
                    }
                    None => self.new_session(),
                };
                out.responses.push(open.to_string());
            }
            _ if self.session.is_none() => {
                let id = match self.loading.take() {
                    Some(id) => id,
                    None => result["sessionId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or("ACP agent did not return a session ID.")?
                        .to_owned(),
                };
                self.session = Some(id.clone());
                self.modes = AcpModes::parse(&result["modes"]);
                out.events.push(AgentEvent::SessionInit {
                    cli_session_id: id,
                    model: "acp".into(),
                });
                if let Some(modes) = &self.modes {
                    out.events.push(AgentEvent::AcpModesChanged {
                        modes: modes.clone(),
                    });
                }
            }
            _ if result["stopReason"].is_string() => out.events.push(AgentEvent::TurnCompleted {
                usage: Default::default(),
            }),
            _ => return Err("ACP prompt response is missing stopReason.".into()),
        }
        Ok(())
    }
}

impl State {
    /// The session/new request, with the id of the request being answered.
    fn new_session(&self) -> Value {
        json!({
            "jsonrpc": "2.0", "id": self.request, "method": "session/new",
            "params": {"cwd": self.cwd, "mcpServers": self.mcp_servers}
        })
    }

    /// True once, after a saved session was not loaded and the new session
    /// started.
    pub(super) fn take_context_lost(&mut self) -> bool {
        self.session.is_some() && std::mem::take(&mut self.context_lost)
    }

    /// The id and line of the session/set_mode request for `mode`, and where
    /// its answer comes. The current mode changes only when the agent accepts.
    /// Errors are the reason alone; the window says that the agent did not
    /// switch.
    pub(super) fn set_mode(&mut self, mode: &str) -> AgentSessionResult<(u64, String, ModeReply)> {
        if let Some(error) = &self.failure {
            return Err(error.clone());
        }
        let session = self.session.as_deref().ok_or("it has not started yet")?;
        let modes = self.modes.as_ref().ok_or("it announced no modes")?;
        if !modes.available_modes.iter().any(|m| m.id == mode) {
            return Err(format!("it has no mode '{mode}'"));
        }
        let id = MODE_REQUEST_IDS + self.next_mode_request;
        self.next_mode_request += 1;
        let line = json!({
            "jsonrpc": "2.0", "id": id, "method": "session/set_mode",
            "params": {"sessionId": session, "modeId": mode}
        });
        let (sender, reply) = mpsc::channel();
        self.mode_requests.insert(id, (mode.to_owned(), sender));
        Ok((id, line.to_string(), reply))
    }

    /// Drops a set_mode request that never reached the agent.
    pub(super) fn forget_mode_request(&mut self, id: u64) {
        self.mode_requests.remove(&id);
    }
}

/// The chat event of a session/update that Halv shows, if any.
fn session_update(cwd: &Path, update: &Value) -> Option<AgentEvent> {
    let text = || {
        (update["content"]["type"] == "text")
            .then(|| update["content"]["text"].as_str())
            .flatten()
            .map(str::to_owned)
    };
    match update["sessionUpdate"].as_str()? {
        "agent_message_chunk" => text().map(|text| AgentEvent::TextDelta { text }),
        "agent_thought_chunk" => text().map(|text| AgentEvent::AcpThought { text }),
        "tool_call" => tool_call(cwd, update, true),
        "tool_call_update" => tool_call(cwd, update, false),
        "plan" => Some(AgentEvent::AcpPlan {
            entries: update["entries"]
                .as_array()?
                .iter()
                .filter_map(|entry| {
                    Some(AcpPlanEntry {
                        step: entry["content"].as_str()?.to_owned(),
                        status: match entry["status"].as_str()? {
                            status @ ("pending" | "in_progress" | "completed") => status.to_owned(),
                            _ => return None,
                        },
                    })
                })
                .collect(),
        }),
        _ => None,
    }
}

/// The most text output a tool call card gets. The chat keeps less.
const TOOL_OUTPUT_MAX_BYTES: usize = 64 * 1024;

/// A `tool_call` (`created`) or a `tool_call_update`. The spec gives a new
/// call the status pending and the kind other, and an update changes only the
/// fields it has. New `content` replaces the output and the diffs.
fn tool_call(cwd: &Path, update: &Value, created: bool) -> Option<AgentEvent> {
    let call_id = update["toolCallId"].as_str().filter(|id| !id.is_empty())?;
    let field = |key: &str, default: &str| {
        update[key]
            .as_str()
            .or(created.then_some(default))
            .map(str::to_owned)
    };
    let status = match update["status"].as_str() {
        Some("pending") => Some("pending"),
        Some("in_progress") => Some("running"),
        Some("completed") => Some("completed"),
        Some("failed") => Some("failed"),
        _ => created.then_some("pending"),
    };
    let locations = update["locations"].as_array().map(|locations| {
        locations
            .iter()
            .filter_map(|location| {
                let path = project_path(cwd, location["path"].as_str()?);
                Some(match location["line"].as_u64() {
                    Some(line) => format!("{path}:{line}"),
                    None => path,
                })
            })
            .collect()
    });
    let (diff, output) = match update["content"].as_array() {
        Some(content) => {
            let mut diffs = Vec::new();
            let mut texts = Vec::new();
            for item in content {
                match item["type"].as_str() {
                    Some("diff") => diffs.extend(content_diff(cwd, item)),
                    Some("content") if item["content"]["type"] == "text" => {
                        texts.extend(item["content"]["text"].as_str());
                    }
                    _ => {}
                }
            }
            let mut output = texts.join("\n");
            if output.len() > TOOL_OUTPUT_MAX_BYTES {
                let mut cut = output.len() - TOOL_OUTPUT_MAX_BYTES;
                while !output.is_char_boundary(cut) {
                    cut += 1;
                }
                output.drain(..cut);
            }
            (Some(diffs.concat()), Some(output))
        }
        None if created => (Some(String::new()), Some(String::new())),
        None => (None, None),
    };
    Some(AgentEvent::AcpToolCall {
        call_id: call_id.to_owned(),
        title: field("title", ""),
        tool_kind: field("kind", "other"),
        status: status.map(str::to_owned),
        locations: locations.or_else(|| created.then(Vec::new)),
        diff,
        output,
    })
}

/// A path the agent reported, relative to the project when it is inside it.
fn project_path(cwd: &Path, raw: &str) -> String {
    let path = Path::new(raw);
    let canonical = cwd.canonicalize().ok();
    let relative = path
        .strip_prefix(cwd)
        .ok()
        .or_else(|| path.strip_prefix(canonical.as_deref()?).ok());
    match relative {
        Some(relative) if relative.as_os_str().is_empty() => ".".into(),
        Some(relative) => relative.to_string_lossy().replace('\\', "/"),
        None => raw.to_owned(),
    }
}

/// A `diff` content item as a Git diff of one file, as the turn diff shows it.
fn content_diff(cwd: &Path, item: &Value) -> Option<String> {
    let path = item["path"].as_str()?;
    let after = item["newText"].as_str()?;
    let snapshot = crate::exec::apply_patch::FileSnapshot {
        display_path: project_path(cwd, path),
        absolute_path: PathBuf::from(path),
        before: item["oldText"]
            .as_str()
            .map(|text| text.as_bytes().to_vec()),
        after_exists: None,
        after_sha256: None,
    };
    Some(crate::exec::apply_patch::render_file_diff(
        cwd,
        &snapshot,
        Some(after.as_bytes()),
        true,
        false,
        crate::exec::apply_patch::diff_deadline(),
    ))
}

/// The Halv savings MCP server of the session, launched as the Claude and
/// Codex chat sessions launch it: same session ID and database, routing off.
fn savings_launch(
    database_path: &Path,
    project: &str,
) -> Result<crate::savings_mcp::SavingsMcpLaunchConfig, String> {
    crate::savings_mcp::launch_config(
        database_path,
        project,
        None,
        None,
        Default::default(),
        Default::default(),
        false,
        false,
    )
}

/// The savings server in the stdio form of session/new. Without a launch
/// configuration the session starts with no MCP server instead of failing.
fn savings_servers(
    launch: Result<crate::savings_mcp::SavingsMcpLaunchConfig, String>,
) -> Vec<Value> {
    match launch {
        Ok(savings) => vec![json!({
            "name": "halv-savings",
            "command": savings.command,
            "args": savings.args,
            "env": savings
                .env
                .into_iter()
                .map(|(name, value)| json!({"name": name, "value": value}))
                .collect::<Vec<_>>(),
        })],
        Err(error) => {
            eprintln!("ACP session starts without the Halv savings MCP server: {error}");
            Vec::new()
        }
    }
}

impl AgentAdapter for AcpAdapter {
    fn kind(&self) -> AgentKind {
        AgentKind::Acp
    }
    fn probe(&self) -> AgentProbe {
        let command = self.command();
        AgentProbe {
            found: command.is_ok(),
            binary: command.as_ref().ok().map(|(p, _)| p.display().to_string()),
            version: None,
            error: command.err(),
        }
    }
    fn binary(&self) -> Option<PathBuf> {
        self.command().ok().map(|(p, _)| p)
    }
    fn permission_flags(&self, _: CanonicalMode) -> AgentSessionResult<PermissionFlags> {
        Ok(PermissionFlags::empty())
    }
    fn login_launch_spec(&self) -> AgentSessionResult<LaunchSpec> {
        Err("ACP agents sign in on their own.".into())
    }
    fn interactive_launch_spec(
        &self,
        _: &InteractiveLaunchContext<'_>,
    ) -> AgentSessionResult<LaunchSpec> {
        Err("ACP agents do not have a terminal UI.".into())
    }
    fn supports_nested_codex_home(&self, _: bool) -> bool {
        false
    }
    fn accepts_initial_prompt(&self) -> bool {
        false
    }
    fn start(
        &self,
        ctx: &LaunchContext<'_>,
        state: &mut AdapterState,
    ) -> AgentSessionResult<AdapterProcess> {
        let AdapterState::Acp(state) = state else {
            return Err("Invalid ACP state".into());
        };
        state.mcp_servers = savings_servers(savings_launch(ctx.savings_database_path, ctx.project));
        state.resume = ctx.resume_cli_session_id.map(str::to_owned);
        let route = ctx.proxy_port.map(|port| SavingsRoute {
            port,
            project: ctx.project,
            claude_subscription_proxy: ctx.claude_subscription_proxy,
        });
        self.spawn(ctx.cwd, state, route)
    }
    fn new_state(&self, _: bool, mode: CanonicalMode, started: Instant, _: bool) -> AdapterState {
        AdapterState::Acp(State {
            init: CodexInitState::new(started),
            cwd: PathBuf::new(),
            mode,
            client_fs: false,
            fs_switch: self.client_fs,
            client_terminal: false,
            terminal_switch: self.client_terminal,
            terminals: Arc::default(),
            mcp_servers: Vec::new(),
            resume: None,
            loads_sessions: false,
            loading: None,
            context_lost: false,
            session: None,
            request: 1,
            pending: true,
            failure: None,
            modes: None,
            mode_requests: HashMap::new(),
            next_mode_request: 0,
        })
    }
    fn parse_line(&self, state: &mut AdapterState, line: &str) -> ParsedTurn {
        let mut out = ParsedTurn::default();
        if let (AdapterState::Acp(state), Ok(msg)) = (state, serde_json::from_str::<Value>(line)) {
            if msg["jsonrpc"] == "2.0" {
                if let Err(message) = state.parse(msg, &mut out) {
                    // With a session, only the answer to a prompt can fail.
                    out.events.push(if state.session.is_some() {
                        AgentEvent::TurnFailed { message }
                    } else {
                        state.failure = Some(message.clone());
                        state.init.mark_failed();
                        AgentEvent::ProtocolError { message }
                    });
                }
            }
        }
        out
    }
    fn encode_user_message(
        &self,
        state: &mut AdapterState,
        text: &str,
        turn: TurnKind<'_>,
    ) -> AgentSessionResult<Option<String>> {
        let AdapterState::Acp(state) = state else {
            return Err("Invalid ACP state".into());
        };
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if matches!(turn, TurnKind::Start { .. })
            && matches!(
                state.init.queue_message(text)?,
                CodexMessageDisposition::Queued
            )
        {
            return Ok(None);
        }
        if state.pending || matches!(turn, TurnKind::Steer { .. }) {
            return Err("An ACP prompt is already running.".into());
        }
        let id = state
            .session
            .as_deref()
            .ok_or("ACP agent has not initialized.")?;
        state.request += 1;
        state.pending = true;
        let prompt = json!({
            "jsonrpc": "2.0", "id": state.request, "method": "session/prompt",
            "params": {"sessionId": id, "prompt": [{"type": "text", "text": text}]}
        });
        Ok(Some(prompt.to_string()))
    }
    fn encode_interrupt(
        &self,
        state: &mut AdapterState,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Option<String> {
        let AdapterState::Acp(state) = state else {
            return None;
        };
        let id = state.session.as_ref()?;
        state.pending.then(|| {
            json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}}).to_string()
        })
    }
}

pub(super) fn exit_event(
    state: &mut AdapterState,
    code: Option<i32>,
    tail: &str,
) -> Option<AgentEvent> {
    let AdapterState::Acp(state) = state else {
        return None;
    };
    if state.failure.is_some() {
        return None;
    }
    let status = code
        .map(|c| format!(" with status {c}"))
        .unwrap_or_default();
    let message = format!("ACP agent exited{status}.\n{}", tail.trim())
        .trim()
        .to_owned();
    state.failure = Some(message.clone());
    (state.pending || code != Some(0)).then_some(AgentEvent::ProtocolError { message })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::{
        io::{BufRead, BufReader},
        sync::{Arc, Mutex},
    };
    use std::{
        sync::mpsc,
        thread,
        time::{Duration, SystemTime},
    };

    /// A feature flag of its own, so tests never touch the shared one.
    fn flag(on: bool) -> &'static AtomicBool {
        Box::leak(Box::new(AtomicBool::new(on)))
    }

    fn initial() -> AdapterState {
        ADAPTER.new_state(false, CanonicalMode::Ask, Instant::now(), true)
    }

    fn project(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = env::temp_dir().join(format!("halv-acp-{label}-{}-{nonce}", std::process::id()));
        fs::create_dir_all(base.join("project/src")).unwrap();
        fs::write(base.join("outside.txt"), "secret\n").unwrap();
        fs::write(base.join("project/src/main.rs"), "one\ntwo\nthree\nfour").unwrap();
        base.canonicalize().unwrap()
    }

    /// A state past session/new in `base/project`, as spawn leaves it.
    fn fs_session(base: &Path, client_fs: bool, mode: CanonicalMode) -> AdapterState {
        let mut state = ADAPTER.new_state(false, mode, Instant::now(), true);
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.cwd = base.join("project");
        inner.client_fs = client_fs;
        inner.fs_switch = flag(client_fs);
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc"}}"#,
        );
        state
    }

    fn call(state: &mut AdapterState, method: &str, params: Value) -> (Value, Vec<AgentEvent>) {
        let request = json!({"jsonrpc":"2.0","id":7,"method":method,"params":params});
        let out = ADAPTER.parse_line(state, &request.to_string());
        let [reply] = &out.responses[..] else {
            panic!("{out:?}")
        };
        let reply = serde_json::from_str::<Value>(reply).unwrap();
        assert_eq!(reply["id"], 7);
        (reply, out.events)
    }

    fn error_code(reply: &Value) -> i64 {
        assert!(reply.get("result").is_none(), "{reply}");
        reply["error"]["code"].as_i64().unwrap()
    }

    const MAIN_RS: &str = "one\ntwo\nthree\nfour";

    #[test]
    fn read_text_file_returns_the_whole_file_or_the_requested_lines() {
        let base = project("read");
        let mut state = fs_session(&base, true, CanonicalMode::Ask);
        let file = base.join("project/src/main.rs");
        let path = file.to_str().unwrap();
        for (params, expected) in [
            (json!({"sessionId":"abc","path":path}), MAIN_RS),
            (
                json!({"sessionId":"abc","path":path,"line":2}),
                "two\nthree\nfour",
            ),
            (
                json!({"sessionId":"abc","path":path,"line":2,"limit":2}),
                "two\nthree\n",
            ),
            (json!({"sessionId":"abc","path":path,"limit":1}), "one\n"),
            (json!({"sessionId":"abc","path":path,"line":9}), ""),
            (
                json!({"sessionId":"abc","path":path,"line":null,"limit":0}),
                "",
            ),
        ] {
            let (reply, events) = call(&mut state, "fs/read_text_file", params);
            assert_eq!(reply["result"], json!({ "content": expected }));
            assert!(events.is_empty());
        }
        let folder = base.join("project/src");
        let missing = base.join("project/missing.rs");
        for (params, code) in [
            (
                json!({"sessionId":"abc","path":path,"line":0}),
                INVALID_PARAMS,
            ),
            (
                json!({"sessionId":"abc","path":path,"limit":-1}),
                INVALID_PARAMS,
            ),
            (
                json!({"sessionId":"abc","path":"src/main.rs"}),
                INVALID_PARAMS,
            ),
            (json!({"sessionId":"abc"}), INVALID_PARAMS),
            (json!({"sessionId":"other","path":path}), INVALID_PARAMS),
            (json!({"sessionId":"abc","path":folder}), INVALID_PARAMS),
            (
                json!({"sessionId":"abc","path":missing}),
                RESOURCE_NOT_FOUND,
            ),
        ] {
            let (reply, _) = call(&mut state, "fs/read_text_file", params);
            assert_eq!(error_code(&reply), code, "{reply}");
        }
        let binary = base.join("project/binary");
        fs::write(&binary, [0xff, 0xfe, 0]).unwrap();
        let (reply, _) = call(
            &mut state,
            "fs/read_text_file",
            json!({"sessionId":"abc","path":binary}),
        );
        assert!(reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("UTF-8"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn write_text_file_creates_and_replaces_files_inside_the_project() {
        let base = project("write");
        let mut state = fs_session(&base, true, CanonicalMode::OnRequest);
        let existing = base.join("project/src/main.rs");
        let created = base.join("project/new/deep/file.txt");
        for (path, content) in [(&existing, "replaced\n"), (&created, "created")] {
            let (reply, events) = call(
                &mut state,
                "fs/write_text_file",
                json!({"sessionId":"abc","path":path,"content":content}),
            );
            assert_eq!(reply["result"], json!({}));
            assert!(events.is_empty());
            assert_eq!(fs::read_to_string(path).unwrap(), content);
        }
        let folder = base.join("project/src");
        for params in [
            json!({"sessionId":"abc","path":existing}),
            json!({"sessionId":"abc","path":existing,"content":1}),
            json!({"sessionId":"abc","path":"relative.txt","content":"x"}),
            json!({"sessionId":"abc","path":folder,"content":"x"}),
            json!({"sessionId":"other","path":existing,"content":"x"}),
        ] {
            let (reply, _) = call(&mut state, "fs/write_text_file", params);
            assert_eq!(error_code(&reply), INVALID_PARAMS, "{reply}");
        }
        assert_eq!(fs::read_to_string(&existing).unwrap(), "replaced\n");
        assert!(folder.is_dir());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn file_methods_refuse_paths_outside_the_project() {
        let base = project("outside");
        let mut state = fs_session(&base, true, CanonicalMode::SkipAll);
        let escapes = vec![
            base.join("outside.txt"),
            base.join("project/../outside.txt"),
            base.join("project/src/../../outside.txt"),
            base.join("sibling/new.txt"),
            PathBuf::from("/etc/hosts"),
        ];
        #[cfg(unix)]
        let escapes = {
            use std::os::unix::fs::symlink;
            symlink(base.join("outside.txt"), base.join("project/link.txt")).unwrap();
            symlink(&base, base.join("project/up")).unwrap();
            symlink(base.join("gone.txt"), base.join("project/dangling.txt")).unwrap();
            let links = vec![
                base.join("project/link.txt"),
                base.join("project/up/outside.txt"),
                base.join("project/up/new.txt"),
                base.join("project/dangling.txt"),
            ];
            [escapes, links].concat()
        };
        for path in &escapes {
            let (read, _) = call(
                &mut state,
                "fs/read_text_file",
                json!({"sessionId":"abc","path":path}),
            );
            let (write, events) = call(
                &mut state,
                "fs/write_text_file",
                json!({"sessionId":"abc","path":path,"content":"changed"}),
            );
            for reply in [read, write] {
                assert_eq!(error_code(&reply), INVALID_PARAMS, "{}", path.display());
            }
            assert!(events.is_empty(), "{}", path.display());
        }
        assert_eq!(
            fs::read_to_string(base.join("outside.txt")).unwrap(),
            "secret\n"
        );
        for created in ["sibling", "gone.txt", "new.txt"] {
            assert!(!base.join(created).exists(), "{created}");
        }
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn writes_that_need_approval_are_declined() {
        let base = project("approval");
        let mut state = fs_session(&base, true, CanonicalMode::SkipAll);
        for relative in [
            ".git/hooks/pre-commit",
            "vendor/lib/.git/config",
            ".claude/settings.json",
            ".CODEX/config.toml",
            ".vscode/tasks.json",
            ".husky/pre-push",
            "sub/.mcp.json",
            ".envrc",
            ".curſor/mcp.json",
            "sub/.mcp.jſon",
            ".vſcode/tasks.json",
            ".githooKs/pre-commit",
            ".GIT\u{200C}/config",
            ".git./config",
            ".pre-commit-conﬁg.yaml",
            "lefthook.yml",
            ".lefthook/pre-commit/run.sh",
            ".mcp.json::$DATA",
            "sub/.mcp.json:hidden",
            ".vscode/tasks.json:x",
            ".git:foo/config",
            ".ENVRC:$DATA",
        ] {
            let path = base.join("project").join(relative);
            let (reply, events) = call(
                &mut state,
                "fs/write_text_file",
                json!({"sessionId":"abc","path":path,"content":"x"}),
            );
            assert_eq!(error_code(&reply), INVALID_PARAMS, "{relative}");
            let shown = relative
                .split('/')
                .collect::<PathBuf>()
                .display()
                .to_string();
            assert!(
                matches!(&events[..], [AgentEvent::TextDelta { text }] if text.contains("declined") && text.contains(&shown)),
                "{events:?}"
            );
            assert!(!path.exists(), "{relative}");
        }
        let notes = base.join("project/docs/.github-notes.md");
        let (reply, _) = call(
            &mut state,
            "fs/write_text_file",
            json!({"sessionId":"abc","path":notes,"content":"ok"}),
        );
        assert_eq!(reply["result"], json!({}));

        let mut read_only = fs_session(&base, true, CanonicalMode::ReadOnly);
        let file = base.join("project/src/main.rs");
        let (reply, events) = call(
            &mut read_only,
            "fs/write_text_file",
            json!({"sessionId":"abc","path":file,"content":"x"}),
        );
        assert_eq!(error_code(&reply), INVALID_PARAMS);
        assert!(
            matches!(&events[..], [AgentEvent::TextDelta { text }] if text.contains("declined"))
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), MAIN_RS);
        let (reply, _) = call(
            &mut read_only,
            "fs/read_text_file",
            json!({"sessionId":"abc","path":file}),
        );
        assert_eq!(reply["result"]["content"], MAIN_RS);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn file_methods_are_not_found_when_the_flag_is_off() {
        let base = project("flag-off");
        let mut state = fs_session(&base, false, CanonicalMode::SkipAll);
        let file = base.join("project/src/main.rs");
        for (method, params) in [
            ("fs/read_text_file", json!({"sessionId":"abc","path":file})),
            (
                "fs/write_text_file",
                json!({"sessionId":"abc","path":file,"content":"x"}),
            ),
        ] {
            let (reply, events) = call(&mut state, method, params);
            assert_eq!(
                reply["error"],
                json!({"code":-32601,"message":"Method not found"})
            );
            assert!(events.is_empty());
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), MAIN_RS);
        fs::remove_dir_all(base).unwrap();
    }

    /// A session with the terminal methods and the receiver of what its
    /// terminals send late.
    fn terminal_session(
        base: &Path,
        mode: CanonicalMode,
    ) -> (AdapterState, mpsc::Receiver<terminal::Late>) {
        let mut state = fs_session(base, false, mode);
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.client_terminal = true;
        inner.terminal_switch = flag(true);
        let (sink, late) = mpsc::channel();
        inner.terminals.set_sink(sink);
        (state, late)
    }

    fn create(state: &mut AdapterState, params: Value) -> String {
        let (reply, events) = call(state, "terminal/create", params);
        assert!(events.is_empty(), "{events:?}");
        reply["result"]["terminalId"].as_str().unwrap().to_owned()
    }

    fn terminal_call(state: &mut AdapterState, method: &str, terminal: &str) -> Value {
        call(
            state,
            method,
            json!({"sessionId":"abc","terminalId":terminal}),
        )
        .0
    }

    /// Calls terminal/wait_for_exit and returns its result with the card
    /// events of the terminal, up to its end.
    fn wait(
        state: &mut AdapterState,
        late: &mpsc::Receiver<terminal::Late>,
        terminal: &str,
    ) -> (Value, Vec<AgentEvent>) {
        let request = json!({"jsonrpc":"2.0","id":"w","method":"terminal/wait_for_exit","params":{"sessionId":"abc","terminalId":terminal}});
        let out = ADAPTER.parse_line(state, &request.to_string());
        assert!(out.events.is_empty());
        let mut reply = out.responses.first().cloned();
        let mut events = Vec::new();
        loop {
            match late
                .recv_timeout(Duration::from_secs(5))
                .expect("the terminal did not finish")
            {
                terminal::Late::Reply(line) => {
                    assert!(reply.replace(line).is_none());
                }
                terminal::Late::Event(event) => {
                    let done = matches!(&event, AgentEvent::CommandFinished { call_id, .. } if call_id == terminal);
                    events.push(event);
                    if done {
                        break;
                    }
                }
            }
        }
        let reply = serde_json::from_str::<Value>(&reply.expect("no wait_for_exit reply")).unwrap();
        assert_eq!(reply["id"], "w");
        (reply["result"].clone(), events)
    }

    #[cfg(unix)]
    fn card_output(events: &[AgentEvent]) -> String {
        events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::CommandOutput { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn turning_the_flag_off_stops_file_methods_in_a_running_session() {
        let base = project("flag-live");
        let mut state = fs_session(&base, true, CanonicalMode::SkipAll);
        let switch = flag(true);
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.fs_switch = switch;
        let file = base.join("project/src/main.rs");
        let read = json!({"sessionId":"abc","path":file});
        let write = json!({"sessionId":"abc","path":file,"content":"changed"});
        let (reply, _) = call(&mut state, "fs/read_text_file", read.clone());
        assert_eq!(reply["result"]["content"], MAIN_RS);
        switch.store(false, Ordering::Relaxed);
        for (method, params) in [
            ("fs/read_text_file", read.clone()),
            ("fs/write_text_file", write.clone()),
        ] {
            let (reply, events) = call(&mut state, method, params);
            assert_eq!(error_code(&reply), INVALID_REQUEST, "{reply}");
            assert!(reply["error"]["message"]
                .as_str()
                .unwrap()
                .contains("turned off"));
            assert!(events.is_empty());
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), MAIN_RS);
        switch.store(true, Ordering::Relaxed);
        let (reply, _) = call(&mut state, "fs/write_text_file", write);
        assert_eq!(reply["result"], json!({}));
        assert_eq!(fs::read_to_string(&file).unwrap(), "changed");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn folded_names_match_the_protected_list() {
        for (name, folded) in [
            (".curſor", ".cursor"),
            (".githooKs", ".githooks"),
            (".Git\u{FEFF}. ", ".git"),
            ("conﬁg", "config"),
        ] {
            assert_eq!(fold_name(name), folded, "{name}");
        }
        assert!(!needs_approval(Path::new("docs/.cursor/notes.md")));
    }

    #[test]
    fn a_colon_names_an_ntfs_stream_of_the_name_before_it() {
        for (name, owner) in [
            (".mcp.json::$DATA", ".mcp.json"),
            ("tasks.json:x", "tasks.json"),
            (".git:foo", ".git"),
            ("plain.txt", "plain.txt"),
        ] {
            assert_eq!(stream_owner(name), owner, "{name}");
        }
        for relative in [
            "notes.txt:hidden",
            "docs/a:b/c.md",
            "src/main.rs::$DATA",
            "a:hidden",
        ] {
            assert!(names_ntfs_stream(Path::new(relative)), "{relative}");
        }
        assert!(!names_ntfs_stream(Path::new("docs/notes.txt")));
    }

    #[test]
    fn a_stopped_flag_still_checks_the_session_first() {
        let base = project("flag-session");
        let mut state = fs_session(&base, true, CanonicalMode::SkipAll);
        let switch = flag(false);
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.fs_switch = switch;
        let file = base.join("project/src/main.rs");
        let (reply, _) = call(
            &mut state,
            "fs/read_text_file",
            json!({"sessionId":"other","path":file}),
        );
        assert_eq!(error_code(&reply), INVALID_PARAMS, "{reply}");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn writes_to_an_ntfs_stream_are_refused_anywhere() {
        let base = project("ntfs-stream");
        let mut state = fs_session(&base, true, CanonicalMode::SkipAll);
        let file = base.join("project/src/main.rs");
        // `a:hidden` is a stream of a root file `a`; as a relative path,
        // Windows reads it as the drive `A:`.
        for relative in ["src/main.rs:hidden", "a:hidden"] {
            let stream = base.join("project").join(relative);
            let (reply, events) = call(
                &mut state,
                "fs/write_text_file",
                json!({"sessionId":"abc","path":stream,"content":"x"}),
            );
            assert_eq!(error_code(&reply), INVALID_PARAMS, "{relative}: {reply}");
            assert!(events.is_empty(), "{relative}");
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), MAIN_RS);
        assert!(!base.join("project/a").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn terminal_runs_in_the_project_and_reports_its_exit() {
        let base = project("terminal");
        let (mut state, late) = terminal_session(&base, CanonicalMode::SkipAll);
        let id = create(
            &mut state,
            json!({"sessionId":"abc","command":"printf 'hi\\n'; pwd; exit 3"}),
        );
        let (exit, events) = wait(&mut state, &late, &id);
        assert_eq!(exit, json!({"exitCode":3,"signal":null}));
        let root = base.join("project");
        let expected = format!("hi\n{}\n", root.display());
        assert!(
            matches!(&events[0], AgentEvent::CommandStarted { call_id, command, cwd }
                if call_id == &id && command == "printf 'hi\\n'; pwd; exit 3" && Path::new(cwd) == root),
            "{events:?}"
        );
        assert_eq!(card_output(&events), expected);
        assert!(
            matches!(
                events.last(),
                Some(AgentEvent::CommandFinished {
                    exit_code: Some(3),
                    signal: None,
                    truncated: false,
                    ..
                })
            ),
            "{events:?}"
        );
        assert_eq!(
            terminal_call(&mut state, "terminal/output", &id)["result"],
            json!({"output":expected,"truncated":false,"exitStatus":{"exitCode":3,"signal":null}})
        );
        assert_eq!(
            terminal_call(&mut state, "terminal/release", &id)["result"],
            json!({})
        );
        for method in [
            "terminal/output",
            "terminal/wait_for_exit",
            "terminal/kill",
            "terminal/release",
        ] {
            let reply = terminal_call(&mut state, method, &id);
            assert_eq!(error_code(&reply), RESOURCE_NOT_FOUND, "{method}");
        }

        let id = create(
            &mut state,
            json!({
                "sessionId":"abc",
                "command":"/bin/sh",
                "args":["-c", "printf '%s|' \"$GREETING\" \"$1\"; pwd", "sh", "two words"],
                "env":[{"name":"GREETING","value":"hello there"}],
                "cwd":root.join("src"),
            }),
        );
        let (exit, events) = wait(&mut state, &late, &id);
        assert_eq!(exit["exitCode"], 0);
        assert_eq!(
            card_output(&events),
            format!("hello there|two words|{}\n", root.join("src").display())
        );
        assert!(
            matches!(&events[0], AgentEvent::CommandStarted { command, .. }
            if command == "/bin/sh -c 'printf '\\''%s|'\\'' \"$GREETING\" \"$1\"; pwd' sh 'two words'")
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn terminal_output_keeps_the_end_within_the_byte_limit() {
        let base = project("terminal-limit");
        let (mut state, late) = terminal_session(&base, CanonicalMode::SkipAll);
        // 8 bytes. The last 3 start inside the first "é".
        let id = create(
            &mut state,
            json!({"sessionId":"abc","command":"printf 'aaaa\\303\\251\\303\\251'","outputByteLimit":3}),
        );
        let (_, events) = wait(&mut state, &late, &id);
        assert!(matches!(
            events.last(),
            Some(AgentEvent::CommandFinished {
                truncated: true,
                ..
            })
        ));
        assert_eq!(card_output(&events), "aaaaéé");
        let reply = terminal_call(&mut state, "terminal/output", &id);
        assert_eq!(reply["result"]["output"], "é");
        assert_eq!(reply["result"]["truncated"], true);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn kill_stops_the_command_and_keeps_the_terminal_until_release() {
        for mode in modes_that_run_commands() {
            kill_and_release_in(mode);
        }
    }

    /// Full access, plus a sandboxed mode where this system has a sandbox.
    #[cfg(unix)]
    fn modes_that_run_commands() -> Vec<CanonicalMode> {
        let mut modes = vec![CanonicalMode::SkipAll];
        if crate::exec::sandbox_available() {
            modes.push(CanonicalMode::OnRequest);
        }
        modes
    }

    #[cfg(unix)]
    fn kill_and_release_in(mode: CanonicalMode) {
        let base = project(&format!("terminal-kill-{mode}"));
        let (mut state, late) = terminal_session(&base, mode);
        let id = create(
            &mut state,
            json!({"sessionId":"abc","command":"echo started; sleep 30"}),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while terminal_call(&mut state, "terminal/output", &id)["result"]["output"] != "started\n" {
            assert!(Instant::now() < deadline, "{mode}: no output");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(terminal_call(&mut state, "terminal/output", &id)["result"]
            .get("exitStatus")
            .is_none());
        assert_eq!(
            terminal_call(&mut state, "terminal/kill", &id)["result"],
            json!({})
        );
        let (exit, events) = wait(&mut state, &late, &id);
        assert_eq!(exit, json!({"exitCode":null,"signal":"SIGKILL"}), "{mode}");
        assert!(matches!(
            events.last(),
            Some(AgentEvent::CommandFinished { exit_code: None, signal: Some(signal), .. }) if signal == "SIGKILL"
        ));
        let output = terminal_call(&mut state, "terminal/output", &id);
        assert_eq!(output["result"]["output"], "started\n");
        assert_eq!(output["result"]["exitStatus"]["signal"], "SIGKILL");
        assert_eq!(
            terminal_call(&mut state, "terminal/kill", &id)["result"],
            json!({})
        );
        assert_eq!(
            terminal_call(&mut state, "terminal/release", &id)["result"],
            json!({})
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn turning_the_flag_off_refuses_new_commands_and_kills_running_ones() {
        for mode in modes_that_run_commands() {
            flag_off_in(mode);
        }
    }

    #[cfg(unix)]
    fn flag_off_in(mode: CanonicalMode) {
        let base = project(&format!("terminal-flag-live-{mode}"));
        let (mut state, late) = terminal_session(&base, mode);
        let switch = flag(true);
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.terminal_switch = switch;
        let done = create(
            &mut state,
            json!({"sessionId":"abc","command":"echo before"}),
        );
        let (exit, _) = wait(&mut state, &late, &done);
        assert_eq!(exit, json!({"exitCode":0,"signal":null}), "{mode}");
        let running = create(
            &mut state,
            json!({"sessionId":"abc","command":"echo started; sleep 30"}),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while terminal_call(&mut state, "terminal/output", &running)["result"]["output"]
            != "started\n"
        {
            assert!(Instant::now() < deadline, "no output");
            thread::sleep(Duration::from_millis(10));
        }
        let started = Instant::now();
        switch.store(false, Ordering::Relaxed);
        let (reply, events) = call(
            &mut state,
            "terminal/create",
            json!({"sessionId":"abc","command":"touch ran"}),
        );
        assert_eq!(error_code(&reply), INVALID_REQUEST, "{reply}");
        assert!(reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("turned off"));
        assert!(events.is_empty());
        // The running command dies with the flag, well before its 30 s.
        let (exit, _) = wait(&mut state, &late, &running);
        assert!(exit["signal"].is_string(), "{mode}: {exit}");
        assert!(started.elapsed() < Duration::from_secs(5), "{mode}");
        // Both terminals can still be read and released.
        assert_eq!(
            terminal_call(&mut state, "terminal/output", &done)["result"]["output"],
            "before\n"
        );
        for id in [&done, &running] {
            assert_eq!(
                terminal_call(&mut state, "terminal/release", id)["result"],
                json!({})
            );
        }
        assert!(!base.join("project/ran").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn a_command_that_exits_takes_its_background_processes_with_it() {
        let base = project("terminal-background");
        let (mut state, late) = terminal_session(&base, CanonicalMode::SkipAll);
        let id = create(
            &mut state,
            json!({"sessionId":"abc","command":"sleep 30 & echo $!"}),
        );
        let (exit, events) = wait(&mut state, &late, &id);
        assert_eq!(exit, json!({"exitCode":0,"signal":null}));
        let pid = card_output(&events).trim().parse::<i32>().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(
                Instant::now() < deadline,
                "process {pid} outlived its command"
            );
            thread::sleep(Duration::from_millis(10));
        }
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn only_full_access_runs_commands_without_a_sandbox() {
        use crate::exec::SandboxMode;
        assert_eq!(terminal_sandbox(CanonicalMode::Ask), None);
        assert_eq!(terminal_sandbox(CanonicalMode::ReadOnly), None);
        assert_eq!(
            terminal_sandbox(CanonicalMode::OnRequest),
            Some(SandboxMode::WorkspaceWrite)
        );
        assert_eq!(
            terminal_sandbox(CanonicalMode::OnFailure),
            Some(SandboxMode::WorkspaceWrite)
        );
        assert_eq!(
            terminal_sandbox(CanonicalMode::Never),
            Some(SandboxMode::ReadOnly)
        );
        assert_eq!(
            terminal_sandbox(CanonicalMode::SkipAll),
            Some(SandboxMode::DangerFullAccess)
        );
    }

    /// The sandbox of the command ran: the output has no sign that the
    /// sandbox itself failed to start (nested sandboxes, no namespaces).
    #[cfg(unix)]
    fn sandbox_started(output: &str) -> bool {
        let output = output.to_ascii_lowercase();
        !(output.contains("sandbox_apply")
            || output.contains("creating new namespace failed")
            || output.contains("no permissions to create new namespace"))
    }

    #[test]
    #[cfg(unix)]
    fn commands_outside_full_access_cannot_write_outside_the_project_or_use_the_network() {
        use std::net::TcpListener;
        // Outside the project and outside the temp folders, which the native
        // chat also lets a command write.
        let outside_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
            "target/halv-acp-outside-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&outside_dir).unwrap();
        for mode in [
            CanonicalMode::OnRequest,
            CanonicalMode::OnFailure,
            CanonicalMode::Never,
            CanonicalMode::SkipAll,
        ] {
            let base = project(&format!("terminal-sandbox-{mode}"));
            let outside = outside_dir.join(format!("{mode}.txt"));
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let command = format!(
                "cd / && printf in > '{inside}'; printf out > '{outside}'; curl -s -m 1 -o /dev/null http://127.0.0.1:{port}/; exit 0",
                inside = base.join("project/inside.txt").display(),
                outside = outside.display(),
            );
            let (mut state, late) = terminal_session(&base, mode);
            let (reply, events) = call(
                &mut state,
                "terminal/create",
                json!({"sessionId":"abc","command":command}),
            );
            assert!(events.is_empty(), "{mode}: {events:?}");
            let connected = |listener: &TcpListener| listener.accept().is_ok();
            if mode == CanonicalMode::SkipAll {
                // Full access has no sandbox, which proves the probes work.
                let id = reply["result"]["terminalId"].as_str().unwrap().to_owned();
                wait(&mut state, &late, &id);
                assert!(outside.exists(), "{mode}");
                assert!(connected(&listener), "{mode}");
                fs::remove_dir_all(base).unwrap();
                continue;
            }
            // Without a sandbox on this system the command is refused. Where
            // there is one (macOS, Linux with bubblewrap, as in CI) it must run.
            let Some(id) = reply["result"]["terminalId"].as_str().map(str::to_owned) else {
                assert!(!crate::exec::sandbox_available(), "{mode}: {reply}");
                assert_eq!(error_code(&reply), INTERNAL_ERROR, "{mode}: {reply}");
                assert!(
                    reply["error"]["message"]
                        .as_str()
                        .unwrap()
                        .contains("sandbox"),
                    "{mode}: {reply}"
                );
                assert!(!outside.exists(), "{mode}");
                fs::remove_dir_all(base).unwrap();
                continue;
            };
            let (_, events) = wait(&mut state, &late, &id);
            assert!(!outside.exists(), "{mode} wrote outside the project");
            assert!(!connected(&listener), "{mode} used the network");
            let inside = base.join("project/inside.txt").exists();
            if mode == CanonicalMode::Never {
                assert!(!inside, "{mode} wrote in the project");
            } else if sandbox_started(&card_output(&events)) {
                assert!(inside, "{mode} could not write in the project");
            }
            fs::remove_dir_all(base).unwrap();
        }
        fs::remove_dir_all(outside_dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn ending_the_session_kills_running_terminals() {
        let base = project("terminal-end");
        let (mut state, late) = terminal_session(&base, CanonicalMode::SkipAll);
        let id = create(
            &mut state,
            json!({"sessionId":"abc","command":"sleep 30 & echo $$ $!; wait"}),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let pids = loop {
            let output = terminal_call(&mut state, "terminal/output", &id)["result"]["output"]
                .as_str()
                .unwrap()
                .to_owned();
            if output.ends_with('\n') {
                break output
                    .split_whitespace()
                    .map(|pid| pid.parse::<i32>().unwrap())
                    .collect::<Vec<_>>();
            }
            assert!(Instant::now() < deadline, "no output");
            thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(pids.len(), 2);
        drop(state);
        for pid in pids {
            let deadline = Instant::now() + Duration::from_secs(2);
            while unsafe { libc::kill(pid, 0) } == 0 {
                assert!(
                    Instant::now() < deadline,
                    "process {pid} survived the session"
                );
                thread::sleep(Duration::from_millis(10));
            }
        }
        // The terminal still reports its end to the closed session.
        let finished = loop {
            match late.recv_timeout(Duration::from_secs(5)) {
                Ok(terminal::Late::Event(event @ AgentEvent::CommandFinished { .. })) => {
                    break event
                }
                Ok(_) => {}
                Err(error) => panic!("{error}"),
            }
        };
        assert!(matches!(
            finished,
            AgentEvent::CommandFinished {
                signal: Some(_),
                ..
            }
        ));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn stopping_the_session_kills_its_terminals_while_it_still_holds_them() {
        let base = project("terminal-stop");
        let (mut state, _late) = terminal_session(&base, CanonicalMode::SkipAll);
        let id = create(
            &mut state,
            json!({"sessionId":"abc","command":"sleep 30 & echo $$ $!; wait"}),
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let pids = loop {
            let output = terminal_call(&mut state, "terminal/output", &id)["result"]["output"]
                .as_str()
                .unwrap()
                .to_owned();
            if output.ends_with('\n') {
                break output
                    .split_whitespace()
                    .map(|pid| pid.parse::<i32>().unwrap())
                    .collect::<Vec<_>>();
            }
            assert!(Instant::now() < deadline, "no output");
            thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(pids.len(), 2);
        let session = super::super::tests::gui_session_for_stop_tests(
            AgentKind::Acp,
            super::super::SessionLane::Custom { env: Vec::new() },
            None,
        );
        std::mem::swap(&mut *session.adapter_state.lock().unwrap(), &mut state);
        // Only the stop runs: no request_kill before it, and the session
        // keeps its state, so the Drop of the state does not kill anything.
        super::super::stop_managed_child(&session);
        for pid in pids {
            let deadline = Instant::now() + Duration::from_secs(2);
            while unsafe { libc::kill(pid, 0) } == 0 {
                assert!(Instant::now() < deadline, "process {pid} survived the stop");
                thread::sleep(Duration::from_millis(10));
            }
        }
        assert!(matches!(
            &*session.adapter_state.lock().unwrap(),
            AdapterState::Acp(_)
        ));
        drop(session);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn terminal_create_is_refused_past_the_cap_until_a_terminal_is_released() {
        let base = project("terminal-cap");
        let (mut state, late) = terminal_session(&base, CanonicalMode::SkipAll);
        let params = json!({"sessionId":"abc","command":"echo hi"});
        let ids = (0..terminal::MAX_OPEN_TERMINALS)
            .map(|_| create(&mut state, params.clone()))
            .collect::<Vec<_>>();
        let refused = |state: &mut AdapterState| {
            let (reply, events) = call(state, "terminal/create", params.clone());
            assert!(events.is_empty(), "{events:?}");
            assert!(reply.get("result").is_none(), "{reply}");
            assert_eq!(reply["error"]["code"], INVALID_REQUEST);
            let message = reply["error"]["message"].as_str().unwrap();
            assert!(message.contains("8 terminals"), "{message}");
            assert!(message.contains("terminal/release"), "{message}");
        };
        refused(&mut state);
        // A terminal that exited keeps its place until it is released.
        let (exit, _) = wait(&mut state, &late, &ids[0]);
        assert_eq!(exit["exitCode"], 0);
        refused(&mut state);
        assert_eq!(
            terminal_call(&mut state, "terminal/release", &ids[0])["result"],
            json!({})
        );
        let id = create(&mut state, params.clone());
        assert!(!ids.contains(&id));
        refused(&mut state);
        // On Windows a command still running holds its working folder, so
        // the folder cannot be removed until every command has exited.
        let deadline = Instant::now() + Duration::from_secs(10);
        for open in ids[1..].iter().chain([&id]) {
            while terminal_call(&mut state, "terminal/output", open)["result"]
                .get("exitStatus")
                .is_none()
            {
                assert!(Instant::now() < deadline, "{open} did not exit");
                thread::sleep(Duration::from_millis(10));
            }
        }
        drop(state);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn terminal_create_is_refused_outside_the_project_or_without_approval() {
        let base = project("terminal-refused");
        let marker = base.join("project/ran");
        let command = if cfg!(windows) {
            "type nul > ran"
        } else {
            "touch ran"
        };
        let (mut state, late) = terminal_session(&base, CanonicalMode::SkipAll);
        for params in [
            json!({"sessionId":"abc","command":command,"cwd":base}),
            json!({"sessionId":"abc","command":command,"cwd":base.join("project/..")}),
            json!({"sessionId":"abc","command":command,"cwd":base.join("project/src/main.rs")}),
            json!({"sessionId":"abc","command":command,"cwd":"project"}),
            json!({"sessionId":"abc","command":command,"cwd":1}),
            json!({"sessionId":"abc","command":"  "}),
            json!({"sessionId":"abc"}),
            json!({"sessionId":"abc","command":command,"args":"x"}),
            json!({"sessionId":"abc","command":command,"env":[{"name":"A"}]}),
            json!({"sessionId":"abc","command":command,"env":[{"name":"A=B","value":"x"}]}),
            json!({"sessionId":"abc","command":command,"outputByteLimit":-1}),
            json!({"sessionId":"other","command":command}),
        ] {
            let (reply, events) = call(&mut state, "terminal/create", params.clone());
            assert_eq!(error_code(&reply), INVALID_PARAMS, "{params}");
            assert!(events.is_empty(), "{params}");
        }
        for mode in [CanonicalMode::Ask, CanonicalMode::ReadOnly] {
            let (mut state, _) = terminal_session(&base, mode);
            let (reply, events) = call(
                &mut state,
                "terminal/create",
                json!({"sessionId":"abc","command":command}),
            );
            assert_eq!(error_code(&reply), INVALID_PARAMS);
            assert!(
                matches!(&events[..], [AgentEvent::TextDelta { text }] if text.contains(command) && text.contains("declined")),
                "{events:?}"
            );
        }
        let (reply, _) = call(
            &mut state,
            "terminal/output",
            json!({"sessionId":"abc","terminalId":"halv-term-0"}),
        );
        assert_eq!(error_code(&reply), RESOURCE_NOT_FOUND);
        thread::sleep(Duration::from_millis(100));
        assert!(late.try_recv().is_err());
        assert!(!marker.exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn terminal_methods_are_not_found_when_the_flag_is_off() {
        let base = project("terminal-flag-off");
        let mut state = fs_session(&base, true, CanonicalMode::SkipAll);
        for method in TERMINAL_METHODS {
            let (reply, events) = call(
                &mut state,
                method,
                json!({"sessionId":"abc","command":"touch ran","terminalId":"halv-term-1"}),
            );
            assert_eq!(
                reply["error"],
                json!({"code":-32601,"message":"Method not found"})
            );
            assert!(events.is_empty());
        }
        assert!(!base.join("project/ran").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn initialize_announces_client_methods_only_with_their_flags() {
        for (client_fs, client_terminal) in [(false, false), (true, false), (false, true)] {
            let adapter = AcpAdapter::new("cat".into(), flag(client_fs), flag(client_terminal));
            let AdapterState::Acp(mut state) = initial() else {
                unreachable!()
            };
            let mut process = adapter
                .spawn(&env::current_dir().unwrap(), &mut state, None)
                .unwrap();
            assert_eq!(
                (state.client_fs, state.client_terminal),
                (client_fs, client_terminal)
            );
            let mut line = String::new();
            BufReader::new(process.stdout.take().unwrap())
                .read_line(&mut line)
                .unwrap();
            process.stop();
            let init = serde_json::from_str::<Value>(&line).unwrap();
            assert_eq!(
                init["params"]["clientCapabilities"],
                json!({"fs":{"readTextFile":client_fs,"writeTextFile":client_fs},"terminal":client_terminal})
            );
        }
    }

    #[test]
    fn command_words_and_probe() {
        assert_eq!(
            split(r#""/a path/run" one\ two 'three four' "" '$HOME' ;"#).unwrap(),
            (
                "/a path/run".into(),
                vec![
                    "one two".into(),
                    "three four".into(),
                    "".into(),
                    "$HOME".into(),
                    ";".into()
                ]
            )
        );
        for input in ["", "   ", "'' foo", "bad 'quote"] {
            assert!(split(input).is_err())
        }
        assert!(
            !AcpAdapter::new(String::new(), flag(false), flag(false))
                .probe()
                .found
        );
        let adapter = AcpAdapter::new("python3 -V".into(), flag(false), flag(false));
        assert!(adapter.probe().found);
        let binary = adapter.binary().unwrap();
        let absolute = AcpAdapter::new(
            shell_words::quote(binary.to_str().unwrap()).into_owned(),
            flag(false),
            flag(false),
        );
        assert_eq!(absolute.binary().as_ref(), Some(&binary));
    }

    /// The session/new request that follows the initialize answer.
    fn session_new(state: &mut AdapterState) -> Value {
        let out = ADAPTER.parse_line(
            state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        let [request] = &out.responses[..] else {
            panic!("{out:?}")
        };
        serde_json::from_str(request).unwrap()
    }

    #[test]
    fn session_new_hands_the_halv_savings_server_to_the_agent() {
        let database = env::temp_dir().join("halv-acp-savings.sqlite");
        let servers = savings_servers(savings_launch(&database, "project-1"));
        let [server] = &servers[..] else {
            panic!("{servers:?}")
        };
        assert_eq!(server["name"], "halv-savings");
        assert_eq!(
            server["command"],
            env::current_exe().unwrap().to_str().unwrap()
        );
        let args: Vec<&str> = server["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap())
            .collect();
        assert_eq!(args[0], "--mcp-savings");
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--database", database.to_str().unwrap()]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--session", "project-1"]));
        // Routing stays off, as in the Claude and Codex chat sessions.
        assert!(!args.iter().any(|arg| arg.starts_with("--coordinator")));
        // The spec wants env as a list of name/value pairs, also when empty.
        assert!(server["env"].is_array(), "{server}");

        let mut state = initial();
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.mcp_servers = servers.clone();
        let request = session_new(&mut state);
        assert_eq!(request["method"], "session/new");
        assert_eq!(request["params"]["mcpServers"], json!(servers));
    }

    #[test]
    fn savings_environment_becomes_name_value_pairs() {
        let servers = savings_servers(Ok(crate::savings_mcp::SavingsMcpLaunchConfig {
            command: "halv".into(),
            args: vec!["--mcp-savings".into()],
            env: [
                ("XDG_RUNTIME_DIR".into(), "/run/user/1000".into()),
                ("DBUS_SESSION_BUS_ADDRESS".into(), "unix:path=/bus".into()),
            ]
            .into(),
        }));
        assert_eq!(
            servers,
            [json!({
                "name": "halv-savings",
                "command": "halv",
                "args": ["--mcp-savings"],
                "env": [
                    {"name": "DBUS_SESSION_BUS_ADDRESS", "value": "unix:path=/bus"},
                    {"name": "XDG_RUNTIME_DIR", "value": "/run/user/1000"},
                ],
            })]
        );
    }

    #[test]
    fn a_failed_savings_launch_starts_the_session_without_mcp_servers() {
        // An empty session ID is one way launch_config fails.
        let launch = savings_launch(&env::temp_dir().join("halv-acp-savings.sqlite"), " ");
        assert!(launch.is_err());
        let servers = savings_servers(launch);
        assert!(servers.is_empty());

        let mut state = initial();
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.mcp_servers = servers;
        let request = session_new(&mut state);
        assert_eq!(request["params"]["mcpServers"], json!([]));
        // The conversation goes on: the agent answers and the session starts.
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc"}}"#,
        );
        assert!(
            matches!(&out.events[..], [AgentEvent::SessionInit { cli_session_id, .. }] if cli_session_id == "abc"),
            "{out:?}"
        );
    }

    /// A state whose conversation saved the agent session `saved`, past an
    /// initialize answer with `capabilities`. Returns the request that opens
    /// the session.
    fn resumed_session(capabilities: Value) -> (AdapterState, Value) {
        let mut state = initial();
        let AdapterState::Acp(inner) = &mut state else {
            unreachable!()
        };
        inner.cwd = PathBuf::from("/work/project");
        inner.mcp_servers = vec![json!({"name": "halv-savings"})];
        inner.resume = Some("saved".into());
        let answer = json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":capabilities}});
        let out = ADAPTER.parse_line(&mut state, &answer.to_string());
        let [request] = &out.responses[..] else {
            panic!("{out:?}")
        };
        let request = serde_json::from_str(request).unwrap();
        (state, request)
    }

    fn session_update_line(session: &str, update: Value) -> String {
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":update}}).to_string()
    }

    fn prompt_id(state: &mut AdapterState) -> Value {
        let prompt = ADAPTER
            .encode_user_message(
                state,
                "next",
                TurnKind::Queued {
                    cli_session_id: "x",
                },
            )
            .unwrap()
            .unwrap();
        serde_json::from_str::<Value>(&prompt).unwrap()["id"].clone()
    }

    #[test]
    fn a_saved_session_is_loaded_when_the_agent_can_load_sessions() {
        let (mut state, request) = resumed_session(json!({"loadSession": true}));
        assert_eq!(
            request,
            json!({"jsonrpc":"2.0","id":2,"method":"session/load","params":{
                "sessionId":"saved","cwd":"/work/project","mcpServers":[{"name":"halv-savings"}]}})
        );
        // The load answers without a session ID; the session keeps its own.
        let modes = json!({"currentModeId":"ask","availableModes":[{"id":"ask","name":"Ask"},{"id":"code","name":"Code"}]});
        let out = ADAPTER.parse_line(
            &mut state,
            &json!({"jsonrpc":"2.0","id":2,"result":{"modes":modes}}).to_string(),
        );
        let [AgentEvent::SessionInit { cli_session_id, .. }, AgentEvent::AcpModesChanged { modes }] =
            &out.events[..]
        else {
            panic!("{out:?}")
        };
        assert_eq!(cli_session_id, "saved");
        assert_eq!(modes.current_mode_id, "ask");
        assert!(out.responses.is_empty(), "{out:?}");
        assert!(!state.take_native_context_reset());
        assert_eq!(prompt_id(&mut state), 3);
    }

    #[test]
    fn a_new_session_starts_without_load_support_or_a_saved_session() {
        let fresh = r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fresh"}}"#;
        for capabilities in [json!({}), json!({"loadSession": false}), json!(null)] {
            let (mut state, request) = resumed_session(capabilities.clone());
            assert_eq!(request["method"], "session/new", "{capabilities}");
            assert_eq!(request["id"], 2);
            assert!(request["params"].get("sessionId").is_none(), "{request}");
            // The saved context is gone as when a load fails.
            assert!(!state.take_native_context_reset());
            ADAPTER.parse_line(&mut state, fresh);
            assert!(state.take_native_context_reset(), "{capabilities}");
            assert!(!state.take_native_context_reset());
        }
        let mut state = initial();
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}"#,
        );
        let request = serde_json::from_str::<Value>(&out.responses[0]).unwrap();
        assert_eq!(request["method"], "session/new");
        // Without a saved session nothing was lost.
        ADAPTER.parse_line(&mut state, fresh);
        assert!(!state.take_native_context_reset());
    }

    #[test]
    fn the_history_replayed_by_session_load_is_not_shown_again() {
        let (mut state, request) = resumed_session(json!({"loadSession": true}));
        assert_eq!(request["method"], "session/load");
        let replay = [
            json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Fix the bug"}}),
            json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Looking"}}),
            json!({"sessionUpdate":"tool_call","toolCallId":"t1","title":"Read main.rs","kind":"read","status":"completed"}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed"}),
            json!({"sessionUpdate":"plan","entries":[{"content":"Fix it","status":"completed","priority":"high"}]}),
            json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Fixed."}}),
            json!({"sessionUpdate":"current_mode_update","currentModeId":"code"}),
        ];
        for item in &replay {
            let out = ADAPTER.parse_line(&mut state, &session_update_line("saved", item.clone()));
            assert_eq!(out, ParsedTurn::default(), "{item}");
        }
        let out = ADAPTER.parse_line(&mut state, r#"{"jsonrpc":"2.0","id":2,"result":null}"#);
        assert!(
            matches!(&out.events[..], [AgentEvent::SessionInit { cli_session_id, .. }] if cli_session_id == "saved"),
            "{out:?}"
        );
        // Updates of the next turn show as usual.
        prompt_id(&mut state);
        let out = ADAPTER.parse_line(&mut state, &session_update_line("saved", replay[5].clone()));
        assert_eq!(
            out.events,
            [AgentEvent::TextDelta {
                text: "Fixed.".into()
            }]
        );
    }

    #[test]
    fn a_failed_session_load_starts_a_new_session_and_says_the_context_is_gone() {
        let (mut state, _) = resumed_session(json!({"loadSession": true}));
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32002,"message":"Session not found"}}"#,
        );
        assert!(out.events.is_empty(), "{out:?}");
        let [request] = &out.responses[..] else {
            panic!("{out:?}")
        };
        assert_eq!(
            serde_json::from_str::<Value>(request).unwrap(),
            json!({"jsonrpc":"2.0","id":3,"method":"session/new","params":{
                "cwd":"/work/project","mcpServers":[{"name":"halv-savings"}]}})
        );
        // The notice waits for the new session.
        assert!(!state.take_native_context_reset());
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"result":{"sessionId":"fresh"}}"#,
        );
        assert!(
            matches!(&out.events[..], [AgentEvent::SessionInit { cli_session_id, .. }] if cli_session_id == "fresh"),
            "{out:?}"
        );
        assert!(state.take_native_context_reset());
        assert!(!state.take_native_context_reset());
        assert_eq!(prompt_id(&mut state), 4);

        // A failed new session after it is an error, as without a load.
        let (mut state, _) = resumed_session(json!({"loadSession": true}));
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"error":{"message":"Session not found"}}"#,
        );
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"error":{"message":"no auth"}}"#,
        );
        assert!(
            matches!(&out.events[..], [AgentEvent::ProtocolError { message }] if message.contains("no auth")),
            "{out:?}"
        );
        assert!(!state.take_native_context_reset());
    }

    #[test]
    fn rejects_wrong_versions_and_correlates_errors() {
        let mut state = initial();
        assert_eq!(
            ADAPTER.parse_line(&mut state, "log output"),
            ParsedTurn::default()
        );
        assert_eq!(
            ADAPTER.parse_line(
                &mut state,
                r#"{"jsonrpc":"2.0","id":2,"error":{"message":"late"}}"#
            ),
            ParsedTurn::default()
        );
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":9}}"#,
        );
        assert!(
            matches!(&out.events[..],[AgentEvent::ProtocolError{message}] if message.contains("version 9"))
        );
        assert!(ADAPTER
            .encode_user_message(
                &mut state,
                "hello",
                TurnKind::Start {
                    cli_session_id: None
                }
            )
            .is_err());
    }

    #[test]
    fn cancel_only_an_active_prompt_and_ignore_unrelated_updates() {
        let mut state = initial();
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc"}}"#,
        );
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        assert!(ADAPTER.encode_interrupt(&mut state, None, None).is_none());
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        let prompt = ADAPTER
            .encode_user_message(&mut state, "a\nb", start)
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&prompt).unwrap(),
            json!({"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"abc","prompt":[{"type":"text","text":"a\nb"}]}})
        );
        for (id, kind) in [
            ("abc", "available_commands_update"),
            // A tool call without a toolCallId has nothing to update later.
            ("abc", "tool_call"),
            ("other", "agent_thought_chunk"),
            ("other", "agent_message_chunk"),
        ] {
            let update = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":id,"update":{"sessionUpdate":kind,"content":{"type":"text","text":"ignored"}}}});
            assert_eq!(
                ADAPTER.parse_line(&mut state, &update.to_string()),
                ParsedTurn::default()
            );
        }
        let cancel = ADAPTER.encode_interrupt(&mut state, None, None).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&cancel).unwrap(),
            json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"abc"}})
        );
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"error":{"code":-1,"message":"no quota"}}"#,
        );
        assert!(
            matches!(&out.events[..],[AgentEvent::TurnFailed{message}] if message.contains("no quota"))
        );
        assert!(ADAPTER.encode_interrupt(&mut state, None, None).is_none());
    }

    fn permission_reply(state: &mut AdapterState, options: Value) -> Value {
        let request = json!({"jsonrpc":"2.0","id":"p","method":"session/request_permission","params":{"sessionId":"abc","toolCall":{"toolCallId":"t"},"options":options}});
        let out = ADAPTER.parse_line(state, &request.to_string());
        assert!(
            matches!(&out.events[..], [AgentEvent::TextDelta { text }] if text.contains("declined"))
        );
        let [reply] = &out.responses[..] else {
            panic!("{out:?}")
        };
        let reply = serde_json::from_str::<Value>(reply).unwrap();
        assert_eq!(reply["id"], "p");
        reply["result"]["outcome"].clone()
    }

    #[test]
    fn permission_requests_select_the_reject_once_option() {
        let mut state = initial();
        assert_eq!(
            permission_reply(
                &mut state,
                json!([
                    {"optionId":"yes","name":"Allow","kind":"allow_once"},
                    {"optionId":"never","name":"Always reject","kind":"reject_always"},
                    {"optionId":"no","name":"Reject","kind":"reject_once"}
                ])
            ),
            json!({"outcome":"selected","optionId":"no"})
        );
        for options in [
            json!([{"optionId":"never","name":"Always reject","kind":"reject_always"}]),
            json!([{"optionId":"yes","name":"Allow","kind":"allow_once"}]),
            json!([]),
            Value::Null,
        ] {
            assert_eq!(
                permission_reply(&mut state, options),
                json!({"outcome":"cancelled"})
            );
        }
    }

    /// A session in `base/project` with a prompt running.
    fn prompting(base: &Path) -> AdapterState {
        let mut state = fs_session(base, false, CanonicalMode::Ask);
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        ADAPTER
            .encode_user_message(&mut state, "go", start)
            .unwrap()
            .unwrap();
        state
    }

    fn update(state: &mut AdapterState, update: Value) -> Vec<AgentEvent> {
        let line = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":update}});
        ADAPTER.parse_line(state, &line.to_string()).events
    }

    #[test]
    fn tool_calls_start_pending_and_updates_change_only_their_fields() {
        let base = project("tool-calls");
        let mut state = prompting(&base);
        let main = base.join("project/src/main.rs");
        assert_eq!(
            update(
                &mut state,
                json!({"sessionUpdate":"tool_call","toolCallId":"call_1","title":"Read main.rs","kind":"read","locations":[{"path":main,"line":3},{"path":base.join("outside.txt")}]})
            ),
            [AgentEvent::AcpToolCall {
                call_id: "call_1".into(),
                title: Some("Read main.rs".into()),
                tool_kind: Some("read".into()),
                status: Some("pending".into()),
                locations: Some(vec![
                    "src/main.rs:3".into(),
                    base.join("outside.txt").display().to_string(),
                ]),
                diff: Some(String::new()),
                output: Some(String::new()),
            }]
        );
        // A call without title and kind gets the defaults of the spec.
        assert!(matches!(
            &update(&mut state, json!({"sessionUpdate":"tool_call","toolCallId":"call_2"}))[..],
            [AgentEvent::AcpToolCall { title: Some(title), tool_kind: Some(kind), status: Some(status), .. }]
                if title.is_empty() && kind == "other" && status == "pending"
        ));
        let status = |status: &str| json!({"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":status});
        for (sent, shown) in [
            ("in_progress", "running"),
            ("completed", "completed"),
            ("failed", "failed"),
            ("pending", "pending"),
        ] {
            assert_eq!(
                update(&mut state, status(sent)),
                [AgentEvent::AcpToolCall {
                    call_id: "call_1".into(),
                    title: None,
                    tool_kind: None,
                    status: Some(shown.into()),
                    locations: None,
                    diff: None,
                    output: None,
                }]
            );
        }
        // An unknown status changes nothing but the fields the update has.
        assert!(matches!(
            &update(&mut state, json!({"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":"paused","title":"Read lib.rs"}))[..],
            [AgentEvent::AcpToolCall { title: Some(title), status: None, .. }] if title == "Read lib.rs"
        ));
        // New content replaces the output: text joins, other items are skipped.
        assert!(matches!(
            &update(&mut state, json!({"sessionUpdate":"tool_call_update","toolCallId":"call_1","content":[
                {"type":"content","content":{"type":"text","text":"one"}},
                {"type":"terminal","terminalId":"halv-term-1"},
                {"type":"content","content":{"type":"image","data":"","mimeType":"image/png"}},
                {"type":"content","content":{"type":"text","text":"two"}}
            ]}))[..],
            [AgentEvent::AcpToolCall { output: Some(output), diff: Some(diff), status: None, .. }]
                if output == "one\ntwo" && diff.is_empty()
        ));
        // The card keeps the end of a long output.
        let long = format!("{}end", "é".repeat(TOOL_OUTPUT_MAX_BYTES));
        let events = update(
            &mut state,
            json!({"sessionUpdate":"tool_call_update","toolCallId":"call_1","content":[{"type":"content","content":{"type":"text","text":long}}]}),
        );
        let [AgentEvent::AcpToolCall {
            output: Some(output),
            ..
        }] = &events[..]
        else {
            panic!("{events:?}")
        };
        assert!(output.len() <= TOOL_OUTPUT_MAX_BYTES && output.ends_with("éend"));
        assert!(update(
            &mut state,
            json!({"sessionUpdate":"tool_call_update","status":"completed"})
        )
        .is_empty());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn diff_content_shows_as_a_git_diff_relative_to_the_project() {
        let base = project("tool-diff");
        let mut state = prompting(&base);
        let events = update(
            &mut state,
            json!({"sessionUpdate":"tool_call","toolCallId":"edit_1","title":"Edit main.rs","kind":"edit","status":"in_progress","content":[
                {"type":"diff","path":base.join("project/src/main.rs"),"oldText":"one\ntwo\n","newText":"one\n2\n"},
                {"type":"diff","path":base.join("project/src/new.rs"),"newText":"fn main() {}\n"}
            ]}),
        );
        let [AgentEvent::AcpToolCall {
            diff: Some(diff),
            output: Some(output),
            status: Some(status),
            ..
        }] = &events[..]
        else {
            panic!("{events:?}")
        };
        assert_eq!(status, "running");
        assert!(output.is_empty());
        assert_eq!(
            diff,
            "diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1,2 +1,2 @@\n one\n-two\n+2\n\
             diff --git a/src/new.rs b/src/new.rs\n--- /dev/null\n+++ b/src/new.rs\n@@ -0,0 +1 @@\n+fn main() {}\n"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_plan_replaces_the_whole_plan_and_thoughts_stream() {
        let base = project("plan");
        let mut state = prompting(&base);
        assert_eq!(
            update(
                &mut state,
                json!({"sessionUpdate":"plan","entries":[
                    {"content":"Read the code","priority":"high","status":"completed"},
                    {"content":"Fix the bug","priority":"medium","status":"in_progress"},
                    {"content":"Unknown status","priority":"low","status":"skipped"},
                    {"content":"Run the tests","priority":"low","status":"pending"}
                ]})
            ),
            [AgentEvent::AcpPlan {
                entries: vec![
                    AcpPlanEntry {
                        step: "Read the code".into(),
                        status: "completed".into()
                    },
                    AcpPlanEntry {
                        step: "Fix the bug".into(),
                        status: "in_progress".into()
                    },
                    AcpPlanEntry {
                        step: "Run the tests".into(),
                        status: "pending".into()
                    },
                ],
            }]
        );
        // An empty plan clears the one before.
        assert_eq!(
            update(&mut state, json!({"sessionUpdate":"plan","entries":[]})),
            [AgentEvent::AcpPlan { entries: vec![] }]
        );
        assert_eq!(
            update(
                &mut state,
                json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Thinking"}})
            ),
            [AgentEvent::AcpThought {
                text: "Thinking".into()
            }]
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn message_chunks_only_stream_while_a_prompt_is_pending() {
        let mut state = initial();
        let chunk = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"late"}}}}).to_string();
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc"}}"#,
        );
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        assert_eq!(
            ADAPTER.parse_line(&mut state, &chunk),
            ParsedTurn::default()
        );
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        ADAPTER
            .encode_user_message(&mut state, "hi", start)
            .unwrap()
            .unwrap();
        assert!(matches!(
            &ADAPTER.parse_line(&mut state, &chunk).events[..],
            [AgentEvent::TextDelta { text }] if text == "late"
        ));
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}"#,
        );
        assert!(matches!(
            &out.events[..],
            [AgentEvent::TurnCompleted { .. }]
        ));
        assert_eq!(
            ADAPTER.parse_line(&mut state, &chunk),
            ParsedTurn::default()
        );
    }

    /// A state past session/new whose result carried `modes`.
    fn session_with_modes(modes: Value) -> (AdapterState, Vec<AgentEvent>) {
        let mut state = initial();
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        let new = json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc","modes":modes}});
        let events = ADAPTER.parse_line(&mut state, &new.to_string()).events;
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        (state, events)
    }

    fn mode_update(session: &str, mode: &str) -> String {
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":"current_mode_update","currentModeId":mode}}}).to_string()
    }

    fn set_mode(state: &mut AdapterState, mode: &str) -> AgentSessionResult<(Value, ModeReply)> {
        let AdapterState::Acp(inner) = state else {
            unreachable!()
        };
        inner.set_mode(mode).map(|(id, line, reply)| {
            let line: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(line["id"], id);
            (line, reply)
        })
    }

    fn current_mode(events: &[AgentEvent]) -> Option<(&str, u64)> {
        match events {
            [AgentEvent::AcpModesChanged { modes }] => {
                Some((modes.current_mode_id.as_str(), modes.revision))
            }
            _ => None,
        }
    }

    #[test]
    fn session_new_modes_are_announced_and_follow_the_agent() {
        let (mut state, events) = session_with_modes(json!({
            "currentModeId": "ask",
            "availableModes": [
                {"id": "ask", "name": "Ask", "description": " Asks before changes "},
                {"id": "code", "name": "Code"},
                {"id": "plan"},
                {"id": "", "name": "Nameless"}
            ]
        }));
        let [AgentEvent::SessionInit { cli_session_id, .. }, AgentEvent::AcpModesChanged { modes }] =
            &events[..]
        else {
            panic!("{events:?}")
        };
        assert_eq!(cli_session_id, "abc");
        assert_eq!(
            serde_json::to_value(modes).unwrap(),
            json!({"currentModeId":"ask","revision":1,"availableModes":[
                {"id":"ask","name":"Ask","description":"Asks before changes"},
                {"id":"code","name":"Code"},
                {"id":"plan","name":"plan"}
            ]})
        );

        // Between turns the agent may switch on its own.
        let out = ADAPTER.parse_line(&mut state, &mode_update("abc", "code"));
        assert_eq!(current_mode(&out.events), Some(("code", 2)));
        assert!(out.responses.is_empty());
        for line in [
            mode_update("abc", "code"),
            mode_update("abc", "missing"),
            mode_update("other", "ask"),
        ] {
            assert_eq!(ADAPTER.parse_line(&mut state, &line), ParsedTurn::default());
        }

        // And during a turn, without ending it.
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        ADAPTER
            .encode_user_message(&mut state, "hi", start)
            .unwrap()
            .unwrap();
        let out = ADAPTER.parse_line(&mut state, &mode_update("abc", "plan"));
        assert_eq!(current_mode(&out.events), Some(("plan", 3)));
        let chunk = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"still here"}}}});
        assert!(matches!(
            &ADAPTER.parse_line(&mut state, &chunk.to_string()).events[..],
            [AgentEvent::TextDelta { text }] if text == "still here"
        ));
    }

    #[test]
    fn set_mode_switches_only_when_the_agent_accepts() {
        let (mut state, _) = session_with_modes(json!({
            "currentModeId": "ask",
            "availableModes": [{"id": "ask", "name": "Ask"}, {"id": "code", "name": "Code"}]
        }));
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        ADAPTER
            .encode_user_message(&mut state, "hi", start)
            .unwrap()
            .unwrap();

        let (request, accepted) = set_mode(&mut state, "code").unwrap();
        assert_eq!(
            request,
            json!({"jsonrpc":"2.0","id":MODE_REQUEST_IDS,"method":"session/set_mode","params":{"sessionId":"abc","modeId":"code"}})
        );
        let (second, refused) = set_mode(&mut state, "ask").unwrap();
        assert_eq!(second["id"], MODE_REQUEST_IDS + 1);
        assert!(accepted.try_recv().is_err());

        let out = ADAPTER.parse_line(
            &mut state,
            &json!({"jsonrpc":"2.0","id":MODE_REQUEST_IDS,"result":{}}).to_string(),
        );
        assert_eq!(current_mode(&out.events), Some(("code", 2)));
        assert_eq!(accepted.try_recv().unwrap(), Ok(()));

        let out = ADAPTER.parse_line(
            &mut state,
            &json!({"jsonrpc":"2.0","id":MODE_REQUEST_IDS + 1,"error":{"code":-32603,"message":"locked"}})
                .to_string(),
        );
        assert_eq!(out, ParsedTurn::default());
        let error = refused.try_recv().unwrap().unwrap_err();
        assert!(error.contains("locked"), "{error}");

        // The prompt is still the one pending: a mode answer never ends it.
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}"#,
        );
        assert!(matches!(
            &out.events[..],
            [AgentEvent::TurnCompleted { .. }]
        ));

        let error = set_mode(&mut state, "missing").err().unwrap();
        assert!(error.contains("no mode 'missing'"), "{error}");
        let out = ADAPTER.parse_line(&mut state, &mode_update("abc", "ask"));
        assert_eq!(current_mode(&out.events), Some(("ask", 3)));
    }

    #[test]
    fn agents_without_valid_modes_have_no_mode_selector() {
        let before = set_mode(&mut initial(), "ask").err().unwrap();
        assert!(before.contains("not started"), "{before}");
        for modes in [
            Value::Null,
            json!({"currentModeId": "ask", "availableModes": []}),
            json!({"currentModeId": "gone", "availableModes": [{"id": "ask", "name": "Ask"}]}),
            json!({"availableModes": [{"id": "ask", "name": "Ask"}]}),
        ] {
            let (mut state, events) = session_with_modes(modes.clone());
            assert!(
                matches!(&events[..], [AgentEvent::SessionInit { .. }]),
                "{modes}: {events:?}"
            );
            assert_eq!(
                ADAPTER.parse_line(&mut state, &mode_update("abc", "ask")),
                ParsedTurn::default()
            );
            let error = set_mode(&mut state, "ask").err().unwrap();
            assert!(error.contains("announced no modes"), "{error}");
        }
    }

    fn two_modes() -> AdapterState {
        session_with_modes(json!({
            "currentModeId": "ask",
            "availableModes": [{"id": "ask", "name": "Ask"}, {"id": "code", "name": "Code"}]
        }))
        .0
    }

    #[test]
    fn a_prompt_ends_while_a_mode_request_waits_and_neither_answer_counts_for_the_other() {
        let mut state = two_modes();
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        let prompt = ADAPTER
            .encode_user_message(&mut state, "hi", start)
            .unwrap()
            .unwrap();
        let prompt_id = serde_json::from_str::<Value>(&prompt).unwrap()["id"].clone();
        let (request, accepted) = set_mode(&mut state, "code").unwrap();

        // The agent ends the turn before it answers the mode request.
        let out = ADAPTER.parse_line(
            &mut state,
            &json!({"jsonrpc":"2.0","id":prompt_id,"result":{"stopReason":"end_turn"}}).to_string(),
        );
        assert!(
            matches!(&out.events[..], [AgentEvent::TurnCompleted { .. }]),
            "{out:?}"
        );
        assert_eq!(accepted.try_recv(), Err(mpsc::TryRecvError::Empty));

        let out = ADAPTER.parse_line(
            &mut state,
            &json!({"jsonrpc":"2.0","id":request["id"],"result":{}}).to_string(),
        );
        assert_eq!(current_mode(&out.events), Some(("code", 2)));
        assert_eq!(accepted.try_recv(), Ok(Ok(())));
    }

    #[test]
    fn a_mode_request_that_never_reached_the_agent_is_forgotten() {
        let session = super::super::tests::gui_session_for_stop_tests(
            AgentKind::Acp,
            super::super::SessionLane::Custom { env: Vec::new() },
            None,
        );
        *session.adapter_state.lock().unwrap() = two_modes();
        // No writer: the input of the agent is closed.
        assert!(session.writer.lock().unwrap().is_none());
        let manager = super::super::AgentSessionManager::default();
        let id = session.snapshot().id;
        manager
            .sessions
            .lock()
            .unwrap()
            .insert(id.clone(), session.clone());

        let error = manager.acp_set_mode(&id, "code").err().unwrap();
        assert!(error.contains("input is closed"), "{error}");
        let AdapterState::Acp(state) = &*session.adapter_state.lock().unwrap() else {
            unreachable!()
        };
        assert!(state.mode_requests.is_empty());
    }

    #[test]
    fn tool_calls_plans_and_thoughts_between_turns_are_dropped() {
        let base = project("between-turns");
        let mut state = fs_session(&base, false, CanonicalMode::Ask);
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        let updates = [
            json!({"sessionUpdate":"tool_call","toolCallId":"call_1","title":"Read main.rs","kind":"read"}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"call_1","status":"completed"}),
            json!({"sessionUpdate":"plan","entries":[{"content":"Read the code","priority":"high","status":"pending"}]}),
            json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Thinking"}}),
        ];
        let shown = |state: &mut AdapterState| {
            updates
                .iter()
                .map(|line| !update(state, line.clone()).is_empty())
                .collect::<Vec<_>>()
        };

        assert_eq!(shown(&mut state), [false; 4], "before the first turn");
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        ADAPTER
            .encode_user_message(&mut state, "go", start)
            .unwrap()
            .unwrap();
        assert_eq!(shown(&mut state), [true; 4], "during the turn");
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}"#,
        );
        assert!(matches!(
            &out.events[..],
            [AgentEvent::TurnCompleted { .. }]
        ));
        assert_eq!(shown(&mut state), [false; 4], "after the turn");
        fs::remove_dir_all(base).unwrap();
    }

    const ROUTE_VARIABLES: [&str; 4] = [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "OPENAI_BASE_URL",
        "HEADROOM_PROJECT",
    ];

    /// What the agent reads for each route variable: the value Halv sets, else
    /// the one it inherits.
    fn routed_environment(
        route: Option<SavingsRoute<'_>>,
        inherited: &[(&str, &str)],
    ) -> HashMap<String, Option<String>> {
        let lookup = |name: &str| {
            inherited
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        };
        let mut command = std::process::Command::new("agent");
        if let Some(route) = route {
            route.apply(&mut command, lookup);
        }
        let set = command
            .get_envs()
            .filter_map(|(name, value)| {
                Some((name.to_str()?.to_string(), value?.to_str()?.to_string()))
            })
            .collect::<HashMap<_, _>>();
        ROUTE_VARIABLES
            .iter()
            .map(|name| {
                let value = set.get(*name).cloned().or_else(|| lookup(name));
                ((*name).to_string(), value)
            })
            .collect()
    }

    /// The user opted the Claude subscription into the engine.
    const ROUTE: SavingsRoute<'static> = SavingsRoute {
        port: 9123,
        project: "session-123",
        claude_subscription_proxy: true,
    };

    const SUBSCRIPTION_OFF: SavingsRoute<'static> = SavingsRoute {
        claude_subscription_proxy: false,
        ..ROUTE
    };

    fn some(value: &str) -> Option<String> {
        Some(value.to_string())
    }

    #[test]
    fn savings_route_sends_both_formats_through_the_engine() {
        let env = routed_environment(Some(ROUTE), &[]);
        assert_eq!(
            env["ANTHROPIC_BASE_URL"],
            some("http://127.0.0.1:9123/p/session-123")
        );
        assert_eq!(
            env["ANTHROPIC_CUSTOM_HEADERS"],
            some("X-Headroom-Base-Url: https://api.anthropic.com")
        );
        assert_eq!(
            env["OPENAI_BASE_URL"],
            some("http://127.0.0.1:9123/p/session-123/v1")
        );
        assert_eq!(env["HEADROOM_PROJECT"], some("session-123"));

        // The Anthropic base URL of the user becomes the engine upstream.
        let env = routed_environment(
            Some(ROUTE),
            &[("ANTHROPIC_BASE_URL", " https://gateway.example/anthropic ")],
        );
        assert_eq!(
            env["ANTHROPIC_BASE_URL"],
            some("http://127.0.0.1:9123/p/session-123")
        );
        assert_eq!(
            env["ANTHROPIC_CUSTOM_HEADERS"],
            some("X-Headroom-Base-Url: https://gateway.example/anthropic")
        );
    }

    #[test]
    fn savings_route_keeps_an_openai_base_url_the_engine_cannot_reach() {
        for default in [
            "https://api.openai.com/v1",
            "https://api.openai.com/v1/",
            " ",
        ] {
            let env = routed_environment(Some(ROUTE), &[("OPENAI_BASE_URL", default)]);
            assert_eq!(
                env["OPENAI_BASE_URL"],
                some("http://127.0.0.1:9123/p/session-123/v1"),
                "{default:?}"
            );
        }
        let env = routed_environment(
            Some(ROUTE),
            &[("OPENAI_BASE_URL", "https://openrouter.example/api/v1")],
        );
        assert_eq!(
            env["OPENAI_BASE_URL"],
            some("https://openrouter.example/api/v1")
        );
    }

    #[test]
    fn savings_route_adds_its_header_to_the_users_custom_headers() {
        let env = routed_environment(
            Some(ROUTE),
            &[
                ("ANTHROPIC_BASE_URL", "https://gateway.example"),
                (
                    "ANTHROPIC_CUSTOM_HEADERS",
                    "X-Team: platform\nx-headroom-base-url: https://stale.example\n\nX-Trace: on",
                ),
            ],
        );
        assert_eq!(
            env["ANTHROPIC_CUSTOM_HEADERS"],
            some("X-Team: platform\nX-Trace: on\nX-Headroom-Base-Url: https://gateway.example")
        );
    }

    #[test]
    fn engine_off_leaves_the_agent_environment_as_it_is() {
        let inherited = [
            ("ANTHROPIC_BASE_URL", "https://gateway.example"),
            ("ANTHROPIC_CUSTOM_HEADERS", "X-Team: platform"),
            ("OPENAI_BASE_URL", "https://api.openai.com/v1"),
        ];
        let env = routed_environment(None, &inherited);
        for (name, value) in inherited {
            assert_eq!(env[name], some(value), "{name}");
        }
        assert_eq!(env["HEADROOM_PROJECT"], None);
        // Without a base URL of the user, Halv does not add the default one.
        let env = routed_environment(None, &[]);
        assert!(env.values().all(Option::is_none), "{env:?}");
    }

    #[test]
    fn savings_route_keeps_a_subscription_out_of_the_engine_unless_opted_in() {
        let inherited = [
            ("ANTHROPIC_BASE_URL", "https://gateway.example"),
            ("ANTHROPIC_CUSTOM_HEADERS", "X-Team: platform"),
        ];
        for blank_key in [vec![], vec![("ANTHROPIC_API_KEY", " ")]] {
            let inherited = [&inherited[..], &blank_key[..]].concat();
            let env = routed_environment(Some(SUBSCRIPTION_OFF), &inherited);
            assert_eq!(
                env["ANTHROPIC_BASE_URL"],
                some("https://gateway.example"),
                "{blank_key:?}"
            );
            assert_eq!(env["ANTHROPIC_CUSTOM_HEADERS"], some("X-Team: platform"));
            assert_eq!(
                env["OPENAI_BASE_URL"],
                some("http://127.0.0.1:9123/p/session-123/v1")
            );
            assert_eq!(env["HEADROOM_PROJECT"], some("session-123"));
        }
        let env = routed_environment(Some(SUBSCRIPTION_OFF), &[]);
        assert_eq!(env["ANTHROPIC_BASE_URL"], None);
        assert_eq!(env["ANTHROPIC_CUSTOM_HEADERS"], None);
    }

    #[test]
    fn savings_route_sends_an_anthropic_key_through_the_engine_without_the_opt_in() {
        for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] {
            let env = routed_environment(
                Some(SUBSCRIPTION_OFF),
                &[
                    (key, "key"),
                    ("ANTHROPIC_BASE_URL", "https://gateway.example"),
                ],
            );
            assert_eq!(
                env["ANTHROPIC_BASE_URL"],
                some("http://127.0.0.1:9123/p/session-123"),
                "{key}"
            );
            assert_eq!(
                env["ANTHROPIC_CUSTOM_HEADERS"],
                some("X-Headroom-Base-Url: https://gateway.example"),
                "{key}"
            );
        }
    }

    /// The route variables as the started agent process reads them.
    #[cfg(unix)]
    fn agent_process_environment(
        proxy_port: Option<u16>,
        claude_subscription_proxy: bool,
    ) -> HashMap<String, Option<String>> {
        let names = ROUTE_VARIABLES.join(" ");
        let adapter = AcpAdapter::new(
            format!(
                "python3 -c 'import json, os, sys; print(json.dumps({{name: os.environ.get(name) \
                 for name in sys.argv[1:]}}), flush=True); sys.stdin.read()' {names}"
            ),
            flag(false),
            flag(false),
        );
        let database = env::temp_dir().join("halv-acp-route-savings.sqlite");
        let lane = super::super::SessionLane::Custom { env: Vec::new() };
        let extensions = crate::extensions::ExtensionManager::default();
        let cwd = env::current_dir().unwrap();
        let mut state = adapter.new_state(false, CanonicalMode::Ask, Instant::now(), true);
        let mut process = adapter
            .start(
                &LaunchContext {
                    cwd: &cwd,
                    lane: &lane,
                    permission_mode: CanonicalMode::Ask,
                    resume_cli_session_id: None,
                    proxy_port,
                    project: "session-123",
                    savings_database_path: &database,
                    model: None,
                    effort: None,
                    nested_codex_home: None,
                    ponytail_mode: crate::ponytail::PonytailMode::Off,
                    extension_manager: &extensions,
                    account_environment: None,
                    require_codex_subscription: false,
                    subscription_only: false,
                    verified_claude_token: None,
                    automatic_continuation: false,
                    restart_resume: false,
                    claude_subscription_proxy,
                },
                &mut state,
            )
            .unwrap();
        let mut line = String::new();
        BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        process.stop();
        serde_json::from_str(&line).unwrap()
    }

    #[test]
    #[cfg(unix)]
    fn started_agent_reads_the_engine_route_only_while_the_engine_is_on() {
        let _process_env = crate::test_env::ProcessEnv::lock();
        let inherited = ROUTE_VARIABLES
            .iter()
            .chain(&["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"])
            .filter_map(|name| Some((*name, env::var(name).ok()?)))
            .collect::<Vec<_>>();
        let inherited = inherited
            .iter()
            .map(|(name, value)| (*name, value.as_str()))
            .collect::<Vec<_>>();

        let on = agent_process_environment(Some(9123), true);
        assert_eq!(on, routed_environment(Some(ROUTE), &inherited));
        assert_eq!(
            on["ANTHROPIC_BASE_URL"],
            some("http://127.0.0.1:9123/p/session-123")
        );
        let headers = on["ANTHROPIC_CUSTOM_HEADERS"].clone().unwrap();
        let upstream = super::super::claude::anthropic_upstream(
            env::var("ANTHROPIC_BASE_URL").ok().as_deref(),
        );
        assert!(
            headers.ends_with(&format!("X-Headroom-Base-Url: {upstream}")),
            "{headers}"
        );

        let off = agent_process_environment(None, true);
        assert_eq!(off, routed_environment(None, &inherited));
        for name in ROUTE_VARIABLES {
            assert_eq!(off[name], env::var(name).ok(), "{name}");
        }

        let opted_out = agent_process_environment(Some(9123), false);
        assert_eq!(
            opted_out,
            routed_environment(Some(SUBSCRIPTION_OFF), &inherited)
        );
    }

    #[test]
    #[cfg(unix)]
    fn start_hands_the_savings_server_of_its_launch_to_session_new() {
        // Any program that stays up; the test reads the state, not its output.
        let adapter = AcpAdapter::new("cat".into(), flag(false), flag(false));
        let database = env::temp_dir().join("halv-acp-start-savings.sqlite");
        let lane = super::super::SessionLane::Custom { env: Vec::new() };
        let extensions = crate::extensions::ExtensionManager::default();
        let cwd = env::current_dir().unwrap();
        let mut state = adapter.new_state(false, CanonicalMode::Ask, Instant::now(), true);
        let mut process = adapter
            .start(
                &LaunchContext {
                    cwd: &cwd,
                    lane: &lane,
                    permission_mode: CanonicalMode::Ask,
                    resume_cli_session_id: None,
                    proxy_port: None,
                    project: "project-1",
                    savings_database_path: &database,
                    model: None,
                    effort: None,
                    nested_codex_home: None,
                    ponytail_mode: crate::ponytail::PonytailMode::Off,
                    extension_manager: &extensions,
                    account_environment: None,
                    require_codex_subscription: false,
                    subscription_only: false,
                    verified_claude_token: None,
                    automatic_continuation: false,
                    restart_resume: false,
                    claude_subscription_proxy: false,
                },
                &mut state,
            )
            .unwrap();
        process.stop();

        let expected = savings_servers(savings_launch(&database, "project-1"));
        assert_eq!(expected.len(), 1, "{expected:?}");
        let request = session_new(&mut state);
        assert_eq!(request["params"]["mcpServers"], json!(expected));
    }

    #[test]
    fn start_hands_the_saved_session_of_its_launch_to_session_load() {
        let adapter = AcpAdapter::new("cat".into(), flag(false), flag(false));
        let database = env::temp_dir().join("halv-acp-start-load.sqlite");
        let lane = super::super::SessionLane::Custom { env: Vec::new() };
        let extensions = crate::extensions::ExtensionManager::default();
        let cwd = env::current_dir().unwrap();
        let mut state = adapter.new_state(true, CanonicalMode::Ask, Instant::now(), true);
        let mut process = adapter
            .start(
                &LaunchContext {
                    cwd: &cwd,
                    lane: &lane,
                    permission_mode: CanonicalMode::Ask,
                    resume_cli_session_id: Some("saved"),
                    proxy_port: None,
                    project: "project-1",
                    savings_database_path: &database,
                    model: None,
                    effort: None,
                    nested_codex_home: None,
                    ponytail_mode: crate::ponytail::PonytailMode::Off,
                    extension_manager: &extensions,
                    account_environment: None,
                    require_codex_subscription: false,
                    subscription_only: false,
                    verified_claude_token: None,
                    automatic_continuation: false,
                    restart_resume: true,
                    claude_subscription_proxy: false,
                },
                &mut state,
            )
            .unwrap();
        process.stop();

        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}"#,
        );
        let request = serde_json::from_str::<Value>(&out.responses[0]).unwrap();
        assert_eq!(request["method"], "session/load");
        assert_eq!(request["params"]["sessionId"], "saved");
        assert_eq!(request["params"]["cwd"], json!(cwd));
    }

    #[cfg(unix)]
    const SCRIPT: &str = r#"
import json, os, signal, sys
signal.alarm(5)
def read():
    return json.loads(input())
def send(**msg):
    print(json.dumps(dict(jsonrpc='2.0', **msg)), flush=True)
print('starting up', flush=True)
assert read() == dict(jsonrpc='2.0',id=1,method='initialize',params=dict(
    protocolVersion=1,clientInfo=dict(name='halv',version=sys.argv[1]),
    clientCapabilities=dict(fs=dict(readTextFile=False,writeTextFile=False),terminal=sys.argv[2]=='terminal')))
send(id=1,result=dict(protocolVersion=1,agentCapabilities={}))
assert read() == dict(jsonrpc='2.0',id=2,method='session/new',params=dict(cwd=os.getcwd(),mcpServers=[dict(
    name='halv-savings',command='/opt/halv',args=['--mcp-savings','--session','p'],env=[dict(name='DBUS_SESSION_BUS_ADDRESS',value='unix:path=/bus')])]))
modes = dict(currentModeId='ask',availableModes=[dict(id='ask',name='Ask'),dict(id='code',name='Code')])
send(id=2,result=dict(sessionId='s',**(dict(modes=modes) if sys.argv[2]=='modes' else {})))
assert read() == dict(jsonrpc='2.0',id=3,method='session/prompt',params=dict(sessionId='s',prompt=[dict(type='text',text='hello')]))
if sys.argv[2]=='modes':
    send(method='session/update',params=dict(sessionId='s',update=dict(sessionUpdate='current_mode_update',currentModeId='code')))
    request = read()
    assert request == dict(jsonrpc='2.0',id=request['id'],method='session/set_mode',params=dict(sessionId='s',modeId='ask')), request
    send(id=request['id'],result={})
    send(id=3,result=dict(stopReason='end_turn'))
    sys.exit(0)
if sys.argv[2]=='child':
    import subprocess
    child = subprocess.Popen(['sleep', '6'], stderr=subprocess.DEVNULL)
    print(child.pid, flush=True)
    signal.pause()
if sys.argv[2]=='terminal':
    send(id='t',method='terminal/create',params=dict(sessionId='s',command='sleep 30 & echo $$ $!; wait'))
    terminal = read()['result']['terminalId']
    output = ''
    while not output.endswith('\n'):
        send(id='o',method='terminal/output',params=dict(sessionId='s',terminalId=terminal))
        output = read()['result']['output']
    print(output.strip(), flush=True)
    signal.pause()
if sys.argv[2]=='exit':
    print('x'*12000, file=sys.stderr)
    print('lost connection', file=sys.stderr)
    sys.exit(7)
send(id=3,method='session/request_permission',params=dict(sessionId='s',toolCall=dict(title='Run tests',toolCallId='t'),options=[dict(optionId='yes',name='Allow',kind='allow_once'),dict(optionId='never',name='Always reject',kind='reject_always'),dict(optionId='no',name='Reject',kind='reject_once')]))
assert read() == dict(jsonrpc='2.0',id=3,result=dict(outcome=dict(outcome='selected',optionId='no')))
send(id='fs',method='fs/read_text_file',params={})
assert read() == dict(jsonrpc='2.0',id='fs',error=dict(code=-32601,message='Method not found'))
for text in ['Hello', ' there']:
    send(method='session/update',params=dict(sessionId='s',update=dict(sessionUpdate='agent_message_chunk',content=dict(type='text',text=text))))
send(id=3,result=dict(stopReason='end_turn'))
"#;

    #[cfg(unix)]
    fn drive(mode: &'static str) -> Vec<AgentEvent> {
        drive_process(mode).1
    }

    #[cfg(unix)]
    fn drive_process(mode: &'static str) -> (u32, Vec<AgentEvent>) {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let command = format!(
                "python3 -c {} {} {mode}",
                shell_words::quote(SCRIPT),
                env!("CARGO_PKG_VERSION")
            );
            let adapter = AcpAdapter::new(command, flag(false), flag(mode == "terminal"));
            let mut state = ADAPTER.new_state(
                false,
                if mode == "terminal" {
                    CanonicalMode::SkipAll
                } else {
                    CanonicalMode::Ask
                },
                Instant::now(),
                true,
            );
            let AdapterState::Acp(inner) = &mut state else {
                unreachable!()
            };
            inner.mcp_servers = savings_servers(Ok(crate::savings_mcp::SavingsMcpLaunchConfig {
                command: "/opt/halv".into(),
                args: vec!["--mcp-savings".into(), "--session".into(), "p".into()],
                env: [("DBUS_SESSION_BUS_ADDRESS".into(), "unix:path=/bus".into())].into(),
            }));
            let mut process = adapter
                .spawn(&env::current_dir().unwrap(), inner, None)
                .unwrap();
            let tail = Arc::new(Mutex::new(super::super::StderrTail::new(512)));
            let stderr =
                super::super::spawn_stderr_reader(tail.clone(), process.stderr.take().unwrap());
            let writer = super::super::ProtocolWriter::spawn(process.stdin.take().unwrap());
            assert!(adapter
                .encode_user_message(
                    &mut state,
                    "hello",
                    TurnKind::Start {
                        cli_session_id: None
                    }
                )
                .unwrap()
                .is_none());
            let mut events = vec![];
            let mut mode_replies = vec![];
            for line in BufReader::new(process.stdout.take().unwrap()).lines() {
                let line = line.unwrap();
                // The fixture prints the process ids that must not outlive the stop.
                let pids = line
                    .split_whitespace()
                    .map(str::parse::<i32>)
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap_or_default();
                if !pids.is_empty() {
                    assert_eq!(pids.len(), if mode == "terminal" { 2 } else { 1 });
                    for &pid in &pids {
                        assert!(pid > 1);
                        assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
                    }
                    let session = super::super::tests::gui_session_for_stop_tests(
                        AgentKind::Acp,
                        super::super::SessionLane::Custom { env: Vec::new() },
                        None,
                    );
                    // The session owns the terminals of the agent, as a running one does.
                    std::mem::swap(&mut *session.adapter_state.lock().unwrap(), &mut state);
                    *session.process.lock().unwrap() = process.child.take();
                    *session.writer.lock().unwrap() = Some(writer);
                    let mut snapshot = session.snapshot();
                    snapshot.model = Some("acp".into());
                    snapshot.ponytail_mode = Some(crate::ponytail::PonytailMode::Off);
                    let reusable = || {
                        super::super::ConversationLaunch::default().reuses(
                            session.conversation_facts(
                                &snapshot,
                                AgentKind::Acp,
                                &session.lane,
                                &session.permission_mode,
                                crate::ponytail::PonytailMode::Off,
                                "acp",
                            ),
                        )
                    };
                    assert!(reusable());
                    assert!(session.request_kill().unwrap());
                    assert!(!reusable());
                    super::super::stop_managed_child(&session);
                    stderr.join().unwrap();
                    for target in std::iter::once(process.pid as i32).chain(pids) {
                        let deadline = Instant::now() + Duration::from_secs(2);
                        while unsafe { libc::kill(target, 0) } == 0 {
                            assert!(Instant::now() < deadline, "process {target} survived stop");
                            thread::sleep(Duration::from_millis(10));
                        }
                    }
                    tx.send((process.pid, events)).unwrap();
                    return;
                }
                let out = adapter.parse_line(&mut state, &line);
                for event in out.events {
                    if let AgentEvent::SessionInit { cli_session_id, .. } = &event {
                        assert!(state.begin_init_flush());
                        while let Some(text) = state.next_queued_message() {
                            let line = adapter
                                .encode_user_message(
                                    &mut state,
                                    &text,
                                    TurnKind::Queued { cli_session_id },
                                )
                                .unwrap()
                                .unwrap();
                            writer.enqueue_line(&line).unwrap();
                        }
                    }
                    // When the agent switches to "code", the window asks for "ask" back.
                    if let AgentEvent::AcpModesChanged { modes } = &event {
                        if modes.current_mode_id == "code" {
                            let AdapterState::Acp(inner) = &mut state else {
                                unreachable!()
                            };
                            let (_, line, reply) = inner.set_mode("ask").unwrap();
                            writer.enqueue_line(&line).unwrap();
                            mode_replies.push(reply);
                        }
                    }
                    events.push(event);
                }
                for reply in out.responses {
                    writer.enqueue_line(&reply).unwrap();
                }
            }
            let status = process.child.take().unwrap().wait().unwrap();
            stderr.join().unwrap();
            for reply in mode_replies {
                assert_eq!(reply.try_recv(), Ok(Ok(())));
            }
            events.extend(exit_event(
                &mut state,
                status.code(),
                &tail.lock().unwrap().snapshot(),
            ));
            tx.send((process.pid, events)).unwrap();
        });
        rx.recv_timeout(Duration::from_secs(8))
            .expect("ACP fixture timed out")
    }

    #[test]
    #[cfg(unix)]
    fn stopping_the_agent_kills_its_terminals_and_what_they_started() {
        drive_process("terminal");
    }

    #[test]
    #[cfg(unix)]
    fn stop_kills_acp_agent_and_child_then_send_starts_fresh() {
        let (first, _) = drive_process("child");
        let (second, events) = drive_process("ok");
        assert_ne!(first, second);
        assert!(matches!(
            events.last(),
            Some(AgentEvent::TurnCompleted { .. })
        ));
    }

    #[test]
    #[cfg(unix)]
    fn stdio_handshake_requests_and_streamed_answer() {
        let events = drive("ok");
        assert!(
            matches!(&events[..],[
            AgentEvent::SessionInit{cli_session_id,..},
            AgentEvent::TextDelta{text:declined},
            AgentEvent::TextDelta{text:first},
            AgentEvent::TextDelta{text:second},
            AgentEvent::TurnCompleted{..}
        ] if cli_session_id=="s" && declined.contains("Run tests") && declined.contains("declined") && first=="Hello" && second==" there"),
            "{events:?}"
        );
    }

    #[test]
    #[cfg(unix)]
    fn stdio_modes_follow_the_agent_and_set_mode_round_trips() {
        let events = drive("modes");
        let modes = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::AcpModesChanged { modes } => {
                    Some((modes.current_mode_id.as_str(), modes.revision))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(modes, [("ask", 1), ("code", 2), ("ask", 3)], "{events:?}");
        assert!(
            matches!(
                &events[..],
                [
                    AgentEvent::SessionInit { .. },
                    ..,
                    AgentEvent::TurnCompleted { .. }
                ]
            ),
            "{events:?}"
        );
    }

    #[test]
    #[cfg(unix)]
    fn mid_prompt_exit_reports_bounded_stderr() {
        let events = drive("exit");
        assert!(
            matches!(&events[..],[AgentEvent::SessionInit{..}, AgentEvent::ProtocolError{message}] if message.contains("status 7") && message.ends_with("lost connection") && message.len()<560),
            "{events:?}"
        );
    }

    #[test]
    fn spawn_failure_is_actionable() {
        let adapter = AcpAdapter::new("python3".into(), flag(false), flag(false));
        let AdapterState::Acp(mut state) = initial() else {
            unreachable!()
        };
        let result = adapter.spawn(Path::new("/nonexistent-acp-worktree"), &mut state, None);
        assert!(matches!(result,Err(message) if message.contains("Failed to start ACP agent")));
    }
}
