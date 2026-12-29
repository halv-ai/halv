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
    time::Duration,
};

const COPY_DIRECTORY_NAME: &str = "appimage";
const CP_PATH: &str = "/bin/cp";
const TEMPORARY_EXTENSION: &str = "tmp";
/// Another Halv process can be writing its temporary file. That takes less
/// than a second, so an older file is from a process that stopped.
const ABANDONED_AGE: Duration = Duration::from_secs(60);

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
            install(source, &target, is_same_program).map_err(|error| error.to_string())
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

fn install(
    source: &Path,
    target: &Path,
    is_same: impl Fn(&Path, &Path) -> bool,
) -> io::Result<FileIdentity> {
    remove_abandoned_files(target);
    // A write during the comparison changes the identity, so the bytes that
    // were compared are the bytes of the identity.
    let compared = || {
        let identity = FileIdentity::of(target).ok()?;
        (is_same(source, target) && FileIdentity::of(target).is_ok_and(|after| after == identity))
            .then_some(identity)
    };
    if let Some(identity) = compared() {
        return Ok(identity);
    }
    let temporary = target.with_extension(format!("{}.{TEMPORARY_EXTENSION}", std::process::id()));
    let written = write_program(source, &temporary).and_then(|()| fs::rename(&temporary, target));
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written?;
    compared().ok_or_else(|| io::Error::other("a process changed the copy"))
}

/// Removes the temporary files that a process left when it stopped during a
/// copy to `target`.
fn remove_abandoned_files(target: &Path) {
    let entries = target.parent().and_then(|folder| fs::read_dir(folder).ok());
    for entry in entries.into_iter().flatten().flatten() {
        let path = entry.path();
        let is_temporary = path.extension() == Some(OsStr::new(TEMPORARY_EXTENSION))
            && path.file_stem().map(Path::new).and_then(Path::file_stem) == target.file_name();
        let is_abandoned = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|modified| modified.elapsed().is_ok_and(|age| age > ABANDONED_AGE));
        if is_temporary && is_abandoned {
            let _ = fs::remove_file(path);
        }
    }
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

        /// Waits until the next change to `path` gives it another change time.
        /// Linux can take that time from a clock that moves only once in some
        /// milliseconds, so two quick changes can have the same time.
        fn wait_for_a_later_change_time(&self, path: &Path) {
            let change_time = |path: &Path| {
                let metadata = fs::symlink_metadata(path).unwrap();
                (metadata.ctime(), metadata.ctime_nsec())
            };
            let clock = self.root.join("clock");
            let changed = change_time(path);
            loop {
                fs::write(&clock, "tick").unwrap();
                if change_time(&clock) > changed {
                    return;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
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

        // Only the change time shows this change: the file, its size, and its
        // mode stay the same.
        fixture.wait_for_a_later_change_time(&copy);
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

    #[test]
    fn a_failed_copy_leaves_no_temporary_file() {
        let fixture = Fixture::new();
        let copy = fixture.copy().expect("rtk should copy");
        fs::remove_file(&copy).unwrap();
        fs::create_dir(&copy).unwrap();

        assert_eq!(fixture.copy(), None);
        let left = fs::read_dir(copy.parent().unwrap()).unwrap();
        assert_eq!(
            left.map(|entry| entry.unwrap().path()).collect::<Vec<_>>(),
            [copy]
        );
    }

    #[test]
    fn a_copy_that_changes_during_the_comparison_is_replaced() {
        let fixture = Fixture::new();
        let copy = fixture.copy().expect("rtk should copy");

        let comparisons = std::cell::Cell::new(0);
        let identity = install(&fixture.source, &copy, |source, target| {
            let same = is_same_program(source, target);
            if comparisons.replace(comparisons.get() + 1) == 0 {
                write_executable(target, "#!/bin/sh\necho changed\n");
            }
            same
        })
        .expect("the copy should be replaced");
        assert_eq!(output_of(&copy), "first\n");
        assert!(FileIdentity::of(&copy).unwrap() == identity);

        let changed_each_time = install(&fixture.source, &copy, |source, target| {
            let same = is_same_program(source, target);
            write_executable(target, "#!/bin/sh\necho changed\n");
            same
        });
        assert!(changed_each_time.is_err());
    }

    #[test]
    fn the_temporary_file_of_a_stopped_process_is_removed() {
        let fixture = Fixture::new();
        let copy = fixture.copy().expect("rtk should copy");
        let directory = copy.parent().unwrap();
        let hour_ago = std::time::SystemTime::now() - Duration::from_secs(60 * 60);
        let create = |name: &str, modified: Option<std::time::SystemTime>| {
            let path = directory.join(name);
            let file = fs::File::create(&path).unwrap();
            if let Some(modified) = modified {
                file.set_modified(modified).unwrap();
            }
            path
        };
        let abandoned = create("rtk.4242.tmp", Some(hour_ago));
        let in_progress = create("rtk.4243.tmp", None);
        let other_program = create("crux.4242.tmp", Some(hour_ago));

        install(&fixture.source, &copy, is_same_program).unwrap();
        assert!(!abandoned.exists());
        assert!(in_progress.exists());
        assert!(other_program.exists());
        assert_eq!(output_of(&copy), "first\n");
    }
}
