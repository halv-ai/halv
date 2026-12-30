//! Finds each path that opens one file or folder.
//!
//! The host can show a file system in more than one place. WSL shows the root
//! again at `/mnt/wslg/distro`, and Btrfs users often mount the top of the
//! disk next to its subvolumes. The Linux sandbox gets all these mounts, so a
//! cover on one path does not hide the others.

use std::{
    ffi::OsString,
    os::unix::ffi::OsStringExt,
    path::{Path, PathBuf},
};
#[cfg(target_os = "linux")]
use std::{
    fs::{self, File},
    io,
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
};

/// `path` first, then the other paths that open the same file. `path` must be
/// a real path.
///
/// A path that is closed to the user is not in the result: the sandbox has the
/// same user. Any other failure is an error, because the path can be open to
/// the sandbox. See `check_closed`.
#[cfg(target_os = "linux")]
pub(super) fn all(path: &Path) -> io::Result<Vec<PathBuf>> {
    let file = open(path)?;
    let identity = |metadata: &fs::Metadata| (metadata.dev(), metadata.ino());
    let file_identity = identity(&file.metadata()?);
    let candidates =
        on_each_mount(&host_mounts()?, &mount_id(&file)?, path).ok_or_else(|| no_mount(path))?;

    let mut paths = vec![path.to_path_buf()];
    for candidate in candidates {
        match fs::symlink_metadata(&candidate) {
            // Another mount can hide this one.
            Ok(metadata) if identity(&metadata) != file_identity => {}
            Ok(_) if paths.contains(&candidate) => {}
            Ok(_) => paths.push(candidate),
            Err(error) => check_closed(&candidate, error)?,
        }
    }
    Ok(paths)
}

/// The mounts that show something in `folder` but not the folder itself. The
/// result is empty when the folder does not exist. The errors are as in `all`.
#[cfg(target_os = "linux")]
pub(super) fn parts(folder: &Path) -> io::Result<Vec<PathBuf>> {
    let folder_file = match open(folder) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        file => file?,
    };
    let mounts = host_mounts()?;
    let candidates =
        mounts_below(&mounts, &mount_id(&folder_file)?, folder).ok_or_else(|| no_mount(folder))?;
    let mut parts = Vec::new();
    for mount in candidates {
        match open(&mount.point) {
            // Another mount can hide this one.
            Ok(point) if mount_id(&point)? != mount.id => {}
            Ok(_) => parts.push(mount.point.clone()),
            Err(error) => check_closed(&mount.point, error)?,
        }
    }
    Ok(parts)
}

#[cfg(target_os = "linux")]
fn open(path: &Path) -> io::Result<File> {
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(target_os = "linux")]
fn mount_id(file: &File) -> io::Result<String> {
    fs::read_to_string(format!("/proc/self/fdinfo/{}", file.as_raw_fd()))?
        .lines()
        .find_map(|line| line.strip_prefix("mnt_id:"))
        .map(|id| id.trim().to_string())
        .ok_or_else(|| io::Error::other("the system does not give the mount of a file"))
}

#[cfg(target_os = "linux")]
fn host_mounts() -> io::Result<Vec<Mount>> {
    Ok(parse(&fs::read("/proc/self/mountinfo")?))
}

#[cfg(target_os = "linux")]
fn no_mount(path: &Path) -> io::Error {
    io::Error::other(format!("no mount found for {}", path.display()))
}

/// Returns the error again when a sandboxed command can open `path`, which
/// gave `error`.
///
/// A folder without permissions closes the path. When the folder is of the
/// user, a command can give the permissions back, so that is an error. Only
/// the owner can do that, so a folder of another user keeps the path closed.
#[cfg(target_os = "linux")]
fn check_closed(path: &Path, error: io::Error) -> io::Result<()> {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => return Ok(()),
        io::ErrorKind::PermissionDenied => {}
        _ => return Err(error),
    }
    // Without such a folder the permissions changed after the error.
    let (folder, owner) = closed_folder(path)?.ok_or(error)?;
    // SAFETY: geteuid reads the effective user ID and has no preconditions.
    if owner != unsafe { libc::geteuid() } {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!(
            "`{}` is closed and hides a second mount of the app data; \
             give your user access to that folder again (chmod u+x)",
            folder.display()
        ),
    ))
}

/// The first folder on `path` that the user cannot search, and its owner.
///
/// Each step starts from the open folder before it. With the complete path, a
/// command that changes the permissions at that time could put the blame on a
/// folder of another user.
#[cfg(target_os = "linux")]
fn closed_folder(path: &Path) -> io::Result<Option<(PathBuf, u32)>> {
    let mut folder = PathBuf::from("/");
    let mut file = open(&folder)?;
    for name in path.iter().skip(1) {
        let entry = Path::new("/proc/self/fd")
            .join(file.as_raw_fd().to_string())
            .join(name);
        match open(&entry) {
            Ok(next) => file = next,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                return Ok(Some((folder, file.metadata()?.uid())));
            }
            Err(error) => return Err(error),
        }
        folder.push(name);
    }
    Ok(None)
}

#[derive(Debug, PartialEq)]
struct Mount {
    id: String,
    /// The number of the file system. Btrfs gives each subvolume its own
    /// `st_dev`, but all its mounts have the same number here.
    device: String,
    /// The folder of the file system that the mount shows.
    root: PathBuf,
    point: PathBuf,
}

fn parse(mountinfo: &[u8]) -> Vec<Mount> {
    mountinfo
        .split(|byte| *byte == b'\n')
        .filter_map(|line| {
            let mut fields = line.split(|byte| *byte == b' ');
            let id = text(fields.next()?);
            let device = text(fields.nth(1)?);
            Some(Mount {
                id,
                device,
                root: unescape(fields.next()?),
                point: unescape(fields.next()?),
            })
        })
        .collect()
}

fn text(field: &[u8]) -> String {
    String::from_utf8_lossy(field).into_owned()
}

/// The kernel writes a space, a tab, a line feed, and a backslash as `\` and
/// three octal digits.
fn unescape(field: &[u8]) -> PathBuf {
    let mut bytes = Vec::with_capacity(field.len());
    let mut rest = field;
    while let Some((byte, after)) = rest.split_first() {
        let escaped = (*byte == b'\\')
            .then(|| after.get(..3))
            .flatten()
            .and_then(|digits| std::str::from_utf8(digits).ok())
            .and_then(|digits| u8::from_str_radix(digits, 8).ok());
        bytes.push(escaped.unwrap_or(*byte));
        rest = if escaped.is_some() {
            &after[3..]
        } else {
            after
        };
    }
    PathBuf::from(OsString::from_vec(bytes))
}

/// The place of `path`, which is on the mount `id`, on each mount of the same
/// file system.
fn on_each_mount(mounts: &[Mount], id: &str, path: &Path) -> Option<Vec<PathBuf>> {
    let (device, in_file_system) = place_in_file_system(mounts, id, path)?;
    Some(
        mounts
            .iter()
            .filter(|mount| mount.device == device)
            .filter_map(|mount| {
                let rest = in_file_system.strip_prefix(&mount.root).ok()?;
                Some(below(&mount.point, rest))
            })
            .collect(),
    )
}

/// The mounts that show something in `folder`, which is on the mount `id`, but
/// not the folder itself.
fn mounts_below<'a>(mounts: &'a [Mount], id: &str, folder: &Path) -> Option<Vec<&'a Mount>> {
    let (device, in_file_system) = place_in_file_system(mounts, id, folder)?;
    Some(
        mounts
            .iter()
            .filter(|mount| mount.device == device)
            .filter(|mount| mount.root != in_file_system && mount.root.starts_with(&in_file_system))
            .collect(),
    )
}

fn place_in_file_system<'a>(
    mounts: &'a [Mount],
    id: &str,
    path: &Path,
) -> Option<(&'a str, PathBuf)> {
    let own = mounts.iter().find(|mount| mount.id == id)?;
    let rest = path.strip_prefix(&own.point).ok()?;
    Some((&own.device, below(&own.root, rest)))
}

/// `Path::join` adds a slash at the end when `rest` is empty, and a socket
/// does not open with that slash.
fn below(folder: &Path, rest: &Path) -> PathBuf {
    folder.iter().chain(rest).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(mountinfo: &str, id: &str, path: &str) -> Option<Vec<PathBuf>> {
        on_each_mount(&parse(mountinfo.as_bytes()), id, Path::new(path))
    }

    #[test]
    fn a_second_mount_of_the_root_shows_the_path_again() {
        let mountinfo = "\
76 63 8:32 / / rw,relatime - ext4 /dev/sdc rw
77 76 0:29 / /mnt/wsl rw,relatime shared:1 - tmpfs none rw
80 76 0:31 / /mnt/wslg rw,relatime shared:2 - tmpfs none rw
81 80 8:32 / /mnt/wslg/distro ro,relatime shared:3 - ext4 /dev/sdc rw
";
        assert_eq!(
            paths(mountinfo, "76", "/home/ana/app/run"),
            Some(vec![
                "/home/ana/app/run".into(),
                "/mnt/wslg/distro/home/ana/app/run".into(),
            ])
        );
    }

    #[test]
    fn a_mount_of_a_part_of_the_file_system_shows_only_that_part() {
        let mountinfo = "\
30 1 0:26 /@ / rw - btrfs /dev/sda2 rw,subvol=/@
31 30 0:26 /@home /home rw - btrfs /dev/sda2 rw,subvol=/@home
32 30 0:26 / /mnt/top\\040of\\134disk rw - btrfs /dev/sda2 rw,subvol=/
33 30 0:26 /@home/ana/app/run /srv/run rw - btrfs /dev/sda2 rw
34 30 0:26 /@home/ana/app/runner /srv/runner rw - btrfs /dev/sda2 rw
35 30 8:1 /@home /boot rw - ext4 /dev/sda1 rw
";
        let found = paths(mountinfo, "31", "/home/ana/app/run").unwrap();
        assert_eq!(
            found,
            [
                "/home/ana/app/run",
                "/mnt/top of\\disk/@home/ana/app/run",
                "/srv/run",
            ]
            .map(PathBuf::from)
        );
        assert!(!found[2].as_os_str().to_string_lossy().ends_with('/'));
    }

    #[test]
    fn a_mount_of_something_in_a_folder_is_a_part_of_the_folder() {
        let mountinfo = "\
30 1 0:26 /@ / rw - btrfs /dev/sda2 rw,subvol=/@
31 30 0:26 /@home /home rw - btrfs /dev/sda2 rw,subvol=/@home
32 30 0:26 / /mnt/top rw - btrfs /dev/sda2 rw,subvol=/
33 30 0:26 /@home/ana/app /srv/app rw - btrfs /dev/sda2 rw
34 30 0:26 /@home/ana/app/bin /srv/clis rw - btrfs /dev/sda2 rw
35 30 0:26 /@home/ana/app/launchers/rtk /srv/rtk rw - btrfs /dev/sda2 rw
36 30 0:26 /@home/ana/apps /srv/apps rw - btrfs /dev/sda2 rw
37 30 8:1 /@home/ana/app/bin /boot rw - ext4 /dev/sda1 rw
";
        let mounts = parse(mountinfo.as_bytes());
        let found = mounts_below(&mounts, "31", Path::new("/home/ana/app"))
            .unwrap()
            .into_iter()
            .map(|mount| mount.point.as_path())
            .collect::<Vec<_>>();
        assert_eq!(found, ["/srv/clis", "/srv/rtk"].map(Path::new));
    }

    /// Runs the check on a path that the system refuses, or returns `None`.
    #[cfg(target_os = "linux")]
    fn check_refused(path: &Path) -> Option<io::Result<()>> {
        let error = fs::symlink_metadata(path).err()?;
        (error.kind() == io::ErrorKind::PermissionDenied).then(|| check_closed(path, error))
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_closed_folder_of_the_user_is_an_error() {
        use std::os::unix::fs::PermissionsExt;

        let closed = crate::test_env::thread_directory()
            .canonicalize()
            .unwrap()
            .join("closed");
        fs::create_dir_all(closed.join("mount/data")).unwrap();
        let set_mode =
            |mode| fs::set_permissions(&closed, fs::Permissions::from_mode(mode)).unwrap();
        set_mode(0o000);
        let result = check_refused(&closed.join("mount/data"));
        let missing = check_refused(&closed.join("missing"));
        set_mode(0o700);

        // Root can open each folder.
        let Some(result) = result else { return };
        for result in [result, missing.unwrap()] {
            let error = result.unwrap_err().to_string();
            assert!(
                error.contains(&format!("`{}`", closed.display())),
                "{error}"
            );
        }

        // The folder is open again when the check looks for it.
        let refused = io::Error::from(io::ErrorKind::PermissionDenied);
        assert!(check_closed(&closed.join("mount/data"), refused).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_closed_folder_of_another_user_is_not_an_error() {
        let results = ["/root/mount", "/proc/1/fd/mount"]
            .into_iter()
            .filter_map(|path| check_refused(Path::new(path)))
            .collect::<Vec<_>>();
        println!("CLOSED_TO_THE_USER {}", results.len());
        for result in results {
            result.unwrap();
        }
    }

    #[test]
    fn a_path_without_a_known_mount_has_no_result() {
        let mountinfo = "31 30 0:26 /@home /home rw - btrfs /dev/sda2 rw\n";
        assert_eq!(paths(mountinfo, "99", "/home/ana"), None);
        assert_eq!(paths(mountinfo, "31", "/srv/ana"), None);
    }
}
