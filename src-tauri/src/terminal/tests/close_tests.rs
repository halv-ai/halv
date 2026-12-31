use super::*;
use crate::terminal::program_killer::ProgramKiller;
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

const PATIENCE: Duration = Duration::from_secs(20);

fn wait_for(label: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + PATIENCE;
    while !condition() {
        assert!(Instant::now() < deadline, "{label} timed out");
        thread::sleep(Duration::from_millis(25));
    }
}

/// The processes that run now, each with its parent.
fn processes() -> Vec<(u32, Option<u32>)> {
    let mut system = System::new().expect("the process list should open");
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    system
        .processes()
        .iter()
        .map(|(pid, process)| (pid.as_u32(), process.parent().map(Pid::as_u32)))
        .collect()
}

fn runs(pid: u32) -> bool {
    processes().iter().any(|(running, _)| *running == pid)
}

/// Opens a shell that waits for a program that it started.
fn open_shell_with_program(manager: &TerminalManager, id: &str) -> (Arc<ManagedTerminal>, u32) {
    let folder = std::env::temp_dir();
    let session = TerminalSession {
        cwd: folder.to_string_lossy().into_owned(),
        ..test_terminal_record(id, None, "running", None)
    };
    spawn_in_process_terminal(
        manager,
        session,
        folder,
        ResolvedCommand {
            program: terminal_shell(),
            args: ["/D", "/K", "ping", "-n", "600", "127.0.0.1"]
                .map(OsString::from)
                .to_vec(),
            env: Vec::new(),
            env_remove: Vec::new(),
            clean_environment: false,
        },
        Arc::new(|_| {}),
        None,
        false,
    )
    .expect("the shell should start");
    let terminal = manager.get(id).expect("the shell should be listed");
    let shell = terminal.snapshot().pid;
    let program = || {
        processes()
            .into_iter()
            .find(|(_, parent)| *parent == Some(shell))
            .map(|(pid, _)| pid)
    };
    wait_for("the program in the shell", || {
        terminal.attach().scrollback.contains("127.0.0.1") && program().is_some()
    });
    (terminal.clone(), program().expect("the program should run"))
}

#[test]
fn the_first_close_ends_the_shell_and_its_program() {
    let manager = TerminalManager::default();
    let (terminal, program) = open_shell_with_program(&manager, "close-once");
    let shell = terminal.snapshot().pid;

    manager
        .close_session("close-once")
        .expect("the first close should succeed");

    wait_for("the exit of the shell", || {
        terminal.snapshot().status == "exited" && !runs(shell)
    });
    wait_for("the exit of the program", || !runs(program));
    manager
        .forget_session("close-once")
        .expect("the closed terminal should go");
}

/// The reader keeps the terminal until the console host closes the output, so
/// a terminal that goes away proves that no host stays behind.
#[test]
fn a_close_ends_the_console_host() {
    let manager = TerminalManager::default();
    let (terminal, _) = open_shell_with_program(&manager, "close-console");
    let kept = Arc::downgrade(&terminal);
    drop(terminal);

    manager
        .close_session("close-console")
        .expect("the close should succeed");
    wait_for("the exit of the shell", || {
        kept.upgrade()
            .is_none_or(|terminal| terminal.snapshot().status == "exited")
    });
    manager
        .forget_session("close-console")
        .expect("the closed terminal should go");

    wait_for("the end of the output", || kept.upgrade().is_none());
}

#[test]
fn a_close_that_cannot_end_the_shell_returns_the_error() {
    let manager = TerminalManager::default();
    let (terminal, _) = open_shell_with_program(&manager, "close-refused");
    let shell = terminal.snapshot().pid;
    // SAFETY: the call takes no pointers.
    let limited = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            shell,
        )
    };
    assert!(!limited.is_null(), "the shell should open");
    // SAFETY: the handle is open, and nothing else owns it. It does not have
    // the right to end the process.
    let limited = unsafe { OwnedHandle::from_raw_handle(limited) };
    let Backend::InProcess { killer, .. } = &terminal.backend;
    let full = killer
        .lock()
        .unwrap()
        .replace(Box::new(ProgramKiller::with_handle(limited)))
        .expect("the shell should have a killer");

    let error = manager
        .close_session("close-refused")
        .expect_err("the close should fail");
    assert!(error.starts_with("failed to close terminal: "), "{error}");
    assert!(error.contains("(os error 5)"), "{error}");
    assert!(!terminal.closing.load(Ordering::SeqCst));
    assert_eq!(terminal.snapshot().status, "running");
    assert!(runs(shell));

    killer.lock().unwrap().replace(full);
    manager
        .close_session("close-refused")
        .expect("a later close should succeed");
    wait_for("the exit of the shell", || !runs(shell));
}

#[test]
fn a_program_that_already_ended_is_not_a_failed_close() {
    let mut child = std::process::Command::new(terminal_shell())
        .args(["/D", "/C", "exit"])
        .spawn()
        .expect("the shell should start");
    child.wait().expect("the shell should exit");
    let mut killer = ProgramKiller::with_handle(child.into());

    killer.kill().expect("the program already ended");
}
