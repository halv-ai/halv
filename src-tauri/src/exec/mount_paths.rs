//! Finds each path that opens one file or folder.
//!
//! The host can show a file system in more than one place. WSL shows the root
//! again at `/mnt/wslg/distro`, and Btrfs users often mount the top of the
//! disk next to its subvolumes. The Linux sandbox gets all these mounts, so a
//! cover on one path does not hide the others.

#[cfg(target_os = "linux")]
use std::io;
use std::{
    ffi::OsString,
    os::unix::ffi::OsStringExt,
    path::{Path, PathBuf},
};

/// `path` first, then the other paths that open the same file. `path` must be
/// a real path.
///
/// A path that the user cannot open is not in the result: the sandbox has the
/// same user. Any other failure is an error, because the path can be open to
/// the sandbox.
#[cfg(target_os = "linux")]
pub(super) fn all(path: &Path) -> io::Result<Vec<PathBuf>> {
    use std::{
        fs,
        os::{
            fd::AsRawFd,
            unix::fs::{MetadataExt, OpenOptionsExt},
        },
    };

    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)?;
    let identity = |metadata: &fs::Metadata| (metadata.dev(), metadata.ino());
    let file_identity = identity(&file.metadata()?);
    let descriptor = fs::read_to_string(format!("/proc/self/fdinfo/{}", file.as_raw_fd()))?;
    let candidates = descriptor
        .lines()
        .find_map(|line| line.strip_prefix("mnt_id:"))
        .and_then(|id| {
            let mounts = parse(&fs::read("/proc/self/mountinfo").ok()?);
            on_each_mount(&mounts, id.trim(), path)
        })
        .ok_or_else(|| io::Error::other(format!("no mount found for {}", path.display())))?;

    let mut paths = vec![path.to_path_buf()];
    for candidate in candidates {
        match fs::symlink_metadata(&candidate) {
            // Another mount can hide this one.
            Ok(metadata) if identity(&metadata) != file_identity => {}
            Ok(_) if paths.contains(&candidate) => {}
            Ok(_) => paths.push(candidate),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound
                        | io::ErrorKind::NotADirectory
                        | io::ErrorKind::PermissionDenied
                ) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(paths)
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
    let own = mounts.iter().find(|mount| mount.id == id)?;
    let in_file_system = below(&own.root, path.strip_prefix(&own.point).ok()?);
    Some(
        mounts
            .iter()
            .filter(|mount| mount.device == own.device)
            .filter_map(|mount| {
                let rest = in_file_system.strip_prefix(&mount.root).ok()?;
                Some(below(&mount.point, rest))
            })
            .collect(),
    )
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
    fn a_path_without_a_known_mount_has_no_result() {
        let mountinfo = "31 30 0:26 /@home /home rw - btrfs /dev/sda2 rw\n";
        assert_eq!(paths(mountinfo, "99", "/home/ana"), None);
        assert_eq!(paths(mountinfo, "31", "/srv/ana"), None);
    }
}
