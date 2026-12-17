//! A failed start must end when the display does not work. `DISPLAY` can name
//! an X server that does not answer, for example after an SSH session ends.
#![cfg(target_os = "linux")]

use std::{
    fs,
    io::Write,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

const TIME_LIMIT: Duration = Duration::from_secs(30);

struct TestDir(PathBuf);

impl TestDir {
    fn new(name: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("halv-startup-notice-{name}-{}", std::process::id()));
        fs::create_dir_all(&path).expect("test directory should exist");
        Self(path)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Runs Halv with a display that does not work and all its folders in `root`.
fn run_without_a_usable_display(root: &Path, args: &[&str], input: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_halv"))
        .args(args)
        .env("DISPLAY", ":9999")
        .env_remove("GDK_BACKEND")
        .env_remove("WAYLAND_DISPLAY")
        // GTK looks for a Wayland socket in this folder.
        .env("XDG_RUNTIME_DIR", root)
        .env("HOME", root)
        .env("XDG_DATA_HOME", root.join("data"))
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_CACHE_HOME", root.join("cache"))
        .env("TMPDIR", root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // The group includes the second process, so a failure leaves nothing.
        .process_group(0)
        .spawn()
        .expect("Halv should run");
    let group = i32::try_from(child.id()).expect("process ID should fit");
    child
        .stdin
        .take()
        .expect("input should be open")
        .write_all(input.as_bytes())
        .expect("input should be written");

    let start = Instant::now();
    while child.try_wait().expect("status should read").is_none() {
        if start.elapsed() > TIME_LIMIT {
            // SAFETY: `group` is the process group that this test created.
            unsafe { libc::kill(-group, libc::SIGKILL) };
            let output = child.wait_with_output().expect("output should read");
            panic!("Halv did not end in {TIME_LIMIT:?}: {output:?}");
        }
        thread::sleep(Duration::from_millis(50));
    }
    child.wait_with_output().expect("output should read")
}

#[test]
fn a_start_without_a_usable_display_exits_with_the_error() {
    let root = TestDir::new("start");
    let output = run_without_a_usable_display(&root.0, &[], "");

    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("Halv could not start: "), "{stderr}");
    // The second process ran and did not wait for a dialog.
    assert!(stderr.contains("GTK cannot use the display"), "{stderr}");
    // The failure is before Halv knows its app data directory.
    let log = fs::read_to_string(root.0.join("halv-startup-error.log")).expect("log should read");
    assert_eq!(log.lines().count(), 1, "{log}");
}

#[test]
fn the_notice_process_ends_without_a_usable_display() {
    let root = TestDir::new("notice");
    let argument = halv_lib::startup_failure::DIALOG_ARGUMENT;
    let output = run_without_a_usable_display(&root.0, &[argument], "simulated failure");

    assert!(output.status.success(), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("GTK cannot use the display"), "{stderr}");
}

// Reap the dialog even when an assertion fails or xdotool cannot start.
struct Notice(std::process::Child);

impl Drop for Notice {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Run with an X server, a window manager such as Openbox and `xdotool`.
/// The Linux CI job starts them on a private display for this test.
#[test]
#[ignore = "needs an X server, a window manager and xdotool"]
fn the_notice_shows_and_closes_with_a_usable_display() {
    let child = Command::new(env!("CARGO_BIN_EXE_halv"))
        .arg(halv_lib::startup_failure::DIALOG_ARGUMENT)
        .stdin(Stdio::piped())
        .spawn()
        .expect("Halv should run");
    let mut notice = Notice(child);
    let child = &mut notice.0;
    let pid = child.id().to_string();
    child
        .stdin
        .take()
        .expect("input should be open")
        .write_all(b"simulated failure")
        .expect("input should be written");

    let start = Instant::now();
    let window = loop {
        let found = Command::new("xdotool")
            .args([
                "search",
                "--all",
                "--onlyvisible",
                "--pid",
                &pid,
                "--name",
                "^Halv could not start$",
            ])
            .output()
            .expect("xdotool should run");
        let id = String::from_utf8_lossy(&found.stdout)
            .lines()
            .next()
            .map(str::to_owned);
        if let Some(id) = id {
            break id;
        }
        if start.elapsed() > TIME_LIMIT || child.try_wait().expect("status should read").is_some() {
            panic!("the notice did not show");
        }
        thread::sleep(Duration::from_millis(100));
    };
    // The process must still wait for the person.
    thread::sleep(Duration::from_millis(500));
    assert!(child.try_wait().expect("status should read").is_none());

    let pressed = Command::new("xdotool")
        .args([
            "windowactivate",
            "--sync",
            &window,
            "key",
            "--clearmodifiers",
            "Return",
        ])
        .status()
        .expect("xdotool should run");
    assert!(pressed.success());
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().expect("status should read") {
            assert!(status.success(), "{status}");
            break;
        }
        assert!(start.elapsed() < TIME_LIMIT, "the notice did not close");
        thread::sleep(Duration::from_millis(50));
    }
}
