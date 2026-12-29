use crate::app_sockets;
use halv_supervisor::{SessionStatus, SupervisorClient};
use std::{
    ffi::{OsStr, OsString},
    fs,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const SUPERVISOR_BINARY_ENV: &str = "HALV_SUPERVISOR_BINARY";
const START_TIMEOUT: Duration = Duration::from_secs(3);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const CONNECT_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// The socket of the supervisor to use now. The answer changes when a
/// supervisor of an older version ends, so do not keep it for a later
/// connection.
pub(crate) fn socket_path(app_data_dir: &Path) -> PathBuf {
    socket_path_for_profile(app_data_dir, cfg!(debug_assertions))
}

pub(crate) fn log_path(app_data_dir: &Path) -> PathBuf {
    log_path_for_profile(app_data_dir, cfg!(debug_assertions))
}

fn socket_path_for_profile(app_data_dir: &Path, debug: bool) -> PathBuf {
    let current = app_sockets::supervisor(app_data_dir, debug);
    let old = app_sockets::old_supervisor(app_data_dir, debug);
    // An app that started its own supervisor stays on it, also when an older
    // version of the app starts another one.
    if old.exists() && !can_listen(&current) && can_listen(&old) {
        old
    } else {
        current
    }
}

/// False only when nothing listens. A supervisor that does not answer can
/// still run terminals.
fn can_listen(socket: &Path) -> bool {
    !matches!(
        SupervisorClient::connect_if_running(socket, env!("CARGO_PKG_VERSION")),
        Ok(None)
    )
}

fn log_path_for_profile(app_data_dir: &Path, debug: bool) -> PathBuf {
    app_data_dir.join(if debug {
        "supervisor-dev.log"
    } else {
        "supervisor.log"
    })
}

pub(crate) fn locate_supervisor_binary() -> Result<PathBuf, String> {
    locate_supervisor_binary_with(
        std::env::var_os(SUPERVISOR_BINARY_ENV),
        std::env::current_exe().ok(),
        Path::new(env!("CARGO_MANIFEST_DIR")),
        std::env::var_os("PATH"),
        is_executable_file,
    )
    .ok_or_else(|| "failed to locate halv-supervisor binary".to_string())
}

fn locate_supervisor_binary_with(
    explicit_override: Option<OsString>,
    current_exe: Option<PathBuf>,
    manifest_dir: &Path,
    path: Option<OsString>,
    exists: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    explicit_override
        .map(PathBuf::from)
        .filter(|candidate| exists(candidate))
        .or_else(|| {
            current_exe
                .and_then(|path| path.parent().map(|parent| parent.join("halv-supervisor")))
                .filter(|candidate| exists(candidate))
        })
        .or_else(|| {
            let candidate = manifest_dir.join("supervisor/target/release/halv-supervisor");
            exists(&candidate).then_some(candidate)
        })
        .or_else(|| {
            let candidate = manifest_dir.join("supervisor/target/debug/halv-supervisor");
            exists(&candidate).then_some(candidate)
        })
        .or_else(|| find_on_path(path.as_deref(), "halv-supervisor", &exists))
}

fn find_on_path(
    path: Option<&OsStr>,
    binary_name: &str,
    exists: &impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    path.into_iter()
        .flat_map(std::env::split_paths)
        .map(|directory| directory.join(binary_name))
        .find(|candidate| exists(candidate))
}

fn is_executable_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

pub(crate) fn ensure_running(
    app_data_dir: &Path,
    app_version: &str,
) -> Result<SupervisorClient, String> {
    let socket = socket_path(app_data_dir);
    match SupervisorClient::connect(&socket, app_version) {
        Ok(client) => return Ok(client),
        Err(error) if is_protocol_mismatch(&error) => {
            eprintln!("{error}");
            return Err(error);
        }
        // Never start a supervisor on the old path. A second supervisor also
        // hides the terminals of the old one.
        Err(error) if socket != app_sockets::supervisor(app_data_dir, cfg!(debug_assertions)) => {
            return Err(error);
        }
        Err(_) => {}
    }

    app_sockets::create_folder(app_data_dir)
        .map_err(|error| format!("failed to create supervisor socket folder: {error}"))?;
    let binary = locate_supervisor_binary()?;
    let log = log_path(app_data_dir);
    let mut command = Command::new(&binary);
    command
        .arg("--socket")
        .arg(&socket)
        .arg("--log")
        .arg(&log)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = command.spawn().map_err(|error| {
        format!(
            "failed to start supervisor binary `{}`: {error}",
            binary.display()
        )
    })?;

    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        let error = match SupervisorClient::connect(&socket, app_version) {
            Ok(client) => {
                spawn_supervisor_reaper(child);
                return Ok(client);
            }
            Err(error) if is_protocol_mismatch(&error) => {
                eprintln!("{error}");
                spawn_supervisor_reaper(child);
                return Err(error);
            }
            Err(error) => error,
        };
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "failed to start supervisor: process exited with {status}"
                ));
            }
            Ok(None) => {}
            Err(error) => {
                spawn_supervisor_reaper(child);
                return Err(format!("failed to inspect supervisor process: {error}"));
            }
        }
        if Instant::now() >= deadline {
            spawn_supervisor_reaper(child);
            return Err(format!(
                "failed to connect to supervisor within 3 seconds: {error}"
            ));
        }
        thread::sleep(CONNECT_POLL_INTERVAL);
    }
}

/// Waits until the supervisor that the app stopped releases `socket`. Get that
/// path from `socket_path` before the stop. A supervisor on the other path can
/// still run: it does not use this socket, and the next connection finds it.
pub(crate) fn wait_for_socket_release(socket: &Path) -> Result<(), String> {
    let mut refused_before = false;
    wait_for_socket_release_with(
        socket,
        SHUTDOWN_TIMEOUT,
        |path| is_released(path, &mut refused_before),
        thread::sleep,
    )
}

/// A supervisor that crashed leaves its file, and the next supervisor replaces
/// that file. But a supervisor that ends closes its listener and then removes
/// the file. A supervisor that starts between these two steps can lose its new
/// socket, so the file must refuse connections in two checks in a row.
fn is_released(socket: &Path, refused_before: &mut bool) -> bool {
    if !socket.exists() {
        return true;
    }
    let refuses = !can_listen(socket);
    std::mem::replace(refused_before, refuses) && refuses
}

fn wait_for_socket_release_with(
    socket: &Path,
    timeout: Duration,
    mut released: impl FnMut(&Path) -> bool,
    mut wait: impl FnMut(Duration),
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        if released(socket) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "terminal supervisor did not release socket `{}` within {} seconds",
                socket.display(),
                timeout.as_secs()
            ));
        }
        wait(CONNECT_POLL_INTERVAL);
    }
}

fn spawn_supervisor_reaper(mut child: Child) {
    if let Err(error) = thread::Builder::new()
        .name("halv-supervisor-reaper".to_string())
        .spawn(move || {
            if let Err(error) = child.wait() {
                eprintln!("failed to reap supervisor process: {error}");
            }
        })
    {
        eprintln!("failed to start supervisor reaper: {error}");
    }
}

/// Connects to a running supervisor. `Ok(None)` means that no supervisor
/// answers. An error means that a supervisor answers with another protocol.
pub(crate) fn connect_existing(
    app_data_dir: &Path,
    app_version: &str,
) -> Result<Option<SupervisorClient>, String> {
    let socket = socket_path(app_data_dir);
    match SupervisorClient::connect(socket, app_version) {
        Ok(client) => Ok(Some(client)),
        Err(error) if is_protocol_mismatch(&error) => {
            eprintln!("{error}");
            Err(error)
        }
        Err(_) => Ok(None),
    }
}

pub(crate) fn is_broken_connection(error: &str) -> bool {
    error.contains("supervisor socket")
        || error.contains("supervisor request")
        || error.contains("supervisor response")
        || error.contains("connection closed")
        || error.contains("Broken pipe")
        || error.contains("Connection reset")
}

pub(crate) fn is_protocol_mismatch(error: &str) -> bool {
    error.to_ascii_lowercase().contains("protocol")
}

/// The start times of the terminals that the supervisors of both build
/// profiles keep running for `app_data_dir`. Another Halv instance, or a
/// terminal that outlived the app, lives there. A supervisor of an older
/// version can run next to the current one. Only a socket that is missing or
/// refuses the connection is skipped. Any other failure is an error, so the
/// caller keeps every state file.
pub(crate) fn running_session_starts(
    app_data_dir: &Path,
    app_version: &str,
) -> Result<Vec<String>, String> {
    let mut starts = Vec::new();
    let sockets = [false, true].into_iter().flat_map(|debug| {
        [
            app_sockets::supervisor(app_data_dir, debug),
            app_sockets::old_supervisor(app_data_dir, debug),
        ]
    });
    for socket in sockets {
        let Some(mut client) = SupervisorClient::connect_if_running(&socket, app_version)? else {
            continue;
        };
        starts.extend(
            client
                .list()?
                .into_iter()
                .filter(|session| session.status == SessionStatus::Running)
                .map(|session| session.started_at),
        );
    }
    Ok(starts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn supervisor_paths_are_separate_by_build_profile() {
        let app_data_dir = Path::new("/app-data");
        let debug_socket = socket_path_for_profile(app_data_dir, true);
        let release_socket = socket_path_for_profile(app_data_dir, false);

        assert_eq!(debug_socket, app_data_dir.join("run/term-dev.sock"));
        assert_eq!(release_socket, app_data_dir.join("run/term.sock"));
        assert_ne!(debug_socket, release_socket);
        assert_eq!(
            log_path_for_profile(app_data_dir, true),
            app_data_dir.join("supervisor-dev.log")
        );
        assert_eq!(
            log_path_for_profile(app_data_dir, false),
            app_data_dir.join("supervisor.log")
        );
    }

    #[test]
    fn no_running_supervisor_means_no_running_terminal() {
        let app_data_dir = std::env::temp_dir().join(format!(
            "halv-no-supervisor-{:032x}",
            rand::random::<u128>()
        ));
        assert_eq!(
            running_session_starts(&app_data_dir, "test"),
            Ok(Vec::new())
        );
    }

    use halv_supervisor::{ResponseFrame, SessionSummary, PROTOCOL_VERSION};
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixListener,
    };

    fn short_app_data_dir(name: &str) -> PathBuf {
        // Unix socket paths are short, and the macOS temp folder is long.
        let dir = PathBuf::from("/tmp").join(format!("halv-{name}-{:08x}", rand::random::<u32>()));
        app_sockets::create_folder(&dir).unwrap();
        dir
    }

    /// Accepts one connection on `socket` and closes it before answering Hello.
    fn close_before_hello(socket: PathBuf) -> thread::JoinHandle<()> {
        let listener = UnixListener::bind(socket).unwrap();
        thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            drop(stream);
        })
    }

    /// Answers Hello on each connection, and ends after one List with a running
    /// terminal started at `started_at`.
    fn answer_with_one_terminal(socket: PathBuf, started_at: &str) -> thread::JoinHandle<()> {
        let listener = UnixListener::bind(socket).unwrap();
        let started_at = started_at.to_string();
        thread::spawn(move || loop {
            let (stream, _) = listener.accept().unwrap();
            let mut writer = stream.try_clone().unwrap();
            let mut reader = BufReader::new(stream);
            let mut reply = |frame: ResponseFrame| {
                let mut line = serde_json::to_vec(&frame).unwrap();
                line.push(b'\n');
                writer.write_all(&line).unwrap();
            };
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            reply(ResponseFrame::Hello {
                proto: PROTOCOL_VERSION,
                supervisor_version: "test".into(),
                supervisor_fingerprint: None,
                pid: 1,
                max_proto: None,
            });
            line.clear();
            if reader.read_line(&mut line).unwrap() == 0 {
                continue;
            }
            let session = SessionSummary {
                id: "live".into(),
                pid: 2,
                cwd: "/tmp".into(),
                program: "/bin/sh".into(),
                status: SessionStatus::Running,
                cols: 80,
                rows: 24,
                started_at,
                exited_at: None,
                exit_code: None,
                signal: None,
                meta: serde_json::Value::Null,
            };
            reply(ResponseFrame::List {
                sessions: vec![session],
            });
            break;
        })
    }

    #[test]
    fn a_supervisor_that_answers_is_read() {
        let app_data_dir = short_app_data_dir("answers");
        let release = answer_with_one_terminal(
            socket_path_for_profile(&app_data_dir, false),
            "2026-12-20T11:00:00Z",
        );
        let starts = running_session_starts(&app_data_dir, "test");
        release.join().unwrap();
        let _ = fs::remove_dir_all(&app_data_dir);
        assert_eq!(starts, Ok(vec!["2026-12-20T11:00:00Z".to_string()]));
    }

    #[test]
    fn a_socket_left_by_an_ended_supervisor_counts_as_absent() {
        let app_data_dir = short_app_data_dir("stale");
        // The bound file stays after its listener closes, and refuses connections.
        drop(UnixListener::bind(socket_path_for_profile(&app_data_dir, false)).unwrap());
        let starts = running_session_starts(&app_data_dir, "test");
        let _ = fs::remove_dir_all(&app_data_dir);
        assert_eq!(starts, Ok(Vec::new()));
    }

    #[test]
    fn a_supervisor_that_closes_before_hello_keeps_every_state_file() {
        let app_data_dir = short_app_data_dir("eof");
        let release = close_before_hello(socket_path_for_profile(&app_data_dir, false));
        let starts = running_session_starts(&app_data_dir, "test");
        release.join().unwrap();
        let _ = fs::remove_dir_all(&app_data_dir);
        assert!(
            starts.is_err(),
            "an ambiguous supervisor must cancel the sweep: {starts:?}"
        );
    }

    #[test]
    fn an_ambiguous_profile_cancels_the_sweep_when_the_other_answers() {
        let app_data_dir = short_app_data_dir("mixed");
        let release = answer_with_one_terminal(
            socket_path_for_profile(&app_data_dir, false),
            "2026-12-20T11:00:00Z",
        );
        let debug = close_before_hello(socket_path_for_profile(&app_data_dir, true));
        let starts = running_session_starts(&app_data_dir, "test");
        release.join().unwrap();
        debug.join().unwrap();
        let _ = fs::remove_dir_all(&app_data_dir);
        assert!(
            starts.is_err(),
            "the debug profile is ambiguous: {starts:?}"
        );
    }

    #[test]
    fn the_app_finds_the_terminals_of_an_older_supervisor_until_it_ends() {
        let app_data_dir = short_app_data_dir("older");
        let debug = cfg!(debug_assertions);
        let current = app_sockets::supervisor(&app_data_dir, debug);
        let old = app_sockets::old_supervisor(&app_data_dir, debug);
        let supervisor = answer_with_one_terminal(old.clone(), "2026-12-20T11:00:00Z");

        assert_eq!(socket_path(&app_data_dir), old);
        let mut client = connect_existing(&app_data_dir, "test").unwrap().unwrap();
        assert_eq!(client.list().unwrap()[0].id, "live");
        supervisor.join().unwrap();

        // The file stays when a supervisor ends without cleanup.
        assert!(old.exists());
        assert_eq!(wait_for_socket_release(&old), Ok(()));
        assert_eq!(socket_path(&app_data_dir), current);
        let _ = fs::remove_dir_all(&app_data_dir);
    }

    #[test]
    fn a_socket_left_by_a_crash_does_not_block_the_restart_of_an_older_supervisor() {
        let app_data_dir = short_app_data_dir("older-crash");
        let debug = cfg!(debug_assertions);
        let current = app_sockets::supervisor(&app_data_dir, debug);
        let old = app_sockets::old_supervisor(&app_data_dir, debug);
        drop(UnixListener::bind(&current).unwrap());
        let supervisor = answer_with_one_terminal(old.clone(), "2026-12-20T11:00:00Z");

        assert_eq!(socket_path(&app_data_dir), old);
        let mut client = connect_existing(&app_data_dir, "test").unwrap().unwrap();
        assert_eq!(client.list().unwrap()[0].id, "live");
        supervisor.join().unwrap();

        assert!(current.exists());
        assert_eq!(wait_for_socket_release(&old), Ok(()));
        let _ = fs::remove_dir_all(&app_data_dir);
    }

    #[test]
    fn an_older_supervisor_that_runs_does_not_block_the_restart() {
        let app_data_dir = short_app_data_dir("older-runs");
        let debug = cfg!(debug_assertions);
        let current = app_sockets::supervisor(&app_data_dir, debug);
        let old = app_sockets::old_supervisor(&app_data_dir, debug);
        let older = answer_with_one_terminal(old.clone(), "2026-12-20T11:00:00Z");
        let in_use = answer_with_one_terminal(current.clone(), "2026-12-21T11:00:00Z");

        let socket = socket_path(&app_data_dir);
        assert_eq!(socket, current);
        let mut client = connect_existing(&app_data_dir, "test").unwrap().unwrap();
        client.list().unwrap();
        in_use.join().unwrap();
        assert_eq!(wait_for_socket_release(&socket), Ok(()));

        // The next connection finds the terminals of the older supervisor.
        assert_eq!(socket_path(&app_data_dir), old);
        let mut client = connect_existing(&app_data_dir, "test").unwrap().unwrap();
        assert_eq!(client.list().unwrap()[0].id, "live");
        older.join().unwrap();
        let _ = fs::remove_dir_all(&app_data_dir);
    }

    #[test]
    fn a_socket_is_released_only_after_two_refused_connections_in_a_row() {
        let app_data_dir = short_app_data_dir("release");
        let socket = app_sockets::supervisor(&app_data_dir, false);
        let mut refused_before = false;

        drop(UnixListener::bind(&socket).unwrap());
        assert!(!is_released(&socket, &mut refused_before));
        fs::remove_file(&socket).unwrap();
        let supervisor = close_before_hello(socket.clone());
        assert!(!is_released(&socket, &mut refused_before));
        supervisor.join().unwrap();
        assert!(!is_released(&socket, &mut refused_before));
        assert!(is_released(&socket, &mut refused_before));

        fs::remove_file(&socket).unwrap();
        assert!(is_released(&socket, &mut false));
        let _ = fs::remove_dir_all(&app_data_dir);
    }

    #[test]
    fn the_terminals_of_an_older_supervisor_keep_their_state_files() {
        let app_data_dir = short_app_data_dir("older-starts");
        let supervisor = answer_with_one_terminal(
            app_sockets::old_supervisor(&app_data_dir, false),
            "2026-12-20T11:00:00Z",
        );
        let starts = running_session_starts(&app_data_dir, "test");
        supervisor.join().unwrap();
        let _ = fs::remove_dir_all(&app_data_dir);
        assert_eq!(starts, Ok(vec!["2026-12-20T11:00:00Z".to_string()]));
    }

    #[test]
    fn an_older_supervisor_that_does_not_answer_gets_no_second_supervisor() {
        let app_data_dir = short_app_data_dir("older-eof");
        let debug = cfg!(debug_assertions);
        let listener =
            UnixListener::bind(app_sockets::old_supervisor(&app_data_dir, debug)).unwrap();
        thread::spawn(move || listener.incoming().for_each(drop));

        assert!(ensure_running(&app_data_dir, "test").is_err());
        assert!(!log_path(&app_data_dir).exists());
        assert!(!app_sockets::supervisor(&app_data_dir, debug).exists());
        let _ = fs::remove_dir_all(&app_data_dir);
    }

    #[test]
    fn the_app_stays_on_its_supervisor_when_an_older_app_starts_another() {
        let app_data_dir = short_app_data_dir("both");
        let debug = cfg!(debug_assertions);
        let current = app_sockets::supervisor(&app_data_dir, debug);
        let _listener =
            UnixListener::bind(app_sockets::old_supervisor(&app_data_dir, debug)).unwrap();
        let supervisor = close_before_hello(current.clone());
        assert_eq!(socket_path(&app_data_dir), current);
        supervisor.join().unwrap();
        let _ = fs::remove_dir_all(&app_data_dir);
    }

    #[test]
    fn locator_uses_the_documented_order() {
        let manifest = Path::new("/manifest");
        let explicit = PathBuf::from("/override/halv-supervisor");
        let sidecar = PathBuf::from("/app/halv-supervisor");
        let release = manifest.join("supervisor/target/release/halv-supervisor");
        let debug = manifest.join("supervisor/target/debug/halv-supervisor");
        let path_binary = PathBuf::from("/path-bin/halv-supervisor");
        let mut available = HashSet::from([
            explicit.clone(),
            sidecar.clone(),
            release.clone(),
            debug.clone(),
            path_binary.clone(),
        ]);
        let path = std::env::join_paths([Path::new("/path-bin")]).unwrap();
        let locate = |available: &HashSet<PathBuf>| {
            locate_supervisor_binary_with(
                Some(explicit.clone().into_os_string()),
                Some(PathBuf::from("/app/Halv")),
                manifest,
                Some(path.clone()),
                |candidate| available.contains(candidate),
            )
        };

        assert_eq!(locate(&available), Some(explicit.clone()));
        available.remove(&explicit);
        assert_eq!(locate(&available), Some(sidecar.clone()));
        available.remove(&sidecar);
        assert_eq!(locate(&available), Some(release.clone()));
        available.remove(&release);
        assert_eq!(locate(&available), Some(debug.clone()));
        available.remove(&debug);
        assert_eq!(locate(&available), Some(path_binary));
    }

    #[test]
    fn socket_release_timeout_returns_a_clear_error() {
        let socket = Path::new("/app-data/supervisor.sock");
        let error = wait_for_socket_release_with(
            socket,
            Duration::ZERO,
            |_| false,
            |_| panic!("a zero timeout must not sleep"),
        )
        .expect_err("an occupied socket should time out");

        assert_eq!(
            error,
            "terminal supervisor did not release socket `/app-data/supervisor.sock` within 0 seconds"
        );
    }
}
