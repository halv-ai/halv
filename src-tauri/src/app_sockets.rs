//! The paths of the sockets that the app and its supervisor listen on.
//!
//! The sockets have a folder of their own, because the Linux sandbox hides
//! that folder. A mount on a socket file is not sufficient: the mount goes away
//! when the listener removes the file and binds a new one.
//!
//! The file names are short. A socket path has a limit of 108 bytes on Linux
//! and 104 bytes on macOS, and no path here is longer than the path that it
//! replaced.

#[cfg(any(target_os = "linux", test))]
use std::os::unix::fs::FileTypeExt;
use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
};

/// Do not remove or replace this folder while the app runs. That uncovers it
/// for the sandboxed commands that run at that time.
const FOLDER: &str = "run";

/// Only the user can open the folder. Make it before a listener binds and
/// before a sandboxed command starts.
pub(crate) fn create_folder(app_data_dir: &Path) -> io::Result<PathBuf> {
    let folder = app_data_dir.join(FOLDER);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&folder)?;
    let metadata = fs::symlink_metadata(&folder)?;
    if !metadata.is_dir() {
        return Err(io::Error::other(format!(
            "`{}` is not a folder",
            folder.display()
        )));
    }
    if metadata.permissions().mode() & 0o777 != 0o700 {
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700))?;
    }
    Ok(folder)
}

pub(crate) fn supervisor(app_data_dir: &Path, debug: bool) -> PathBuf {
    app_data_dir
        .join(FOLDER)
        .join(if debug { "term-dev.sock" } else { "term.sock" })
}

pub(crate) fn cli(app_data_dir: &Path, debug: bool) -> PathBuf {
    app_data_dir
        .join(FOLDER)
        .join(if debug { "cli-dev.sock" } else { "cli.sock" })
}

/// The socket of a supervisor that a version without the folder started. It
/// can outlive the update of the app, with open terminals.
pub(crate) fn old_supervisor(app_data_dir: &Path, debug: bool) -> PathBuf {
    app_data_dir.join(if debug {
        "supervisor-dev.sock"
    } else {
        "supervisor.sock"
    })
}

/// The socket of an app without the folder that still runs.
pub(crate) fn old_cli(app_data_dir: &Path, debug: bool) -> PathBuf {
    app_data_dir.join(if debug { "cli-dev.sock" } else { "cli.sock" })
}

/// The sockets outside the folder that exist now. An app without the folder
/// that starts later makes a socket that is not in this list, so a sandboxed
/// command that already runs can see it. Only the removal of the old paths
/// closes that gap.
///
/// A path that cannot be examined is an error, because it can be a socket.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn old_sockets(app_data_dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut sockets = Vec::new();
    for path in [false, true].into_iter().flat_map(|debug| {
        [
            old_supervisor(app_data_dir, debug),
            old_cli(app_data_dir, debug),
        ]
    }) {
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_socket() => sockets.push(path),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(sockets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::{fs::symlink, net::UnixListener};

    #[test]
    fn no_socket_path_is_longer_than_the_path_that_it_replaced() {
        let app_data_dir = Path::new("/app-data");
        for debug in [false, true] {
            for (path, old) in [
                (
                    supervisor(app_data_dir, debug),
                    old_supervisor(app_data_dir, debug),
                ),
                (
                    cli(app_data_dir, debug),
                    old_supervisor(app_data_dir, debug),
                ),
            ] {
                assert!(path.starts_with("/app-data/run"));
                assert!(path.as_os_str().len() <= old.as_os_str().len());
            }
        }
    }

    #[test]
    fn only_the_user_can_open_the_folder() {
        let app_data_dir = crate::test_env::app_data_directory();
        for _ in 0..2 {
            let folder = create_folder(&app_data_dir).unwrap();
            let mode = fs::metadata(&folder).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
            fs::set_permissions(folder, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn a_link_in_place_of_the_folder_is_an_error() {
        let app_data_dir = crate::test_env::app_data_directory().join("linked");
        fs::create_dir_all(app_data_dir.join("other")).unwrap();
        symlink("other", app_data_dir.join(FOLDER)).unwrap();
        assert!(create_folder(&app_data_dir).is_err());
    }

    #[test]
    fn an_old_path_that_cannot_be_examined_is_an_error() {
        let dir = PathBuf::from("/tmp").join(format!("halv-old-{:08x}", rand::random::<u32>()));
        fs::create_dir(&dir).unwrap();
        assert_eq!(old_sockets(&dir).unwrap(), Vec::<PathBuf>::new());

        let socket = old_supervisor(&dir, false);
        let _listener = UnixListener::bind(&socket).unwrap();
        fs::write(old_cli(&dir, false), "").unwrap();
        assert_eq!(old_sockets(&dir).unwrap(), [socket]);

        // A lookup below a file fails, but not with `NotFound`.
        assert!(old_sockets(&old_cli(&dir, false)).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
