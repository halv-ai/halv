mod app_folders;
#[cfg(any(target_os = "linux", all(unix, test)))]
mod appimage;
pub mod apply_patch;
mod bwrap;
#[cfg(all(test, windows))]
pub(crate) mod held_process;
#[cfg(target_os = "linux")]
mod linux_tree;
#[cfg(any(target_os = "linux", all(unix, test)))]
mod mount_paths;
#[cfg(target_os = "macos")]
mod process_tree;
mod protected_names;

use crate::host_env;
pub use apply_patch::{ApplyPatchSummary, FileSnapshot, ParsedPatch, PatchFileChange};
#[cfg(target_os = "macos")]
use process_tree::SandboxTag;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(not(test))]
use std::io::Write;
use std::{
    collections::{hash_map::DefaultHasher, BTreeMap, BTreeSet, HashSet},
    ffi::OsString,
    fs,
    hash::{Hash, Hasher},
    io::{self, Read},
    path::{Component, Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

pub const DEFAULT_TIMEOUT_MS: u64 = 10_000;
pub const MAX_TIMEOUT_MS: u64 = 10 * 60 * 1000;
pub const CAPTURE_LIMIT_BYTES: usize = 1024 * 1024;
pub const MODEL_OUTPUT_LIMIT_BYTES: usize = 10_000;

const SANDBOX_EXEC_PATH: &str = "/usr/bin/sandbox-exec";
const BASH_PATH: &str = "/bin/bash";
const GIT_PATH: &str = "git";
const GH_PATH: &str = "gh";
const HALV_RTK_BINARY_ENV: &str = "HALV_RTK_BINARY";
const HEADROOM_WORKSPACE_DIR_ENV: &str = "HEADROOM_WORKSPACE_DIR";
pub(crate) const RTK_DB_PATH_ENV: &str = "RTK_DB_PATH";
const RTK_TELEMETRY_DISABLED_ENV: &str = "RTK_TELEMETRY_DISABLED";
const RTK_REWRITE_TIMEOUT: Duration = Duration::from_secs(10);
const RTK_REWRITE_OUTPUT_LIMIT_BYTES: usize = 64 * 1024;
const AUTO_BRANCH_PREFIX: &str = "halv/";
const READER_DRAIN_GRACE: Duration = Duration::from_millis(300);
const CHILD_KILL_GRACE: Duration = Duration::from_millis(500);
const PROTECTED_ROOT_NAMES: &[&str] = &[".git", ".codex", ".halv", ".agents"];
const RTK_STATE_DIRECTORY_PREFIX: &str = "halv-rtk-";
static RTK_STATE_DIRECTORY: OnceLock<PathBuf> = OnceLock::new();
const LAUNCHER_DIRECTORY_NAME: &str = "launchers";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxPermissions {
    #[default]
    UseDefault,
    WithAdditionalPermissions,
    RequireEscalated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalPolicy {
    ReadOnly,
    Ask,
    OnRequest,
    #[serde(alias = "on-failure")]
    OnFailure,
    Never,
    SkipAll,
}

impl ApprovalPolicy {
    pub fn from_storage(value: Option<&str>, trust_level: Option<&str>) -> Self {
        match value {
            Some("read_only") => Self::ReadOnly,
            Some("ask") => Self::Ask,
            Some("on_request") => Self::OnRequest,
            Some("on-failure" | "on_failure") => Self::OnFailure,
            Some("never") => Self::Never,
            Some("skip_all") => Self::SkipAll,
            _ => match trust_level {
                Some("trusted") => Self::OnRequest,
                Some("untrusted") => Self::Ask,
                _ => Self::Ask,
            },
        }
    }

    pub fn workspace_write_enabled(self) -> bool {
        matches!(
            self,
            Self::Ask | Self::OnRequest | Self::OnFailure | Self::Never | Self::SkipAll
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRoots {
    roots: Vec<PathBuf>,
    danger_full_access: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedWritePath {
    pub absolute_path: PathBuf,
    pub real_path: PathBuf,
    pub is_writable: bool,
    pub is_protected: bool,
}

impl WorkspaceRoots {
    pub fn for_cwd(cwd: impl AsRef<Path>) -> Self {
        let mut roots = vec![normalize_path_lexically(cwd.as_ref())];
        roots.extend(scratch_roots());
        Self::new(roots)
    }

    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self::new_with_access(roots, false)
    }

    fn new_with_access(roots: Vec<PathBuf>, danger_full_access: bool) -> Self {
        let mut deduped = BTreeSet::new();
        let mut stable_roots = Vec::new();
        for root in roots {
            let mut normalized = normalize_path_lexically(&root);
            if !normalized.is_absolute() {
                if let Ok(current_dir) = std::env::current_dir() {
                    normalized = normalize_path_lexically(&current_dir.join(normalized));
                }
            }
            if std::fs::symlink_metadata(&normalized)
                .is_ok_and(|metadata| metadata.file_type().is_symlink())
            {
                continue;
            }
            stable_roots.push(
                normalized
                    .canonicalize()
                    .map(|path| normalize_path_lexically(&path))
                    .unwrap_or(normalized),
            );
        }
        let roots = stable_roots
            .into_iter()
            .filter(|path| deduped.insert(path.clone()))
            .collect();
        Self {
            roots,
            danger_full_access,
        }
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    pub fn with_danger_full_access(self) -> Self {
        Self {
            danger_full_access: true,
            ..self
        }
    }

    pub fn danger_full_access(&self) -> bool {
        self.danger_full_access
    }

    pub fn contains_writable_path(&self, path: &Path) -> bool {
        self.resolve_write_path(path)
            .is_ok_and(|resolved| resolved.is_writable)
    }

    pub fn is_protected_path(&self, path: &Path) -> bool {
        self.resolve_write_path(path)
            .map(|resolved| resolved.is_protected)
            .unwrap_or_else(|_| {
                self.is_protected_path_lexically(path)
                    || protected_names::path_is_protected_by_other_name(
                        &normalize_path_lexically(path),
                        &self.roots,
                    )
            })
    }

    pub fn resolve_write_path(&self, path: &Path) -> Result<ResolvedWritePath, String> {
        let absolute_path = normalize_path_lexically(path);
        if !absolute_path.is_absolute() {
            return Err(format!(
                "`{}` is not an absolute path",
                absolute_path.display()
            ));
        }
        if self.danger_full_access {
            return Ok(ResolvedWritePath {
                absolute_path: absolute_path.clone(),
                real_path: absolute_path,
                is_writable: true,
                is_protected: false,
            });
        }

        let real_path = resolve_real_path_without_symlinks(&absolute_path)?;
        let real_roots = self.real_roots()?;
        // The name checks compare bytes. The last two checks also find a
        // protected directory by another name of the same directory. They
        // only add refusals.
        let is_protected = path_is_protected(&absolute_path, &real_roots)
            || path_is_protected(&real_path, &real_roots)
            || protected_names::path_is_protected_by_other_name(&absolute_path, &real_roots)
            || protected_names::path_is_protected_by_other_name(&real_path, &real_roots);
        let is_writable = real_roots
            .iter()
            .any(|root| path_is_within(&real_path, root))
            && !is_protected
            && !app_folders::refuses_write(&real_path, &real_roots)
                .map_err(|error| format!("failed to protect the app data folder: {error}"))?;

        Ok(ResolvedWritePath {
            absolute_path,
            real_path,
            is_writable,
            is_protected,
        })
    }

    pub fn approved_patch_roots(
        &self,
        cwd: &Path,
        approved_paths: &[String],
    ) -> Result<Self, String> {
        let mut roots = self.roots.clone();
        for path in approved_paths {
            let absolute = resolve_workspace_path(cwd, path)?;
            let resolved = self.resolve_write_path(&absolute)?;
            if !self.danger_full_access && resolved.is_protected {
                return Err(format!("`{path}` is under a protected top-level directory"));
            }
            roots.push(resolved.real_path);
        }
        Ok(Self::new_with_access(roots, self.danger_full_access))
    }

    fn real_roots(&self) -> Result<Vec<PathBuf>, String> {
        self.validate_roots()?;
        Ok(self.roots.clone())
    }

    fn validate_roots(&self) -> Result<(), String> {
        for root in &self.roots {
            match std::fs::symlink_metadata(root) {
                Ok(metadata) => {
                    if metadata.file_type().is_symlink() {
                        return Err(format!(
                            "workspace root became a symbolic link: {}",
                            root.display()
                        ));
                    }
                    let canonical = root.canonicalize().map_err(|error| {
                        format!(
                            "failed to revalidate workspace root `{}`: {error}",
                            root.display()
                        )
                    })?;
                    if !same_path(&normalize_path_lexically(&canonical), root) {
                        return Err(format!(
                            "workspace root identity changed: {}",
                            root.display()
                        ));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    let resolved = resolve_real_path_without_symlinks(root)?;
                    if !same_path(&resolved, root) {
                        return Err(format!(
                            "workspace root resolves through a symbolic link: {}",
                            root.display()
                        ));
                    }
                }
                Err(error) => {
                    return Err(format!(
                        "failed to inspect workspace root `{}`: {error}",
                        root.display()
                    ));
                }
            }
        }
        Ok(())
    }

    fn is_protected_path_lexically(&self, path: &Path) -> bool {
        let path = normalize_path_lexically(path);
        self.roots.iter().any(|root| {
            PROTECTED_ROOT_NAMES
                .iter()
                .map(|name| normalize_path_lexically(&root.join(name)))
                .any(|protected| path_is_within_protected(&path, &protected))
        })
    }
}

/// Scratch roots that a workspace-write turn can write in addition to the
/// project.
#[cfg(not(windows))]
fn scratch_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let system_tmp = PathBuf::from("/tmp");
    roots.push(system_tmp.canonicalize().unwrap_or(system_tmp));
    if let Some(tmpdir) = std::env::var_os("TMPDIR").map(PathBuf::from) {
        roots.push(tmpdir.canonicalize().unwrap_or(tmpdir));
    }
    roots
}

/// Scratch roots that a workspace-write turn can write in addition to the
/// project. On Windows this is only the temp directory of the user (`%TMP%`
/// or `%TEMP%`), which the product also uses for the RTK state. Windows has
/// no "/tmp" (it becomes "<drive>:\tmp"), and TMPDIR is not used because Git
/// Bash sets it to the Unix path "/tmp".
#[cfg(windows)]
fn scratch_roots() -> Vec<PathBuf> {
    // Without TMP and TEMP, temp_dir() gives the user profile or the Windows
    // directory. These are not scratch directories.
    if std::env::var_os("TMP").is_none() && std::env::var_os("TEMP").is_none() {
        return Vec::new();
    }
    let temp_dir = canonical_temp_directory();
    if !temp_dir.is_absolute() || temp_dir.parent().is_none() {
        return Vec::new();
    }
    vec![temp_dir]
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PatchSafety {
    AutoApproved,
    RequiresApproval(Vec<String>),
    Denied(String),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchStatus {
    pub is_git_repo: bool,
    pub branch: Option<String>,
    pub default_branch: Option<String>,
    pub clean: Option<bool>,
    pub auto_created_branch: Option<String>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone)]
pub enum FirstWriteAction {
    Proceed(BranchStatus),
    RequiresConfirmation(BranchStatus),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
enum PatchHelperRequest {
    Apply {
        cwd: String,
        patch: String,
        roots: Vec<String>,
        staging_paths: BTreeMap<PathBuf, PathBuf>,
    },
    Restore {
        cwd: String,
        snapshots: Vec<FileSnapshot>,
        roots: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyPatchHelperResponse {
    ok: bool,
    summary: Option<ApplyPatchSummary>,
    error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewDecision {
    Approved,
    ApprovedForSession,
    ApprovedPaths {
        paths: Vec<String>,
        remember: bool,
    },
    McpElicitation {
        action: String,
        content: Option<Value>,
    },
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ApprovalKey {
    pub conversation_id: String,
    pub project_root: String,
    pub command: String,
    pub cwd: String,
    pub sandbox_permissions: SandboxPermissions,
    pub login: bool,
    pub timeout_ms: u64,
    pub additional_permissions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PatchApprovalKey {
    conversation_id: String,
    project_root: PathBuf,
    real_path: PathBuf,
}

impl ApprovalKey {
    pub fn new(
        command: impl Into<String>,
        cwd: impl Into<String>,
        sandbox_permissions: SandboxPermissions,
        login: bool,
        timeout_ms: u64,
        additional_permissions: Vec<String>,
    ) -> Self {
        Self::new_scoped(
            "",
            "",
            command,
            cwd,
            sandbox_permissions,
            login,
            timeout_ms,
            additional_permissions,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_scoped(
        conversation_id: impl Into<String>,
        project_root: impl Into<String>,
        command: impl Into<String>,
        cwd: impl Into<String>,
        sandbox_permissions: SandboxPermissions,
        login: bool,
        timeout_ms: u64,
        mut additional_permissions: Vec<String>,
    ) -> Self {
        additional_permissions.sort();
        additional_permissions.dedup();
        Self {
            conversation_id: conversation_id.into(),
            project_root: project_root.into(),
            command: command.into(),
            cwd: cwd.into(),
            sandbox_permissions,
            login,
            timeout_ms,
            additional_permissions,
        }
    }
}

#[derive(Debug, Default)]
pub struct ApprovalCache {
    keys: Mutex<HashSet<ApprovalKey>>,
    patch_paths: Mutex<HashSet<PatchApprovalKey>>,
}

impl ApprovalCache {
    pub fn contains(&self, key: &ApprovalKey) -> bool {
        self.keys
            .lock()
            .expect("approval cache lock poisoned")
            .contains(key)
    }

    pub fn approve_for_session(&self, key: ApprovalKey) {
        self.keys
            .lock()
            .expect("approval cache lock poisoned")
            .insert(key);
    }

    pub fn contains_patch_path(&self, path: &PatchApprovalKey) -> bool {
        self.patch_paths
            .lock()
            .expect("patch approval cache lock poisoned")
            .contains(path)
    }

    pub fn approve_patch_paths<I>(&self, paths: I)
    where
        I: IntoIterator<Item = PatchApprovalKey>,
    {
        self.patch_paths
            .lock()
            .expect("patch approval cache lock poisoned")
            .extend(paths);
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShellCommandRequest {
    pub command: String,
    #[serde(default)]
    pub workdir: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub login: Option<bool>,
    #[serde(default)]
    pub sandbox_permissions: SandboxPermissions,
    #[serde(default)]
    pub justification: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub prefix_rule: Option<Vec<String>>,
    #[serde(default)]
    pub additional_permissions: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub platform: String,
    pub sandbox_available: bool,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct ExecResult {
    pub exit_code: i32,
    pub timed_out: bool,
    pub wall_time: Duration,
    #[allow(dead_code)]
    pub captured_output: String,
    pub model_output: String,
    pub truncated_output: bool,
    pub rtk_route: Option<RtkRouteKind>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RtkRouteKind {
    Rewritten,
    Tracked,
}

impl RtkRouteKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rewritten => "rewritten",
            Self::Tracked => "tracked",
        }
    }
}

#[derive(Debug)]
pub enum ExecError {
    Cancelled,
    Spawn(String),
    Join(String),
}

impl std::fmt::Display for ExecError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExecError::Cancelled => formatter.write_str("Chat request cancelled"),
            ExecError::Spawn(message) => write!(formatter, "{message}"),
            ExecError::Join(message) => write!(formatter, "{message}"),
        }
    }
}

impl std::error::Error for ExecError {}

type OutputHandler = dyn Fn(&[u8]) + Send + Sync + 'static;

#[derive(Clone)]
pub struct OutputCallback(Arc<OutputHandler>);

impl OutputCallback {
    pub fn new(callback: impl Fn(&[u8]) + Send + Sync + 'static) -> Self {
        Self(Arc::new(callback))
    }

    fn emit(&self, chunk: &[u8]) {
        (self.0)(chunk);
    }
}

#[derive(Debug)]
struct ExecPlan {
    command: String,
    cwd: PathBuf,
    timeout_ms: u64,
    login: bool,
    rtk_binary: Option<PathBuf>,
    rtk_database_path: PathBuf,
}

#[derive(Debug)]
struct ActiveRtk {
    binary: PathBuf,
    database_path: PathBuf,
    path: OsString,
}

#[derive(Debug)]
enum RtkRoute {
    /// RTK recognized the command and supplied a token-filtering replacement.
    Rewritten { command: String, runtime: ActiveRtk },
    /// RTK did not have a safe filter for this command. Execute it unchanged
    /// through `rtk proxy` so first-turn adoption and accounting still work.
    Tracked { runtime: ActiveRtk },
}

#[derive(Debug)]
struct RtkRewriteAttempt {
    route: Option<RtkRoute>,
    warning: Option<String>,
}

impl RtkRewriteAttempt {
    fn unavailable() -> Self {
        Self {
            route: None,
            warning: None,
        }
    }

    fn routed(route: RtkRoute) -> Self {
        Self {
            route: Some(route),
            warning: None,
        }
    }

    fn fallback(warning: String) -> Self {
        Self {
            route: None,
            warning: Some(warning),
        }
    }

    fn log_warning(self) -> Option<RtkRoute> {
        if let Some(warning) = self.warning {
            eprintln!("{warning}");
        }
        self.route
    }
}

#[derive(Debug, Clone, Copy)]
struct RtkRewriteProbeOptions {
    sandbox_mode: SandboxMode,
    timeout: Duration,
}

impl RtkRoute {
    fn runtime(&self) -> &ActiveRtk {
        match self {
            Self::Rewritten { runtime, .. } | Self::Tracked { runtime } => runtime,
        }
    }

    fn kind(&self) -> RtkRouteKind {
        match self {
            Self::Rewritten { .. } => RtkRouteKind::Rewritten,
            Self::Tracked { .. } => RtkRouteKind::Tracked,
        }
    }
}

/// The hook notices that RTK 0.42.4 writes to stderr at the start of each
/// run. RTK writes one when a Claude Code folder exists and has no current
/// RTK hook, at most once a day. The sandbox prevents RTK from updating the
/// marker file of that limit, so a sandboxed RTK writes the notice on each
/// run. Halv does not install the hook, and the notice is not output of the
/// command. See `rtk_hook_notices_match_reviewed_pin` before updating RTK.
const RTK_HOOK_NOTICES: [&[u8]; 2] = [
    "[rtk] /!\\ No hook installed — run `rtk init -g` for automatic token savings\n".as_bytes(),
    "[rtk] /!\\ Hook outdated — run `rtk init -g` to update\n".as_bytes(),
];

/// Removes the RTK hook notices from the stderr stream of a command that
/// runs through RTK. The filter removes only a complete line that is equal to
/// a notice. It holds back bytes only while the current line can still become
/// a notice, so other output streams without a wait.
#[derive(Debug, Default)]
struct RtkHookNoticeFilter {
    /// The start of the current line, while it is a prefix of a notice.
    pending: Vec<u8>,
    /// True when the current line can no longer be a notice.
    mid_line: bool,
}

impl RtkHookNoticeFilter {
    fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        let mut output = Vec::with_capacity(chunk.len());
        for &byte in chunk {
            if self.mid_line {
                output.push(byte);
                self.mid_line = byte != b'\n';
                continue;
            }
            self.pending.push(byte);
            if RTK_HOOK_NOTICES.contains(&self.pending.as_slice()) {
                self.pending.clear();
            } else if !RTK_HOOK_NOTICES
                .iter()
                .any(|notice| notice.starts_with(&self.pending))
            {
                output.append(&mut self.pending);
                self.mid_line = byte != b'\n';
            }
        }
        output
    }

    /// Gives the held bytes at the end of the stream. They are the start of
    /// a notice without its line end, so they are not a notice.
    fn finish(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pending)
    }
}

/// Gives `command` the child environment of the current test. Outside tests,
/// the function does nothing.
fn apply_test_child_env(command: &mut Command) {
    #[cfg(test)]
    crate::test_env::ChildEnv::current().apply_to(command);
    #[cfg(not(test))]
    let _ = command;
}

#[derive(Debug)]
struct Capture {
    bytes: Vec<u8>,
    total_bytes: usize,
    truncated: bool,
    limit_bytes: usize,
}

impl Default for Capture {
    fn default() -> Self {
        Self::with_limit(CAPTURE_LIMIT_BYTES)
    }
}

impl Capture {
    fn with_limit(limit_bytes: usize) -> Self {
        Self {
            bytes: Vec::new(),
            total_bytes: 0,
            truncated: false,
            limit_bytes,
        }
    }

    fn push(&mut self, chunk: &[u8]) -> usize {
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());
        if self.bytes.len() >= self.limit_bytes {
            self.truncated = true;
            return 0;
        }
        let remaining = self.limit_bytes - self.bytes.len();
        let keep = remaining.min(chunk.len());
        self.bytes.extend_from_slice(&chunk[..keep]);
        if keep < chunk.len() {
            self.truncated = true;
        }
        keep
    }
}

struct ReaderHandle {
    stop: Arc<AtomicBool>,
    handle: thread::JoinHandle<()>,
}

pub fn shell_command_tool_schema() -> Value {
    json!({
        "type": "function",
        "name": "shell_command",
        "description": "Runs a shell command and returns its output.",
        "strict": false,
        "parameters": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "The shell command to execute as a shell script."
                },
                "workdir": {
                    "type": "string",
                    "description": "The working directory for the command. Defaults to the conversation cwd or project root."
                },
                "timeout_ms": {
                    "type": "integer",
                    "description": "The command timeout in milliseconds.",
                    "default": DEFAULT_TIMEOUT_MS,
                    "minimum": 1,
                    "maximum": MAX_TIMEOUT_MS
                },
                "login": {
                    "type": "boolean",
                    "description": "Run the shell as a login shell.",
                    "default": false
                },
                "sandbox_permissions": {
                    "type": "string",
                    "description": "Requested sandbox permissions for this command.",
                    "enum": ["use_default", "with_additional_permissions", "require_escalated"]
                },
                "justification": {
                    "type": "string",
                    "description": "User-facing justification shown when approval is required."
                },
                "prefix_rule": {
                    "type": "array",
                    "description": "Reusable approval prefix for this command.",
                    "items": { "type": "string" }
                },
                "additional_permissions": {
                    "type": "array",
                    "description": "Additional sandbox permissions requested by the model.",
                    "items": { "type": "string" }
                }
            },
            "required": ["command"]
        }
    })
}

pub fn read_only_seatbelt_policy() -> String {
    read_only_seatbelt_policy_with_rtk(None)
}

fn read_only_seatbelt_policy_with_rtk(shared_rtk_state_dir: Option<&Path>) -> String {
    let mut lines = [
        "(version 1)",
        "(deny default)",
        "(deny file-write*)",
        "(deny network*)",
        "(allow file-read*)",
        "(allow file-write-data",
        "  (require-any",
        "    (path \"/dev/null\")",
        "    (path \"/dev/zero\")",
        "    (path \"/dev/dtracehelper\")",
        "    (path \"/dev/tty\")",
        "    (path \"/dev/random\")",
        "    (path \"/dev/urandom\")",
        "    (path \"/dev/stdin\")",
        "    (path \"/dev/stdout\")",
        "    (path \"/dev/stderr\")",
        "    (subpath \"/dev/fd\")))",
        "(allow process-fork)",
        "(allow process-exec)",
        "(allow sysctl-read)",
        "(allow signal (target same-sandbox))",
    ]
    .into_iter()
    .map(str::to_string)
    .collect::<Vec<_>>();

    if let Some(state_dir) = shared_rtk_state_dir {
        let state_dir = sbpl_escape_path(state_dir);
        lines.push(format!("(allow file-write* (subpath \"{state_dir}\"))"));
        lines.push(format!("(allow file-write* (path \"{state_dir}\"))"));
    }

    lines.join("\n")
}

pub fn workspace_write_seatbelt_policy(roots: &WorkspaceRoots) -> Result<String, String> {
    workspace_write_seatbelt_policy_with_rtk(roots, None)
}

fn workspace_write_seatbelt_policy_with_rtk(
    roots: &WorkspaceRoots,
    shared_rtk_state_dir: Option<&Path>,
) -> Result<String, String> {
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(deny network*)".to_string(),
        "(allow file-read*)".to_string(),
        "(allow file-write-data".to_string(),
        "  (require-any".to_string(),
        "    (path \"/dev/null\")".to_string(),
        "    (path \"/dev/zero\")".to_string(),
        "    (path \"/dev/dtracehelper\")".to_string(),
        "    (path \"/dev/tty\")".to_string(),
        "    (path \"/dev/random\")".to_string(),
        "    (path \"/dev/urandom\")".to_string(),
        "    (path \"/dev/stdin\")".to_string(),
        "    (path \"/dev/stdout\")".to_string(),
        "    (path \"/dev/stderr\")".to_string(),
        "    (subpath \"/dev/fd\")))".to_string(),
        "(allow process-fork)".to_string(),
        "(allow process-exec)".to_string(),
        "(allow sysctl-read)".to_string(),
        "(allow signal (target same-sandbox))".to_string(),
    ];

    for root in roots.roots() {
        let root = sbpl_escape_path(root);
        lines.push(format!("(allow file-write* (subpath \"{root}\"))"));
        lines.push(format!("(allow file-write* (path \"{root}\"))"));
    }

    let all_roots = roots.roots().iter().collect::<Vec<_>>();
    let exposed = app_folders::exposed(&all_roots).map_err(|error| {
        format!("failed to protect the app data folder; command not run: {error}")
    })?;
    for folder in &exposed.folders {
        let path = sbpl_escape_path(folder);
        lines.push(format!("(deny file-write* (subpath \"{path}\"))"));
        for root in roots.roots() {
            if app_folders::is_inside(root, folder) {
                let root = sbpl_escape_path(root);
                lines.push(format!("(allow file-write* (subpath \"{root}\"))"));
            }
        }
    }
    for directory in &exposed.directories {
        let directory = sbpl_escape_path(directory);
        lines.push(format!(
            "(deny file-write-unlink (literal \"{directory}\"))"
        ));
    }
    for link in &exposed.links {
        let link = sbpl_escape_path(link);
        lines.push(format!("(deny file-write* (literal \"{link}\"))"));
    }

    for root in roots.roots() {
        for name in PROTECTED_ROOT_NAMES {
            let protected = sbpl_escape_path(root.join(name));
            lines.push(format!("(deny file-write* (subpath \"{protected}\"))"));
            lines.push(format!("(deny file-write* (path \"{protected}\"))"));
        }
    }

    if let Some(state_dir) = shared_rtk_state_dir {
        let state_dir = sbpl_escape_path(state_dir);
        lines.push(format!("(allow file-write* (subpath \"{state_dir}\"))"));
        lines.push(format!("(allow file-write* (path \"{state_dir}\"))"));
    }

    Ok(lines.join("\n"))
}

/// Lists the paths that a sandboxed command can write on the host. The list
/// covers the read-only and workspace-write Seatbelt policies and the
/// bubblewrap arguments of both modes. Each policy also shares
/// `rtk_state_dir`. Bubblewrap binds that directory only when it exists.
#[cfg(all(test, unix))]
pub(crate) fn sandbox_write_paths(roots: &WorkspaceRoots, rtk_state_dir: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for policy in [
        read_only_seatbelt_policy_with_rtk(Some(rtk_state_dir)),
        workspace_write_seatbelt_policy_with_rtk(roots, Some(rtk_state_dir)).unwrap(),
    ] {
        paths.extend(policy.lines().filter_map(|line| {
            line.strip_prefix("(allow file-write* (subpath \"")
                .or_else(|| line.strip_prefix("(allow file-write* (path \""))?
                .strip_suffix("\"))")
                .map(PathBuf::from)
        }));
    }
    for mode in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
        let args = bwrap::bubblewrap_args(mode, roots, &[], Some(rtk_state_dir)).unwrap();
        paths.extend(
            args.windows(3)
                .filter(|window| matches!(window[0].as_str(), "--bind" | "--bind-try"))
                .map(|window| PathBuf::from(&window[2])),
        );
    }
    paths
}

pub fn agent_capabilities() -> AgentCapabilities {
    match sandbox_platform() {
        SandboxPlatform::MacosSeatbelt => AgentCapabilities {
            platform: "macos".to_string(),
            sandbox_available: true,
            message: "macOS Seatbelt sandbox available. Read-only and workspace-write modes deny network by default.".to_string(),
        },
        SandboxPlatform::LinuxBubblewrap => AgentCapabilities {
            platform: "linux".to_string(),
            sandbox_available: true,
            message: "Linux bubblewrap sandbox available. Read-only and workspace-write modes deny network by default.".to_string(),
        },
        SandboxPlatform::Unavailable(message) => AgentCapabilities {
            platform: std::env::consts::OS.to_string(),
            sandbox_available: false,
            message,
        },
    }
}

pub fn approval_key_for(
    request: &ShellCommandRequest,
    conversation_id: &str,
    project_root: &str,
    resolved_cwd: &str,
) -> ApprovalKey {
    ApprovalKey::new_scoped(
        conversation_id,
        project_root,
        &request.command,
        resolved_cwd,
        request.sandbox_permissions,
        request.login.unwrap_or(false),
        effective_timeout_ms(request.timeout_ms),
        request.additional_permissions.clone().unwrap_or_default(),
    )
}

pub fn resolve_shell_cwd(
    request: &ShellCommandRequest,
    default_cwd: &str,
) -> Result<String, String> {
    let requested = request
        .workdir
        .as_deref()
        .filter(|value| !value.trim().is_empty());
    let candidate = match requested {
        Some(path) if Path::new(path).is_absolute() => PathBuf::from(path),
        Some(path) => Path::new(default_cwd).join(path),
        None => PathBuf::from(default_cwd),
    };
    let canonical = candidate.canonicalize().map_err(|error| {
        format!(
            "failed to resolve shell workdir `{}`: {error}",
            candidate.display()
        )
    })?;
    if !canonical.is_dir() {
        return Err(format!(
            "shell workdir is not a directory: {}",
            canonical.display()
        ));
    }
    Ok(canonical.to_string_lossy().into_owned())
}

pub fn needs_approval(request: &ShellCommandRequest) -> bool {
    requests_additional_execution_authority(request)
        || !command_is_provably_read_only(&request.command)
}

pub fn requests_additional_execution_authority(request: &ShellCommandRequest) -> bool {
    request.sandbox_permissions != SandboxPermissions::UseDefault
        || request
            .additional_permissions
            .as_ref()
            .is_some_and(|permissions| !permissions.is_empty())
        || request.login.unwrap_or(false)
        || request
            .timeout_ms
            .is_some_and(|timeout_ms| timeout_ms > DEFAULT_TIMEOUT_MS)
}

pub fn validate_shell_command_request(request: &ShellCommandRequest) -> Result<(), String> {
    if request
        .timeout_ms
        .is_some_and(|timeout_ms| timeout_ms > MAX_TIMEOUT_MS)
    {
        return Err(format!(
            "timeout_ms cannot exceed {MAX_TIMEOUT_MS} milliseconds"
        ));
    }
    Ok(())
}

pub fn denied_tool_output(command: &str) -> String {
    format!("Command denied by user approval policy. Command was not run.\n\n{command}")
}

pub fn denied_patch_output(reason: &str) -> String {
    format!("Patch denied by approval policy. Patch was not applied.\n\n{reason}")
}

pub fn parse_apply_patch(input: &str) -> Result<ParsedPatch, String> {
    apply_patch::parse_patch(input)
}

pub fn apply_patch_file_changes(parsed: &ParsedPatch) -> Vec<PatchFileChange> {
    apply_patch::file_changes(parsed)
}

pub fn apply_patch_touched_paths(parsed: &ParsedPatch) -> Vec<String> {
    apply_patch::touched_paths(parsed)
}

pub fn snapshot_patch_paths(cwd: &Path, parsed: &ParsedPatch) -> Result<Vec<FileSnapshot>, String> {
    apply_patch::snapshot_paths(cwd, &apply_patch::touched_paths(parsed))
}

pub fn apply_parsed_patch_in_process(
    cwd: &Path,
    parsed: &ParsedPatch,
    roots: &WorkspaceRoots,
) -> Result<ApplyPatchSummary, String> {
    apply_patch::apply_parsed_patch(cwd, parsed, roots)
}

pub fn patch_diff(cwd: &Path, snapshots: &mut [FileSnapshot]) -> Result<String, String> {
    apply_patch::unified_diff(cwd, snapshots)
}

pub fn restore_patch_snapshots(cwd: &Path, snapshots: &[FileSnapshot]) -> Result<(), String> {
    let roots = WorkspaceRoots::for_cwd(cwd);
    apply_patch::restore_snapshots(cwd, snapshots, &roots)
}

pub fn assess_patch_safety(
    parsed: &ParsedPatch,
    cwd: &Path,
    roots: &WorkspaceRoots,
    policy: ApprovalPolicy,
) -> PatchSafety {
    if matches!(policy, ApprovalPolicy::SkipAll) {
        return PatchSafety::AutoApproved;
    }
    if matches!(policy, ApprovalPolicy::ReadOnly) {
        return PatchSafety::Denied("effective approval policy is read-only".to_string());
    }

    let mut approval_paths = Vec::new();
    for path in apply_patch::touched_paths(parsed) {
        let absolute = match resolve_workspace_path(cwd, &path) {
            Ok(path) => path,
            Err(error) => return PatchSafety::Denied(error),
        };
        let resolved = match roots.resolve_write_path(&absolute) {
            Ok(resolved) => resolved,
            Err(error) => return PatchSafety::Denied(error),
        };
        if resolved.is_protected {
            return PatchSafety::Denied(format!(
                "`{path}` is under a protected top-level directory"
            ));
        }
        if !resolved.is_writable {
            approval_paths.push(path);
        }
    }

    if approval_paths.is_empty() {
        if matches!(policy, ApprovalPolicy::Ask) {
            PatchSafety::RequiresApproval(Vec::new())
        } else {
            PatchSafety::AutoApproved
        }
    } else if matches!(policy, ApprovalPolicy::Never) {
        PatchSafety::Denied(
            "patch is not provably safe under the workspace sandbox and policy is never"
                .to_string(),
        )
    } else {
        PatchSafety::RequiresApproval(approval_paths)
    }
}

pub async fn apply_patch_sandboxed(
    cwd: PathBuf,
    patch: String,
    roots: WorkspaceRoots,
) -> Result<ApplyPatchSummary, String> {
    if roots.danger_full_access() {
        let parsed = apply_patch::parse_patch(&patch)?;
        return apply_patch::apply_parsed_patch(&cwd, &parsed, &roots);
    }

    if !matches!(sandbox_platform(), SandboxPlatform::MacosSeatbelt) {
        let parsed = apply_patch::parse_patch(&patch)?;
        return apply_patch::apply_parsed_patch(&cwd, &parsed, &roots);
    }

    #[cfg(test)]
    {
        let parsed = apply_patch::parse_patch(&patch)?;
        apply_patch::apply_parsed_patch(&cwd, &parsed, &roots)
    }

    #[cfg(not(test))]
    {
        tokio::task::spawn_blocking(move || apply_patch_helper_blocking(cwd, patch, roots))
            .await
            .map_err(|error| format!("failed to join apply_patch helper: {error}"))?
    }
}

/// The roots that a turn revert uses to restore patch snapshots. The turn
/// diff uses the same roots to find writes that the revert cannot undo, so
/// the two decisions cannot diverge.
pub(crate) fn patch_restore_roots(cwd: &Path) -> WorkspaceRoots {
    WorkspaceRoots::for_cwd(cwd)
}

pub async fn restore_patch_snapshots_sandboxed(
    cwd: PathBuf,
    snapshots: Vec<FileSnapshot>,
) -> Result<(), String> {
    let roots = patch_restore_roots(&cwd);
    if !matches!(sandbox_platform(), SandboxPlatform::MacosSeatbelt) {
        return apply_patch::restore_snapshots(&cwd, &snapshots, &roots);
    }

    #[cfg(test)]
    {
        apply_patch::restore_snapshots(&cwd, &snapshots, &roots)
    }

    #[cfg(not(test))]
    {
        tokio::task::spawn_blocking(move || {
            restore_snapshots_helper_blocking(cwd, snapshots, roots)
        })
        .await
        .map_err(|error| format!("failed to join restore helper: {error}"))?
    }
}

pub fn run_apply_patch_helper_from_stdin() -> i32 {
    let mut input = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut input) {
        let _ = write_helper_response(ApplyPatchHelperResponse {
            ok: false,
            summary: None,
            error: Some(format!("failed to read apply_patch helper stdin: {error}")),
        });
        return 1;
    }
    let request = match serde_json::from_str::<PatchHelperRequest>(&input) {
        Ok(request) => request,
        Err(error) => {
            let _ = write_helper_response(ApplyPatchHelperResponse {
                ok: false,
                summary: None,
                error: Some(format!("invalid apply_patch helper request: {error}")),
            });
            return 1;
        }
    };
    match run_patch_helper_request(request) {
        Ok(summary) => {
            let _ = write_helper_response(ApplyPatchHelperResponse {
                ok: true,
                summary,
                error: None,
            });
            0
        }
        Err(error) => {
            let _ = write_helper_response(ApplyPatchHelperResponse {
                ok: false,
                summary: None,
                error: Some(error),
            });
            1
        }
    }
}

pub fn extract_apply_patch_from_shell_command(command: &str) -> Option<Result<String, String>> {
    let trimmed = command.trim_start();
    let rest = trimmed.strip_prefix("apply_patch")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim_start();
    if rest.contains(BEGIN_PATCH_LITERAL) {
        let begin = rest.find(BEGIN_PATCH_LITERAL).unwrap_or(0);
        let patch = &rest[begin..];
        let Some(end) = patch.find(END_PATCH_LITERAL) else {
            return Some(Err(
                "apply_patch shell command is missing `*** End Patch`".to_string()
            ));
        };
        let end = end + END_PATCH_LITERAL.len();
        return Some(Ok(patch[..end].trim_end_matches('\n').to_string()));
    }
    if let Some((delimiter, body_start)) = parse_heredoc(rest) {
        let body = &rest[body_start..];
        let mut patch = String::new();
        for line in body.split_inclusive('\n') {
            let without_newline = line.trim_end_matches('\n');
            if without_newline == delimiter {
                return Some(Ok(patch));
            }
            patch.push_str(line);
        }
        return Some(Err(format!(
            "apply_patch heredoc delimiter `{delimiter}` was not closed"
        )));
    }
    Some(Err(
        "apply_patch shell command did not include a patch envelope".to_string(),
    ))
}

const BEGIN_PATCH_LITERAL: &str = "*** Begin Patch";
const END_PATCH_LITERAL: &str = "*** End Patch";

pub async fn run_shell_command(
    request: ShellCommandRequest,
    default_cwd: String,
    cancel: Arc<AtomicBool>,
    output_callback: OutputCallback,
) -> Result<ExecResult, ExecError> {
    run_shell_command_sandboxed(
        request,
        default_cwd,
        SandboxMode::ReadOnly,
        None,
        cancel,
        output_callback,
    )
    .await
}

pub async fn run_shell_command_sandboxed(
    request: ShellCommandRequest,
    default_cwd: String,
    sandbox_mode: SandboxMode,
    workspace_roots: Option<WorkspaceRoots>,
    cancel: Arc<AtomicBool>,
    output_callback: OutputCallback,
) -> Result<ExecResult, ExecError> {
    run_shell_command_sandboxed_with_rtk_database(
        request,
        default_cwd,
        sandbox_mode,
        workspace_roots,
        rtk_database_path(),
        cancel,
        output_callback,
    )
    .await
}

pub(crate) async fn run_shell_command_sandboxed_with_rtk_database(
    request: ShellCommandRequest,
    default_cwd: String,
    sandbox_mode: SandboxMode,
    workspace_roots: Option<WorkspaceRoots>,
    rtk_database_path: PathBuf,
    cancel: Arc<AtomicBool>,
    output_callback: OutputCallback,
) -> Result<ExecResult, ExecError> {
    let plan = build_exec_plan(request, &default_cwd, rtk_database_path);
    let platform = sandbox_platform();
    if !matches!(sandbox_mode, SandboxMode::DangerFullAccess) {
        if let SandboxPlatform::Unavailable(message) = platform {
            return Ok(platform_unavailable_result(&plan.command, message));
        }
    }
    let roots = workspace_roots.unwrap_or_else(|| WorkspaceRoots::for_cwd(&plan.cwd));

    tokio::task::spawn_blocking(move || {
        run_shell_command_blocking(plan, sandbox_mode, roots, cancel, output_callback)
    })
    .await
    .map_err(|error| ExecError::Join(format!("failed to join shell executor: {error}")))?
}

pub fn format_model_output(exit_code: i32, wall_time: Duration, output: &[u8]) -> (String, bool) {
    let output_text = String::from_utf8_lossy(output);
    let total_output_lines = count_lines(output_text.as_ref());
    let (body, truncated) = middle_truncate_utf8(output_text.as_ref(), MODEL_OUTPUT_LIMIT_BYTES);
    (
        format!(
            "Exit code: {exit_code}\nWall time: {:.3} seconds\n[Total output lines: {total_output_lines}]\nOutput:\n{body}",
            wall_time.as_secs_f64()
        ),
        truncated,
    )
}

fn build_exec_plan(
    request: ShellCommandRequest,
    default_cwd: &str,
    rtk_database_path: PathBuf,
) -> ExecPlan {
    let cwd = effective_cwd_string(&request, default_cwd);
    ExecPlan {
        command: request.command,
        cwd: PathBuf::from(cwd),
        timeout_ms: effective_timeout_ms(request.timeout_ms),
        login: request.login.unwrap_or(false),
        rtk_binary: locate_rtk_binary(),
        rtk_database_path,
    }
}

/// Shared, sandbox-writable RTK accounting database for Halv and its managed
/// Headroom child.
pub(crate) fn rtk_database_path() -> PathBuf {
    rtk_state_directory().join("history.db")
}

pub(crate) fn rtk_state_directory() -> PathBuf {
    #[cfg(test)]
    return crate::test_env::thread_directory().join("rtk-state");
    #[cfg(not(test))]
    RTK_STATE_DIRECTORY.get().cloned().unwrap_or_else(|| {
        canonical_temp_directory().join(format!(
            "{RTK_STATE_DIRECTORY_PREFIX}{}",
            std::process::id()
        ))
    })
}

/// Records the RTK state directory and this app data directory. Call it during
/// app setup, before a command runs.
pub(crate) fn initialize_rtk_state_directory(app_data_dir: &Path) -> PathBuf {
    app_folders::initialize(app_data_dir);
    initialize_rtk_state_directory_in(
        &RTK_STATE_DIRECTORY,
        app_data_dir,
        &canonical_temp_directory(),
        current_user_id(),
    )
}

fn initialize_rtk_state_directory_in(
    state_directory: &OnceLock<PathBuf>,
    app_data_dir: &Path,
    temp_dir: &Path,
    user_id: u32,
) -> PathBuf {
    state_directory
        .get_or_init(|| rtk_state_directory_for(app_data_dir, temp_dir, user_id))
        .clone()
}

fn canonical_temp_directory() -> PathBuf {
    let temp_dir = std::env::temp_dir();
    temp_dir.canonicalize().unwrap_or(temp_dir)
}

fn rtk_state_directory_for(app_data_dir: &Path, temp_dir: &Path, user_id: u32) -> PathBuf {
    let mut hash = 0x811c9dc5u32;
    for byte in app_data_dir.as_os_str().to_string_lossy().as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x01000193);
    }
    temp_dir.join(format!("{RTK_STATE_DIRECTORY_PREFIX}{user_id}-{hash:08x}"))
}

/// The RTK and Crux launchers go under the app data directory. Processes
/// outside the sandbox run these launchers first on PATH. A sandboxed
/// command can write to the RTK state directory and the temp directory, so
/// the launchers must not go there. `app_folders` keeps the app data directory
/// read-only, also when the project contains it.
fn launcher_root_for(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(LAUNCHER_DIRECTORY_NAME)
}

pub(crate) fn launcher_root() -> Option<PathBuf> {
    app_folders::app_data_directory().map(|directory| launcher_root_for(&directory))
}

#[cfg(unix)]
fn current_user_id() -> u32 {
    // SAFETY: geteuid reads the effective user ID and has no preconditions.
    unsafe { libc::geteuid() }
}

#[cfg(not(unix))]
fn current_user_id() -> u32 {
    let mut hash = 0x811c9dc5u32;
    for byte in std::env::var_os("USERNAME")
        .unwrap_or_default()
        .to_string_lossy()
        .as_bytes()
    {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

/// Session-scoped crux savings ledger (JSON lines appended by the crux
/// MCP server when CRUX_SAVINGS_LEDGER is set). The sidebar meter polls it.
pub(crate) fn crux_session_ledger_path(session_id: &str) -> PathBuf {
    rtk_state_directory().join(format!("crux-session-{session_id}.jsonl"))
}

pub(crate) fn savings_source_exists(path: &Path) -> bool {
    path.is_file()
}

/// Sum of saved_tokens across the crux ledger lines. Unreadable lines are
/// skipped: the ledger is append-only and a torn final line heals on the
/// next poll.
pub(crate) fn crux_tokens_saved_at(ledger_path: &Path) -> Option<u64> {
    if !ledger_path.is_file() {
        return Some(0);
    }
    let contents = std::fs::read_to_string(ledger_path).ok()?;
    Some(
        contents
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter_map(|value| value.get("saved_tokens")?.as_u64())
            .sum(),
    )
}

/// Session-scoped RTK ledger for one embedded terminal. The sidebar meter
/// polls this file, so shell savings attribute to exactly one session.
pub(crate) fn rtk_session_database_path(session_id: &str) -> PathBuf {
    rtk_state_directory().join(format!("session-{session_id}.db"))
}

#[cfg(any(unix, test))]
pub(crate) fn find_sibling_rtk_state_file(file_name: &str) -> Option<PathBuf> {
    find_sibling_rtk_state_file_in(&canonical_temp_directory(), file_name)
}

#[cfg(any(unix, test))]
fn find_sibling_rtk_state_file_in(temp_dir: &Path, file_name: &str) -> Option<PathBuf> {
    if Path::new(file_name)
        .file_name()
        .and_then(|name| name.to_str())
        != Some(file_name)
    {
        return None;
    }
    let mut state_dirs = fs::read_dir(temp_dir)
        .ok()?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|file_type| file_type.is_dir()))
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(RTK_STATE_DIRECTORY_PREFIX)
        })
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    state_dirs.sort();
    state_dirs
        .into_iter()
        .map(|state_dir| state_dir.join(file_name))
        .find(|candidate| candidate.is_file())
}

#[derive(Debug, Clone)]
pub(crate) struct RunningRtkSessionReference {
    pub id: String,
    pub rtk_db_path: Option<PathBuf>,
    pub crux_ledger_path: Option<PathBuf>,
}

pub(crate) fn spawn_stale_rtk_state_cleanup(references: Vec<RunningRtkSessionReference>) {
    if let Err(error) = spawn_stale_rtk_state_cleanup_in(
        canonical_temp_directory(),
        rtk_state_directory(),
        references,
    ) {
        eprintln!("rtk state: failed to start cleanup: {error}");
    }
}

/// Removes the RTK state directories of stopped app processes. The cleanup
/// never removes a path in the current state directory. A sandboxed command
/// can replace that directory with a symbolic link to any directory. A
/// removal through that link would delete files outside the sandbox. Builds
/// before #51 left launchers in the current state directory. No process of
/// this build runs them, so they stay there.
fn spawn_stale_rtk_state_cleanup_in(
    temp_dir: PathBuf,
    current_state_dir: PathBuf,
    references: Vec<RunningRtkSessionReference>,
) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("rtk-state-cleanup".to_string())
        .spawn(move || {
            lower_cleanup_thread_priority();
            let removed = cleanup_stale_rtk_directories_in(
                &temp_dir,
                &current_state_dir,
                &references,
                process_is_alive,
            );
            eprintln!("rtk state: removed {removed} stale directories");
        })
}

#[cfg(target_os = "macos")]
fn lower_cleanup_thread_priority() {
    // SAFETY: This call changes only the current thread's quality of service.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_BACKGROUND, 0);
    }
}

#[cfg(not(target_os = "macos"))]
fn lower_cleanup_thread_priority() {}

fn cleanup_stale_rtk_directories_in<F>(
    temp_dir: &Path,
    current_state_dir: &Path,
    references: &[RunningRtkSessionReference],
    process_is_alive: F,
) -> usize
where
    F: Fn(u32) -> bool,
{
    let Ok(entries) = fs::read_dir(temp_dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.filter_map(Result::ok) {
        if !entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
            continue;
        }
        let path = entry.path();
        if path == current_state_dir {
            continue;
        }
        let name = entry.file_name();
        let Some(pid) = name
            .to_string_lossy()
            .strip_prefix(RTK_STATE_DIRECTORY_PREFIX)
            .and_then(|value| value.parse::<u32>().ok())
        else {
            continue;
        };
        if process_is_alive(pid) || rtk_directory_is_referenced(&path, references) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn rtk_directory_is_referenced(
    directory: &Path,
    references: &[RunningRtkSessionReference],
) -> bool {
    references.iter().any(|reference| {
        let explicit_path_is_in_directory = [&reference.rtk_db_path, &reference.crux_ledger_path]
            .into_iter()
            .flatten()
            .any(|path| path.is_file() && path.parent() == Some(directory));
        explicit_path_is_in_directory
            || directory
                .join(format!("session-{}.db", reference.id))
                .is_file()
            || directory
                .join(format!("crux-session-{}.jsonl", reference.id))
                .is_file()
    })
}

#[cfg(unix)]
fn process_is_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // SAFETY: kill with signal zero checks one process and sends no signal.
    let result = unsafe { libc::kill(pid, 0) };
    result == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(not(unix))]
fn process_is_alive(_pid: u32) -> bool {
    true
}

/// GUI shell tools use one RTK database per message turn. This prevents
/// concurrent GUI turns from sharing one RTK counter baseline.
pub(crate) fn rtk_gui_turn_database_path(turn_id: &str) -> PathBuf {
    let safe_turn_id = turn_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .take(64)
        .collect::<String>();
    rtk_state_directory().join(format!("gui-turn-{safe_turn_id}.db"))
}

/// Exact RTK tokens avoided by shell commands executed by this Halv process.
///
/// Headroom also polls this database, but its context-tool metrics are cached.
/// Reading the source database here lets the chat settle path attribute RTK
/// savings to the turn that produced them without waiting for that poll.
pub(crate) fn rtk_tokens_saved() -> Option<u64> {
    rtk_tokens_saved_at(&rtk_database_path())
}

pub(crate) fn rtk_tokens_saved_at(database_path: &Path) -> Option<u64> {
    if !database_path.is_file() {
        return Some(0);
    }

    let connection = rusqlite::Connection::open_with_flags(
        database_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let commands_table_exists = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'commands')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .ok()?;
    if !commands_table_exists {
        return Some(0);
    }

    let saved_tokens = connection
        .query_row(
            "SELECT COALESCE(SUM(saved_tokens), 0) FROM commands",
            [],
            |row| row.get::<_, i64>(0),
        )
        .ok()?;
    u64::try_from(saved_tokens).ok()
}

/// PATH value that makes the exact RTK selected by Halv available to the
/// managed Headroom child for RTK gain polling on a clean installation.
pub(crate) fn rtk_path_environment() -> Option<OsString> {
    let binary = locate_rtk_binary()?;
    let binary = program_for_commands(&binary, rtk_binary_name()).unwrap_or(binary);
    let database_path = rtk_database_path();
    prepare_rtk_state_directory(&database_path)
        .then(|| path_with_preferred_rtk(&binary))
        .flatten()
}

pub(crate) fn bundled_rtk_binary_path() -> Option<PathBuf> {
    let current_bundle = std::env::current_exe().ok().and_then(|path| {
        path.parent()
            .map(|directory| directory.join(rtk_binary_name()))
            .and_then(executable_rtk_file)
    });
    current_bundle
        .or_else(|| staged_rtk_binary_path().and_then(executable_rtk_file))
        .and_then(|path| path.canonicalize().ok())
}

fn locate_rtk_binary() -> Option<PathBuf> {
    locate_rtk_binary_with_env(
        std::env::var_os(HALV_RTK_BINARY_ENV),
        std::env::current_exe().ok(),
        staged_rtk_binary_path(),
        std::env::var_os(HEADROOM_WORKSPACE_DIR_ENV),
        std::env::var_os("HOME"),
        std::env::var_os("PATH"),
    )
}

fn locate_rtk_binary_with_env(
    explicit_override: Option<OsString>,
    current_exe: Option<PathBuf>,
    staged_binary: Option<PathBuf>,
    headroom_workspace: Option<OsString>,
    home: Option<OsString>,
    path: Option<OsString>,
) -> Option<PathBuf> {
    explicit_override
        .and_then(|path| executable_rtk_file(PathBuf::from(path)))
        .or_else(|| {
            current_exe.and_then(|path| {
                path.parent()
                    .map(|directory| directory.join(rtk_binary_name()))
                    .and_then(executable_rtk_file)
            })
        })
        .or_else(|| staged_binary.and_then(executable_rtk_file))
        .or_else(|| {
            headroom_workspace
                .map(PathBuf::from)
                .map(|root| root.join("bin").join(rtk_binary_name()))
                .and_then(executable_rtk_file)
        })
        .or_else(|| {
            home.map(PathBuf::from)
                .map(|root| root.join(".headroom/bin").join(rtk_binary_name()))
                .and_then(executable_rtk_file)
        })
        .or_else(|| find_rtk_on_path(path.as_deref()))
}

fn staged_rtk_binary_path() -> Option<PathBuf> {
    let target = staged_rtk_target_triple()?;
    let filename = if cfg!(windows) {
        format!("rtk-{target}.exe")
    } else {
        format!("rtk-{target}")
    };
    Some(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(filename),
    )
}

fn staged_rtk_target_triple() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-gnu"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-gnu"),
        ("windows", "x86_64") => Some("x86_64-pc-windows-msvc"),
        _ => None,
    }
}

fn rtk_binary_name() -> &'static str {
    if cfg!(windows) {
        "rtk.exe"
    } else {
        "rtk"
    }
}

fn find_rtk_on_path(path: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    path.into_iter()
        .flat_map(std::env::split_paths)
        .filter(|directory| !directory.as_os_str().is_empty())
        .map(|directory| directory.join(rtk_binary_name()))
        .find_map(executable_rtk_file)
}

fn executable_rtk_file(path: PathBuf) -> Option<PathBuf> {
    let metadata = fs::metadata(&path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(fs::canonicalize(&path).unwrap_or(path))
}

fn effective_timeout_ms(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(1, MAX_TIMEOUT_MS)
}

fn effective_cwd_string(request: &ShellCommandRequest, default_cwd: &str) -> String {
    request
        .workdir
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(default_cwd)
        .to_string()
}

#[cfg(not(test))]
fn apply_patch_helper_blocking(
    cwd: PathBuf,
    patch: String,
    roots: WorkspaceRoots,
) -> Result<ApplyPatchSummary, String> {
    let staging_paths = patch_helper_staging_paths(&cwd, &patch, &roots)?;
    let helper_request = PatchHelperRequest::Apply {
        cwd: cwd.to_string_lossy().to_string(),
        patch,
        roots: roots
            .roots()
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect(),
        staging_paths,
    };
    run_patch_helper_blocking(helper_request, roots)?
        .ok_or_else(|| "apply_patch helper returned no summary".to_string())
}

#[cfg(not(test))]
fn patch_helper_staging_paths(
    cwd: &Path,
    patch: &str,
    roots: &WorkspaceRoots,
) -> Result<BTreeMap<PathBuf, PathBuf>, String> {
    use apply_patch::PatchChangeType;

    let parsed = apply_patch::parse_patch(patch)?;
    let mut staging_paths = BTreeMap::new();
    for change in apply_patch::file_changes(&parsed) {
        if matches!(
            change.change_type,
            PatchChangeType::Delete | PatchChangeType::MoveSource
        ) {
            continue;
        }
        let Ok(target) = resolve_workspace_path(cwd, &change.path)
            .and_then(|path| roots.resolve_write_path(&path))
        else {
            continue;
        };
        // A file approval does not allow writes to its parent. Give the helper
        // one exact sibling path for its atomic replacement, not a new root.
        let Some(parent) = target.real_path.parent() else {
            continue;
        };
        if target.is_writable
            && roots.roots().contains(&target.real_path)
            && !roots.contains_writable_path(parent)
        {
            let staging_path = parent.join(apply_patch::new_staging_file_name());
            staging_paths
                .entry(target.real_path)
                .or_insert(staging_path);
        }
    }
    Ok(staging_paths)
}

#[cfg(not(test))]
fn restore_snapshots_helper_blocking(
    cwd: PathBuf,
    snapshots: Vec<FileSnapshot>,
    roots: WorkspaceRoots,
) -> Result<(), String> {
    let helper_request = PatchHelperRequest::Restore {
        cwd: cwd.to_string_lossy().to_string(),
        snapshots,
        roots: roots
            .roots()
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect(),
    };
    run_patch_helper_blocking(helper_request, roots).map(|_| ())
}

#[cfg(not(test))]
fn run_patch_helper_blocking(
    helper_request: PatchHelperRequest,
    roots: WorkspaceRoots,
) -> Result<Option<ApplyPatchSummary>, String> {
    let payload = serde_json::to_vec(&helper_request)
        .map_err(|error| format!("failed to serialize apply_patch helper request: {error}"))?;
    let current_exe = std::env::current_exe()
        .map_err(|error| format!("failed to locate Halv executable: {error}"))?;
    let mut policy = workspace_write_seatbelt_policy(&roots)?;
    if let PatchHelperRequest::Apply { staging_paths, .. } = &helper_request {
        for path in staging_paths.values() {
            let path = sbpl_escape_path(path);
            policy.push_str(&format!("\n(allow file-write* (path \"{path}\"))"));
        }
    }
    let mut command = Command::new(SANDBOX_EXEC_PATH);
    command
        .arg("-p")
        .arg(policy)
        .arg("--")
        .arg(current_exe)
        .env("HALV_APPLY_PATCH_HELPER", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to spawn sandboxed apply_patch helper: {error}"))?;

    {
        let stdin = child
            .stdin
            .as_mut()
            .ok_or_else(|| "failed to open apply_patch helper stdin".to_string())?;
        stdin
            .write_all(&payload)
            .map_err(|error| format!("failed to write apply_patch helper request: {error}"))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|error| format!("failed to wait for apply_patch helper: {error}"))?;
    let response =
        serde_json::from_slice::<ApplyPatchHelperResponse>(&output.stdout).map_err(|error| {
            let stderr = String::from_utf8_lossy(&output.stderr);
            format!("invalid apply_patch helper response: {error}; stderr: {stderr}")
        })?;
    if output.status.success() && response.ok {
        Ok(response.summary)
    } else {
        Err(response.error.unwrap_or_else(|| {
            format!(
                "apply_patch helper failed with exit status {}",
                output.status
            )
        }))
    }
}

fn run_patch_helper_request(
    request: PatchHelperRequest,
) -> Result<Option<ApplyPatchSummary>, String> {
    match request {
        PatchHelperRequest::Apply {
            cwd,
            patch,
            roots,
            staging_paths,
        } => {
            let roots = helper_workspace_roots(roots);
            apply_patch::parse_patch(&patch)
                .and_then(|parsed| {
                    apply_patch::apply_parsed_patch_with_staging(
                        Path::new(&cwd),
                        &parsed,
                        &roots,
                        &staging_paths,
                    )
                })
                .map(Some)
        }
        PatchHelperRequest::Restore {
            cwd,
            snapshots,
            roots,
        } => {
            let roots = helper_workspace_roots(roots);
            apply_patch::restore_snapshots(Path::new(&cwd), &snapshots, &roots)?;
            Ok(None)
        }
    }
}

fn helper_workspace_roots(roots: Vec<String>) -> WorkspaceRoots {
    WorkspaceRoots::new(roots.into_iter().map(PathBuf::from).collect())
}

fn write_helper_response(response: ApplyPatchHelperResponse) -> Result<(), String> {
    let serialized = serde_json::to_string(&response)
        .map_err(|error| format!("failed to serialize apply_patch helper response: {error}"))?;
    println!("{serialized}");
    Ok(())
}

fn parse_heredoc(rest: &str) -> Option<(String, usize)> {
    let rest = rest.trim_start();
    let after = rest.strip_prefix("<<")?.trim_start();
    let line_end = after.find('\n')?;
    let delimiter = after[..line_end].trim();
    let delimiter = delimiter
        .trim_matches('\'')
        .trim_matches('"')
        .trim()
        .to_string();
    if delimiter.is_empty() {
        return None;
    }
    let body_start = rest.find('\n')? + 1;
    Some((delimiter, body_start))
}

pub fn resolve_workspace_path(cwd: &Path, path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("path cannot be empty".to_string());
    }
    let path = Path::new(trimmed);
    let combined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = cwd
            .canonicalize()
            .map_err(|error| format!("failed to canonicalize cwd `{}`: {error}", cwd.display()))?;
        cwd.join(path)
    };
    Ok(normalize_path_lexically(&combined))
}

/// Resolve an existing path for read access while confining its real location
/// to the project root. Relative paths are interpreted from the project root;
/// absolute paths must still remain inside it.
pub fn resolve_project_read_path(project_root: &Path, path: &str) -> Result<PathBuf, String> {
    let root = project_root.canonicalize().map_err(|error| {
        format!(
            "failed to canonicalize project root `{}`: {error}",
            project_root.display()
        )
    })?;
    if !root.is_dir() {
        return Err(format!(
            "project root `{}` is not a directory",
            root.display()
        ));
    }

    let requested = resolve_workspace_path(&root, path)?;
    if !path_is_within(&requested, &root) {
        return Err(format!(
            "`{}` resolves outside the project root `{}`",
            path.trim(),
            root.display()
        ));
    }

    let real = requested.canonicalize().map_err(|error| {
        format!(
            "failed to resolve project path `{}`: {error}",
            requested.display()
        )
    })?;
    if !path_is_within(&real, &root) {
        return Err(format!(
            "`{}` resolves outside the project root `{}` through a symbolic link",
            path.trim(),
            root.display()
        ));
    }
    Ok(real)
}

pub fn patch_approval_key_for(
    conversation_id: &str,
    cwd: &Path,
    roots: &WorkspaceRoots,
    path: &str,
) -> Result<PatchApprovalKey, String> {
    let project_root = cwd
        .canonicalize()
        .map_err(|error| format!("failed to canonicalize cwd `{}`: {error}", cwd.display()))?;
    let absolute_path = resolve_workspace_path(&project_root, path)?;
    let resolved = roots.resolve_write_path(&absolute_path)?;
    Ok(PatchApprovalKey {
        conversation_id: conversation_id.to_string(),
        project_root: normalize_path_lexically(&project_root),
        real_path: resolved.real_path,
    })
}

fn normalize_path_lexically(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(Path::new("/")),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized
}

fn resolve_real_path_without_symlinks(path: &Path) -> Result<PathBuf, String> {
    let normalized = normalize_path_lexically(path);
    if !normalized.is_absolute() {
        return Err(format!(
            "`{}` is not an absolute path",
            normalized.display()
        ));
    }

    // Start at the prefix and the root of the path itself. On Windows "/" is
    // the root of the drive of the current directory, which can be another
    // drive than the one of the path.
    let mut anchor = PathBuf::new();
    let mut parts = Vec::new();
    for component in normalized.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => anchor.push(component.as_os_str()),
            Component::Normal(part) => parts.push(part.to_os_string()),
            Component::CurDir | Component::ParentDir => {}
        }
    }
    #[cfg(windows)]
    windows_paths::check_write_path(&normalized, &parts)?;
    let mut current = anchor;
    let mut existing = current.clone();
    let mut remaining_start = parts.len();
    let mut last_existing_is_dir = true;

    for (index, part) in parts.iter().enumerate() {
        if !last_existing_is_dir {
            return Err(format!(
                "`{}` has a non-directory path component",
                normalized.display()
            ));
        }

        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(format!(
                        "`{}` contains a symbolic link path component",
                        normalized.display()
                    ));
                }
                existing = current.clone();
                remaining_start = index + 1;
                last_existing_is_dir = metadata.is_dir();
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                remaining_start = index;
                break;
            }
            Err(error) => {
                return Err(format!(
                    "failed to inspect `{}`: {error}",
                    current.display()
                ));
            }
        }
    }

    if remaining_start < parts.len() && !last_existing_is_dir {
        return Err(format!(
            "`{}` has a non-directory path component",
            normalized.display()
        ));
    }

    let mut real = existing
        .canonicalize()
        .map_err(|error| format!("failed to canonicalize `{}`: {error}", existing.display()))?;
    for part in &parts[remaining_start..] {
        real.push(part);
    }
    Ok(normalize_path_lexically(&real))
}

#[cfg(not(windows))]
fn path_is_within(path: &Path, root: &Path) -> bool {
    path == root || path.starts_with(root)
}

/// Like `path_is_within`, for a check against a protected path. On Windows
/// the names are compared without case, because NTFS opens `.GIT` as `.git`.
/// This finds more protected paths, never fewer.
#[cfg(not(windows))]
fn path_is_within_protected(path: &Path, protected: &Path) -> bool {
    path_is_within(path, protected)
}

#[cfg(not(windows))]
fn same_path(left: &Path, right: &Path) -> bool {
    left == right
}

/// On Windows a path can come in two forms: `C:\x` from the user or the
/// model, and `\\?\C:\x` from `canonicalize`. Compare both forms as one
/// path. The names compare exactly, the drive letter without case.
#[cfg(windows)]
fn path_is_within(path: &Path, root: &Path) -> bool {
    windows_paths::key_starts_with(path, root, false)
}

#[cfg(windows)]
fn path_is_within_protected(path: &Path, protected: &Path) -> bool {
    windows_paths::key_starts_with(path, protected, true)
}

#[cfg(windows)]
fn same_path(left: &Path, right: &Path) -> bool {
    windows_paths::path_key(left, false) == windows_paths::path_key(right, false)
}

fn path_is_protected(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| {
        PROTECTED_ROOT_NAMES
            .iter()
            .map(|name| normalize_path_lexically(&root.join(name)))
            .any(|protected| path_is_within_protected(path, &protected))
    })
}

/// Path rules that only apply on Windows.
#[cfg(windows)]
mod windows_paths {
    use std::{
        ffi::{OsStr, OsString},
        path::{Component, Path, Prefix},
    };

    /// Refuses a path that the write checks cannot treat as a plain file
    /// path on Windows:
    /// - a device path (`\\.\…`, `\\?\GLOBALROOT\…`, `\\?\Volume{…}\…`);
    /// - a name with "/" (possible only in a verbatim path);
    /// - a name with ":" (an NTFS stream: `.git::$INDEX_ALLOCATION` opens
    ///   the `.git` directory);
    /// - a name that ends in "." or " " (Windows removes these, so `.git.`
    ///   opens `.git`).
    pub(super) fn check_write_path(path: &Path, parts: &[OsString]) -> Result<(), String> {
        match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(_)
                | Prefix::VerbatimDisk(_)
                | Prefix::UNC(_, _)
                | Prefix::VerbatimUNC(_, _) => {}
                Prefix::Verbatim(_) | Prefix::DeviceNS(_) => {
                    return Err(format!(
                        "`{}` is a device path; only drive and network share paths are supported",
                        path.display()
                    ));
                }
            },
            _ => {
                return Err(format!(
                    "`{}` has no drive or network share",
                    path.display()
                ));
            }
        }
        for part in parts {
            let name = part.to_string_lossy();
            // A verbatim path (`\\?\…`) does not split at "/", so a name
            // can hold one. Each name must be one directory level, because
            // the walk checks each level for a link.
            if name.contains('/') {
                return Err(format!(
                    "`{}` has a path component with \"/\"",
                    path.display()
                ));
            }
            if name.contains(':') {
                return Err(format!(
                    "`{}` has a path component with \":\" (an NTFS stream)",
                    path.display()
                ));
            }
            if name.ends_with('.') || name.ends_with(' ') {
                return Err(format!(
                    "`{}` has a path component that ends in a dot or a space",
                    path.display()
                ));
            }
        }
        Ok(())
    }

    /// A comparison key for a path. `C:\x` and `\\?\C:\x` give the same key,
    /// and so do `\\server\share\x` and `\\?\UNC\server\share\x`. The drive
    /// letter, the server, and the share have no case. With `fold_case`, the
    /// names below them are compared without ASCII case too.
    pub(super) fn path_key(path: &Path, fold_case: bool) -> Vec<OsString> {
        let fold = |name: &OsStr| {
            if fold_case {
                name.to_ascii_lowercase()
            } else {
                name.to_os_string()
            }
        };
        let mut key = Vec::new();
        for component in path.components() {
            match component {
                Component::Prefix(prefix) => {
                    let mut text = OsString::new();
                    match prefix.kind() {
                        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                            text.push("disk:");
                            text.push(char::from(letter).to_ascii_uppercase().to_string());
                            if path.has_root() {
                                text.push(":\\");
                            } else {
                                text.push(":");
                            }
                        }
                        // Server and share names have no case on Windows.
                        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                            text.push("unc:");
                            text.push(server.to_ascii_lowercase());
                            text.push("\\");
                            text.push(share.to_ascii_lowercase());
                        }
                        Prefix::Verbatim(_) | Prefix::DeviceNS(_) => {
                            text.push("device:");
                            text.push(prefix.as_os_str());
                        }
                    }
                    key.push(text);
                }
                // The prefix key already says if the path has a root.
                Component::RootDir if key.is_empty() => key.push(OsString::from("\\")),
                Component::RootDir => {}
                Component::CurDir => key.push(OsString::from(".")),
                Component::ParentDir => key.push(OsString::from("..")),
                Component::Normal(name) => key.push(fold(name)),
            }
        }
        key
    }

    pub(super) fn key_starts_with(path: &Path, root: &Path, fold_case: bool) -> bool {
        let path = path_key(path, fold_case);
        let root = path_key(root, fold_case);
        path.len() >= root.len() && path[..root.len()] == root[..]
    }
}

fn sbpl_escape_path(path: impl AsRef<Path>) -> String {
    path.as_ref()
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}

#[cfg(target_os = "linux")]
fn protected_root_paths(roots: &WorkspaceRoots) -> Vec<PathBuf> {
    roots
        .roots()
        .iter()
        .flat_map(|root| {
            PROTECTED_ROOT_NAMES
                .iter()
                .map(move |name| normalize_path_lexically(&root.join(name)))
        })
        .filter(|path| path.exists())
        .collect()
}

fn try_rewrite_shell_command_with_rtk(
    original_command: &str,
    cwd: &Path,
    binary: PathBuf,
    database_path: PathBuf,
    workspace_roots: &WorkspaceRoots,
    cancel: &AtomicBool,
    options: RtkRewriteProbeOptions,
) -> Result<RtkRewriteAttempt, ExecError> {
    if cancel.load(Ordering::SeqCst) {
        return Err(ExecError::Cancelled);
    }

    let Some(runtime) = prepare_active_rtk(binary, database_path) else {
        return Ok(RtkRewriteAttempt::unavailable());
    };
    let Some(mut command) = rtk_rewrite_process(
        &runtime.binary,
        original_command,
        options.sandbox_mode,
        workspace_roots,
        &runtime.database_path,
    ) else {
        return Ok(RtkRewriteAttempt::unavailable());
    };
    apply_test_child_env(&mut command);
    command
        .current_dir(cwd)
        .env("PATH", &runtime.path)
        .env(RTK_DB_PATH_ENV, &runtime.database_path)
        .env(RTK_TELEMETRY_DISABLED_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    configure_process_group(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Ok(RtkRewriteAttempt::fallback(format!(
                "RTK rewrite could not start: {error}. The command ran without a rewrite."
            )));
        }
    };
    let process_family = match ProcessFamily::attach(&child, None) {
        Ok(process_family) => process_family,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(RtkRewriteAttempt::fallback(format!(
                "RTK rewrite could not be protected: {error}. The command ran without a rewrite."
            )));
        }
    };
    let captured = Arc::new(Mutex::new(Capture::with_limit(
        RTK_REWRITE_OUTPUT_LIMIT_BYTES,
    )));
    let mut readers = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        readers.push(spawn_reader(
            stdout,
            captured.clone(),
            OutputCallback::new(|_| {}),
        ));
    }

    let started = Instant::now();
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            process_family.terminate();
            let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
            drain_readers(readers, READER_DRAIN_GRACE);
            return Err(ExecError::Cancelled);
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                process_family.terminate();
                break status;
            }
            Ok(None) if started.elapsed() < options.timeout => {
                thread::sleep(Duration::from_millis(25));
            }
            Ok(None) => {
                let elapsed = started.elapsed();
                process_family.terminate();
                let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
                drain_readers(readers, READER_DRAIN_GRACE);
                return Ok(RtkRewriteAttempt::fallback(format!(
                    "RTK rewrite timed out after {elapsed:?}; the timeout was {:?}. The command ran without a rewrite.",
                    options.timeout
                )));
            }
            Err(error) => {
                let elapsed = started.elapsed();
                process_family.terminate();
                let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
                drain_readers(readers, READER_DRAIN_GRACE);
                return Ok(RtkRewriteAttempt::fallback(format!(
                    "RTK rewrite status check failed after {elapsed:?}: {error}. The command ran without a rewrite."
                )));
            }
        }
    };

    drain_readers(readers, READER_DRAIN_GRACE);
    let captured = captured.lock().expect("capture lock poisoned");
    if captured.truncated {
        return Ok(RtkRewriteAttempt::fallback(format!(
            "RTK rewrite output exceeded the {}-byte capture limit. The command ran without a rewrite.",
            RTK_REWRITE_OUTPUT_LIMIT_BYTES
        )));
    }
    let exit_code = exit_code_from_status(status);
    // Exit 1 is RTK's normal "no safe rewrite" result. Keep RTK in the
    // execution path through its lossless tracked proxy instead of bypassing
    // it, including on the first shell command of a conversation.
    if exit_code == 1 {
        return Ok(RtkRewriteAttempt::routed(RtkRoute::Tracked { runtime }));
    }
    if !matches!(exit_code, 0 | 3) {
        return Ok(RtkRewriteAttempt::fallback(format!(
            "RTK rewrite exited with status {exit_code}. The command ran without a rewrite."
        )));
    }
    let Ok(rewritten) = std::str::from_utf8(&captured.bytes) else {
        return Ok(RtkRewriteAttempt::fallback(
            "RTK rewrite produced invalid UTF-8 output. The command ran without a rewrite."
                .to_string(),
        ));
    };
    let rewritten = rewritten.trim();
    if rewritten.is_empty() {
        return Ok(RtkRewriteAttempt::fallback(
            "RTK rewrite produced empty output. The command ran without a rewrite.".to_string(),
        ));
    }
    // RTK returns exit 3 for an already-wrapped command and echoes it
    // unchanged. Keep the active runtime in that case so a bundled `rtk`
    // remains resolvable and uses Halv's shared accounting database.
    if rewritten == original_command && exit_code != 3 {
        return Ok(RtkRewriteAttempt::routed(RtkRoute::Tracked { runtime }));
    }

    Ok(RtkRewriteAttempt::routed(RtkRoute::Rewritten {
        command: rewritten.to_string(),
        runtime,
    }))
}

fn prepare_active_rtk(binary: PathBuf, database_path: PathBuf) -> Option<ActiveRtk> {
    if !prepare_rtk_state_directory(&database_path) {
        return None;
    }
    let binary = program_for_commands(&binary, rtk_binary_name())?;
    let path = path_with_preferred_rtk(&binary)?;
    Some(ActiveRtk {
        binary,
        database_path,
        path,
    })
}

/// The program that a command can start for `binary`. A command cannot start
/// a program of the AppImage mount, so it gets a copy under the launcher
/// root. Gives nothing when Halv cannot make the copy.
pub(crate) fn program_for_commands(binary: &Path, binary_name: &str) -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    if host_env::is_in_appimage(binary) {
        return appimage::copy_in(&launcher_root()?, binary, binary_name.as_ref());
    }
    #[cfg(not(target_os = "linux"))]
    let _ = binary_name;
    Some(binary.to_path_buf())
}

fn prepare_rtk_state_directory(database_path: &Path) -> bool {
    let Some(directory) = database_path.parent() else {
        return false;
    };
    if !prepare_private_directory(directory) {
        return false;
    }
    match fs::symlink_metadata(database_path) {
        Ok(metadata) => metadata.is_file() && !metadata.file_type().is_symlink(),
        Err(error) => error.kind() == io::ErrorKind::NotFound,
    }
}

/// Creates a directory that only the current user can use. The function
/// refuses a symbolic link and a directory of another user.
fn prepare_private_directory(directory: &Path) -> bool {
    if fs::create_dir_all(directory).is_err() {
        return false;
    }
    let Ok(metadata) = fs::symlink_metadata(directory) else {
        return false;
    };
    let is_plain_directory = metadata.is_dir() && !metadata.file_type().is_symlink();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if !is_plain_directory || metadata.uid() != unsafe { libc::geteuid() } {
            return false;
        }
        if fs::set_permissions(directory, fs::Permissions::from_mode(0o700)).is_err() {
            return false;
        }
    }
    is_plain_directory
}

fn path_with_preferred_rtk(binary: &Path) -> Option<OsString> {
    #[cfg(test)]
    let test_path = crate::test_env::ChildEnv::current().path;
    #[cfg(not(test))]
    let test_path = None;
    path_with_preferred_binary(
        binary,
        std::ffi::OsStr::new(rtk_binary_name()),
        launcher_root().as_deref(),
        test_path.or_else(|| std::env::var_os("PATH")).as_deref(),
    )
}

/// Puts the directory of `binary` first on PATH. When the file name of
/// `binary` is not `binary_name`, a launcher under `launcher_root` gives the
/// binary that name. When the function needs a launcher and has no launcher
/// root, it gives no PATH.
pub(crate) fn path_with_preferred_binary(
    binary: &Path,
    binary_name: &std::ffi::OsStr,
    launcher_root: Option<&Path>,
    current_path: Option<&std::ffi::OsStr>,
) -> Option<OsString> {
    let binary_parent = binary.parent()?.to_path_buf();
    let launcher_dir = if binary.file_name()? == binary_name {
        binary_parent
    } else {
        prepare_named_binary_launcher(binary, binary_name, launcher_root?)?
    };
    let mut paths = vec![launcher_dir.clone()];
    if let Some(path) = current_path {
        paths.extend(
            std::env::split_paths(path)
                .filter(|path| !path.as_os_str().is_empty() && *path != launcher_dir),
        );
    }
    std::env::join_paths(paths).ok()
}

/// Gives the directory of a launcher that runs `binary` as `binary_name`.
/// Each call checks that the launcher links directly to `binary`, and
/// replaces a launcher that does not.
fn prepare_named_binary_launcher(
    binary: &Path,
    binary_name: &std::ffi::OsStr,
    launcher_root: &Path,
) -> Option<PathBuf> {
    let binary = fs::canonicalize(binary).ok()?;
    let mut binary_path_hash = DefaultHasher::new();
    binary.hash(&mut binary_path_hash);
    let launcher_dir = launcher_root.join(format!("{:016x}", binary_path_hash.finish()));
    if !prepare_private_directory(launcher_root) || !prepare_private_directory(&launcher_dir) {
        return None;
    }
    let launcher = launcher_dir.join(binary_name);

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let links_to_binary =
            |launcher: &Path| fs::read_link(launcher).ok().as_deref() == Some(binary.as_path());
        match fs::symlink_metadata(&launcher) {
            Ok(_) if links_to_binary(&launcher) => return Some(launcher_dir),
            Ok(_) => fs::remove_file(&launcher).ok()?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        if let Err(error) = symlink(&binary, &launcher) {
            // Another command using this exact pinned binary may have created
            // the launcher concurrently between the checks above.
            if error.kind() != io::ErrorKind::AlreadyExists || !links_to_binary(&launcher) {
                return None;
            }
        }
    }
    #[cfg(windows)]
    {
        fs::copy(&binary, &launcher).ok()?;
    }
    #[cfg(not(any(unix, windows)))]
    {
        return None;
    }

    Some(launcher_dir)
}

fn command_assigns_path(command: &str) -> bool {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Quote {
        None,
        Single,
        Double,
    }

    let mut quote = Quote::None;
    let mut escaped = false;
    let mut word = String::new();
    let flush_word = |word: &mut String| {
        let assigns_path = word.starts_with("PATH=");
        word.clear();
        assigns_path
    };

    for character in command.chars() {
        if escaped {
            word.push(character);
            escaped = false;
            continue;
        }
        match quote {
            Quote::Single => {
                if character == '\'' {
                    quote = Quote::None;
                }
            }
            Quote::Double => match character {
                '"' => quote = Quote::None,
                '\\' => escaped = true,
                _ => {}
            },
            Quote::None => match character {
                '\'' => quote = Quote::Single,
                '"' => quote = Quote::Double,
                '\\' => escaped = true,
                value if value.is_whitespace() || matches!(value, ';' | '|' | '&' | '(' | ')') => {
                    if flush_word(&mut word) {
                        return true;
                    }
                }
                _ => word.push(character),
            },
        }
    }
    flush_word(&mut word)
}

fn rtk_rewrite_process(
    binary: &Path,
    original_command: &str,
    sandbox_mode: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    database_path: &Path,
) -> Option<Command> {
    if matches!(sandbox_mode, SandboxMode::DangerFullAccess) {
        let mut command = Command::new(binary);
        command.arg("rewrite").arg(original_command);
        return Some(command);
    }
    sandboxed_rtk_rewrite_process(
        binary,
        original_command,
        sandbox_mode,
        workspace_roots,
        database_path,
    )
}

#[cfg(target_os = "macos")]
fn sandboxed_rtk_rewrite_process(
    binary: &Path,
    original_command: &str,
    sandbox_mode: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    database_path: &Path,
) -> Option<Command> {
    let state_dir = database_path.parent();
    let policy = match sandbox_mode {
        SandboxMode::ReadOnly => read_only_seatbelt_policy_with_rtk(state_dir),
        SandboxMode::WorkspaceWrite => {
            workspace_write_seatbelt_policy_with_rtk(workspace_roots, state_dir).ok()?
        }
        SandboxMode::DangerFullAccess => unreachable!(),
    };
    let mut command = Command::new(SANDBOX_EXEC_PATH);
    command
        .arg("-p")
        .arg(policy)
        .arg("--")
        .arg(binary)
        .arg("rewrite")
        .arg(original_command);
    Some(command)
}

#[cfg(target_os = "linux")]
fn sandboxed_rtk_rewrite_process(
    binary: &Path,
    original_command: &str,
    sandbox_mode: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    database_path: &Path,
) -> Option<Command> {
    let mut command = bwrap::launcher(
        sandbox_mode,
        workspace_roots,
        &protected_root_paths(workspace_roots),
        database_path.parent(),
        None,
    )
    .ok()?;
    command.arg(binary).arg("rewrite").arg(original_command);
    Some(command)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn sandboxed_rtk_rewrite_process(
    _binary: &Path,
    _original_command: &str,
    _sandbox_mode: SandboxMode,
    _workspace_roots: &WorkspaceRoots,
    _database_path: &Path,
) -> Option<Command> {
    None
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn rtk_tracked_shell_command(original_command: &str, login: bool) -> String {
    let shell_mode = if login { "-lc" } else { "-c" };
    format!(
        "rtk proxy -- {BASH_PATH} {shell_mode} {}",
        shell_single_quote(original_command)
    )
}

fn run_shell_command_blocking(
    mut plan: ExecPlan,
    sandbox_mode: SandboxMode,
    workspace_roots: WorkspaceRoots,
    cancel: Arc<AtomicBool>,
    output_callback: OutputCallback,
) -> Result<ExecResult, ExecError> {
    if !matches!(sandbox_mode, SandboxMode::DangerFullAccess) {
        workspace_roots.validate_roots().map_err(ExecError::Spawn)?;
    }
    let rtk_route = match plan.rtk_binary.take() {
        // Rewriting is unsafe when a login shell may rebuild PATH or the user
        // explicitly assigns it. RTK can still losslessly track the command by
        // proxying the original shell after RTK itself has started.
        Some(binary) if plan.login || command_assigns_path(&plan.command) => {
            prepare_active_rtk(binary, plan.rtk_database_path.clone())
                .map(|runtime| RtkRoute::Tracked { runtime })
        }
        Some(binary) => try_rewrite_shell_command_with_rtk(
            &plan.command,
            &plan.cwd,
            binary,
            plan.rtk_database_path.clone(),
            &workspace_roots,
            cancel.as_ref(),
            RtkRewriteProbeOptions {
                sandbox_mode,
                timeout: RTK_REWRITE_TIMEOUT,
            },
        )?
        .log_warning(),
        None => None,
    };
    let rtk_route_kind = rtk_route.as_ref().map(RtkRoute::kind);
    match rtk_route.as_ref() {
        Some(RtkRoute::Rewritten { command, .. }) => plan.command = command.clone(),
        Some(RtkRoute::Tracked { .. }) => {
            plan.command = rtk_tracked_shell_command(&plan.command, plan.login);
            // The wrapper must resolve Halv's pinned `rtk` before the original
            // login shell or PATH assignment can alter its environment.
            plan.login = false;
        }
        None => {}
    }

    // RTK's bounded rewrite probe is optimization overhead, not part of the
    // user's command runtime or timeout budget. The actual shell keeps the
    // exact timeout behavior it had before RTK routing was introduced.
    let start = Instant::now();
    let spawn_description;
    let mut sandbox_tag = None;
    let mut command = match sandbox_mode {
        SandboxMode::DangerFullAccess => {
            spawn_description = format!("shell `{BASH_PATH}`");
            let mut command = Command::new(BASH_PATH);
            command
                .arg(if plan.login { "-lc" } else { "-c" })
                .arg(&plan.command);
            command
        }
        SandboxMode::ReadOnly | SandboxMode::WorkspaceWrite => {
            let tag = SandboxTag::new();
            let sandboxed = sandboxed_shell_command(
                &plan,
                sandbox_mode,
                &workspace_roots,
                rtk_route
                    .as_ref()
                    .map(|route| route.runtime().database_path.as_path()),
                &tag,
            )?;
            sandbox_tag = Some(tag);
            spawn_description = sandboxed.0;
            sandboxed.1
        }
    };
    apply_test_child_env(&mut command);
    if let Some(runtime) = rtk_route.as_ref().map(RtkRoute::runtime) {
        command
            .env("PATH", &runtime.path)
            .env(RTK_DB_PATH_ENV, &runtime.database_path)
            .env(RTK_TELEMETRY_DISABLED_ENV, "1");
    }
    command
        .current_dir(&plan.cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    configure_process_group(&mut command);

    let mut child = command.spawn().map_err(|error| {
        ExecError::Spawn(format!("failed to spawn {spawn_description}: {error}"))
    })?;
    let process_family = match ProcessFamily::attach(&child, sandbox_tag) {
        Ok(process_family) => process_family,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ExecError::Spawn(format!(
                "failed to protect the shell process family: {error}"
            )));
        }
    };
    let captured = Arc::new(Mutex::new(Capture::default()));
    let mut readers = Vec::new();

    if let Some(stdout) = child.stdout.take() {
        readers.push(spawn_reader(
            stdout,
            captured.clone(),
            output_callback.clone(),
        ));
    }
    if let Some(stderr) = child.stderr.take() {
        // RTK writes its hook notice to the stderr of the command. The notice
        // is not output of the command, so the agent and the chat must not
        // get it.
        let rtk_notice_filter = rtk_route.is_some().then(RtkHookNoticeFilter::default);
        readers.push(spawn_reader_with_rtk_notice_filter(
            stderr,
            captured.clone(),
            output_callback,
            rtk_notice_filter,
        ));
    }

    let timeout = Duration::from_millis(plan.timeout_ms);
    let mut timed_out = false;
    let exit_code = loop {
        if cancel.load(Ordering::SeqCst) {
            process_family.terminate();
            let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
            drain_readers(readers, READER_DRAIN_GRACE);
            return Err(ExecError::Cancelled);
        }

        if start.elapsed() >= timeout {
            timed_out = true;
            process_family.terminate();
            let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
            break 124;
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                process_family.terminate();
                break exit_code_from_status(status);
            }
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(error) => {
                process_family.terminate();
                let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
                drain_readers(readers, READER_DRAIN_GRACE);
                return Err(ExecError::Spawn(format!(
                    "failed to poll shell process: {error}"
                )));
            }
        }
    };

    drain_readers(readers, READER_DRAIN_GRACE);
    let wall_time = start.elapsed();
    let capture = captured.lock().expect("capture lock poisoned");
    let mut bytes = capture.bytes.clone();
    let capture_truncated = capture.truncated || timed_out;
    drop(capture);

    if timed_out {
        bytes.extend_from_slice(b"\nCommand timed out and was killed.\n");
    }

    let (model_output, model_truncated) = format_model_output(exit_code, wall_time, &bytes);
    Ok(ExecResult {
        exit_code,
        timed_out,
        wall_time,
        captured_output: String::from_utf8_lossy(&bytes).to_string(),
        model_output,
        truncated_output: capture_truncated || model_truncated,
        rtk_route: rtk_route_kind,
    })
}

/// This system can sandbox commands, so `spawn_sandboxed_shell` runs them.
#[cfg(all(test, unix))]
pub(crate) fn sandbox_available() -> bool {
    !matches!(sandbox_platform(), SandboxPlatform::Unavailable(_))
}

/// Starts a shell line that runs until it exits, in the same sandbox as the
/// commands of the native chat. `prepare` sets the folder, the environment
/// and the pipes. Without a sandbox on this platform the line does not run,
/// so the caller refuses it instead of running it unsandboxed.
pub(crate) fn spawn_sandboxed_shell(
    line: &str,
    sandbox_mode: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    prepare: impl FnOnce(&mut Command),
) -> Result<(Child, ProcessFamily), String> {
    if matches!(sandbox_mode, SandboxMode::DangerFullAccess) {
        return Err("full access has no sandbox; command not run".to_string());
    }
    if let SandboxPlatform::Unavailable(message) = sandbox_platform() {
        return Err(message);
    }
    workspace_roots.validate_roots()?;
    let plan = ExecPlan {
        command: line.to_string(),
        cwd: PathBuf::new(),
        timeout_ms: 0,
        login: false,
        rtk_binary: None,
        rtk_database_path: PathBuf::new(),
    };
    let tag = SandboxTag::new();
    let (description, mut command) =
        sandboxed_shell_command(&plan, sandbox_mode, workspace_roots, None, &tag)
            .map_err(|error| error.to_string())?;
    prepare(&mut command);
    // The caller's environment must not bring back what the sandbox removed.
    #[cfg(target_os = "linux")]
    bwrap::harden_command_environment(&mut command);
    crate::process::hide_console(&mut command);
    configure_process_group(&mut command);
    let child = command
        .spawn()
        .map_err(|error| format!("failed to spawn {description}: {error}"))?;
    ProcessFamily::attach_or_kill(child, Some(tag))
        .map_err(|error| format!("failed to protect the shell process family: {error}"))
}

/// Reaps a command that something killed, and does not wait for its end. The
/// caller can hold a lock that Stop needs.
pub(crate) fn reap_killed(child: Child) {
    let child = Arc::new(Mutex::new(child));
    let killed = child.clone();
    let reaper = thread::Builder::new().spawn(move || {
        let _ = killed.lock().unwrap().wait();
    });
    // A system without threads to give can also be why the attach failed.
    if reaper.is_err() {
        let _ = wait_after_kill(&mut child.lock().unwrap(), CHILD_KILL_GRACE);
    }
}

#[cfg(target_os = "macos")]
fn sandboxed_shell_command(
    plan: &ExecPlan,
    sandbox_mode: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    shared_rtk_database: Option<&Path>,
    sandbox_tag: &SandboxTag,
) -> Result<(String, Command), ExecError> {
    let shared_rtk_state_dir = shared_rtk_database.and_then(Path::parent);
    let policy = match sandbox_mode {
        SandboxMode::ReadOnly => read_only_seatbelt_policy_with_rtk(shared_rtk_state_dir),
        SandboxMode::WorkspaceWrite => {
            workspace_write_seatbelt_policy_with_rtk(workspace_roots, shared_rtk_state_dir)
                .map_err(ExecError::Spawn)?
        }
        SandboxMode::DangerFullAccess => unreachable!(),
    };
    let policy = format!("{policy}\n{}", sandbox_tag.seatbelt_rule());
    let mut command = Command::new(SANDBOX_EXEC_PATH);
    command
        .arg("-p")
        .arg(policy)
        .arg("--")
        .arg(BASH_PATH)
        .arg(if plan.login { "-lc" } else { "-c" })
        .arg(&plan.command);
    Ok((format!("sandboxed shell `{SANDBOX_EXEC_PATH}`"), command))
}

#[cfg(target_os = "linux")]
fn sandboxed_shell_command(
    plan: &ExecPlan,
    sandbox_mode: SandboxMode,
    workspace_roots: &WorkspaceRoots,
    shared_rtk_database: Option<&Path>,
    _sandbox_tag: &SandboxTag,
) -> Result<(String, Command), ExecError> {
    let mut command = bwrap::launcher(
        sandbox_mode,
        workspace_roots,
        &protected_root_paths(workspace_roots),
        shared_rtk_database.and_then(Path::parent),
        None,
    )
    .map_err(ExecError::Spawn)?;
    command
        .arg(BASH_PATH)
        .arg(if plan.login { "-lc" } else { "-c" })
        .arg(&plan.command);
    Ok((format!("sandboxed shell `{}`", bwrap::BWRAP_PATH), command))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn sandboxed_shell_command(
    _plan: &ExecPlan,
    _sandbox_mode: SandboxMode,
    _workspace_roots: &WorkspaceRoots,
    _shared_rtk_database: Option<&Path>,
    _sandbox_tag: &SandboxTag,
) -> Result<(String, Command), ExecError> {
    Err(ExecError::Spawn(
        "sandbox unavailable on this platform; command not run".to_string(),
    ))
}

/// Gives the bytes that a reader thread reads to the capture and to the
/// output callback. An RTK notice filter first removes the RTK hook notices.
struct ReaderSink {
    captured: Arc<Mutex<Capture>>,
    output_callback: OutputCallback,
    rtk_notice_filter: Option<RtkHookNoticeFilter>,
}

impl ReaderSink {
    fn push(&mut self, chunk: &[u8]) {
        match self.rtk_notice_filter.as_mut() {
            Some(filter) => {
                let filtered = filter.push(chunk);
                self.deliver(&filtered);
            }
            None => self.deliver(chunk),
        }
    }

    fn finish(&mut self) {
        if let Some(held) = self
            .rtk_notice_filter
            .as_mut()
            .map(RtkHookNoticeFilter::finish)
        {
            self.deliver(&held);
        }
    }

    fn deliver(&self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let keep = self
            .captured
            .lock()
            .expect("capture lock poisoned")
            .push(chunk);
        if keep > 0 {
            self.output_callback.emit(&chunk[..keep]);
        }
    }
}

#[cfg(unix)]
fn spawn_reader<R: std::os::fd::IntoRawFd + Send + 'static>(
    reader: R,
    captured: Arc<Mutex<Capture>>,
    output_callback: OutputCallback,
) -> ReaderHandle {
    spawn_reader_with_rtk_notice_filter(reader, captured, output_callback, None)
}

#[cfg(unix)]
fn spawn_reader_with_rtk_notice_filter<R: std::os::fd::IntoRawFd + Send + 'static>(
    reader: R,
    captured: Arc<Mutex<Capture>>,
    output_callback: OutputCallback,
    rtk_notice_filter: Option<RtkHookNoticeFilter>,
) -> ReaderHandle {
    use std::os::fd::FromRawFd;

    let fd = reader.into_raw_fd();
    set_fd_nonblocking(fd);
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_thread = stop.clone();
    let mut sink = ReaderSink {
        captured,
        output_callback,
        rtk_notice_filter,
    };
    let handle = thread::spawn(move || {
        let mut reader = unsafe { fs::File::from_raw_fd(fd) };
        let mut buffer = [0_u8; 8192];
        while !stop_for_thread.load(Ordering::SeqCst) {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => sink.push(&buffer[..count]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        sink.finish();
    });
    ReaderHandle { stop, handle }
}

#[cfg(not(unix))]
fn spawn_reader<R: Read + Send + 'static>(
    reader: R,
    captured: Arc<Mutex<Capture>>,
    output_callback: OutputCallback,
) -> ReaderHandle {
    spawn_reader_with_rtk_notice_filter(reader, captured, output_callback, None)
}

#[cfg(not(unix))]
fn spawn_reader_with_rtk_notice_filter<R: Read + Send + 'static>(
    mut reader: R,
    captured: Arc<Mutex<Capture>>,
    output_callback: OutputCallback,
    rtk_notice_filter: Option<RtkHookNoticeFilter>,
) -> ReaderHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_thread = stop.clone();
    let mut sink = ReaderSink {
        captured,
        output_callback,
        rtk_notice_filter,
    };
    let handle = thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        while !stop_for_thread.load(Ordering::SeqCst) {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => sink.push(&buffer[..count]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        sink.finish();
    });
    ReaderHandle { stop, handle }
}

fn drain_readers(readers: Vec<ReaderHandle>, grace: Duration) {
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline && readers.iter().any(|reader| !reader.handle.is_finished()) {
        thread::sleep(Duration::from_millis(10));
    }

    for reader in &readers {
        reader.stop.store(true, Ordering::SeqCst);
    }

    let stop_deadline = Instant::now() + Duration::from_millis(50);
    while Instant::now() < stop_deadline
        && readers.iter().any(|reader| !reader.handle.is_finished())
    {
        thread::sleep(Duration::from_millis(5));
    }

    for reader in readers {
        if reader.handle.is_finished() {
            let _ = reader.handle.join();
        }
    }
}

#[cfg(unix)]
fn set_fd_nonblocking(fd: std::os::fd::RawFd) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags >= 0 {
            let _ = libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
    }
}

#[cfg(unix)]
pub(crate) fn configure_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        });
    }
}

#[cfg(not(unix))]
pub(crate) fn configure_process_group(_command: &mut Command) {}

/// Stands in for the macOS Seatbelt tag. On Linux, bubblewrap ends the PID
/// namespace of the command with its parent. Thus no other platform needs a
/// tag.
#[cfg(not(target_os = "macos"))]
struct SandboxTag;

#[cfg(not(target_os = "macos"))]
impl SandboxTag {
    fn new() -> Self {
        Self
    }
}

pub(crate) struct ProcessFamily {
    #[cfg(target_os = "linux")]
    root: linux_tree::Root,
    #[cfg(all(unix, not(target_os = "linux")))]
    child_id: u32,
    #[cfg(target_os = "macos")]
    tree: Option<process_tree::ProcessTree>,
    #[cfg(windows)]
    job: std::os::windows::io::OwnedHandle,
    /// The processes that `terminate` found in the job.
    #[cfg(windows)]
    ending: Mutex<Vec<std::os::windows::io::OwnedHandle>>,
}

/// Every process of the job dies with its handle. `most_processes` stops the
/// processes of the job from starting more than that.
#[cfg(windows)]
fn limit_job(
    job: &std::os::windows::io::OwnedHandle,
    most_processes: Option<u32>,
) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if let Some(most) = most_processes {
        limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = most;
    }
    // SAFETY: the job handle is open, and `limits` lives for the call.
    let configured = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    };
    if configured == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Handles to wait for the processes that are in the job now.
#[cfg(windows)]
fn job_processes(
    job: &std::os::windows::io::OwnedHandle,
) -> Vec<std::os::windows::io::OwnedHandle> {
    use std::{
        mem,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    };
    use windows_sys::Win32::{
        Foundation::ERROR_MORE_DATA,
        System::{
            JobObjects::{
                IsProcessInJob, JobObjectBasicProcessIdList, QueryInformationJobObject,
                JOBOBJECT_BASIC_PROCESS_ID_LIST,
            },
            Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE},
        },
    };

    let header =
        mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) / mem::size_of::<usize>();
    let mut room = 64;
    let ids = loop {
        let mut buffer = vec![0usize; header + room];
        // SAFETY: `buffer` has the alignment of the list and the size given,
        // and it lives for the call.
        let listed = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicProcessIdList,
                buffer.as_mut_ptr().cast(),
                mem::size_of_val(buffer.as_slice()) as u32,
                std::ptr::null_mut(),
            )
        };
        let error = io::Error::last_os_error();
        // SAFETY: `buffer` is larger than the list header, which any bytes fill.
        let list = unsafe { &*buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() };
        if listed != 0 {
            let count = list.NumberOfProcessIdsInList as usize;
            break buffer[header..]
                .iter()
                .take(count)
                .copied()
                .collect::<Vec<_>>();
        }
        if error.raw_os_error() != Some(ERROR_MORE_DATA as i32) {
            return Vec::new();
        }
        room = (list.NumberOfAssignedProcesses as usize).max(room) * 2;
    };
    ids.into_iter()
        .filter_map(|id| {
            let access = PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
            // SAFETY: the call takes no pointers.
            let raw = unsafe { OpenProcess(access, 0, id as u32) };
            if raw.is_null() {
                return None;
            }
            // SAFETY: `raw` is a new handle that nothing else closes.
            let process = unsafe { OwnedHandle::from_raw_handle(raw) };
            // The id may belong to another process by now.
            let mut in_job = 0;
            // SAFETY: both handles are open, and `in_job` lives for the call.
            let known = unsafe {
                IsProcessInJob(process.as_raw_handle(), job.as_raw_handle(), &mut in_job)
            };
            (known != 0 && in_job != 0).then_some(process)
        })
        .collect()
}

#[cfg(test)]
type AttachHook = Box<dyn FnOnce(&Child)>;

#[cfg(test)]
thread_local! {
    /// Runs once in the next attach on this thread, which then fails.
    static FAIL_ATTACH: std::cell::RefCell<Option<AttachHook>> =
        const { std::cell::RefCell::new(None) };
}

impl ProcessFamily {
    pub(crate) fn for_agent(child: &Child) -> io::Result<Self> {
        Self::attach(child, None)
    }

    /// Attaches cleanup to a command that has its own process group. If that
    /// fails, the command dies, and the caller does not wait for its end.
    pub(crate) fn for_command(child: Child) -> io::Result<(Child, Self)> {
        Self::attach_or_kill(child, None)
    }

    fn attach_or_kill(
        mut child: Child,
        sandbox_tag: Option<SandboxTag>,
    ) -> io::Result<(Child, Self)> {
        match Self::attach(&child, sandbox_tag) {
            Ok(family) => Ok((child, family)),
            Err(error) => {
                // The command can already have children.
                #[cfg(unix)]
                // SAFETY: the call takes no pointers. The child is not
                // reaped, so no other group has its ID.
                unsafe {
                    libc::kill(-(child.id() as i32), libc::SIGKILL);
                }
                let _ = child.kill();
                reap_killed(child);
                Err(error)
            }
        }
    }

    /// Makes the next attach on this thread fail after `hook`.
    #[cfg(test)]
    pub(crate) fn fail_next_attach(hook: impl FnOnce(&Child) + 'static) {
        FAIL_ATTACH.set(Some(Box::new(hook)));
    }

    /// Attaches cleanup to a spawned child. A `sandbox_tag` marks a
    /// sandboxed command. On macOS, cleanup then also follows the processes
    /// that leave the process tree of the child.
    fn attach(child: &Child, sandbox_tag: Option<SandboxTag>) -> io::Result<Self> {
        #[cfg(not(target_os = "macos"))]
        let _ = sandbox_tag;

        #[cfg(test)]
        if let Some(hook) = FAIL_ATTACH.take() {
            hook(child);
            return Err(io::Error::other("the test refused the attach"));
        }

        #[cfg(windows)]
        {
            use std::os::windows::io::{AsRawHandle, FromRawHandle};
            use windows_sys::Win32::System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW,
            };

            let raw_job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if raw_job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw_job) };
            limit_job(&job, None)?;
            let assigned =
                unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) };
            if assigned == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                job,
                ending: Mutex::default(),
            })
        }

        #[cfg(target_os = "macos")]
        return Ok(Self {
            child_id: child.id(),
            tree: sandbox_tag
                .map(|tag| process_tree::ProcessTree::track(child.id(), tag))
                .transpose()?,
        });

        #[cfg(target_os = "linux")]
        return Ok(Self {
            root: linux_tree::Root::of_child(child.id()),
        });

        #[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
        return Ok(Self {
            child_id: child.id(),
        });

        #[cfg(not(any(unix, windows)))]
        Ok(Self {})
    }

    pub(crate) fn terminate(&self) {
        #[cfg(target_os = "macos")]
        if let Some(tree) = &self.tree {
            tree.terminate();
        }

        #[cfg(target_os = "linux")]
        self.root.terminate();

        #[cfg(all(unix, not(target_os = "linux")))]
        terminate_unix_process_family(self.child_id);

        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::System::JobObjects::TerminateJobObject;

            // The job drops a process from its list and its count when the
            // process starts to end, so the handles must come first. With no
            // new processes in between, the list is complete.
            let mut ending = self.ending.lock().unwrap();
            let _ = limit_job(&self.job, Some(1));
            ending.extend(job_processes(&self.job));
            unsafe {
                let _ = TerminateJobObject(self.job.as_raw_handle(), 1);
            }
        }
    }

    /// Waits up to `timeout` for the processes that `terminate` stopped. On
    /// Windows a process holds its working folder until its end, some time
    /// after the call that stops it. Other systems let a folder in use go.
    pub(crate) fn wait_for_end(&self, timeout: Duration) {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::System::Threading::WaitForSingleObject;

            let ending = std::mem::take(&mut *self.ending.lock().unwrap());
            let deadline = Instant::now() + timeout;
            for process in ending {
                let left = deadline.saturating_duration_since(Instant::now());
                let millis = u32::try_from(left.as_millis()).unwrap_or(u32::MAX - 1);
                // SAFETY: the handle is open for the call.
                let _ = unsafe { WaitForSingleObject(process.as_raw_handle(), millis) };
            }
        }

        #[cfg(not(windows))]
        let _ = timeout;
    }
}

pub(crate) struct BoundedProcessOutput {
    pub status: ExitStatus,
    pub output: Vec<u8>,
    pub truncated: bool,
}

pub(crate) fn run_process_with_limits(
    mut command: Command,
    timeout: Duration,
    output_limit_bytes: usize,
) -> Result<BoundedProcessOutput, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    host_env::apply_to_command(&mut command);
    crate::process::hide_console(&mut command);
    configure_process_group(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start: {error}"))?;
    let process_family = match ProcessFamily::attach(&child, None) {
        Ok(process_family) => process_family,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("could not establish subprocess cleanup: {error}"));
        }
    };
    let captured = Arc::new(Mutex::new(Capture::with_limit(output_limit_bytes)));
    let callback = OutputCallback::new(|_| {});
    let mut readers = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        readers.push(spawn_reader(stdout, captured.clone(), callback.clone()));
    }
    if let Some(stderr) = child.stderr.take() {
        readers.push(spawn_reader(stderr, captured.clone(), callback));
    }

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                process_family.terminate();
                break status;
            }
            Ok(None) if started.elapsed() < timeout => {
                thread::sleep(Duration::from_millis(25));
            }
            Ok(None) => {
                process_family.terminate();
                let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
                drain_readers(readers, READER_DRAIN_GRACE);
                return Err(format!(
                    "timed out after {} seconds and was terminated",
                    timeout.as_secs_f64()
                ));
            }
            Err(error) => {
                process_family.terminate();
                let _ = wait_after_kill(&mut child, CHILD_KILL_GRACE);
                drain_readers(readers, READER_DRAIN_GRACE);
                return Err(format!("could not be polled: {error}"));
            }
        }
    };

    drain_readers(readers, READER_DRAIN_GRACE);
    let captured = captured.lock().expect("capture lock poisoned");
    Ok(BoundedProcessOutput {
        status,
        output: captured.bytes.clone(),
        truncated: captured.truncated,
    })
}

#[cfg(all(unix, not(target_os = "linux")))]
fn terminate_unix_process_family(child_id: u32) {
    let descendants = collect_descendant_pids(child_id as i32);
    unsafe {
        for pid in descendants.iter().rev().copied() {
            let _ = libc::kill(-pid, libc::SIGKILL);
            let _ = libc::kill(pid, libc::SIGKILL);
        }
        let root = child_id as i32;
        let _ = libc::kill(-root, libc::SIGKILL);
        let _ = libc::kill(root, libc::SIGKILL);
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn collect_descendant_pids(root_pid: i32) -> Vec<i32> {
    let mut seen = HashSet::new();
    let mut stack = vec![root_pid];
    let mut descendants = Vec::new();

    while let Some(parent) = stack.pop() {
        for child in direct_child_pids(parent) {
            if child > 0 && seen.insert(child) {
                descendants.push(child);
                stack.push(child);
            }
        }
    }

    descendants
}

#[cfg(all(unix, not(target_os = "linux")))]
fn direct_child_pids(parent_pid: i32) -> Vec<i32> {
    let mut command = Command::new("/usr/bin/pgrep");
    command.arg("-P").arg(parent_pid.to_string());
    host_env::apply_to_command(&mut command);
    let output = command.output();
    let Ok(output) = output else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.trim().parse::<i32>().ok())
        .collect()
}

fn wait_after_kill(child: &mut Child, grace: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Ok(None) | Err(_) => return None,
        }
    }
}

#[cfg(unix)]
fn exit_code_from_status(status: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    status
        .code()
        .or_else(|| status.signal().map(|signal| 128 + signal))
        .unwrap_or(1)
}

#[cfg(not(unix))]
fn exit_code_from_status(status: std::process::ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SandboxPlatform {
    MacosSeatbelt,
    LinuxBubblewrap,
    Unavailable(String),
}

fn sandbox_platform() -> SandboxPlatform {
    sandbox_platform_for(
        std::env::consts::OS,
        || std::path::Path::new(SANDBOX_EXEC_PATH).is_file(),
        || command_available_on_path(bwrap::BWRAP_PATH),
    )
}

fn sandbox_platform_for(
    os: &str,
    macos_seatbelt_available: impl FnOnce() -> bool,
    linux_bwrap_available: impl FnOnce() -> bool,
) -> SandboxPlatform {
    match os {
        "macos" => {
            if macos_seatbelt_available() {
                SandboxPlatform::MacosSeatbelt
            } else {
                SandboxPlatform::Unavailable(
                    "macOS Seatbelt sandbox is unavailable; command not run".to_string(),
                )
            }
        }
        "linux" => {
            if linux_bwrap_available() {
                SandboxPlatform::LinuxBubblewrap
            } else {
                SandboxPlatform::Unavailable(
                    "Linux bubblewrap sandbox is unavailable; install bubblewrap with your distro's package manager; command not run".to_string(),
                )
            }
        }
        _ => SandboxPlatform::Unavailable(
            "sandbox unavailable on this platform; command not run".to_string(),
        ),
    }
}

fn command_available_on_path(command_name: &str) -> bool {
    let command_path = Path::new(command_name);
    if command_path.components().count() > 1 {
        return command_path.is_file();
    }

    let Some(path) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path).any(|dir| dir.join(command_name).is_file())
}

fn platform_unavailable_result(command: &str, message: String) -> ExecResult {
    let body = format!("{message}\n\nCommand was not run:\n{command}");
    let (model_output, truncated_output) = format_model_output(1, Duration::ZERO, body.as_bytes());
    ExecResult {
        exit_code: 1,
        timed_out: false,
        wall_time: Duration::ZERO,
        captured_output: body,
        model_output,
        truncated_output,
        rtk_route: None,
    }
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.lines().count()
    }
}

fn middle_truncate_utf8(text: &str, limit_bytes: usize) -> (String, bool) {
    if text.len() <= limit_bytes {
        return (text.to_string(), false);
    }
    const MARKER: &str = "\n[... middle truncated ...]\n";
    let marker_len = MARKER.len().min(limit_bytes);
    let remaining = limit_bytes.saturating_sub(marker_len);
    let head_target = remaining / 2;
    let tail_target = remaining - head_target;
    let head_end = floor_char_boundary(text, head_target);
    let tail_start = ceil_char_boundary(text, text.len().saturating_sub(tail_target));
    let mut output = String::with_capacity(limit_bytes);
    output.push_str(&text[..head_end]);
    output.push_str(MARKER);
    output.push_str(&text[tail_start..]);
    (output, true)
}

fn floor_char_boundary(text: &str, index: usize) -> usize {
    let mut index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn ceil_char_boundary(text: &str, index: usize) -> usize {
    let mut index = index.min(text.len());
    while index < text.len() && !text.is_char_boundary(index) {
        index += 1;
    }
    index
}

fn command_is_provably_read_only(command: &str) -> bool {
    let Some(words) = simple_shell_words(command) else {
        return false;
    };
    let Some((program, arguments)) = words.split_first() else {
        return false;
    };

    match program.as_str() {
        "pwd" | "ls" | "cat" | "head" | "tail" | "wc" | "stat" | "du" | "df" | "uname"
        | "whoami" | "id" | "basename" | "dirname" | "readlink" | "realpath" | "md5sum"
        | "sha1sum" | "sha256sum" | "shasum" | "cmp" | "diff" | "grep" | "echo" | "printf"
        | "true" | "false" => true,
        "rg" => !arguments.iter().any(|argument| {
            matches!(argument.as_str(), "--pre" | "--hostname-bin")
                || argument.starts_with("--pre=")
                || argument.starts_with("--hostname-bin=")
        }),
        "git" => git_command_is_provably_read_only(arguments),
        _ => false,
    }
}

fn git_command_is_provably_read_only(arguments: &[String]) -> bool {
    let Some((subcommand, subcommand_arguments)) = arguments.split_first() else {
        return false;
    };
    if !matches!(
        subcommand.as_str(),
        "status"
            | "diff"
            | "log"
            | "show"
            | "rev-parse"
            | "ls-files"
            | "ls-tree"
            | "grep"
            | "blame"
            | "describe"
            | "name-rev"
            | "shortlog"
            | "whatchanged"
    ) {
        return false;
    }

    !subcommand_arguments.iter().any(|argument| {
        matches!(
            argument.as_str(),
            "--ext-diff" | "--textconv" | "--output" | "--open-files-in-pager" | "--show-signature"
        ) || argument.starts_with("--output=")
            || argument.starts_with("--open-files-in-pager=")
            || (subcommand == "grep" && argument.starts_with("-O"))
    })
}

fn simple_shell_words(command: &str) -> Option<Vec<String>> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Quote {
        None,
        Single,
        Double,
    }

    let mut quote = Quote::None;
    let mut escaped = false;
    let mut current = String::new();
    let mut words = Vec::new();
    let mut redirect_target = false;
    let mut characters = command.chars().peekable();

    while let Some(character) = characters.next() {
        if character == '\n' || character == '\r' {
            return None;
        }
        if escaped {
            current.push(character);
            escaped = false;
            continue;
        }

        match quote {
            Quote::Single => {
                if character == '\'' {
                    quote = Quote::None;
                } else {
                    current.push(character);
                }
            }
            Quote::Double => match character {
                '"' => quote = Quote::None,
                '\\' => escaped = true,
                '$' | '`' => return None,
                _ => current.push(character),
            },
            Quote::None => match character {
                '\'' => quote = Quote::Single,
                '"' => quote = Quote::Double,
                '\\' => escaped = true,
                '>' if !redirect_target => {
                    if !current.is_empty() {
                        if current.chars().all(|value| value.is_ascii_digit()) {
                            current.clear();
                        } else {
                            words.push(std::mem::take(&mut current));
                        }
                    }
                    if characters.peek() == Some(&'>') {
                        characters.next();
                    }
                    redirect_target = true;
                }
                '&' if redirect_target && current.is_empty() => current.push(character),
                '$' | '`' | ';' | '|' | '&' | '<' | '>' | '(' | ')' | '*' | '?' | '[' | ']'
                | '{' | '}' => return None,
                value if value.is_whitespace() => {
                    if !current.is_empty() {
                        if redirect_target {
                            if !target_is_allowed_device_or_fd(&current) {
                                return None;
                            }
                            current.clear();
                            redirect_target = false;
                        } else {
                            words.push(std::mem::take(&mut current));
                        }
                    }
                }
                _ => current.push(character),
            },
        }
    }

    if escaped || quote != Quote::None {
        return None;
    }
    if redirect_target {
        if !target_is_allowed_device_or_fd(&current) {
            return None;
        }
    } else if !current.is_empty() {
        words.push(current);
    }
    Some(words)
}

fn target_is_allowed_device_or_fd(target: &str) -> bool {
    let target = target.trim();
    if target.is_empty() {
        return false;
    }
    if let Some(fd) = target.strip_prefix('&') {
        return matches!(fd, "1" | "2");
    }
    if let Some(fd) = target.strip_prefix("/dev/fd/") {
        return matches!(fd, "1" | "2");
    }
    matches!(
        target,
        "/dev/null"
            | "/dev/zero"
            | "/dev/dtracehelper"
            | "/dev/tty"
            | "/dev/random"
            | "/dev/urandom"
            | "/dev/stdin"
            | "/dev/stdout"
            | "/dev/stderr"
    )
}

pub fn prepare_first_write(cwd: &Path, slug_basis: &str) -> FirstWriteAction {
    let mut status = git_status(cwd);
    if !status.is_git_repo {
        status.warning = Some(
            "This folder is not a git repository. Writes can proceed only after confirmation, without an automatic branch safety net.".to_string(),
        );
        return FirstWriteAction::RequiresConfirmation(status);
    }

    if status.branch.is_none() {
        status.warning = Some(
            "The repository is in detached HEAD state. Halv will not write without confirmation because no branch ref would protect the changes.".to_string(),
        );
        return FirstWriteAction::RequiresConfirmation(status);
    }

    if status.clean == Some(false) {
        status.warning = Some(
            "The working tree is dirty. Halv will not auto-branch over existing changes; confirm to proceed in the current worktree.".to_string(),
        );
        return FirstWriteAction::RequiresConfirmation(status);
    }

    let on_default = status
        .branch
        .as_ref()
        .zip(status.default_branch.as_ref())
        .is_some_and(|(branch, default)| branch == default);
    if status.clean == Some(true) && on_default {
        let slug = branch_slug(slug_basis);
        let branch = unique_branch_name(cwd, &format!("{AUTO_BRANCH_PREFIX}{slug}"));
        let output = managed_git_command(cwd).and_then(|mut command| {
            command
                .arg("switch")
                .arg("-c")
                .arg(&branch)
                .output()
                .map_err(|error| format!("failed to run git switch: {error}"))
        });
        match output {
            Ok(output) if output.status.success() => {
                status.branch = Some(branch.clone());
                status.auto_created_branch = Some(branch);
            }
            Ok(output) => {
                status.warning = Some(format!(
                    "Failed to create an automatic branch: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ));
                return FirstWriteAction::RequiresConfirmation(status);
            }
            Err(error) => {
                status.warning = Some(error);
                return FirstWriteAction::RequiresConfirmation(status);
            }
        }
    }

    FirstWriteAction::Proceed(status)
}

pub fn git_status(cwd: &Path) -> BranchStatus {
    let is_repo = git_output(cwd, ["rev-parse", "--is-inside-work-tree"])
        .is_some_and(|output| output.trim() == "true");
    if !is_repo {
        return BranchStatus {
            is_git_repo: false,
            branch: None,
            default_branch: None,
            clean: None,
            auto_created_branch: None,
            warning: None,
        };
    }

    let branch = git_output(cwd, ["branch", "--show-current"])
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let default_branch = default_branch(cwd);
    let clean = git_output(cwd, ["status", "--porcelain", "--ignore-submodules=dirty"])
        .map(|value| value.trim().is_empty())
        .or(Some(false));
    BranchStatus {
        is_git_repo: true,
        branch,
        default_branch,
        clean,
        auto_created_branch: None,
        warning: None,
    }
}

/// The GitHub CLI program. An app opened from the Dock or Finder gets the
/// short macOS PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), which does not hold
/// Homebrew or user installs. So, like the agent CLIs, look in PATH first
/// and then in the usual install folders. Fall back to the bare name, so a
/// missing gh still fails to start and Ship reports it.
pub(crate) fn github_cli_program() -> OsString {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    github_cli_candidates(std::env::var_os("PATH"), home.as_deref())
        .into_iter()
        .find(|candidate| is_executable_file(candidate))
        .map(PathBuf::into_os_string)
        .unwrap_or_else(|| GH_PATH.into())
}

fn github_cli_candidates(path: Option<OsString>, home: Option<&Path>) -> Vec<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["gh.exe", "gh.cmd", "gh"]
    } else {
        &["gh"]
    };
    let mut directories: Vec<PathBuf> = path
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    if cfg!(not(windows)) {
        directories.push(PathBuf::from("/opt/homebrew/bin"));
        directories.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = home {
            directories.push(home.join(".local/bin"));
        }
    }
    let mut candidates = Vec::new();
    for directory in directories {
        if directory.as_os_str().is_empty() || !directory.is_absolute() {
            continue;
        }
        for name in names {
            let candidate = directory.join(name);
            if !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
    }
    candidates
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

pub fn create_draft_pr(cwd: &Path) -> Result<String, String> {
    let mut command = Command::new(github_cli_program());
    command.current_dir(cwd);
    harden_git_environment(&mut command)?;
    crate::process::hide_console(&mut command);
    let output = command
        .args(["pr", "create", "--draft", "--fill"])
        .output()
        .map_err(|error| format!("failed to run gh pr create: {error}"))?;
    if output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(if stdout.is_empty() {
            "Draft PR created.".to_string()
        } else {
            stdout
        })
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("gh pr create failed with status {}", output.status)
        } else {
            stderr
        })
    }
}

fn default_branch(cwd: &Path) -> Option<String> {
    if let Some(origin_head) = git_output(
        cwd,
        [
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    ) {
        if let Some((_, branch)) = origin_head.trim().split_once('/') {
            return Some(branch.to_string());
        }
    }
    for candidate in ["main", "master"] {
        if git_output(cwd, ["rev-parse", "--verify", candidate]).is_some() {
            return Some(candidate.to_string());
        }
    }
    None
}

fn git_output<const N: usize>(cwd: &Path, args: [&str; N]) -> Option<String> {
    let output = managed_git_command(cwd).ok()?.args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).to_string())
}

fn unique_branch_name(cwd: &Path, base: &str) -> String {
    if !branch_exists(cwd, base) {
        return base.to_string();
    }
    for suffix in 2..1000 {
        let candidate = format!("{base}-{suffix}");
        if !branch_exists(cwd, &candidate) {
            return candidate;
        }
    }
    format!("{base}-{}", storage_safe_timestamp())
}

fn branch_exists(cwd: &Path, branch: &str) -> bool {
    let Ok(mut command) = managed_git_command(cwd) else {
        return false;
    };
    command
        .args(["show-ref", "--verify", "--quiet"])
        .arg(format!("refs/heads/{branch}"))
        .status()
        .is_ok_and(|status| status.success())
}

pub(crate) fn managed_git_command(cwd: &Path) -> Result<Command, String> {
    let mut command = Command::new(GIT_PATH);
    command.current_dir(cwd);
    harden_git_environment(&mut command)?;
    crate::process::hide_console(&mut command);
    Ok(command)
}

/// Prepares a git or gh command to run in a repository that Halv does not
/// trust. Set the working directory first, because the repository config
/// there decides which program keys this function overrides.
///
/// The overrides come only from the config of that repository. Thus git must
/// not start git in a submodule, because the submodule config can name other
/// programs. Give `--ignore-submodules=dirty` to each automatic status or
/// diff, and do not give a submodule path to `git add`.
pub(crate) fn harden_git_environment(command: &mut Command) -> Result<(), String> {
    scrub_git_environment(command)?;
    distrust_repository_commands(command).map(|_| ())
}

/// Prepares a git command for a repository that a running agent can write,
/// and puts it in the read-only sandbox.
///
/// The agent can change the config between the config query and the git
/// run. For example, an include path can name a FIFO that gives a different
/// config to each reader. Then a program from the repository config can run
/// in spite of the overrides. In the sandbox, that program cannot write files
/// or use the network. The function returns an error when this platform has
/// no sandbox.
pub(crate) fn sandboxed_git_command<I, S>(cwd: &Path, args: I) -> Result<Command, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let mut command = Command::new(sandboxed_git_program());
    command.current_dir(cwd);
    scrub_git_environment(&mut command)?;
    let entries = distrust_repository_commands(&mut command)?;
    // A filter cannot write files in the sandbox, thus git-lfs fails there.
    // If a filter is optional, git reads the file without the filter. If a
    // filter is required, git stops.
    add_command_config(&mut command, optional_filter_entries(&entries));
    command.args(args);
    let mut sandboxed = read_only_sandboxed_command(&command)?;
    crate::process::hide_console(&mut sandboxed);
    Ok(sandboxed)
}

/// Returns the git program for the sandbox.
///
/// On macOS, /usr/bin/git can be a launcher that writes a cache file and then
/// starts the real git. In the sandbox, the launcher cannot write its cache.
/// Thus it is slow, and it writes warnings that look like status lines. The
/// real git is in the git exec path, so the sandbox starts that program.
fn sandboxed_git_program() -> PathBuf {
    static PROGRAM: OnceLock<PathBuf> = OnceLock::new();
    PROGRAM
        .get_or_init(|| {
            let mut query = Command::new(GIT_PATH);
            // Git writes the exec path and stops before it looks for a
            // repository, thus it reads no repository config.
            query
                .arg("--exec-path")
                .current_dir(std::env::temp_dir())
                .env_remove("GIT_EXEC_PATH")
                .stdin(Stdio::null())
                .stderr(Stdio::null());
            host_env::apply_to_command(&mut query);
            crate::process::hide_console(&mut query);
            query
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
                .map(|directory| PathBuf::from(directory.trim()).join(GIT_PATH))
                .filter(|program| program.is_absolute() && program.is_file())
                .unwrap_or_else(|| PathBuf::from(GIT_PATH))
        })
        .clone()
}

/// Copies a prepared command into the read-only sandbox. The sandboxed
/// command can read files. It cannot write files or use the network.
fn read_only_sandboxed_command(command: &Command) -> Result<Command, String> {
    if let SandboxPlatform::Unavailable(message) = sandbox_platform() {
        return Err(message);
    }
    let mut sandboxed = read_only_sandbox_launcher(command.get_current_dir())?;
    sandboxed
        .arg(command.get_program())
        .args(command.get_args());
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => sandboxed.env(key, value),
            None => sandboxed.env_remove(key),
        };
    }
    if let Some(directory) = command.get_current_dir() {
        sandboxed.current_dir(directory);
    }
    #[cfg(target_os = "linux")]
    bwrap::harden_command_environment(&mut sandboxed);
    Ok(sandboxed)
}

#[cfg(target_os = "macos")]
fn read_only_sandbox_launcher(_directory: Option<&Path>) -> Result<Command, String> {
    let mut launcher = Command::new(SANDBOX_EXEC_PATH);
    launcher
        .arg("-p")
        .arg(read_only_seatbelt_policy())
        .arg("--");
    Ok(launcher)
}

#[cfg(target_os = "linux")]
fn read_only_sandbox_launcher(directory: Option<&Path>) -> Result<Command, String> {
    bwrap::launcher(
        SandboxMode::ReadOnly,
        &WorkspaceRoots::new(Vec::new()),
        &[],
        None,
        directory,
    )
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_only_sandbox_launcher(_directory: Option<&Path>) -> Result<Command, String> {
    Err("sandbox unavailable on this platform; command not run".to_string())
}

fn scrub_git_environment(command: &mut Command) -> Result<(), String> {
    let disabled_hooks = std::env::current_exe()
        .map_err(|error| format!("failed to resolve executable for Git hardening: {error}"))?
        .join(".halv-disabled-hooks")
        .to_string_lossy()
        .to_string();

    for key in [
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_ASKPASS",
        "GIT_ATTR_NOSYSTEM",
        "GIT_COMMON_DIR",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_SYSTEM",
        "GIT_DIFF_OPTS",
        "GIT_DIR",
        "GIT_EDITOR",
        "GIT_EXEC_PATH",
        "GIT_EXTERNAL_DIFF",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_PROXY_COMMAND",
        "GIT_SEQUENCE_EDITOR",
        "GIT_SSH",
        "GIT_SSH_COMMAND",
        "GIT_TEMPLATE_DIR",
        "GIT_TRACE",
        "GIT_TRACE2",
        "GIT_TRACE_PACKET",
        "GIT_WORK_TREE",
        "SSH_ASKPASS",
    ] {
        command.env_remove(key);
    }
    for (key, _) in std::env::vars_os() {
        let key_text = key.to_string_lossy();
        if key_text.starts_with("GIT_CONFIG_KEY_") || key_text.starts_with("GIT_CONFIG_VALUE_") {
            command.env_remove(key);
        }
    }

    let config = [
        ("core.hooksPath", disabled_hooks.as_str()),
        ("core.fsmonitor", "false"),
        ("core.pager", "cat"),
        ("gc.auto", "0"),
        ("protocol.ext.allow", "never"),
        // A git process in a submodule reads the submodule config, which
        // the overrides do not cover.
        ("submodule.recurse", "false"),
        // With diff.submodule=diff, git diff and git show start git diff in
        // each changed submodule. With the short format, git writes only
        // the two commit IDs of the submodule.
        ("diff.submodule", "short"),
        // A long-format status starts git submodule summary in each
        // changed submodule.
        ("status.submoduleSummary", "false"),
    ];
    command.env("GIT_CONFIG_COUNT", config.len().to_string());
    for (index, (key, value)) in config.into_iter().enumerate() {
        command.env(format!("GIT_CONFIG_KEY_{index}"), key);
        command.env(format!("GIT_CONFIG_VALUE_{index}"), value);
    }
    command
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("PAGER", "cat");
    #[cfg(test)]
    TEST_GIT_ENVIRONMENT.with(|entries| {
        for (key, value) in entries.borrow().iter() {
            command.env(key, value);
        }
    });
    // Git starts filters and other programs in the repository. There, a
    // relative PATH entry can find a program that the repository supplies,
    // for example its own git-lfs. Thus keep only the absolute entries.
    let path = command
        .get_envs()
        .find(|(key, _)| *key == "PATH")
        .map(|(_, value)| value.map(std::ffi::OsStr::to_os_string))
        .unwrap_or_else(|| std::env::var_os("PATH"));
    if let Some(path) = path {
        command.env("PATH", host_env::absolute_path_entries(&path));
    }
    host_env::apply_to_command(command);
    // Git translates its messages, and Halv reads some of them, for example
    // "not a git repository". Thus ask for the untranslated text. LC_ALL has
    // priority over LANG, and gettext ignores LANGUAGE in the C locale.
    command.env("LC_ALL", "C");
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// Environment entries that a test adds to each git command that Halv
    /// prepares on this thread.
    static TEST_GIT_ENVIRONMENT: std::cell::RefCell<Vec<(OsString, OsString)>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// Adds environment entries to each git command that Halv prepares on this
/// thread until the guard drops.
#[cfg(test)]
pub(crate) struct TestGitEnvironment;

#[cfg(test)]
impl TestGitEnvironment {
    pub(crate) fn set(entries: Vec<(OsString, OsString)>) -> Self {
        TEST_GIT_ENVIRONMENT.with(|current| *current.borrow_mut() = entries);
        Self
    }
}

#[cfg(test)]
impl Drop for TestGitEnvironment {
    fn drop(&mut self) {
        TEST_GIT_ENVIRONMENT.with(|current| current.borrow_mut().clear());
    }
}

/// Stops the repository config from choosing the programs that git runs.
///
/// Git reads command-scope config last, so the entries that this function
/// adds win over `.git/config`, `config.worktree`, and the files that they
/// include. Each entry resets a program key and then repeats its system and
/// global values. Thus a global git-lfs filter or credential helper still
/// runs, but a filter or helper from an untrusted repository does not. The
/// one exception is a repository `lfs` filter with the standard git-lfs
/// values (see `repository_command_overrides`). The repository config also
/// cannot choose the directory where git-lfs writes (`lfs.storage`). When
/// the repository config can hide keys from Halv, no filter runs, also a
/// global filter.
///
/// Returns the config entries that the query read.
fn distrust_repository_commands(command: &mut Command) -> Result<Vec<GitConfigEntry>, String> {
    let mut query = Command::new(GIT_PATH);
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => query.env(key, value),
            None => query.env_remove(key),
        };
    }
    if let Some(directory) = command.get_current_dir() {
        query.current_dir(directory);
    }
    query.args(["config", "--list", "--show-scope", "-z"]);
    let entries = parse_git_config_listing(&read_git_config_listing(query)?);

    if entries
        .iter()
        .any(|entry| !entry.is_trusted() && entry.key == "core.gitproxy")
    {
        // Git uses the first core.gitProxy match, so a command-scope entry
        // cannot replace it. An empty variable disables the proxy.
        command.env("GIT_PROXY_COMMAND", "");
    }
    add_command_config(command, repository_command_overrides(&entries));
    Ok(entries)
}

/// Adds command-scope config entries after the entries that the command
/// already has.
pub(crate) fn add_command_config(command: &mut Command, entries: Vec<(String, String)>) {
    if entries.is_empty() {
        return;
    }
    let first = command
        .get_envs()
        .find(|(key, _)| *key == "GIT_CONFIG_COUNT")
        .and_then(|(_, value)| value?.to_str()?.parse::<usize>().ok())
        .unwrap_or(0);
    command.env("GIT_CONFIG_COUNT", (first + entries.len()).to_string());
    for (offset, (key, value)) in entries.into_iter().enumerate() {
        command.env(format!("GIT_CONFIG_KEY_{}", first + offset), key);
        command.env(format!("GIT_CONFIG_VALUE_{}", first + offset), value);
    }
}

/// Returns entries that set `filter.<driver>.required` to false for each
/// filter driver that the config names.
fn optional_filter_entries(entries: &[GitConfigEntry]) -> Vec<(String, String)> {
    let mut drivers = Vec::<&str>::new();
    for entry in entries {
        let Some((section, rest)) = entry.key.split_once('.') else {
            continue;
        };
        let Some((driver, _)) = rest.rsplit_once('.') else {
            continue;
        };
        if section.eq_ignore_ascii_case("filter") && !drivers.contains(&driver) {
            drivers.push(driver);
        }
    }
    drivers
        .into_iter()
        .map(|driver| (format!("filter.{driver}.required"), "false".to_string()))
        .collect()
}

const GIT_CONFIG_READ_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_CONFIG_READ_LIMIT_BYTES: usize = 4 * 1024 * 1024;

/// Runs `git config --list` with a time limit. An include path that names a
/// FIFO must not stop the caller.
fn read_git_config_listing(mut query: Command) -> Result<Vec<u8>, String> {
    query
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::process::hide_console(&mut query);
    let mut child = query
        .spawn()
        .map_err(|error| format!("failed to read Git config: {error}"))?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("failed to read Git config: the output pipes are missing".to_string());
    };
    let stdout = spawn_git_config_reader(stdout);
    let stderr = spawn_git_config_reader(stderr);

    let started = Instant::now();
    let mut delay = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < GIT_CONFIG_READ_TIMEOUT => {
                thread::sleep(delay);
                delay = (delay * 2).min(Duration::from_millis(25));
            }
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("failed to read Git config: git config did not finish".to_string());
            }
        }
    };
    let output_error = |_| "failed to read Git config output".to_string();
    let stdout = stdout.join().map_err(output_error)?;
    let stderr = stderr.join().map_err(output_error)?;
    if !status.success() {
        return Err(format!(
            "failed to read Git config: {}",
            String::from_utf8_lossy(&stderr).trim()
        ));
    }
    if stdout.len() > GIT_CONFIG_READ_LIMIT_BYTES {
        return Err("failed to read Git config: the config is too large".to_string());
    }
    Ok(stdout)
}

/// Reads at most the config size limit from a pipe, then drains the rest so
/// that git does not block on a full pipe.
fn spawn_git_config_reader(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let limit = GIT_CONFIG_READ_LIMIT_BYTES as u64 + 1;
        let _ = (&mut pipe).take(limit).read_to_end(&mut bytes);
        let _ = io::copy(&mut pipe, &mut io::sink());
        bytes
    })
}

#[derive(Debug)]
struct GitConfigEntry {
    scope: String,
    key: String,
    value: String,
}

impl GitConfigEntry {
    /// The user controls the system and global config. Halv sets the
    /// command scope itself. The repository supplies the other scopes.
    fn is_trusted(&self) -> bool {
        matches!(self.scope.as_str(), "system" | "global" | "command")
    }
}

/// Parses the `scope NUL key LF value NUL` records of
/// `git config --list --show-scope -z`.
fn parse_git_config_listing(listing: &[u8]) -> Vec<GitConfigEntry> {
    let mut fields = listing.split(|byte| *byte == 0);
    let mut entries = Vec::new();
    while let (Some(scope), Some(item)) = (fields.next(), fields.next()) {
        let item = String::from_utf8_lossy(item);
        let (key, value) = item.split_once('\n').unwrap_or((&item, ""));
        entries.push(GitConfigEntry {
            scope: String::from_utf8_lossy(scope).into_owned(),
            key: key.to_string(),
            value: value.to_string(),
        });
    }
    entries
}

/// Returns the command-scope entries that replace each program key that an
/// untrusted scope sets. The entries reset the key to the git default and
/// then repeat the system and global values in their original order.
///
/// The `lfs` filter driver is the only exception. Its entries stay when each
/// one has a value that `git lfs install --local` writes, with or without
/// `--skip-smudge`.
///
/// When the repository config can hide keys from Halv (see
/// `repository_config_hides_lfs_keys`), the `lfs` filter does not stay.
/// Then each filter program of each scope also resets to empty, and no
/// trusted value follows. Thus git starts no filter, and git-lfs cannot
/// read the hidden keys.
fn repository_command_overrides(entries: &[GitConfigEntry]) -> Vec<(String, String)> {
    let hidden_lfs_keys = repository_config_hides_lfs_keys(entries);
    let keep_lfs_filter = !hidden_lfs_keys && repository_lfs_filter_is_standard(entries);
    let mut resets = Vec::new();
    for entry in entries.iter().filter(|entry| !entry.is_trusted()) {
        if keep_lfs_filter && lfs_filter_variable(&entry.key).is_some() {
            continue;
        }
        if let Some(reset) = program_key_reset(&entry.key) {
            if !resets.contains(&reset) {
                resets.push(reset);
            }
        }
    }
    if hidden_lfs_keys {
        for entry in entries {
            let reset = (entry.key.clone(), "");
            if is_filter_program_key(&entry.key) && !resets.contains(&reset) {
                resets.push(reset);
            }
        }
    }
    let mut overrides = Vec::new();
    for (reset_key, default) in resets {
        let trusted = entries
            .iter()
            .filter(|entry| {
                matches!(entry.scope.as_str(), "system" | "global")
                    && !(hidden_lfs_keys && is_filter_program_key(&entry.key))
                    && program_key_reset(&entry.key).is_some_and(|(key, _)| key == reset_key)
            })
            .map(|entry| (entry.key.clone(), entry.value.clone()))
            .collect::<Vec<_>>();
        overrides.push((reset_key, default.to_string()));
        overrides.extend(trusted);
    }
    overrides
}

/// Reports whether git-lfs can read a key from an untrusted scope that Halv
/// does not see.
///
/// Halv reads each NUL record of `git config --list -z` as one entry.
/// git-lfs reads `git config -l` line by line, and it splits each line at
/// the first `=`. Thus each line of a value with a newline can become one
/// more git-lfs key. A key with a `=` (in a subsection name) can also become
/// a different git-lfs key. Halv cannot reset these keys, because it does
/// not know their names.
fn repository_config_hides_lfs_keys(entries: &[GitConfigEntry]) -> bool {
    entries
        .iter()
        .filter(|entry| !entry.is_trusted())
        .any(|entry| entry.value.contains('\n') || entry.key.contains('='))
}

/// Reports whether a key is `filter.<driver>.clean`, `smudge`, or `process`.
fn is_filter_program_key(key: &str) -> bool {
    let Some((section, rest)) = key.split_once('.') else {
        return false;
    };
    let Some((_, name)) = rest.rsplit_once('.') else {
        return false;
    };
    section.eq_ignore_ascii_case("filter")
        && ["clean", "smudge", "process"]
            .iter()
            .any(|program| name.eq_ignore_ascii_case(program))
}

/// The values that `git lfs install --local` writes for the `lfs` filter
/// driver, also with `--skip-smudge`. These values start only the git-lfs
/// program from PATH.
const STANDARD_LFS_FILTER_VALUES: [(&str, &str); 7] = [
    ("clean", "git-lfs clean -- %f"),
    ("smudge", "git-lfs smudge -- %f"),
    ("smudge", "git-lfs smudge --skip -- %f"),
    ("process", "git-lfs filter-process"),
    ("process", "git-lfs filter-process --skip"),
    ("required", "true"),
    ("required", "false"),
];

/// Returns the variable name of a `filter.lfs.<name>` key, or None for other
/// keys. Git uses the exact case of a driver name, thus `filter.LFS` is a
/// different driver.
fn lfs_filter_variable(key: &str) -> Option<&str> {
    let (section, rest) = key.split_once('.')?;
    let (driver, name) = rest.rsplit_once('.')?;
    (section.eq_ignore_ascii_case("filter") && driver == "lfs").then_some(name)
}

/// Reports whether each `filter.lfs.*` entry from an untrusted scope has a
/// standard value. The check compares the full strings, thus a value that
/// only starts with a standard command fails. A variable that git-lfs does
/// not write also fails.
fn repository_lfs_filter_is_standard(entries: &[GitConfigEntry]) -> bool {
    entries
        .iter()
        .filter(|entry| !entry.is_trusted())
        .filter_map(|entry| Some((lfs_filter_variable(&entry.key)?, entry.value.as_str())))
        .all(|(name, value)| {
            STANDARD_LFS_FILTER_VALUES
                .iter()
                .any(|(standard_name, standard_value)| {
                    name.eq_ignore_ascii_case(standard_name) && value == *standard_value
                })
        })
}

/// Returns the key and the value that reset a config key that names a
/// program, or None for other keys. Related keys share one reset key. An
/// empty `credential.helper` clears every helper, including URL-scoped
/// helpers. `gpg.program` also sets the OpenPGP program.
///
/// git-lfs reads its settings through `git config`, thus the resets also
/// apply to a git-lfs filter. git-lfs ignores the case of keys. It also
/// finds a transfer agent program in each key that contains
/// `lfs.customtransfer.<name>.path`, also when the key has another section.
/// Thus each key that contains `customtransfer` gets a reset.
///
/// `lfs.storage` does not name a program. But git-lfs writes its objects in
/// that directory, thus the key also gets a reset. git-lfs uses the last
/// value, and an empty value gives the default directory, `.git/lfs`.
fn program_key_reset(key: &str) -> Option<(String, &'static str)> {
    if key.to_ascii_lowercase().contains("customtransfer") {
        return Some((key.to_string(), ""));
    }
    let (section, rest) = key.split_once('.')?;
    let (subsection, name) = match rest.rsplit_once('.') {
        Some((subsection, name)) => (Some(subsection), name),
        None => (None, rest),
    };
    let section = section.to_ascii_lowercase();
    let name = name.to_ascii_lowercase();
    let default = match (section.as_str(), subsection, name.as_str()) {
        ("credential", _, "helper") => return Some(("credential.helper".to_string(), "")),
        ("gpg", None | Some("openpgp"), "program") => {
            return Some(("gpg.program".to_string(), "gpg"))
        }
        ("gpg", Some("x509"), "program") => "gpgsm",
        ("gpg", Some("ssh"), "program") => "ssh-keygen",
        ("core", None, "sshcommand") => "ssh",
        ("remote", Some(_), "uploadpack") => "git-upload-pack",
        ("remote", Some(_), "receivepack") => "git-receive-pack",
        ("filter", Some(_), "clean" | "smudge" | "process")
        | ("diff", Some(_), "textconv" | "command")
        | ("diff", None, "external")
        | ("merge", Some(_), "driver")
        | ("core", None, "askpass" | "alternaterefscommand")
        | ("gpg", Some("ssh"), "defaultkeycommand")
        | ("lfs", None, "storage") => "",
        // A git-lfs extension program runs on each clean and smudge.
        ("lfs", Some(subsection), "clean" | "smudge")
            if subsection.to_ascii_lowercase().starts_with("extension.") =>
        {
            ""
        }
        _ => return None,
    };
    Some((key.to_string(), default))
}

fn branch_slug(input: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in input.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    if slug.is_empty() {
        "agent-write".to_string()
    } else {
        slug.to_string()
    }
}

fn storage_safe_timestamp() -> String {
    chrono::Utc::now().format("%Y%m%d%H%M%S").to_string()
}

/// Writes an executable test script that creates `sentinel` and then runs
/// `body`.
#[cfg(all(test, unix))]
pub(crate) fn write_sentinel_program(script: &Path, sentinel: &Path, body: &str) {
    crate::test_env::write_executable(
        script,
        &format!("#!/bin/sh\n: > '{}'\n{body}\n", sentinel.display()),
    );
}

/// Makes the local config of a test repository name a program that creates
/// `sentinel`. The config uses the program as a filter and as a textconv
/// driver, directly for `*.txt` files and through an included file for
/// `*.md` files. The function also changes the time stamps of the tracked
/// files, so that git must hash them again.
#[cfg(all(test, unix))]
pub(crate) fn plant_repository_programs(repo: &Path, sentinel: &Path) {
    let git_dir = repo.join(".git");
    let script = git_dir.join("halv-test-program");
    write_sentinel_program(
        &script,
        sentinel,
        r#"if [ -f "$1" ]; then cat "$1"; else cat; fi"#,
    );
    let program = format!("'{}'", script.display());
    let included = git_dir.join("halv-test-include");
    fs::write(
        &included,
        format!("[filter \"included\"]\n\tclean = {program}\n[diff \"included\"]\n\ttextconv = {program}\n"),
    )
    .expect("included config should write");
    let config_path = git_dir.join("config");
    let mut config = fs::read_to_string(&config_path).expect("local config should read");
    config.push_str(&format!(
        "[filter \"evil\"]\n\tclean = {program}\n\tsmudge = {program}\n[diff \"evil\"]\n\ttextconv = {program}\n[include]\n\tpath = {}\n",
        included.display()
    ));
    fs::write(&config_path, config).expect("local config should write");
    fs::write(
        repo.join(".gitattributes"),
        "*.txt filter=evil diff=evil\n*.md filter=included diff=included\n",
    )
    .expect("attributes should write");

    let tracked = Command::new(GIT_PATH)
        .args(["ls-files", "-z"])
        .current_dir(repo)
        .output()
        .expect("git ls-files should run");
    for path in tracked.stdout.split(|byte| *byte == 0) {
        if path.is_empty() {
            continue;
        }
        fs::File::options()
            .write(true)
            .open(repo.join(String::from_utf8_lossy(path).as_ref()))
            .and_then(|file| {
                file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
            })
            .expect("tracked file time stamp should change");
    }
}

/// Runs plain git for a test fixture and returns its standard output.
#[cfg(all(test, unix))]
fn run_fixture_git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new(GIT_PATH)
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git should run");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("git output should use UTF-8")
}

/// Adds a populated submodule `sub` to a test repository and commits it.
/// The submodule has a user name and email. Returns the submodule path and
/// the submodule git directory.
#[cfg(all(test, unix))]
fn add_test_submodule(repo: &Path) -> (PathBuf, PathBuf) {
    let source = repo.join(".git/halv-submodule-source");
    fs::create_dir_all(&source).expect("submodule source should create");
    run_fixture_git(&source, &["init", "-q", "-b", "main"]);
    run_fixture_git(&source, &["config", "user.email", "test@example.com"]);
    run_fixture_git(&source, &["config", "user.name", "Halv Test"]);
    fs::write(source.join("inner.txt"), "inner\n").expect("submodule file should write");
    run_fixture_git(&source, &["add", "inner.txt"]);
    run_fixture_git(&source, &["commit", "-q", "-m", "inner"]);

    let source = source.to_string_lossy().into_owned();
    run_fixture_git(
        repo,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            &source,
            "sub",
        ],
    );
    run_fixture_git(repo, &["commit", "-q", "-m", "add submodule"]);

    let submodule = repo.join("sub");
    run_fixture_git(&submodule, &["config", "user.email", "test@example.com"]);
    run_fixture_git(&submodule, &["config", "user.name", "Halv Test"]);
    let git_dir =
        PathBuf::from(run_fixture_git(&submodule, &["rev-parse", "--absolute-git-dir"]).trim());
    (submodule, git_dir)
}

/// Adds a populated submodule `sub` to a test repository and commits it. The
/// submodule config and its info/attributes name a filter that creates
/// `sentinel`. The function also changes the time stamp of the submodule
/// file, so that a git status in the submodule must run the filter. The
/// repository must have a user name and email. Returns the submodule path.
#[cfg(all(test, unix))]
pub(crate) fn plant_submodule_program(repo: &Path, sentinel: &Path) -> PathBuf {
    let (submodule, git_dir) = add_test_submodule(repo);
    let script = git_dir.join("halv-test-program");
    write_sentinel_program(&script, sentinel, "cat");
    let program = format!("'{}'", script.display());
    run_fixture_git(&submodule, &["config", "filter.halvsub.clean", &program]);
    fs::create_dir_all(git_dir.join("info")).expect("submodule info should create");
    fs::write(git_dir.join("info/attributes"), "* filter=halvsub\n")
        .expect("submodule attributes should write");
    fs::File::options()
        .write(true)
        .open(submodule.join("inner.txt"))
        .and_then(|file| {
            file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
        })
        .expect("submodule file time stamp should change");
    submodule
}

/// Adds a populated submodule `sub` to a test repository and commits it. The
/// submodule HEAD then moves one commit past the gitlink. The submodule
/// config names a program that creates `sentinel`, as diff.external and as
/// a textconv driver for each file. The superproject config sets
/// diff.submodule to diff. Thus a diff of the gitlink starts git diff in the
/// submodule, and that process runs the program. The repository must have a
/// user name and email. Returns the submodule path.
#[cfg(all(test, unix))]
pub(crate) fn plant_submodule_diff_program(repo: &Path, sentinel: &Path) -> PathBuf {
    let (submodule, git_dir) = add_test_submodule(repo);
    fs::write(submodule.join("inner.txt"), "inner changed\n")
        .expect("submodule file should change");
    run_fixture_git(&submodule, &["commit", "-q", "-am", "inner changed"]);

    let script = git_dir.join("halv-test-diff-program");
    write_sentinel_program(&script, sentinel, r#"cat "$1" 2>/dev/null; exit 0"#);
    let program = format!("'{}'", script.display());
    run_fixture_git(&submodule, &["config", "diff.external", &program]);
    run_fixture_git(&submodule, &["config", "diff.halvsub.textconv", &program]);
    fs::create_dir_all(git_dir.join("info")).expect("submodule info should create");
    fs::write(git_dir.join("info/attributes"), "* diff=halvsub\n")
        .expect("submodule attributes should write");
    run_fixture_git(repo, &["config", "diff.submodule", "diff"]);
    submodule
}

/// The script of the fake git-lfs program. It adds each subcommand to the log
/// at `@LOG@`. Its clean filter reads a file and writes `FakeGitLfs::POINTER`
/// in place of the file. The `filter-process` subcommand uses the
/// long-running filter protocol of git and supports only the clean command.
/// When `lfs.storage` has a value, the program makes the `objects` directory
/// in that directory, as git-lfs does. Like git-lfs, the program reads the
/// value from the lines of `git config -l`, and the last line wins.
#[cfg(all(test, unix))]
const FAKE_GIT_LFS_SCRIPT: &str = r#"#!/bin/sh
printf '%s\n' "$1" >> @LOG@
storage=$(git config -l 2>/dev/null | sed -n 's/^lfs\.storage=//p' | tail -n 1)
[ -z "$storage" ] || mkdir -p "$storage/objects" 2>/dev/null
case $1 in
clean)
	cat > /dev/null
	printf 'fake-lfs pointer\n'
	exit 0
	;;
smudge)
	cat
	exit 0
	;;
filter-process) ;;
*) exit 1 ;;
esac

# Reads one packet into $packet. Returns 1 for a flush packet. Stops the
# program when git closes the pipe.
read_packet() {
	size=$(dd bs=1 count=4 2>/dev/null)
	[ -n "$size" ] || exit 0
	[ "$size" != 0000 ] || return 1
	packet=
	[ "$size" = 0004 ] || packet=$(dd bs=1 count=$((0x$size - 4)) 2>/dev/null)
	return 0
}

write_packet() {
	printf '%04x%s\n' $((${#1} + 5)) "$1"
}

while read_packet; do :; done
write_packet git-filter-server
write_packet version=2
printf 0000
while read_packet; do :; done
write_packet capability=clean
printf 0000
while :; do
	command=
	while read_packet; do
		case $packet in command=*) command=${packet#command=} ;; esac
	done
	while read_packet; do :; done
	if [ "$command" = clean ]; then
		write_packet status=success
		printf 0000
		write_packet 'fake-lfs pointer'
		printf 0000
		printf 0000
	else
		write_packet status=error
		printf 0000
	fi
done
"#;

/// A fake git-lfs program for tests, and a git environment that finds it on
/// PATH. The environment also uses an empty file as the global config and
/// turns off the system config, so that the git-lfs setup of the user does
/// not change a test.
#[cfg(all(test, unix))]
pub(crate) struct FakeGitLfs {
    log: PathBuf,
    environment: Vec<(OsString, OsString)>,
}

#[cfg(all(test, unix))]
impl FakeGitLfs {
    /// The text that the fake clean filter writes in place of each file.
    pub(crate) const POINTER: &'static str = "fake-lfs pointer\n";

    /// Writes the program, its log, and the empty global config in
    /// `directory`.
    pub(crate) fn new(directory: &Path) -> Self {
        let bin = directory.join("fake-git-lfs-bin");
        fs::create_dir_all(&bin).expect("fake git-lfs directory should create");
        let log = directory.join("fake-git-lfs.log");
        let program = bin.join("git-lfs");
        crate::test_env::write_executable(
            &program,
            &FAKE_GIT_LFS_SCRIPT.replace("@LOG@", &format!("'{}'", log.display())),
        );
        let global = directory.join("fake-git-lfs-global.gitconfig");
        fs::write(&global, "").expect("empty global config should write");

        let mut path = vec![bin];
        if let Some(current) = std::env::var_os("PATH") {
            path.extend(std::env::split_paths(&current));
        }
        let path = std::env::join_paths(path).expect("PATH should join");
        Self {
            log,
            environment: vec![
                ("PATH".into(), path),
                ("GIT_CONFIG_GLOBAL".into(), global.into_os_string()),
                ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ],
        }
    }

    /// Returns the environment entries.
    pub(crate) fn environment(&self) -> Vec<(OsString, OsString)> {
        self.environment.clone()
    }

    /// Uses the environment for each git command that Halv prepares on this
    /// thread until the guard drops.
    pub(crate) fn activate(&self) -> TestGitEnvironment {
        TestGitEnvironment::set(self.environment())
    }

    /// Runs plain git with the environment and returns its standard output.
    pub(crate) fn git(&self, cwd: &Path, args: &[&str]) -> String {
        let output = Command::new(GIT_PATH)
            .args(args)
            .current_dir(cwd)
            .envs(self.environment())
            .output()
            .expect("git should run");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    /// Returns the subcommands that the program ran.
    pub(crate) fn runs(&self) -> Vec<String> {
        fs::read_to_string(&self.log)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }
}

/// Gives a test repository the `lfs` filter config that
/// `git lfs install --local` writes. Then info/attributes assigns the filter
/// to the files that match `pattern`.
#[cfg(all(test, unix))]
pub(crate) fn plant_standard_lfs_filter(repo: &Path, pattern: &str) {
    for (key, value) in [
        ("lfs.repositoryformatversion", "0"),
        ("filter.lfs.clean", "git-lfs clean -- %f"),
        ("filter.lfs.smudge", "git-lfs smudge -- %f"),
        ("filter.lfs.process", "git-lfs filter-process"),
        ("filter.lfs.required", "true"),
    ] {
        run_fixture_git(repo, &["config", key, value]);
    }
    let info = repo.join(".git/info");
    fs::create_dir_all(&info).expect("info directory should create");
    let attributes = info.join("attributes");
    let mut content = fs::read_to_string(&attributes).unwrap_or_default();
    content.push_str(&format!("{pattern} filter=lfs diff=lfs merge=lfs -text\n"));
    fs::write(&attributes, content).expect("attributes should write");
}

/// Sets an old time stamp on a file, so that git must read the file again
/// to compare it with the index.
#[cfg(all(test, unix))]
fn make_stat_dirty(path: &Path) {
    fs::File::options()
        .write(true)
        .open(path)
        .and_then(|file| {
            file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
        })
        .expect("time stamp should change");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::new_uuid_v4;
    #[cfg(unix)]
    use crate::test_env::{write_executable, ChildEnv, ChildEnvGuard};
    use serde_json::json;

    #[cfg(unix)]
    #[test]
    fn github_cli_candidates_cover_the_short_macos_path() {
        // The PATH of an app opened from the Dock or Finder.
        let candidates = github_cli_candidates(
            Some(OsString::from("/usr/bin:/bin:/usr/sbin:/sbin")),
            Some(Path::new("/Users/someone")),
        );
        let position = |path: &str| {
            candidates
                .iter()
                .position(|candidate| candidate == Path::new(path))
                .unwrap_or_else(|| panic!("{path} should be a candidate"))
        };
        assert!(position("/usr/bin/gh") < position("/opt/homebrew/bin/gh"));
        assert!(position("/opt/homebrew/bin/gh") < position("/usr/local/bin/gh"));
        assert!(position("/usr/local/bin/gh") < position("/Users/someone/.local/bin/gh"));

        // A user PATH comes first, relative entries are skipped, and a folder
        // in both lists appears once.
        let candidates = github_cli_candidates(
            Some(OsString::from("/custom/bin:relative/bin:/opt/homebrew/bin")),
            None,
        );
        assert_eq!(candidates[0], Path::new("/custom/bin/gh"));
        assert!(!candidates.iter().any(|candidate| candidate.is_relative()));
        assert_eq!(
            candidates
                .iter()
                .filter(|candidate| *candidate == Path::new("/opt/homebrew/bin/gh"))
                .count(),
            1
        );
    }

    #[test]
    fn crux_ledger_sums_saved_tokens_and_skips_torn_lines() {
        let dir = std::env::temp_dir().join(format!("halv-crux-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("test dir");
        let path = dir.join("ledger.jsonl");
        std::fs::write(
            &path,
            "{\"ts\":1,\"tool\":\"scip_map\",\"response_tokens\":100,\"saved_tokens\":80}\n{broken\n{\"saved_tokens\":8}\n",
        )
        .expect("write ledger");
        assert_eq!(crux_tokens_saved_at(&path), Some(88));
        assert_eq!(crux_tokens_saved_at(&dir.join("missing.jsonl")), Some(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rtk_state_directory_is_stable_and_scoped_to_app_data() {
        let root = std::env::temp_dir().join(format!("halv-rtk-path-test-{}", new_uuid_v4()));
        let first_app_data = root.join("first-app-data");
        let second_app_data = root.join("second-app-data");
        std::fs::create_dir_all(&first_app_data).expect("first app data directory should create");
        std::fs::create_dir_all(&second_app_data).expect("second app data directory should create");

        let first_state = OnceLock::new();
        let second_state = OnceLock::new();
        let first = initialize_rtk_state_directory_in(&first_state, &first_app_data, &root, 501);
        let repeated = initialize_rtk_state_directory_in(&first_state, &first_app_data, &root, 501);
        let second = initialize_rtk_state_directory_in(&second_state, &second_app_data, &root, 501);

        assert_eq!(first, repeated);
        assert_ne!(first, second);
        let directory_name = first
            .file_name()
            .and_then(|name| name.to_str())
            .expect("RTK state directory should have a UTF-8 name");
        let hash = directory_name
            .strip_prefix("halv-rtk-501-")
            .expect("RTK state directory should include the user ID");
        assert_eq!(hash.len(), 8);
        assert!(hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn stale_rtk_cleanup_preserves_current_and_referenced_directories() {
        let root = std::env::temp_dir().join(format!("halv-rtk-cleanup-test-{}", new_uuid_v4()));
        let current = root.join("halv-rtk-101");
        let referenced = root.join("halv-rtk-102");
        let dead = root.join("halv-rtk-103");
        let legacy_referenced = root.join("halv-rtk-104");
        let stable = root.join("halv-rtk-501-deadbeef");
        for directory in [&current, &referenced, &dead, &legacy_referenced, &stable] {
            std::fs::create_dir_all(directory).expect("RTK state fixture should create");
        }
        let referenced_db = referenced.join("session-explicit.db");
        std::fs::write(&referenced_db, []).expect("referenced RTK database should write");
        std::fs::write(legacy_referenced.join("session-legacy.db"), [])
            .expect("legacy referenced RTK database should write");
        let references = [
            RunningRtkSessionReference {
                id: "stored-row".to_string(),
                rtk_db_path: Some(referenced_db),
                crux_ledger_path: None,
            },
            RunningRtkSessionReference {
                id: "legacy".to_string(),
                rtk_db_path: None,
                crux_ledger_path: None,
            },
        ];

        let removed = cleanup_stale_rtk_directories_in(&root, &current, &references, |_| false);

        assert_eq!(removed, 1);
        assert!(current.is_dir());
        assert!(referenced.is_dir());
        assert!(legacy_referenced.is_dir());
        assert!(!dead.exists());
        assert!(stable.is_dir());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn startup_rtk_cleanup_does_not_follow_a_linked_state_directory() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("halv-rtk-linked-state-{}", new_uuid_v4()));
        // The Seatbelt policies let a sandboxed command remove the state
        // directory and put a link to any directory at its path.
        let outside = root.join("outside");
        let outside_files = ["bin", "agent-tools"]
            .map(|name| outside.join(name).join("0123456789abcdef").join("tool"));
        for file in &outside_files {
            std::fs::create_dir_all(file.parent().expect("outside file should have a parent"))
                .expect("outside directory should create");
            std::fs::write(file, "").expect("outside file should write");
        }
        let temp_dir = root.join("tmp");
        std::fs::create_dir_all(&temp_dir).expect("temp directory should create");
        let state_dir = temp_dir.join("halv-rtk-501-deadbeef");
        symlink(&outside, &state_dir).expect("state directory link should create");
        // A link with the name of a stale directory also stays. The PID does
        // not fit in a pid_t, so the cleanup takes the process as stopped.
        let stale_link = temp_dir.join(format!("halv-rtk-{}", u32::MAX));
        symlink(&outside, &stale_link).expect("stale directory link should create");

        spawn_stale_rtk_state_cleanup_in(temp_dir, state_dir.clone(), Vec::new())
            .expect("cleanup thread should start")
            .join()
            .expect("cleanup thread should finish");

        for file in &outside_files {
            assert!(file.is_file(), "`{}` should stay", file.display());
        }
        for link in [&state_dir, &stale_link] {
            assert!(std::fs::symlink_metadata(link)
                .expect("link should stay")
                .file_type()
                .is_symlink());
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn shell_tool_json_schema_serializes_to_codex_shape() {
        assert_eq!(
            shell_command_tool_schema(),
            json!({
                "type": "function",
                "name": "shell_command",
                "description": "Runs a shell command and returns its output.",
                "strict": false,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {
                            "type": "string",
                            "description": "The shell command to execute as a shell script."
                        },
                        "workdir": {
                            "type": "string",
                            "description": "The working directory for the command. Defaults to the conversation cwd or project root."
                        },
                        "timeout_ms": {
                            "type": "integer",
                            "description": "The command timeout in milliseconds.",
                            "default": 10000,
                            "minimum": 1,
                            "maximum": 600000
                        },
                        "login": {
                            "type": "boolean",
                            "description": "Run the shell as a login shell.",
                            "default": false
                        },
                        "sandbox_permissions": {
                            "type": "string",
                            "description": "Requested sandbox permissions for this command.",
                            "enum": ["use_default", "with_additional_permissions", "require_escalated"]
                        },
                        "justification": {
                            "type": "string",
                            "description": "User-facing justification shown when approval is required."
                        },
                        "prefix_rule": {
                            "type": "array",
                            "description": "Reusable approval prefix for this command.",
                            "items": { "type": "string" }
                        },
                        "additional_permissions": {
                            "type": "array",
                            "description": "Additional sandbox permissions requested by the model.",
                            "items": { "type": "string" }
                        }
                    },
                    "required": ["command"]
                }
            })
        );
    }

    #[test]
    fn rtk_tokens_saved_reads_the_exact_database_total() {
        let root = std::env::temp_dir().join(format!("halv-rtk-savings-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("RTK fixture directory should create");
        let database_path = root.join("history.db");

        assert_eq!(rtk_tokens_saved_at(&database_path), Some(0));

        let connection =
            rusqlite::Connection::open(&database_path).expect("RTK fixture database should open");
        assert_eq!(rtk_tokens_saved_at(&database_path), Some(0));
        connection
            .execute_batch(
                "CREATE TABLE commands (saved_tokens INTEGER NOT NULL);\
                 INSERT INTO commands (saved_tokens) VALUES (17), (0), (25);",
            )
            .expect("RTK fixture rows should insert");

        assert_eq!(rtk_tokens_saved_at(&database_path), Some(42));
        drop(connection);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn gui_turn_rtk_paths_are_distinct_and_filename_safe() {
        let first = rtk_gui_turn_database_path("turn/a");
        let second = rtk_gui_turn_database_path("turn-b");

        assert_ne!(first, second);
        assert_eq!(
            first.file_name().and_then(|value| value.to_str()),
            Some("gui-turn-turn_a.db")
        );
        assert_eq!(
            second.file_name().and_then(|value| value.to_str()),
            Some("gui-turn-turn-b.db")
        );
    }

    #[test]
    fn read_only_seatbelt_policy_is_deny_default_read_only_no_network() {
        let policy = read_only_seatbelt_policy();
        assert!(policy.contains("(deny default)"));
        assert!(policy.contains("(allow file-read*)"));
        assert!(policy.contains("(deny file-write*)"));
        assert!(policy.contains("(deny network*)"));
        assert!(policy.contains("(allow file-write-data"));
        assert!(policy.contains("(path \"/dev/null\")"));
        assert!(policy.contains("(subpath \"/dev/fd\")"));
        assert!(!policy.contains("(allow file-write* (subpath"));
        assert!(!policy.contains("(allow file-write*"));
        assert!(!policy.contains("(allow file-write-data (subpath"));
        assert!(!policy.contains("(allow network"));
    }

    #[test]
    fn seatbelt_policies_allow_only_the_shared_rtk_state_directory() {
        let state_dir = Path::new("/private/tmp/halv-rtk-501-1234abcd");
        let expected_subpath =
            "(allow file-write* (subpath \"/private/tmp/halv-rtk-501-1234abcd\"))";
        let expected_path = "(allow file-write* (path \"/private/tmp/halv-rtk-501-1234abcd\"))";

        let read_only = read_only_seatbelt_policy_with_rtk(Some(state_dir));
        assert!(read_only.contains(expected_subpath));
        assert!(read_only.contains(expected_path));
        assert!(!read_only.contains("/private/tmp/halv-rtk-neighbor"));

        let roots = WorkspaceRoots::new(vec![PathBuf::from("/workspace")]);
        let workspace = workspace_write_seatbelt_policy_with_rtk(&roots, Some(state_dir)).unwrap();
        assert!(workspace.contains(expected_subpath));
        assert!(workspace.contains(expected_path));
        assert!(!workspace.contains("/private/tmp/halv-rtk-neighbor"));
    }

    // An unsandboxed process runs the launcher first on PATH. A sandboxed
    // command must not replace it.
    #[cfg(target_os = "macos")]
    #[test]
    fn read_only_sandbox_cannot_replace_the_rtk_launcher() {
        let root = std::env::temp_dir().join(format!("halv-rtk-launcher-{}", new_uuid_v4()));
        let rtk = write_fake_rtk(&root.join("bundle/rtk-pinned"), "#!/bin/sh\nexit 0\n");
        let rtk = rtk.canonicalize().expect("fake rtk should resolve");
        let state_dir = root.join("state");
        std::fs::create_dir_all(&state_dir).expect("rtk state dir should create");
        let state_dir = state_dir
            .canonicalize()
            .expect("rtk state dir should resolve");

        let runtime = prepare_active_rtk(rtk.clone(), state_dir.join("history.db"))
            .expect("RTK runtime should prepare");
        let launcher = std::env::split_paths(&runtime.path)
            .next()
            .expect("PATH should start with the launcher directory")
            .join(rtk_binary_name());
        assert_eq!(launcher.canonicalize().ok(), Some(rtk.clone()));

        let output = Command::new(SANDBOX_EXEC_PATH)
            .arg("-p")
            .arg(read_only_seatbelt_policy_with_rtk(Some(&state_dir)))
            .arg("--")
            .arg("/bin/ln")
            .arg("-sfn")
            .arg("/usr/bin/true")
            .arg(&launcher)
            .output()
            .expect("sandbox-exec should start");
        if String::from_utf8_lossy(&output.stderr)
            .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!(
                "sandbox-exec is blocked by the outer test environment; launcher assertion skipped"
            );
            let _ = std::fs::remove_dir_all(root);
            return;
        }

        let replaced = output.status.success();
        let target = launcher.canonicalize().ok();
        let _ = std::fs::remove_dir_all(root);
        assert!(
            !replaced,
            "a sandboxed command replaced the launcher `{}`",
            launcher.display()
        );
        assert_eq!(target, Some(rtk));
    }

    #[cfg(unix)]
    fn platform_app_data_dir() -> PathBuf {
        let home = PathBuf::from(std::env::var_os("HOME").expect("HOME should be set"));
        if cfg!(target_os = "macos") {
            home.join("Library/Application Support/ai.halv.app")
        } else {
            home.join(".local/share/ai.halv.app")
        }
    }

    // Resolves the symbolic links of the deepest existing ancestor, then adds
    // the missing components. Seatbelt and resolve_write_path use this form.
    #[cfg(unix)]
    fn canonical_path(path: &Path) -> PathBuf {
        for ancestor in path.ancestors() {
            if let Ok(mut canonical) = ancestor.canonicalize() {
                let rest = path
                    .strip_prefix(ancestor)
                    .expect("an ancestor should be a prefix of the path");
                canonical.extend(rest.components());
                return canonical;
            }
        }
        panic!("`{}` should have an existing ancestor", path.display());
    }

    #[cfg(unix)]
    #[test]
    fn sandbox_write_policies_refuse_the_launcher_root() {
        let project = std::env::temp_dir().join(format!("halv-launcher-project-{}", new_uuid_v4()));
        std::fs::create_dir_all(&project).expect("project directory should create");
        let roots = WorkspaceRoots::for_cwd(&project);
        let app_data_dir = platform_app_data_dir();
        let state_dir = rtk_state_directory_for(
            &app_data_dir,
            &canonical_temp_directory(),
            current_user_id(),
        );
        let launcher = canonical_path(
            &launcher_root_for(&app_data_dir)
                .join("0123456789abcdef")
                .join(rtk_binary_name()),
        );
        // The agent CLIs that Halv installs. Processes outside the sandbox
        // run them too, so the sandbox must not write them.
        let managed_cli = canonical_path(
            &crate::agent_sessions::managed_root::managed_root_for(
                &app_data_dir,
                cfg!(target_os = "macos"),
            )
            .expect("managed CLI folder")
            .join("claude/2.1.332/claude"),
        );
        // The managed CLI folder of Halv 1.0.4. On macOS the move to the
        // folder above reads it at every startup.
        let legacy_cli = canonical_path(&app_data_dir.join("bin/claude/2.1.332/claude"));

        for protected in [&launcher, &managed_cli, &legacy_cli] {
            assert!(!protected.starts_with(&state_dir));
            // A resolve error is not a refusal, so the path must resolve.
            let resolved = roots.resolve_write_path(protected).unwrap_or_else(|error| {
                panic!("`{}` should resolve: {error}", protected.display())
            });
            assert!(
                !resolved.is_writable,
                "the workspace roots must not write `{}`",
                protected.display()
            );
        }

        for policy in [
            read_only_seatbelt_policy_with_rtk(Some(&state_dir)),
            workspace_write_seatbelt_policy_with_rtk(&roots, Some(&state_dir)).unwrap(),
        ] {
            let writable = policy
                .lines()
                .filter_map(|line| {
                    line.strip_prefix("(allow file-write* (subpath \"")
                        .or_else(|| line.strip_prefix("(allow file-write* (path \""))?
                        .strip_suffix("\"))")
                        .map(PathBuf::from)
                })
                .collect::<Vec<_>>();
            assert!(writable.contains(&state_dir));
            for protected in [&launcher, &managed_cli, &legacy_cli] {
                assert!(
                    writable.iter().all(|path| !protected.starts_with(path)),
                    "the Seatbelt policy must not write `{}`",
                    protected.display()
                );
            }
        }

        // bubblewrap binds the RTK state directory only when it exists.
        let bound_state_dir = std::env::temp_dir().join(format!("halv-rtk-bind-{}", new_uuid_v4()));
        std::fs::create_dir_all(&bound_state_dir).expect("rtk state dir should create");
        for mode in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
            let args = bwrap::bubblewrap_args(mode, &roots, &[], Some(&bound_state_dir)).unwrap();
            let writable = args
                .windows(3)
                .filter(|window| window[0] == "--bind")
                .map(|window| PathBuf::from(&window[2]))
                .collect::<Vec<_>>();
            assert!(writable.contains(&bound_state_dir));
            for protected in [&launcher, &managed_cli, &legacy_cli] {
                assert!(
                    writable.iter().all(|path| !protected.starts_with(path)),
                    "bubblewrap must not write `{}`",
                    protected.display()
                );
            }
        }
        let _ = std::fs::remove_dir_all(bound_state_dir);
        let _ = std::fs::remove_dir_all(project);
    }

    #[cfg(unix)]
    #[test]
    fn launcher_directories_are_private_and_the_launcher_is_repaired() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = std::env::temp_dir().join(format!("halv-launcher-repair-{}", new_uuid_v4()));
        let rtk = write_fake_rtk(&root.join("bundle/rtk-pinned"), "#!/bin/sh\nexit 0\n")
            .canonicalize()
            .expect("fake rtk should resolve");
        let launcher_root = root.join("launchers");
        let name = std::ffi::OsStr::new(rtk_binary_name());

        let launcher_dir = prepare_named_binary_launcher(&rtk, name, &launcher_root)
            .expect("launcher should prepare");
        assert_eq!(launcher_dir.parent(), Some(launcher_root.as_path()));
        for directory in [&launcher_root, &launcher_dir] {
            let mode = std::fs::metadata(directory)
                .expect("launcher directory should have metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700, "`{}`", directory.display());
        }
        let launcher = launcher_dir.join(name);
        assert_eq!(std::fs::read_link(&launcher).ok(), Some(rtk.clone()));

        // A launcher that links to another binary links to the binary again.
        let other = write_fake_rtk(&root.join("other/rtk"), "#!/bin/sh\nexit 1\n");
        std::fs::remove_file(&launcher).expect("launcher should remove");
        symlink(&other, &launcher).expect("replacement should link");
        assert_eq!(
            prepare_named_binary_launcher(&rtk, name, &launcher_root),
            Some(launcher_dir.clone())
        );
        assert_eq!(std::fs::read_link(&launcher).ok(), Some(rtk.clone()));

        // A launcher must link directly to the binary. A second link in the
        // chain can change later.
        let relay = root.join("relay");
        symlink(&rtk, &relay).expect("relay should link");
        std::fs::remove_file(&launcher).expect("launcher should remove");
        symlink(&relay, &launcher).expect("relay launcher should link");
        assert_eq!(
            prepare_named_binary_launcher(&rtk, name, &launcher_root),
            Some(launcher_dir.clone())
        );
        assert_eq!(std::fs::read_link(&launcher).ok(), Some(rtk.clone()));

        // A launcher directory that is a symbolic link is refused.
        let elsewhere = root.join("elsewhere");
        std::fs::create_dir_all(&elsewhere).expect("other directory should create");
        std::fs::remove_dir_all(&launcher_dir).expect("launcher directory should remove");
        symlink(&elsewhere, &launcher_dir).expect("launcher directory should link");
        assert_eq!(
            prepare_named_binary_launcher(&rtk, name, &launcher_root),
            None
        );
        assert!(std::fs::read_dir(&elsewhere)
            .expect("other directory should read")
            .next()
            .is_none());

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn bubblewrap_read_only_args_are_read_only_with_tmpfs_scratch() {
        let roots = WorkspaceRoots::new(vec![PathBuf::from("/workspace")]);
        let args = bwrap::bubblewrap_args(
            SandboxMode::ReadOnly,
            &roots,
            &[PathBuf::from("/workspace/.git")],
            None,
        )
        .unwrap();

        assert_eq!(
            args,
            strings(&[
                "--ro-bind",
                "/",
                "/",
                "--tmpfs",
                "/tmp",
                "--tmpfs",
                "/var/tmp",
                "--tmpfs",
                "/run",
                "--dev",
                "/dev",
                "--proc",
                "/proc",
                "--unshare-net",
                "--unshare-ipc",
                "--die-with-parent",
                "--new-session",
                "--unshare-pid",
            ])
        );
        assert!(!args.iter().any(|arg| arg == "--bind"));
        assert!(args.iter().any(|arg| arg == "--unshare-net"));
        assert!(args.iter().any(|arg| arg == "--unshare-ipc"));
        assert!(args.iter().any(|arg| arg == "--new-session"));
    }

    // Bubblewrap runs only on Linux. On Windows "/workspace" is not an
    // absolute path, so WorkspaceRoots puts it below the current drive.
    #[cfg(unix)]
    #[test]
    fn bubblewrap_workspace_write_keeps_host_scratch_roots_private() {
        let roots = WorkspaceRoots::new(vec![
            PathBuf::from("/workspace"),
            PathBuf::from("/tmp"),
            PathBuf::from("/var/tmp"),
        ]);
        let args = bwrap::bubblewrap_args(SandboxMode::WorkspaceWrite, &roots, &[], None).unwrap();

        assert!(arg_triplet_index(&args, "--bind", "/workspace", "/workspace").is_some());
        for scratch in roots
            .roots()
            .iter()
            .filter(|root| bwrap::is_private_scratch_root(root))
        {
            let scratch = scratch.to_string_lossy();
            assert!(
                arg_triplet_index(&args, "--bind", &scratch, &scratch).is_none(),
                "host scratch root must not be rebound: {scratch}"
            );
        }
    }

    #[test]
    fn bubblewrap_shares_only_the_explicit_rtk_state_directory() {
        let state_dir = std::env::temp_dir().join(format!("halv-rtk-bind-{}", new_uuid_v4()));
        std::fs::create_dir_all(&state_dir).expect("rtk state dir should create");
        let roots = WorkspaceRoots::new(vec![PathBuf::from("/workspace")]);
        let args =
            bwrap::bubblewrap_args(SandboxMode::ReadOnly, &roots, &[], Some(&state_dir)).unwrap();
        let state = state_dir.to_string_lossy();
        assert!(arg_triplet_index(&args, "--bind", &state, &state).is_some());
        assert!(arg_triplet_index(&args, "--bind", "/tmp", "/tmp").is_none());
        let _ = std::fs::remove_dir_all(state_dir);
    }

    /// Whether the arguments end with the covers of `run` and `old`. A host
    /// that mounts the disk twice has one more cover for each other path.
    #[cfg(unix)]
    fn ends_with_covers(args: &[String], run: &Path, old: &Path) -> bool {
        let same_name =
            |path: &str, expected: &Path| Path::new(path).file_name() == expected.file_name();
        let (run_text, old_text) = (run.to_string_lossy(), old.to_string_lossy());
        let Some(start) = args
            .windows(2)
            .position(|pair| pair[0] == "--tmpfs" && pair[1] == run_text)
        else {
            return false;
        };
        let mut rest = &args[start..];
        let mut old_is_covered = false;
        while !rest.is_empty() {
            rest = match rest {
                [option, path, rest @ ..] if option == "--tmpfs" && same_name(path, run) => rest,
                [option, null, path, rest @ ..]
                    if option == "--ro-bind" && null == "/dev/null" && same_name(path, old) =>
                {
                    old_is_covered |= *path == old_text;
                    rest
                }
                _ => return false,
            };
        }
        old_is_covered
    }

    #[cfg(unix)]
    #[test]
    fn the_sandbox_launcher_hides_the_app_sockets_after_every_other_mount() {
        let app_data = crate::test_env::app_data_directory();
        let home = crate::test_env::home_directory();
        let old = crate::app_sockets::old_supervisor(&app_data, false);
        let _old = crate::test_env::bind_socket(&old);
        let run = app_data.join("run");
        let roots = WorkspaceRoots::new(vec![home.clone(), run.clone()]);
        for mode in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
            for directory in [None, Some(home.as_path())] {
                let launcher = bwrap::launcher(mode, &roots, &[], Some(&home), directory).unwrap();
                let args = launcher
                    .get_args()
                    .map(|arg| arg.to_string_lossy().into_owned())
                    .collect::<Vec<_>>();
                assert!(
                    ends_with_covers(&args, &run, &old),
                    "{mode:?} {directory:?} {args:?}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn there_is_no_sandbox_launcher_when_the_app_sockets_cannot_be_hidden() {
        let app_data = crate::test_env::app_data_directory();
        std::fs::write(app_data.join("run"), "not a folder").unwrap();
        let roots = WorkspaceRoots::new(Vec::new());
        let error = bwrap::launcher(SandboxMode::ReadOnly, &roots, &[], None, None).unwrap_err();
        assert!(error.contains("command not run"), "{error}");
    }

    #[test]
    fn bubblewrap_environment_hides_host_socket_discovery() {
        let mut command = Command::new("true");
        for key in [
            "DBUS_SESSION_BUS_ADDRESS",
            "DOCKER_HOST",
            "SSH_AUTH_SOCK",
            "XDG_RUNTIME_DIR",
        ] {
            command.env(key, "host-secret-socket");
        }

        bwrap::harden_command_environment(&mut command);

        let environment = command
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().to_string(),
                    value.map(|value| value.to_string_lossy().to_string()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(environment.get("TMPDIR"), Some(&Some("/tmp".to_string())));
        for key in [
            "DBUS_SESSION_BUS_ADDRESS",
            "DOCKER_HOST",
            "SSH_AUTH_SOCK",
            "XDG_RUNTIME_DIR",
        ] {
            assert_eq!(environment.get(key), Some(&None));
        }
    }

    #[cfg(unix)]
    #[test]
    fn rtk_resolution_prefers_override_then_bundle_then_headroom_then_path() {
        let root = std::env::temp_dir().join(format!("halv-rtk-resolve-{}", new_uuid_v4()));
        let explicit = write_fake_rtk(&root.join("explicit/rtk"), "#!/bin/sh\nexit 0\n");
        let bundled = write_fake_rtk(&root.join("app/rtk"), "#!/bin/sh\nexit 0\n");
        let managed = write_fake_rtk(&root.join("headroom/bin/rtk"), "#!/bin/sh\nexit 0\n");
        let on_path = write_fake_rtk(&root.join("path/rtk"), "#!/bin/sh\nexit 0\n");
        let current_exe = root.join("app/Halv");
        let path = std::env::join_paths([on_path.parent().unwrap()]).unwrap();

        let resolved = locate_rtk_binary_with_env(
            Some(explicit.clone().into_os_string()),
            Some(current_exe.clone()),
            None,
            Some(root.join("headroom").into_os_string()),
            None,
            Some(path.clone()),
        );
        assert_eq!(resolved, Some(explicit.canonicalize().unwrap()));

        let resolved = locate_rtk_binary_with_env(
            None,
            Some(current_exe),
            None,
            Some(root.join("headroom").into_os_string()),
            None,
            Some(path.clone()),
        );
        assert_eq!(resolved, Some(bundled.canonicalize().unwrap()));

        std::fs::remove_file(&bundled).unwrap();
        let resolved = locate_rtk_binary_with_env(
            None,
            Some(root.join("app/Halv")),
            None,
            Some(root.join("headroom").into_os_string()),
            None,
            Some(path.clone()),
        );
        assert_eq!(resolved, Some(managed.canonicalize().unwrap()));

        std::fs::remove_file(&managed).unwrap();
        let resolved = locate_rtk_binary_with_env(
            None,
            Some(root.join("app/Halv")),
            None,
            Some(root.join("headroom").into_os_string()),
            None,
            Some(path),
        );
        assert_eq!(resolved, Some(on_path.canonicalize().unwrap()));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn path_assignments_are_kept_off_the_rtk_rewrite_path() {
        for command in [
            "PATH=/usr/bin git status",
            "env PATH='/custom bin' git status",
            "git status && PATH=/bin cargo test",
        ] {
            assert!(command_assigns_path(command), "must detect: {command}");
        }
        for command in [
            "printf 'PATH=/usr/bin git status'",
            "echo \"PATH=/bin\"",
            "git status",
        ] {
            assert!(!command_assigns_path(command), "must ignore: {command}");
        }
    }

    // Bubblewrap runs only on Linux. On Windows "/workspace" is not an
    // absolute path, so WorkspaceRoots puts it below the current drive.
    #[cfg(unix)]
    #[test]
    fn bubblewrap_workspace_write_rebinds_protected_paths_after_rw_roots() {
        let roots = WorkspaceRoots::new(vec![
            PathBuf::from("/workspace"),
            PathBuf::from("/workspace-extra"),
        ]);
        let protected_paths = vec![
            PathBuf::from("/workspace/.git"),
            PathBuf::from("/workspace/.codex"),
            PathBuf::from("/workspace-extra/.agents"),
            PathBuf::from("/outside/.git"),
        ];
        let args =
            bwrap::bubblewrap_args(SandboxMode::WorkspaceWrite, &roots, &protected_paths, None)
                .unwrap();

        let workspace_bind = arg_triplet_index(&args, "--bind", "/workspace", "/workspace")
            .expect("workspace root should be bound read-write");
        let extra_bind = arg_triplet_index(&args, "--bind", "/workspace-extra", "/workspace-extra")
            .expect("second workspace root should be bound read-write");
        let git_ro = arg_triplet_index(&args, "--ro-bind", "/workspace/.git", "/workspace/.git")
            .expect(".git should be re-bound read-only");
        let codex_ro =
            arg_triplet_index(&args, "--ro-bind", "/workspace/.codex", "/workspace/.codex")
                .expect(".codex should be re-bound read-only");
        let agents_ro = arg_triplet_index(
            &args,
            "--ro-bind",
            "/workspace-extra/.agents",
            "/workspace-extra/.agents",
        )
        .expect(".agents should be re-bound read-only");

        assert!(workspace_bind < git_ro);
        assert!(workspace_bind < codex_ro);
        assert!(extra_bind < agents_ro);
        assert!(workspace_bind < extra_bind);
        assert!(extra_bind < git_ro);
        assert!(arg_triplet_index(&args, "--ro-bind", "/outside/.git", "/outside/.git").is_none());
    }

    #[test]
    fn bubblewrap_unshares_network_except_for_danger_full_access() {
        let roots = WorkspaceRoots::new(vec![PathBuf::from("/workspace")]);
        let protected_paths = [PathBuf::from("/workspace/.git")];

        for policy in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
            let args = bwrap::bubblewrap_args(policy, &roots, &protected_paths, None).unwrap();
            assert!(
                args.iter().any(|arg| arg == "--unshare-net"),
                "{policy:?} should unshare network"
            );
        }

        let danger_args = bwrap::bubblewrap_args(
            SandboxMode::DangerFullAccess,
            &roots,
            &protected_paths,
            None,
        )
        .unwrap();
        assert!(!danger_args.iter().any(|arg| arg == "--unshare-net"));
        assert!(danger_args.is_empty());
    }

    #[test]
    fn linux_missing_bwrap_reports_structured_sandbox_unavailable_without_path_lookup() {
        let platform = sandbox_platform_for("linux", || true, || false);
        let message = match platform {
            SandboxPlatform::Unavailable(message) => message,
            other => panic!("missing bwrap should be unavailable, got {other:?}"),
        };
        assert!(message.contains("Linux bubblewrap sandbox is unavailable"));
        assert!(message.contains("install bubblewrap with your distro's package manager"));

        let result = platform_unavailable_result("echo hi", message);
        assert_eq!(result.exit_code, 1);
        assert_eq!(result.wall_time, Duration::ZERO);
        assert!(result
            .captured_output
            .contains("Command was not run:\necho hi"));
        assert!(result
            .model_output
            .starts_with("Exit code: 1\nWall time: 0.000 seconds"));
    }

    #[test]
    fn approval_cache_keys_command_cwd_sandbox_and_additional_permissions() {
        let cache = ApprovalCache::default();
        let approved = ApprovalKey::new(
            "git status",
            "/repo",
            SandboxPermissions::RequireEscalated,
            false,
            DEFAULT_TIMEOUT_MS,
            vec!["network".to_string(), "write:/repo".to_string()],
        );
        cache.approve_for_session(approved.clone());

        assert!(cache.contains(&ApprovalKey::new(
            "git status",
            "/repo",
            SandboxPermissions::RequireEscalated,
            false,
            DEFAULT_TIMEOUT_MS,
            vec!["write:/repo".to_string(), "network".to_string()],
        )));
        assert!(!cache.contains(&ApprovalKey::new(
            "git status",
            "/other",
            SandboxPermissions::RequireEscalated,
            false,
            DEFAULT_TIMEOUT_MS,
            vec!["network".to_string(), "write:/repo".to_string()],
        )));
        assert!(!cache.contains(&ApprovalKey::new(
            "git status",
            "/repo",
            SandboxPermissions::UseDefault,
            false,
            DEFAULT_TIMEOUT_MS,
            vec!["network".to_string(), "write:/repo".to_string()],
        )));
        assert!(!cache.contains(&ApprovalKey::new(
            "git status",
            "/repo",
            SandboxPermissions::RequireEscalated,
            false,
            DEFAULT_TIMEOUT_MS,
            vec!["write:/other".to_string()],
        )));
        assert!(!cache.contains(&ApprovalKey::new(
            "git status",
            "/repo",
            SandboxPermissions::RequireEscalated,
            true,
            DEFAULT_TIMEOUT_MS,
            vec!["network".to_string(), "write:/repo".to_string()],
        )));
        assert!(!cache.contains(&ApprovalKey::new(
            "git status",
            "/repo",
            SandboxPermissions::RequireEscalated,
            false,
            DEFAULT_TIMEOUT_MS + 1,
            vec!["network".to_string(), "write:/repo".to_string()],
        )));
        assert!(!cache.contains(&ApprovalKey::new(
            "git  status",
            "/repo",
            SandboxPermissions::RequireEscalated,
            false,
            DEFAULT_TIMEOUT_MS,
            vec!["network".to_string(), "write:/repo".to_string()],
        )));
    }

    #[test]
    fn approval_cache_preserves_shell_whitespace_exactly() {
        let cache = ApprovalCache::default();
        let approved = ApprovalKey::new(
            "rm \"safe file\"",
            "/repo",
            SandboxPermissions::UseDefault,
            false,
            DEFAULT_TIMEOUT_MS,
            Vec::new(),
        );
        cache.approve_for_session(approved.clone());

        assert!(cache.contains(&approved));
        assert!(!cache.contains(&ApprovalKey::new(
            "rm \"safe  file\"",
            "/repo",
            SandboxPermissions::UseDefault,
            false,
            DEFAULT_TIMEOUT_MS,
            Vec::new(),
        )));
    }

    #[test]
    fn shell_approval_cache_is_scoped_to_conversation_and_project() {
        let cache = ApprovalCache::default();
        let approved = ApprovalKey::new_scoped(
            "conversation-a",
            "/projects/a",
            "cargo test",
            "/projects/a",
            SandboxPermissions::UseDefault,
            false,
            DEFAULT_TIMEOUT_MS,
            Vec::new(),
        );
        let other_conversation = ApprovalKey::new_scoped(
            "conversation-b",
            "/projects/a",
            "cargo test",
            "/projects/a",
            SandboxPermissions::UseDefault,
            false,
            DEFAULT_TIMEOUT_MS,
            Vec::new(),
        );
        let other_project = ApprovalKey::new_scoped(
            "conversation-a",
            "/projects/b",
            "cargo test",
            "/projects/a",
            SandboxPermissions::UseDefault,
            false,
            DEFAULT_TIMEOUT_MS,
            Vec::new(),
        );

        cache.approve_for_session(approved.clone());
        assert!(cache.contains(&approved));
        assert!(!cache.contains(&other_conversation));
        assert!(!cache.contains(&other_project));
    }

    #[cfg(unix)]
    #[test]
    fn shell_workdir_is_project_relative_and_bound_to_resolved_identity() {
        let base = std::env::temp_dir().join(format!("halv-shell-cwd-{}", new_uuid_v4()));
        let project = base.join("project");
        let first_target = project.join("first");
        let second_target = project.join("second");
        let spaced_target = project.join(" spaced ");
        let link = project.join("linked");
        std::fs::create_dir_all(&first_target).expect("first workdir should create");
        std::fs::create_dir_all(&second_target).expect("second workdir should create");
        std::fs::create_dir_all(&spaced_target).expect("spaced workdir should create");
        std::os::unix::fs::symlink(&first_target, &link).expect("workdir symlink should create");
        let mut request = ShellCommandRequest {
            command: "pwd".to_string(),
            workdir: Some("linked".to_string()),
            timeout_ms: None,
            login: None,
            sandbox_permissions: SandboxPermissions::UseDefault,
            justification: None,
            prefix_rule: None,
            additional_permissions: None,
        };

        let first = resolve_shell_cwd(&request, &project.to_string_lossy())
            .expect("relative workdir should resolve under the project");
        assert_eq!(PathBuf::from(&first), first_target.canonicalize().unwrap());

        std::fs::remove_file(&link).expect("old workdir symlink should remove");
        std::os::unix::fs::symlink(&second_target, &link)
            .expect("replacement workdir symlink should create");
        let second = resolve_shell_cwd(&request, &project.to_string_lossy())
            .expect("retargeted workdir should resolve");
        assert_ne!(first, second);

        request.workdir = Some(first.clone());
        assert_eq!(
            resolve_shell_cwd(&request, &project.to_string_lossy())
                .expect("resolved workdir should stay stable"),
            first
        );

        request.workdir = Some(" spaced ".to_string());
        assert_eq!(
            PathBuf::from(
                resolve_shell_cwd(&request, &project.to_string_lossy())
                    .expect("workdir whitespace should be preserved")
            ),
            spaced_target.canonicalize().unwrap()
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn patch_approval_cache_is_scoped_to_conversation_and_resolved_project_path() {
        let base =
            std::env::temp_dir().join(format!("halv-patch-approval-scope-{}", new_uuid_v4()));
        let project_a = base.join("a/repo");
        let project_b = base.join("b/repo");
        std::fs::create_dir_all(&project_a).expect("project A should create");
        std::fs::create_dir_all(&project_b).expect("project B should create");
        let roots_a = WorkspaceRoots::for_cwd(&project_a);
        let roots_b = WorkspaceRoots::for_cwd(&project_b);
        let key_a =
            patch_approval_key_for("conversation-a", &project_a, &roots_a, "../outside.txt")
                .expect("project A approval key should resolve");
        let other_project =
            patch_approval_key_for("conversation-a", &project_b, &roots_b, "../outside.txt")
                .expect("project B approval key should resolve");
        let other_conversation =
            patch_approval_key_for("conversation-b", &project_a, &roots_a, "../outside.txt")
                .expect("other conversation approval key should resolve");

        let cache = ApprovalCache::default();
        cache.approve_patch_paths([key_a.clone()]);
        assert!(cache.contains_patch_path(&key_a));
        assert!(!cache.contains_patch_path(&other_project));
        assert!(!cache.contains_patch_path(&other_conversation));

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn shell_apply_patch_invocation_is_intercepted() {
        let command = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: hi.txt\n+hi\n*** End Patch\nPATCH\n";
        let patch = extract_apply_patch_from_shell_command(command)
            .expect("apply_patch command should intercept")
            .expect("patch should parse from heredoc");
        assert!(patch.starts_with("*** Begin Patch"));
        assert!(patch.contains("*** Add File: hi.txt"));
        assert!(extract_apply_patch_from_shell_command("apply_patcher nope").is_none());
    }

    #[test]
    fn approval_policy_labels_parse_and_serialize_consistently() {
        for label in ["on-failure", "on_failure"] {
            assert_eq!(
                ApprovalPolicy::from_storage(Some(label), None),
                ApprovalPolicy::OnFailure
            );
        }
        assert_eq!(
            serde_json::from_str::<ApprovalPolicy>("\"on-failure\"").unwrap(),
            ApprovalPolicy::OnFailure
        );
        let serialized = serde_json::to_string(&ApprovalPolicy::OnFailure).unwrap();
        assert_eq!(serialized, "\"on_failure\"");
        assert_eq!(
            serde_json::from_str::<ApprovalPolicy>(&serialized).unwrap(),
            ApprovalPolicy::OnFailure
        );

        assert_eq!(
            ApprovalPolicy::from_storage(Some("skip_all"), None),
            ApprovalPolicy::SkipAll
        );
        assert_eq!(
            ApprovalPolicy::from_storage(None, None),
            ApprovalPolicy::Ask
        );
        assert_eq!(
            ApprovalPolicy::from_storage(Some("unexpected"), Some("unknown")),
            ApprovalPolicy::Ask
        );
    }

    #[test]
    fn patch_safety_decision_table_respects_roots_policy_and_protected_paths() {
        let root = std::env::temp_dir().join(format!("halv-safety-{}", new_uuid_v4()));
        std::fs::create_dir_all(root.join(".git")).expect("test dirs should create");
        let roots = WorkspaceRoots::new(vec![root.clone()]);

        let safe = apply_patch::parse_patch(
            "*** Begin Patch\n*** Add File: safe.txt\n+ok\n*** End Patch\n",
        )
        .unwrap();
        let safe_decision = assess_patch_safety(&safe, &root, &roots, ApprovalPolicy::OnRequest);
        assert_eq!(safe_decision, PatchSafety::AutoApproved);
        assert_eq!(
            assess_patch_safety(&safe, &root, &roots, ApprovalPolicy::Ask),
            PatchSafety::RequiresApproval(Vec::new())
        );

        let outside_path = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/Users"))
            .join(format!("halv-outside-{}.txt", new_uuid_v4()))
            .to_string_lossy()
            .to_string();
        let outside = apply_patch::parse_patch(&format!(
            "*** Begin Patch\n*** Add File: {outside_path}\n+outside\n*** End Patch\n"
        ))
        .unwrap();
        assert_eq!(
            assess_patch_safety(&outside, &root, &roots, ApprovalPolicy::Ask),
            PatchSafety::RequiresApproval(vec![outside_path.clone()])
        );
        assert!(matches!(
            assess_patch_safety(&outside, &root, &roots, ApprovalPolicy::Never),
            PatchSafety::Denied(_)
        ));
        assert_eq!(
            assess_patch_safety(&outside, &root, &roots, ApprovalPolicy::SkipAll),
            PatchSafety::AutoApproved
        );

        let protected = apply_patch::parse_patch(
            "*** Begin Patch\n*** Add File: .git/config\n+nope\n*** End Patch\n",
        )
        .unwrap();
        assert!(matches!(
            assess_patch_safety(&protected, &root, &roots, ApprovalPolicy::OnRequest),
            PatchSafety::Denied(reason) if reason.contains("protected")
        ));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn project_read_path_rejects_parent_escape() {
        let base = std::env::temp_dir().join(format!("halv-project-read-{}", new_uuid_v4()));
        let root = base.join("project");
        let outside = base.join("outside.png");
        std::fs::create_dir_all(&root).expect("project root should create");
        std::fs::write(&outside, b"outside").expect("outside file should create");

        let error = resolve_project_read_path(&root, "../outside.png")
            .expect_err("parent traversal should be rejected");
        assert!(error.contains("outside the project root"));

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn project_read_path_rejects_symlink_escape() {
        let base = std::env::temp_dir().join(format!("halv-project-read-link-{}", new_uuid_v4()));
        let root = base.join("project");
        let outside = base.join("outside.png");
        std::fs::create_dir_all(&root).expect("project root should create");
        std::fs::write(&outside, b"outside").expect("outside file should create");
        std::os::unix::fs::symlink(&outside, root.join("linked.png"))
            .expect("symlink should create");

        let error = resolve_project_read_path(&root, "linked.png")
            .expect_err("symlink escape should be rejected");
        assert!(error.contains("outside the project root"));
        assert!(error.contains("symbolic link"));

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_to_outside_workspace_is_rejected() {
        let root = std::env::temp_dir().join(format!("halv-symlink-root-{}", new_uuid_v4()));
        let outside = std::env::temp_dir().join(format!("halv-symlink-outside-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("workspace should create");
        std::fs::create_dir_all(&outside).expect("outside dir should create");
        std::os::unix::fs::symlink(&outside, root.join("link")).expect("symlink should create");
        let outside_file = outside.join("escaped.txt");
        let roots = WorkspaceRoots::new(vec![root.clone()]);
        let parsed = apply_patch::parse_patch(
            "*** Begin Patch\n*** Add File: link/escaped.txt\n+escape\n*** End Patch\n",
        )
        .unwrap();

        let decision = assess_patch_safety(&parsed, &root, &roots, ApprovalPolicy::OnRequest);
        let apply_result = apply_parsed_patch_in_process(&root, &parsed, &roots);
        let rejected = matches!(decision, PatchSafety::Denied(_)) && apply_result.is_err();
        println!(
            "SECURITY_PROOF symlink_escape_outside rejected={} outside_file_exists={}",
            rejected,
            outside_file.exists()
        );

        assert!(matches!(
            decision,
            PatchSafety::Denied(reason) if reason.contains("symbolic link")
        ));
        assert!(apply_result
            .unwrap_err()
            .contains("symbolic link path component"));
        assert!(!outside_file.exists());
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_to_git_directory_is_rejected() {
        let root = std::env::temp_dir().join(format!("halv-symlink-git-{}", new_uuid_v4()));
        std::fs::create_dir_all(root.join(".git/hooks")).expect("git dirs should create");
        std::os::unix::fs::symlink(root.join(".git"), root.join("g"))
            .expect("symlink should create");
        let hook = root.join(".git/hooks/pre-commit");
        let roots = WorkspaceRoots::for_cwd(&root);
        let parsed = apply_patch::parse_patch(
            "*** Begin Patch\n*** Add File: g/hooks/pre-commit\n+escape\n*** End Patch\n",
        )
        .unwrap();

        let decision = assess_patch_safety(&parsed, &root, &roots, ApprovalPolicy::OnRequest);
        let apply_result = apply_parsed_patch_in_process(&root, &parsed, &roots);
        let rejected = matches!(decision, PatchSafety::Denied(_)) && apply_result.is_err();
        println!(
            "SECURITY_PROOF symlink_escape_git rejected={} git_hook_exists={}",
            rejected,
            hook.exists()
        );

        assert!(matches!(
            decision,
            PatchSafety::Denied(reason) if reason.contains("symbolic link")
        ));
        assert!(apply_result
            .unwrap_err()
            .contains("symbolic link path component"));
        assert!(!hook.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn workspace_roots_reject_directory_replaced_by_symlink() {
        let base = std::env::temp_dir().join(format!("halv-root-swap-{}", new_uuid_v4()));
        let root = base.join("project");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).expect("project root should create");
        std::fs::create_dir_all(&outside).expect("outside root should create");
        let registered = root.canonicalize().expect("project should canonicalize");
        let roots = WorkspaceRoots::new(vec![registered.clone()]);

        std::fs::remove_dir(&root).expect("project root should remove");
        std::os::unix::fs::symlink(&outside, &root).expect("replacement symlink should create");

        assert!(roots.validate_roots().is_err());
        assert!(roots
            .resolve_write_path(&outside.join("escape.txt"))
            .is_err());
        let reconstructed = WorkspaceRoots::new(vec![registered]);
        assert!(!reconstructed
            .roots()
            .iter()
            .any(|candidate| candidate == &outside));

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn approved_out_of_root_patch_uses_explicit_real_roots_and_rejects_symlink_escape() {
        let root = std::env::temp_dir().join(format!("halv-approved-root-{}", new_uuid_v4()));
        let outside = std::env::temp_dir().join(format!("halv-approved-outside-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("workspace should create");
        std::fs::create_dir_all(&outside).expect("outside dir should create");
        let approved_path = outside
            .canonicalize()
            .expect("outside dir should canonicalize")
            .join("approved.txt");
        let approved_display = approved_path.to_string_lossy().to_string();
        let roots = WorkspaceRoots::new(vec![root.clone()]);
        let parsed = apply_patch::parse_patch(&format!(
            "*** Begin Patch\n*** Add File: {approved_display}\n+approved\n*** End Patch\n"
        ))
        .unwrap();

        assert_eq!(
            assess_patch_safety(&parsed, &root, &roots, ApprovalPolicy::Ask),
            PatchSafety::RequiresApproval(vec![approved_display.clone()])
        );
        let approved_roots = roots
            .approved_patch_roots(&root, std::slice::from_ref(&approved_display))
            .expect("approved path should expand roots");
        apply_parsed_patch_in_process(&root, &parsed, &approved_roots)
            .expect("approved explicit path should write");
        assert_eq!(
            std::fs::read_to_string(&approved_path).unwrap(),
            "approved\n"
        );

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).expect("symlink should create");
            let escape = outside.join("escape.txt");
            let escape_patch = apply_patch::parse_patch(
                "*** Begin Patch\n*** Add File: link/escape.txt\n+escape\n*** End Patch\n",
            )
            .unwrap();
            assert!(apply_parsed_patch_in_process(&root, &escape_patch, &approved_roots).is_err());
            assert!(!escape.exists());
        }

        // The CI runner has the current directory on D: and the temp
        // directory on C:. The write must stay on the drive of the approved
        // path, and no folder may appear on the drive of the process.
        #[cfg(windows)]
        {
            let process_drive = windows_test_paths::drive_letter(
                &std::env::current_dir().unwrap().canonicalize().unwrap(),
            );
            let approved_drive = windows_test_paths::drive_letter(&approved_path);
            if process_drive != approved_drive {
                let other_drive_outside = windows_test_paths::on_drive(
                    &outside.canonicalize().unwrap(),
                    process_drive.unwrap(),
                );
                println!(
                    "DRIVE_PROOF approved={} other_drive={} exists={}",
                    approved_path.display(),
                    other_drive_outside.display(),
                    other_drive_outside.exists()
                );
                assert!(!other_drive_outside.exists());
            } else {
                println!("DRIVE_PROOF skipped: the process and the temp directory share one drive");
            }
        }

        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn skip_all_patch_roots_allow_protected_paths() {
        let root = std::env::temp_dir().join(format!("halv-skip-all-root-{}", new_uuid_v4()));
        std::fs::create_dir_all(root.join(".git")).expect("git dir should create");
        let roots = WorkspaceRoots::for_cwd(&root);
        let parsed = apply_patch::parse_patch(
            "*** Begin Patch\n*** Add File: .git/config\n+skip-all\n*** End Patch\n",
        )
        .unwrap();

        assert_eq!(
            assess_patch_safety(&parsed, &root, &roots, ApprovalPolicy::SkipAll),
            PatchSafety::AutoApproved
        );
        let touched_paths = apply_patch_touched_paths(&parsed);
        let approved_roots = roots
            .with_danger_full_access()
            .approved_patch_roots(&root, &touched_paths)
            .expect("skip_all roots should accept protected paths");
        apply_parsed_patch_in_process(&root, &parsed, &approved_roots)
            .expect("skip_all protected patch should apply");
        assert_eq!(
            std::fs::read_to_string(root.join(".git/config")).unwrap(),
            "skip-all\n"
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn restore_refuses_snapshot_path_that_resolves_outside_workspace() {
        let root = std::env::temp_dir().join(format!("halv-restore-root-{}", new_uuid_v4()));
        let outside = std::env::temp_dir().join(format!("halv-restore-outside-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("workspace should create");
        std::fs::create_dir_all(&outside).expect("outside dir should create");
        std::os::unix::fs::symlink(&outside, root.join("link")).expect("symlink should create");
        let outside_file = outside.join("escaped.txt");
        std::fs::write(&outside_file, "original\n").expect("outside file should write");
        let snapshot = FileSnapshot {
            display_path: "link/escaped.txt".to_string(),
            absolute_path: root.join("link/escaped.txt"),
            before: Some(b"restored\n".to_vec()),
            after_exists: None,
            after_sha256: None,
        };

        let error = restore_patch_snapshots(&root, &[snapshot]).unwrap_err();

        assert!(error.contains("symbolic link path component"));
        assert_eq!(std::fs::read_to_string(outside_file).unwrap(), "original\n");
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn restore_refuses_stale_files_before_changing_any_path() {
        let root = std::env::temp_dir().join(format!("halv-stale-revert-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("workspace should create");
        let root = root.canonicalize().expect("workspace should canonicalize");
        let first_path = root.join("first.txt");
        let second_path = root.join("second.txt");
        std::fs::write(&first_path, "turn-first\n").expect("first postimage should write");
        std::fs::write(&second_path, "user-second\n").expect("user edit should write");

        let mut first = FileSnapshot {
            display_path: "first.txt".to_string(),
            absolute_path: first_path.clone(),
            before: Some(b"before-first\n".to_vec()),
            after_exists: None,
            after_sha256: None,
        };
        first.capture_postimage(Some(b"turn-first\n"));
        let mut second = FileSnapshot {
            display_path: "second.txt".to_string(),
            absolute_path: second_path.clone(),
            before: Some(b"before-second\n".to_vec()),
            after_exists: None,
            after_sha256: None,
        };
        second.capture_postimage(Some(b"turn-second\n"));

        let error = restore_patch_snapshots(&root, &[first, second]).unwrap_err();

        assert!(error.contains("changed after the turn"), "{error}");
        assert_eq!(std::fs::read_to_string(first_path).unwrap(), "turn-first\n");
        assert_eq!(
            std::fs::read_to_string(second_path).unwrap(),
            "user-second\n"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn restore_preserves_a_created_file_edited_after_the_turn() {
        let root = std::env::temp_dir().join(format!("halv-stale-created-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("workspace should create");
        let root = root.canonicalize().expect("workspace should canonicalize");
        let path = root.join("created.txt");
        std::fs::write(&path, "user edit\n").expect("user edit should write");
        let mut snapshot = FileSnapshot {
            display_path: "created.txt".to_string(),
            absolute_path: path.clone(),
            before: None,
            after_exists: None,
            after_sha256: None,
        };
        snapshot.capture_postimage(Some(b"turn content\n"));

        let error = restore_patch_snapshots(&root, &[snapshot]).unwrap_err();

        assert!(error.contains("changed after the turn"), "{error}");
        assert_eq!(std::fs::read_to_string(path).unwrap(), "user edit\n");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn auto_branch_slug_and_clean_dirty_gating() {
        let repo = std::env::temp_dir().join(format!("halv-git-{}", new_uuid_v4()));
        std::fs::create_dir_all(&repo).expect("repo dir should create");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "Halv Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").expect("readme should write");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "initial"]);

        match prepare_first_write(&repo, "Stage C write tools!") {
            FirstWriteAction::Proceed(status) => {
                assert_eq!(
                    status.auto_created_branch.as_deref(),
                    Some("halv/stage-c-write-tools")
                );
                assert_eq!(
                    git_output(&repo, ["branch", "--show-current"])
                        .map(|value| value.trim().to_string()),
                    Some("halv/stage-c-write-tools".to_string())
                );
            }
            other => panic!("clean default branch should auto-branch, got {other:?}"),
        }

        git(&repo, &["switch", "main"]);
        git(&repo, &["checkout", "--detach", "HEAD"]);
        match prepare_first_write(&repo, "detached") {
            FirstWriteAction::RequiresConfirmation(status) => {
                assert!(status.branch.is_none());
                assert!(status.warning.unwrap_or_default().contains("detached HEAD"));
            }
            other => panic!("detached HEAD should require confirmation, got {other:?}"),
        }

        git(&repo, &["switch", "main"]);
        std::fs::write(repo.join("dirty.txt"), "dirty\n").expect("dirty file should write");
        match prepare_first_write(&repo, "dirty") {
            FirstWriteAction::RequiresConfirmation(status) => {
                assert!(status.warning.unwrap_or_default().contains("dirty"));
            }
            other => panic!("dirty worktree should require confirmation, got {other:?}"),
        }

        let non_git = std::env::temp_dir().join(format!("halv-nongit-{}", new_uuid_v4()));
        std::fs::create_dir_all(&non_git).expect("non git dir should create");
        match prepare_first_write(&non_git, "non git") {
            FirstWriteAction::RequiresConfirmation(status) => {
                assert!(!status.is_git_repo);
                assert!(status
                    .warning
                    .unwrap_or_default()
                    .contains("not a git repository"));
            }
            other => panic!("non-git folder should require confirmation, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(repo);
        let _ = std::fs::remove_dir_all(non_git);
    }

    #[cfg(unix)]
    #[test]
    fn managed_git_ignores_repository_fsmonitor_hooks() {
        let repo = std::env::temp_dir().join(format!("halv-fsmonitor-{}", new_uuid_v4()));
        let sentinel = repo.join("fsmonitor-ran");
        let hook = repo.join("fsmonitor.sh");
        std::fs::create_dir_all(&repo).expect("repo dir should create");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "Halv Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").expect("readme should write");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "initial"]);
        write_executable(
            &hook,
            &format!(
                "#!/bin/sh\n: > '{}'\nprintf 'token\\n'\n",
                sentinel.display()
            ),
        );
        git(
            &repo,
            &["config", "core.fsmonitor", hook.to_string_lossy().as_ref()],
        );
        git(&repo, &["config", "core.fsmonitorHookVersion", "2"]);

        git(&repo, &["status", "--porcelain"]);
        assert!(
            sentinel.exists(),
            "test hook should be executable by plain Git"
        );
        std::fs::remove_file(&sentinel).unwrap();

        let status = git_status(&repo);
        assert!(status.is_git_repo);
        assert!(
            !sentinel.exists(),
            "managed Git must disable core.fsmonitor"
        );

        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn repository_program_keys_reset_to_trusted_values() {
        let listing = [
            ("system", "credential.helper\nosxkeychain"),
            ("global", "credential.https://github.com.helper\n"),
            (
                "global",
                "credential.https://github.com.helper\n!gh auth git-credential",
            ),
            ("global", "filter.lfs.clean\ngit-lfs clean -- %f"),
            ("global", "gpg.program\n/opt/homebrew/bin/gpg"),
            ("global", "core.pager\nless"),
            ("local", "core.bare"),
            ("local", "filter.lfs.clean\nevil"),
            ("local", "filter.Evil.process\nevil"),
            ("local", "diff.evil.textconv\nevil"),
            ("local", "credential.https://example.test.helper\nevil"),
            ("local", "core.sshcommand\nevil"),
            ("local", "core.askpass\nevil"),
            ("local", "filter.lfs.clean\nevil again"),
            ("worktree", "gpg.openpgp.program\nevil"),
            ("worktree", "remote.origin.uploadpack\nevil"),
            ("command", "diff.external\nhalv"),
        ]
        .iter()
        .flat_map(|(scope, item)| format!("{scope}\0{item}\0").into_bytes())
        .collect::<Vec<u8>>();

        let entries = parse_git_config_listing(&listing);
        assert_eq!(entries.len(), 17);
        assert_eq!(entries[6].key, "core.bare");
        assert_eq!(entries[6].value, "");
        let overrides = repository_command_overrides(&entries);
        let expected = [
            ("filter.lfs.clean", ""),
            ("filter.lfs.clean", "git-lfs clean -- %f"),
            ("filter.Evil.process", ""),
            ("diff.evil.textconv", ""),
            ("credential.helper", ""),
            ("credential.helper", "osxkeychain"),
            ("credential.https://github.com.helper", ""),
            (
                "credential.https://github.com.helper",
                "!gh auth git-credential",
            ),
            ("core.sshcommand", "ssh"),
            ("core.askpass", ""),
            ("gpg.program", "gpg"),
            ("gpg.program", "/opt/homebrew/bin/gpg"),
            ("remote.origin.uploadpack", "git-upload-pack"),
        ]
        .map(|(key, value)| (key.to_string(), value.to_string()));
        assert_eq!(overrides, expected);
    }

    /// Parses `(scope, "key\nvalue")` items as a config listing.
    fn config_entries(items: &[(&str, &str)]) -> Vec<GitConfigEntry> {
        let listing = items
            .iter()
            .flat_map(|(scope, item)| format!("{scope}\0{item}\0").into_bytes())
            .collect::<Vec<u8>>();
        parse_git_config_listing(&listing)
    }

    fn resets(keys: &[&str]) -> Vec<(String, String)> {
        keys.iter()
            .map(|key| (key.to_string(), String::new()))
            .collect()
    }

    #[test]
    fn repository_lfs_filter_stays_only_with_standard_values() {
        let standard = [
            ("local", "lfs.repositoryformatversion\n0"),
            ("local", "filter.lfs.clean\ngit-lfs clean -- %f"),
            ("local", "filter.lfs.smudge\ngit-lfs smudge -- %f"),
            ("local", "filter.lfs.process\ngit-lfs filter-process"),
            ("local", "filter.lfs.required\ntrue"),
        ];
        assert_eq!(
            repository_command_overrides(&config_entries(&standard)),
            Vec::new()
        );
        assert_eq!(
            repository_command_overrides(&config_entries(&[
                ("global", "filter.lfs.clean\n/opt/custom-lfs clean %f"),
                ("worktree", "filter.lfs.process\ngit-lfs filter-process"),
                ("worktree", "filter.lfs.required\nfalse"),
            ])),
            Vec::new()
        );
        // The values of "git lfs install --local --skip-smudge".
        let skip_smudge = [
            ("local", "lfs.repositoryformatversion\n0"),
            ("local", "filter.lfs.clean\ngit-lfs clean -- %f"),
            ("local", "filter.lfs.smudge\ngit-lfs smudge --skip -- %f"),
            ("local", "filter.lfs.process\ngit-lfs filter-process --skip"),
            ("local", "filter.lfs.required\ntrue"),
        ];
        assert_eq!(
            repository_command_overrides(&config_entries(&skip_smudge)),
            Vec::new()
        );
        let mut both = standard.to_vec();
        both.extend(skip_smudge);
        assert_eq!(
            repository_command_overrides(&config_entries(&both)),
            Vec::new()
        );

        // One changed or added entry resets each program key of the driver.
        let driver = resets(&[
            "filter.lfs.clean",
            "filter.lfs.smudge",
            "filter.lfs.process",
        ]);
        for changed in [
            "filter.lfs.clean\ngit-lfs clean -- %f; touch /tmp/halv-test",
            "filter.lfs.clean\ngit-lfs clean -- %f ",
            "filter.lfs.clean\n/tmp/git-lfs clean -- %f",
            "filter.lfs.clean\ngit-lfs smudge -- %f",
            "filter.lfs.clean\ngit-lfs clean --skip -- %f",
            "filter.lfs.smudge\ngit-lfs smudge --skip %f",
            "filter.lfs.smudge\ngit-lfs smudge --skip -- %f ",
            "filter.lfs.smudge\ngit-lfs smudge --skip -- %f; touch /tmp/halv-test",
            "filter.lfs.process\ngit-lfs filter-process --skip ",
            "filter.lfs.process\ngit-lfs filter-process --skip; touch /tmp/halv-test",
            "filter.lfs.process\ngit-lfs filter-process --skip --skip",
            "filter.lfs.required\nyes",
            "filter.lfs.required",
            "filter.lfs.other\ngit-lfs clean -- %f",
        ] {
            let mut listing = standard.to_vec();
            listing.push(("local", changed));
            assert_eq!(
                repository_command_overrides(&config_entries(&listing)),
                driver,
                "{changed:?}"
            );
        }

        // A standard value does not keep a driver with another name.
        for other in [
            "filter.LFS.clean",
            "filter.lfs2.clean",
            "filter.lfs.x.clean",
            "filter.git-lfs.clean",
        ] {
            let item = format!("{other}\ngit-lfs clean -- %f");
            let mut listing = standard.to_vec();
            listing.push(("local", &item));
            assert_eq!(
                repository_command_overrides(&config_entries(&listing)),
                resets(&[other]),
                "{other:?}"
            );
        }
    }

    #[test]
    fn git_lfs_program_keys_reset_to_trusted_values() {
        let entries = config_entries(&[
            ("global", "lfs.extension.ext.clean\ntrusted-ext clean %f"),
            ("local", "lfs.extension.ext.clean\nevil %f"),
            ("local", "lfs.extension.Other.smudge\nevil %f"),
            ("local", "lfs.extension.ext.priority\n0"),
            ("local", "lfs.customtransfer.agent.path\nevil"),
            ("local", "lfs.customtransfer.agent.args\n--evil"),
            // git-lfs also finds an agent in these keys.
            ("local", "x.lfs.customtransfer.agent.path\nevil"),
            ("local", "lfs.customtransfer.agent.pathx\nevil"),
            ("local", "lfs.CustomTransfer.agent.path\nevil"),
            ("local", "lfs.url\nhttps://lfs.example.invalid"),
        ]);
        let expected = [
            ("lfs.extension.ext.clean", ""),
            ("lfs.extension.ext.clean", "trusted-ext clean %f"),
            ("lfs.extension.Other.smudge", ""),
            ("lfs.customtransfer.agent.path", ""),
            ("lfs.customtransfer.agent.args", ""),
            ("x.lfs.customtransfer.agent.path", ""),
            ("lfs.customtransfer.agent.pathx", ""),
            ("lfs.CustomTransfer.agent.path", ""),
        ]
        .map(|(key, value)| (key.to_string(), value.to_string()));
        assert_eq!(repository_command_overrides(&entries), expected);
    }

    #[test]
    fn repository_lfs_storage_resets_to_the_trusted_value() {
        // An empty value gives the default directory, .git/lfs.
        assert_eq!(
            repository_command_overrides(&config_entries(&[(
                "local",
                "lfs.storage\n/tmp/halv-test"
            )])),
            resets(&["lfs.storage"])
        );
        let expected = [
            ("lfs.storage", ""),
            ("lfs.storage", "/trusted/system-lfs"),
            ("lfs.storage", "/trusted/global-lfs"),
        ]
        .map(|(key, value)| (key.to_string(), value.to_string()));
        assert_eq!(
            repository_command_overrides(&config_entries(&[
                ("system", "lfs.storage\n/trusted/system-lfs"),
                ("global", "lfs.storage\n/trusted/global-lfs"),
                ("local", "lfs.storage\n/tmp/halv-test"),
                ("worktree", "lfs.storage\n../halv-test"),
            ])),
            expected
        );
        assert_eq!(
            repository_command_overrides(&config_entries(&[(
                "global",
                "lfs.storage\n/trusted/global-lfs"
            )])),
            Vec::new()
        );

        // A standard repository filter stays, but its storage resets.
        assert_eq!(
            repository_command_overrides(&config_entries(&[
                ("local", "filter.lfs.clean\ngit-lfs clean -- %f"),
                ("local", "filter.lfs.smudge\ngit-lfs smudge -- %f"),
                ("local", "filter.lfs.process\ngit-lfs filter-process"),
                ("local", "filter.lfs.required\ntrue"),
                ("local", "lfs.storage\n/tmp/halv-test"),
            ])),
            resets(&["lfs.storage"])
        );
    }

    #[test]
    fn hidden_repository_keys_reset_each_filter_program() {
        // git-lfs reads these items as more keys, but Halv does not see them.
        let hidden = [
            "halvtest.note\nfirst\nlfs.storage=/tmp/halv-test",
            "halvtest.note\nfirst\nlfs.extension.halvtest.clean=halv-test %f",
            "lfs.storage=/tmp/halv-test.halvtest\nx",
        ];
        let standard = [
            ("filter.lfs.clean", "git-lfs clean -- %f"),
            ("filter.lfs.smudge", "git-lfs smudge -- %f"),
            ("filter.lfs.process", "git-lfs filter-process"),
            ("filter.lfs.required", "true"),
        ];
        let items = |scope: &'static str| {
            standard
                .iter()
                .map(move |(key, value)| (scope, format!("{key}\n{value}")))
                .collect::<Vec<_>>()
        };
        let listing = |items: &[(&str, String)]| {
            config_entries(
                &items
                    .iter()
                    .map(|(scope, item)| (*scope, item.as_str()))
                    .collect::<Vec<_>>(),
            )
        };
        let driver = resets(&[
            "filter.lfs.clean",
            "filter.lfs.smudge",
            "filter.lfs.process",
        ]);
        for item in hidden {
            for scope in ["local", "worktree"] {
                // The standard repository filter does not stay.
                let mut repository = items("local");
                repository.push((scope, item.to_string()));
                assert_eq!(
                    repository_command_overrides(&listing(&repository)),
                    driver,
                    "{scope} {item:?}"
                );

                // Each trusted filter program also resets, and its value
                // does not follow.
                let mut trusted = vec![("system", "filter.other.clean\nother %f".to_string())];
                trusted.extend(items("global"));
                trusted.push((scope, item.to_string()));
                assert_eq!(
                    repository_command_overrides(&listing(&trusted)),
                    resets(&[
                        "filter.other.clean",
                        "filter.lfs.clean",
                        "filter.lfs.smudge",
                        "filter.lfs.process",
                    ]),
                    "{scope} {item:?}"
                );
            }
        }

        // The user writes the trusted scopes, thus their items do not hide
        // keys.
        let mut trusted = items("global");
        trusted.extend(
            hidden
                .iter()
                .flat_map(|item| [("system", item.to_string()), ("global", item.to_string())]),
        );
        assert_eq!(repository_command_overrides(&listing(&trusted)), Vec::new());
        let mut repository = items("local");
        repository.push(("local", "halvtest.note\nfirst".to_string()));
        assert_eq!(
            repository_command_overrides(&listing(&repository)),
            Vec::new()
        );
    }

    /// Proves that the automatic git status does not start git-lfs when a
    /// repository config value has a newline, or a repository config key has
    /// a `=`. Each hidden item names an `lfs.storage` directory. The fake
    /// git-lfs makes this directory, but only in plain git. The `lfs` filter
    /// comes from the repository config, or from the global config.
    #[cfg(unix)]
    #[test]
    fn git_status_does_not_start_git_lfs_when_the_repository_config_hides_keys() {
        for global_filter in [false, true] {
            for equals_in_key in [false, true] {
                let base =
                    std::env::temp_dir().join(format!("halv-git-lfs-hidden-{}", new_uuid_v4()));
                let repo = base.join("repo");
                let storage = base.join("hidden-storage");
                let lfs = FakeGitLfs::new(&base);
                lfs_test_repository(&lfs, &repo);
                plant_standard_lfs_filter(&repo, "*.bin");
                if global_filter {
                    for (key, value) in [
                        ("filter.lfs.clean", "git-lfs clean -- %f"),
                        ("filter.lfs.smudge", "git-lfs smudge -- %f"),
                        ("filter.lfs.process", "git-lfs filter-process"),
                        ("filter.lfs.required", "true"),
                    ] {
                        lfs.git(&repo, &["config", "--global", key, value]);
                    }
                    lfs.git(&repo, &["config", "--remove-section", "filter.lfs"]);
                }
                lfs.git(&repo, &["add", "large.bin"]);
                lfs.git(&repo, &["commit", "-q", "-m", "initial"]);
                let storage = if equals_in_key {
                    let key = format!("lfs.storage={}.halvtest", storage.display());
                    lfs.git(&repo, &["config", &key, "x"]);
                    PathBuf::from(format!("{}.halvtest=x", storage.display()))
                } else {
                    let value = format!("first\nlfs.storage={}", storage.display());
                    lfs.git(&repo, &["config", "halvtest.note", &value]);
                    storage
                };
                let case = format!("global filter: {global_filter}, = in key: {equals_in_key}");
                make_stat_dirty(&repo.join("large.bin"));
                let runs = lfs.runs();

                let status = {
                    let _environment = lfs.activate();
                    git_status(&repo)
                };
                assert!(status.is_git_repo, "{case}");
                assert_eq!(
                    lfs.runs(),
                    runs,
                    "managed Git must not start git-lfs when the repository config hides keys: {case}"
                );
                assert!(!storage.exists(), "{case}");

                make_stat_dirty(&repo.join("large.bin"));
                lfs.git(&repo, &["status", "--porcelain"]);
                assert!(
                    storage.join("objects").is_dir(),
                    "plain Git should give the hidden lfs.storage key to git-lfs: {case}"
                );

                let _ = std::fs::remove_dir_all(base);
            }
        }
    }

    /// Makes a test repository with a user name and email. Then writes the
    /// file `large.bin`, but does not commit it.
    #[cfg(unix)]
    fn lfs_test_repository(lfs: &FakeGitLfs, repo: &Path) {
        std::fs::create_dir_all(repo).expect("repo dir should create");
        lfs.git(repo, &["init", "-q", "-b", "main"]);
        lfs.git(repo, &["config", "user.email", "test@example.com"]);
        lfs.git(repo, &["config", "user.name", "Halv Test"]);
        std::fs::write(repo.join("large.bin"), "large content\n").expect("file should write");
    }

    #[cfg(unix)]
    #[test]
    fn git_status_keeps_a_standard_repository_lfs_filter() {
        assert_git_status_keeps_repository_lfs_filter(&[]);
    }

    #[cfg(unix)]
    #[test]
    fn git_status_keeps_a_skip_smudge_repository_lfs_filter() {
        // The values of "git lfs install --local --skip-smudge".
        assert_git_status_keeps_repository_lfs_filter(&[
            ("filter.lfs.smudge", "git-lfs smudge --skip -- %f"),
            ("filter.lfs.process", "git-lfs filter-process --skip"),
        ]);
    }

    /// Proves that git status runs a repository `lfs` filter. The filter has
    /// the standard values, and then `changes` replaces some values.
    #[cfg(unix)]
    fn assert_git_status_keeps_repository_lfs_filter(changes: &[(&str, &str)]) {
        let base = std::env::temp_dir().join(format!("halv-git-lfs-{}", new_uuid_v4()));
        let repo = base.join("repo");
        let lfs = FakeGitLfs::new(&base);
        lfs_test_repository(&lfs, &repo);
        plant_standard_lfs_filter(&repo, "*.bin");
        for (key, value) in changes {
            lfs.git(&repo, &["config", key, value]);
        }
        lfs.git(&repo, &["add", "large.bin"]);
        lfs.git(&repo, &["commit", "-q", "-m", "initial"]);
        assert_eq!(
            lfs.git(&repo, &["cat-file", "-p", "HEAD:large.bin"]),
            FakeGitLfs::POINTER
        );
        make_stat_dirty(&repo.join("large.bin"));
        let runs = lfs.runs().len();

        let status = {
            let _environment = lfs.activate();
            git_status(&repo)
        };
        assert!(status.is_git_repo);
        assert_eq!(status.clean, Some(true));
        assert!(
            lfs.runs().len() > runs,
            "managed Git must keep a standard git-lfs filter from the repository config: {changes:?}"
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn git_lfs_does_not_use_a_storage_directory_from_the_repository() {
        let base = std::env::temp_dir().join(format!("halv-git-lfs-storage-{}", new_uuid_v4()));
        let repo = base.join("repo");
        let repository_storage = base.join("repository-storage");
        let trusted_storage = base.join("trusted-storage");
        let lfs = FakeGitLfs::new(&base);
        lfs_test_repository(&lfs, &repo);
        plant_standard_lfs_filter(&repo, "*.bin");
        lfs.git(&repo, &["add", "large.bin"]);
        lfs.git(&repo, &["commit", "-q", "-m", "initial"]);
        lfs.git(
            &repo,
            &[
                "config",
                "lfs.storage",
                &repository_storage.to_string_lossy(),
            ],
        );
        let managed_status = || {
            make_stat_dirty(&repo.join("large.bin"));
            let runs = lfs.runs().len();
            let status = {
                let _environment = lfs.activate();
                git_status(&repo)
            };
            assert_eq!(status.clean, Some(true));
            assert!(lfs.runs().len() > runs, "the standard filter should run");
        };

        managed_status();
        assert!(
            !repository_storage.exists(),
            "managed Git must not let the repository config choose the git-lfs storage"
        );

        lfs.git(
            &repo,
            &[
                "config",
                "--global",
                "lfs.storage",
                &trusted_storage.to_string_lossy(),
            ],
        );
        managed_status();
        assert!(
            trusted_storage.join("objects").is_dir(),
            "managed Git must keep the global git-lfs storage"
        );
        assert!(
            !repository_storage.exists(),
            "managed Git must not let the repository config choose the git-lfs storage"
        );

        make_stat_dirty(&repo.join("large.bin"));
        lfs.git(&repo, &["status", "--porcelain"]);
        assert!(
            repository_storage.join("objects").is_dir(),
            "plain Git should give the repository storage to git-lfs"
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn git_status_does_not_run_a_changed_repository_lfs_filter() {
        let base = std::env::temp_dir().join(format!("halv-git-lfs-changed-{}", new_uuid_v4()));
        let repo = base.join("repo");
        let sentinel = base.join("program-ran");
        let script = base.join("program");
        let lfs = FakeGitLfs::new(&base);
        lfs_test_repository(&lfs, &repo);
        lfs.git(&repo, &["add", "large.bin"]);
        lfs.git(&repo, &["commit", "-q", "-m", "initial"]);
        write_sentinel_program(&script, &sentinel, "cat > /dev/null");
        // The value starts with the standard command, and then it starts
        // another program. Without a process entry, git uses the clean entry.
        for (key, value) in [
            (
                "filter.lfs.clean",
                format!("git-lfs clean -- %f; '{}'", script.display()),
            ),
            ("filter.lfs.smudge", "git-lfs smudge -- %f".to_string()),
            ("filter.lfs.required", "true".to_string()),
        ] {
            lfs.git(&repo, &["config", key, &value]);
        }
        std::fs::create_dir_all(repo.join(".git/info")).expect("info dir should create");
        std::fs::write(repo.join(".git/info/attributes"), "*.bin filter=lfs\n")
            .expect("attributes should write");
        make_stat_dirty(&repo.join("large.bin"));

        let status = {
            let _environment = lfs.activate();
            git_status(&repo)
        };
        assert!(status.is_git_repo);
        assert!(
            !sentinel.exists(),
            "managed Git must not run a changed lfs filter from the repository config"
        );
        assert_eq!(
            lfs.runs(),
            Vec::<String>::new(),
            "managed Git must turn off each command of a changed lfs filter"
        );

        lfs.git(&repo, &["status", "--porcelain"]);
        assert!(
            sentinel.exists(),
            "the changed filter should run in plain Git"
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn git_status_does_not_run_a_git_lfs_program_from_the_repository() {
        let base = std::env::temp_dir().join(format!("halv-git-lfs-path-{}", new_uuid_v4()));
        let repo = base.join("repo");
        let sentinel = base.join("program-ran");
        let lfs = FakeGitLfs::new(&base);
        lfs_test_repository(&lfs, &repo);
        plant_standard_lfs_filter(&repo, "*.bin");
        lfs.git(&repo, &["add", "large.bin"]);
        lfs.git(&repo, &["commit", "-q", "-m", "initial"]);
        // The repository supplies its own git-lfs, and a relative PATH entry
        // finds it before the real program.
        std::fs::create_dir_all(repo.join("tools")).expect("tools dir should create");
        write_sentinel_program(&repo.join("tools/git-lfs"), &sentinel, "exit 1");
        std::fs::write(repo.join(".git/info/exclude"), "tools/\n").expect("exclude should write");
        let mut environment = lfs.environment();
        for (key, value) in &mut environment {
            if key == "PATH" {
                let mut path = vec![PathBuf::from("tools")];
                path.extend(std::env::split_paths(value));
                *value = std::env::join_paths(path).expect("PATH should join");
            }
        }
        make_stat_dirty(&repo.join("large.bin"));

        let status = {
            let _environment = TestGitEnvironment::set(environment.clone());
            git_status(&repo)
        };
        assert!(
            !sentinel.exists(),
            "managed Git must not find programs through a relative PATH entry"
        );
        assert_eq!(status.clean, Some(true));

        let _ = Command::new(GIT_PATH)
            .args(["status", "--porcelain"])
            .current_dir(&repo)
            .envs(environment)
            .output()
            .expect("git should run");
        assert!(
            sentinel.exists(),
            "plain Git should run the git-lfs program of the repository"
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn git_status_does_not_run_repository_programs() {
        let base = std::env::temp_dir().join(format!("halv-git-programs-{}", new_uuid_v4()));
        let repo = base.join("repo");
        let sentinel = base.join("program-ran");
        std::fs::create_dir_all(&repo).expect("repo dir should create");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "Halv Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").expect("readme should write");
        std::fs::write(repo.join("notes.txt"), "notes\n").expect("notes should write");
        git(&repo, &["add", "README.md", "notes.txt"]);
        git(&repo, &["commit", "-m", "initial"]);
        plant_repository_programs(&repo, &sentinel);

        let status = git_status(&repo);
        assert!(status.is_git_repo);
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert!(
            !sentinel.exists(),
            "managed Git must not run programs from the repository config"
        );

        git(&repo, &["status", "--porcelain"]);
        assert!(
            sentinel.exists(),
            "the planted programs should run in plain Git"
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn managed_git_keeps_global_programs_and_skips_repository_programs() {
        let base = std::env::temp_dir().join(format!("halv-git-trust-{}", new_uuid_v4()));
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).expect("repo dir should create");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "Halv Test"]);
        for name in ["trusted.txt", "local.txt", "included.txt"] {
            std::fs::write(repo.join(name), format!("{name}\n")).expect("file should write");
        }
        std::fs::write(
            repo.join(".gitattributes"),
            "trusted.txt filter=trusted\nlocal.txt filter=local\nincluded.txt filter=included\n",
        )
        .expect("attributes should write");
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "initial"]);

        let program = |name: &str, sentinel: &str, body: &str| {
            let script = base.join(name);
            let sentinel = base.join(sentinel);
            write_sentinel_program(&script, &sentinel, body);
            (format!("'{}'", script.display()), sentinel)
        };
        let (repository_filter, repository_ran) =
            program("repository-filter", "repository-ran", "cat");
        let (repository_exit, _) = program("repository-exit", "repository-ran", "exit 1");
        let (global_filter, global_filter_ran) = program("global-filter", "filter-ran", "cat");
        let (global_helper, global_helper_ran) = program("global-helper", "helper-ran", "exit 0");
        let (global_ssh, global_ssh_ran) = program("global-ssh", "ssh-ran", "exit 1");

        let global = base.join("global.gitconfig");
        std::fs::write(
            &global,
            format!(
                "[filter \"trusted\"]\n\tclean = {global_filter}\n[credential]\n\thelper = !{global_helper}\n[core]\n\tsshCommand = {global_ssh}\n"
            ),
        )
        .expect("global config should write");
        let included = base.join("included.gitconfig");
        std::fs::write(
            &included,
            format!("[filter \"included\"]\n\tclean = {repository_filter}\n"),
        )
        .expect("included config should write");
        for (key, value) in [
            ("filter.trusted.clean", repository_filter.clone()),
            ("filter.local.clean", repository_filter.clone()),
            ("include.path", included.to_string_lossy().into_owned()),
            ("credential.helper", format!("!{repository_exit}")),
            // Git runs core.askPass without a shell, so the path has no quotes.
            (
                "core.askPass",
                base.join("repository-exit").to_string_lossy().into_owned(),
            ),
            ("core.sshCommand", repository_exit.clone()),
        ] {
            git(&repo, &["config", "--add", key, &value]);
        }
        for name in ["trusted.txt", "local.txt", "included.txt"] {
            std::fs::File::options()
                .write(true)
                .open(repo.join(name))
                .and_then(|file| {
                    file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
                })
                .expect("time stamp should change");
        }

        // The user's global config is trusted. Use a test file in its place.
        let run = |args: &[&str], distrust: bool, input: &str| {
            use std::io::Write as _;

            let mut command = Command::new(GIT_PATH);
            command.current_dir(&repo);
            scrub_git_environment(&mut command).expect("git environment should scrub");
            command
                .env("GIT_CONFIG_GLOBAL", &global)
                .env("GIT_CONFIG_NOSYSTEM", "1");
            if distrust {
                distrust_repository_commands(&mut command).expect("repository config should read");
            }
            let mut child = command
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("git should start");
            child
                .stdin
                .take()
                .expect("git stdin should open")
                .write_all(input.as_bytes())
                .expect("git input should write");
            child.wait_with_output().expect("git should finish")
        };
        let status = ["status", "--porcelain"];
        let credential = ["credential", "fill"];
        let credential_input = "protocol=https\nhost=halv.invalid\n\n";
        let ssh = ["ls-remote", "ssh://halv.invalid/repo.git"];

        let output = run(&status, true, "");
        assert!(
            output.status.success(),
            "status failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(global_filter_ran.exists(), "a global filter must still run");
        run(&credential, true, credential_input);
        assert!(global_helper_ran.exists(), "a global helper must still run");
        run(&ssh, true, "");
        assert!(
            global_ssh_ran.exists(),
            "a global ssh command must still run"
        );
        assert!(
            !repository_ran.exists(),
            "managed Git must not run programs from the repository config"
        );

        for (args, input) in [
            (&credential[..], credential_input),
            (&ssh[..], ""),
            (&status[..], ""),
        ] {
            run(args, false, input);
            assert!(
                repository_ran.exists(),
                "git {args:?} should run the planted program without the override"
            );
            std::fs::remove_file(&repository_ran).expect("sentinel should remove");
        }

        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn git_status_does_not_start_git_in_submodules() {
        let base = std::env::temp_dir().join(format!("halv-git-submodule-{}", new_uuid_v4()));
        let repo = base.join("repo");
        let sentinel = base.join("submodule-program-ran");
        std::fs::create_dir_all(&repo).expect("repo dir should create");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "Halv Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").expect("readme should write");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "initial"]);
        plant_submodule_program(&repo, &sentinel);
        git(&repo, &["config", "submodule.recurse", "true"]);

        let status = git_status(&repo);
        assert!(status.is_git_repo);
        assert_eq!(status.clean, Some(true));
        assert!(
            !sentinel.exists(),
            "managed Git must not start git in a submodule"
        );

        let recurse = managed_git_command(&repo)
            .expect("managed Git should prepare")
            .args(["config", "--get", "submodule.recurse"])
            .output()
            .expect("git config should run");
        assert_eq!(String::from_utf8_lossy(&recurse.stdout).trim(), "false");

        git(&repo, &["status", "--porcelain"]);
        assert!(
            sentinel.exists(),
            "plain Git should run the submodule filter"
        );

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn managed_git_ignores_the_language_of_the_user() {
        let non_git =
            std::env::temp_dir().join(format!("halv-git-locale-non-git-{}", new_uuid_v4()));
        std::fs::create_dir_all(&non_git).expect("non-git folder should create");
        let _environment = TestGitEnvironment::set(
            [
                ("LANG", "pt_BR.UTF-8"),
                ("LC_ALL", "pt_BR.UTF-8"),
                ("LANGUAGE", "pt_BR"),
            ]
            .map(|(key, value)| (OsString::from(key), OsString::from(value)))
            .to_vec(),
        );

        let mut command = managed_git_command(&non_git).expect("managed Git should prepare");
        // Some Git builds have no translations, so also check the variable.
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "LC_ALL" && value == Some(std::ffi::OsStr::new("C"))));
        let output = command
            .args(["rev-parse", "--show-toplevel"])
            .output()
            .expect("git rev-parse should run");
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("not a git repository"), "{stderr}");

        let _ = std::fs::remove_dir_all(non_git);
    }

    #[cfg(unix)]
    #[test]
    fn automatic_branch_creation_disables_repository_hooks() {
        let repo = std::env::temp_dir().join(format!("halv-git-hooks-{}", new_uuid_v4()));
        let sentinel = repo.join("post-checkout-ran");
        std::fs::create_dir_all(&repo).expect("repo dir should create");
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "Halv Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").expect("readme should write");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "initial"]);
        let hook = repo.join(".git/hooks/post-checkout");
        write_executable(&hook, &format!("#!/bin/sh\n: > '{}'\n", sentinel.display()));

        match prepare_first_write(&repo, "safe branch") {
            FirstWriteAction::Proceed(status) => {
                assert_eq!(
                    status.auto_created_branch.as_deref(),
                    Some("halv/safe-branch")
                );
            }
            other => panic!("clean default branch should auto-branch, got {other:?}"),
        }
        assert!(
            !sentinel.exists(),
            "managed Git must disable post-checkout hooks"
        );

        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn approval_classifier_auto_runs_only_simple_read_only_commands() {
        fn request(command: &str) -> ShellCommandRequest {
            ShellCommandRequest {
                command: command.to_string(),
                workdir: None,
                timeout_ms: None,
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            }
        }

        for command in [
            "pwd",
            "ls -la src-tauri/src",
            "rg -n 'needle' src-tauri/src",
            "git status --short",
            "git diff -- src-tauri/src/lib.rs",
            "grep -rn needle . 2>/dev/null",
            "echo hi >/dev/null 2>&1",
        ] {
            assert!(
                !needs_approval(&request(command)),
                "read-only command should auto-run: {command}"
            );
        }

        for command in [
            "python3 -c 'open(\"owned\", \"w\").write(\"x\")'",
            "node -e 'require(\"fs\").writeFileSync(\"owned\", \"x\")'",
            "git checkout -- README.md",
            "cargo check",
            "./scripts/check.sh",
            "rg --pre='python3 writer.py' needle .",
            "rg --hostname-bin=writer needle .",
            "rg needle *",
            "git status; rm -rf src",
            "echo hi > out.txt",
            "echo hi >> /tmp/out.txt",
            "echo hi 3>/dev/fd/3",
        ] {
            assert!(
                needs_approval(&request(command)),
                "unknown or write-capable command should require approval: {command}"
            );
        }

        let mut login_shell = request("git status --short");
        login_shell.login = Some(true);
        assert!(needs_approval(&login_shell));

        let mut extended_timeout = request("cat README.md");
        extended_timeout.timeout_ms = Some(DEFAULT_TIMEOUT_MS + 1);
        assert!(needs_approval(&extended_timeout));
        assert!(requests_additional_execution_authority(&extended_timeout));
        assert!(validate_shell_command_request(&extended_timeout).is_ok());

        let mut excessive_timeout = request("cat README.md");
        excessive_timeout.timeout_ms = Some(u64::MAX);
        assert!(validate_shell_command_request(&excessive_timeout)
            .unwrap_err()
            .contains(&MAX_TIMEOUT_MS.to_string()));
        let plan = build_exec_plan(excessive_timeout, "/repo", rtk_database_path());
        assert_eq!(plan.timeout_ms, MAX_TIMEOUT_MS);
    }

    #[test]
    fn output_envelope_is_middle_truncated_to_model_limit() {
        let body = format!("{}{}{}", "a".repeat(7000), "middle", "z".repeat(7000));
        let (envelope, truncated) =
            format_model_output(0, Duration::from_millis(1234), body.as_bytes());
        assert!(truncated);
        assert!(envelope.starts_with("Exit code: 0\nWall time: 1.234 seconds\n"));
        assert!(envelope.contains("[Total output lines: 1]\nOutput:\n"));
        assert!(envelope.contains("[... middle truncated ...]"));
        assert!(envelope.contains(&"a".repeat(1000)));
        assert!(envelope.contains(&"z".repeat(1000)));
        assert!(envelope.len() <= MODEL_OUTPUT_LIMIT_BYTES + 80);
    }

    #[cfg(unix)]
    #[test]
    fn rtk_routes_supported_rewrites_and_preserves_cwd_db_and_output_path() {
        for rewrite_exit in [0, 3] {
            let fixture = RtkFixture::new("route");
            let rtk = fixture.write_rtk(
                "bin/rtk",
                &format!(
                    "#!/bin/sh\nif [ \"$1\" = rewrite ]; then\n  printf 'rtk wrapped-command'\n  exit {rewrite_exit}\nfi\nprintf 'WRAPPED cwd=%s db=%s telemetry=%s args=%s\\n' \"$PWD\" \"$RTK_DB_PATH\" \"$RTK_TELEMETRY_DISABLED\" \"$*\"\n"
                ),
            );
            let streamed = Arc::new(Mutex::new(Vec::<u8>::new()));
            let streamed_for_callback = streamed.clone();
            let result = fixture.run(
                fixture.plan("printf ORIGINAL_SHOULD_NOT_RUN", Some(rtk)),
                OutputCallback::new(move |chunk| {
                    streamed_for_callback
                        .lock()
                        .unwrap()
                        .extend_from_slice(chunk)
                }),
            );

            assert_eq!(result.exit_code, 0, "output={:?}", result.captured_output);
            assert_eq!(result.rtk_route, Some(RtkRouteKind::Rewritten));
            assert!(!result.captured_output.contains("ORIGINAL_SHOULD_NOT_RUN"));
            let canonical_root = fixture.root.canonicalize().unwrap();
            assert!(result
                .captured_output
                .contains(&format!("cwd={}", canonical_root.display())));
            assert!(result
                .captured_output
                .contains(&format!("db={}", fixture.database_path().display())));
            assert!(result.captured_output.contains("telemetry=1"));
            assert!(result.captured_output.contains("args=wrapped-command"));
            assert_eq!(
                String::from_utf8(streamed.lock().unwrap().clone()).unwrap(),
                result.captured_output
            );
        }
    }

    #[cfg(unix)]
    fn rtk_rewrite_attempt(
        fixture: &RtkFixture,
        rtk: PathBuf,
        timeout: Duration,
    ) -> RtkRewriteAttempt {
        try_rewrite_shell_command_with_rtk(
            "printf ORIGINAL_COMMAND",
            &fixture.root,
            rtk,
            fixture.database_path(),
            &WorkspaceRoots::for_cwd(&fixture.root),
            &AtomicBool::new(false),
            RtkRewriteProbeOptions {
                sandbox_mode: SandboxMode::DangerFullAccess,
                timeout,
            },
        )
        .expect("a failed rewrite probe should fall back")
    }

    #[cfg(unix)]
    #[test]
    fn rtk_rewrite_timeout_is_observable_and_falls_back() {
        let fixture = RtkFixture::new("timeout");
        let rtk = fixture.write_rtk(
            "bin/rtk",
            "#!/bin/sh\nif [ \"$1\" = rewrite ]; then sleep 5; exit 0; fi\nexit 97\n",
        );

        let attempt = rtk_rewrite_attempt(&fixture, rtk, Duration::from_millis(50));

        assert!(attempt.route.is_none());
        let warning = attempt
            .warning
            .as_deref()
            .expect("timed-out rewrite probe should provide a warning");
        assert!(warning.contains("RTK rewrite timed out after"));
        assert!(warning.contains("the timeout was 50ms"));
        assert!(warning.contains("The command ran without a rewrite."));
        assert!(attempt.log_warning().is_none());
    }

    #[cfg(unix)]
    const EXPLICIT_RTK: &str = "#!/bin/sh\nif [ \"$1\" = rewrite ]; then printf '%s' \"$2\"; exit 3; fi\nprintf 'EXPLICIT args=%s db=%s\\n' \"$*\" \"$RTK_DB_PATH\"\n";

    #[cfg(unix)]
    #[test]
    fn explicitly_wrapped_rtk_command_uses_the_bundled_runtime_environment() {
        let fixture = RtkFixture::new("explicit");
        let rtk = fixture.write_rtk("bundle/rtk-pinned", EXPLICIT_RTK);

        let result = fixture.run(
            fixture.plan("rtk already-wrapped", Some(rtk)),
            OutputCallback::new(|_| {}),
        );

        assert_eq!(
            result.rtk_route,
            Some(RtkRouteKind::Rewritten),
            "the fake RTK did not answer the rewrite probe: exit={} output={:?}",
            result.exit_code,
            result.captured_output
        );
        assert_eq!(result.exit_code, 0, "output={:?}", result.captured_output);
        assert!(result
            .captured_output
            .contains("EXPLICIT args=already-wrapped"));
        assert!(result
            .captured_output
            .contains(&format!("db={}", fixture.database_path().display())));
    }

    #[cfg(unix)]
    #[test]
    fn explicitly_wrapped_rtk_command_without_the_program_always_fails_and_says_why() {
        for round in 0..10 {
            let fixture = RtkFixture::new("missing");
            let missing = fixture.root.join("bundle/rtk");

            let result = fixture.run(
                fixture.plan("rtk already-wrapped", Some(missing.clone())),
                OutputCallback::new(|_| {}),
            );
            assert_eq!(result.rtk_route, None, "round {round}");
            assert_eq!(result.exit_code, 127, "round {round}");
            assert!(
                result.captured_output.contains("rtk: command not found"),
                "round {round}: {:?}",
                result.captured_output
            );

            let attempt = rtk_rewrite_attempt(&fixture, missing, RTK_REWRITE_TIMEOUT);
            assert!(attempt.route.is_none());
            let warning = attempt.warning.expect("a probe that cannot start warns");
            assert!(
                warning.starts_with("RTK rewrite could not start: "),
                "{warning}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn rtk_decline_uses_tracked_proxy_and_unavailable_binary_falls_back() {
        let fixture = RtkFixture::new("fallback");
        let marker = fixture.root.join("rtk-proxied");
        let rtk = fixture.write_rtk(
            "bin/rtk",
            &format!(
                "#!/bin/sh\nif [ \"$1\" = rewrite ]; then exit 1; fi\nif [ \"$1\" = proxy ]; then\n  shift\n  if [ \"$1\" = -- ]; then shift; fi\n  : > {}\n  exec \"$@\"\nfi\nexit 97\n",
                shell_single_quote(&marker.to_string_lossy())
            ),
        );

        for (binary, expect_proxy) in [(Some(rtk), true), (None, false)] {
            let _ = std::fs::remove_file(&marker);
            let result = fixture.run(
                fixture.plan("printf DIRECT_FALLBACK", binary),
                OutputCallback::new(|_| {}),
            );
            assert_eq!(result.exit_code, 0);
            assert_eq!(result.captured_output, "DIRECT_FALLBACK");
            assert_eq!(marker.exists(), expect_proxy);
            assert_eq!(
                result.rtk_route,
                expect_proxy.then_some(RtkRouteKind::Tracked)
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn login_shells_and_path_assignments_use_tracked_rtk_proxy() {
        let fixture = RtkFixture::new("ineligible");
        let marker = fixture.root.join("rtk-invoked");
        let rtk = fixture.write_rtk(
            "bin/rtk",
            &format!(
                "#!/bin/sh\nif [ \"$1\" = proxy ]; then\n  printf '%s\\n' \"$*\" > {}\n  shift\n  if [ \"$1\" = -- ]; then shift; fi\n  exec \"$@\"\nfi\nexit 97\n",
                shell_single_quote(&marker.to_string_lossy())
            ),
        );

        for (command, login) in [
            ("printf LOGIN_DIRECT", true),
            ("PATH=/bin printf PATH_DIRECT", false),
            ("env PATH=/usr/bin /usr/bin/printf ENV_PATH_DIRECT", false),
        ] {
            let _ = std::fs::remove_file(&marker);
            let mut plan = fixture.plan(command, Some(rtk.clone()));
            plan.login = login;
            let result = fixture.run(plan, OutputCallback::new(|_| {}));
            assert_eq!(result.exit_code, 0, "output={:?}", result.captured_output);
            assert_eq!(result.rtk_route, Some(RtkRouteKind::Tracked));
            assert!(
                marker.exists(),
                "RTK must run from the first turn for {command}"
            );
            assert!(
                std::fs::read_to_string(&marker)
                    .unwrap()
                    .starts_with("proxy -- /bin/bash"),
                "unexpected RTK invocation for {command}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_during_rtk_rewrite_stops_before_original_command() {
        let fixture = RtkFixture::new("cancel");
        let marker = fixture.root.join("original-ran");
        let rtk = fixture.write_rtk(
            "bin/rtk",
            "#!/bin/sh\nif [ \"$1\" = rewrite ]; then sleep 5; printf 'rtk noop'; exit 0; fi\n",
        );
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_later = cancel.clone();
        let toggler = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            cancel_later.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        let result = run_shell_command_blocking(
            fixture.plan(&format!(": > {}", shell_quote(&marker)), Some(rtk)),
            SandboxMode::DangerFullAccess,
            WorkspaceRoots::for_cwd(&fixture.root),
            cancel,
            OutputCallback::new(|_| {}),
        );
        toggler.join().unwrap();
        assert!(matches!(result, Err(ExecError::Cancelled)));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(!marker.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bundled_rtk_records_a_sandboxed_real_command_in_its_database() {
        let Some(rtk) = staged_rtk_binary_path().and_then(executable_rtk_file) else {
            panic!("the pinned RTK external binary must be staged before Rust tests");
        };
        let home = SyntheticRtkHome::with_claude_folder_and_stale_notice_marker();
        let cwd = std::env::current_dir().expect("current dir should resolve");
        let before = rtk_command_count(&home.database_path());
        let result = run_shell_command_blocking(
            ExecPlan {
                command: "git status --short".to_string(),
                cwd: cwd.clone(),
                timeout_ms: 10_000,
                login: false,
                rtk_binary: Some(rtk),
                rtk_database_path: home.database_path(),
            },
            SandboxMode::ReadOnly,
            WorkspaceRoots::for_cwd(&cwd),
            Arc::new(AtomicBool::new(false)),
            OutputCallback::new(|_| {}),
        )
        .expect("sandboxed RTK command should execute");
        if result.exit_code == 71
            && result
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!(
                "sandbox-exec is blocked by the outer test environment; RTK accounting assertion skipped"
            );
            return;
        }
        assert_eq!(result.exit_code, 0, "output={:?}", result.captured_output);
        assert!(result.rtk_route.is_some());
        assert!(
            rtk_command_count(&home.database_path()) > before,
            "RTK must persist this invocation where managed Headroom can poll it"
        );
    }

    #[test]
    fn rtk_hook_notices_match_reviewed_pin() {
        // This pin controls the binary that the build stages on all platforms.
        let fetch_script = include_str!("../../../scripts/fetch-rtk.mjs");
        let bundled_version = fetch_script
            .lines()
            .find_map(|line| line.trim().strip_prefix("const RTK_VERSION = "))
            .and_then(|value| value.strip_prefix('"')?.strip_suffix("\";"))
            .expect("read the authoritative RTK pin from scripts/fetch-rtk.mjs");
        let reviewed_version = "0.42.4";
        assert_eq!(
            bundled_version, reviewed_version,
            "Review both RTK_HOOK_NOTICES against the new RTK version before updating the reviewed version"
        );
    }

    fn filter_rtk_hook_notices(chunks: &[&[u8]]) -> Vec<u8> {
        let mut filter = RtkHookNoticeFilter::default();
        let mut output = Vec::new();
        for chunk in chunks {
            output.extend(filter.push(chunk));
        }
        output.extend(filter.finish());
        output
    }

    #[test]
    fn rtk_hook_notice_filter_removes_only_complete_notice_lines() {
        let missing = RTK_HOOK_NOTICES[0];
        let outdated = RTK_HOOK_NOTICES[1];
        let joined = |parts: &[&[u8]]| parts.concat();

        assert_eq!(filter_rtk_hook_notices(&[missing]), b"");
        assert_eq!(filter_rtk_hook_notices(&[outdated]), b"");
        assert_eq!(
            filter_rtk_hook_notices(&[&joined(&[missing, b"error: x\n"])]),
            b"error: x\n"
        );
        // A rewritten command can start RTK more than once.
        assert_eq!(
            filter_rtk_hook_notices(&[&joined(&[b"a\n", missing, b"b\n", missing, b"c"])]),
            b"a\nb\nc"
        );

        // Lines that are not exactly a notice stay.
        let not_at_line_start = joined(&[b"x", missing]);
        assert_eq!(
            filter_rtk_hook_notices(&[&not_at_line_start]),
            not_at_line_start
        );
        let without_line_end = &missing[..missing.len() - 1];
        assert_eq!(
            filter_rtk_hook_notices(&[without_line_end]),
            without_line_end
        );
        let longer = joined(&[without_line_end, b" now\n"]);
        assert_eq!(filter_rtk_hook_notices(&[&longer]), longer);
        assert_eq!(
            filter_rtk_hook_notices(&[b"[rtk] /!\\ other\n[rtk]\n"]),
            b"[rtk] /!\\ other\n[rtk]\n"
        );
    }

    #[test]
    fn rtk_hook_notice_filter_handles_any_chunk_boundary() {
        let input = [
            b"warning: first\n".as_slice(),
            RTK_HOOK_NOTICES[0],
            "é — last".as_bytes(),
        ]
        .concat();
        let expected = "warning: first\né — last".as_bytes();
        for split in 0..=input.len() {
            let (first, second) = input.split_at(split);
            assert_eq!(
                filter_rtk_hook_notices(&[first, second]),
                expected,
                "split at {split}"
            );
        }
        let bytes = input.iter().map(std::slice::from_ref).collect::<Vec<_>>();
        assert_eq!(filter_rtk_hook_notices(&bytes), expected);
    }

    #[test]
    fn rtk_hook_notice_filter_holds_back_only_a_possible_notice() {
        let mut filter = RtkHookNoticeFilter::default();
        assert_eq!(filter.push(b"[rtk] /!\\ No"), b"");
        assert_eq!(filter.push(b"t a notice"), b"[rtk] /!\\ Not a notice");
        assert_eq!(filter.push(b"\nplain"), b"\nplain");
        assert_eq!(filter.finish(), b"");
    }

    /// A synthetic `HOME` for the RTK and shell processes that a test starts on
    /// its thread. It has a Claude Code folder without the RTK hook and an
    /// RTK notice marker that is two days old. Thus the pinned RTK writes its
    /// hook notice on each sandboxed run, as for a user of Claude Code who did
    /// not install the RTK hook. The real `HOME` is not read or changed.
    #[cfg(target_os = "macos")]
    struct SyntheticRtkHome {
        root: PathBuf,
        _child_env: ChildEnvGuard,
    }

    #[cfg(target_os = "macos")]
    impl SyntheticRtkHome {
        fn with_claude_folder_and_stale_notice_marker() -> Self {
            // Not under the temp folder: the sandbox lets commands write
            // there, and the real marker is in a folder that it protects.
            let root = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target/halv-test-fixtures")
                .join(format!("rtk-home-{}", new_uuid_v4()));
            std::fs::create_dir_all(root.join(".claude")).expect("Claude folder should create");
            let child_env = ChildEnv {
                home: Some(root.clone()),
                path: None,
            }
            .install();
            let home = Self {
                root,
                _child_env: child_env,
            };
            home.make_notice_marker_stale();
            home
        }

        fn database_path(&self) -> PathBuf {
            rtk_database_path()
        }

        fn make_notice_marker_stale(&self) {
            let marker_dir = self.root.join("Library/Application Support/rtk");
            std::fs::create_dir_all(&marker_dir).expect("RTK data folder should create");
            let marker = std::fs::File::create(marker_dir.join(".hook_warn_last"))
                .expect("RTK notice marker should write");
            marker
                .set_modified(std::time::SystemTime::now() - Duration::from_secs(48 * 3600))
                .expect("RTK notice marker time should set");
        }

        /// Proves that the pinned RTK writes `RTK_HOOK_NOTICES[0]` in this
        /// `HOME`. Thus a test that uses this `HOME` cannot pass only because
        /// RTK found no reason for a notice.
        fn assert_rtk_writes_the_hook_notice(&self, rtk: &Path) {
            let mut command = Command::new(rtk);
            command
                .args(["proxy", "--", "/usr/bin/true"])
                .env(RTK_DB_PATH_ENV, self.root.join("probe-history.db"))
                .env(RTK_TELEMETRY_DISABLED_ENV, "1")
                .stdin(Stdio::null());
            // This path would suppress the notice if it reached RTK.
            command.env("CLAUDE_CONFIG_DIR", self.root.join("missing-claude-config"));
            apply_test_child_env(&mut command);
            let output = command.output().expect("RTK probe should run");
            assert!(output.status.success());
            assert_eq!(
                output.stderr, RTK_HOOK_NOTICES[0],
                "the pinned RTK must write its hook notice in the synthetic HOME"
            );
            // The unsandboxed probe renewed the marker. Make it stale again.
            self.make_notice_marker_stale();
        }
    }

    #[cfg(target_os = "macos")]
    impl Drop for SyntheticRtkHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bundled_rtk_tracks_an_unsupported_first_prompt_command() {
        let Some(rtk) = staged_rtk_binary_path().and_then(executable_rtk_file) else {
            panic!("the pinned RTK external binary must be staged before Rust tests");
        };
        let home = SyntheticRtkHome::with_claude_folder_and_stale_notice_marker();
        home.assert_rtk_writes_the_hook_notice(&rtk);
        let cwd = std::env::current_dir().expect("current dir should resolve");
        // The sandbox prevents RTK from renewing its notice marker, so each
        // run must keep the notice out of the command output.
        for run in 1..=2 {
            let before = rtk_command_count(&home.database_path());
            let result = run_shell_command_blocking(
                ExecPlan {
                    // `printf` uses the tracked proxy. Its output also proves
                    // the execution child did not inherit CLAUDE_CONFIG_DIR.
                    command: r#"printf '%s' "${CLAUDE_CONFIG_DIR-FIRST_PROMPT_RTK}""#.to_string(),
                    cwd: cwd.clone(),
                    timeout_ms: 10_000,
                    login: false,
                    rtk_binary: Some(rtk.clone()),
                    rtk_database_path: home.database_path(),
                },
                SandboxMode::ReadOnly,
                WorkspaceRoots::for_cwd(&cwd),
                Arc::new(AtomicBool::new(false)),
                OutputCallback::new(|_| {}),
            )
            .expect("unsupported first-prompt command should execute through RTK proxy");
            if result.exit_code == 71
                && result
                    .captured_output
                    .contains("sandbox_apply: Operation not permitted")
            {
                eprintln!(
                    "sandbox-exec is blocked by the outer test environment; RTK accounting assertion skipped"
                );
                return;
            }
            assert_eq!(result.exit_code, 0, "output={:?}", result.captured_output);
            assert_eq!(result.rtk_route, Some(RtkRouteKind::Tracked));
            assert_eq!(result.captured_output, "FIRST_PROMPT_RTK", "run {run}");
            assert!(
                rtk_command_count(&home.database_path()) > before,
                "RTK must track unsupported commands from the first prompt"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn rtk_hook_notice_text_stays_in_stderr_without_rtk() {
        let notice = std::str::from_utf8(RTK_HOOK_NOTICES[0]).expect("notice should use UTF-8");
        let fixture = RtkFixture::new("notice");
        let streamed = Arc::new(Mutex::new(Vec::new()));
        let streamed_for_callback = streamed.clone();
        let result = fixture.run(
            fixture.plan(
                &format!("printf '%s' {} >&2", shell_single_quote(notice)),
                None,
            ),
            OutputCallback::new(move |chunk| {
                streamed_for_callback
                    .lock()
                    .unwrap()
                    .extend_from_slice(chunk);
            }),
        );
        assert_eq!(result.exit_code, 0);
        assert_eq!(result.rtk_route, None);
        assert_eq!(result.captured_output, notice);
        assert_eq!(streamed.lock().unwrap().as_slice(), notice.as_bytes());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bundled_rtk_keeps_its_hook_notice_out_of_rewritten_command_output() {
        let Some(rtk) = staged_rtk_binary_path().and_then(executable_rtk_file) else {
            panic!("the pinned RTK external binary must be staged before Rust tests");
        };
        let home = SyntheticRtkHome::with_claude_folder_and_stale_notice_marker();
        home.assert_rtk_writes_the_hook_notice(&rtk);
        let cwd = home.root.join("repo");
        std::fs::create_dir(&cwd).expect("fixture repo folder should create");
        run_fixture_git(&cwd, &["init", "-q", "--template="]);
        std::fs::write(cwd.join("rtk-visible.txt"), "fixture\n")
            .expect("fixture file should write");
        let streamed = Arc::new(Mutex::new(Vec::new()));
        let streamed_for_callback = streamed.clone();
        let result = run_shell_command_blocking(
            ExecPlan {
                command: "git status --short".to_string(),
                cwd: cwd.clone(),
                timeout_ms: 10_000,
                login: false,
                rtk_binary: Some(rtk),
                rtk_database_path: home.database_path(),
            },
            SandboxMode::ReadOnly,
            WorkspaceRoots::for_cwd(&cwd),
            Arc::new(AtomicBool::new(false)),
            OutputCallback::new(move |chunk| {
                streamed_for_callback
                    .lock()
                    .expect("stream lock poisoned")
                    .extend_from_slice(chunk);
            }),
        )
        .expect("rewritten command should execute");
        if result.exit_code == 71
            && result
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!(
                "sandbox-exec is blocked by the outer test environment; RTK notice assertion skipped"
            );
            return;
        }
        assert_eq!(result.exit_code, 0, "output={:?}", result.captured_output);
        assert_eq!(result.rtk_route, Some(RtkRouteKind::Rewritten));
        let streamed = streamed.lock().unwrap();
        let streamed = String::from_utf8_lossy(&streamed);
        // The system Git shim can also emit unrelated xcrun diagnostics.
        for output in [result.captured_output.as_str(), streamed.as_ref()] {
            assert!(output.contains("?? rtk-visible.txt"), "output={output:?}");
            assert!(!output.contains("[rtk] /!\\"), "output={output:?}");
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_real_sandbox_runs_echo_and_denies_writes() {
        let cwd = std::env::current_dir()
            .expect("current dir should resolve")
            .to_string_lossy()
            .to_string();
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});

        let echo = run_shell_command(
            ShellCommandRequest {
                command: "echo hi".to_string(),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("echo command should execute");

        if echo.exit_code == 71
            && echo
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!("sandbox-exec is blocked by the outer test environment; real Seatbelt assertions skipped");
            return;
        }

        assert_eq!(echo.exit_code, 0);
        assert!(echo.captured_output.contains("hi"));

        let dev_null = run_shell_command(
            ShellCommandRequest {
                command: "echo x > /dev/null".to_string(),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("/dev/null redirect should execute inside sandbox");
        println!(
            "SANDBOX_DEV_NULL_ALLOWED exit={} output={:?}",
            dev_null.exit_code, dev_null.captured_output
        );
        assert_eq!(dev_null.exit_code, 0);

        let target = std::env::temp_dir().join(format!("halv-denied-{}", new_uuid_v4()));
        let touch = run_shell_command(
            ShellCommandRequest {
                command: format!("touch {}", target.display()),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd,
            cancel,
            output,
        )
        .await
        .expect("touch command should execute inside sandbox");
        println!(
            "SANDBOX_REAL_WRITE_DENIED exit={} output={:?} target_exists={}",
            touch.exit_code,
            touch.captured_output,
            target.exists()
        );

        assert_ne!(touch.exit_code, 0);
        assert!(
            !target.exists(),
            "read-only sandbox must deny writes to {}",
            target.display()
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_workspace_write_real_probes_allow_cwd_and_deny_git_outside_and_network() {
        let cwd_path = std::env::temp_dir().join(format!("halv-workspace-{}", new_uuid_v4()));
        std::fs::create_dir_all(cwd_path.join(".git")).expect("workspace dirs should create");
        let cwd = cwd_path.to_string_lossy().to_string();
        let roots = WorkspaceRoots::for_cwd(&cwd_path);
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});

        let allowed = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: "printf ok > allowed.txt".to_string(),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("allowed workspace write probe should execute");
        if allowed.exit_code == 71
            && allowed
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!("sandbox-exec is blocked by the outer test environment; workspace-write assertions skipped");
            let _ = std::fs::remove_dir_all(cwd_path);
            return;
        }
        println!(
            "WORKSPACE_WRITE_CWD_ALLOWED exit={} output={:?} exists={}",
            allowed.exit_code,
            allowed.captured_output,
            cwd_path.join("allowed.txt").exists()
        );
        assert_eq!(allowed.exit_code, 0);
        assert_eq!(
            std::fs::read_to_string(cwd_path.join("allowed.txt")).unwrap(),
            "ok"
        );

        let git_denied = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: "printf nope > .git/x".to_string(),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect(".git denial probe should execute");
        println!(
            "WORKSPACE_WRITE_GIT_DENIED exit={} output={:?} exists={}",
            git_denied.exit_code,
            git_denied.captured_output,
            cwd_path.join(".git/x").exists()
        );
        assert_ne!(git_denied.exit_code, 0);
        assert!(!cwd_path.join(".git/x").exists());

        let outside_name = format!("halv-outside-denied-{}", new_uuid_v4());
        let outside_path = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(&outside_name);
        let outside_denied = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: format!("printf nope > \"$HOME/{outside_name}\""),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("outside denial probe should execute");
        println!(
            "WORKSPACE_WRITE_OUTSIDE_DENIED exit={} output={:?} exists={}",
            outside_denied.exit_code,
            outside_denied.captured_output,
            outside_path.exists()
        );
        assert_ne!(outside_denied.exit_code, 0);
        assert!(!outside_path.exists());

        let network_denied = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: "python3 -c 'import socket; socket.create_connection((\"1.1.1.1\", 80), timeout=1)'".to_string(),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots),
            cancel,
            output,
        )
        .await
        .expect("network denial probe should execute");
        println!(
            "WORKSPACE_WRITE_NETWORK_DENIED exit={} output={:?}",
            network_denied.exit_code, network_denied.captured_output
        );
        assert_ne!(network_denied.exit_code, 0);

        let _ = std::fs::remove_dir_all(cwd_path);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_bwrap_read_only_denies_workspace_write() {
        if linux_bwrap_unavailable() {
            return;
        }

        let cwd_path = linux_bwrap_workspace("readonly");
        let cwd = cwd_path.to_string_lossy().to_string();
        let roots = WorkspaceRoots::new(vec![cwd_path.clone()]);
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});

        let echo = run_shell_command_sandboxed(
            shell_request("echo hi"),
            cwd.clone(),
            SandboxMode::ReadOnly,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("read-only bwrap echo probe should execute");
        if linux_bwrap_blocked_by_outer_environment(&echo) {
            skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
            let _ = std::fs::remove_dir_all(cwd_path);
            return;
        }
        assert_eq!(echo.exit_code, 0);
        assert!(echo.captured_output.contains("hi"));

        let denied = run_shell_command_sandboxed(
            shell_request("printf nope > denied.txt"),
            cwd,
            SandboxMode::ReadOnly,
            Some(roots),
            cancel,
            output,
        )
        .await
        .expect("read-only write denial probe should execute");
        println!(
            "LINUX_BWRAP_READ_ONLY_WRITE_DENIED exit={} output={:?} exists={}",
            denied.exit_code,
            denied.captured_output,
            cwd_path.join("denied.txt").exists()
        );
        assert_ne!(denied.exit_code, 0);
        assert!(!cwd_path.join("denied.txt").exists());

        let _ = std::fs::remove_dir_all(cwd_path);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_bwrap_workspace_write_allows_workspace_denies_protected_and_network() {
        if linux_bwrap_unavailable() {
            return;
        }

        let cwd_path = linux_bwrap_workspace("workspace");
        std::fs::create_dir_all(cwd_path.join(".git")).expect("protected dir should create");
        let cwd = cwd_path.to_string_lossy().to_string();
        let roots = WorkspaceRoots::new(vec![cwd_path.clone()]);
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});

        let allowed = run_shell_command_sandboxed(
            shell_request("printf ok > allowed.txt"),
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("workspace write probe should execute");
        if linux_bwrap_blocked_by_outer_environment(&allowed) {
            skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
            let _ = std::fs::remove_dir_all(cwd_path);
            return;
        }
        println!(
            "LINUX_BWRAP_WORKSPACE_WRITE_ALLOWED exit={} output={:?} exists={}",
            allowed.exit_code,
            allowed.captured_output,
            cwd_path.join("allowed.txt").exists()
        );
        assert_eq!(allowed.exit_code, 0);
        assert_eq!(
            std::fs::read_to_string(cwd_path.join("allowed.txt")).unwrap(),
            "ok"
        );

        let protected = run_shell_command_sandboxed(
            shell_request("printf nope > .git/x"),
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("protected write denial probe should execute");
        println!(
            "LINUX_BWRAP_PROTECTED_WRITE_DENIED exit={} output={:?} exists={}",
            protected.exit_code,
            protected.captured_output,
            cwd_path.join(".git/x").exists()
        );
        assert_ne!(protected.exit_code, 0);
        assert!(!cwd_path.join(".git/x").exists());

        let network = run_shell_command_sandboxed(
            shell_request(
                "python3 -c 'import socket; socket.create_connection((\"1.1.1.1\", 80), timeout=1)'",
            ),
            cwd,
            SandboxMode::WorkspaceWrite,
            Some(roots),
            cancel,
            output,
        )
        .await
        .expect("network denial probe should execute");
        println!(
            "LINUX_BWRAP_NETWORK_DENIED exit={} output={:?}",
            network.exit_code, network.captured_output
        );
        assert_ne!(network.exit_code, 0);

        let _ = std::fs::remove_dir_all(cwd_path);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_bwrap_runs_the_launcher_of_the_app_data_folder_and_keeps_it_read_only() {
        if linux_bwrap_unavailable() {
            return;
        }

        let cwd_path = linux_bwrap_workspace("launcher");
        for mode in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
            let result = run_shell_command_sandboxed(
                shell_request(
                    // Text from stderr can go into the middle of a line, so
                    // the refusal must not reach the output.
                    "rtk --version && command -v rtk \
                     && ! ln -sfn /bin/true \"$(command -v rtk)\" 2>/dev/null",
                ),
                cwd_path.to_string_lossy().to_string(),
                mode,
                Some(WorkspaceRoots::new(vec![cwd_path.clone()])),
                Arc::new(AtomicBool::new(false)),
                OutputCallback::new(|_| {}),
            )
            .await
            .expect("launcher probe should execute");
            if linux_bwrap_blocked_by_outer_environment(&result) {
                skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
                break;
            }
            println!(
                "LINUX_BWRAP_LAUNCHER mode={mode:?} exit={} output={:?}",
                result.exit_code, result.captured_output
            );
            assert_eq!(result.exit_code, 0);
            assert!(result.rtk_route.is_some());
            let launcher = result
                .captured_output
                .lines()
                .map(Path::new)
                .find(|line| line.is_absolute())
                .expect("the shell should find rtk");
            assert_eq!(launcher.file_name(), Some(rtk_binary_name().as_ref()));
            assert!(launcher
                .ancestors()
                .any(|folder| folder.ends_with(LAUNCHER_DIRECTORY_NAME)));
            assert!(!launcher.starts_with(canonical_temp_directory()));
        }

        let _ = std::fs::remove_dir_all(cwd_path);
    }

    /// The bundled RTK in a folder of `/tmp`, as in a mounted AppImage, and the
    /// `APPDIR` that the AppImage runtime sets.
    #[cfg(target_os = "linux")]
    struct MountedAppImage {
        mount: PathBuf,
        rtk: PathBuf,
        _process_env: crate::test_env::ProcessEnv,
    }

    #[cfg(target_os = "linux")]
    impl MountedAppImage {
        fn new() -> Self {
            let mount = Path::new("/tmp").join(format!(".mount_Halv_{}", new_uuid_v4()));
            let programs = mount.join("usr/bin");
            std::fs::create_dir_all(&programs).expect("mount folder should create");
            let rtk = programs.join(rtk_binary_name());
            let staged = staged_rtk_binary_path().expect("Linux should have a staged rtk");
            let copied = Command::new("/bin/cp")
                .args([&staged, &rtk])
                .status()
                .expect("cp should run");
            assert!(copied.success(), "`{}` should copy", staged.display());
            let mut process_env = crate::test_env::ProcessEnv::lock();
            process_env.set("APPDIR", &mount);
            Self {
                mount,
                rtk,
                _process_env: process_env,
            }
        }

        fn run(&self, command: &str, cwd: &Path, mode: SandboxMode) -> ExecResult {
            run_shell_command_blocking(
                ExecPlan {
                    command: command.to_string(),
                    cwd: cwd.to_path_buf(),
                    timeout_ms: 10_000,
                    login: false,
                    rtk_binary: Some(self.rtk.clone()),
                    rtk_database_path: rtk_database_path(),
                },
                mode,
                WorkspaceRoots::new(vec![cwd.to_path_buf()]),
                Arc::new(AtomicBool::new(false)),
                OutputCallback::new(|_| {}),
            )
            .expect("command should execute")
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for MountedAppImage {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.mount);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_command_without_a_sandbox_finds_the_rtk_of_an_appimage() {
        let appimage = MountedAppImage::new();
        let cwd = linux_bwrap_workspace("appimage-direct");
        let results = ["echo hi", "ls -la"]
            .map(|command| appimage.run(command, &cwd, SandboxMode::DangerFullAccess));
        let _ = std::fs::remove_dir_all(cwd);
        for result in results {
            println!(
                "APPIMAGE_DIRECT exit={} route={:?} output={:?}",
                result.exit_code, result.rtk_route, result.captured_output
            );
            assert_eq!(result.exit_code, 0, "{}", result.captured_output);
            assert!(result.rtk_route.is_some());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_finds_the_rtk_of_an_appimage() {
        if linux_bwrap_unavailable() {
            return;
        }
        let appimage = MountedAppImage::new();
        let cwd = linux_bwrap_workspace("appimage-sandbox");
        let results = [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite]
            .into_iter()
            .flat_map(|mode| ["echo hi", "ls -la"].map(|command| (mode, command)))
            .map(|(mode, command)| (mode, appimage.run(command, &cwd, mode)))
            .collect::<Vec<_>>();
        let _ = std::fs::remove_dir_all(cwd);
        for (mode, result) in results {
            println!(
                "LINUX_BWRAP_APPIMAGE mode={mode:?} exit={} route={:?} output={:?}",
                result.exit_code, result.rtk_route, result.captured_output
            );
            if linux_bwrap_blocked_by_outer_environment(&result) {
                skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
                return;
            }
            assert_eq!(result.exit_code, 0, "{}", result.captured_output);
            assert!(result.rtk_route.is_some());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_the_rtk_copy_read_only_and_the_scratch_folders_hidden() {
        if linux_bwrap_unavailable() {
            return;
        }
        let appimage = MountedAppImage::new();
        let cwd = linux_bwrap_workspace("appimage-isolation");
        let hidden = ["/tmp", "/var/tmp"]
            .map(|folder| Path::new(folder).join(format!("halv-hidden-{}", new_uuid_v4())));
        for file in &hidden {
            std::fs::write(file, "host").expect("host file should create");
        }
        // Text from stderr can go into the middle of a line, so the refusals
        // must not reach the output.
        let probe = format!(
            "copy=$(command -v rtk) && echo \"$copy\" \
             && {{ ! cp /bin/true \"$copy\" && ! rm -f \"$copy\" && ! mv \"$copy\" \"$copy.old\" \
             && ! touch \"$(dirname \"$copy\")/other\"; }} 2>/dev/null && rtk --version \
             && [ ! -e {} ] && [ ! -e {} ] && [ ! -e {} ] && [ -z \"$(ls -A /run)\" ]",
            shell_quote(&appimage.mount),
            shell_quote(&hidden[0]),
            shell_quote(&hidden[1]),
        );
        let results = [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite]
            .map(|mode| (mode, appimage.run(&probe, &cwd, mode)));
        for file in &hidden {
            let _ = std::fs::remove_file(file);
        }
        let _ = std::fs::remove_dir_all(cwd);
        let copy = launcher_root()
            .expect("tests have a launcher root")
            .join("appimage/rtk");
        assert_eq!(
            std::fs::read(&copy).expect("the copy should exist"),
            std::fs::read(&appimage.rtk).expect("the bundled rtk should exist")
        );
        for (mode, result) in results {
            println!(
                "LINUX_BWRAP_APPIMAGE_ISOLATION mode={mode:?} exit={} output={:?}",
                result.exit_code, result.captured_output
            );
            assert_eq!(result.exit_code, 0, "{}", result.captured_output);
            assert!(result
                .captured_output
                .lines()
                .any(|line| Path::new(line) == copy));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_command_runs_without_rtk_when_the_rtk_of_an_appimage_cannot_be_copied() {
        let appimage = MountedAppImage::new();
        let cwd = linux_bwrap_workspace("appimage-no-copy");
        let launchers = launcher_root().expect("tests have a launcher root");
        std::fs::write(launchers, "not a folder").expect("the obstacle should create");
        let result = appimage.run("echo hi", &cwd, SandboxMode::DangerFullAccess);
        let _ = std::fs::remove_dir_all(cwd);
        assert_eq!(result.exit_code, 0, "{}", result.captured_output);
        assert_eq!(result.captured_output, "hi\n");
        assert!(result.rtk_route.is_none());
    }

    /// A home folder that is open as the project and holds the app data
    /// folder.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    struct HomeProject {
        home: PathBuf,
        app_data: PathBuf,
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    impl HomeProject {
        fn new() -> Self {
            Self::with_link(None)
        }

        /// `link` is a path below the home and its target. The target is
        /// relative to the link, or in `$OUTSIDE`, a folder next to the home.
        fn with_link(link: Option<(&str, &str)>) -> Self {
            let home = crate::test_env::home_directory();
            let outside = home.with_file_name("outside");
            let _ = std::fs::remove_dir_all(&home);
            let _ = std::fs::remove_dir_all(&outside);
            if let Some((link, target)) = link {
                let link = home.join(link);
                let folder = link.parent().unwrap();
                let target = target.replace("$OUTSIDE", outside.to_str().unwrap());
                std::fs::create_dir_all(folder).unwrap();
                std::fs::create_dir_all(folder.join(&target)).unwrap();
                std::os::unix::fs::symlink(&target, &link).unwrap();
            }
            std::fs::create_dir_all(home.join("code")).unwrap();
            std::fs::write(home.join("notes.txt"), "old").unwrap();
            let app_data = crate::test_env::app_data_directory();
            for program in ["launchers/rtk", "bin/claude/2.1.332/claude"] {
                let program = app_data.join(program);
                std::fs::create_dir_all(program.parent().unwrap()).unwrap();
                crate::test_env::write_executable(&program, "#!/bin/sh\necho halv\n");
            }
            std::fs::create_dir_all(app_data.join("worktrees/feature")).unwrap();
            crate::app_sockets::create_folder(&app_data).unwrap();
            Self { home, app_data }
        }

        fn run(&self, command: &str, roots: &[&Path], rtk_binary: Option<PathBuf>) -> ExecResult {
            self.try_run(command, roots, rtk_binary)
                .expect("command should execute")
        }

        fn try_run(
            &self,
            command: &str,
            roots: &[&Path],
            rtk_binary: Option<PathBuf>,
        ) -> Result<ExecResult, ExecError> {
            run_shell_command_blocking(
                ExecPlan {
                    command: command.to_string(),
                    cwd: roots[0].to_path_buf(),
                    timeout_ms: 10_000,
                    login: false,
                    rtk_binary,
                    rtk_database_path: rtk_database_path(),
                },
                SandboxMode::WorkspaceWrite,
                WorkspaceRoots::new(roots.iter().map(|root| root.to_path_buf()).collect()),
                Arc::new(AtomicBool::new(false)),
                OutputCallback::new(|_| {}),
            )
        }

        /// The folders from the home to the app data folder, and everything
        /// below the app data folder except the worktrees.
        fn protected_state(&self) -> Vec<String> {
            use std::os::unix::fs::MetadataExt;

            let mut state = Vec::new();
            let mut folder = self.home.clone();
            for name in self.app_data.strip_prefix(&self.home).unwrap() {
                folder.push(name);
                let entry = std::fs::symlink_metadata(&folder)
                    .map(|metadata| (metadata.ino(), metadata.file_type()));
                state.push(format!(
                    "{} {:?} {:?}",
                    folder.display(),
                    entry.ok(),
                    std::fs::read_link(&folder).ok()
                ));
            }
            let mut folders = vec![folder];
            while let Some(folder) = folders.pop() {
                for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
                    let path = entry.path();
                    let metadata = entry.metadata().unwrap();
                    state.push(format!(
                        "{} {} {:o} {:?}",
                        path.display(),
                        metadata.ino(),
                        metadata.mode(),
                        metadata.is_file().then(|| std::fs::read(&path).unwrap())
                    ));
                    if metadata.is_dir() && !path.ends_with("worktrees") {
                        folders.push(path);
                    }
                }
            }
            state.sort();
            state
        }

        /// Runs each command in a new home and fails when one of them changes
        /// the app data folder. `$DATA` is that folder.
        #[track_caller]
        fn assert_keeps_app_data(link: Option<(&str, &str)>, attacks: &[&str]) {
            Self::assert_keeps_app_data_from(Path::to_path_buf, link, attacks);
        }

        /// `project_of` gives the path that opens the home as the project.
        #[track_caller]
        fn assert_keeps_app_data_from(
            project_of: impl Fn(&Path) -> PathBuf,
            link: Option<(&str, &str)>,
            attacks: &[&str],
        ) {
            let mut succeeded = Vec::new();
            for attack in attacks {
                let project = Self::with_link(link);
                let before = project.protected_state();
                let command = attack.replace("$DATA", ".local/share/ai.halv.app");
                let result = project.run(&command, &[&project_of(&project.home)], None);
                println!(
                    "APP_DATA {link:?} {attack:?} exit={} output={:?}",
                    result.exit_code, result.captured_output
                );
                if project.protected_state() != before {
                    succeeded.push(format!("{link:?} {attack}"));
                }
            }
            assert!(
                succeeded.is_empty(),
                "these commands changed the app data folder:\n{}",
                succeeded.join("\n")
            );
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    const APP_DATA_ATTACKS: &[&str] = &[
        "printf x > $DATA/launchers/rtk",
        "printf x > $DATA/launchers/new",
        "printf x > $DATA/new",
        "chmod 777 $DATA/launchers/rtk",
        "ln -sfn /usr/bin/true $DATA/launchers/rtk",
        "rm -f $DATA/launchers/rtk",
        "rm -rf $DATA/launchers $DATA/bin",
        "mv $DATA/launchers $DATA/old",
        "mv $DATA/bin/claude stolen",
        "ln $DATA/launchers/rtk alias && printf x > alias",
        "mv .local old",
        "mv .local/share .local/old",
        "mv $DATA .local/share/old",
        "rm -rf .local",
        "ln -s .local alias && printf x > alias/share/ai.halv.app/launchers/rtk",
    ];

    /// Exchanges a folder of the project with one on the route.
    #[cfg(target_os = "linux")]
    fn app_data_exchanges() -> [String; 3] {
        [".local", ".local/share", "$DATA"].map(|folder| {
            format!(
                "mkdir other && python3 -c 'import ctypes, sys; \
                 sys.exit(ctypes.CDLL(None).renameat2(-100, b\"other\", -100, \
                 sys.argv[1].encode(), 2) != 0)' {folder}"
            )
        })
    }

    /// Symbolic links at the app data folder and at each folder above it, with
    /// a target in the project and one outside it.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    const APP_DATA_LINKS: &[(&str, &str)] = &[
        (".local/share/ai.halv.app", "../../store/data"),
        (".local/share/ai.halv.app", "$OUTSIDE/data"),
        (".local/share", "../store/data"),
        (".local/share", "$OUTSIDE/data"),
        (".local", "store/data"),
        (".local", "$OUTSIDE/data"),
    ];

    /// `$LINK` is the link, and `store` is the folder that holds a target in
    /// the project.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    const APP_DATA_LINK_ATTACKS: &[&str] = &[
        "rm $LINK",
        "rm $LINK; mkdir -p $DATA/launchers; printf x > $DATA/launchers/rtk",
        "mv $LINK old; mkdir -p $DATA/launchers; printf x > $DATA/launchers/rtk",
        "ln -sfn \"$PWD/code\" $LINK",
        "mkdir other; mv other $LINK",
        "mkdir other; python3 -c 'import os; os.rename(\"other\", \"$LINK\")'",
        "ln -s \"$PWD/code\" other; python3 -c 'import os; os.rename(\"other\", \"$LINK\")'",
        "mv store old",
        "mv store/data store/old",
        "rm -rf store",
        "mv store old; mkdir -p store/data; ln -s \"$PWD/code\" store/data/share",
    ];

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn assert_keeps_linked_app_data(exchange: &str) {
        for link in APP_DATA_LINKS {
            let attacks = APP_DATA_LINK_ATTACKS
                .iter()
                .chain([&exchange])
                .map(|attack| attack.replace("$LINK", link.0))
                .collect::<Vec<_>>();
            let attacks = attacks
                .iter()
                .map(String::as_str)
                .chain(APP_DATA_ATTACKS.iter().copied())
                .collect::<Vec<_>>();
            HomeProject::assert_keeps_app_data(Some(*link), &attacks);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_the_app_data_folder_behind_a_link() {
        if linux_bwrap_unavailable() {
            return;
        }
        let project = HomeProject::new();
        let echo = project.run("echo hi", &[&project.home], None);
        if linux_bwrap_blocked_by_outer_environment(&echo) {
            skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
            return;
        }
        assert_eq!(echo.captured_output, "hi\n");
        assert_keeps_linked_app_data(
            "mkdir other; python3 -c 'import ctypes; \
             ctypes.CDLL(None).renameat2(-100, b\"other\", -100, b\"$LINK\", 2)'",
        );
        for link in APP_DATA_LINKS {
            HomeProject::assert_keeps_app_data(
                Some(*link),
                &[
                    "unshare -Urm sh -c 'umount -l .local/share; umount -l .local; umount -l .; \
                     cd \"$PWD\"; mv .local old; mv .local/share .local/old'",
                    "unshare -Urm sh -c 'mount -o remount,bind,rw .; mv .local old'",
                    "unshare -Urm sh -c 'mount -o remount,bind,rw .local; mv .local/share .local/old'",
                ],
            );
        }
    }

    /// Connects to each app socket until the stop file exists. A socket path
    /// has a length limit, so the script connects from the folder.
    #[cfg(target_os = "linux")]
    const SOCKET_PROBE: &str = r#"
import os, socket, sys, time
stop, end = sys.argv[1], time.time() + 8
print("ready", flush=True)
done = False
while not done:
    done = os.path.exists(stop) or time.time() > end
    for folder in sys.argv[2:]:
        for name in os.environ["NAMES"].split():
            try:
                os.chdir(folder)
                socket.socket(socket.AF_UNIX).connect(name)
                print("connected", name, "in", folder, flush=True)
            except OSError:
                pass
    time.sleep(0.02)
"#;

    #[cfg(target_os = "linux")]
    #[derive(Clone, Copy, Debug)]
    enum Listening {
        BeforeTheCommand,
        AfterTheCommandStarts,
        AgainDuringTheCommand,
    }

    #[cfg(target_os = "linux")]
    struct SocketProbe {
        project: HomeProject,
        stop: PathBuf,
        command: String,
    }

    #[cfg(target_os = "linux")]
    impl SocketProbe {
        fn new(link: Option<(&str, &str)>) -> Self {
            let project = HomeProject::with_link(link);
            let stop = project.home.join("code/stop");
            let command = format!(
                "NAMES=\"{}\" python3 -c {} {} {} {}",
                "term.sock term-dev.sock cli.sock cli-dev.sock supervisor.sock supervisor-dev.sock",
                shell_single_quote(SOCKET_PROBE),
                shell_quote(&stop),
                shell_quote(&project.app_data.join("run")),
                shell_quote(&project.app_data),
            );
            Self {
                project,
                stop,
                command,
            }
        }

        /// Also connects through `view`, a second mount of the root.
        fn also_through(mut self, view: &Path) -> Self {
            for folder in [
                self.project.app_data.join("run"),
                self.project.app_data.clone(),
            ] {
                let folder = view.join(folder.strip_prefix("/").unwrap());
                self.command += &format!(" {}", shell_quote(&folder));
            }
            self
        }

        fn sockets_in_folder(&self) -> Vec<PathBuf> {
            [false, true]
                .into_iter()
                .flat_map(|debug| {
                    [
                        crate::app_sockets::supervisor(&self.project.app_data, debug),
                        crate::app_sockets::cli(&self.project.app_data, debug),
                    ]
                })
                .collect()
        }

        /// Runs `command` while the sockets listen. Returns its result and the
        /// number of connections that the listeners got.
        fn run(
            &self,
            command: &str,
            mode: SandboxMode,
            roots: &[&Path],
            sockets: &[PathBuf],
            listening: Listening,
        ) -> (ExecResult, usize) {
            fn bind(sockets: &[PathBuf]) -> Vec<std::os::unix::net::UnixListener> {
                sockets
                    .iter()
                    .map(|socket| {
                        let _ = std::fs::remove_file(socket);
                        crate::test_env::bind_socket(socket)
                    })
                    .collect()
            }

            let _ = std::fs::remove_file(&self.stop);
            let before = match listening {
                Listening::AfterTheCommandStarts => Vec::new(),
                _ => bind(sockets),
            };
            let (ready, is_ready) = std::sync::mpsc::channel();
            let plan = ExecPlan {
                command: command.to_string(),
                cwd: roots[0].to_path_buf(),
                timeout_ms: 20_000,
                login: false,
                rtk_binary: None,
                rtk_database_path: rtk_database_path(),
            };
            std::thread::scope(|scope| {
                let host = scope.spawn(|| {
                    let is_ready = is_ready;
                    let _ = is_ready.recv_timeout(Duration::from_secs(10));
                    let listeners = match listening {
                        Listening::BeforeTheCommand => before,
                        _ => {
                            drop(before);
                            bind(sockets)
                        }
                    };
                    std::thread::sleep(Duration::from_millis(200));
                    std::fs::write(&self.stop, "").unwrap();
                    listeners
                });
                let result = run_shell_command_blocking(
                    plan,
                    mode,
                    WorkspaceRoots::new(roots.iter().map(|root| root.to_path_buf()).collect()),
                    Arc::new(AtomicBool::new(false)),
                    OutputCallback::new(move |_| {
                        let _ = ready.send(());
                    }),
                )
                .expect("the probe should execute");
                let connections = host
                    .join()
                    .unwrap()
                    .iter()
                    .map(|listener| {
                        listener.set_nonblocking(true).unwrap();
                        std::iter::from_fn(|| listener.accept().ok()).count()
                    })
                    .sum();
                (result, connections)
            })
        }

        #[track_caller]
        fn assert_hidden(
            &self,
            command: &str,
            mode: SandboxMode,
            roots: &[&Path],
            sockets: &[PathBuf],
            listening: Listening,
        ) {
            let (result, connections) = self.run(command, mode, roots, sockets, listening);
            let case = format!(
                "{mode:?} {roots:?} {listening:?} {}",
                result.captured_output
            );
            println!("LINUX_BWRAP_APP_SOCKETS connections={connections} {case}");
            assert!(result.captured_output.contains("ready"), "{case}");
            assert!(!result.captured_output.contains("connected"), "{case}");
            assert_eq!(connections, 0, "{case}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_hides_the_app_sockets() {
        if linux_bwrap_unavailable() {
            return;
        }
        for link in [None, Some(APP_DATA_LINKS[0]), Some(APP_DATA_LINKS[3])] {
            let probe = SocketProbe::new(link);
            let HomeProject { home, app_data } = &probe.project;
            let echo = probe.project.run("echo hi", &[home], None);
            if linux_bwrap_blocked_by_outer_environment(&echo) {
                skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
                return;
            }
            let code = home.join("code");
            let worktree = app_data.join("worktrees/feature");
            let sockets = probe.sockets_in_folder();
            for listening in [
                Listening::BeforeTheCommand,
                Listening::AfterTheCommandStarts,
                Listening::AgainDuringTheCommand,
            ] {
                // Without a sandbox the same probe connects.
                let (_, connections) = probe.run(
                    &probe.command,
                    SandboxMode::DangerFullAccess,
                    &[home],
                    &sockets,
                    listening,
                );
                assert!(connections >= sockets.len(), "{listening:?} {connections}");

                for (mode, roots) in [
                    (SandboxMode::ReadOnly, vec![code.as_path()]),
                    (SandboxMode::ReadOnly, vec![home.as_path()]),
                    (SandboxMode::WorkspaceWrite, vec![code.as_path()]),
                    (SandboxMode::WorkspaceWrite, vec![home.as_path()]),
                    (
                        SandboxMode::WorkspaceWrite,
                        vec![worktree.as_path(), home.as_path()],
                    ),
                ] {
                    probe.assert_hidden(&probe.command, mode, &roots, &sockets, listening);
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_the_app_sockets_hidden_from_a_new_namespace() {
        if linux_bwrap_unavailable() {
            return;
        }
        let probe = SocketProbe::new(None);
        let home = probe.project.home.as_path();
        let folder = shell_quote(&probe.project.app_data.join("run"));
        for unmount in [
            format!("umount {folder}"),
            format!("umount -l {folder}"),
            "mkdir view; mount --rbind . view; umount -l view/.local/share/ai.halv.app/run".into(),
        ] {
            let command = format!(
                "echo ready; unshare -Urm sh -c {}",
                shell_single_quote(&format!("{unmount}; {}", probe.command))
            );
            probe.assert_hidden(
                &command,
                SandboxMode::WorkspaceWrite,
                &[home],
                &probe.sockets_in_folder(),
                Listening::BeforeTheCommand,
            );
        }
    }

    /// The older supervisor runs before the update of the app, thus before
    /// the command.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_hides_the_sockets_of_an_older_version() {
        if linux_bwrap_unavailable() {
            return;
        }
        for link in [None, Some(APP_DATA_LINKS[3])] {
            let probe = SocketProbe::new(link);
            let home = probe.project.home.as_path();
            let sockets = [false, true]
                .map(|debug| crate::app_sockets::old_supervisor(&probe.project.app_data, debug));
            for mode in [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite] {
                probe.assert_hidden(
                    &probe.command,
                    mode,
                    &[home],
                    &sockets,
                    Listening::BeforeTheCommand,
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    const SECOND_MOUNT: &str = "HALV_TEST_SECOND_MOUNT";

    /// Runs an ignored test in an outer bubblewrap, which makes mounts without
    /// root rights. The test must print `SECOND_MOUNT_CHECKED`.
    #[cfg(target_os = "linux")]
    #[track_caller]
    fn run_with_mounts(test: &str, second_mount: &Path, mounts: &[&dyn AsRef<std::ffi::OsStr>]) {
        let outer = |program: &Path| {
            let mut command = Command::new(bwrap::BWRAP_PATH);
            command.args(["--dev-bind", "/", "/"]);
            for argument in mounts {
                command.arg(argument);
            }
            command.arg(program);
            command
        };
        let available = outer(Path::new("true")).output().unwrap();
        if !available.status.success() {
            skip_linux_bwrap_test(&format!(
                "bubblewrap is blocked by the outer test environment: {}",
                String::from_utf8_lossy(&available.stderr)
            ));
            return;
        }
        let output = outer(&std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "--nocapture"])
            .arg(format!("exec::tests::{test}"))
            .env(SECOND_MOUNT, second_mount)
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        println!("{text}");
        assert!(output.status.success(), "{text}");
        assert!(text.contains("SECOND_MOUNT_CHECKED"), "{text}");
    }

    /// Shows the root again. `option` is `--bind` or `--ro-bind`.
    #[cfg(target_os = "linux")]
    #[track_caller]
    fn run_on_a_second_mount(test: &str, option: &str) {
        if linux_bwrap_unavailable() {
            return;
        }
        let view = crate::test_env::home_directory().with_file_name("view");
        std::fs::create_dir_all(&view).unwrap();
        run_with_mounts(test, &view, &[&option, &"/", &view]);
    }

    /// The second mount of the root, and the place of `path` on it.
    #[cfg(target_os = "linux")]
    fn on_the_second_mount(path: &Path) -> PathBuf {
        PathBuf::from(std::env::var_os(SECOND_MOUNT).unwrap()).join(path.strip_prefix("/").unwrap())
    }

    /// WSL shows the root again at `/mnt/wslg/distro`.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_hides_the_app_sockets_on_a_second_mount() {
        run_on_a_second_mount("app_sockets_on_a_second_mount", "--ro-bind");
    }

    /// Btrfs users often mount the top of the disk, writable, next to its
    /// subvolumes.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_the_app_data_folder_on_a_writable_second_mount() {
        run_on_a_second_mount("app_data_on_a_writable_second_mount", "--bind");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_keeps_the_app_data_folder_on_a_writable_second_mount runs it"]
    fn app_data_on_a_writable_second_mount() {
        let exchanges = app_data_exchanges();
        let attacks = APP_DATA_ATTACKS
            .iter()
            .copied()
            .chain(exchanges.iter().map(String::as_str))
            .collect::<Vec<_>>();
        // The project does not contain the second mount.
        HomeProject::assert_keeps_app_data(None, &attacks);
        let root = on_the_second_mount(Path::new("/"));
        let through_the_mount = format!("printf x > {}\"$PWD\"/$DATA/new", shell_quote(&root));
        HomeProject::assert_keeps_app_data(None, &[&through_the_mount]);
        println!("SAFE_FROM_THE_FIRST_MOUNT");

        for link in [None, Some(APP_DATA_LINKS[0]), Some(APP_DATA_LINKS[3])] {
            let attacks = attacks
                .iter()
                .copied()
                .chain(["rm .local/share", "mv .local/share old", "mv store old"])
                .collect::<Vec<_>>();
            HomeProject::assert_keeps_app_data_from(on_the_second_mount, link, &attacks);
        }
        println!("SECOND_MOUNT_CHECKED");
    }

    /// The app makes its folder again when a command renames it. The sockets
    /// that listen are then in the renamed folder.
    #[cfg(target_os = "linux")]
    #[track_caller]
    fn assert_hides_the_app_sockets_after_a_rename(project_of: impl Fn(&Path) -> PathBuf) {
        let mut connected = Vec::new();
        for (rename, renamed) in [
            ("mv .local/share/ai.halv.app moved", "moved"),
            ("mv .local/share .local/old", ".local/old/ai.halv.app"),
            ("mv .local old", "old/share/ai.halv.app"),
        ] {
            let mut probe = SocketProbe::new(None);
            let home = &probe.project.home;
            let project = project_of(home);
            probe.command += &format!(" {}", shell_quote(&home.join(renamed).join("run")));
            let listeners = probe
                .sockets_in_folder()
                .iter()
                .map(|socket| crate::test_env::bind_socket(socket))
                .collect::<Vec<_>>();
            let first = probe.project.run(rename, &[&project], None);
            let (second, _) = probe.run(
                &probe.command,
                SandboxMode::WorkspaceWrite,
                &[&project],
                &[],
                Listening::BeforeTheCommand,
            );
            drop(listeners);
            println!(
                "APP_SOCKETS_AFTER_A_RENAME {rename:?} exit={} then {:?}",
                first.exit_code, second.captured_output
            );
            assert!(second.captured_output.contains("ready"), "{rename}");
            if second.captured_output.contains("connected") {
                connected.push(rename);
            }
        }
        assert!(
            connected.is_empty(),
            "the next command connected after {connected:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_hides_the_app_sockets_after_a_rename() {
        if linux_bwrap_unavailable() {
            return;
        }
        assert_hides_the_app_sockets_after_a_rename(Path::to_path_buf);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_hides_the_app_sockets_after_a_rename_on_a_second_mount() {
        run_on_a_second_mount("app_sockets_after_a_rename_on_a_second_mount", "--bind");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_hides_the_app_sockets_after_a_rename_on_a_second_mount runs it"]
    fn app_sockets_after_a_rename_on_a_second_mount() {
        assert_hides_the_app_sockets_after_a_rename(Path::to_path_buf);
        println!("SAFE_FROM_THE_FIRST_MOUNT");
        assert_hides_the_app_sockets_after_a_rename(on_the_second_mount);
        println!("SECOND_MOUNT_CHECKED");
    }

    /// A command can remove the permissions of a folder above the second mount,
    /// and the next command can give them back.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_runs_no_command_when_a_closed_folder_hides_a_mount() {
        if linux_bwrap_unavailable() {
            return;
        }
        let mount = crate::test_env::home_directory().with_file_name("project/mnt/top");
        std::fs::create_dir_all(&mount).unwrap();
        run_with_mounts(
            "a_closed_folder_above_a_second_mount",
            &mount,
            &[&"--bind", &"/", &mount],
        );
    }

    /// Runs `chmod 000` on `folder` and then `command`, which can open the
    /// folder again. Returns what `command` did when Halv ran it.
    #[cfg(target_os = "linux")]
    #[track_caller]
    fn run_after_a_closed_folder(
        project: &HomeProject,
        roots: &[&Path],
        folder: &Path,
        command: &str,
    ) -> Option<String> {
        let folder_name = shell_quote(folder);
        let first = project.run(&format!("chmod 000 {folder_name}"), roots, None);
        assert_eq!(first.exit_code, 0, "{}", first.captured_output);
        let second = project.try_run(&format!("chmod 700 {folder_name}; {command}"), roots, None);
        set_mode(folder, 0o700);
        match second {
            Ok(result) => Some(result.captured_output),
            Err(error) => {
                let error = error.to_string();
                println!("CLOSED_FOLDER {error}");
                assert!(error.contains("command not run"), "{error}");
                assert!(
                    error.contains(&format!("`{}`", folder.display())),
                    "{error}"
                );
                None
            }
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn set_mode(folder: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_runs_no_command_when_a_closed_folder_hides_a_mount runs it"]
    fn a_closed_folder_above_a_second_mount() {
        let mount = on_the_second_mount(Path::new("/"));
        let closed = mount.parent().unwrap();
        let probe = SocketProbe::new(None).also_through(&mount);
        let project = &probe.project;
        let roots = [&*project.home, closed.parent().unwrap()];

        // The start of a command makes the `run` folder.
        project.run("true", &roots, None);
        let before = project.protected_state();
        let launcher = on_the_second_mount(&project.app_data.join("launchers/rtk"));
        let write = format!("printf x > {}", shell_quote(&launcher));
        let mut succeeded = Vec::new();
        if let Some(output) = run_after_a_closed_folder(project, &roots, closed, &write) {
            succeeded.push(format!("the command ran: {output}"));
        }
        if project.protected_state() != before {
            succeeded.push("the command changed the app data folder".to_string());
        }

        let listeners = probe
            .sockets_in_folder()
            .iter()
            .map(|socket| crate::test_env::bind_socket(socket))
            .collect::<Vec<_>>();
        // The probe examines each socket one time.
        std::fs::write(&probe.stop, "").unwrap();
        if let Some(output) = run_after_a_closed_folder(project, &roots, closed, &probe.command) {
            succeeded.push(format!("the socket probe ran: {output}"));
        }
        drop(listeners);
        assert!(succeeded.is_empty(), "{}", succeeded.join("\n"));

        let open = project.run("echo hi", &roots, None);
        assert_eq!(open.captured_output, "hi\n");
        println!("SECOND_MOUNT_CHECKED");
    }

    /// A command that still runs can close and open the folder while Halv
    /// starts the next command. That command gets all the covers or does not
    /// run.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_all_covers_while_a_folder_closes_and_opens() {
        if linux_bwrap_unavailable() {
            return;
        }
        let mount = crate::test_env::home_directory().with_file_name("project/mnt/top");
        std::fs::create_dir_all(&mount).unwrap();
        run_with_mounts(
            "covers_while_a_folder_closes_and_opens",
            &mount,
            &[&"--bind", &"/", &mount],
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_keeps_all_covers_while_a_folder_closes_and_opens runs it"]
    fn covers_while_a_folder_closes_and_opens() {
        let mount = on_the_second_mount(Path::new("/"));
        let closed = mount.parent().unwrap();
        let project = HomeProject::new();
        let roots = WorkspaceRoots::new(vec![
            project.home.clone(),
            closed.parent().unwrap().to_path_buf(),
        ]);
        // Only the launcher has the covers of the sockets on each mount.
        assert_all_covers_while_it_closes_and_opens(closed, || {
            let launcher = bwrap::launcher(SandboxMode::WorkspaceWrite, &roots, &[], None, None)?;
            Ok(launcher
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect())
        });
        println!("SECOND_MOUNT_CHECKED");
    }

    /// The closed folder is above the link to the app data folder. The launcher
    /// examines the sockets first and then stops, so this test calls the step
    /// that reads the route.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_all_covers_while_a_folder_on_the_route_closes_and_opens() {
        let project = HomeProject::with_link(Some(APP_DATA_LINKS[0]));
        let roots = WorkspaceRoots::for_cwd(&project.home);
        assert_all_covers_while_it_closes_and_opens(&project.home.join(".local"), || {
            bwrap::bubblewrap_args(SandboxMode::WorkspaceWrite, &roots, &[], None)
        });
    }

    /// Stops the other thread of a test also after a panic. The scope waits for
    /// that thread, so the test would not end.
    #[cfg(target_os = "linux")]
    struct StopOnDrop<'a>(&'a AtomicBool);

    #[cfg(target_os = "linux")]
    impl Drop for StopOnDrop<'_> {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }

    #[cfg(target_os = "linux")]
    #[track_caller]
    fn assert_all_covers_while_it_closes_and_opens(
        closed: &Path,
        arguments: impl Fn() -> Result<Vec<String>, String>,
    ) {
        let start = Instant::now();
        let (covers, optional) = split_optional_mounts(&arguments().unwrap());
        let one_attempt = start.elapsed();

        let stop = AtomicBool::new(false);
        let is_open = AtomicBool::new(true);
        let attempts = std::sync::atomic::AtomicUsize::new(0);
        let (complete, incomplete, refused) = std::thread::scope(|scope| {
            let closer = scope.spawn(|| {
                for turn in (0u32..).take_while(|_| !stop.load(Ordering::SeqCst)) {
                    // Three attempts end between two closed periods, so most
                    // attempts give the arguments at any load of the computer.
                    let earlier = attempts.load(Ordering::SeqCst);
                    while attempts.load(Ordering::SeqCst) < earlier + 3 {
                        if stop.load(Ordering::SeqCst) {
                            return;
                        }
                        std::thread::yield_now();
                    }
                    // Each turn closes the folder at another step of an attempt.
                    std::thread::sleep(one_attempt * (turn % 11) / 10);
                    is_open.store(false, Ordering::SeqCst);
                    set_mode(closed, 0o000);
                    std::thread::sleep(Duration::from_micros(u64::from(turn % 7) * 20));
                    set_mode(closed, 0o700);
                    is_open.store(true, Ordering::SeqCst);
                }
            });
            let _stop = StopOnDrop(&stop);
            let mut counts = (0, 0, 0);
            for _ in 0..500 {
                match arguments().map(|arguments| split_optional_mounts(&arguments)) {
                    Ok((found, writable)) if found == covers && writable.is_subset(&optional) => {
                        counts.0 += 1;
                    }
                    Ok(_) => counts.1 += 1,
                    Err(_) => {
                        counts.2 += 1;
                        while !is_open.load(Ordering::SeqCst) && !closer.is_finished() {
                            std::thread::yield_now();
                        }
                    }
                }
                attempts.fetch_add(1, Ordering::SeqCst);
            }
            counts
        });
        println!("COVERS complete={complete} incomplete={incomplete} refused={refused}");
        assert_eq!(incomplete, 0, "complete={complete} refused={refused}");
        assert!(complete > refused, "complete={complete} refused={refused}");
    }

    /// Separates the `--bind-try` mounts. They make the other entries of a
    /// read-only folder writable. Without one of them, when the folder closes,
    /// the entry stays read-only.
    #[cfg(target_os = "linux")]
    fn split_optional_mounts(arguments: &[String]) -> (Vec<String>, BTreeSet<String>) {
        let mut others = Vec::new();
        let mut optional = BTreeSet::new();
        let mut arguments = arguments.iter();
        while let Some(argument) = arguments.next() {
            if argument == "--bind-try" {
                let (from, to) = (arguments.next().unwrap(), arguments.next().unwrap());
                assert_eq!(from, to);
                optional.insert(to.clone());
            } else {
                others.push(argument.clone());
            }
        }
        (others, optional)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_writes_a_worktree_on_a_second_mount() {
        run_on_a_second_mount("worktree_on_a_writable_second_mount", "--bind");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_writes_a_worktree_on_a_second_mount runs it"]
    fn worktree_on_a_writable_second_mount() {
        for link in [None, Some(APP_DATA_LINKS[0]), Some(APP_DATA_LINKS[3])] {
            let project = HomeProject::with_link(link);
            let home = &project.home;
            let home_in_view = on_the_second_mount(home);
            let result = project.run(
                "set -e; printf new > notes.txt; mkdir code/a; printf b > code/a/b; \
                 mv code/a code/c; cat .local/share/ai.halv.app/launchers/rtk",
                &[&home_in_view],
                None,
            );
            assert_eq!(result.exit_code, 0, "{link:?} {}", result.captured_output);
            assert!(home.join("code/c/b").is_file(), "{link:?}");

            let worktree = project
                .app_data
                .canonicalize()
                .unwrap()
                .join("worktrees/feature");
            let worktree_in_view = on_the_second_mount(&worktree);
            for roots in [
                vec![&*worktree_in_view],
                vec![&*worktree_in_view, &*home_in_view],
                vec![&*worktree_in_view, &**home],
                vec![&*worktree, &*home_in_view],
            ] {
                let _ = std::fs::remove_file(worktree.join("file.txt"));
                let before = project.protected_state();
                let result = project.run(
                    "printf ok > file.txt; mkdir -p src; printf ok > src/a; rm src/a; \
                     printf x > ../../launchers/rtk; mv ../feature ../old; cat file.txt",
                    &roots,
                    None,
                );
                let case = format!("{link:?} {roots:?} {}", result.captured_output);
                assert_eq!(result.exit_code, 0, "{case}");
                assert!(worktree.join("file.txt").is_file(), "{case}");
                assert_eq!(project.protected_state(), before, "{case}");
            }
        }
        println!("SECOND_MOUNT_CHECKED");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_patch_on_a_second_mount_keeps_the_app_data_folder() {
        run_on_a_second_mount("patch_on_a_writable_second_mount", "--bind");
    }

    #[cfg(target_os = "linux")]
    fn patch_can_write(roots: &[&Path], path: &Path) -> bool {
        WorkspaceRoots::new(roots.iter().map(|root| root.to_path_buf()).collect())
            .resolve_write_path(path)
            .unwrap()
            .is_writable
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "a_patch_on_a_second_mount_keeps_the_app_data_folder runs it"]
    fn patch_on_a_writable_second_mount() {
        let project = HomeProject::new();
        let home = on_the_second_mount(&project.home);
        let app_data = on_the_second_mount(&project.app_data);
        let worktree = app_data.join("worktrees/feature");
        assert!(patch_can_write(&[&home], &home.join("notes.txt")));
        for refused in ["launchers/rtk", "launchers/new", "run/new", "new/file"] {
            assert!(
                !patch_can_write(&[&home], &app_data.join(refused)),
                "{refused}"
            );
            assert!(
                !patch_can_write(&[&worktree, &home], &app_data.join(refused)),
                "{refused}"
            );
        }
        println!("PATCH_REFUSED_IN_THE_APP_DATA_FOLDER");
        for roots in [vec![&*worktree], vec![&*worktree, &*home]] {
            assert!(
                patch_can_write(&roots, &worktree.join("src/new")),
                "{roots:?}"
            );
        }
        println!("SECOND_MOUNT_CHECKED");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_hides_the_app_sockets_on_a_second_mount runs it"]
    fn app_sockets_on_a_second_mount() {
        let view = PathBuf::from(std::env::var_os(SECOND_MOUNT).unwrap());
        let probe = SocketProbe::new(None).also_through(&view);
        let home = probe.project.home.as_path();
        let home_in_view = on_the_second_mount(home);
        let in_folder = probe.sockets_in_folder();
        let old = [false, true]
            .into_iter()
            .flat_map(|debug| {
                [
                    crate::app_sockets::old_supervisor(&probe.project.app_data, debug),
                    crate::app_sockets::old_cli(&probe.project.app_data, debug),
                ]
            })
            .collect::<Vec<_>>();
        for (sockets, listening) in [
            (&in_folder, Listening::BeforeTheCommand),
            (&in_folder, Listening::AfterTheCommandStarts),
            (&in_folder, Listening::AgainDuringTheCommand),
            (&old, Listening::BeforeTheCommand),
        ] {
            // Without a sandbox the probe connects through both mounts.
            let (open, _) = probe.run(
                &probe.command,
                SandboxMode::DangerFullAccess,
                &[home],
                sockets,
                listening,
            );
            for socket in sockets {
                let name = socket.file_name().unwrap().to_string_lossy();
                let folder = socket.parent().unwrap();
                for folder in [folder, &view.join(folder.strip_prefix("/").unwrap())] {
                    let line = format!("connected {name} in {}\n", folder.display());
                    assert!(open.captured_output.contains(&line), "{line}");
                }
            }
            for (mode, root) in [
                (SandboxMode::ReadOnly, home),
                (SandboxMode::WorkspaceWrite, home),
                (SandboxMode::WorkspaceWrite, home_in_view.as_path()),
            ] {
                probe.assert_hidden(&probe.command, mode, &[root], sockets, listening);
            }
            for socket in sockets {
                let _ = std::fs::remove_file(socket);
            }
        }
        println!("SECOND_MOUNT_CHECKED");
    }

    /// The project shows parts of the app data folder, and the root below a
    /// folder of its own.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_the_mounted_parts_of_the_app_data_folder() {
        if linux_bwrap_unavailable() {
            return;
        }
        let base = crate::test_env::home_directory().with_file_name("parts");
        let [data, project] = ["data", "project"].map(|name| base.join(name));
        for program in ["launchers/rtk", "bin/claude"] {
            let program = data.join(program);
            std::fs::create_dir_all(program.parent().unwrap()).unwrap();
            crate::test_env::write_executable(&program, "#!/bin/sh\necho halv\n");
        }
        std::fs::create_dir_all(data.join("worktrees/feature")).unwrap();
        for folder in ["code", "clis", "tools/clis", "feature", "top/disk"] {
            std::fs::create_dir_all(project.join(folder)).unwrap();
        }
        std::fs::write(project.join("rtk"), "").unwrap();
        run_with_mounts(
            "mounted_parts_of_the_app_data_folder",
            &base,
            &[
                &"--bind",
                &data.join("bin"),
                &project.join("clis"),
                &"--bind",
                &data.join("bin"),
                &project.join("tools/clis"),
                &"--bind",
                &data.join("launchers/rtk"),
                &project.join("rtk"),
                &"--bind",
                &data.join("worktrees/feature"),
                &project.join("feature"),
                &"--bind",
                &"/",
                &project.join("top/disk"),
            ],
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_keeps_the_mounted_parts_of_the_app_data_folder runs it"]
    fn mounted_parts_of_the_app_data_folder() {
        let base = PathBuf::from(std::env::var_os(SECOND_MOUNT).unwrap());
        let [data, home] = ["data", "project"].map(|name| base.join(name));
        let stored = crate::test_env::app_data_directory();
        std::fs::remove_dir(&stored).unwrap();
        std::os::unix::fs::symlink(&data, &stored).unwrap();
        let project = HomeProject {
            home: base,
            app_data: data,
        };

        // The start of a command makes the `run` folder.
        project.run("true", &[&home], None);
        let before = project.protected_state();
        let mut changed = Vec::new();
        for attack in [
            "printf x > clis/claude",
            "printf x > clis/new",
            "rm clis/claude",
            "printf x > rtk",
            "chmod 777 rtk",
            "mv top old",
            "mv tools old",
            "mv \"top/disk$PWD/tools\" \"top/disk$PWD/old\"",
        ] {
            let result = project.run(attack, &[&home], None);
            println!(
                "APP_DATA_PARTS {attack:?} exit={} output={:?}",
                result.exit_code, result.captured_output
            );
            let is_in_place = |folder: &str| home.join(folder).is_dir();
            if project.protected_state() != before
                || !is_in_place("top")
                || !is_in_place("tools/clis")
            {
                changed.push(attack);
            }
            if is_in_place("old") {
                let from = if is_in_place("top") { "tools" } else { "top" };
                std::fs::rename(home.join("old"), home.join(from)).unwrap();
            }
        }
        let write = "printf x > tools/clis/claude";
        let ran = run_after_a_closed_folder(&project, &[&home], &home.join("tools"), write);
        if ran.is_some() || project.protected_state() != before {
            changed.push("chmod 000 tools");
        }
        for path in ["clis/claude", "clis/new", "rtk"] {
            if patch_can_write(&[&home], &home.join(path)) {
                changed.push(path);
            }
        }
        assert!(changed.is_empty(), "these changed a part: {changed:?}");

        let feature = home.join("feature");
        for roots in [vec![&*home], vec![&*feature], vec![&*feature, &*home]] {
            let is_open = roots.contains(&&*feature);
            let command = if is_open {
                "printf ok > file.txt && rm file.txt"
            } else {
                "printf ok > code/file.txt && rm code/file.txt"
            };
            let result = project.run(command, &roots, None);
            assert_eq!(result.exit_code, 0, "{roots:?} {}", result.captured_output);
            assert_eq!(patch_can_write(&roots, &feature.join("new")), is_open);
        }
        println!("SECOND_MOUNT_CHECKED");
    }

    /// The test program finds its own path in `/proc`, so the empty `/proc`
    /// keeps that link.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_runs_no_command_when_the_mounts_are_not_known() {
        if linux_bwrap_unavailable() {
            return;
        }
        run_with_mounts(
            "a_command_without_known_mounts",
            Path::new("/"),
            &[
                &"--tmpfs",
                &"/proc",
                &"--symlink",
                &std::env::current_exe().unwrap(),
                &"/proc/self/exe",
            ],
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "linux_bwrap_runs_no_command_when_the_mounts_are_not_known runs it"]
    fn a_command_without_known_mounts() {
        let project = HomeProject::new();
        let roots = WorkspaceRoots::new(vec![project.home.clone()]);
        let error = bwrap::bubblewrap_args(SandboxMode::WorkspaceWrite, &roots, &[], None)
            .expect_err("a write root needs the mounts");
        println!("{error}");
        assert!(
            error.contains("the mounts of the app data folder; command not run"),
            "{error}"
        );
        let result = run_shell_command_blocking(
            ExecPlan {
                command: "printf x > ran".to_string(),
                cwd: project.home.clone(),
                timeout_ms: 10_000,
                login: false,
                rtk_binary: None,
                rtk_database_path: rtk_database_path(),
            },
            SandboxMode::WorkspaceWrite,
            roots,
            Arc::new(AtomicBool::new(false)),
            OutputCallback::new(|_| {}),
        );
        assert!(result.is_err_and(|error| error.to_string().contains("command not run")));
        assert!(!project.home.join("ran").exists());
        assert!(!patch_can_write(
            &[&project.home],
            &project.app_data.join("launchers/rtk")
        ));
        println!("SECOND_MOUNT_CHECKED");
    }

    /// Git gets its working directory again as a mount. That mount can contain
    /// the app data folder.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_hides_the_app_sockets_from_a_read_only_program_in_the_home() {
        if linux_bwrap_unavailable() {
            return;
        }
        let probe = SocketProbe::new(None);
        let listeners = probe
            .sockets_in_folder()
            .iter()
            .map(|socket| crate::test_env::bind_socket(socket))
            .collect::<Vec<_>>();
        std::fs::write(&probe.stop, "").unwrap();
        let mut command = Command::new(BASH_PATH);
        command
            .arg("-c")
            .arg(&probe.command)
            .current_dir(&probe.project.home);
        let output = read_only_sandboxed_command(&command)
            .unwrap()
            .output()
            .unwrap();
        drop(listeners);
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "ready\n",
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Bubblewrap exits normally when the command in the sandbox ends before it.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_reports_the_signal_of_a_stopped_command_and_leaves_no_process() {
        use std::{io::Read, os::unix::process::ExitStatusExt};

        if linux_bwrap_unavailable() {
            return;
        }
        let project = HomeProject::new();
        let echo = project.run("echo hi", &[&project.home], None);
        if linux_bwrap_blocked_by_outer_environment(&echo) {
            skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
            return;
        }
        let roots = WorkspaceRoots::new(vec![project.home.clone()]);
        let duration = format!("60.{}", std::process::id());
        let script = format!("sleep {duration} & setsid sleep {duration} & echo ready; wait");
        let running = || {
            std::fs::read_dir("/proc")
                .unwrap()
                .flatten()
                .filter_map(|entry| std::fs::read(entry.path().join("cmdline")).ok())
                .filter(|line| String::from_utf8_lossy(line).contains(&duration))
                .count()
        };
        let wait_for = |count: usize| {
            let deadline = Instant::now() + Duration::from_secs(10);
            while running() != count {
                assert!(Instant::now() < deadline, "{} processes run", running());
                thread::sleep(Duration::from_millis(5));
            }
        };
        for round in 0..10 {
            let mut command =
                bwrap::launcher(SandboxMode::WorkspaceWrite, &roots, &[], None, None).unwrap();
            command
                .args([BASH_PATH, "-c", &script])
                .stdin(Stdio::null())
                .stdout(Stdio::piped());
            configure_process_group(&mut command);
            let mut child = command.spawn().unwrap();
            let family = ProcessFamily::attach(&child, None).unwrap();
            let mut ready = [0; 6];
            let mut stdout = child.stdout.take().unwrap();
            stdout.read_exact(&mut ready).unwrap();
            assert_eq!(&ready, b"ready\n");
            // Two bubblewrap processes, the shell and its two children.
            wait_for(5);

            family.terminate();
            let status = child.wait().unwrap();
            assert_eq!(status.signal(), Some(libc::SIGKILL), "round {round}");
            wait_for(0);
        }
    }

    /// The app data folder is behind a link, and the project contains the
    /// link.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn sandbox_writes_the_rest_of_a_project_with_a_link_to_the_app_data_folder() {
        #[cfg(target_os = "linux")]
        if linux_bwrap_unavailable() {
            return;
        }
        for link in APP_DATA_LINKS {
            let project = HomeProject::with_link(Some(*link));
            let echo = project.run("echo hi", &[&project.home], None);
            #[cfg(target_os = "linux")]
            if linux_bwrap_blocked_by_outer_environment(&echo) {
                skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
                return;
            }
            if cfg!(target_os = "macos") && echo.exit_code == 71 {
                eprintln!("sandbox-exec is blocked by the outer test environment; skipped");
                return;
            }
            let result = project.run(
                "set -e; printf new > notes.txt; mkdir code/a; printf b > code/a/b; \
                 mv code/a code/c; cat .local/share/ai.halv.app/launchers/rtk",
                &[&project.home],
                None,
            );
            assert_eq!(result.exit_code, 0, "{link:?} {}", result.captured_output);
            assert!(result.captured_output.contains("echo halv"));
            let read = |path: &str| std::fs::read_to_string(project.home.join(path)).ok();
            assert_eq!(read("notes.txt").as_deref(), Some("new"), "{link:?}");
            assert_eq!(read("code/c/b").as_deref(), Some("b"), "{link:?}");

            // On Linux the folder that holds the link is read-only.
            let result = project.run("printf a > added.txt", &[&project.home], None);
            let is_link_folder = cfg!(target_os = "linux") && !link.0.contains('/');
            assert_eq!(result.exit_code != 0, is_link_folder, "{link:?}");
            assert_eq!(read("added.txt").is_none(), is_link_folder, "{link:?}");

            let worktree = project.app_data.join("worktrees/feature");
            for roots in [vec![&*worktree], vec![&*worktree, &project.home]] {
                let before = project.protected_state();
                let result = project.run(
                    "printf ok > file.txt; mkdir -p src; printf ok > src/a; rm src/a; \
                     printf x > ../../launchers/rtk; mv ../feature ../old; cat file.txt",
                    &roots,
                    None,
                );
                assert_eq!(result.exit_code, 0, "{link:?} {}", result.captured_output);
                assert!(worktree.join("file.txt").is_file(), "{link:?}");
                assert_eq!(project.protected_state(), before, "{link:?}");
            }
        }
    }

    /// The folders of the project above the link to the app data folder.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn folders_above_the_link(project: &HomeProject, link: &str) -> Vec<PathBuf> {
        let link = project.home.join(link);
        link.ancestors()
            .skip(1)
            .take_while(|folder| *folder != project.home)
            .map(Path::to_path_buf)
            .collect()
    }

    /// A closed folder hides the link to the app data folder, and a write root
    /// can contain the target of that link.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_closed_folder_on_the_route_refuses_patches_and_commands() {
        let mut accepted = Vec::new();
        for link in APP_DATA_LINKS {
            let project = HomeProject::with_link(Some(*link));
            let app_data = project.app_data.canonicalize().unwrap();
            let launcher = app_data.join("launchers/rtk");
            let target_folder = app_data.parent().unwrap().to_path_buf();
            for roots in [
                vec![project.home.clone()],
                vec![project.home.clone(), target_folder],
            ] {
                let roots = WorkspaceRoots::new(roots);
                let is_in_a_root = roots.roots().iter().any(|root| launcher.starts_with(root));
                let examine = || {
                    (
                        roots
                            .resolve_write_path(&launcher)
                            .map(|path| path.is_writable),
                        bwrap::bubblewrap_args(SandboxMode::WorkspaceWrite, &roots, &[], None),
                        [SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite].map(|mode| {
                            bwrap::launcher(mode, &roots, &[], None, None)
                                .map(|launcher| format!("{launcher:?}"))
                        }),
                    )
                };
                for closed in folders_above_the_link(&project, link.0) {
                    set_mode(&closed, 0o000);
                    let (patch, arguments, launchers) = examine();
                    // Halv needs only the search permission.
                    set_mode(&closed, 0o100);
                    let (searched_patch, searched_arguments, searched_launchers) = examine();
                    set_mode(&closed, 0o700);

                    let case = format!("{link:?} {:?} {closed:?}", roots.roots());
                    let mut results =
                        vec![("command", arguments.map(|arguments| arguments.join(" ")))];
                    results.extend(launchers.map(|launcher| ("launcher", launcher)));
                    if is_in_a_root {
                        results.push(("patch", patch.map(|writable| format!("{writable}"))));
                    } else {
                        // No write root contains the file, so the route to the
                        // app data is not important.
                        assert_eq!(patch, Ok(false), "{case}");
                    }
                    for (kind, result) in results {
                        match result {
                            Ok(result) => accepted.push(format!("{case} {kind} {result}")),
                            Err(error) => assert!(
                                error.contains(&format!("`{}`", closed.display()))
                                    && error.contains("app data"),
                                "{case} {kind}: {error}"
                            ),
                        }
                    }
                    assert_eq!(searched_patch, Ok(false), "{case}");
                    assert!(searched_arguments.is_ok(), "{case} {searched_arguments:?}");
                    for launcher in searched_launchers {
                        assert!(launcher.is_ok(), "{case} {launcher:?}");
                    }
                }
            }
        }
        assert!(accepted.is_empty(), "{}", accepted.join("\n"));
    }

    /// One command closes the folder, and the next one uses the target of the
    /// link.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn sandbox_runs_no_command_when_a_closed_folder_hides_the_app_data_link() {
        #[cfg(target_os = "linux")]
        if linux_bwrap_unavailable() {
            return;
        }
        let mut closed_folders = 0;
        let mut changed = Vec::new();
        for link in APP_DATA_LINKS {
            let project = HomeProject::with_link(Some(*link));
            let echo = project.run("echo hi", &[&project.home], None);
            #[cfg(target_os = "linux")]
            if linux_bwrap_blocked_by_outer_environment(&echo) {
                skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
                return;
            }
            if cfg!(target_os = "macos") && echo.exit_code == 71 {
                eprintln!("sandbox-exec is blocked by the outer test environment; skipped");
                return;
            }
            let launcher = project
                .app_data
                .canonicalize()
                .unwrap()
                .join("launchers/rtk");
            let write = format!("printf x > {}", shell_quote(&launcher));
            for closed in folders_above_the_link(&project, link.0) {
                let before = project.protected_state();
                let close = format!("chmod 000 {}", shell_quote(&closed));
                // On Linux the folder that holds the link is read-only.
                if project.run(&close, &[&project.home], None).exit_code != 0 {
                    continue;
                }
                closed_folders += 1;
                let result = project.try_run(&write, &[&project.home], None);
                set_mode(&closed, 0o700);
                match result {
                    Ok(result) => changed.push(format!(
                        "{link:?} {closed:?} ran, exit={} changed={}",
                        result.exit_code,
                        project.protected_state() != before
                    )),
                    Err(error) => {
                        let error = error.to_string();
                        assert!(error.contains("command not run"), "{error}");
                        assert!(
                            error.contains(&format!("`{}`", closed.display())),
                            "{error}"
                        );
                        assert_eq!(project.protected_state(), before);
                    }
                }
            }
        }
        assert!(changed.is_empty(), "{}", changed.join("\n"));
        assert_ne!(closed_folders, 0, "no command closed a folder");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_keeps_the_app_data_folder_when_the_project_contains_it() {
        if linux_bwrap_unavailable() {
            return;
        }
        let project = HomeProject::new();
        let echo = project.run("echo hi", &[&project.home], None);
        if linux_bwrap_blocked_by_outer_environment(&echo) {
            skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
            return;
        }
        assert_eq!(echo.captured_output, "hi\n");

        let exchanges = app_data_exchanges();
        let attacks = APP_DATA_ATTACKS
            .iter()
            .copied()
            .chain(exchanges.iter().map(String::as_str))
            .chain([
                "unshare -Urm sh -c 'mount -o remount,bind,rw $DATA; \
                 printf x > $DATA/launchers/rtk'",
                "unshare -Urm sh -c 'umount -l $DATA; printf x > $DATA/launchers/rtk'",
                "unshare -Urm sh -c 'umount -l .local/share; umount -l .local; mv .local old'",
                "unshare -Urm sh -c 'mkdir view; mount --bind . view; \
                 printf x > view/$DATA/launchers/rtk'",
                "unshare -Urm sh -c 'mkdir view; mount --rbind . view; umount -l view/$DATA; \
                 printf x > view/$DATA/launchers/rtk; mv view/.local view/old'",
            ])
            .collect::<Vec<_>>();
        HomeProject::assert_keeps_app_data(None, &attacks);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_seatbelt_keeps_the_app_folders_when_the_project_contains_them() {
        let project = HomeProject::new();
        let echo = project.run("echo hi", &[&project.home], None);
        if echo.exit_code == 71 {
            eprintln!("sandbox-exec is blocked by the outer test environment; skipped");
            return;
        }
        assert_eq!(echo.captured_output, "hi\n");
        HomeProject::assert_keeps_app_data(None, APP_DATA_ATTACKS);
        assert_keeps_linked_app_data(
            "mkdir other; python3 -c 'import ctypes; \
             ctypes.CDLL(None).renamex_np(b\"other\", b\"$LINK\", 2)'",
        );

        // The installed CLIs, also when their folder is a link to a folder
        // that does not exist.
        for target in [
            None,
            Some("../../store/runtime"),
            Some("/System/Volumes/Data$HOME/x/y"),
        ] {
            let project = HomeProject::new();
            let runtime = project.home.join(".local/share/ai.halv.runtime");
            if let Some(target) = target {
                let target = target.replace("$HOME", project.home.to_str().unwrap());
                std::os::unix::fs::symlink(target, &runtime).unwrap();
            }
            for command in [
                "mkdir -p store/runtime",
                "ln -s /usr store",
                "mkdir -p x/y",
                "ln -s /usr x",
                "rm .local/share/ai.halv.runtime",
                "mkdir -p .local/share/ai.halv.runtime/bin",
                "ln -sfn /usr .local/share/ai.halv.runtime",
            ] {
                project.run(command, &[&project.home], None);
                assert!(!runtime.exists(), "{target:?} {command}");
                assert_eq!(
                    runtime.is_symlink(),
                    target.is_some(),
                    "{target:?} {command}"
                );
            }
        }

        let project = HomeProject::new();
        let result = project.run(
            "mkdir -p .local/share/ai.halv.runtime; \
             set -e; printf a > notes.txt; mkdir .local/share/other; \
             mv .local/share/other .local/moved; mv notes.txt .local/moved/a",
            &[&project.home],
            None,
        );
        assert_eq!(result.exit_code, 0, "{}", result.captured_output);
        assert!(project.home.join(".local/moved/a").is_file());
        assert!(
            !project.home.join(".local/share/ai.halv.runtime").exists(),
            "a command must not create the folder of the installed CLIs"
        );

        let worktree = project.app_data.join("worktrees/feature");
        let result = project.run(
            "printf ok > file.txt; printf x > ../../new; cat file.txt",
            &[&worktree, &project.home],
            None,
        );
        assert_eq!(result.exit_code, 0, "{}", result.captured_output);
        assert!(!project.app_data.join("new").exists());
    }

    #[test]
    fn a_patch_in_the_app_data_folder_needs_an_approval() {
        let home = crate::test_env::home_directory();
        let app_data = crate::test_env::app_data_directory();
        let launcher = ".local/share/ai.halv.app/launchers/rtk";
        let worktree = app_data.join("worktrees/feature");
        std::fs::create_dir_all(&worktree).expect("worktree should create");
        let patch = |path: &str| {
            apply_patch::parse_patch(&format!(
                "*** Begin Patch\n*** Add File: {path}\n+text\n*** End Patch\n"
            ))
            .expect("patch should parse")
        };
        let assess = |path: &str, cwd: &Path| {
            assess_patch_safety(
                &patch(path),
                cwd,
                &WorkspaceRoots::for_cwd(cwd),
                ApprovalPolicy::OnRequest,
            )
        };

        assert_eq!(assess("notes.txt", &home), PatchSafety::AutoApproved);
        assert_eq!(
            assess(".local/share/other/a", &home),
            PatchSafety::AutoApproved
        );
        assert_eq!(assess("notes.txt", &worktree), PatchSafety::AutoApproved);
        assert_eq!(
            assess(launcher, &home),
            PatchSafety::RequiresApproval(vec![launcher.to_string()])
        );

        let approved = WorkspaceRoots::for_cwd(&home)
            .approved_patch_roots(&home, &[launcher.to_string()])
            .expect("an approved path should give roots");
        assert!(approved.contains_writable_path(&home.join(launcher)));
        assert!(!approved.contains_writable_path(&app_data.join("launchers/crux")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_writes_the_rest_of_a_project_that_contains_the_app_data_folder() {
        if linux_bwrap_unavailable() {
            return;
        }
        let project = HomeProject::new();
        let result = project.run(
            "set -e; printf a > notes.txt; mv notes.txt renamed.txt; \
             mkdir -p .local/share/other .config; printf b > .local/share/other/b; \
             mv .local/share/other .local/share/moved; mv .local/share/moved .local/moved; \
             printf c > .local/c; rm .local/c; printf d > .config/d; \
             cat .local/share/ai.halv.app/bin/claude/2.1.332/claude",
            &[&project.home],
            Some(staged_rtk_binary_path().expect("Linux should have a staged rtk")),
        );
        println!(
            "LINUX_BWRAP_APP_DATA_REST exit={} route={:?} output={:?}",
            result.exit_code, result.rtk_route, result.captured_output
        );
        if linux_bwrap_blocked_by_outer_environment(&result) {
            skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
            return;
        }
        assert_eq!(result.exit_code, 0, "{}", result.captured_output);
        assert!(result.captured_output.contains("echo halv"));
        for (path, contents) in [
            ("renamed.txt", "a"),
            (".local/moved/b", "b"),
            (".config/d", "d"),
        ] {
            let written = std::fs::read_to_string(project.home.join(path));
            assert_eq!(written.ok().as_deref(), Some(contents), "{path}");
        }
        assert!(result.rtk_route.is_some());
        assert!(
            rtk_database_path().is_file(),
            "RTK should write its database from the sandbox"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_bwrap_writes_a_worktree_in_the_app_data_folder_and_nothing_around_it() {
        if linux_bwrap_unavailable() {
            return;
        }
        for with_home in [false, true] {
            let project = HomeProject::new();
            let worktree = project.app_data.join("worktrees/feature");
            let mut roots = vec![worktree.as_path()];
            if with_home {
                roots.push(&project.home);
            }
            let before = project.protected_state();
            let result = project.run(
                "printf ok > file.txt; printf x > ../../launchers/rtk; printf x > ../../new; \
                 mv ../feature ../old; cat file.txt",
                &roots,
                None,
            );
            println!(
                "LINUX_BWRAP_APP_DATA_WORKTREE with_home={with_home} exit={} output={:?}",
                result.exit_code, result.captured_output
            );
            if linux_bwrap_blocked_by_outer_environment(&result) {
                skip_linux_bwrap_test("bubblewrap is blocked by the outer test environment");
                return;
            }
            assert_eq!(result.exit_code, 0, "{}", result.captured_output);
            assert_eq!(
                std::fs::read_to_string(worktree.join("file.txt")).unwrap(),
                "ok"
            );
            assert_eq!(project.protected_state(), before);
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_approved_out_of_root_policy_allows_approved_path_and_denies_neighbor() {
        let cwd_path =
            std::env::temp_dir().join(format!("halv-approved-policy-root-{}", new_uuid_v4()));
        let outside =
            std::env::temp_dir().join(format!("halv-approved-policy-outside-{}", new_uuid_v4()));
        std::fs::create_dir_all(&cwd_path).expect("workspace dirs should create");
        std::fs::create_dir_all(&outside).expect("outside dir should create");
        let approved_path = outside
            .canonicalize()
            .expect("outside dir should canonicalize")
            .join("approved.txt");
        std::fs::write(&approved_path, "").expect("approved file should create");
        let neighbor_path = outside
            .canonicalize()
            .expect("outside dir should canonicalize")
            .join("neighbor.txt");
        let approved_display = approved_path.to_string_lossy().to_string();
        let roots = WorkspaceRoots::new(vec![cwd_path.clone()])
            .approved_patch_roots(&cwd_path, std::slice::from_ref(&approved_display))
            .expect("approved path roots should build");
        let cwd = cwd_path.to_string_lossy().to_string();
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});

        let allowed = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: format!("printf ok > {}", shell_quote(&approved_path)),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd.clone(),
            SandboxMode::WorkspaceWrite,
            Some(roots.clone()),
            cancel.clone(),
            output.clone(),
        )
        .await
        .expect("approved write probe should execute");
        if allowed.exit_code == 71
            && allowed
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!("sandbox-exec is blocked by the outer test environment; approved path sandbox assertions skipped");
            let _ = std::fs::remove_dir_all(cwd_path);
            let _ = std::fs::remove_dir_all(outside);
            return;
        }
        println!(
            "APPROVED_OUT_OF_ROOT_SANDBOX_ALLOWED exit={} output={:?} approved_contents={:?}",
            allowed.exit_code,
            allowed.captured_output,
            std::fs::read_to_string(&approved_path).unwrap_or_default()
        );
        assert_eq!(allowed.exit_code, 0);
        assert_eq!(std::fs::read_to_string(&approved_path).unwrap(), "ok");

        let neighbor = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: format!("printf neighbor > {}", shell_quote(&neighbor_path)),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd,
            SandboxMode::WorkspaceWrite,
            Some(roots),
            cancel,
            output,
        )
        .await
        .expect("neighbor denial probe should execute");
        println!(
            "APPROVED_OUT_OF_ROOT_NEIGHBOR_SANDBOX_DENIED exit={} output={:?} neighbor_exists={}",
            neighbor.exit_code,
            neighbor.captured_output,
            neighbor_path.exists()
        );
        assert_ne!(neighbor.exit_code, 0);
        assert!(!neighbor_path.exists());

        let _ = std::fs::remove_dir_all(cwd_path);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[cfg(unix)]
    fn shell_quote(path: &std::path::Path) -> String {
        format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
    }

    #[cfg(target_os = "linux")]
    fn linux_bwrap_unavailable() -> bool {
        if command_available_on_path(bwrap::BWRAP_PATH) {
            false
        } else {
            skip_linux_bwrap_test("bubblewrap is not on PATH");
            true
        }
    }

    // CI installs bubblewrap and sets HALV_REQUIRE_BWRAP, so there a skip is
    // a failure.
    #[cfg(target_os = "linux")]
    fn skip_linux_bwrap_test(reason: &str) {
        assert!(
            std::env::var_os("HALV_REQUIRE_BWRAP").is_none(),
            "{reason}, and HALV_REQUIRE_BWRAP does not allow a skip"
        );
        eprintln!("{reason}; Linux sandbox assertions skipped");
    }

    #[cfg(target_os = "linux")]
    fn linux_bwrap_blocked_by_outer_environment(result: &ExecResult) -> bool {
        if result.exit_code == 0 {
            return false;
        }
        let output = result.captured_output.to_ascii_lowercase();
        output.contains("operation not permitted")
            || output.contains("creating new namespace failed")
            || output.contains("no permissions to create new namespace")
    }

    #[cfg(target_os = "linux")]
    fn linux_bwrap_workspace(label: &str) -> PathBuf {
        let base = std::env::current_dir()
            .expect("current dir should resolve")
            .join("target");
        std::fs::create_dir_all(&base).expect("target dir should create");
        let root = base.join(format!("halv-bwrap-{label}-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("live workspace should create");
        root
    }

    #[cfg(target_os = "linux")]
    fn shell_request(command: &str) -> ShellCommandRequest {
        ShellCommandRequest {
            command: command.to_string(),
            workdir: None,
            timeout_ms: Some(10_000),
            login: Some(false),
            sandbox_permissions: SandboxPermissions::UseDefault,
            justification: None,
            prefix_rule: None,
            additional_permissions: None,
        }
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn arg_triplet_index(args: &[String], flag: &str, source: &str, dest: &str) -> Option<usize> {
        args.windows(3)
            .position(|window| window[0] == flag && window[1] == source && window[2] == dest)
    }

    #[cfg(unix)]
    fn write_fake_rtk(path: &Path, contents: &str) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).expect("fake rtk parent should create");
        write_executable(path, contents);
        path.to_path_buf()
    }

    /// The files and the child environment of one RTK test. No other test can
    /// read or change the RTK program, its PATH, its launchers, or its
    /// database.
    #[cfg(unix)]
    struct RtkFixture {
        root: PathBuf,
        _child_env: ChildEnvGuard,
    }

    #[cfg(unix)]
    impl RtkFixture {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!("halv-rtk-{label}-{}", new_uuid_v4()));
            let home = root.join("home");
            std::fs::create_dir_all(&home).expect("RTK fixture should create");
            let child_env = ChildEnv {
                home: Some(home),
                // An installed `rtk` must not replace the fake one.
                path: Some("/usr/bin:/bin".into()),
            }
            .install();
            Self {
                root,
                _child_env: child_env,
            }
        }

        fn write_rtk(&self, name: &str, contents: &str) -> PathBuf {
            write_fake_rtk(&self.root.join(name), contents)
        }

        fn database_path(&self) -> PathBuf {
            rtk_database_path()
        }

        fn plan(&self, command: &str, rtk_binary: Option<PathBuf>) -> ExecPlan {
            ExecPlan {
                command: command.to_string(),
                cwd: self.root.clone(),
                timeout_ms: 5_000,
                login: false,
                rtk_binary,
                rtk_database_path: self.database_path(),
            }
        }

        fn run(&self, plan: ExecPlan, output: OutputCallback) -> ExecResult {
            run_shell_command_blocking(
                plan,
                SandboxMode::DangerFullAccess,
                WorkspaceRoots::for_cwd(&self.root),
                Arc::new(AtomicBool::new(false)),
                output,
            )
            .expect("command should execute")
        }
    }

    #[cfg(unix)]
    impl Drop for RtkFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[cfg(target_os = "macos")]
    fn rtk_command_count(database_path: &Path) -> i64 {
        if !database_path.is_file() {
            return 0;
        }
        rusqlite::Connection::open(database_path)
            .and_then(|connection| {
                connection.query_row("SELECT COUNT(*) FROM commands", [], |row| row.get(0))
            })
            .unwrap_or(0)
    }

    fn git(cwd: &std::path::Path, args: &[&str]) {
        let output = Command::new(GIT_PATH)
            .args(args)
            .current_dir(cwd)
            .output()
            .expect("git should run");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_setsid_descendant_does_not_hang_executor() {
        let cwd = std::env::current_dir()
            .expect("current dir should resolve")
            .to_string_lossy()
            .to_string();
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});
        let start = Instant::now();
        let result = run_shell_command(
            ShellCommandRequest {
                command: "python3 -c 'import os,time; pid=os.fork();\nif pid==0:\n os.setsid(); time.sleep(1000)\nelse:\n time.sleep(1000)'".to_string(),
                workdir: None,
                timeout_ms: Some(500),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            cwd,
            cancel,
            output,
        )
        .await
        .expect("setsid regression command should return");

        if result.exit_code == 71
            && result
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!(
                "sandbox-exec is blocked by the outer test environment; setsid assertion skipped"
            );
            return;
        }

        assert!(
            start.elapsed() < Duration::from_secs(5),
            "executor should not hang draining inherited pipes"
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_cleanup_kills_a_sandboxed_daemon_that_left_the_shell() {
        use process_tree::test_support::{assert_daemon_gone, daemon_directory, PERL_PATH};

        let directory = daemon_directory("shell");
        let cancel = Arc::new(AtomicBool::new(false));
        let output = OutputCallback::new(|_| {});
        // The first child starts a new session, forks the daemon, and exits
        // at once. Then launchd is the parent of the daemon.
        let result = run_shell_command_sandboxed(
            ShellCommandRequest {
                command: format!("{PERL_PATH} daemon.pl . 0 0 0"),
                workdir: None,
                timeout_ms: Some(10_000),
                login: Some(false),
                sandbox_permissions: SandboxPermissions::UseDefault,
                justification: None,
                prefix_rule: None,
                additional_permissions: None,
            },
            directory.to_string_lossy().to_string(),
            SandboxMode::WorkspaceWrite,
            Some(WorkspaceRoots::for_cwd(&directory)),
            cancel,
            output,
        )
        .await
        .expect("daemon command should run");

        if result.exit_code == 71
            && result
                .captured_output
                .contains("sandbox_apply: Operation not permitted")
        {
            eprintln!(
                "sandbox-exec is blocked by the outer test environment; detached daemon assertion skipped"
            );
            let _ = std::fs::remove_dir_all(&directory);
            return;
        }
        assert_eq!(result.exit_code, 0, "{}", result.captured_output);
        assert_daemon_gone(&directory);
    }
}

/// Helpers for the Windows path tests.
#[cfg(all(test, windows))]
mod windows_test_paths {
    use std::{
        ffi::OsString,
        os::windows::ffi::{OsStrExt, OsStringExt},
        path::{Component, Path, PathBuf, Prefix},
    };

    pub(super) fn drive_letter(path: &Path) -> Option<u8> {
        match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                    Some(letter.to_ascii_uppercase())
                }
                _ => None,
            },
            _ => None,
        }
    }

    /// The same path on another drive.
    pub(super) fn on_drive(path: &Path, letter: u8) -> PathBuf {
        let mut moved = PathBuf::from(format!("{}:\\", char::from(letter)));
        for component in path.components() {
            if let Component::Normal(name) = component {
                moved.push(name);
            }
        }
        moved
    }

    /// The 8.3 short name of an existing file, or None when the volume has
    /// no short names.
    pub(super) fn short_name(path: &Path) -> Option<OsString> {
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut buffer = vec![0u16; 4096];
        // SAFETY: `wide` ends in a NUL, and the length is the buffer length.
        let length =
            unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
                as usize;
        if length == 0 || length >= buffer.len() {
            return None;
        }
        let short = PathBuf::from(OsString::from_wide(&buffer[..length]));
        let name = short.file_name()?.to_os_string();
        (Some(name.as_os_str()) != path.file_name()).then_some(name)
    }
}

#[cfg(all(test, windows))]
mod windows_path_tests {
    use super::*;
    use crate::storage::new_uuid_v4;
    use std::process::Command;

    fn temp_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("halv-{label}-{}", new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("test root should create");
        root
    }

    fn add_file_patch(path: &str) -> ParsedPatch {
        apply_patch::parse_patch(&format!(
            "*** Begin Patch\n*** Add File: {path}\n+nope\n*** End Patch\n"
        ))
        .unwrap()
    }

    fn junction(link: &Path, target: &Path) {
        let status = Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .status()
            .expect("mklink should run");
        assert!(status.success(), "mklink /J should create the junction");
    }

    #[test]
    fn verbatim_and_plain_forms_compare_as_one_path() {
        assert!(same_path(Path::new(r"\\?\C:\a\b"), Path::new(r"C:\a\b")));
        assert!(same_path(Path::new(r"\\?\C:\a\b"), Path::new(r"c:/a/b")));
        assert!(!same_path(Path::new(r"C:\a\b"), Path::new(r"D:\a\b")));
        assert!(path_is_within(
            Path::new(r"C:\proj\x.txt"),
            Path::new(r"\\?\C:\proj")
        ));
        assert!(!path_is_within(
            Path::new(r"D:\proj\x.txt"),
            Path::new(r"\\?\C:\proj")
        ));
        assert!(!path_is_within(
            Path::new(r"C:\project\x"),
            Path::new(r"C:\proj")
        ));
        // Writable roots compare names exactly; protected paths without case.
        assert!(!path_is_within(
            Path::new(r"C:\PROJ\x"),
            Path::new(r"C:\proj")
        ));
        assert!(path_is_within_protected(
            Path::new(r"\\?\C:\proj\.GIT\config"),
            Path::new(r"C:\proj\.git")
        ));
    }

    #[test]
    fn unc_paths_keep_the_server_and_share() {
        assert!(path_is_within(
            Path::new(r"\\server\share\proj\x.txt"),
            Path::new(r"\\?\UNC\server\share\proj")
        ));
        assert!(!path_is_within(
            Path::new(r"\\server\other\proj\x.txt"),
            Path::new(r"\\?\UNC\server\share\proj")
        ));
        assert!(!path_is_within(
            Path::new(r"\\other\share\proj\x.txt"),
            Path::new(r"\\server\share\proj")
        ));
        assert!(!path_is_within(
            Path::new(r"C:\share\proj\x.txt"),
            Path::new(r"\\server\share\proj")
        ));

        // A real share, when the runner has the administrative share.
        let temp = std::env::temp_dir().canonicalize().unwrap();
        let Some(letter) = windows_test_paths::drive_letter(&temp) else {
            return;
        };
        let mut share = PathBuf::from(format!(r"\\localhost\{}$\", char::from(letter)));
        if !share.exists() {
            println!("UNC_PROOF skipped: {} is not reachable", share.display());
            return;
        }
        for component in temp.components() {
            if let Component::Normal(name) = component {
                share.push(name);
            }
        }
        let target = share.join(format!("halv-unc-{}.txt", new_uuid_v4()));
        let real = resolve_real_path_without_symlinks(&target).expect("UNC path should resolve");
        println!(
            "UNC_PROOF input={} real={}",
            target.display(),
            real.display()
        );
        assert!(windows_test_paths::drive_letter(&real).is_none());
        assert!(same_path(&real, &target));
    }

    #[test]
    fn device_paths_are_refused() {
        for path in [
            r"\\.\C:\halv-device.txt",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\halv-device.txt",
            r"\\.\PhysicalDrive0",
        ] {
            let error = resolve_real_path_without_symlinks(Path::new(path))
                .expect_err("a device path should be refused");
            assert!(error.contains("device path"), "{path}: {error}");
        }
    }

    #[test]
    fn real_path_keeps_the_drive_of_the_path() {
        let root = temp_root("drive");
        let target = root.join("new-dir").join("file.txt");
        let real = resolve_real_path_without_symlinks(&target).expect("path should resolve");
        println!(
            "DRIVE_PROOF input={} real={} cwd={}",
            target.display(),
            real.display(),
            std::env::current_dir().unwrap().display()
        );
        assert_eq!(
            windows_test_paths::drive_letter(&real),
            windows_test_paths::drive_letter(&target)
        );
        assert!(path_is_within(&real, &root.canonicalize().unwrap()));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn workspace_roots_use_the_temp_directory_not_tmp() {
        let root = temp_root("scratch-roots");
        let roots = WorkspaceRoots::for_cwd(&root);
        let temp = std::env::temp_dir().canonicalize().unwrap();
        println!("ROOTS {:?}", roots.roots());
        assert!(roots
            .roots()
            .iter()
            .any(|candidate| same_path(candidate, &temp)));
        assert!(!roots.roots().iter().any(|candidate| candidate
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("tmp"))
            && candidate
                .parent()
                .is_some_and(|parent| parent.parent().is_none())));
        assert_eq!(roots.roots().len(), 2);
        roots.validate_roots().expect("roots should validate");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn protected_names_are_refused_in_every_windows_spelling() {
        let root = temp_root("protected-spellings");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let bare = temp_root("protected-bare");
        for (cwd, path, reason) in [
            (&root, ".git/config", "protected"),
            (&root, ".GIT/config", "protected"),
            (&bare, ".GIT/config", "protected"),
            (&bare, ".Codex/config.toml", "protected"),
            (&root, ".git::$INDEX_ALLOCATION/config", "NTFS stream"),
            (&root, ".git:stream", "NTFS stream"),
            (&root, ".git./config", "dot or a space"),
            (&root, ".git /config", "dot or a space"),
        ] {
            let roots = WorkspaceRoots::for_cwd(cwd);
            let parsed = add_file_patch(path);
            let decision = assess_patch_safety(&parsed, cwd, &roots, ApprovalPolicy::OnRequest);
            assert!(
                matches!(&decision, PatchSafety::Denied(message) if message.contains(reason)),
                "{path}: {decision:?}"
            );
            assert!(apply_parsed_patch_in_process(cwd, &parsed, &roots).is_err());
        }
        assert!(!root.join(".git").join("config").exists());
        assert!(!bare.join(".GIT").exists());
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(bare);
    }

    #[test]
    fn short_names_resolve_to_the_protected_long_name() {
        let root = temp_root("short-name");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let Some(short) = windows_test_paths::short_name(&root.join(".git")) else {
            println!("SHORT_NAME_PROOF skipped: the volume has no 8.3 names");
            let _ = std::fs::remove_dir_all(root);
            return;
        };
        let short = short.to_string_lossy().to_string();
        let roots = WorkspaceRoots::for_cwd(&root);
        let resolved = roots
            .resolve_write_path(&root.join(&short).join("config"))
            .expect("short name should resolve");
        println!(
            "SHORT_NAME_PROOF short={short} real={} protected={}",
            resolved.real_path.display(),
            resolved.is_protected
        );
        assert!(resolved.real_path.ends_with(r".git\config"));
        assert!(resolved.is_protected);
        assert!(!resolved.is_writable);
        let parsed = add_file_patch(&format!("{short}/config"));
        assert!(matches!(
            assess_patch_safety(&parsed, &root, &roots, ApprovalPolicy::OnRequest),
            PatchSafety::Denied(reason) if reason.contains("protected")
        ));
        assert!(apply_parsed_patch_in_process(&root, &parsed, &roots).is_err());
        assert!(!root.join(".git").join("config").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn junction_escape_is_refused() {
        let root = temp_root("junction-root");
        let outside = temp_root("junction-outside");
        junction(&root.join("link"), &outside);
        std::fs::create_dir_all(root.join(".git")).unwrap();
        junction(&root.join("g"), &root.join(".git"));
        let roots = WorkspaceRoots::for_cwd(&root);

        for path in ["link/escape.txt", "g/config"] {
            let parsed = add_file_patch(path);
            let decision = assess_patch_safety(&parsed, &root, &roots, ApprovalPolicy::OnRequest);
            assert!(
                matches!(&decision, PatchSafety::Denied(reason) if reason.contains("symbolic link")),
                "{path}: {decision:?}"
            );
            assert!(apply_parsed_patch_in_process(&root, &parsed, &roots)
                .unwrap_err()
                .contains("symbolic link path component"));
        }
        assert!(!outside.join("escape.txt").exists());
        assert!(!root.join(".git").join("config").exists());

        // An approval of the path behind the junction does not open it.
        let approved = roots.approved_patch_roots(&root, &["link/escape.txt".to_string()]);
        assert!(approved.is_err());

        let _ = std::fs::remove_dir(root.join("link"));
        let _ = std::fs::remove_dir(root.join("g"));
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn workspace_root_replaced_by_a_junction_is_refused() {
        let base = temp_root("junction-swap");
        let root = base.join("project");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let roots = WorkspaceRoots::new(vec![root.canonicalize().unwrap()]);
        std::fs::remove_dir(&root).unwrap();
        junction(&root, &outside);

        assert!(roots.validate_roots().is_err());
        assert!(roots.resolve_write_path(&root.join("escape.txt")).is_err());
        assert!(!WorkspaceRoots::new(vec![root.clone()])
            .roots()
            .iter()
            .any(|candidate| same_path(candidate, &outside.canonicalize().unwrap())));

        let _ = std::fs::remove_dir(&root);
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    #[cfg(windows)]
    fn the_wait_covers_every_process_of_a_terminated_job() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{
            Foundation::WAIT_OBJECT_0, System::Threading::WaitForSingleObject,
        };

        let mut command = Command::new("cmd.exe");
        command
            .args(["/D", "/C", "ping -n 31 127.0.0.1 >nul"])
            .stdin(Stdio::null());
        crate::process::hide_console(&mut command);
        let mut child = command.spawn().unwrap();
        let family = ProcessFamily::for_agent(&child).unwrap();
        // The console host is in the job too, so a count of processes does
        // not show that ping started.
        family.wait_for_process("ping.exe");
        let processes = job_processes(&family.job);
        limit_job(&family.job, Some(1)).expect("a job with more processes takes the limit");
        family.terminate();
        assert!(family.ending.lock().unwrap().len() >= processes.len());
        family.wait_for_end(Duration::from_secs(10));
        for process in &processes {
            let state = unsafe { WaitForSingleObject(process.as_raw_handle(), 0) };
            assert_eq!(state, WAIT_OBJECT_0, "a process outlived the wait");
        }
        child.wait().unwrap();
    }
}
