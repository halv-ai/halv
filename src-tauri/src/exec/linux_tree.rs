//! Stops the processes of one command on Linux.
//!
//! A shell that waits for a child exits normally when that child dies. Thus a
//! kill of the child before the shell can hide the signal: the command then
//! looks as if it ended by itself. The outer bubblewrap process does the same.
//! A kill of the shell first lets a child that it just started escape, because
//! that child then has another parent.
//!
//! This module stops every process of the command before it kills one. A
//! stopped process cannot fork or exit, and its PID stays valid until the kill.

use std::{
    collections::HashMap,
    fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};

const MAX_STOP_ROUNDS: usize = 64;
/// A scan reads the processes one by one, so it is not a snapshot. A process
/// can fork a child with a PID that the scan already passed, and then show as
/// stopped in that same scan. The next scan finds such a child.
const QUIET_SCANS: usize = 2;
const STOP_POLL: Duration = Duration::from_millis(1);
/// A thread in a vfork waits in the kernel until its child calls exec or ends.
/// A child that stopped first does neither, so the thread never shows as
/// stopped. Callers hold locks during a stop, so it does not use all its rounds
/// for such a thread. A slow fork has no child to show yet and keeps them.
const MAX_VFORK_WAIT: Duration = Duration::from_millis(20);

/// What a process can still do after a SIGSTOP, from the least to the most.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Activity {
    /// It can run no more code before a SIGCONT or its end.
    Halted,
    /// Each thread that is not halted is in a wait that no signal but a SIGKILL
    /// interrupts.
    Blocked,
    Running,
}

impl Activity {
    fn of_state(state: char) -> Self {
        match state {
            'T' | 't' | 'Z' | 'X' => Self::Halted,
            'D' => Self::Blocked,
            _ => Self::Running,
        }
    }
}

/// Names one process. The start time tells it apart from a later process with
/// the same PID.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Identity {
    pid: i32,
    start: u64,
}

#[derive(Clone, Copy, Debug)]
struct Process {
    identity: Identity,
    /// The state of the first thread only.
    state: char,
    ppid: i32,
    pgid: i32,
    threads: usize,
}

impl Process {
    fn read(pid: i32) -> Option<Self> {
        Self::read_stat(pid, Path::new(&format!("/proc/{pid}/stat")))
    }

    fn read_stat(pid: i32, path: &Path) -> Option<Self> {
        // The kernel cuts the name after 15 bytes, also inside a character.
        let stat = fs::read(path).ok()?;
        Self::parse(pid, &String::from_utf8_lossy(&stat))
    }

    /// The name of the program is in parentheses and can contain spaces and
    /// parentheses, so the fields start after the last one.
    fn parse(pid: i32, stat: &str) -> Option<Self> {
        let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
        Some(Self {
            identity: Identity {
                pid,
                start: fields.get(19)?.parse().ok()?,
            },
            state: fields.first()?.chars().next()?,
            ppid: fields.get(1)?.parse().ok()?,
            pgid: fields.get(2)?.parse().ok()?,
            threads: fields.get(17)?.parse().ok()?,
        })
    }

    /// A thread can complete a fork after the first thread stopped or ended, so
    /// the most active thread decides. This reads the other threads now, so the
    /// result can be newer than `self`. A thread that ended in the meantime
    /// counts as halted.
    fn activity(&self) -> Activity {
        let first = Activity::of_state(self.state);
        if self.threads <= 1 || first == Activity::Running {
            return first;
        }
        let pid = self.identity.pid;
        let Ok(threads) = fs::read_dir(format!("/proc/{pid}/task")) else {
            return first;
        };
        threads
            .flatten()
            .filter_map(|thread| Self::read_stat(pid, &thread.path().join("stat")))
            .map(|thread| Activity::of_state(thread.state))
            .fold(first, Activity::max)
    }

    /// Whether a child of this process is stopped, as the child of a vfork is
    /// when it got the signal before its exec.
    fn has_stopped_child(&self, table: &HashMap<i32, Process>) -> bool {
        table
            .values()
            .any(|child| child.ppid == self.identity.pid && matches!(child.state, 'T' | 't'))
    }
}

fn process_table() -> HashMap<i32, Process> {
    let Ok(entries) = fs::read_dir("/proc") else {
        return HashMap::new();
    };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse().ok())
        .filter_map(|pid| Some((pid, Process::read(pid)?)))
        .collect()
}

/// Sends `signal` only when the PID still names the recorded process.
fn signal_if_current(identity: Identity, signal: libc::c_int) -> bool {
    Process::read(identity.pid).is_some_and(|process| process.identity == identity)
        // SAFETY: the call takes no pointers.
        && unsafe { libc::kill(identity.pid, signal) == 0 }
}

/// The processes of one command that a stop found, in the order it found them.
struct Members {
    known: HashMap<i32, Identity>,
    order: Vec<Identity>,
}

impl Members {
    /// Whether `pid` names a member in `table`. A member that ended still
    /// counts while no other process has its PID, because its process group can
    /// outlive it.
    fn contains(&self, pid: i32, table: &HashMap<i32, Process>) -> bool {
        self.known.get(&pid).is_some_and(|member| {
            table
                .get(&pid)
                .is_none_or(|process| process.identity == *member)
        })
    }

    /// Adds the children of the members and the processes in a group that a
    /// member made. Returns the processes that it adds.
    fn extend_from(&mut self, table: &HashMap<i32, Process>) -> Vec<Identity> {
        let first_new = self.order.len();
        loop {
            let found: Vec<Identity> = table
                .values()
                .filter(|process| self.known.get(&process.identity.pid) != Some(&process.identity))
                .filter(|process| {
                    self.contains(process.ppid, table) || self.contains(process.pgid, table)
                })
                .map(|process| process.identity)
                .collect();
            if found.is_empty() {
                return self.order[first_new..].to_vec();
            }
            for identity in found {
                self.known.insert(identity.pid, identity);
                self.order.push(identity);
            }
        }
    }
}

/// The first process of a command. It leads the process group of the command.
#[derive(Clone, Copy, Debug)]
pub(super) struct Root {
    pid: i32,
    /// None when `/proc` is not available.
    identity: Option<Identity>,
}

impl Root {
    /// `pid` must name a child that nobody waited for yet.
    pub(super) fn of_child(pid: u32) -> Self {
        let pid = pid as i32;
        Self {
            pid,
            identity: Process::read(pid).map(|process| process.identity),
        }
    }

    /// Kills the command with all its processes. When the root already ended,
    /// this kills the processes that stay in its group.
    pub(super) fn terminate(self) {
        let Some(identity) = self.identity else {
            // SAFETY: the calls take no pointers.
            unsafe {
                let _ = libc::kill(-self.pid, libc::SIGKILL);
                let _ = libc::kill(self.pid, libc::SIGKILL);
            }
            return;
        };
        kill(identity, &stop(identity, process_table));
    }
}

/// The activity of the most active process in `signaled`. A blocked process
/// without a stopped child counts as running, because it can be in a fork.
fn activity_of(signaled: &[Identity], table: &HashMap<i32, Process>) -> Activity {
    let mut most = Activity::Halted;
    for member in signaled {
        let Some(process) = table
            .get(&member.pid)
            .filter(|process| process.identity == *member)
        else {
            continue;
        };
        match process.activity() {
            Activity::Halted => {}
            Activity::Blocked if process.has_stopped_child(table) => most = Activity::Blocked,
            Activity::Blocked | Activity::Running => return Activity::Running,
        }
    }
    most
}

/// Stops the root and then its descendants, until `QUIET_SCANS` scans in
/// sequence find no new process and show that every process that got the
/// signal obeyed it. A process can complete a fork after it gets the signal.
/// The stop also ends when only a vfork stays active for `MAX_VFORK_WAIT`.
fn stop(root: Identity, mut scan: impl FnMut() -> HashMap<i32, Process>) -> Vec<Identity> {
    let mut members = Members {
        known: HashMap::from([(root.pid, root)]),
        order: Vec::new(),
    };
    let mut signaled = Vec::new();
    if signal_if_current(root, libc::SIGSTOP) {
        signaled.push(root);
    }
    let mut quiet_scans = 0;
    let mut blocked_since: Option<Instant> = None;
    for _ in 0..MAX_STOP_ROUNDS {
        let table = scan();
        let found = members.extend_from(&table);
        if found.is_empty() {
            match activity_of(&signaled, &table) {
                Activity::Halted => {
                    blocked_since = None;
                    quiet_scans += 1;
                    if quiet_scans == QUIET_SCANS {
                        break;
                    }
                    continue;
                }
                Activity::Blocked => {
                    if blocked_since.get_or_insert_with(Instant::now).elapsed() >= MAX_VFORK_WAIT {
                        break;
                    }
                }
                Activity::Running => blocked_since = None,
            }
            thread::sleep(STOP_POLL);
        } else {
            blocked_since = None;
        }
        quiet_scans = 0;
        signaled.extend(
            found
                .into_iter()
                .filter(|member| signal_if_current(*member, libc::SIGSTOP)),
        );
    }
    members.order
}

/// Kills the stopped processes, the root last. The end of a parent can make
/// the kernel continue a stopped process group, so the children go first.
fn kill(root: Identity, descendants: &[Identity]) {
    for member in descendants.iter().rev() {
        let leads_group = Process::read(member.pid)
            .is_some_and(|process| process.identity == *member && process.pgid == member.pid);
        if leads_group {
            // The group can hold a child that no scan found.
            // SAFETY: the call takes no pointers.
            let _ = unsafe { libc::kill(-member.pid, libc::SIGKILL) };
        }
        signal_if_current(*member, libc::SIGKILL);
    }
    let reused = Process::read(root.pid).is_some_and(|process| process.identity != root);
    if !reused {
        // SAFETY: the call takes no pointers.
        let _ = unsafe { libc::kill(-root.pid, libc::SIGKILL) };
    }
    signal_if_current(root, libc::SIGKILL);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        os::unix::process::{CommandExt, ExitStatusExt},
        process::{Child, Command, Stdio},
        time::Instant,
    };

    /// Runs `script` in its own process group and reads the PIDs that it
    /// prints, `count` in total.
    fn start(script: &str, count: usize) -> (Child, Root, Vec<Identity>) {
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let root = Root::of_child(child.id());
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut printed = Vec::new();
        while printed.len() < count {
            let line = lines.next().expect("the script ended early").unwrap();
            printed.extend(line.split_whitespace().map(|pid| {
                let pid = pid.parse().unwrap();
                Process::read(pid).expect("a process ended early").identity
            }));
        }
        (child, root, printed)
    }

    fn wait_until(what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "{what}");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn state(identity: Identity) -> Option<char> {
        Process::read(identity.pid)
            .filter(|process| process.identity == identity)
            .map(|process| process.state)
    }

    #[test]
    fn the_fields_follow_the_last_parenthesis_of_the_name() {
        let stat = "42 (a) b (c) S 7 42 42 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 98765 9 9";
        let process = Process::parse(42, stat).unwrap();
        assert_eq!(
            process.identity,
            Identity {
                pid: 42,
                start: 98765
            }
        );
        assert_eq!((process.state, process.ppid, process.pgid), ('S', 7, 42));
        assert_eq!(process.threads, 1);
    }

    /// The root waits for its last child and then exits normally. The children
    /// that ended before make a kill of one process at a time slow, so the root
    /// has the time to exit before its own turn.
    #[test]
    fn a_terminated_command_reports_the_signal_and_not_the_end_of_its_child() {
        let script = r#"exec perl -MPOSIX -e '
            for (1 .. 1000) {
                my $ended = fork() // die;
                POSIX::_exit(0) if $ended == 0;
            }
            my $last = fork() // die;
            if ($last == 0) { sleep 60; POSIX::_exit(0); }
            $| = 1;
            print "$last\n";
            waitpid($last, 0);
            POSIX::_exit(0);
        '"#;
        let (mut child, root, _) = start(script, 1);
        root.terminate();
        let status = child.wait().unwrap();
        assert_eq!(status.signal(), Some(libc::SIGKILL), "{status:?}");
    }

    #[test]
    fn a_stopped_shell_does_not_exit_when_its_child_dies() {
        let (mut child, root, printed) = start("sleep 60 & echo $!; wait $!", 1);
        let identity = root.identity.unwrap();
        let descendants = stop(identity, process_table);
        assert_eq!(descendants, printed);
        assert!(signal_if_current(printed[0], libc::SIGKILL));
        wait_until("the child did not die", || state(printed[0]) == Some('Z'));
        assert_eq!(state(identity), Some('T'));
        assert!(child.try_wait().unwrap().is_none());

        kill(identity, &descendants);
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
    }

    fn assert_ends(identity: Identity) {
        wait_until("a process survived", || {
            matches!(state(identity), None | Some('Z'))
        });
    }

    /// The script prints a child, a process that lost its parent, a child with
    /// its own session, and in that session a grandchild and a process that
    /// lost its parent.
    #[test]
    fn no_descendant_survives_the_end_of_the_command() {
        let script = "sleep 60 & echo $!; (sleep 60 & echo $!); \
                      setsid sh -c 'sleep 60 & echo $$ $!; (sleep 60 & echo $!); wait' & wait";
        let (mut child, root, printed) = start(script, 5);
        let descendants = stop(root.identity.unwrap(), process_table);
        for identity in &printed {
            assert!(descendants.contains(identity), "{identity:?} not found");
        }
        root.terminate();
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        for identity in printed {
            assert_ends(identity);
        }
    }

    /// More scans than fit in `MAX_VFORK_WAIT`, because each one of them sleeps.
    const SCANS_OF_A_SLOW_FORK: usize = 40;
    const CHILD_WITH_A_SESSION: &str = "setsid sh -c 'echo $$; exec sleep 60' & wait";

    /// Hides the child of the root from the scans until `is_shown` accepts the
    /// table, then makes sure that the child dies with the command. The child
    /// has its own session, so the signal to the group does not reach it.
    fn assert_a_late_child_ends(script: &str, mut is_shown: impl FnMut(&mut Process) -> bool) {
        let (mut child, root, printed) = start(script, 1);
        let identity = root.identity.unwrap();
        let descendants = stop(identity, || {
            let mut table = process_table();
            if !is_shown(table.get_mut(&identity.pid).unwrap()) {
                table.remove(&printed[0].pid);
            }
            table
        });
        kill(identity, &descendants);
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert_ends(printed[0]);
    }

    /// The root forks during a scan and shows as stopped in that same scan.
    #[test]
    fn a_child_that_the_first_quiet_scan_misses_dies() {
        let mut was_halted = false;
        assert_a_late_child_ends(CHILD_WITH_A_SESSION, |root| {
            std::mem::replace(&mut was_halted, root.activity() == Activity::Halted)
        });
    }

    /// The root is in a fork when it gets the signal, and completes it later.
    #[test]
    fn a_child_of_a_fork_that_ends_after_the_signal_dies() {
        let mut scans = 0;
        assert_a_late_child_ends(CHILD_WITH_A_SESSION, |root| {
            scans += 1;
            if scans <= SCANS_OF_A_SLOW_FORK {
                root.state = 'R';
            }
            scans > SCANS_OF_A_SLOW_FORK
        });
    }

    /// A second thread forks a child with its own session. The flag CLONE_VFORK
    /// keeps that thread in the kernel while the child runs. The child has no
    /// other thread, so it hangs if it must give the lock of the interpreter to
    /// one. The sleep and the long interval prevent that.
    fn vfork_in_a_second_thread() -> String {
        format!(
            r#"exec python3 -c '
import ctypes, os, signal, sys, threading, time
sys.setswitchinterval(1000)
def fork():
    time.sleep(0.1)
    if ctypes.PyDLL(None).syscall({}, {}, 0, 0, 0, 0) == 0:
        os.setsid()
        os.write(1, b"%d\n" % os.getpid())
        time.sleep(60)
        os._exit(0)
threading.Thread(target=fork, daemon=True).start()
signal.pause()
'"#,
            libc::SYS_clone,
            libc::CLONE_VFORK | libc::SIGCHLD
        )
    }

    /// The first thread stops at once, but a second one is still in a fork. No
    /// scan shows a child, so the stop does not take the fork for a vfork.
    #[test]
    fn a_child_of_a_fork_in_a_second_thread_dies() {
        let mut scans = 0;
        assert_a_late_child_ends(&vfork_in_a_second_thread(), |root| {
            scans += usize::from(Activity::of_state(root.state) == Activity::Halted);
            scans > SCANS_OF_A_SLOW_FORK
        });
    }

    /// The child stops before its exec, so the thread that waits for it never
    /// shows as stopped. Each round sleeps, so the time limit ends the stop
    /// before the last round.
    #[test]
    fn a_vfork_with_a_stopped_child_does_not_use_all_the_rounds() {
        let (mut child, root, printed) = start(&vfork_in_a_second_thread(), 1);
        let identity = root.identity.unwrap();
        let mut scans = 0;
        let descendants = stop(identity, || {
            scans += 1;
            process_table()
        });
        assert_eq!(state(printed[0]), Some('T'));
        kill(identity, &descendants);
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert_ends(printed[0]);
        assert_eq!(descendants, printed);
        assert!(scans < MAX_STOP_ROUNDS, "{scans} scans");
    }

    /// The scans before the first child and after it are quiet, but they are
    /// not in sequence.
    #[test]
    fn a_new_process_starts_the_count_of_quiet_scans_again() {
        let (mut child, root, printed) = start("sleep 60 & echo $!; sleep 60 & echo $!; wait", 2);
        let identity = root.identity.unwrap();
        let mut hidden = vec![&printed[..], &printed[1..], &printed[1..]].into_iter();
        let mut stopping = vec![identity, identity, printed[0]].into_iter();
        let descendants = stop(identity, || {
            if let Some(process) = stopping.next() {
                wait_until("a process did not stop", || state(process) == Some('T'));
            }
            let mut table = process_table();
            for process in hidden.next().unwrap_or_default() {
                table.remove(&process.pid);
            }
            table
        });
        kill(identity, &descendants);
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert_eq!(descendants, printed);
    }

    /// Each process of the command starts more processes, each with its own
    /// session, so the signal to the group of the root does not reach them. The
    /// large string makes each fork slow. The command starts 340 processes at
    /// most.
    #[test]
    fn a_command_that_forks_stops_and_ends_with_all_its_processes() {
        for round in 0..20 {
            let marker = format!("halv-fork-storm-{}-{round}", std::process::id());
            let script = format!(
                r#"exec perl -MPOSIX -e '
                    $| = 1;
                    my $large = "x" x 32_000_000;
                    my $depth = 0;
                    my $children = 0;
                    while ($children < 4) {{
                        my $pid = fork();
                        last if !defined $pid;
                        if ($pid == 0) {{
                            POSIX::setsid();
                            $children = 0;
                            POSIX::_exit(0) if ++$depth > 3;
                        }} else {{
                            $children++;
                            print "$$\n" if $depth == 0 && $children == 1;
                        }}
                    }}
                    sleep 60;
                ' {marker}"#
            );
            let (mut child, root, _) = start(&script, 1);
            let identity = root.identity.unwrap();
            let descendants = stop(identity, process_table);
            let running: Vec<Process> = processes_with_argument(&marker)
                .into_iter()
                .filter(|process| process.activity() != Activity::Halted)
                .collect();
            kill(identity, &descendants);
            assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
            assert!(running.is_empty(), "round {round}: {running:?}");
            wait_until("a process of the command survived", || {
                processes_with_argument(&marker).is_empty()
            });
        }
    }

    fn processes_with_argument(argument: &str) -> Vec<Process> {
        process_table()
            .into_values()
            .filter(|process| process.state != 'Z')
            .filter(|process| {
                fs::read(format!("/proc/{}/cmdline", process.identity.pid)).is_ok_and(|line| {
                    line.split(|byte| *byte == 0)
                        .any(|part| part == argument.as_bytes())
                })
            })
            .collect()
    }

    #[test]
    fn the_signal_to_the_group_kills_a_child_that_no_scan_found() {
        let (mut child, root, printed) = start("sleep 60 & echo $!; wait", 1);
        kill(root.identity.unwrap(), &[]);
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert_ends(printed[0]);
    }

    #[test]
    fn the_signal_to_the_group_of_a_descendant_kills_a_child_that_no_scan_found() {
        let script = "setsid sh -c 'sleep 60 & echo $$ $!; wait' & wait";
        let (mut child, root, printed) = start(script, 2);
        let identity = root.identity.unwrap();
        let descendants = stop(identity, || {
            let mut table = process_table();
            table.remove(&printed[1].pid);
            table
        });
        assert_eq!(descendants, printed[..1]);
        kill(identity, &descendants);
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        for identity in printed {
            assert_ends(identity);
        }
    }

    #[test]
    fn a_process_left_in_the_group_of_an_ended_root_dies() {
        let (mut child, root, printed) = start("sleep 60 & echo $!", 1);
        assert!(child.wait().unwrap().success());
        assert!(!matches!(state(printed[0]), None | Some('Z')));
        root.terminate();
        assert_ends(printed[0]);
    }

    #[test]
    fn a_later_process_with_the_pid_of_the_root_gets_no_signal() {
        let (mut child, root, _) = start("echo $$; exec sleep 60", 1);
        let actual = root.identity.unwrap();
        let ended = Identity {
            start: actual.start - 1,
            ..actual
        };
        Root {
            identity: Some(ended),
            ..root
        }
        .terminate();

        // A stopped process keeps this signal pending, and an earlier SIGKILL
        // shows in the status.
        assert!(signal_if_current(actual, libc::SIGTERM));
        wait_until("the process was stopped", || state(actual) == Some('Z'));
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGTERM));
    }
}
