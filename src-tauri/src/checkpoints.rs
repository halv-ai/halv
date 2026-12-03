use crate::{
    exec::{add_command_config, managed_git_command},
    storage::{new_uuid_v4, Storage, StorageError},
};
use chrono::Utc;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    fmt, fs,
    io::{BufRead, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::{Arc, Mutex, OnceLock, PoisonError},
};
use tauri::{AppHandle, Manager};

const CHECKPOINT_REF_PREFIX: &str = "refs/halv/checkpoints";
const CHECKPOINT_RETENTION: usize = 50;
static RESTORE_LOCK: Mutex<()> = Mutex::new(());
/// One lock for each repository root. A snapshot, a preview and a restore
/// of a repository hold it, so that they do not overlap. For example, two
/// turns that start at the same time make their checkpoints one after the
/// other.
static REPOSITORY_LOCKS: Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());

fn repository_lock(root: &Path) -> Arc<Mutex<()>> {
    REPOSITORY_LOCKS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(root.to_path_buf())
        .or_default()
        .clone()
}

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

/// Which exact bytes a checkpoint recorded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExactBytes {
    /// The checkpoint has the exact bytes of each regular file. A file
    /// with a `filter` attribute (for example git-lfs) comes back through
    /// its filter, as before.
    Complete,
    /// The checkpoint does not have the exact bytes of some files, for
    /// example of a file that changed while Halv recorded the checkpoint.
    Partial,
    /// The checkpoint has no record of exact bytes. An older Halv version
    /// made it, or Halv could not write the record.
    Unrecorded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointPreview {
    pub checkpoint_id: String,
    pub modified: Vec<String>,
    pub created: Vec<String>,
    pub deleted: Vec<String>,
    pub exact_bytes: ExactBytes,
    /// The modified and created files that a restore writes in the
    /// checkout form of git, and not from recorded exact bytes, and whose
    /// bytes git can convert. Their line endings can differ from the
    /// checkpoint.
    pub checkout_form_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResult {
    pub checkpoint_id: String,
    pub safety_checkpoint_id: String,
    pub modified: Vec<String>,
    pub created: Vec<String>,
    pub deleted: Vec<String>,
    pub exact_bytes: ExactBytes,
    /// See `CheckpointPreview::checkout_form_files`.
    pub checkout_form_files: Vec<String>,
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
/// holds the exact bytes of the regular files that Halv recorded. A restore
/// writes these bytes, so that the restored files do not depend on
/// `core.autocrlf`, `core.eol` or `.gitattributes`. A file that the raw tree
/// does not have (a file with a filter, or a file that changed while Halv
/// read it) comes back like git checks it out. `raw_tree` is `None` when
/// Halv could not record the exact bytes.
struct Snapshot {
    tree: String,
    raw_tree: Option<String>,
    /// The regular files without a filter that `raw_tree` does not have,
    /// because they changed while Halv read them. Empty when `raw_tree` is
    /// `None`.
    missing_raw: Vec<Vec<u8>>,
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

/// The raw tree of a stored checkpoint, and the files that it does not
/// have.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RawTreeRecord {
    tree: String,
    missing: MissingExactBytes,
}

/// The regular files without a filter whose exact bytes a checkpoint did
/// not record.
#[derive(Debug, Clone, PartialEq, Eq)]
enum MissingExactBytes {
    /// These files. An empty set means that the record is complete.
    Paths(BTreeSet<String>),
    /// Each file: Halv could not record the exact bytes.
    All,
}

impl RawTreeRecord {
    fn exact_bytes(record: Option<&Self>) -> ExactBytes {
        match record.map(|record| &record.missing) {
            Some(MissingExactBytes::Paths(paths)) if paths.is_empty() => ExactBytes::Complete,
            Some(_) => ExactBytes::Partial,
            None => ExactBytes::Unrecorded,
        }
    }
}

#[derive(Debug, Clone)]
struct ChangeSet {
    modified: Vec<String>,
    created: Vec<String>,
    deleted: Vec<String>,
}

/// What a restore writes in the checkout form of git.
struct CheckoutForm {
    exact_bytes: ExactBytes,
    files: Vec<String>,
}

impl ChangeSet {
    fn preview(&self, checkpoint_id: String, checkout_form: CheckoutForm) -> CheckpointPreview {
        CheckpointPreview {
            checkpoint_id,
            modified: self.modified.clone(),
            created: self.created.clone(),
            deleted: self.deleted.clone(),
            exact_bytes: checkout_form.exact_bytes,
            checkout_form_files: checkout_form.files,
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
    let Some(repository) = resolve_repository(cwd)? else {
        return Ok(None);
    };
    let lock = repository_lock(&repository.root);
    let _guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
    let (checkpoint, _) = record_checkpoint(
        storage,
        &repository,
        session_id,
        turn_id,
        kind,
        label,
        prune,
    )?;
    Ok(Some(checkpoint))
}

/// Records a checkpoint of a repository. The caller holds the lock of the
/// repository.
fn record_checkpoint(
    storage: &Storage,
    repository: &Repository,
    session_id: &str,
    turn_id: Option<String>,
    kind: &str,
    label: String,
    prune: bool,
) -> CheckpointResult<(Checkpoint, Snapshot)> {
    let snapshot = build_snapshot(storage, repository)?;
    let tree_sha = snapshot.tree.clone();
    let commit_sha = commit_tree(
        repository,
        &tree_sha,
        snapshot.raw_tree.as_deref(),
        &snapshot.missing_raw,
    )?;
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
        head_sha: repository.head_sha.clone(),
        branch: repository.branch.clone(),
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
    Ok((checkpoint, snapshot))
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
    let lock = repository_lock(&repository.root);
    let _guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
    let raw_record = checkpoint_raw_tree(&repository.root, &checkpoint)?;
    let current = build_snapshot(storage, &repository)?;
    let target = SnapshotTrees {
        tree: &checkpoint.tree_sha,
        raw: raw_record.as_ref().map(|record| record.tree.as_str()),
    };
    let changes = snapshot_changes(&repository.root, &current.trees(), &target)?;
    let checkout_form = checkout_form(
        &repository.root,
        &current,
        &target,
        raw_record.as_ref(),
        &changes,
    )?;
    Ok(changes.preview(checkpoint.id, checkout_form))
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
    let lock = repository_lock(&repository.root);
    let _guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
    let raw_record = checkpoint_raw_tree(&repository.root, &checkpoint)?;
    let (safety, safety_snapshot) = record_checkpoint(
        storage,
        &repository,
        &checkpoint.session_id,
        None,
        "safety",
        format!("Before restoring {}", checkpoint.id),
        false,
    )?;
    prune_checkpoints(
        storage,
        &checkpoint.session_id,
        &[checkpoint.id.as_str(), safety.id.as_str()],
    )?;
    let target = SnapshotTrees {
        tree: &checkpoint.tree_sha,
        raw: raw_record.as_ref().map(|record| record.tree.as_str()),
    };
    let changes = snapshot_changes(&repository.root, &safety_snapshot.trees(), &target)?;
    let checkout_form = checkout_form(
        &repository.root,
        &safety_snapshot,
        &target,
        raw_record.as_ref(),
        &changes,
    )?;

    if let Err(error) = apply_snapshot(&repository, &safety_snapshot, &target, &changes) {
        let rollback = rollback_to_safety(storage, &repository, &safety_snapshot.trees());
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
        exact_bytes: checkout_form.exact_bytes,
        checkout_form_files: checkout_form.files,
    })
}

fn rollback_to_safety(
    storage: &Storage,
    repository: &Repository,
    safety: &SnapshotTrees<'_>,
) -> CheckpointResult<()> {
    let current = build_snapshot(storage, repository)?;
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

/// Reads the worktree into a snapshot.
///
/// The temporary index starts as a copy of the index of the user. `git add`
/// then hashes only the files whose stat data changed. This one `git add`
/// gives the tree of the snapshot: a later record never moves the tree
/// forward, so that an edit after the start of the snapshot (for example by
/// the agent of the turn) is not in it. The raw index of the repository
/// (see `RawIndex`) gives the exact bytes of each regular file in the same
/// way. Both records must come from the same version of each file. When a
/// file changed after `git add` read it, the raw tree does not record it:
/// the snapshot lists it in `missing_raw`, and a restore gives it back in
/// the checkout form of its git blob.
fn build_snapshot(storage: &Storage, repository: &Repository) -> CheckpointResult<Snapshot> {
    let temporary_index = TemporaryIndex::new();
    if repository.index_path.exists() {
        copy_index(&repository.index_path, &temporary_index.path)?;
    }
    add_worktree(repository, &temporary_index.path)?;
    capture_hook(CapturePoint::Added);
    let output = run_git(
        &repository.root,
        ["write-tree"],
        Some(&temporary_index.path),
    )?;
    let tree = stdout_text("write-tree", &output)?;
    let (raw_tree, missing_raw) = match RawIndex::open(storage, repository) {
        Ok(raw_index) => record_raw_tree(repository, &temporary_index.path, &tree, &raw_index)?,
        Err(error) => {
            eprintln!("failed to open the raw index of a checkpoint: {error}");
            (None, Vec::new())
        }
    };
    Ok(Snapshot {
        tree,
        raw_tree,
        missing_raw,
        index: temporary_index,
    })
}

/// Records the exact bytes of the files of the temporary index, and writes
/// the raw tree. Gives the raw tree, or `None` when Halv could not record
/// the exact bytes, and the files that the raw tree does not have.
fn record_raw_tree(
    repository: &Repository,
    index: &Path,
    tree: &str,
    raw_index: &RawIndex,
) -> CheckpointResult<(Option<String>, Vec<Vec<u8>>)> {
    for pass in 0..2 {
        let record = match record_worktree(index, tree, raw_index) {
            Ok(Some(record)) => record,
            Ok(None) => return Ok((None, Vec::new())),
            Err(error) => {
                eprintln!("failed to record the exact bytes of a checkpoint: {error}");
                return Ok((None, Vec::new()));
            }
        };
        match write_raw_tree(&repository.root, &record.files) {
            Ok(tree) => {
                if !record.unstable.is_empty() {
                    eprintln!(
                        "{} files changed while Halv recorded a checkpoint; the checkpoint keeps only their git blobs",
                        record.unstable.len()
                    );
                }
                return Ok((Some(tree), record.unstable));
            }
            Err(error) => {
                eprintln!("failed to write the raw tree of a checkpoint: {error}");
                // For example, `git gc` removed a raw blob that the raw
                // index still names. Then Halv reads each file again.
                if pass == 0 {
                    raw_index.discard()?;
                }
            }
        }
    }
    Ok((None, Vec::new()))
}

/// How many times a snapshot records the exact bytes when files change
/// while Halv reads them.
const CAPTURE_ATTEMPTS: usize = 3;

/// Records the exact bytes of the regular files of the temporary index in
/// the raw index. The temporary index does not change: a file that changed
/// after `git add` read it stays out of the record. Halv reads a file again
/// only when its raw bytes changed and the file is again the version that
/// `git add` read. `tree` is the tree of the temporary index. Gives `None`
/// when the record failed.
fn record_worktree(
    index: &Path,
    tree: &str,
    raw_index: &RawIndex,
) -> CheckpointResult<Option<RawRecord>> {
    let mut seed = true;
    for attempt in 1..=CAPTURE_ATTEMPTS {
        let record = raw_index.record(index, tree, seed)?;
        if record.unstable.is_empty() {
            return Ok(Some(record));
        }
        if record.seeded && record.attributes_unstable {
            // A `.gitattributes` file changed while Halv started the raw
            // index. Do not keep the entries that it copied, and read each
            // file in the next attempt.
            raw_index.discard()?;
            seed = false;
            if attempt == CAPTURE_ATTEMPTS {
                return Ok(None);
            }
            continue;
        }
        if !record.retryable || attempt == CAPTURE_ATTEMPTS {
            return Ok(Some(record));
        }
    }
    Ok(None)
}

/// Adds every path of the worktree to the temporary index, like `git add -A`.
fn add_worktree(repository: &Repository, index: &Path) -> CheckpointResult<()> {
    // To check a submodule for changes, `git add` starts a git status in the
    // submodule. That process reads the submodule config, which the
    // overrides do not cover. Thus `git add` gets every path except the
    // submodules. Then update-index records the commit of each submodule. It
    // reads only the submodule HEAD.
    let gitlinks = gitlink_paths(&repository.root, index)?;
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
        Some(index),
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
            Some(index),
            &paths,
        )?;
    }
    Ok(())
}

/// The points of a snapshot where a test can change the worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CapturePoint {
    /// After `git add`, before the raw records.
    Added,
    /// At the start of each raw record.
    Recording,
    /// After the raw record, before the checks. `read` is the count of files
    /// that git read for the raw record.
    Recorded { read: usize },
}

/// A function that a test calls at each capture point.
#[cfg(test)]
type CaptureHookFn = Box<dyn FnMut(CapturePoint)>;

#[cfg(test)]
thread_local! {
    static CAPTURE_HOOK: std::cell::RefCell<Option<CaptureHookFn>> =
        const { std::cell::RefCell::new(None) };
}

fn capture_hook(point: CapturePoint) {
    #[cfg(test)]
    CAPTURE_HOOK.with(|hook| {
        if let Some(hook) = hook.borrow_mut().as_mut() {
            hook(point);
        }
    });
    #[cfg(not(test))]
    let _ = point;
}

/// A regular file in an index or a tree.
struct FileEntry {
    mode: String,
    object_id: String,
    path: Vec<u8>,
}

/// The exact bytes of the regular files of a snapshot.
struct RawRecord {
    /// The files with their raw blobs, in index order. The mode is the
    /// mode in the snapshot tree.
    files: Vec<FileEntry>,
    /// The files that changed while Halv read them, in index order. The raw
    /// record does not have these files.
    unstable: Vec<Vec<u8>>,
    /// Whether another record can give the exact bytes of an unstable
    /// file: the file is again the version that `git add` read, but the
    /// raw index read another version.
    retryable: bool,
    /// Whether an unstable file is a `.gitattributes` file.
    attributes_unstable: bool,
    /// Whether this record started the raw index from the temporary index.
    seeded: bool,
}

/// The file in the app data directory that keeps the raw indexes.
const RAW_INDEX_DIRECTORY: &str = "checkpoint-raw";

/// The attributes of the raw repository. The file in `info` wins over each
/// `.gitattributes` file and over `core.attributesFile`, thus git reads
/// the exact bytes of each file: no line-ending conversion, no `ident`, no
/// encoding and no filter program.
const RAW_ATTRIBUTES: &str = "* -text -crlf -eol -ident -filter -working-tree-encoding\n";

/// From this count of files to read, the raw record writes the new blobs
/// into one pack file and not into loose objects.
const RAW_PACK_THRESHOLD: usize = 1000;

/// A Halv-private git index of the exact bytes of the worktree files.
///
/// Git keeps this index like the index of the user: it stores the stat data
/// of each file, and it reads a file again only when the stat data changed,
/// with the racy-git checks of git. A private git directory gives the
/// attributes in `RAW_ATTRIBUTES`, so git hashes each file without
/// conversion. The objects go into the object directory of the repository.
/// The private directory is in the app data directory of Halv, not in the
/// repository, so that an agent cannot change its config or attributes.
/// Halv never writes the config of the user.
struct RawIndex {
    root: PathBuf,
    git_dir: PathBuf,
    /// The object directory of the repository, as git gives it (relative
    /// to the root or absolute).
    objects: String,
}

impl RawIndex {
    fn open(storage: &Storage, repository: &Repository) -> CheckpointResult<Self> {
        let data_dir = storage
            .database_path()
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .ok_or_else(|| {
                CheckpointError::Invalid("checkpoint storage has no directory".to_string())
            })?;
        let root = &repository.root;
        let output = run_git(
            root,
            ["rev-parse", "--absolute-git-dir", "--git-path", "objects"],
            None,
        )?;
        let text = String::from_utf8(output.stdout).map_err(|_| {
            CheckpointError::Invalid("Git returned a git directory that is not UTF-8".to_string())
        })?;
        let mut lines = text.lines();
        let (Some(git_dir), Some(objects)) = (lines.next(), lines.next()) else {
            return Err(CheckpointError::Invalid(
                "Git returned no git directory".to_string(),
            ));
        };
        let object_format = match git_output(root, ["rev-parse", "--show-object-format"], None) {
            Ok(output) if output.status.success() => {
                stdout_text("rev-parse --show-object-format", &output)?
            }
            // Git before 2.29 knows only SHA-1.
            _ => "sha1".to_string(),
        };
        if !matches!(object_format.as_str(), "sha1" | "sha256") {
            return Err(CheckpointError::Invalid(format!(
                "Git returned an unknown object format `{object_format}`"
            )));
        }

        let mut hasher = Sha256::new();
        hasher.update(git_dir.as_bytes());
        let key = crate::lower_hex::lower_hex(&hasher.finalize());
        let private = data_dir.join(RAW_INDEX_DIRECTORY).join(&key[..32]);
        crate::app_data::create_private_dir(&private)?;
        for directory in ["info", "objects", "refs"] {
            fs::create_dir_all(private.join(directory))?;
        }
        let config = if object_format == "sha1" {
            "[core]\n\trepositoryformatversion = 0\n\tbare = false\n".to_string()
        } else {
            format!(
                "[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tobjectFormat = {object_format}\n"
            )
        };
        write_if_changed(&private.join("HEAD"), b"ref: refs/heads/raw\n")?;
        write_if_changed(&private.join("config"), config.as_bytes())?;
        write_if_changed(
            &private.join("info").join("attributes"),
            RAW_ATTRIBUTES.as_bytes(),
        )?;
        Ok(Self {
            root: root.clone(),
            git_dir: private,
            objects: objects.to_string(),
        })
    }

    fn index_path(&self) -> PathBuf {
        self.git_dir.join("index")
    }

    /// Prepares a git command in the raw repository.
    fn command<I, S>(&self, arguments: I) -> CheckpointResult<Command>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let mut command = checkpoint_git_command(&self.root, arguments, None)?;
        // The work tree is the current directory, the root of the
        // repository. A relative path does not depend on the path form of
        // the platform (for example `\\?\C:\` on Windows).
        command
            .env("GIT_DIR", &self.git_dir)
            .env("GIT_WORK_TREE", ".")
            .env("GIT_OBJECT_DIRECTORY", &self.objects)
            .env("GIT_INDEX_FILE", self.index_path());
        Ok(command)
    }

    /// Returns the stage-0 entries of the raw index: the mode and the
    /// object id of each path.
    fn entries(&self) -> CheckpointResult<BTreeMap<Vec<u8>, (String, String)>> {
        let mut entries = BTreeMap::new();
        if !self.index_path().exists() {
            return Ok(entries);
        }
        let output = run_command(
            self.command(["ls-files", "--stage", "-z"])?,
            "ls-files --stage",
            None,
        )?;
        for record in output.stdout.split(|byte| *byte == 0) {
            // `<mode> <object> <stage>\t<path>`
            let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
                continue;
            };
            let metadata = String::from_utf8_lossy(&record[..tab]);
            let mut fields = metadata.split(' ');
            if let (Some(mode), Some(object_id), Some("0")) =
                (fields.next(), fields.next(), fields.next())
            {
                validate_object_id("raw blob", object_id)?;
                entries.insert(
                    record[tab + 1..].to_vec(),
                    (mode.to_string(), object_id.to_string()),
                );
            }
        }
        Ok(entries)
    }

    /// Returns the paths of the raw index whose file changed or is gone.
    fn changed_paths(&self) -> CheckpointResult<BTreeSet<Vec<u8>>> {
        if !self.index_path().exists() {
            return Ok(BTreeSet::new());
        }
        let output = run_command(
            self.command(["ls-files", "--modified", "--deleted", "-z"])?,
            "ls-files --modified --deleted",
            None,
        )?;
        Ok(null_separated_paths(&output.stdout))
    }

    /// Runs `git update-index` in the raw repository with these paths on
    /// its standard input.
    fn update(
        &self,
        arguments: &[&str],
        config: Vec<(String, String)>,
        paths: &[&[u8]],
    ) -> CheckpointResult<()> {
        let mut command = self.command(arguments)?;
        add_command_config(&mut command, config);
        let input = paths
            .iter()
            .flat_map(|path| path.iter().copied().chain([0]))
            .collect::<Vec<u8>>();
        run_command(command, &arguments.join(" "), Some(&input))?;
        Ok(())
    }

    /// Records the exact bytes of the regular files of the temporary index.
    ///
    /// Git reads a file only when its stat data in the raw index changed.
    /// Then Halv checks that no file changed after git read it, in either
    /// index: `ls-files --modified` compares the stat data, and for a racy
    /// entry the contents. For the temporary index git compares the clean
    /// form, for the raw index the exact bytes. When neither index reports
    /// a file, the file has one version F, the git blob is clean(F), and the
    /// raw blob is F. Each other file is unstable, and the record leaves it
    /// out. The temporary index never changes here, thus the git blob of an
    /// unstable file stays the version that `git add` read. With `seed`, a
    /// missing raw index starts from the temporary index (see `seed`).
    ///
    /// The check of the temporary index reads the `.gitattributes` files
    /// from `tree`, the tree of the temporary index, when git can do this.
    /// Thus a `.gitattributes` file that changed after `git add` does not
    /// change the clean form that git compares. With an older git, such a
    /// change can make a file look changed; the record then leaves the file
    /// out, which is safe.
    fn record(&self, index: &Path, tree: &str, seed: bool) -> CheckpointResult<RawRecord> {
        capture_hook(CapturePoint::Recording);
        let (files, sparse) = snapshot_files(&self.root, index)?;
        let seeded = seed && !sparse && !self.index_path().exists();
        if seeded {
            self.seed(index, &files)?;
        }
        let existing = self.entries()?;
        let dirty = self.changed_paths()?;
        let candidates = files
            .iter()
            .filter(|file| match existing.get(&file.path) {
                Some((mode, _)) => !is_regular_file_mode(mode) || dirty.contains(&file.path),
                None => true,
            })
            .collect::<Vec<_>>();
        // A filter (for example git-lfs) gives its own round trip, and the
        // file can be large. The checkpoint keeps the filtered blob, as
        // before, and the raw index does not read the file.
        let filtered = filtered_paths(&self.root, index, &candidates)?;
        let wanted = files
            .iter()
            .map(|file| file.path.as_slice())
            .collect::<BTreeSet<_>>();
        let removed = existing
            .keys()
            .filter(|path| !wanted.contains(path.as_slice()) || filtered.contains(*path))
            .map(Vec::as_slice)
            .collect::<Vec<_>>();
        if !removed.is_empty() {
            self.update(
                &["update-index", "--force-remove", "-z", "--stdin"],
                Vec::new(),
                &removed,
            )?;
        }
        let read = candidates
            .iter()
            .filter(|file| !filtered.contains(&file.path))
            .map(|file| file.path.as_slice())
            .collect::<Vec<_>>();
        if !read.is_empty() {
            let mut config = Vec::new();
            if read.len() >= RAW_PACK_THRESHOLD && git_adds_blobs_to_one_pack(&self.root) {
                // With a threshold of one byte, git streams each new blob
                // into one pack file. Many loose objects would make the next
                // git command of the user start `git gc --auto`.
                config.push(("core.bigFileThreshold".to_string(), "1".to_string()));
            }
            self.update(
                &["update-index", "--add", "--remove", "-z", "--stdin"],
                config,
                &read,
            )?;
        }
        capture_hook(CapturePoint::Recorded { read: read.len() });

        let recorded = if removed.is_empty() && read.is_empty() {
            existing
        } else {
            self.entries()?
        };
        validate_object_id("snapshot tree", tree)?;
        let mut arguments = Vec::new();
        let attribute_source = format!("--attr-source={tree}");
        if git_reads_attributes_from_a_tree(&self.root) {
            arguments.push(attribute_source.as_str());
        }
        arguments.extend(["ls-files", "--modified", "--deleted", "-z"]);
        let changed = run_git(&self.root, arguments, Some(index))?;
        // A file that changed after `git add` read it: its git blob is the
        // older version, which the raw index cannot read again.
        let changed_after_add = null_separated_paths(&changed.stdout);
        let changed_raw = self.changed_paths()?;
        let mut raw_files = Vec::new();
        let mut unstable = Vec::new();
        let mut retryable = false;
        let mut attributes_unstable = false;
        for file in files {
            if filtered.contains(&file.path) {
                continue;
            }
            let raw = recorded
                .get(&file.path)
                .filter(|(mode, _)| is_regular_file_mode(mode));
            let after_add = changed_after_add.contains(&file.path);
            match raw {
                Some((_, object_id)) if !after_add && !changed_raw.contains(&file.path) => {
                    raw_files.push(FileEntry {
                        mode: file.mode,
                        object_id: object_id.clone(),
                        path: file.path,
                    });
                }
                _ => {
                    retryable |= !after_add;
                    attributes_unstable |= file
                        .path
                        .rsplit(|byte| *byte == b'/')
                        .next()
                        .is_some_and(|name| name == b".gitattributes");
                    unstable.push(file.path);
                }
            }
        }
        Ok(RawRecord {
            files: raw_files,
            unstable,
            retryable,
            attributes_unstable,
            seeded,
        })
    }

    /// Starts the raw index from the temporary index.
    ///
    /// For a file that git does not convert, the git blob is the exact
    /// bytes, thus the entry of the temporary index, with its stat data, is
    /// also the raw entry of the file. The seed keeps only these entries, so
    /// that the first record reads only the files that git can convert or
    /// filter. The seed becomes the raw index in one rename.
    fn seed(&self, index: &Path, files: &[FileEntry]) -> CheckpointResult<()> {
        let seed = self.git_dir.join("index.seed");
        let result = self.write_seed(index, files, &seed);
        if result.is_err() {
            let _ = fs::remove_file(&seed);
        }
        result
    }

    fn write_seed(&self, index: &Path, files: &[FileEntry], seed: &Path) -> CheckpointResult<()> {
        copy_index(index, seed)?;
        // The raw index must not name a split-index base in the git
        // directory of the repository.
        run_git(
            &self.root,
            [
                "-c",
                "core.splitIndex=false",
                "update-index",
                "--no-split-index",
            ],
            Some(seed),
        )?;
        let paths = files
            .iter()
            .map(|file| file.path.as_slice())
            .collect::<Vec<_>>();
        // `git add` read the `.gitattributes` files of the worktree. One
        // can change after it, and the temporary index has the version that
        // `git add` read. A file is converted when the attributes of either
        // version say so, so that the seed keeps no converted entry.
        let worktree = file_attributes(&self.root, index, &paths, &CONVERSION_ATTRIBUTES, false)?;
        let cached = file_attributes(&self.root, index, &paths, &CONVERSION_ATTRIBUTES, true)?;
        let autocrlf = autocrlf_enabled(&self.root)?;
        let converted = paths
            .iter()
            .zip(worktree.chunks(CONVERSION_ATTRIBUTES.len()))
            .zip(cached.chunks(CONVERSION_ATTRIBUTES.len()))
            .filter(|((_, worktree), cached)| {
                git_can_convert(worktree, autocrlf) || git_can_convert(cached, autocrlf)
            })
            .map(|((path, _), _)| *path)
            .collect::<Vec<_>>();
        if !converted.is_empty() {
            let mut command = self.command(["update-index", "--force-remove", "-z", "--stdin"])?;
            command.env("GIT_INDEX_FILE", seed);
            let input = converted
                .iter()
                .flat_map(|path| path.iter().copied().chain([0]))
                .collect::<Vec<u8>>();
            run_command(command, "update-index --force-remove", Some(&input))?;
        }
        fs::rename(seed, self.index_path())?;
        Ok(())
    }

    /// Removes the raw index, so that the next record reads each file.
    fn discard(&self) -> CheckpointResult<()> {
        match fs::remove_file(self.index_path()) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

/// Copies a git index and keeps its modification time. Git compares the
/// time of each entry with the time of the index file to find a racily
/// clean entry: a file that changed in the same second as the index write,
/// with the same size. A copy with a new time would hide such a change from
/// `git add`.
fn copy_index(from: &Path, to: &Path) -> CheckpointResult<()> {
    fs::copy(from, to)?;
    let modified = fs::metadata(from)?.modified()?;
    fs::File::options()
        .write(true)
        .open(to)?
        .set_modified(modified)?;
    Ok(())
}

/// Writes a file when its contents differ.
fn write_if_changed(path: &Path, contents: &[u8]) -> CheckpointResult<()> {
    if fs::read(path).is_ok_and(|current| current == contents) {
        return Ok(());
    }
    fs::write(path, contents)?;
    Ok(())
}

/// Gives the major and minor version of git, or `(0, 0)` when git does not
/// give a version.
fn git_version(root: &Path) -> (u32, u32) {
    static VERSION: OnceLock<(u32, u32)> = OnceLock::new();
    *VERSION.get_or_init(|| {
        let Ok(output) = git_output(root, ["version"], None) else {
            return (0, 0);
        };
        if !output.status.success() {
            return (0, 0);
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mut numbers = text
            .trim()
            .strip_prefix("git version ")
            .unwrap_or_default()
            .split(['.', ' '])
            .map(|part| part.parse::<u32>().unwrap_or(0));
        let major = numbers.next().unwrap_or(0);
        let minor = numbers.next().unwrap_or(0);
        (major, minor)
    })
}

/// Reports whether `git update-index --stdin` puts the blobs of a large
/// `core.bigFileThreshold` into one pack. Git does this from version 2.37.
/// An older git writes one pack for each blob.
fn git_adds_blobs_to_one_pack(root: &Path) -> bool {
    git_version(root) >= (2, 37)
}

/// Reports whether git knows the option `--attr-source`, which reads the
/// `.gitattributes` files from a tree and not from the worktree. Git has
/// this global option from version 2.41 (`check-attr --source` is older).
fn git_reads_attributes_from_a_tree(root: &Path) -> bool {
    git_version(root) >= (2, 41)
}

/// Splits NUL-terminated paths into a set.
fn null_separated_paths(output: &[u8]) -> BTreeSet<Vec<u8>> {
    output
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(<[u8]>::to_vec)
        .collect()
}

/// Returns the regular files of the temporary index that git keeps up to
/// date: stage 0, without the `assume-unchanged` or `skip-worktree` bit. Git
/// does not read the other files, thus their git blob can be older than
/// the file, and the raw record must not have them. Also reports whether
/// the index has `skip-worktree` entries (a sparse checkout).
fn snapshot_files(root: &Path, index: &Path) -> CheckpointResult<(Vec<FileEntry>, bool)> {
    let output = run_git(root, ["ls-files", "--stage", "-v", "-z"], Some(index))?;
    let mut files = Vec::new();
    let mut sparse = false;
    for record in output.stdout.split(|byte| *byte == 0) {
        // `<tag> <mode> <object> <stage>\t<path>`
        let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let metadata = String::from_utf8_lossy(&record[..tab]);
        let mut fields = metadata.split(' ');
        let tag = fields.next();
        sparse |= matches!(tag, Some("S" | "s"));
        let (Some("H"), Some(mode), Some(object_id), Some("0")) =
            (tag, fields.next(), fields.next(), fields.next())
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
    Ok((files, sparse))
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
/// attributes (in the order of `CONVERSION_ATTRIBUTES`). The rule is that
/// of git `convert.c`, with one difference: when git can convert, this
/// function says yes, even if git finds later that the file is binary.
fn git_can_convert(attributes: &[AttributeValue], autocrlf: bool) -> bool {
    use AttributeValue::{Unset, Unspecified};
    let [text, eol, crlf, ident, encoding, filter] = attributes else {
        return true;
    };
    if filter.specified() || ident.specified() || encoding.specified() {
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

/// Returns the paths of these files that have a `filter` attribute.
fn filtered_paths(
    root: &Path,
    index: &Path,
    files: &[&FileEntry],
) -> CheckpointResult<BTreeSet<Vec<u8>>> {
    let paths = files
        .iter()
        .map(|file| file.path.as_slice())
        .collect::<Vec<_>>();
    let filters = file_attributes(root, index, &paths, &["filter"], false)?;
    Ok(paths
        .into_iter()
        .zip(filters)
        .filter(|(_, filter)| filter.specified())
        .map(|(path, _)| path.to_vec())
        .collect())
}

/// Writes the raw tree of a record: a tree with only the recorded files.
/// A file that the raw tree does not have is not recorded, and a restore
/// gives it back like git checks it out.
fn write_raw_tree(root: &Path, files: &[FileEntry]) -> CheckpointResult<String> {
    let mut entries = Vec::new();
    for file in files {
        entries.extend_from_slice(format!("{} {}\t", file.mode, file.object_id).as_bytes());
        entries.extend_from_slice(&file.path);
        entries.push(0);
    }
    let raw_index = TemporaryIndex::new();
    run_git_with_input(
        root,
        ["update-index", "-z", "--index-info"],
        Some(&raw_index.path),
        &entries,
    )?;
    // write-tree fails when a blob is missing.
    let output = run_git(root, ["write-tree"], Some(&raw_index.path))?;
    stdout_text("write-tree", &output)
}

fn is_regular_file_mode(mode: &str) -> bool {
    matches!(mode, "100644" | "100755")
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
/// at `i * names.len()`, in the order of `names`. With `cached`, git reads
/// only the `.gitattributes` files of the index.
fn file_attributes(
    root: &Path,
    index: &Path,
    paths: &[&[u8]],
    names: &[&str],
    cached: bool,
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
    if cached {
        arguments.push("--cached");
    }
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

/// The line of the raw tree commit message that lists the files without
/// exact bytes: `all`, or a JSON array of paths.
const MISSING_EXACT_BYTES: &str = "Missing exact bytes: ";

/// The message of the raw tree commit: the first line, then the files
/// without exact bytes, when there are any.
fn raw_tree_message(missing: Option<&[Vec<u8>]>) -> String {
    let mut message = RAW_TREE_MESSAGE.to_string();
    match missing {
        None => {
            message.push_str("\n\n");
            message.push_str(MISSING_EXACT_BYTES);
            message.push_str("all");
        }
        Some([]) => {}
        Some(paths) => {
            let paths = paths
                .iter()
                .map(|path| String::from_utf8_lossy(path).into_owned())
                .collect::<Vec<_>>();
            // JSON escapes each line break and control character, so the
            // list is one line.
            let list = serde_json::to_string(&paths).unwrap_or_else(|_| "all".to_string());
            message.push_str("\n\n");
            message.push_str(MISSING_EXACT_BYTES);
            message.push_str(&list);
        }
    }
    message.push('\n');
    message
}

/// Reads the files without exact bytes from the message of a raw tree
/// commit. A list that Halv cannot read counts as each file.
fn parse_missing_exact_bytes(message: &[u8]) -> MissingExactBytes {
    let Some(value) = message
        .split(|byte| *byte == b'\n')
        .find_map(|line| line.strip_prefix(MISSING_EXACT_BYTES.as_bytes()))
    else {
        return MissingExactBytes::Paths(BTreeSet::new());
    };
    match serde_json::from_slice::<Vec<String>>(value) {
        Ok(paths) => MissingExactBytes::Paths(paths.into_iter().collect()),
        Err(_) => MissingExactBytes::All,
    }
}

/// Creates the checkpoint commit. Its tree is the tree of git blobs. Its
/// parents are the HEAD commit (if any), then a commit of the raw tree, so
/// that the checkpoint ref keeps the raw blobs too. The message of the raw
/// tree commit lists the files without exact bytes. When Halv could not
/// record the exact bytes (`raw_tree` is `None`), the raw tree commit has
/// an empty tree and says so, thus a restore does not take the checkpoint
/// for one of an older Halv version.
fn commit_tree(
    repository: &Repository,
    tree_sha: &str,
    raw_tree: Option<&str>,
    missing_raw: &[Vec<u8>],
) -> CheckpointResult<String> {
    let raw = match raw_tree {
        Some(raw_tree) => Some((raw_tree.to_string(), raw_tree_message(Some(missing_raw)))),
        None => match write_raw_tree(&repository.root, &[]) {
            Ok(empty) => Some((empty, raw_tree_message(None))),
            Err(error) => {
                eprintln!("failed to write the empty raw tree of a checkpoint: {error}");
                None
            }
        },
    };
    let raw_commit = raw
        .map(|(raw_tree, message)| {
            // Only Halv reads this commit. A signature could ask the user
            // for a key at each checkpoint. The message, which can name
            // paths, goes on the standard input.
            halv_commit(
                repository,
                &[
                    "commit-tree".to_string(),
                    "--no-gpg-sign".to_string(),
                    raw_tree,
                    "-F".to_string(),
                    "-".to_string(),
                ],
                Some(message.as_bytes()),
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
    halv_commit(repository, &arguments, None)
}

fn halv_commit(
    repository: &Repository,
    arguments: &[String],
    input: Option<&[u8]>,
) -> CheckpointResult<String> {
    let mut command = checkpoint_git_command(&repository.root, arguments, None)?;
    command
        .env("GIT_AUTHOR_NAME", "Halv")
        .env("GIT_AUTHOR_EMAIL", "checkpoint@halv.local")
        .env("GIT_COMMITTER_NAME", "Halv")
        .env("GIT_COMMITTER_EMAIL", "checkpoint@halv.local");
    let output = run_command(command, "commit-tree", input)?;
    stdout_text("commit-tree", &output)
}

/// Returns the raw tree of a checkpoint and the files that it does not
/// have, or `None` for a checkpoint of an older Halv version.
fn checkpoint_raw_tree(
    root: &Path,
    checkpoint: &Checkpoint,
) -> CheckpointResult<Option<RawTreeRecord>> {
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
        .skip(1)
        .collect::<Vec<_>>();
    if message.first().copied().unwrap_or_default() != RAW_TREE_MESSAGE.as_bytes() {
        return Err(CheckpointError::Invalid(format!(
            "checkpoint `{}` has no raw tree commit",
            checkpoint.id
        )));
    }
    let missing = parse_missing_exact_bytes(&message[1..].join(&b'\n'));
    let tree_expression = format!("{raw_commit}^{{tree}}");
    let output = run_git(root, ["rev-parse", "--verify", &tree_expression], None)?;
    let raw_tree = stdout_text("verify checkpoint raw tree", &output)?;
    validate_object_id("raw tree", &raw_tree)?;
    Ok(Some(RawTreeRecord {
        tree: raw_tree,
        missing,
    }))
}

/// Finds the modified and created files that a restore to `target` writes
/// in the checkout form of git, and not from recorded exact bytes, and
/// whose bytes git can convert (see `git_can_convert`). A file with a
/// `filter` attribute is not in the list: it comes back through its
/// filter, as in a checkpoint with complete exact bytes.
fn checkout_form(
    root: &Path,
    current: &Snapshot,
    target: &SnapshotTrees<'_>,
    raw_record: Option<&RawTreeRecord>,
    changes: &ChangeSet,
) -> CheckpointResult<CheckoutForm> {
    let exact_bytes = RawTreeRecord::exact_bytes(raw_record);
    let written = changes
        .modified
        .iter()
        .chain(&changes.created)
        .collect::<BTreeSet<_>>();
    let candidates = match raw_record.map(|record| &record.missing) {
        Some(MissingExactBytes::Paths(paths)) => written
            .into_iter()
            .filter(|path| paths.contains(*path))
            .cloned()
            .collect::<Vec<_>>(),
        // The regular files of the target that the raw tree does not have.
        Some(MissingExactBytes::All) | None => {
            let mut without_raw = tree_files(root, target.tree)?
                .into_iter()
                .map(|file| file.path)
                .collect::<BTreeSet<_>>();
            if let Some(raw_tree) = target.raw {
                for file in tree_files(root, raw_tree)? {
                    without_raw.remove(&file.path);
                }
            }
            written
                .into_iter()
                .filter(|path| without_raw.contains(path.as_bytes()))
                .cloned()
                .collect()
        }
    };
    if candidates.is_empty() {
        return Ok(CheckoutForm {
            exact_bytes,
            files: candidates,
        });
    }
    // The restore can change the attributes. Then Halv does not know the
    // attributes of the checkout, and lists each file.
    let attributes_change = changes
        .modified
        .iter()
        .chain(&changes.created)
        .chain(&changes.deleted)
        .any(|path| path.rsplit('/').next() == Some(".gitattributes"));
    if attributes_change {
        return Ok(CheckoutForm {
            exact_bytes,
            files: candidates,
        });
    }
    let paths = candidates
        .iter()
        .map(|path| path.as_bytes())
        .collect::<Vec<_>>();
    let attributes = file_attributes(
        root,
        &current.index.path,
        &paths,
        &CONVERSION_ATTRIBUTES,
        false,
    )?;
    let autocrlf = autocrlf_enabled(root)?;
    let filter = CONVERSION_ATTRIBUTES
        .iter()
        .position(|name| *name == "filter")
        .unwrap_or(CONVERSION_ATTRIBUTES.len() - 1);
    let files = candidates
        .into_iter()
        .zip(attributes.chunks(CONVERSION_ATTRIBUTES.len()))
        .filter(|(_, values)| {
            git_can_convert(values, autocrlf)
                && !values.get(filter).is_some_and(|value| value.specified())
        })
        .map(|(path, _)| path)
        .collect();
    Ok(CheckoutForm { exact_bytes, files })
}

/// The changes from the `current` snapshot to the `target` snapshot. A
/// path is in the result when its git blob or its raw bytes differ, so that
/// a change of line endings alone is restored too.
fn snapshot_changes(
    root: &Path,
    current: &SnapshotTrees<'_>,
    target: &SnapshotTrees<'_>,
) -> CheckpointResult<ChangeSet> {
    let mut changes = parse_changes(&diff_trees(root, current.tree, target.tree)?)?;
    // An older checkpoint has no raw tree. Its git blobs are then the only
    // record, as before.
    let Some(target_raw) = target.raw else {
        return Ok(changes);
    };
    let current_raw = current.raw.unwrap_or(current.tree);
    let known = changes
        .modified
        .iter()
        .chain(&changes.created)
        .chain(&changes.deleted)
        .cloned()
        .collect::<BTreeSet<_>>();
    for (status, path) in parse_statuses(&diff_trees(root, current_raw, target_raw)?)? {
        // A path that only the current raw tree has is not recorded in the
        // target. Git restores it, thus the raw tree adds no change.
        if status != b'D' && !known.contains(&path) {
            changes.modified.push(path);
        }
    }
    changes.modified.sort();
    Ok(changes)
}

fn diff_trees(root: &Path, current_tree: &str, target_tree: &str) -> CheckpointResult<Vec<u8>> {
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
    Ok(output.stdout)
}

/// Parses `git diff-tree --name-status -z` into the first letter of each
/// status (`A`, `D` or `M`; `M` stands for each other change) and the path.
fn parse_statuses(output: &[u8]) -> CheckpointResult<Vec<(u8, String)>> {
    let fields = output
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty())
        .collect::<Vec<_>>();
    if fields.len() % 2 != 0 {
        return Err(CheckpointError::Invalid(
            "Git returned an incomplete checkpoint diff".to_string(),
        ));
    }
    let mut statuses = Vec::new();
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
        let status = match status.as_bytes().first().copied() {
            Some(b'A') => b'A',
            Some(b'D') => b'D',
            Some(b'M' | b'T' | b'U' | b'X' | b'B') => b'M',
            _ => {
                return Err(CheckpointError::Invalid(format!(
                    "Git returned unsupported checkpoint status `{status}`"
                )))
            }
        };
        statuses.push((status, path));
    }
    Ok(statuses)
}

fn parse_changes(output: &[u8]) -> CheckpointResult<ChangeSet> {
    let mut changes = ChangeSet {
        modified: Vec::new(),
        created: Vec::new(),
        deleted: Vec::new(),
    };
    for (status, path) in parse_statuses(output)? {
        match status {
            b'A' => changes.created.push(path),
            b'D' => changes.deleted.push(path),
            _ => changes.modified.push(path),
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

/// Writes the exact bytes of the raw tree to each changed regular file that
/// the raw tree has. A file with a filter attribute (for example git-lfs)
/// keeps the bytes that git wrote.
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
    let filters = file_attributes(&repository.root, index, &paths, &["filter"], false)?;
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
    let command = checkpoint_git_command(cwd, &arguments, index)?;
    run_command(command, &operation, Some(input))
}

/// Runs a prepared git command, with `input` on its standard input when
/// given, and fails when git fails.
fn run_command(
    mut command: Command,
    operation: &str,
    input: Option<&[u8]>,
) -> CheckpointResult<Output> {
    let Some(input) = input else {
        let output = command.output()?;
        if !output.status.success() {
            return Err(git_failure(operation, &output));
        }
        return Ok(output);
    };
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
        return Err(git_failure(operation, &output));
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

    /// A storage in its own folder, which also holds the raw indexes.
    struct TestStorage {
        storage: Storage,
        folder: PathBuf,
    }

    impl TestStorage {
        fn new(name: &str) -> Self {
            let folder =
                std::env::temp_dir().join(format!("halv-checkpoint-{name}-{}", new_uuid_v4()));
            fs::create_dir_all(&folder).expect("create test storage folder");
            let storage = Storage::open(folder.join("halv.sqlite3")).expect("open test storage");
            Self { storage, folder }
        }
    }

    impl Drop for TestStorage {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.folder);
        }
    }

    /// Calls `hook` at each capture point of the snapshots on this thread
    /// until the guard drops.
    struct CaptureHook;

    impl CaptureHook {
        fn set(hook: impl FnMut(CapturePoint) + 'static) -> Self {
            CAPTURE_HOOK.with(|current| *current.borrow_mut() = Some(Box::new(hook)));
            Self
        }
    }

    impl Drop for CaptureHook {
        fn drop(&mut self) {
            CAPTURE_HOOK.with(|current| *current.borrow_mut() = None);
        }
    }

    /// Returns the bytes of a path in the raw tree of a checkpoint, or
    /// `None` when the raw tree does not have the path.
    fn raw_bytes(root: &Path, checkpoint: &Checkpoint, path: &str) -> Option<Vec<u8>> {
        let raw_tree = checkpoint_raw_tree(root, checkpoint)
            .expect("read raw tree")
            .expect("checkpoint has a raw tree")
            .tree;
        let output = Command::new("git")
            .current_dir(root)
            .args(["cat-file", "blob", &format!("{raw_tree}:{path}")])
            .output()
            .expect("run git cat-file");
        output.status.success().then_some(output.stdout)
    }

    /// Returns the bytes of a path in the git tree of a checkpoint.
    fn git_blob(root: &Path, checkpoint: &Checkpoint, path: &str) -> Vec<u8> {
        git(
            root,
            &[
                "cat-file",
                "blob",
                &format!("{}:{path}", checkpoint.tree_sha),
            ],
        )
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
            assert_eq!(result.exact_bytes, ExactBytes::Complete, "{setup:?}");
            assert!(
                result.checkout_form_files.is_empty(),
                "{setup:?}: {result:?}"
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
            let preview =
                preview_checkpoint(&storage.storage, &checkpoint.id).expect("preview checkpoint");
            assert_eq!(preview.exact_bytes, ExactBytes::Unrecorded);
            // Without a conversion, the checkout form is the exact bytes.
            let expected = if autocrlf {
                vec!["tracked.txt".to_string()]
            } else {
                Vec::new()
            };
            assert_eq!(
                preview.checkout_form_files, expected,
                "autocrlf: {autocrlf}"
            );
            let result =
                restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
            assert_eq!(result.exact_bytes, ExactBytes::Unrecorded);
            assert_eq!(result.checkout_form_files, expected, "autocrlf: {autocrlf}");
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

    /// A repository like a checkout of Git for Windows: core.autocrlf=true
    /// and CRLF files on disk.
    fn crlf_repository(name: &str) -> TestRepository {
        let repository = TestRepository::new(name);
        let root = &repository.root;
        git(root, &["config", "core.autocrlf", "true"]);
        fs::write(root.join("a.txt"), "aaaa\r\n").expect("write a.txt");
        fs::write(root.join("b.txt"), "bbbb\r\n").expect("write b.txt");
        git(root, &["add", "-A"]);
        git(root, &["commit", "-m", "crlf"]);
        repository
    }

    #[test]
    fn a_checkpoint_reads_only_the_files_that_changed() {
        let repository = crlf_repository("hot");
        let storage = TestStorage::new("hot");
        let root = &repository.root;
        let reads = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let _hook = CaptureHook::set({
            let reads = reads.clone();
            move |point| {
                if let CapturePoint::Recorded { read } = point {
                    reads.borrow_mut().push(read);
                }
            }
        });

        // The first checkpoint reads each regular file: .gitignore,
        // tracked.txt, a.txt and b.txt.
        checkpoint(&storage.storage, &repository, "session-hot");
        assert_eq!(reads.take(), vec![4]);
        checkpoint(&storage.storage, &repository, "session-hot");
        assert_eq!(reads.take(), vec![0]);
        fs::write(root.join("a.txt"), "changed\r\n").expect("change a.txt");
        let changed = checkpoint(&storage.storage, &repository, "session-hot");
        assert_eq!(reads.take(), vec![1]);
        assert_eq!(
            raw_bytes(root, &changed, "a.txt").as_deref(),
            Some(&b"changed\r\n"[..])
        );
        assert_eq!(
            raw_bytes(root, &changed, "b.txt").as_deref(),
            Some(&b"bbbb\r\n"[..])
        );
    }

    /// A file that git does not convert has the same git blob and raw blob,
    /// so the first record reads only the files that git can convert.
    #[test]
    fn the_first_record_reads_only_the_files_that_git_can_convert() {
        let repository = TestRepository::new("seed");
        let storage = TestStorage::new("seed");
        let root = &repository.root;
        git(root, &["config", "core.autocrlf", "false"]);
        fs::write(root.join(".gitattributes"), "*.txt text\n").expect("write attributes");
        fs::write(root.join("a.txt"), "one\r\ntwo\r\n").expect("write a.txt");
        fs::write(root.join("data.bin"), b"\0\r\n").expect("write data.bin");
        fs::write(root.join("plain.md"), "plain\r\n").expect("write plain.md");
        git(root, &["add", "-A"]);
        git(
            root,
            &["-c", "core.safecrlf=false", "commit", "-m", "attributes"],
        );
        fs::write(root.join("a.txt"), "one\r\nthree\r\n").expect("change a.txt");
        let reads = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let _hook = CaptureHook::set({
            let reads = reads.clone();
            move |point| {
                if let CapturePoint::Recorded { read } = point {
                    reads.borrow_mut().push(read);
                }
            }
        });

        // Only tracked.txt and a.txt have the text attribute.
        let checkpoint = checkpoint(&storage.storage, &repository, "session-seed");
        assert_eq!(reads.take(), vec![2]);
        for (name, bytes) in [
            ("a.txt", &b"one\r\nthree\r\n"[..]),
            ("tracked.txt", b"initial\n"),
            ("data.bin", b"\0\r\n"),
            ("plain.md", b"plain\r\n"),
            (".gitattributes", b"*.txt text\n"),
        ] {
            assert_eq!(
                raw_bytes(root, &checkpoint, name).as_deref(),
                Some(bytes),
                "{name}"
            );
        }
        assert_eq!(git_blob(root, &checkpoint, "a.txt"), b"one\nthree\n");
    }

    /// The case of the review: an agent writes a file after `git add` read
    /// it, while the raw index is cold. The checkpoint must keep the version
    /// that `git add` read, in both trees or only in the git tree, and must
    /// not move forward to the edit. The file loses only its exact bytes,
    /// and the checkpoint records that.
    #[test]
    fn a_file_that_changes_after_git_add_keeps_its_version_from_before_the_edit() {
        let repository = crlf_repository("race");
        let storage = TestStorage::new("race");
        let root = repository.root.clone();
        let records = std::rc::Rc::new(std::cell::Cell::new(0));
        let hook = CaptureHook::set({
            let root = root.clone();
            let records = records.clone();
            move |point| match point {
                CapturePoint::Added => {
                    fs::write(root.join("a.txt"), "agent edit\r\n").expect("edit a.txt");
                }
                CapturePoint::Recording => records.set(records.get() + 1),
                CapturePoint::Recorded { .. } => {}
            }
        });

        let checkpoint = checkpoint(&storage.storage, &repository, "session-race");
        drop(hook);
        // Another record cannot give the bytes that `git add` read.
        assert_eq!(records.get(), 1);
        assert_eq!(git_blob(&root, &checkpoint, "a.txt"), b"aaaa\n");
        assert_eq!(raw_bytes(&root, &checkpoint, "a.txt"), None);
        assert_eq!(
            raw_bytes(&root, &checkpoint, "b.txt").as_deref(),
            Some(&b"bbbb\r\n"[..])
        );
        let record = checkpoint_raw_tree(&root, &checkpoint)
            .expect("read raw tree")
            .expect("checkpoint has a raw tree");
        assert_eq!(
            record.missing,
            MissingExactBytes::Paths(BTreeSet::from(["a.txt".to_string()]))
        );

        // The preview and the restore say that a.txt comes back in the
        // checkout form, and the restore undoes the edit.
        let preview =
            preview_checkpoint(&storage.storage, &checkpoint.id).expect("preview checkpoint");
        assert_eq!(preview.modified, vec!["a.txt".to_string()]);
        assert_eq!(preview.exact_bytes, ExactBytes::Partial);
        assert_eq!(preview.checkout_form_files, vec!["a.txt".to_string()]);
        let result =
            restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        assert_eq!(result.exact_bytes, ExactBytes::Partial);
        assert_eq!(result.checkout_form_files, vec!["a.txt".to_string()]);
        assert_eq!(
            fs::read(root.join("a.txt")).expect("read a.txt"),
            git(
                &root,
                &[
                    "cat-file",
                    "--filters",
                    &format!("{}:a.txt", checkpoint.tree_sha)
                ],
            )
        );
        assert_eq!(
            fs::read(root.join("a.txt")).expect("read a.txt"),
            b"aaaa\r\n"
        );

        // The safety checkpoint has the edit.
        restore_checkpoint(&storage.storage, &result.safety_checkpoint_id)
            .expect("restore safety checkpoint");
        assert_eq!(
            fs::read(root.join("a.txt")).expect("read a.txt"),
            b"agent edit\r\n"
        );
    }

    /// The same edit after a warm record: a hot snapshot reads only the
    /// edited file, and it also keeps the version from before the edit.
    #[test]
    fn an_edit_after_git_add_of_a_hot_snapshot_is_not_in_the_checkpoint() {
        let repository = crlf_repository("race-hot");
        let storage = TestStorage::new("race-hot");
        let root = repository.root.clone();
        checkpoint(&storage.storage, &repository, "session-race-hot");
        fs::write(root.join("a.txt"), "before turn\r\n").expect("write a.txt");
        let hook = CaptureHook::set({
            let root = root.clone();
            move |point| {
                if point == CapturePoint::Added {
                    fs::write(root.join("a.txt"), "agent edit\r\n").expect("edit a.txt");
                }
            }
        });
        let checkpoint = checkpoint(&storage.storage, &repository, "session-race-hot");
        drop(hook);
        assert_eq!(git_blob(&root, &checkpoint, "a.txt"), b"before turn\n");
        assert_eq!(raw_bytes(&root, &checkpoint, "a.txt"), None);

        restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        assert_eq!(
            fs::read(root.join("a.txt")).expect("read a.txt"),
            b"before turn\r\n"
        );
    }

    /// A file changes after `git add`, and changes back before the checks,
    /// with the same size. Its git blob is still that of the file, but the
    /// raw index read the other version.
    #[test]
    fn a_file_that_changes_and_changes_back_during_a_record_is_read_again() {
        let repository = crlf_repository("change-back");
        let storage = TestStorage::new("change-back");
        let root = repository.root.clone();
        let mut step = 0;
        let _hook = CaptureHook::set({
            let root = root.clone();
            move |point| {
                let path = root.join("a.txt");
                match (step, point) {
                    (0, CapturePoint::Added) => {
                        fs::write(&path, "xxxx\r\n").expect("edit a.txt");
                        step = 1;
                    }
                    (1, CapturePoint::Recorded { .. }) => {
                        fs::write(&path, "aaaa\r\n").expect("restore a.txt");
                        // Another time stamp, also on a file system with
                        // coarse times.
                        fs::File::options()
                            .write(true)
                            .open(&path)
                            .and_then(|file| {
                                file.set_modified(
                                    std::time::SystemTime::now()
                                        + std::time::Duration::from_secs(10),
                                )
                            })
                            .expect("set the time of a.txt");
                        step = 2;
                    }
                    _ => {}
                }
            }
        });

        let checkpoint = checkpoint(&storage.storage, &repository, "session-change-back");
        assert_eq!(git_blob(&root, &checkpoint, "a.txt"), b"aaaa\n");
        assert_eq!(
            raw_bytes(&root, &checkpoint, "a.txt").as_deref(),
            Some(&b"aaaa\r\n"[..])
        );
    }

    /// A file that the raw index reads in another version each time, and
    /// that is again the version of `git add` at each check. Halv reads it
    /// again, and after the last attempt the raw tree leaves it out.
    #[test]
    fn a_file_that_keeps_changing_is_left_out_of_the_raw_tree() {
        let repository = crlf_repository("unstable");
        let storage = TestStorage::new("unstable");
        let root = repository.root.clone();
        let attempts = std::rc::Rc::new(std::cell::Cell::new(0));
        let hook = CaptureHook::set({
            let root = root.clone();
            let attempts = attempts.clone();
            move |point| {
                let path = root.join("a.txt");
                match point {
                    CapturePoint::Added => {}
                    CapturePoint::Recording => {
                        attempts.set(attempts.get() + 1);
                        fs::write(&path, format!("edi{}\r\n", attempts.get())).expect("edit a.txt");
                    }
                    CapturePoint::Recorded { .. } => {
                        fs::write(&path, "aaaa\r\n").expect("restore a.txt");
                        fs::File::options()
                            .write(true)
                            .open(&path)
                            .and_then(|file| {
                                file.set_modified(
                                    std::time::SystemTime::now()
                                        + std::time::Duration::from_secs(10 * attempts.get()),
                                )
                            })
                            .expect("set the time of a.txt");
                    }
                }
            }
        });
        let checkpoint = checkpoint(&storage.storage, &repository, "session-unstable");
        drop(hook);
        assert_eq!(attempts.get(), CAPTURE_ATTEMPTS as u64);
        assert_eq!(git_blob(&root, &checkpoint, "a.txt"), b"aaaa\n");
        assert_eq!(raw_bytes(&root, &checkpoint, "a.txt"), None);
        assert_eq!(
            raw_bytes(&root, &checkpoint, "b.txt").as_deref(),
            Some(&b"bbbb\r\n"[..])
        );

        // The restore gives the file back like git checks it out.
        fs::write(root.join("a.txt"), "later\r\n").expect("change a.txt");
        fs::write(root.join("b.txt"), "later\n").expect("change b.txt");
        let result =
            restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        assert_eq!(result.exact_bytes, ExactBytes::Partial);
        assert_eq!(result.checkout_form_files, vec!["a.txt".to_string()]);
        assert_eq!(
            fs::read(root.join("a.txt")).expect("read a.txt"),
            git(
                &root,
                &[
                    "cat-file",
                    "--filters",
                    &format!("{}:a.txt", checkpoint.tree_sha)
                ],
            )
        );
        assert_eq!(
            fs::read(root.join("b.txt")).expect("read b.txt"),
            b"bbbb\r\n"
        );
    }

    /// A `.gitattributes` file that appears after `git add` must not make
    /// the first record copy a converted git blob as the exact bytes. It
    /// must also not make the check of the temporary index see a change:
    /// the check uses the attributes of the snapshot tree.
    #[test]
    fn attributes_that_appear_after_git_add_do_not_change_the_first_record() {
        let repository = crlf_repository("attributes-race");
        let storage = TestStorage::new("attributes-race");
        let root = repository.root.clone();
        let hook = CaptureHook::set({
            let root = root.clone();
            move |point| {
                if point == CapturePoint::Added {
                    fs::write(root.join(".gitattributes"), "* -text\n").expect("write attributes");
                    // A new time without a new size makes git compare the
                    // contents of the file in the check, on each platform.
                    for name in ["a.txt", "b.txt"] {
                        fs::File::options()
                            .write(true)
                            .open(root.join(name))
                            .and_then(|file| {
                                file.set_modified(
                                    std::time::SystemTime::now()
                                        + std::time::Duration::from_secs(10),
                                )
                            })
                            .expect("set the time of the file");
                    }
                }
            }
        });
        let checkpoint = checkpoint(&storage.storage, &repository, "session-attributes-race");
        drop(hook);
        assert_eq!(git_blob(&root, &checkpoint, "a.txt"), b"aaaa\n");
        let raw = raw_bytes(&root, &checkpoint, "a.txt");
        if git_reads_attributes_from_a_tree(&root) {
            assert_eq!(raw.as_deref(), Some(&b"aaaa\r\n"[..]));
        } else {
            // An older git reads the new attributes in the check. Then the
            // record leaves the file out, but never keeps the git blob.
            assert_ne!(raw.as_deref(), Some(&b"aaaa\n"[..]));
        }
    }

    /// The record of the files without exact bytes survives names with
    /// line breaks and quotes, and a checkpoint without a raw record says
    /// so.
    #[test]
    fn the_raw_tree_commit_records_the_files_without_exact_bytes() {
        let names = [
            b"plain.txt".to_vec(),
            b"line\nbreak \"quoted\".txt".to_vec(),
            "dir/\u{e9}t\u{e9}.txt".as_bytes().to_vec(),
        ];
        let message = raw_tree_message(Some(&names[..]));
        assert_eq!(message.lines().count(), 3, "{message:?}");
        let body = message
            .split_once("\n\n")
            .map(|(_, body)| body)
            .expect("message has a body");
        assert_eq!(
            parse_missing_exact_bytes(body.as_bytes()),
            MissingExactBytes::Paths(
                names
                    .iter()
                    .map(|name| String::from_utf8(name.clone()).expect("UTF-8 name"))
                    .collect()
            )
        );
        assert_eq!(
            raw_tree_message(Some(&[][..])),
            format!("{RAW_TREE_MESSAGE}\n")
        );
        assert_eq!(
            parse_missing_exact_bytes(b""),
            MissingExactBytes::Paths(BTreeSet::new())
        );
        assert_eq!(
            parse_missing_exact_bytes(b"Missing exact bytes: all"),
            MissingExactBytes::All
        );

        // A checkpoint without a raw record.
        let repository = crlf_repository("no-raw");
        let storage = TestStorage::new("no-raw");
        let root = &repository.root;
        let resolved = resolve_repository(root)
            .expect("resolve repository")
            .expect("Git repository");
        let tree = String::from_utf8(git(root, &["rev-parse", "HEAD^{tree}"]))
            .expect("tree id uses UTF-8")
            .trim()
            .to_string();
        let commit = commit_tree(&resolved, &tree, None, &[]).expect("commit checkpoint");
        let checkpoint = Checkpoint {
            id: new_uuid_v4(),
            session_id: "session-no-raw".to_string(),
            turn_id: None,
            repo_root: root.to_string_lossy().into_owned(),
            commit_sha: commit.clone(),
            tree_sha: tree,
            head_sha: resolved.head_sha.clone(),
            branch: resolved.branch.clone(),
            kind: "turn".to_string(),
            label: "Before turn".to_string(),
            created_at: Utc::now().to_rfc3339(),
        };
        git(
            root,
            &[
                "update-ref",
                &checkpoint_ref(&checkpoint.id).expect("valid ref"),
                &commit,
            ],
        );
        storage
            .storage
            .insert_session_checkpoint(&checkpoint)
            .expect("insert checkpoint");
        let record = checkpoint_raw_tree(root, &checkpoint)
            .expect("read raw tree")
            .expect("checkpoint has a raw tree commit");
        assert_eq!(record.missing, MissingExactBytes::All);

        // The same size as the checkpoint version: git sees the change only
        // with its racy-git check (see `copy_index`).
        fs::write(root.join("a.txt"), "later\n").expect("change a.txt");
        let preview =
            preview_checkpoint(&storage.storage, &checkpoint.id).expect("preview checkpoint");
        assert_eq!(preview.modified, vec!["a.txt".to_string()]);
        assert_eq!(preview.exact_bytes, ExactBytes::Partial);
        assert_eq!(preview.checkout_form_files, vec!["a.txt".to_string()]);
        restore_checkpoint(&storage.storage, &checkpoint.id).expect("restore checkpoint");
        assert_eq!(
            fs::read(root.join("a.txt")).expect("read a.txt"),
            b"aaaa\r\n"
        );
    }

    /// A file that changes with the same size in the second of the last
    /// index write. Only the racy-git check of git can see the change, and
    /// it needs the time of the index file. The CI run of an earlier head
    /// missed such an edit, because the copy of the index had a new time.
    #[test]
    fn a_same_size_edit_in_the_second_of_the_index_write_is_in_the_checkpoint() {
        let repository = crlf_repository("racy");
        let storage = TestStorage::new("racy");
        let root = &repository.root;
        let path = root.join("a.txt");
        let set_time = |path: &Path, time: std::time::SystemTime| {
            fs::File::options()
                .write(true)
                .open(path)
                .and_then(|file| file.set_modified(time))
                .expect("set file time");
        };
        let written = fs::metadata(&path)
            .expect("a.txt metadata")
            .modified()
            .expect("a.txt time");
        // Same size and same time as the indexed version, and the index
        // file has that time too: the entry is racily clean.
        fs::write(&path, "bbbb\r\n").expect("edit a.txt");
        set_time(&path, written);
        set_time(&root.join(".git").join("index"), written);

        let checkpoint = checkpoint(&storage.storage, &repository, "session-racy");
        assert_eq!(git_blob(root, &checkpoint, "a.txt"), b"bbbb\n");
        assert_eq!(
            raw_bytes(root, &checkpoint, "a.txt").as_deref(),
            Some(&b"bbbb\r\n"[..])
        );
    }

    #[test]
    fn concurrent_checkpoints_of_one_repository_do_not_overlap() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let repository = crlf_repository("concurrent");
        let storage = TestStorage::new("concurrent");
        let active = Arc::new(AtomicUsize::new(0));
        let overlap = Arc::new(AtomicBool::new(false));
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let _hook = CaptureHook::set({
                        let active = active.clone();
                        let overlap = overlap.clone();
                        move |point| match point {
                            CapturePoint::Added => {
                                if active.fetch_add(1, Ordering::SeqCst) > 0 {
                                    overlap.store(true, Ordering::SeqCst);
                                }
                                std::thread::sleep(std::time::Duration::from_millis(20));
                            }
                            CapturePoint::Recorded { .. } => {
                                active.fetch_sub(1, Ordering::SeqCst);
                            }
                            CapturePoint::Recording => {}
                        }
                    });
                    barrier.wait();
                    let checkpoint =
                        checkpoint(&storage.storage, &repository, "session-concurrent");
                    assert_eq!(
                        raw_bytes(&repository.root, &checkpoint, "a.txt").as_deref(),
                        Some(&b"aaaa\r\n"[..])
                    );
                });
            }
        });
        assert!(!overlap.load(Ordering::SeqCst), "two snapshots overlapped");
    }

    #[test]
    fn a_checkpoint_reads_the_files_again_after_git_gc_removed_raw_blobs() {
        let repository = crlf_repository("gc");
        let storage = TestStorage::new("gc");
        let root = &repository.root;
        let first = checkpoint(&storage.storage, &repository, "session-gc");
        let raw_tree = checkpoint_raw_tree(root, &first)
            .expect("read raw tree")
            .expect("checkpoint has a raw tree")
            .tree;
        let raw_blob = String::from_utf8(git(root, &["rev-parse", &format!("{raw_tree}:a.txt")]))
            .expect("object id uses UTF-8")
            .trim()
            .to_string();
        let refs = String::from_utf8(git(
            root,
            &["for-each-ref", "--format=%(refname)", CHECKPOINT_REF_PREFIX],
        ))
        .expect("refs use UTF-8");
        for name in refs.lines() {
            git(root, &["update-ref", "-d", name]);
        }
        git(root, &["reflog", "expire", "--expire=now", "--all"]);
        git(root, &["gc", "--prune=now", "--quiet"]);
        assert!(!Command::new("git")
            .current_dir(root)
            .args(["cat-file", "-e", &raw_blob])
            .status()
            .expect("check raw blob")
            .success());

        let second = checkpoint(&storage.storage, &repository, "session-gc");
        assert_eq!(
            raw_bytes(root, &second, "a.txt").as_deref(),
            Some(&b"aaaa\r\n"[..])
        );
    }

    #[test]
    fn checkpoints_keep_the_raw_index_out_of_the_repository() {
        let repository = crlf_repository("private");
        let storage = TestStorage::new("private");
        let git_dir = repository.root.join(".git");
        let names = || {
            let mut names = fs::read_dir(&git_dir)
                .expect("list git directory")
                .map(|entry| entry.expect("git directory entry").file_name())
                .collect::<Vec<_>>();
            names.sort();
            names
        };
        let config = fs::read(git_dir.join("config")).expect("read config");
        let before = names();

        checkpoint(&storage.storage, &repository, "session-private");
        fs::write(repository.root.join("a.txt"), "changed\n").expect("change a.txt");
        checkpoint(&storage.storage, &repository, "session-private");

        assert_eq!(
            fs::read(git_dir.join("config")).expect("read config"),
            config
        );
        assert_eq!(names(), before);
        assert!(!git_dir.join("info").join("attributes").exists());
        assert!(storage.folder.join(RAW_INDEX_DIRECTORY).is_dir());
    }

    #[test]
    fn the_first_record_of_many_files_writes_one_pack() {
        let repository = crlf_repository("pack");
        let storage = TestStorage::new("pack");
        let root = &repository.root;
        if !git_adds_blobs_to_one_pack(root) {
            return;
        }
        let folder = root.join("many");
        fs::create_dir_all(&folder).expect("create folder");
        for index in 0..RAW_PACK_THRESHOLD {
            fs::write(
                folder.join(format!("{index}.txt")),
                format!("file {index}\r\n"),
            )
            .expect("write file");
        }
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "many"]);
        git(root, &["gc", "--quiet"]);
        let count = |key: &str| {
            let output =
                String::from_utf8(git(root, &["count-objects", "-v"])).expect("count uses UTF-8");
            output
                .lines()
                .find_map(|line| line.strip_prefix(key))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .expect("count-objects value")
        };
        let loose = count("count:");
        let packs = count("packs:");

        let checkpoint = checkpoint(&storage.storage, &repository, "session-pack");
        assert_eq!(
            raw_bytes(root, &checkpoint, "many/7.txt").as_deref(),
            Some(&b"file 7\r\n"[..])
        );
        // The trees and commits of the checkpoint are loose, the raw blobs
        // are in one new pack.
        assert!(count("count:") < loose + 10);
        assert_eq!(count("packs:"), packs + 1);
    }
}
