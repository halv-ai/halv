//! Copies of the RTK and Crux binaries of an AppImage. The mount folder of an
//! AppImage has a new name at each start, the Linux sandbox hides it, and
//! `host_env` removes it from the PATH of each command.

use super::prepare_private_directory;
use crate::host_env;
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs, io,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, PoisonError},
};

const COPY_DIRECTORY_NAME: &str = "appimage";
const CP_PATH: &str = "/bin/cp";

/// The state of each copy that this process made or compared.
static COPIES: Mutex<BTreeMap<PathBuf, Result<Copy, String>>> = Mutex::new(BTreeMap::new());

struct Copy {
    source: PathBuf,
    identity: FileIdentity,
}

/// Changes when a process replaces the file or writes to it. No process can
/// set the change time back.
#[derive(PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
    size: u64,
    mode: u32,
    changed: (i64, i64),
}

impl FileIdentity {
    fn of(path: &Path) -> io::Result<Self> {
        let metadata = fs::symlink_metadata(path)?;
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.size(),
            mode: metadata.mode(),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

/// Gives the copy of `source` under `launcher_root`. The first call of a
/// process compares the bytes, so an app update replaces the copy. The next
/// calls only check that no process changed the copy.
pub(super) fn copy_in(launcher_root: &Path, source: &Path, binary_name: &OsStr) -> Option<PathBuf> {
    let directory = launcher_root.join(COPY_DIRECTORY_NAME);
    let target = directory.join(binary_name);
    let mut copies = COPIES.lock().unwrap_or_else(PoisonError::into_inner);
    let earlier = copies.get(&target);
    if let Some(Ok(copy)) = earlier {
        if copy.source == source
            && FileIdentity::of(&target).is_ok_and(|identity| identity == copy.identity)
        {
            return Some(target);
        }
    }
    let result =
        if prepare_private_directory(launcher_root) && prepare_private_directory(&directory) {
            install(source, &target).map_err(|error| error.to_string())
        } else {
            Err(format!("`{}` is not a private folder", directory.display()))
        };
    if let Err(error) = &result {
        if !matches!(earlier, Some(Err(logged)) if logged == error) {
            eprintln!(
                "`{}` of the AppImage could not be copied to `{}`: {error}. Commands run without it.",
                source.display(),
                target.display()
            );
        }
    }
    let copied = result.is_ok();
    copies.insert(
        target.clone(),
        result.map(|identity| Copy {
            source: source.to_path_buf(),
            identity,
        }),
    );
    copied.then_some(target)
}

fn install(source: &Path, target: &Path) -> io::Result<FileIdentity> {
    if !is_same_program(source, target) {
        let temporary = target.with_extension(format!("{}.tmp", std::process::id()));
        let written =
            write_program(source, &temporary).and_then(|()| fs::rename(&temporary, target));
        if written.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        written?;
    }
    FileIdentity::of(target)
}

fn is_same_program(source: &Path, target: &Path) -> bool {
    fs::symlink_metadata(target)
        .is_ok_and(|metadata| metadata.is_file() && metadata.mode() & 0o111 != 0)
        && fs::read(target).is_ok_and(|bytes| fs::read(source).is_ok_and(|other| bytes == other))
}

/// Linux refuses to run a file that a process holds open for writing
/// (`ETXTBSY`). If this process wrote the file, a child that another thread
/// forks at that moment would hold it open until its own `exec`. So `cp`
/// writes the file.
fn write_program(source: &Path, target: &Path) -> io::Result<()> {
    let _ = fs::remove_file(target);
    let mut command = Command::new(CP_PATH);
    command.arg(source).arg(target);
    host_env::apply_to_command(&mut command);
    let output = command.output()?;
    if !output.status.success() {
        return Err(io::Error::other(
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    fs::set_permissions(target, fs::Permissions::from_mode(0o755))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::write_executable;

    struct Fixture {
        root: PathBuf,
        source: PathBuf,
        launchers: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root = crate::test_env::app_data_directory().join("appimage-copy");
            let source = root.join("mount/usr/bin/rtk");
            fs::create_dir_all(source.parent().unwrap()).expect("mount folder should create");
            write_executable(&source, "#!/bin/sh\necho first\n");
            Self {
                launchers: root.join("launchers"),
                root,
                source,
            }
        }

        fn copy(&self) -> Option<PathBuf> {
            copy_in(&self.launchers, &self.source, OsStr::new("rtk"))
        }
    }

    fn output_of(program: &Path) -> String {
        let output = Command::new(program).output().expect("copy should run");
        String::from_utf8(output.stdout).expect("output should be text")
    }

    #[test]
    fn a_copy_runs_in_a_private_folder_and_stays_until_the_app_changes() {
        let fixture = Fixture::new();
        let copy = fixture.copy().expect("rtk should copy");

        assert_eq!(copy.file_name(), Some(OsStr::new("rtk")));
        assert_eq!(output_of(&copy), "first\n");
        let directory = copy.parent().unwrap();
        for folder in [&fixture.launchers, directory] {
            assert_eq!(fs::metadata(folder).unwrap().mode() & 0o777, 0o700);
        }
        assert_eq!(fs::read_dir(directory).unwrap().count(), 1);

        let inode = fs::metadata(&copy).unwrap().ino();
        assert_eq!(fixture.copy().as_ref(), Some(&copy));
        // The next start of the same version has another mount folder.
        let next_mount = fixture.root.join("next/rtk");
        fs::create_dir_all(next_mount.parent().unwrap()).unwrap();
        write_executable(&next_mount, "#!/bin/sh\necho first\n");
        assert_eq!(
            copy_in(&fixture.launchers, &next_mount, OsStr::new("rtk")).as_ref(),
            Some(&copy)
        );
        assert_eq!(fs::metadata(&copy).unwrap().ino(), inode);

        let updated = fixture.root.join("updated/rtk");
        fs::create_dir_all(updated.parent().unwrap()).unwrap();
        write_executable(&updated, "#!/bin/sh\necho second\n");
        assert_eq!(
            copy_in(&fixture.launchers, &updated, OsStr::new("rtk")).as_ref(),
            Some(&copy)
        );
        assert_eq!(output_of(&copy), "second\n");
    }

    #[test]
    fn a_changed_copy_is_replaced_at_the_next_command() {
        let fixture = Fixture::new();
        let copy = fixture.copy().expect("rtk should copy");

        write_executable(&copy, "#!/bin/sh\necho other\n");
        assert_eq!(fixture.copy().as_ref(), Some(&copy));
        assert_eq!(output_of(&copy), "first\n");

        fs::remove_file(&copy).unwrap();
        std::os::unix::fs::symlink("/bin/echo", &copy).unwrap();
        assert_eq!(fixture.copy().as_ref(), Some(&copy));
        assert!(fs::symlink_metadata(&copy).unwrap().is_file());

        fs::remove_file(&copy).unwrap();
        assert_eq!(fixture.copy().as_ref(), Some(&copy));
        assert_eq!(output_of(&copy), "first\n");
    }

    #[test]
    fn a_failed_copy_gives_no_program_and_the_next_command_tries_again() {
        let fixture = Fixture::new();
        fs::write(&fixture.launchers, "not a folder").unwrap();
        assert_eq!(fixture.copy(), None);

        fs::remove_file(&fixture.launchers).unwrap();
        let missing = fixture.root.join("mount/usr/bin/missing");
        assert_eq!(
            copy_in(&fixture.launchers, &missing, OsStr::new("rtk")),
            None
        );
        let left = fs::read_dir(fixture.launchers.join(COPY_DIRECTORY_NAME)).unwrap();
        assert_eq!(left.count(), 0);

        assert!(fixture.copy().is_some());
    }
}
