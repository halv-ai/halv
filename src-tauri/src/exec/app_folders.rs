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
#[cfg(not(test))]
use std::sync::OnceLock;
use std::{
    collections::BTreeSet,
    ffi::OsString,
    path::{Component, Path, PathBuf},
};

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

/// The paths of the app folders as the app uses them. They can contain
/// symbolic links.
fn stored_folders() -> Vec<PathBuf> {
    let Some(app_data) = app_data_directory() else {
        return Vec::new();
    };
    let runtime = cfg!(target_os = "macos")
        .then(|| crate::app_data::runtime_dir_for(&app_data))
        .flatten();
    [Some(app_data), runtime].into_iter().flatten().collect()
}

/// The real app folders. The runtime folder can be missing. A command must not
/// create it either.
fn app_folders() -> Vec<PathBuf> {
    stored_folders()
        .into_iter()
        .map(|folder| {
            folder
                .canonicalize()
                .unwrap_or_else(|_| route_to(&folder).end)
        })
        .collect()
}

/// The kernel also stops after 40 links on Linux, and after 32 on macOS.
const MAX_LINKS: usize = 40;

/// Each entry that the system reads to open a path. The app opens its folders
/// through the stored path, so a command that replaces one of these entries
/// can put its own folder in that place.
#[derive(Default)]
struct Route {
    directories: Vec<PathBuf>,
    /// The symbolic links, and the entries that do not exist.
    links: Vec<PathBuf>,
    end: PathBuf,
}

fn route_to(path: &Path) -> Route {
    let mut route = Route::default();
    let mut pending = names_from_last(path);
    while let Some(name) = pending.pop() {
        if name == ".." {
            route.end.pop();
            continue;
        }
        let entry = route.end.join(name);
        match std::fs::read_link(&entry) {
            Ok(target) if route.links.len() < MAX_LINKS => {
                pending.extend(names_from_last(&target));
                route.links.push(entry);
            }
            _ => {
                route.end = real_name(entry);
                if route.end.is_dir() {
                    route.directories.push(route.end.clone());
                } else {
                    route.links.push(route.end.clone());
                }
            }
        }
    }
    route
}

fn names_from_last(path: &Path) -> Vec<OsString> {
    path.components()
        .rev()
        .filter(|component| *component != Component::CurDir)
        .map(|component| component.as_os_str().to_os_string())
        .collect()
}

/// The name of an entry on the disk, which can have other letter case.
fn real_name(entry: PathBuf) -> PathBuf {
    let real = entry.canonicalize().unwrap_or(entry);
    // macOS also shows `/Users` as `/System/Volumes/Data/Users`. Seatbelt
    // compares the short name.
    if cfg!(target_os = "macos") {
        if let Ok(rest) = real.strip_prefix("/System/Volumes/Data") {
            let short = Path::new("/").join(rest);
            if file_identity(&short).is_some_and(|short| file_identity(&real) == Some(short)) {
                return short;
            }
        }
    }
    real
}

/// The parts of the routes to the app folders that a write root contains.
#[derive(Default)]
pub(super) struct Exposed {
    /// The app folders. A command must not change anything in them.
    pub(super) folders: BTreeSet<PathBuf>,
    /// The directories on the routes. A command can write in them, but must
    /// not rename or remove them.
    pub(super) directories: BTreeSet<PathBuf>,
    /// The symbolic links on the routes, and the entries that do not exist. A
    /// command must not replace or create them.
    pub(super) links: BTreeSet<PathBuf>,
}

pub(super) fn exposed(roots: &[&PathBuf]) -> Exposed {
    let is_writable = |path: &PathBuf| roots.iter().any(|root| path_is_within(path, root));
    let mut exposed = Exposed::default();
    for folder in stored_folders() {
        let route = route_to(&folder);
        exposed
            .directories
            .extend(route.directories.into_iter().filter(is_writable));
        exposed
            .links
            .extend(route.links.into_iter().filter(is_writable));
        exposed
            .folders
            .extend(Some(route.end).into_iter().filter(is_writable));
    }
    exposed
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
