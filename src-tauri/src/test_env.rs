//! The process environment in tests. Cargo runs the tests of this crate as
//! threads of one process, so an environment variable, a shared folder, or an
//! open file of one test can reach a neighbor. Tests change the environment
//! only through this module; `clippy.toml` refuses the direct calls.

use std::cell::RefCell;
use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, MutexGuard, PoisonError};

static PROCESS_ENV: Mutex<()> = Mutex::new(());

/// Holds the process environment for one test. The variables get their
/// earlier values back on drop, also after a failed assertion.
pub(crate) struct ProcessEnv {
    earlier: Vec<(OsString, Option<OsString>)>,
    _lock: MutexGuard<'static, ()>,
}

impl ProcessEnv {
    /// Waits until no other test holds the environment. A test that only
    /// reads a variable that others change also needs this.
    pub(crate) fn lock() -> Self {
        Self {
            earlier: Vec::new(),
            // A panic restores the variables, so the lock stays usable.
            _lock: PROCESS_ENV.lock().unwrap_or_else(PoisonError::into_inner),
        }
    }

    pub(crate) fn set(&mut self, name: &str, value: impl AsRef<OsStr>) {
        self.keep_earlier(name);
        write_variable(OsStr::new(name), Some(value.as_ref()));
    }

    pub(crate) fn remove(&mut self, name: &str) {
        self.keep_earlier(name);
        write_variable(OsStr::new(name), None);
    }

    fn keep_earlier(&mut self, name: &str) {
        self.earlier.push((name.into(), std::env::var_os(name)));
    }
}

impl Drop for ProcessEnv {
    fn drop(&mut self) {
        for (name, value) in self.earlier.drain(..).rev() {
            write_variable(&name, value.as_deref());
        }
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "this is the one place that changes the process environment"
)]
fn write_variable(name: &OsStr, value: Option<&OsStr>) {
    match value {
        Some(value) => std::env::set_var(name, value),
        None => std::env::remove_var(name),
    }
}

/// A folder that only the current test uses. Each test has its own thread, so
/// the RTK database of one test goes here and no neighbor sees it. The folder
/// goes away with the thread.
pub(crate) fn thread_directory() -> PathBuf {
    THREAD_DIRECTORY.with(|directory| directory.0.clone())
}

/// The home folder of the current test, with the lifetime of
/// `thread_directory`. It holds only the app data folder. It is not in the
/// temp folder: the Linux sandbox hides `/tmp`, so a launcher there does not
/// run. The build folder holds it.
pub(crate) fn home_directory() -> PathBuf {
    HOME_DIRECTORY.with(|directory| directory.0.join("home"))
}

/// The app data folder of the current test, some folders below its home as in
/// the app.
pub(crate) fn app_data_directory() -> PathBuf {
    let directory = home_directory().join(".local/share/ai.halv.app");
    // A test can close a folder above it, also while another thread opens that
    // folder again. The next turn then finds the folder open.
    let mut turns = 0;
    while let Err(error) = std::fs::create_dir_all(&directory) {
        if is_in_a_closed_folder(&directory) {
            break;
        }
        turns += 1;
        assert!(
            turns < 10,
            "the app data folder of the test should create: {error}"
        );
    }
    directory
}

fn is_in_a_closed_folder(path: &std::path::Path) -> bool {
    path.ancestors().any(|entry| {
        entry
            .symlink_metadata()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::PermissionDenied)
    })
}

struct ThreadDirectory(PathBuf);

impl ThreadDirectory {
    fn create_in(parent: PathBuf) -> Self {
        let path = parent
            .canonicalize()
            .unwrap_or(parent)
            .join(format!("halv-test-{}", crate::storage::new_uuid_v4()));
        std::fs::create_dir_all(&path).expect("the folder of the test should create");
        Self(path)
    }
}

impl Drop for ThreadDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The environment of the RTK and shell processes that a test starts on its
/// own thread. It does not change the process, so tests that use it can run
/// at the same time.
#[derive(Clone, Default)]
pub(crate) struct ChildEnv {
    pub(crate) home: Option<PathBuf>,
    pub(crate) path: Option<OsString>,
}

thread_local! {
    static THREAD_DIRECTORY: ThreadDirectory = ThreadDirectory::create_in(std::env::temp_dir());
    static HOME_DIRECTORY: ThreadDirectory = ThreadDirectory::create_in(
        std::env::current_exe()
            .expect("the test program should have a path")
            .parent()
            .expect("the test program should be in a folder")
            .to_path_buf(),
    );
    static CHILD_ENV: RefCell<ChildEnv> = RefCell::default();
}

impl ChildEnv {
    /// Applies until the guard drops, on this thread only.
    #[must_use]
    pub(crate) fn install(self) -> ChildEnvGuard {
        ChildEnvGuard {
            earlier: CHILD_ENV.replace(self),
        }
    }

    pub(crate) fn current() -> Self {
        CHILD_ENV.with_borrow(Clone::clone)
    }

    pub(crate) fn apply_to(&self, command: &mut Command) {
        if let Some(home) = &self.home {
            // RTK checks CLAUDE_CONFIG_DIR before falling back to HOME/.claude.
            command.env("HOME", home).env_remove("CLAUDE_CONFIG_DIR");
        }
        if let Some(path) = &self.path {
            command.env("PATH", path);
        }
    }
}

pub(crate) struct ChildEnvGuard {
    earlier: ChildEnv,
}

impl Drop for ChildEnvGuard {
    fn drop(&mut self) {
        CHILD_ENV.set(std::mem::take(&mut self.earlier));
    }
}

/// Binds a socket at a path of any length. The limit of a socket path applies
/// to the text that `bind` gets, so this binds through a short link.
#[cfg(unix)]
pub(crate) fn bind_socket(path: &std::path::Path) -> std::os::unix::net::UnixListener {
    let link = PathBuf::from("/tmp").join(format!("halv-{:016x}", rand::random::<u64>()));
    let folder = path.parent().expect("a socket should be in a folder");
    let name = path.file_name().expect("a socket should have a name");
    std::os::unix::fs::symlink(folder, &link).expect("the short link should create");
    let listener = std::os::unix::net::UnixListener::bind(link.join(name));
    let _ = std::fs::remove_file(link);
    listener.expect("the socket should bind")
}

/// Writes a program that the test then runs.
///
/// Linux refuses to run a file that any process holds open for writing
/// (`ETXTBSY`). If this process wrote the file, a child that a neighbor test
/// forks at that moment would keep the open file until its own `exec`, and
/// the program would sometimes not start. A separate process writes the file
/// here, so no child of this process can inherit it.
#[cfg(unix)]
#[track_caller]
pub(crate) fn write_executable(path: &std::path::Path, contents: &str) {
    let output = Command::new("/bin/sh")
        .args([
            "-c",
            r#"printf %s "$2" > "$1" && chmod 755 "$1""#,
            "write_executable",
        ])
        .arg(path)
        .arg(contents)
        .output()
        .expect("/bin/sh should run");
    assert!(
        output.status.success(),
        "`{}` was not written: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    const VARIABLE: &str = "HALV_TEST_ENV_PROBE";

    #[test]
    fn the_process_environment_is_restored_after_a_failed_test() {
        let failed = std::thread::spawn(|| {
            let mut process_env = ProcessEnv::lock();
            process_env.set(VARIABLE, "first");
            process_env.set(VARIABLE, "second");
            process_env.remove(VARIABLE);
            process_env.set(VARIABLE, "third");
            assert_eq!(std::env::var(VARIABLE).as_deref(), Ok("not this value"));
        })
        .join();
        assert!(failed.is_err());

        let _process_env = ProcessEnv::lock();
        assert_eq!(std::env::var_os(VARIABLE), None);
    }

    #[test]
    fn a_child_environment_stays_on_its_thread_and_ends_with_its_guard() {
        let guard = ChildEnv {
            path: Some("/only/this/test".into()),
            ..ChildEnv::default()
        }
        .install();
        assert_eq!(
            ChildEnv::current().path.as_deref(),
            Some(OsStr::new("/only/this/test"))
        );
        std::thread::spawn(|| assert_eq!(ChildEnv::current().path, None))
            .join()
            .expect("another thread must not see the environment of this test");
        drop(guard);
        assert_eq!(ChildEnv::current().path, None);
    }

    #[test]
    fn each_test_thread_has_its_own_rtk_state_and_launchers() {
        let paths = || {
            (
                thread_directory(),
                app_data_directory(),
                crate::exec::rtk_database_path(),
                crate::exec::launcher_root().expect("tests have a launcher root"),
            )
        };
        let here = paths();
        let there = std::thread::spawn(paths).join().unwrap();

        assert_eq!(here, paths());
        for (directory, app_data, database, launchers) in [&here, &there] {
            assert!(database.starts_with(directory));
            assert!(launchers.starts_with(app_data));
        }
        for (here, there) in [(&here.0, &there.0), (&here.1, &there.1)] {
            assert_ne!(here, there);
            assert!(here.is_dir());
            assert!(!there.exists(), "the folder goes away with its thread");
        }
    }

    #[test]
    fn a_file_in_place_of_the_app_data_folder_fails_the_test() {
        let directory = app_data_directory();
        std::fs::remove_dir_all(&directory).unwrap();
        std::fs::write(&directory, "not a folder").unwrap();
        let result = std::panic::catch_unwind(app_data_directory);
        std::fs::remove_file(&directory).unwrap();
        assert!(result.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_closed_folder_above_the_app_data_folder_does_not_fail_the_test() {
        use std::os::unix::fs::PermissionsExt;

        let directory = app_data_directory();
        let closed = home_directory().join(".local");
        let set_mode = |mode| {
            std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        set_mode(0o000);
        let result = std::panic::catch_unwind(app_data_directory);
        set_mode(0o700);
        assert_eq!(result.ok(), Some(directory));
    }

    /// Fails on Linux when `write_executable` writes in this process.
    #[cfg(unix)]
    #[test]
    fn a_written_program_starts_while_other_threads_fork() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let root =
            std::env::temp_dir().join(format!("halv-test-env-{}", crate::storage::new_uuid_v4()));
        std::fs::create_dir_all(&root).expect("test directory should create");
        let stop = AtomicBool::new(false);
        let failures = std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    while !stop.load(Ordering::Relaxed) {
                        let _ = Command::new("/bin/sh").args(["-c", ":"]).status();
                    }
                });
            }
            let failures = (0..100)
                .filter_map(|round| {
                    let program = root.join(format!("program-{round}"));
                    write_executable(&program, "#!/bin/sh\nexit 0\n");
                    Command::new(&program)
                        .status()
                        .err()
                        .map(|error| format!("round {round}: {error}"))
                })
                .collect::<Vec<_>>();
            stop.store(true, Ordering::Relaxed);
            failures
        });
        let _ = std::fs::remove_dir_all(&root);
        assert!(failures.is_empty(), "{failures:?}");
    }
}
