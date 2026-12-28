//! Keeps the folders of the app read-only for sandboxed commands and patches.
//!
//! The app data folder holds the RTK and Crux launchers, the agent CLIs that
//! Halv installs, and the private config files of the agent sessions. On macOS
//! the CLIs are in the runtime folder next to it. Processes outside the sandbox
//! use these files, so a project that contains the folders, such as the home
//! folder, must not make them writable.
//!
//! A write root inside one of the folders stays writable: Halv keeps its
//! worktrees in the app data folder, and the user can approve a patch there.

use super::{path_is_within, path_is_within_protected, protected_names::file_identity};
use std::path::{Path, PathBuf};
#[cfg(not(test))]
use std::sync::OnceLock;

#[cfg(not(test))]
static APP_DATA_DIRECTORY: OnceLock<PathBuf> = OnceLock::new();

#[cfg_attr(
    test,
    expect(unused_variables, reason = "each test has its own folder")
)]
pub(super) fn initialize(app_data_dir: &Path) {
    #[cfg(not(test))]
    APP_DATA_DIRECTORY.get_or_init(|| app_data_dir.to_path_buf());
}

pub(super) fn app_data_directory() -> Option<PathBuf> {
    // Unit tests run without the app setup.
    #[cfg(test)]
    return Some(crate::test_env::app_data_directory());
    #[cfg(not(test))]
    APP_DATA_DIRECTORY.get().cloned()
}

fn app_folders() -> Vec<PathBuf> {
    let Some(app_data) = app_data_directory() else {
        return Vec::new();
    };
    let runtime = cfg!(target_os = "macos")
        .then(|| crate::app_data::runtime_dir_for(&app_data))
        .flatten();
    [Some(app_data), runtime]
        .into_iter()
        .flatten()
        .map(|folder| canonical_folder(&folder).unwrap_or(folder))
        .collect()
}

/// The runtime folder can be missing. A command must not create it either.
fn canonical_folder(folder: &Path) -> Option<PathBuf> {
    folder.canonicalize().ok().or_else(|| {
        let parent = folder.parent()?.canonicalize().ok()?;
        Some(parent.join(folder.file_name()?))
    })
}

/// A folder of the app that a write root contains.
pub(super) struct ExposedFolder {
    pub(super) folder: PathBuf,
    /// The outermost write root that contains the folder.
    pub(super) root: PathBuf,
    /// The folders between `root` and `folder`, the outermost first. A command
    /// that renames one of them can put its own folder in that place.
    pub(super) parents: Vec<PathBuf>,
}

pub(super) fn exposed_folders(roots: &[&PathBuf]) -> Vec<ExposedFolder> {
    app_folders()
        .into_iter()
        .filter_map(|folder| {
            let root = roots
                .iter()
                .filter(|root| path_is_within(&folder, root))
                .min_by_key(|root| root.components().count())?
                .to_path_buf();
            let mut parents = folder
                .ancestors()
                .skip(1)
                .take_while(|parent| *parent != root && path_is_within(parent, &root))
                .map(Path::to_path_buf)
                .collect::<Vec<_>>();
            parents.reverse();
            Some(ExposedFolder {
                folder,
                root,
                parents,
            })
        })
        .collect()
}

pub(super) fn is_inside(path: &Path, folder: &Path) -> bool {
    path != folder && path_is_within(path, folder)
}

/// True when `path` is in a folder of the app and no write root inside that
/// folder contains it.
pub(super) fn refuses_write(path: &Path, roots: &[PathBuf]) -> bool {
    app_folders().iter().any(|folder| {
        contains_by_any_name(folder, path)
            && !roots
                .iter()
                .any(|root| is_inside(root, folder) && path_is_within(path, root))
    })
}

fn contains_by_any_name(folder: &Path, path: &Path) -> bool {
    path_is_within_protected(path, folder)
        || file_identity(folder).is_some_and(|folder| {
            path.ancestors()
                .any(|ancestor| file_identity(ancestor) == Some(folder))
        })
}
