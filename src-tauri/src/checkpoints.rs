use crate::{
    exec::managed_git_command,
    storage::{new_uuid_v4, Storage, StorageError},
};
use chrono::Utc;
use serde::Serialize;
use std::{
    collections::BTreeSet,
    ffi::OsStr,
    fmt, fs,
    io::{BufRead, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const CHECKPOINT_REF_PREFIX: &str = "refs/halv/checkpoints";
const CHECKPOINT_RETENTION: usize = 50;
static RESTORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub id: String,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub repo_root: String,
    pub commit_sha: String,
    pub tree_sha: String,
    pub head_sha: Option<String>,
    pub branch: Option<String>,
    pub kind: String,
    pub label: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointPreview {
    pub checkpoint_id: String,
    pub modified: Vec<String>,
    pub created: Vec<String>,
    pub deleted: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResult {
    pub checkpoint_id: String,
    pub safety_checkpoint_id: String,
    pub modified: Vec<String>,
    pub created: Vec<String>,
    pub deleted: Vec<String>,
}

#[derive(Debug)]
enum CheckpointError {
    Io(std::io::Error),
    Storage(StorageError),
    Git { operation: String, stderr: String },
    Invalid(String),
    NotFound(String),
}

impl fmt::Display for CheckpointError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "checkpoint I/O error: {error}"),
            Self::Storage(error) => write!(formatter, "checkpoint storage error: {error}"),
            Self::Git { operation, stderr } => {
                write!(formatter, "checkpoint Git operation `{operation}` failed")?;
                if !stderr.is_empty() {
                    write!(formatter, ": {stderr}")?;
                }
                Ok(())
            }
            Self::Invalid(message) => formatter.write_str(message),
            Self::NotFound(id) => write!(formatter, "checkpoint `{id}` was not found"),
        }
    }
}

impl std::error::Error for CheckpointError {}

impl From<std::io::Error> for CheckpointError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<StorageError> for CheckpointError {
    fn from(error: StorageError) -> Self {
        Self::Storage(error)
    }
}

type CheckpointResult<T> = Result<T, CheckpointError>;

#[derive(Debug)]
struct Repository {
    root: PathBuf,
    index_path: PathBuf,
    head_sha: Option<String>,
    branch: Option<String>,
}

struct TemporaryIndex {
    path: PathBuf,
}

impl TemporaryIndex {
    fn new() -> Self {
        Self {
            path: std::env::temp_dir().join(format!(
                "halv-checkpoint-index-{}-{}",
                std::process::id(),
                new_uuid_v4()
            )),
        }
    }
}

impl Drop for TemporaryIndex {
    fn drop(&mut self) {
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => eprintln!(
                "failed to remove temporary checkpoint index `{}`: {error}",
                self.path.display()
            ),
        }
    }
}

/// A snapshot of the worktree.
///
/// `tree` holds the blobs that git stores: git applies its clean
/// conversions (line endings, `ident`, `working-tree-encoding`, filters such
/// as git-lfs). The index of the user gets this tree on restore. `raw_tree`
/// has the same entries, but each file that git converts holds the exact
/// bytes of the worktree. A restore writes these bytes, so that the restored
/// files do not depend on `core.autocrlf`, `core.eol` or `.gitattributes`.
/// `raw_tree` is `None` when Halv could not hash the exact bytes.
struct Snapshot {
    tree: String,
    raw_tree: Option<String>,
    /// The index that `git add` filled. Its stat data match the worktree.
    index: TemporaryIndex,
}

/// The two trees of a checkpoint. `raw` is `None` for a checkpoint of an
/// older Halv version, which recorded only the tree of git blobs.
struct SnapshotTrees<'a> {
    tree: &'a str,
    raw: Option<&'a str>,
}

impl Snapshot {
    fn trees(&self) -> SnapshotTrees<'_> {
        SnapshotTrees {
            tree: &self.tree,
            raw: self.raw_tree.as_deref(),
        }
    }
}

#[derive(Debug, Clone)]
struct ChangeSet {
    modified: Vec<String>,
    created: Vec<String>,
    deleted: Vec<String>,
}

impl ChangeSet {
    fn preview(&self, checkpoint_id: String) -> CheckpointPreview {
        CheckpointPreview {
            checkpoint_id,
            modified: self.modified.clone(),
            created: self.created.clone(),
            deleted: self.deleted.clone(),
        }
    }
}

pub(crate) fn spawn_turn_checkpoint(
    app: &AppHandle,
    session_id: String,
    cwd: String,
    turn_id: Option<String>,
) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let storage = app.state::<Storage>();
        if let Err(error) = create_checkpoint(
            &storage,
            &session_id,
            Path::new(&cwd),
            turn_id,
            "turn",
            "Before turn".to_string(),
            true,
        ) {
            eprintln!("failed to create agent session checkpoint: {error}");
        }
    });
}

#[tauri::command]
pub fn agent_session_checkpoints(
    storage: tauri::State<'_, Storage>,
    session_id: String,
) -> Result<Vec<Checkpoint>, String> {
    storage
        .session_checkpoints(&session_id)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn agent_session_checkpoint_preview(
    app: AppHandle,
    checkpoint_id: String,
) -> Result<CheckpointPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let storage = app.state::<Storage>();
        preview_checkpoint(&storage, &checkpoint_id).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("checkpoint preview task failed: {error}"))?
}

#[tauri::command]
pub async fn agent_session_checkpoint_restore(
    app: AppHandle,
    checkpoint_id: String,
) -> Result<CheckpointRestoreResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let storage = app.state::<Storage>();
        restore_checkpoint(&storage, &checkpoint_id).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("checkpoint restore task failed: {error}"))?
}

fn create_checkpoint(
    storage: &Storage,
    session_id: &str,
    cwd: &Path,
    turn_id: Option<String>,
    kind: &str,
    label: String,
    prune: bool,
) -> CheckpointResult<Option<Checkpoint>> {
    Ok(
        create_checkpoint_snapshot(storage, session_id, cwd, turn_id, kind, label, prune)?
            .map(|(checkpoint, _)| checkpoint),
    )
}

/// Creates a checkpoint like `create_checkpoint`, and also gives the
/// snapshot, so that a restore can use its index.
fn create_checkpoint_snapshot(
    storage: &Storage,
    session_id: &str,
    cwd: &Path,
    turn_id: Option<String>,
    kind: &str,
    label: String,
    prune: bool,
) -> CheckpointResult<Option<(Checkpoint, Snapshot)>> {
    let Some(repository) = resolve_repository(cwd)? else {
        return Ok(None);
    };
    let snapshot = build_snapshot(&repository)?;
    let tree_sha = snapshot.tree.clone();
    let commit_sha = commit_tree(&repository, &tree_sha, snapshot.raw_tree.as_deref())?;
    let id = new_uuid_v4();
    let checkpoint_ref = checkpoint_ref(&id)?;
    run_git(
        &repository.root,
        ["update-ref", checkpoint_ref.as_str(), commit_sha.as_str()],
        None,
    )?;

    let checkpoint = Checkpoint {
        id,
        session_id: session_id.to_string(),
        turn_id,
        repo_root: repository.root.to_string_lossy().into_owned(),
        commit_sha,
        tree_sha,
        head_sha: repository.head_sha,
        branch: repository.branch,
        kind: kind.to_string(),
        label,
        created_at: Utc::now().to_rfc3339(),
    };
    if let Err(error) = storage.insert_session_checkpoint(&checkpoint) {
        let _ = run_git(
            &repository.root,
            [
                "update-ref",
                "-d",
                checkpoint_ref.as_str(),
                checkpoint.commit_sha.as_str(),
            ],
            None,
        );
        return Err(error.into());
    }
    if prune {
        prune_checkpoints(storage, &checkpoint.session_id, &[])?;
    }
    Ok(Some((checkpoint, snapshot)))
}

fn prune_checkpoints(
    storage: &Storage,
    session_id: &str,
    protected_ids: &[&str],
) -> CheckpointResult<()> {
    let checkpoints = if protected_ids.is_empty() {
        storage.session_checkpoints_beyond(session_id, CHECKPOINT_RETENTION)?
    } else {
        let mut retained_unprotected = 0;
        let unprotected_limit = CHECKPOINT_RETENTION.saturating_sub(protected_ids.len());
        storage
            .session_checkpoints(session_id)?
            .into_iter()
            .filter(|checkpoint| {
                if protected_ids.contains(&checkpoint.id.as_str()) {
                    return false;
                }
                retained_unprotected += 1;
                retained_unprotected > unprotected_limit
            })
            .collect()
    };
    for checkpoint in checkpoints {
        let root = PathBuf::from(&checkpoint.repo_root);
        let checkpoint_ref = checkpoint_ref(&checkpoint.id)?;
        run_git(
            &root,
            [
                "update-ref",
                "-d",
                checkpoint_ref.as_str(),
                checkpoint.commit_sha.as_str(),
            ],
            None,
        )?;
        if let Err(error) = storage.delete_session_checkpoint(&checkpoint.id) {
            let restore_ref = run_git(
                &root,
                [
                    "update-ref",
                    checkpoint_ref.as_str(),
                    checkpoint.commit_sha.as_str(),
                ],
                None,
            );
            if let Err(restore_error) = restore_ref {
                return Err(CheckpointError::Invalid(format!(
                    "failed to restore checkpoint ref after storage error `{error}`: {restore_error}"
                )));
            }
            return Err(error.into());
        }
    }
    Ok(())
}

fn preview_checkpoint(
    storage: &Storage,
    checkpoint_id: &str,
) -> CheckpointResult<CheckpointPreview> {
    let checkpoint = load_checkpoint(storage, checkpoint_id)?;
    let repository = validate_checkpoint_repository(&checkpoint)?;
    let raw_tree = checkpoint_raw_tree(&repository.root, &checkpoint)?;
    let current = build_snapshot(&repository)?;
    let target = SnapshotTrees {
        tree: &checkpoint.tree_sha,
        raw: raw_tree.as_deref(),
    };
    let changes = snapshot_changes(&repository.root, &current.trees(), &target)?;
    Ok(changes.preview(checkpoint.id))
}

fn restore_checkpoint(
    storage: &Storage,
    checkpoint_id: &str,
) -> CheckpointResult<CheckpointRestoreResult> {
    let _restore_guard = RESTORE_LOCK
        .lock()
        .map_err(|_| CheckpointError::Invalid("checkpoint restore lock is poisoned".to_string()))?;
    let checkpoint = load_checkpoint(storage, checkpoint_id)?;
    let repository = validate_checkpoint_repository(&checkpoint)?;
    let raw_tree = checkpoint_raw_tree(&repository.root, &checkpoint)?;
    let (safety, safety_snapshot) = create_checkpoint_snapshot(
        storage,
        &checkpoint.session_id,
        &repository.root,
        None,
        "safety",
        format!("Before restoring {}", checkpoint.id),
        false,
    )?
    .ok_or_else(|| {
        CheckpointError::Invalid("checkpoint repository is no longer available".to_string())
    })?;
    prune_checkpoints(
        storage,
        &checkpoint.session_id,
        &[checkpoint.id.as_str(), safety.id.as_str()],
    )?;
    let target = SnapshotTrees {
        tree: &checkpoint.tree_sha,
        raw: raw_tree.as_deref(),
    };
    let changes = snapshot_changes(&repository.root, &safety_snapshot.trees(), &target)?;

    if let Err(error) = apply_snapshot(&repository, &safety_snapshot, &target, &changes) {
        let rollback = rollback_to_safety(&repository, &safety_snapshot.trees());
        return match rollback {
            Ok(()) => Err(error),
            Err(rollback_error) => Err(CheckpointError::Invalid(format!(
                "checkpoint restore failed: {error}; safety rollback failed: {rollback_error}"
            ))),
        };
    }

    Ok(CheckpointRestoreResult {
        checkpoint_id: checkpoint.id,
        safety_checkpoint_id: safety.id,
        modified: changes.modified,
        created: changes.created,
        deleted: changes.deleted,
    })
}

fn rollback_to_safety(repository: &Repository, safety: &SnapshotTrees<'_>) -> CheckpointResult<()> {
    let current = build_snapshot(repository)?;
    let changes = snapshot_changes(&repository.root, &current.trees(), safety)?;
    apply_snapshot(repository, &current, safety, &changes)
}

fn load_checkpoint(storage: &Storage, checkpoint_id: &str) -> CheckpointResult<Checkpoint> {
    storage
        .session_checkpoint(checkpoint_id)?
        .ok_or_else(|| CheckpointError::NotFound(checkpoint_id.to_string()))
}

fn resolve_repository(cwd: &Path) -> CheckpointResult<Option<Repository>> {
    let output = git_output(cwd, ["rev-parse", "--show-toplevel"], None)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("not a git repository") || stderr.contains("must be run in a work tree")
        {
            return Ok(None);
        }
        return Err(git_failure("rev-parse --show-toplevel", &output));
    }
    let root = PathBuf::from(stdout_text("rev-parse --show-toplevel", &output)?);
    let root = fs::canonicalize(root)?;
    let canonical_cwd = fs::canonicalize(cwd)?;
    if !canonical_cwd.starts_with(&root) {
        return Err(CheckpointError::Invalid(format!(
            "session path `{}` is outside repository `{}`",
            cwd.display(),
            root.display()
        )));
    }

    let branch_output = git_output(&root, ["symbolic-ref", "--quiet", "--short", "HEAD"], None)?;
    let branch = if branch_output.status.success() {
        Some(stdout_text("symbolic-ref --short HEAD", &branch_output)?)
    } else if branch_output.status.code() == Some(1) {
        None
    } else {
        return Err(git_failure("symbolic-ref --short HEAD", &branch_output));
    };

    let head_output = git_output(&root, ["rev-parse", "--verify", "HEAD^{commit}"], None)?;
    let head_sha = if head_output.status.success() {
        Some(stdout_text("rev-parse --verify HEAD", &head_output)?)
    } else if branch.is_some() {
        None
    } else {
        return Err(git_failure("rev-parse --verify HEAD", &head_output));
    };

    let index_output = run_git(&root, ["rev-parse", "--git-path", "index"], None)?;
    let index_path = PathBuf::from(stdout_text("rev-parse --git-path index", &index_output)?);
    let index_path = if index_path.is_absolute() {
        index_path
    } else {
        root.join(index_path)
    };

    Ok(Some(Repository {
        root,
        index_path,
        head_sha,
        branch,
    }))
}

fn validate_checkpoint_repository(checkpoint: &Checkpoint) -> CheckpointResult<Repository> {
    validate_object_id("commit", &checkpoint.commit_sha)?;
    validate_object_id("tree", &checkpoint.tree_sha)?;
    let stored_root = PathBuf::from(&checkpoint.repo_root);
    let repository = resolve_repository(&stored_root)?.ok_or_else(|| {
        CheckpointError::Invalid(format!(
            "checkpoint repository `{}` is not a Git worktree",
            stored_root.display()
        ))
    })?;
    let canonical_stored_root = fs::canonicalize(&stored_root)?;
    if repository.root != canonical_stored_root {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint repository changed from `{}` to `{}`",
            canonical_stored_root.display(),
            repository.root.display()
        )));
    }

    let checkpoint_ref = format!("{}^{{commit}}", checkpoint_ref(&checkpoint.id)?);
    let ref_output = run_git(
        &repository.root,
        ["rev-parse", "--verify", checkpoint_ref.as_str()],
        None,
    )?;
    let ref_commit = stdout_text("verify checkpoint ref", &ref_output)?;
    if ref_commit != checkpoint.commit_sha {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint ref `{}` does not match its stored commit",
            checkpoint.id
        )));
    }
    let tree_expression = format!("{}^{{tree}}", checkpoint.commit_sha);
    let tree_output = run_git(
        &repository.root,
        ["rev-parse", "--verify", tree_expression.as_str()],
        None,
    )?;
    let tree_sha = stdout_text("verify checkpoint tree", &tree_output)?;
    if tree_sha != checkpoint.tree_sha {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint tree `{}` does not match its stored commit",
            checkpoint.id
        )));
    }
    Ok(repository)
}

fn build_snapshot(repository: &Repository) -> CheckpointResult<Snapshot> {
    let temporary_index = TemporaryIndex::new();
    if repository.index_path.exists() {
        fs::copy(&repository.index_path, &temporary_index.path)?;
    }
    // To check a submodule for changes, `git add` starts a git status in the
    // submodule. That process reads the submodule config, which the
    // overrides do not cover. Thus `git add` gets every path except the
    // submodules. Then update-index records the commit of each submodule. It
    // reads only the submodule HEAD.
    let gitlinks = gitlink_paths(&repository.root, &temporary_index.path)?;
    let mut pathspecs = b".\0".to_vec();
    for path in &gitlinks {
        pathspecs.extend_from_slice(b":(exclude,literal)");
        pathspecs.extend_from_slice(path);
        pathspecs.push(0);
    }
    run_git_with_input(
        &repository.root,
        [
            // A checkpoint must not fail because a line-ending conversion
            // cannot be reversed. The raw tree keeps the exact bytes.
            "-c",
            "core.safecrlf=false",
            "add",
            "-A",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        Some(&temporary_index.path),
        &pathspecs,
    )?;
    if !gitlinks.is_empty() {
        let paths = gitlinks
            .iter()
            .flat_map(|path| path.iter().copied().chain([0]))
            .collect::<Vec<u8>>();
        run_git_with_input(
            &repository.root,
            ["update-index", "--add", "--remove", "-z", "--stdin"],
            Some(&temporary_index.path),
            &paths,
        )?;
    }
    let output = run_git(
        &repository.root,
        ["write-tree"],
        Some(&temporary_index.path),
    )?;
    let tree = stdout_text("write-tree", &output)?;
    let raw_tree = match build_raw_tree(&repository.root, &temporary_index.path, &tree) {
        Ok(raw_tree) => Some(raw_tree),
        Err(error) => {
            // For example, a file was removed after `git add`. The
            // checkpoint then restores files like git checks them out.
            eprintln!("failed to record the exact bytes of a checkpoint: {error}");
            None
        }
    };
    Ok(Snapshot {
        tree,
        raw_tree,
        index: temporary_index,
    })
}

/// A regular file in an index or a tree.
struct FileEntry {
    mode: String,
    object_id: String,
    path: Vec<u8>,
}

/// Returns the regular files (not symbolic links or submodules) of an index.
fn index_files(root: &Path, index: &Path) -> CheckpointResult<Vec<FileEntry>> {
    let output = run_git(root, ["ls-files", "--stage", "-z"], Some(index))?;
    let mut files = Vec::new();
    for record in output.stdout.split(|byte| *byte == 0) {
        // `<mode> <object> <stage>\t<path>`
        let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let metadata = String::from_utf8_lossy(&record[..tab]);
        let mut fields = metadata.split(' ');
        let (Some(mode), Some(object_id), Some("0")) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if is_regular_file_mode(mode) {
            files.push(FileEntry {
                mode: mode.to_string(),
                object_id: object_id.to_string(),
                path: record[tab + 1..].to_vec(),
            });
        }
    }
    Ok(files)
}

/// Returns the regular files of a tree.
fn tree_files(root: &Path, tree: &str) -> CheckpointResult<Vec<FileEntry>> {
    let output = run_git(root, ["ls-tree", "-r", "-z", "--full-tree", tree], None)?;
    let mut files = Vec::new();
    for record in output.stdout.split(|byte| *byte == 0) {
        // `<mode> <type> <object>\t<path>`
        let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let metadata = String::from_utf8_lossy(&record[..tab]);
        let mut fields = metadata.split(' ');
        let (Some(mode), Some("blob"), Some(object_id)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if is_regular_file_mode(mode) {
            files.push(FileEntry {
                mode: mode.to_string(),
                object_id: object_id.to_string(),
                path: record[tab + 1..].to_vec(),
            });
        }
    }
    Ok(files)
}

fn is_regular_file_mode(mode: &str) -> bool {
    matches!(mode, "100644" | "100755")
}

/// Builds the raw tree of a snapshot from its filled index. Git hashes the
/// exact bytes of each file that a conversion can change, without filters,
/// and the tree gets these blobs. All other entries stay the same.
fn build_raw_tree(root: &Path, index: &Path, tree: &str) -> CheckpointResult<String> {
    let files = index_files(root, index)?;
    let paths = files
        .iter()
        .map(|file| file.path.as_slice())
        .collect::<Vec<_>>();
    let attributes = file_attributes(root, index, &paths, &CONVERSION_ATTRIBUTES)?;
    let autocrlf = autocrlf_enabled(root)?;
    let converted = files
        .iter()
        .zip(attributes.chunks(CONVERSION_ATTRIBUTES.len()))
        .filter(|(_, values)| git_can_convert(values, autocrlf))
        .map(|(file, _)| file)
        .collect::<Vec<_>>();
    if converted.is_empty() {
        return Ok(tree.to_string());
    }

    // `--no-filters` hashes the bytes of the file: git applies no line-ending
    // conversion, no `ident`, no encoding and no filter program. Git first
    // only hashes. Then it writes the blobs that differ from the git blob.
    // `-w` also refreshes the time of a blob that the repository has, so
    // that a concurrent `git gc` does not prune it before the checkpoint ref
    // points to it.
    let object_ids = hash_raw_files(root, &converted, false)?;
    let changed = converted
        .iter()
        .zip(&object_ids)
        .filter(|(file, object_id)| **object_id != file.object_id)
        .collect::<Vec<_>>();
    if changed.is_empty() {
        return Ok(tree.to_string());
    }
    let to_write = changed.iter().map(|(file, _)| **file).collect::<Vec<_>>();
    let written = hash_raw_files(root, &to_write, true)?;
    if !written
        .iter()
        .eq(changed.iter().map(|(_, object_id)| *object_id))
    {
        return Err(CheckpointError::Invalid(
            "a file changed while Halv recorded its exact bytes".to_string(),
        ));
    }

    let mut entries = Vec::new();
    for (file, object_id) in &changed {
        entries.extend_from_slice(format!("{} {object_id}\t", file.mode).as_bytes());
        entries.extend_from_slice(&file.path);
        entries.push(0);
    }
    let raw_index = TemporaryIndex::new();
    fs::copy(index, &raw_index.path)?;
    run_git_with_input(
        root,
        ["update-index", "-z", "--index-info"],
        Some(&raw_index.path),
        &entries,
    )?;
    let output = run_git(root, ["write-tree"], Some(&raw_index.path))?;
    stdout_text("write-tree", &output)
}

/// Hashes the exact bytes of the files with `git hash-object --no-filters`,
/// and writes the blobs when `write` is true. Gives one object id for each
/// file, in order.
fn hash_raw_files(root: &Path, files: &[&FileEntry], write: bool) -> CheckpointResult<Vec<String>> {
    let mut paths = Vec::new();
    for file in files {
        paths.extend_from_slice(&quote_stdin_path(&file.path));
        paths.push(b'\n');
    }
    let mut arguments = vec!["hash-object", "--no-filters", "--stdin-paths"];
    if write {
        arguments.push("-w");
    }
    let output = run_git_with_input(root, arguments, None, &paths)?;
    let object_ids = String::from_utf8(output.stdout).map_err(|_| {
        CheckpointError::Invalid("Git returned an invalid raw object id".to_string())
    })?;
    let object_ids = object_ids.lines().map(str::to_string).collect::<Vec<_>>();
    if object_ids.len() != files.len() {
        return Err(CheckpointError::Invalid(
            "Git returned an incomplete list of raw object ids".to_string(),
        ));
    }
    for object_id in &object_ids {
        validate_object_id("raw blob", object_id)?;
    }
    Ok(object_ids)
}

/// The attributes that make git convert the bytes of a file.
const CONVERSION_ATTRIBUTES: [&str; 6] = [
    "text",
    "eol",
    "crlf",
    "ident",
    "working-tree-encoding",
    "filter",
];

/// The value of an attribute, as `git check-attr` gives it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AttributeValue {
    Unspecified,
    Unset,
    Set,
    /// Any other value, for example `auto`, `lf` or `lfs`.
    Value,
}

impl AttributeValue {
    fn parse(value: &[u8]) -> Self {
        match value {
            b"unspecified" => Self::Unspecified,
            b"unset" => Self::Unset,
            b"set" => Self::Set,
            _ => Self::Value,
        }
    }

    fn specified(self) -> bool {
        matches!(self, Self::Set | Self::Value)
    }
}

/// Returns the values of `names` for each path: the values of path `i` are
/// at `i * names.len()`, in the order of `names`.
fn file_attributes(
    root: &Path,
    index: &Path,
    paths: &[&[u8]],
    names: &[&str],
) -> CheckpointResult<Vec<AttributeValue>> {
    if paths.is_empty() || names.is_empty() {
        return Ok(Vec::new());
    }
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path);
        input.push(0);
    }
    let mut arguments = vec!["check-attr", "-z", "--stdin"];
    arguments.extend_from_slice(names);
    let output = run_git_with_input(root, arguments, Some(index), &input)?;
    let fields = output.stdout.split(|byte| *byte == 0).collect::<Vec<_>>();
    // `<path>\0<attribute>\0<value>\0` for each path and attribute, in
    // the order of the input, then an empty field at the end.
    let records = fields.as_chunks::<3>().0;
    if records.len() != paths.len() * names.len() {
        return Err(CheckpointError::Invalid(
            "Git returned an incomplete list of attributes".to_string(),
        ));
    }
    let mut values = Vec::with_capacity(records.len());
    for (position, record) in records.iter().enumerate() {
        if record[0] != paths[position / names.len()]
            || record[1] != names[position % names.len()].as_bytes()
        {
            return Err(CheckpointError::Invalid(
                "Git returned the attributes in an unexpected order".to_string(),
            ));
        }
        values.push(AttributeValue::parse(record[2]));
    }
    Ok(values)
}

/// Reports whether `core.autocrlf` makes git convert line endings of files
/// without a `text` or `eol` attribute (`true` or `input`).
fn autocrlf_enabled(root: &Path) -> CheckpointResult<bool> {
    let output = git_output(root, ["config", "--get", "core.autocrlf"], None)?;
    match output.status.code() {
        Some(0) => {
            let value = String::from_utf8_lossy(&output.stdout)
                .trim()
                .to_ascii_lowercase();
            Ok(!matches!(value.as_str(), "" | "false" | "no" | "off" | "0"))
        }
        Some(1) => Ok(false),
        _ => Err(git_failure("config --get core.autocrlf", &output)),
    }
}

/// Reports whether git can change the bytes of a file with these
/// attributes (in the order of `CONVERSION_ATTRIBUTES`), other than with a
/// filter program. The rule is that of git `convert.c`, with one
/// difference: when git can convert, this function says yes, even if git
/// finds later that the file is binary. Then the raw blob is the same as
/// the git blob.
fn git_can_convert(attributes: &[AttributeValue], autocrlf: bool) -> bool {
    use AttributeValue::{Set, Unset, Unspecified};
    let [text, eol, crlf, ident, encoding, filter] = attributes else {
        return true;
    };
    // A filter (for example git-lfs) gives its own round trip. The
    // checkpoint keeps the filtered blob, as before.
    if filter.specified() {
        return false;
    }
    if *ident == Set || encoding.specified() {
        return true;
    }
    match text {
        Unset => false,
        Unspecified => match crlf {
            Unset => false,
            Unspecified => eol.specified() || autocrlf,
            _ => true,
        },
        _ => true,
    }
}

/// Quotes a path for `git hash-object --stdin-paths`, which reads one path
/// on each line. Git unquotes a line that starts with a double quote.
fn quote_stdin_path(path: &[u8]) -> Vec<u8> {
    let needs_quotes = path.first() == Some(&b'"')
        || path
            .iter()
            .any(|byte| *byte < 0x20 || *byte == 0x7f || *byte == b'\\');
    if !needs_quotes {
        return path.to_vec();
    }
    let mut quoted = vec![b'"'];
    for byte in path {
        match byte {
            b'"' | b'\\' => quoted.extend_from_slice(&[b'\\', *byte]),
            0..=0x1f | 0x7f => quoted.extend_from_slice(format!("\\{byte:03o}").as_bytes()),
            _ => quoted.push(*byte),
        }
    }
    quoted.push(b'"');
    quoted
}

/// Returns the paths of the submodule (gitlink) entries in an index.
fn gitlink_paths(root: &Path, index: &Path) -> CheckpointResult<Vec<Vec<u8>>> {
    let output = run_git(root, ["ls-files", "--stage", "-z"], Some(index))?;
    let mut paths = Vec::<Vec<u8>>::new();
    for record in output.stdout.split(|byte| *byte == 0) {
        let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let path = &record[tab + 1..];
        // A conflict gives one record for each stage of the same path.
        if record.starts_with(b"160000 ") && paths.last().map(Vec::as_slice) != Some(path) {
            paths.push(path.to_vec());
        }
    }
    Ok(paths)
}

/// The message of the commit that holds the raw tree of a checkpoint.
const RAW_TREE_MESSAGE: &str = "halv checkpoint raw tree";

/// Creates the checkpoint commit. Its tree is the tree of git blobs. Its
/// parents are the HEAD commit (if any), then a commit of the raw tree, so
/// that the checkpoint ref keeps the raw blobs too.
fn commit_tree(
    repository: &Repository,
    tree_sha: &str,
    raw_tree: Option<&str>,
) -> CheckpointResult<String> {
    let raw_commit = raw_tree
        .map(|raw_tree| {
            halv_commit(
                repository,
                &[
                    "commit-tree".to_string(),
                    // Only Halv reads this commit. A signature could ask
                    // the user for a key at each checkpoint.
                    "--no-gpg-sign".to_string(),
                    raw_tree.to_string(),
                    "-m".to_string(),
                    RAW_TREE_MESSAGE.to_string(),
                ],
            )
        })
        .transpose()?;
    let mut arguments = vec!["commit-tree".to_string(), tree_sha.to_string()];
    if let Some(head_sha) = &repository.head_sha {
        arguments.push("-p".to_string());
        arguments.push(head_sha.clone());
    }
    if let Some(raw_commit) = raw_commit {
        arguments.push("-p".to_string());
        arguments.push(raw_commit);
    }
    arguments.push("-m".to_string());
    arguments.push("halv checkpoint".to_string());
    halv_commit(repository, &arguments)
}

fn halv_commit(repository: &Repository, arguments: &[String]) -> CheckpointResult<String> {
    let mut command = checkpoint_git_command(&repository.root, arguments, None)?;
    command
        .env("GIT_AUTHOR_NAME", "Halv")
        .env("GIT_AUTHOR_EMAIL", "checkpoint@halv.local")
        .env("GIT_COMMITTER_NAME", "Halv")
        .env("GIT_COMMITTER_EMAIL", "checkpoint@halv.local");
    let output = command.output()?;
    if !output.status.success() {
        return Err(git_failure("commit-tree", &output));
    }
    stdout_text("commit-tree", &output)
}

/// Returns the raw tree of a checkpoint, or `None` for a checkpoint of an
/// older Halv version.
fn checkpoint_raw_tree(root: &Path, checkpoint: &Checkpoint) -> CheckpointResult<Option<String>> {
    let output = run_git(root, ["cat-file", "commit", &checkpoint.commit_sha], None)?;
    let parents = output
        .stdout
        .split(|byte| *byte == b'\n')
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.strip_prefix(b"parent "))
        .map(|parent| String::from_utf8_lossy(parent).into_owned())
        .collect::<Vec<_>>();
    let head_parents = usize::from(checkpoint.head_sha.is_some());
    if parents.len() == head_parents {
        return Ok(None);
    }
    let raw_commit = match parents.as_slice() {
        [raw] if head_parents == 0 => raw,
        [head, raw] if head_parents == 1 && Some(head) == checkpoint.head_sha.as_ref() => raw,
        _ => {
            return Err(CheckpointError::Invalid(format!(
                "checkpoint `{}` has unexpected parents",
                checkpoint.id
            )))
        }
    };
    validate_object_id("raw commit", raw_commit)?;
    let output = run_git(root, ["cat-file", "commit", raw_commit], None)?;
    let message = output
        .stdout
        .split(|byte| *byte == b'\n')
        .skip_while(|line| !line.is_empty())
        .nth(1)
        .unwrap_or_default();
    if message != RAW_TREE_MESSAGE.as_bytes() {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint `{}` has no raw tree commit",
            checkpoint.id
        )));
    }
    let tree_expression = format!("{raw_commit}^{{tree}}");
    let output = run_git(root, ["rev-parse", "--verify", &tree_expression], None)?;
    let raw_tree = stdout_text("verify checkpoint raw tree", &output)?;
    validate_object_id("raw tree", &raw_tree)?;
    Ok(Some(raw_tree))
}

/// The changes from the `current` snapshot to the `target` snapshot. A
/// path is in the result when its git blob or its raw bytes differ, so that
/// a change of line endings alone is restored too.
fn snapshot_changes(
    root: &Path,
    current: &SnapshotTrees<'_>,
    target: &SnapshotTrees<'_>,
) -> CheckpointResult<ChangeSet> {
    let mut changes = diff_trees(root, current.tree, target.tree)?;
    // An older checkpoint has no raw tree. Its git blobs are then the only
    // record, as before.
    let Some(target_raw) = target.raw else {
        return Ok(changes);
    };
    let current_raw = current.raw.unwrap_or(current.tree);
    let raw_changes = diff_trees(root, current_raw, target_raw)?;
    let known = changes
        .modified
        .iter()
        .chain(&changes.created)
        .chain(&changes.deleted)
        .cloned()
        .collect::<BTreeSet<_>>();
    for path in raw_changes
        .modified
        .into_iter()
        .chain(raw_changes.created)
        .chain(raw_changes.deleted)
    {
        if !known.contains(&path) {
            changes.modified.push(path);
        }
    }
    changes.modified.sort();
    Ok(changes)
}

fn diff_trees(root: &Path, current_tree: &str, target_tree: &str) -> CheckpointResult<ChangeSet> {
    let output = run_git(
        root,
        [
            "diff-tree",
            "--no-ext-diff",
            "--no-textconv",
            "--no-commit-id",
            "--no-renames",
            "--name-status",
            "-r",
            "-z",
            current_tree,
            target_tree,
        ],
        None,
    )?;
    parse_changes(&output.stdout)
}

fn parse_changes(output: &[u8]) -> CheckpointResult<ChangeSet> {
    let fields = output
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty())
        .collect::<Vec<_>>();
    if fields.len() % 2 != 0 {
        return Err(CheckpointError::Invalid(
            "Git returned an incomplete checkpoint diff".to_string(),
        ));
    }
    let mut changes = ChangeSet {
        modified: Vec::new(),
        created: Vec::new(),
        deleted: Vec::new(),
    };
    for pair in fields.as_chunks::<2>().0 {
        let status = std::str::from_utf8(pair[0]).map_err(|error| {
            CheckpointError::Invalid(format!("Git returned an invalid change status: {error}"))
        })?;
        let path = String::from_utf8(pair[1].to_vec()).map_err(|_| {
            CheckpointError::Invalid(
                "checkpoint paths must use valid UTF-8 before restore".to_string(),
            )
        })?;
        validate_relative_path(&path)?;
        match status.as_bytes().first().copied() {
            Some(b'A') => changes.created.push(path),
            Some(b'D') => changes.deleted.push(path),
            Some(b'M' | b'T' | b'U' | b'X' | b'B') => changes.modified.push(path),
            _ => {
                return Err(CheckpointError::Invalid(format!(
                    "Git returned unsupported checkpoint status `{status}`"
                )))
            }
        }
    }
    changes.modified.sort();
    changes.created.sort();
    changes.deleted.sort();
    Ok(changes)
}

/// Makes the worktree and the index of the user equal to `target`.
///
/// Git writes the worktree from the index of `current`, which `git add`
/// filled from this worktree. Thus git rewrites only the paths that differ
/// from `target`, and not the files whose stat data in the index of the
/// user are old. Then Halv writes the exact bytes of the raw tree over each
/// changed file that git converted. At the end, the index of the user gets
/// the tree of git blobs, so that `git status` and a commit see the blobs
/// that git itself would store.
fn apply_snapshot(
    repository: &Repository,
    current: &Snapshot,
    target: &SnapshotTrees<'_>,
    changes: &ChangeSet,
) -> CheckpointResult<()> {
    preflight_changes(repository, changes)?;
    run_git(
        &repository.root,
        ["read-tree", "-u", "--reset", target.tree],
        Some(&current.index.path),
    )?;
    if let Some(raw_tree) = target.raw {
        write_raw_files(repository, &current.index.path, raw_tree, changes)?;
    }

    for relative in &changes.deleted {
        let target = repository.root.join(relative_path(relative)?);
        let metadata = match fs::symlink_metadata(&target) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if metadata.file_type().is_dir() && !metadata.file_type().is_symlink() {
            return Err(CheckpointError::Invalid(format!(
                "checkpoint restore refuses to remove directory `{relative}`"
            )));
        }
        fs::remove_file(target)?;
    }
    run_git(
        &repository.root,
        ["read-tree", "--reset", target.tree],
        None,
    )?;
    Ok(())
}

/// Writes the exact bytes of the raw tree to each changed regular file.
/// A file with a filter attribute (for example git-lfs) keeps the bytes
/// that git wrote, because its raw blob is the filtered blob.
fn write_raw_files(
    repository: &Repository,
    index: &Path,
    raw_tree: &str,
    changes: &ChangeSet,
) -> CheckpointResult<()> {
    let changed = changes
        .modified
        .iter()
        .chain(&changes.created)
        .map(|path| path.as_bytes())
        .collect::<BTreeSet<_>>();
    let files = tree_files(&repository.root, raw_tree)?
        .into_iter()
        .filter(|file| changed.contains(file.path.as_slice()))
        .collect::<Vec<_>>();
    if files.is_empty() {
        return Ok(());
    }
    let paths = files
        .iter()
        .map(|file| file.path.as_slice())
        .collect::<Vec<_>>();
    let filters = file_attributes(&repository.root, index, &paths, &["filter"])?;
    let files = files
        .into_iter()
        .zip(filters)
        .filter(|(_, filter)| !filter.specified())
        .map(|(file, _)| file)
        .collect::<Vec<_>>();
    if files.is_empty() {
        return Ok(());
    }

    let mut objects = Vec::new();
    for file in &files {
        objects.extend_from_slice(file.object_id.as_bytes());
        objects.push(b'\n');
    }
    let mut command = checkpoint_git_command(&repository.root, ["cat-file", "--batch"], None)?;
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or_else(|| {
        CheckpointError::Invalid("Git operation `cat-file --batch` has no input pipe".to_string())
    })?;
    let writer = std::thread::spawn(move || stdin.write_all(&objects));
    let stdout = child.stdout.take().ok_or_else(|| {
        CheckpointError::Invalid("Git operation `cat-file --batch` has no output pipe".to_string())
    })?;
    let mut reader = std::io::BufReader::new(stdout);
    let written = files
        .iter()
        .try_for_each(|file| write_raw_file(&repository.root, file, &mut reader));
    drop(reader);
    let output = child.wait_with_output()?;
    let _ = writer.join();
    written?;
    if !output.status.success() {
        return Err(git_failure("cat-file --batch", &output));
    }
    Ok(())
}

/// Reads the next blob from `git cat-file --batch` and writes it to the
/// file, if the bytes on disk differ.
fn write_raw_file(
    root: &Path,
    file: &FileEntry,
    reader: &mut impl BufRead,
) -> CheckpointResult<()> {
    let mut header = String::new();
    reader.read_line(&mut header)?;
    let mut fields = header.trim_end().split(' ');
    let (Some(object_id), Some("blob"), Some(size)) = (fields.next(), fields.next(), fields.next())
    else {
        return Err(CheckpointError::Invalid(format!(
            "Git returned no raw blob for `{}`",
            String::from_utf8_lossy(&file.path)
        )));
    };
    let size = size
        .parse::<usize>()
        .map_err(|_| CheckpointError::Invalid("Git returned an invalid blob size".to_string()))?;
    if object_id != file.object_id {
        return Err(CheckpointError::Invalid(
            "Git returned a different raw blob".to_string(),
        ));
    }
    let mut contents = vec![0; size + 1];
    reader.read_exact(&mut contents)?;
    // Each blob ends with a line feed after its contents.
    contents.pop();

    let relative = String::from_utf8(file.path.clone()).map_err(|_| {
        CheckpointError::Invalid("checkpoint paths must use valid UTF-8 before restore".to_string())
    })?;
    let target = root.join(relative_path(&relative)?);
    validate_target_inside_repository(root, &target)?;
    rewrite_regular_file(&target, &contents).map_err(|error| {
        CheckpointError::Invalid(format!(
            "checkpoint restore could not write `{relative}`: {error}"
        ))
    })?;
    Ok(())
}

/// Replaces the bytes of an existing regular file in place when they
/// differ, and reports whether it wrote. The file keeps its mode, for
/// example the executable bit. The open does not follow a symbolic link in
/// the last component, also when the link appears after a check of the
/// path, and the function refuses anything that is not a regular file.
pub(crate) fn rewrite_regular_file(path: &Path, contents: &[u8]) -> std::io::Result<bool> {
    use std::io::{Read, Seek};
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    let mut current = Vec::new();
    file.read_to_end(&mut current)?;
    if current == contents {
        return Ok(false);
    }
    file.rewind()?;
    file.set_len(0)?;
    file.write_all(contents)?;
    Ok(true)
}

fn preflight_changes(repository: &Repository, changes: &ChangeSet) -> CheckpointResult<()> {
    for relative in changes
        .modified
        .iter()
        .chain(changes.created.iter())
        .chain(changes.deleted.iter())
    {
        let relative_path = relative_path(relative)?;
        let target = repository.root.join(&relative_path);
        validate_target_inside_repository(&repository.root, &target)?;
        if is_ignored(&repository.root, relative)? {
            return Err(CheckpointError::Invalid(format!(
                "checkpoint restore refuses to modify ignored path `{relative}`"
            )));
        }
        if changes.created.contains(relative) {
            if let Ok(metadata) = fs::symlink_metadata(&target) {
                if metadata.file_type().is_dir() && !metadata.file_type().is_symlink() {
                    return Err(CheckpointError::Invalid(format!(
                        "checkpoint restore refuses to replace directory `{relative}`"
                    )));
                }
            }
        }
        if changes.deleted.contains(relative) {
            if let Ok(metadata) = fs::symlink_metadata(&target) {
                if metadata.file_type().is_dir() && !metadata.file_type().is_symlink() {
                    return Err(CheckpointError::Invalid(format!(
                        "checkpoint restore refuses to remove directory `{relative}`"
                    )));
                }
            }
        }
    }
    Ok(())
}

fn validate_target_inside_repository(root: &Path, target: &Path) -> CheckpointResult<()> {
    let canonical_root = fs::canonicalize(root)?;
    let parent = target.parent().ok_or_else(|| {
        CheckpointError::Invalid(format!(
            "checkpoint path `{}` has no parent",
            target.display()
        ))
    })?;
    let existing_parent = parent
        .ancestors()
        .find(|ancestor| ancestor.exists())
        .ok_or_else(|| {
            CheckpointError::Invalid(format!(
                "checkpoint path `{}` has no existing parent",
                target.display()
            ))
        })?;
    let canonical_parent = fs::canonicalize(existing_parent)?;
    if !canonical_parent.starts_with(&canonical_root) {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint path `{}` resolves outside repository `{}`",
            target.display(),
            root.display()
        )));
    }
    Ok(())
}

fn is_ignored(root: &Path, relative: &str) -> CheckpointResult<bool> {
    let output = git_output(
        root,
        ["check-ignore", "--no-index", "--quiet", "--", relative],
        None,
    )?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(git_failure("check-ignore", &output)),
    }
}

fn relative_path(value: &str) -> CheckpointResult<PathBuf> {
    validate_relative_path(value)?;
    Ok(PathBuf::from(value))
}

fn validate_relative_path(value: &str) -> CheckpointResult<()> {
    let path = Path::new(value);
    if value.is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        || path
            .components()
            .next()
            .is_some_and(|component| component.as_os_str() == OsStr::new(".git"))
    {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint path `{value}` is not a safe repository-relative path"
        )));
    }
    Ok(())
}

fn checkpoint_ref(checkpoint_id: &str) -> CheckpointResult<String> {
    let bytes = checkpoint_id.as_bytes();
    let valid = bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        });
    if !valid {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint id `{checkpoint_id}` is invalid"
        )));
    }
    Ok(format!("{CHECKPOINT_REF_PREFIX}/{checkpoint_id}"))
}

fn validate_object_id(kind: &str, object_id: &str) -> CheckpointResult<()> {
    if matches!(object_id.len(), 40 | 64) && object_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Ok(());
    }
    Err(CheckpointError::Invalid(format!(
        "checkpoint {kind} object id is invalid"
    )))
}

fn run_git<I, S>(cwd: &Path, arguments: I, index: Option<&Path>) -> CheckpointResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let arguments = arguments
        .into_iter()
        .map(|argument| argument.as_ref().to_os_string())
        .collect::<Vec<_>>();
    let operation = arguments
        .iter()
        .map(|argument| argument.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    let output = checkpoint_git_command(cwd, &arguments, index)?.output()?;
    if !output.status.success() {
        return Err(git_failure(&operation, &output));
    }
    Ok(output)
}

/// Runs git like `run_git`, and gives `input` to git on its standard input.
fn run_git_with_input<I, S>(
    cwd: &Path,
    arguments: I,
    index: Option<&Path>,
    input: &[u8],
) -> CheckpointResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let arguments = arguments
        .into_iter()
        .map(|argument| argument.as_ref().to_os_string())
        .collect::<Vec<_>>();
    let operation = arguments
        .iter()
        .map(|argument| argument.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    let mut command = checkpoint_git_command(cwd, &arguments, index)?;
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or_else(|| {
        CheckpointError::Invalid(format!("Git operation `{operation}` has no input pipe"))
    })?;
    let input = input.to_vec();
    // Another thread writes the input, so that a full output pipe cannot
    // stop git while Halv writes.
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output()?;
    let written = writer.join();
    if !output.status.success() {
        return Err(git_failure(&operation, &output));
    }
    match written {
        Ok(Ok(())) => Ok(output),
        Ok(Err(error)) => Err(error.into()),
        Err(_) => Err(CheckpointError::Invalid(format!(
            "failed to give input to Git operation `{operation}`"
        ))),
    }
}

fn git_output<I, S>(cwd: &Path, arguments: I, index: Option<&Path>) -> CheckpointResult<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let arguments = arguments
        .into_iter()
        .map(|argument| argument.as_ref().to_os_string())
        .collect::<Vec<_>>();
    checkpoint_git_command(cwd, &arguments, index)?
        .output()
        .map_err(CheckpointError::from)
}

fn checkpoint_git_command<I, S>(
    cwd: &Path,
    arguments: I,
    index: Option<&Path>,
) -> CheckpointResult<Command>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = managed_git_command(cwd).map_err(CheckpointError::Invalid)?;
    command.args(arguments);
    command.env("LC_ALL", "C");
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    Ok(command)
}

fn stdout_text(operation: &str, output: &Output) -> CheckpointResult<String> {
    let value = String::from_utf8(output.stdout.clone()).map_err(|error| {
        CheckpointError::Invalid(format!(
            "Git operation `{operation}` returned invalid UTF-8: {error}"
        ))
    })?;
    let value = value.trim_end_matches(['\r', '\n']);
    if value.is_empty() {
        return Err(CheckpointError::Invalid(format!(
            "Git operation `{operation}` returned no value"
        )));
    }
    Ok(value.to_string())
}

fn git_failure(operation: &str, output: &Output) -> CheckpointError {
    CheckpointError::Git {
        operation: operation.to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    struct TestRepository {
        root: PathBuf,
    }

    impl TestRepository {
        fn new(name: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("halv-checkpoint-{name}-{}", new_uuid_v4()));
            fs::create_dir_all(&root).expect("create test repository");
            git(&root, &["init"]);
            git(&root, &["config", "user.name", "Halv Test"]);
            git(&root, &["config", "user.email", "halv@example.com"]);
            fs::write(root.join("tracked.txt"), "initial\n").expect("write tracked file");
            fs::write(root.join(".gitignore"), "*.ignored\n").expect("write ignore file");
            git(&root, &["add", "."]);
            git(&root, &["commit", "-m", "initial"]);
            Self { root }
        }
    }

    impl Drop for TestRepository {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    struct TestStorage {
        storage: Storage,
        path: PathBuf,
    }

    impl TestStorage {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("halv-checkpoint-{name}-{}.sqlite3", new_uuid_v4()));
            let storage = Storage::open(&path).expect("open test storage");
            Self { storage, path }
        }
    }

    impl Drop for TestStorage {
        fn drop(&mut self) {
            for suffix in ["", "-shm", "-wal"] {
                let _ = fs::remove_file(format!("{}{}", self.path.display(), suffix));
            }
        }
    }

    fn git(root: &Path, arguments: &[&str]) -> Vec<u8> {
        let output = Command::new("git")
            .current_dir(root)
            .args(arguments)
            .output()
            .expect("run test Git command");
        assert!(
            output.status.success(),
            "git {} failed: {}",
            arguments.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    fn checkpoint(storage: &Storage, repository: &TestRepository, session_id: &str) -> Checkpoint {
        create_checkpoint(
            storage,
            session_id,
            &repository.root,
            None,
            "turn",
            "Before turn".to_string(),
            true,
        )
        .expect("create checkpoint")
        .expect("Git repository checkpoint")
    }

    fn status(root: &Path) -> Vec<u8> {
        git(root, &["status", "--porcelain=v1", "-z"])
    }

    #[test]
    fn snapshot_includes_untracked_files_and_excludes_ignored_files() {
        let repository = TestRepository::new("untracked");
        let storage = TestStorage::new("untracked");
        fs::write(repository.root.join("draft.txt"), "draft\n").expect("write draft");
        fs::write(repository.root.join("private.ignored"), "secret\n").expect("write ignored file");

        let checkpoint = checkpoint(&storage.storage, &repository, "session-untracked");
        let names = String::from_utf8(git(
            &repository.root,
            &["ls-tree", "-r", "--name-only", &checkpoint.commit_sha],
        ))
        .expect("tree names use UTF-8");
        assert!(names.lines().any(|name| name == "draft.txt"));
        assert!(!names.lines().any(|name| name == "private.ignored"));
    }

    #[test]
    fn snapshot_does_not_modify_the_worktree_or_real_index() {
        let repository = TestRepository::new("unchanged-index");
        let storage = TestStorage::new("unchanged-index");
        fs::write(repository.root.join("tracked.txt"), "staged\n").expect("write staged state");
        git(&repository.root, &["add", "tracked.txt"]);
        fs::write(repository.root.join("tracked.txt"), "worktree\n").expect("write worktree state");
        fs::write(repository.root.join("draft.txt"), "draft\n").expect("write draft");
        let before = status(&repository.root);

        checkpoint(&storage.storage, &repository, "session-index");

        assert_eq!(status(&repository.root), before);
        assert_eq!(
            fs::read_to_string(repository.root.join("tracked.txt")).expect("read tracked file"),
            "worktree\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_does_not_run_repository_programs() {
        let repository = TestRepository::new("programs");
        let storage = TestStorage::new("programs");
        let sentinel = repository.root.join(".git/halv-program-ran");
        crate::exec::plant_repository_programs(&repository.root, &sentinel);
        fs::write(repository.root.join("draft.txt"), "draft\n").expect("write draft");

        checkpoint(&storage.storage, &repository, "session-programs");
        assert!(
            !sentinel.exists(),
            "checkpoints must not run programs from the repository config"
        );

        git(&repository.root, &["add", "-A"]);
        assert!(
            sentinel.exists(),
            "the planted programs should run in plain Git"
        );
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_keeps_a_standard_repository_lfs_filter() {
        let repository = TestRepository::new("lfs");
        let storage = TestStorage::new("lfs");
        let lfs = crate::exec::FakeGitLfs::new(&repository.root.join(".git"));
        crate::exec::plant_standard_lfs_filter(&repository.root, "*.bin");
        fs::write(repository.root.join("large.bin"), "large content\n").expect("write file");

        let snapshot = {
            let _environment = lfs.activate();
            checkpoint(&storage.storage, &repository, "session-lfs")
        };
        assert!(
            !lfs.runs().is_empty(),
            "checkpoints must keep a standard git-lfs filter from the repository config"
        );
        assert_eq!(
            git(
                &repository.root,
                &[
                    "cat-file",
                    "-p",
                    &format!("{}:large.bin", snapshot.commit_sha)
                ],
            ),
            crate::exec::FakeGitLfs::POINTER.as_bytes()
        );
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_does_not_start_git_lfs_when_the_repository_config_hides_keys() {
        let repository = TestRepository::new("lfs-hidden");
        let storage = TestStorage::new("lfs-hidden");
        let lfs = crate::exec::FakeGitLfs::new(&repository.root.join(".git"));
        crate::exec::plant_standard_lfs_filter(&repository.root, "*.bin");
        // git-lfs reads the second line of the value as an lfs.storage key.
        let hidden_storage = repository.root.join(".git/halv-hidden-storage");
        lfs.git(
            &repository.root,
            &[
                "config",
                "halvtest.note",
                &format!("first\nlfs.storage={}", hidden_storage.display()),
            ],
        );
        fs::write(repository.root.join("large.bin"), "large content\n").expect("write file");

        {
            let _environment = lfs.activate();
            // The required lfs filter has no program, thus git add can fail.
            let _ = create_checkpoint(
                &storage.storage,
                "session-lfs-hidden",
                &repository.root,
                None,
                "turn",
                "Before turn".to_string(),
                true,
            );
        }
        assert!(
            lfs.runs().is_empty(),
            "checkpoints must not start git-lfs when the repository config hides keys"
        );
        assert!(!hidden_storage.exists());

        lfs.git(&repository.root, &["add", "-A"]);
        assert!(
            hidden_storage.join("objects").is_dir(),
            "plain Git should give the hidden lfs.storage key to git-lfs"
        );
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_records_submodules_without_starting_git_in_them() {
        let repository = TestRepository::new("submodule");
        let storage = TestStorage::new("submodule");
        let sentinel = repository.root.join(".git/halv-submodule-program-ran");
        let submodule = crate::exec::plant_submodule_program(&repository.root, &sentinel);
        fs::write(repository.root.join("draft.txt"), "draft\n").expect("write draft");
        let gitlink = |commit: &str| {
            let entry = String::from_utf8(git(&repository.root, &["ls-tree", commit, "sub"]))
                .expect("tree entry uses UTF-8");
            let (metadata, _) = entry.split_once('\t').expect("tree entry has a path");
            metadata.to_string()
        };
        let head = |root: &Path| {
            String::from_utf8(git(root, &["rev-parse", "HEAD"]))
                .expect("commit id uses UTF-8")
                .trim()
                .to_string()
        };
        let initial = head(&submodule);

        let first = checkpoint(&storage.storage, &repository, "session-submodule");
        assert!(
            !sentinel.exists(),
            "checkpoints must not start git in a submodule"
        );
        assert_eq!(
            gitlink(&first.commit_sha),
            format!("160000 commit {initial}")
        );
        let names = String::from_utf8(git(
            &repository.root,
            &["ls-tree", "-r", "--name-only", &first.commit_sha],
        ))
        .expect("tree names use UTF-8");
        assert!(names.lines().any(|name| name == "draft.txt"));

        // Move the submodule HEAD without a checkout, so that git does not
        // read the submodule files.
        let moved = String::from_utf8(git(
            &submodule,
            &[
                "-c",
                "user.name=Halv Test",
                "-c",
                "user.email=halv@example.com",
                "commit-tree",
                "HEAD^{tree}",
                "-p",
                "HEAD",
                "-m",
                "moved",
            ],
        ))
        .expect("commit id uses UTF-8")
        .trim()
        .to_string();
        git(&submodule, &["update-ref", "HEAD", &moved]);
        let second = checkpoint(&storage.storage, &repository, "session-submodule");
        assert!(
            !sentinel.exists(),
            "checkpoints must not start git in a submodule"
        );
        assert_eq!(
            gitlink(&second.commit_sha),
            format!("160000 commit {moved}")
        );

        git(&submodule, &["update-ref", "HEAD", &initial]);
        git(&repository.root, &["add", "-A"]);
        assert!(
            sentinel.exists(),
            "plain Git should run the submodule filter"
        );
    }

    #[test]
    fn restore_returns_to_snapshot_and_preserves_ignored_files() {
        let repository = TestRepository::new("restore");
        let storage = TestStorage::new("restore");
        fs::write(repository.root.join("tracked.txt"), "checkpoint\n")
            .expect("write checkpoint state");
        fs::write(repository.root.join("included.txt"), "included\n").expect("write included file");
        let checkpoint = checkpoint(&storage.storage, &repository, "session-restore");

        fs::write(repository.root.join("tracked.txt"), "later\n").expect("write later state");
        fs::remove_file(repository.root.join("included.txt")).expect("remove included file");
        fs::write(repository.root.join("created-later.txt"), "later\n").expect("write later file");
        fs::write(repository.root.join("cache.ignored"), "keep\n").expect("write ignored file");

        let result =
            restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        assert!(result.modified.contains(&"tracked.txt".to_string()));
        assert!(result.created.contains(&"included.txt".to_string()));
        assert!(result.deleted.contains(&"created-later.txt".to_string()));
        assert_eq!(
            fs::read_to_string(repository.root.join("tracked.txt")).expect("read tracked file"),
            "checkpoint\n"
        );
        assert_eq!(
            fs::read_to_string(repository.root.join("included.txt")).expect("read included file"),
            "included\n"
        );
        assert!(!repository.root.join("created-later.txt").exists());
        assert_eq!(
            fs::read_to_string(repository.root.join("cache.ignored")).expect("read ignored file"),
            "keep\n"
        );
    }

    #[test]
    fn safety_checkpoint_restores_the_pre_restore_state() {
        let repository = TestRepository::new("safety");
        let storage = TestStorage::new("safety");
        fs::write(repository.root.join("tracked.txt"), "checkpoint\n")
            .expect("write checkpoint state");
        let checkpoint = checkpoint(&storage.storage, &repository, "session-safety");
        fs::write(repository.root.join("tracked.txt"), "before restore\n")
            .expect("write pre-restore state");
        fs::write(repository.root.join("pre-restore.txt"), "recover me\n")
            .expect("write pre-restore file");

        let restored =
            restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        let safety = storage
            .storage
            .session_checkpoint(&restored.safety_checkpoint_id)
            .expect("load safety checkpoint")
            .expect("safety checkpoint should exist");
        assert_eq!(safety.kind, "safety");
        assert!(safety.label.contains(&checkpoint.id));
        restore_checkpoint(&storage.storage, &restored.safety_checkpoint_id)
            .expect("restore safety checkpoint");

        assert_eq!(
            fs::read_to_string(repository.root.join("tracked.txt")).expect("read tracked file"),
            "before restore\n"
        );
        assert_eq!(
            fs::read_to_string(repository.root.join("pre-restore.txt"))
                .expect("read pre-restore file"),
            "recover me\n"
        );
    }

    /// The line-ending setups of the user that make git convert files:
    /// the default of Git for Windows, and attributes in the repository.
    #[derive(Clone, Copy, Debug)]
    enum LineEndings {
        Autocrlf,
        Attributes,
    }

    fn line_ending_repository(setup: LineEndings) -> TestRepository {
        let repository = TestRepository::new(&format!("line-endings-{setup:?}"));
        let root = &repository.root;
        match setup {
            LineEndings::Autocrlf => {
                git(root, &["config", "core.autocrlf", "true"]);
            }
            LineEndings::Attributes => {
                git(root, &["config", "core.autocrlf", "false"]);
                fs::write(root.join(".gitattributes"), "* text=auto eol=crlf\n")
                    .expect("write attributes");
            }
        }
        fs::write(root.join("lf.txt"), "one\ntwo\n").expect("write LF file");
        fs::write(root.join("crlf.txt"), "one\r\ntwo\r\n").expect("write CRLF file");
        fs::write(root.join("mixed.txt"), "one\r\ntwo\nthree\r\n").expect("write mixed file");
        fs::write(root.join("eol-only.txt"), "a\nb\n").expect("write LF file");
        fs::write(root.join("binary.bin"), b"\0\r\n\n\r").expect("write binary file");
        git(root, &["add", "-A"]);
        git(root, &["commit", "-m", "line endings"]);
        repository
    }

    #[test]
    fn restore_gives_back_the_exact_bytes_with_line_ending_conversions() {
        for setup in [LineEndings::Autocrlf, LineEndings::Attributes] {
            let repository = line_ending_repository(setup);
            let storage = TestStorage::new("line-endings");
            let root = &repository.root;
            fs::write(root.join("untracked.txt"), "new\n").expect("write untracked file");
            fs::write(root.join("dirty.txt"), "x\r\ny\n").expect("write mixed file");
            let names = [
                "tracked.txt",
                "lf.txt",
                "crlf.txt",
                "mixed.txt",
                "eol-only.txt",
                "binary.bin",
                "untracked.txt",
                "dirty.txt",
            ];
            let read_all = || {
                names
                    .iter()
                    .map(|name| fs::read(root.join(name)).expect("read checkpoint file"))
                    .collect::<Vec<_>>()
            };
            let before = read_all();
            let checkpoint = checkpoint(&storage.storage, &repository, "session-line-endings");

            fs::write(root.join("lf.txt"), "changed\n").expect("change LF file");
            fs::write(root.join("crlf.txt"), "changed\r\n").expect("change CRLF file");
            fs::remove_file(root.join("mixed.txt")).expect("remove mixed file");
            fs::write(root.join("eol-only.txt"), "a\r\nb\r\n").expect("change line endings");
            fs::write(root.join("binary.bin"), b"\0changed").expect("change binary file");
            fs::write(root.join("untracked.txt"), "later\r\n").expect("change untracked file");
            fs::write(root.join("dirty.txt"), "later\n").expect("change mixed file");
            fs::write(root.join("later.txt"), "later\n").expect("write later file");

            let result =
                restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
            assert!(
                result.modified.contains(&"eol-only.txt".to_string()),
                "{setup:?}: a change of line endings alone must be restored: {result:?}"
            );
            assert_eq!(read_all(), before, "{setup:?}: restored bytes differ");
            assert!(!root.join("later.txt").exists());
            // The index gets the git blobs, so git sees no change in the
            // committed files.
            let status = String::from_utf8(status(root)).expect("status uses UTF-8");
            for name in [
                "lf.txt",
                "crlf.txt",
                "mixed.txt",
                "eol-only.txt",
                "binary.bin",
            ] {
                assert!(
                    !status
                        .split('\0')
                        .any(|entry| entry.ends_with(&format!(" {name}"))),
                    "{setup:?}: git reports {name} as changed: {status:?}"
                );
            }

            // The safety checkpoint gives back the bytes before the restore.
            restore_checkpoint(&storage.storage, &result.safety_checkpoint_id)
                .expect("restore safety checkpoint");
            assert_eq!(
                fs::read(root.join("eol-only.txt")).expect("read file"),
                b"a\r\nb\r\n",
                "{setup:?}"
            );
            assert_eq!(
                fs::read(root.join("untracked.txt")).expect("read file"),
                b"later\r\n",
                "{setup:?}"
            );
            assert_eq!(
                fs::read(root.join("lf.txt")).expect("read file"),
                b"changed\n",
                "{setup:?}"
            );
        }
    }

    /// Rewrites a checkpoint like an older Halv version made it: the commit
    /// has no parent with the raw tree.
    fn make_older_checkpoint(
        storage: &Storage,
        repository: &TestRepository,
        checkpoint: &mut Checkpoint,
    ) {
        let head = checkpoint
            .head_sha
            .clone()
            .expect("test repository has a HEAD");
        let older = String::from_utf8(git(
            &repository.root,
            &[
                "-c",
                "user.name=Halv",
                "-c",
                "user.email=checkpoint@halv.local",
                "commit-tree",
                &checkpoint.tree_sha,
                "-p",
                &head,
                "-m",
                "halv checkpoint",
            ],
        ))
        .expect("commit id uses UTF-8")
        .trim()
        .to_string();
        let checkpoint_ref = checkpoint_ref(&checkpoint.id).expect("valid checkpoint ref");
        git(&repository.root, &["update-ref", &checkpoint_ref, &older]);
        storage
            .delete_session_checkpoint(&checkpoint.id)
            .expect("delete checkpoint row");
        checkpoint.commit_sha = older;
        storage
            .insert_session_checkpoint(checkpoint)
            .expect("insert older checkpoint row");
        assert_eq!(
            checkpoint_raw_tree(&repository.root, checkpoint).expect("read raw tree"),
            None
        );
    }

    /// A checkpoint of an older Halv version has no raw tree. It restores
    /// as before: git writes each changed file in its checkout form. Without
    /// a line-ending conversion, these are the bytes of the checkpoint. With
    /// a conversion, only the line endings differ. This is a limit: the
    /// exact bytes of such a checkpoint were never recorded.
    #[test]
    fn restore_of_an_older_checkpoint_without_a_raw_tree_still_works() {
        for autocrlf in [false, true] {
            let repository = TestRepository::new("older");
            let storage = TestStorage::new("older");
            git(
                &repository.root,
                &["config", "core.autocrlf", &autocrlf.to_string()],
            );
            fs::write(repository.root.join("tracked.txt"), "checkpoint\nline\n")
                .expect("write file");
            let mut checkpoint = checkpoint(&storage.storage, &repository, "session-older");
            make_older_checkpoint(&storage.storage, &repository, &mut checkpoint);

            fs::write(repository.root.join("tracked.txt"), "later\n").expect("write later state");
            restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
            let restored =
                fs::read(repository.root.join("tracked.txt")).expect("read tracked file");
            if autocrlf {
                // core.autocrlf=true (the default of Git for Windows) gives
                // CRLF line endings in the checkout form.
                assert_eq!(restored, b"checkpoint\r\nline\r\n");
            } else {
                assert_eq!(restored, b"checkpoint\nline\n");
            }
            assert_eq!(
                restored,
                git(
                    &repository.root,
                    &[
                        "cat-file",
                        "--filters",
                        &format!("{}:tracked.txt", checkpoint.tree_sha)
                    ],
                ),
                "autocrlf: {autocrlf}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn raw_writes_refuse_symbolic_links_and_keep_the_mode() {
        use std::os::unix::fs::PermissionsExt;
        let base =
            std::env::temp_dir().join(format!("halv-checkpoint-raw-write-{}", new_uuid_v4()));
        fs::create_dir_all(&base).expect("create test folder");
        let outside = base.join("outside.txt");
        fs::write(&outside, "outside\n").expect("write outside file");
        let link = base.join("link.txt");
        std::os::unix::fs::symlink(&outside, &link).expect("create symbolic link");
        assert!(rewrite_regular_file(&link, b"changed\n").is_err());
        assert_eq!(fs::read(&outside).expect("read outside file"), b"outside\n");
        assert!(rewrite_regular_file(&base, b"changed\n").is_err());

        let script = base.join("script.sh");
        fs::write(&script, "#!/bin/sh\r\n").expect("write script");
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).expect("set mode");
        assert!(rewrite_regular_file(&script, b"#!/bin/sh\n").expect("rewrite script"));
        assert!(!rewrite_regular_file(&script, b"#!/bin/sh\n").expect("same bytes"));
        assert_eq!(fs::read(&script).expect("read script"), b"#!/bin/sh\n");
        assert_eq!(
            fs::metadata(&script)
                .expect("script metadata")
                .permissions()
                .mode()
                & 0o777,
            0o755
        );
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn quote_stdin_path_escapes_quotes_backslashes_and_control_bytes() {
        assert_eq!(quote_stdin_path(b"plain/file.txt"), b"plain/file.txt");
        assert_eq!(
            quote_stdin_path(b"line\nbreak\\\"q"),
            b"\"line\\012break\\\\\\\"q\""
        );
        assert_eq!(quote_stdin_path(b"\"start"), b"\"\\\"start\"");
    }

    /// Git for Windows refuses these names, so the test runs on Unix.
    #[cfg(unix)]
    #[test]
    fn restore_gives_back_the_exact_bytes_of_files_with_unusual_names() {
        let repository = line_ending_repository(LineEndings::Autocrlf);
        let storage = TestStorage::new("unusual-names");
        let names = [
            "line\nbreak.txt",
            "back\\slash.txt",
            "\"quoted.txt",
            "tab\tcr\r.txt",
        ];
        for name in names {
            fs::write(repository.root.join(name), "one\ntwo\n").expect("write file");
        }
        let checkpoint = checkpoint(&storage.storage, &repository, "session-unusual-names");
        for name in names {
            fs::write(repository.root.join(name), "changed\r\n").expect("change file");
        }

        restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        for name in names {
            assert_eq!(
                fs::read(repository.root.join(name)).expect("read file"),
                b"one\ntwo\n",
                "{name:?}"
            );
        }
    }

    #[test]
    fn preview_changes_nothing_on_disk() {
        let repository = TestRepository::new("preview");
        let storage = TestStorage::new("preview");
        let checkpoint = checkpoint(&storage.storage, &repository, "session-preview");
        fs::write(repository.root.join("tracked.txt"), "later\n").expect("write later state");
        fs::write(repository.root.join("later.txt"), "later\n").expect("write later file");
        let before_status = status(&repository.root);
        let before_contents =
            fs::read_to_string(repository.root.join("tracked.txt")).expect("read tracked file");
        let before_rows = storage
            .storage
            .session_checkpoints("session-preview")
            .expect("list checkpoints");

        let preview =
            preview_checkpoint(&storage.storage, &checkpoint.id).expect("preview checkpoint");

        assert!(preview.modified.contains(&"tracked.txt".to_string()));
        assert!(preview.deleted.contains(&"later.txt".to_string()));
        assert_eq!(status(&repository.root), before_status);
        assert_eq!(
            fs::read_to_string(repository.root.join("tracked.txt")).expect("read tracked file"),
            before_contents
        );
        assert_eq!(
            storage
                .storage
                .session_checkpoints("session-preview")
                .expect("list checkpoints"),
            before_rows
        );
    }

    #[test]
    fn non_git_session_records_no_checkpoint_and_lists_empty() {
        let root = std::env::temp_dir().join(format!("halv-checkpoint-nongit-{}", new_uuid_v4()));
        fs::create_dir_all(&root).expect("create non-Git directory");
        let storage = TestStorage::new("nongit");

        let result = create_checkpoint(
            &storage.storage,
            "session-nongit",
            &root,
            None,
            "turn",
            "Before turn".to_string(),
            true,
        )
        .expect("non-Git checkpoint should not fail");

        assert!(result.is_none());
        assert!(storage
            .storage
            .session_checkpoints("session-nongit")
            .expect("list checkpoints")
            .is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn retention_keeps_fifty_checkpoints_and_deletes_the_oldest_ref() {
        let repository = TestRepository::new("retention");
        let storage = TestStorage::new("retention");
        let oldest = checkpoint(&storage.storage, &repository, "session-retention");
        for index in 1..=50 {
            fs::write(
                repository.root.join("tracked.txt"),
                format!("checkpoint {index}\n"),
            )
            .expect("write checkpoint state");
            checkpoint(&storage.storage, &repository, "session-retention");
        }

        let checkpoints = storage
            .storage
            .session_checkpoints("session-retention")
            .expect("list checkpoints");
        assert_eq!(checkpoints.len(), CHECKPOINT_RETENTION);
        assert!(!checkpoints
            .iter()
            .any(|checkpoint| checkpoint.id == oldest.id));
        let oldest_ref = checkpoint_ref(&oldest.id).expect("valid oldest checkpoint ref");
        let status = Command::new("git")
            .current_dir(&repository.root)
            .args(["show-ref", "--verify", "--quiet", &oldest_ref])
            .status()
            .expect("check oldest checkpoint ref");
        assert!(!status.success());
    }
}
