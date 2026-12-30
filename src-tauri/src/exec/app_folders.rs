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
    io,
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
fn app_folders() -> io::Result<Vec<PathBuf>> {
    stored_folders()
        .into_iter()
        .map(|folder| {
            folder
                .canonicalize()
                .or_else(|_| route_to(&folder).map(|route| route.end))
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

/// An entry in a closed folder is an error, because it can be a link to the
/// real app folder. The owner of the closed folder is not important: the app
/// opens its own files through the same route.
fn route_to(path: &Path) -> io::Result<Route> {
    let mut route = Route::default();
    let mut pending = names_from_last(path);
    while let Some(name) = pending.pop() {
        if name == ".." {
            route.end.pop();
            continue;
        }
        let entry = route.end.join(name);
        let failed = |error| cannot_examine(&entry, &error);
        let metadata = match entry.symlink_metadata() {
            Err(error) if is_missing(&error) => None,
            metadata => Some(metadata.map_err(failed)?),
        };
        if metadata.as_ref().is_some_and(|entry| entry.is_symlink()) {
            if route.links.len() >= MAX_LINKS {
                return Err(failed(io::Error::other("too many symbolic links")));
            }
            let target = std::fs::read_link(&entry).map_err(failed)?;
            pending.extend(names_from_last(&target));
            route.links.push(entry);
            continue;
        }
        route.end = real_name(&entry).map_err(failed)?;
        if metadata.is_some_and(|entry| entry.is_dir()) {
            route.directories.push(route.end.clone());
        } else {
            route.links.push(route.end.clone());
        }
    }
    Ok(route)
}

/// Windows has no sandbox, and some of its file systems do not give the real
/// name of an entry, so there each error of a lookup counts as a missing entry.
/// A link that Halv cannot read and a route with too many links do not use this
/// check, so they can refuse a patch also on Windows.
fn is_missing(error: &io::Error) -> bool {
    cfg!(windows)
        || matches!(
            error.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
        )
}

fn cannot_examine(entry: &Path, error: &io::Error) -> io::Error {
    let advice = match entry.parent() {
        Some(folder) if error.kind() == io::ErrorKind::PermissionDenied => {
            let name = folder.display();
            if is_of_another_user(folder) {
                format!(
                    "; `{name}` belongs to another user, so ask that user or an \
                     administrator to give your user access to it"
                )
            } else {
                format!("; give your user access to `{name}` again (chmod u+x)")
            }
        }
        _ => String::new(),
    };
    io::Error::new(
        error.kind(),
        format!(
            "cannot examine `{}` on the path to the app data: {error}{advice}",
            entry.display()
        ),
    )
}

/// Only the owner of a folder and an administrator can change its permissions.
#[cfg(unix)]
fn is_of_another_user(folder: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    folder
        .metadata()
        .is_ok_and(|metadata| metadata.uid() != super::current_user_id())
}

#[cfg(not(unix))]
fn is_of_another_user(_folder: &Path) -> bool {
    false
}

/// Replaces `error`, which came from the use of `path`, when a folder on the
/// route to `path` is closed. The new error gives the name of that folder.
#[cfg(any(target_os = "linux", all(test, unix)))]
pub(super) fn with_closed_folder(path: &Path, error: io::Error) -> io::Error {
    route_to(path).err().unwrap_or(error)
}

fn names_from_last(path: &Path) -> Vec<OsString> {
    path.components()
        .rev()
        .filter(|component| *component != Component::CurDir)
        .map(|component| component.as_os_str().to_os_string())
        .collect()
}

/// The name of an entry on the disk, which can have other letter case.
fn real_name(entry: &Path) -> io::Result<PathBuf> {
    let real = match entry.canonicalize() {
        Err(error) if is_missing(&error) => entry.to_path_buf(),
        real => real?,
    };
    // macOS also shows `/Users` as `/System/Volumes/Data/Users`. Seatbelt
    // compares the short name.
    if cfg!(target_os = "macos") {
        if let Ok(rest) = real.strip_prefix("/System/Volumes/Data") {
            let short = Path::new("/").join(rest);
            if file_identity(&short).is_some_and(|short| file_identity(&real) == Some(short)) {
                return Ok(short);
            }
        }
    }
    Ok(real)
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
    /// The mounts that show only a part of an app folder, on Linux. A command
    /// must not change anything in them.
    #[cfg(any(target_os = "linux", test))]
    pub(super) parts: BTreeSet<PathBuf>,
}

impl Exposed {
    pub(super) fn inside(self, roots: &[&PathBuf]) -> Self {
        let inside = |paths: BTreeSet<PathBuf>| {
            paths
                .into_iter()
                .filter(|path| roots.iter().any(|root| path_is_within(path, root)))
                .collect()
        };
        Self {
            folders: inside(self.folders),
            directories: inside(self.directories),
            links: inside(self.links),
            #[cfg(any(target_os = "linux", test))]
            parts: inside(self.parts),
        }
    }
}

pub(super) fn exposed(roots: &[&PathBuf]) -> io::Result<Exposed> {
    Ok(on_routes()?.inside(roots))
}

/// The complete routes to the app folders, also outside the write roots.
pub(super) fn on_routes() -> io::Result<Exposed> {
    let mut on_routes = Exposed::default();
    for folder in stored_folders() {
        let route = route_to(&folder)?;
        on_routes.directories.extend(route.directories);
        on_routes.links.extend(route.links);
        on_routes.folders.insert(route.end);
    }
    Ok(on_routes)
}

pub(super) fn is_inside(path: &Path, folder: &Path) -> bool {
    path != folder && path_is_within(path, folder)
}

/// True when `path` is in a folder of the app and no write root inside that
/// folder contains it.
pub(super) fn refuses_write(path: &Path, roots: &[PathBuf]) -> io::Result<bool> {
    Ok(app_folders()?.iter().any(|folder| {
        (contains_by_any_name(folder, path)
            && !roots
                .iter()
                .any(|root| root_is_inside(root, folder) && path_is_within(path, root)))
            || is_in_a_mounted_part(folder, path, roots)
    }))
}

/// On Linux a second mount can show a write root by another name.
fn root_is_inside(root: &Path, folder: &Path) -> bool {
    is_inside(root, folder)
        || (cfg!(target_os = "linux")
            && file_identity(root) != file_identity(folder)
            && contains_by_any_name(folder, root))
}

/// True when a mount shows `path` from a part of `folder`, without the folder
/// itself. A write root at the mount or below it stays writable.
#[cfg(target_os = "linux")]
fn is_in_a_mounted_part(folder: &Path, path: &Path, roots: &[PathBuf]) -> bool {
    // Without the mounts, the path can be in the folder.
    let Ok(parts) = super::mount_paths::parts(folder) else {
        return true;
    };
    parts.iter().any(|part| {
        path_is_within(path, part)
            && !roots
                .iter()
                .any(|root| path_is_within(root, part) && path_is_within(path, root))
    })
}

#[cfg(not(target_os = "linux"))]
fn is_in_a_mounted_part(_folder: &Path, _path: &Path, _roots: &[PathBuf]) -> bool {
    false
}

fn contains_by_any_name(folder: &Path, path: &Path) -> bool {
    path_is_within_protected(path, folder)
        || file_identity(folder).is_some_and(|folder| {
            path.ancestors()
                .any(|ancestor| file_identity(ancestor) == Some(folder))
        })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;

    #[test]
    fn the_advice_for_a_closed_folder_is_for_its_owner() {
        let refused = io::Error::from(io::ErrorKind::PermissionDenied);
        let own = crate::test_env::thread_directory();
        let error = cannot_examine(&own.join("entry"), &refused).to_string();
        assert!(
            error.contains(&format!("`{}` again (chmod u+x)", own.display())),
            "{error}"
        );

        let root = Path::new("/");
        if root.metadata().unwrap().uid() == own.metadata().unwrap().uid() {
            eprintln!("the user of the test owns `/`; skipped");
            return;
        }
        let error = cannot_examine(&root.join("entry"), &refused).to_string();
        assert!(error.contains("`/` belongs to another user"), "{error}");
        assert!(!error.contains("chmod"), "{error}");
    }
}
