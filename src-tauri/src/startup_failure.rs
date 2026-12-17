//! Reports a failure that stops Halv before it starts.
//!
//! Tauri panics when the setup hook returns an error. On macOS that panic
//! leaves an Objective-C callback, so the process stops with SIGABRT and the
//! person sees nothing. Halv writes the error to a log file, shows it in a
//! native dialog and exits with code 1 instead.
//!
//! The dialog text is in English: the translations are in the page, and the
//! page is not available at this point.

use std::{
    fmt::Display,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU8, Ordering},
    thread,
};

use tauri::{App, Manager};

use crate::app_data;

const LOG_FILE_NAME: &str = "startup-error.log";
const LOG_MAX_BYTES: u64 = 256 * 1024;
const DIALOG_ERROR_MAX_CHARS: usize = 600;
const DIALOG_TITLE: &str = "Halv could not start";
const EXIT_CODE: i32 = 1;

/// The first argument of the process that shows the dialog on Linux.
#[cfg(target_os = "linux")]
pub const DIALOG_ARGUMENT: &str = "--show-startup-failure";

const STARTING: u8 = 0;
const REPORTING: u8 = 1;
const STARTED: u8 = 2;

static PHASE: AtomicU8 = AtomicU8::new(STARTING);

type Present = fn(&str);

/// Reports a panic of the current thread until `mark_started`. It covers the
/// failures that reach no caller, such as a window that Tauri cannot create.
/// A panic on another thread does not stop Halv, so it is not reported here.
pub(crate) fn install_panic_hook() {
    install_panic_hook_with(present);
}

fn install_panic_hook_with(present: Present) {
    let startup_thread = thread::current().id();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        previous(info);
        if thread::current().id() != startup_thread {
            return;
        }
        let message = info
            .payload_as_str()
            .unwrap_or("Halv stopped for an unknown reason.");
        let error = match info.location() {
            Some(location) => format!("{message} ({}:{})", location.file(), location.line()),
            None => message.to_string(),
        };
        match PHASE.compare_exchange(STARTING, REPORTING, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => report_and_exit(&error, present),
            // The first failure is already in the log.
            Err(REPORTING) => std::process::exit(EXIT_CODE),
            Err(_) => {}
        }
    }));
}

/// Ends the startup phase. Later panics behave as usual.
pub(crate) fn mark_started() {
    PHASE.store(STARTED, Ordering::SeqCst);
}

/// Reports an error of the setup hook and exits.
pub(crate) fn exit_after_setup_error(app: &App, error: &dyn Display) -> ! {
    for window in app.webview_windows().values() {
        let _ = window.hide();
    }
    exit_after_error(error)
}

/// Reports a startup error and exits.
pub(crate) fn exit_after_error(error: &dyn Display) -> ! {
    PHASE.store(REPORTING, Ordering::SeqCst);
    report_and_exit(&error.to_string(), present)
}

fn report_and_exit(error: &str, present: Present) -> ! {
    eprintln!("{DIALOG_TITLE}: {error}");
    let app_data_dir = app_data::cached_app_data_dir();
    let log = write_log(error, app_data_dir.as_deref(), &std::env::temp_dir());
    present(&dialog_text(error, app_data_dir.as_deref(), log.as_deref()));
    std::process::exit(EXIT_CODE)
}

/// Returns the resource directory, or `None` when the platform has no path
/// for it, as in a debug build outside a bundle. Only the Halv Engine needs
/// it, so Halv starts without it.
pub(crate) fn optional_resource_dir<E: Display>(result: Result<PathBuf, E>) -> Option<PathBuf> {
    match result {
        Ok(path) => Some(path),
        Err(error) => {
            let message = format!("Halv could not locate its resource directory: {error}");
            eprintln!("{message}");
            let app_data_dir = app_data::cached_app_data_dir();
            write_log(&message, app_data_dir.as_deref(), &std::env::temp_dir());
            None
        }
    }
}

/// Appends the error to the log in the app data directory. The app data
/// directory can be the cause of the failure, so the temporary directory is
/// the second choice.
fn write_log(error: &str, app_data_dir: Option<&Path>, temp_dir: &Path) -> Option<PathBuf> {
    let record = format!(
        "{} Halv {} {}: {error}\n",
        chrono::Utc::now().to_rfc3339(),
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
    );
    let candidates = [
        app_data_dir.map(|path| path.join("logs").join(LOG_FILE_NAME)),
        Some(temp_dir.join(format!("halv-{LOG_FILE_NAME}"))),
    ];
    candidates.into_iter().flatten().find(|path| {
        append_bounded(path, &record)
            .inspect_err(|error| {
                eprintln!(
                    "failed to write the startup error to {}: {error}",
                    path.display()
                );
            })
            .is_ok()
    })
}

fn append_bounded(path: &Path, record: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let full = fs::metadata(path).is_ok_and(|metadata| metadata.len() >= LOG_MAX_BYTES);
    let mut options = app_data::private_file_options();
    options.create(true);
    // Other users can write to the temporary directory on Linux. A link there
    // must not send the record to a different file.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    if full {
        options.write(true).truncate(true);
    } else {
        options.append(true);
    }
    options.open(path)?.write_all(record.as_bytes())
}

fn dialog_text(error: &str, app_data_dir: Option<&Path>, log: Option<&Path>) -> String {
    let mut reason = error
        .chars()
        .filter(|character| *character != '\0')
        .take(DIALOG_ERROR_MAX_CHARS)
        .collect::<String>();
    if error.chars().count() > DIALOG_ERROR_MAX_CHARS {
        reason.push('…');
    }
    let folder = match app_data_dir {
        Some(path) => format!("you can write to {}", path.display()),
        None => "you can write to your home folder".to_string(),
    };
    let mut text = format!(
        "{reason}\n\n\
         1. Quit all open copies of Halv. Then open Halv again.\n\
         2. Make sure that the disk has free space and that {folder}."
    );
    if let Some(log) = log {
        text.push_str(&format!(
            "\n3. If Halv still does not start, report the problem with this log file: {}",
            log.display()
        ));
    }
    text
}

#[cfg(any(target_os = "macos", windows))]
fn dialog(text: &str) -> rfd::MessageDialog {
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title(DIALOG_TITLE)
        .set_description(text)
}

/// The system shows this alert, so the event loop of Halv does not run.
#[cfg(target_os = "macos")]
fn present(text: &str) {
    dialog(text).show();
}

/// The dialog runs an event loop. On its own thread it cannot run the
/// commands of the page, which need the state that setup did not add.
#[cfg(windows)]
fn present(text: &str) {
    let dialog = dialog(text);
    let _ = thread::spawn(move || dialog.show()).join();
}

/// The dialog needs the GTK main context, and the blocked main thread of this
/// process owns it. A second Halv process shows the dialog.
#[cfg(target_os = "linux")]
fn present(text: &str) {
    let has_display = ["DISPLAY", "WAYLAND_DISPLAY"]
        .into_iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()));
    if !has_display {
        return;
    }
    if let Err(error) = show_in_second_process(text) {
        eprintln!("failed to show the startup error: {error}");
    }
}

/// Sends the text on standard input, because other users can read the
/// arguments of a process.
#[cfg(target_os = "linux")]
fn show_in_second_process(text: &str) -> io::Result<()> {
    let mut process = std::process::Command::new(std::env::current_exe()?)
        .arg(DIALOG_ARGUMENT)
        .stdin(std::process::Stdio::piped())
        .spawn()?;
    // The end of this statement closes the pipe, so the process can read to
    // the end of the text.
    let sent = process
        .stdin
        .take()
        .map_or(Ok(()), |mut stdin| stdin.write_all(text.as_bytes()));
    process.wait()?;
    sent
}

/// Shows the dialog in the process that `present` starts on Linux. The text
/// comes from standard input.
#[cfg(target_os = "linux")]
pub fn show_dialog_from_stdin() {
    let mut text = Vec::new();
    if let Err(error) = io::Read::read_to_end(&mut io::stdin(), &mut text) {
        eprintln!("failed to read the startup error: {error}");
        return;
    }
    show_gtk_dialog(&String::from_utf8_lossy(&text));
}

/// Shows the dialog with GTK on this thread, not with `rfd`. `rfd` runs GTK on
/// a thread of its own and waits forever for it when GTK cannot start, for
/// example when `DISPLAY` names an X server that does not answer. A GTK check
/// before `rfd` would keep the main context on this thread, and the thread of
/// `rfd` could then wait for it even with a working display.
#[cfg(target_os = "linux")]
fn show_gtk_dialog(text: &str) {
    use gtk::prelude::{DialogExt, GtkWindowExt, WidgetExt};

    if let Err(error) = gtk::init() {
        eprintln!("failed to show the startup error: GTK cannot use the display: {error}");
        return;
    }
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Error,
        gtk::ButtonsType::Ok,
        text,
    );
    dialog.set_title(DIALOG_TITLE);
    dialog.set_keep_above(true);
    dialog.run();
    // The process ends right after this.
    dialog.hide();
}

#[cfg(test)]
mod tests {
    use super::*;

    const PANIC_CHILD_ENV: &str = "HALV_TEST_STARTUP_PANIC";

    fn test_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "halv-startup-failure-{name}-{}",
            rand::random::<u64>()
        ));
        fs::create_dir_all(&path).expect("test directory should exist");
        path
    }

    /// Makes the storage step of setup fail: a folder is in the place of the
    /// database file.
    fn failed_storage_setup(app_data_dir: &Path) -> String {
        fs::create_dir_all(app_data_dir.join(crate::storage::DB_FILENAME))
            .expect("blocking folder should exist");
        crate::storage::Storage::open_app_data_dir(app_data_dir)
            .err()
            .expect("storage should not open a folder")
            .to_string()
    }

    #[test]
    fn a_setup_failure_is_logged_and_tells_what_to_do() {
        let root = test_dir("setup");
        let app_data_dir = root.join("data");
        let temp_dir = root.join("temp");
        let error = failed_storage_setup(&app_data_dir);

        let log = write_log(&error, Some(&app_data_dir), &temp_dir).expect("log should be written");
        assert_eq!(log, app_data_dir.join("logs").join(LOG_FILE_NAME));
        let content = fs::read_to_string(&log).expect("log should read");
        assert!(content.contains(&error), "{content}");
        assert!(content.contains(env!("CARGO_PKG_VERSION")), "{content}");

        let text = dialog_text(&error, Some(&app_data_dir), Some(&log));
        assert!(text.starts_with(&error), "{text}");
        assert!(text.contains("Quit all open copies of Halv"), "{text}");
        assert!(text.contains(&app_data_dir.display().to_string()), "{text}");
        assert!(text.contains(&log.display().to_string()), "{text}");
        fs::remove_dir_all(root).expect("test directory should be removable");
    }

    #[test]
    fn the_log_goes_to_the_temporary_folder_without_a_usable_app_data_folder() {
        let root = test_dir("fallback");
        let blocker = root.join("file");
        fs::write(&blocker, "").expect("blocking file should exist");

        for app_data_dir in [None, Some(blocker.as_path())] {
            let log =
                write_log("no access", app_data_dir, &root).expect("fallback log should exist");
            assert_eq!(log, root.join(format!("halv-{LOG_FILE_NAME}")));
        }
        let content = fs::read_to_string(root.join(format!("halv-{LOG_FILE_NAME}")))
            .expect("log should read");
        assert_eq!(content.lines().count(), 2, "{content}");
        assert_eq!(write_log("no access", None, &blocker), None);
        fs::remove_dir_all(root).expect("test directory should be removable");
    }

    #[cfg(unix)]
    #[test]
    fn the_log_does_not_follow_a_link() {
        let root = test_dir("link");
        let target = root.join("target");
        fs::write(&target, "mine").expect("target should exist");
        std::os::unix::fs::symlink(&target, root.join(format!("halv-{LOG_FILE_NAME}")))
            .expect("link should exist");

        assert_eq!(write_log("no access", None, &root), None);
        let content = fs::read_to_string(&target).expect("target should read");
        assert_eq!(content, "mine");
        fs::remove_dir_all(root).expect("test directory should be removable");
    }

    #[test]
    fn a_full_log_starts_again() {
        let root = test_dir("bounded");
        let path = root.join(LOG_FILE_NAME);
        fs::write(
            &path,
            vec![b'x'; usize::try_from(LOG_MAX_BYTES).expect("size should fit")],
        )
        .expect("full log should exist");
        append_bounded(&path, "new\n").expect("log should be written");
        assert_eq!(fs::read_to_string(&path).expect("log should read"), "new\n");
        fs::remove_dir_all(root).expect("test directory should be removable");
    }

    #[test]
    fn a_long_error_is_cut_in_the_dialog_only() {
        let error = format!("a\0{}", "é".repeat(DIALOG_ERROR_MAX_CHARS * 2));
        let text = dialog_text(&error, None, None);
        let reason = text.lines().next().expect("text should have a reason");
        assert_eq!(reason.chars().count(), DIALOG_ERROR_MAX_CHARS + 1);
        assert!(reason.ends_with('…') && !text.contains('\0'));
    }

    #[test]
    fn a_missing_resource_directory_is_not_fatal() {
        assert_eq!(
            optional_resource_dir::<String>(Err("unknown path".into())),
            None
        );
        let path = PathBuf::from("/Applications/Halv.app/Contents/Resources");
        assert_eq!(
            optional_resource_dir::<String>(Ok(path.clone())),
            Some(path)
        );
    }

    /// The child half of the next test. In a normal run it does nothing.
    #[test]
    fn startup_panic_child() {
        let Some(shown) = std::env::var_os(PANIC_CHILD_ENV) else {
            return;
        };
        assert!(!shown.is_empty());
        install_panic_hook_with(|text| {
            let path = std::env::var_os(PANIC_CHILD_ENV).expect("path should be set");
            fs::write(path, text).expect("dialog text should be written");
        });
        // A panic on another thread does not stop the startup.
        let _ = thread::spawn(|| panic!("worker failure")).join();
        panic!("Failed to setup app: simulated failure");
    }

    #[test]
    fn a_startup_panic_shows_the_error_and_exits_without_an_abort() {
        let root = test_dir("panic");
        let shown = root.join("dialog.txt");
        let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args(["--exact", "startup_failure::tests::startup_panic_child"])
            .arg("--nocapture")
            .env(PANIC_CHILD_ENV, &shown)
            .env("TMPDIR", &root)
            .env("TMP", &root)
            .env("TEMP", &root)
            .output()
            .expect("child should run");

        // An abort gives no code on Unix, and a failed test gives 101.
        assert_eq!(output.status.code(), Some(EXIT_CODE), "{output:?}");
        let text = fs::read_to_string(&shown).expect("the dialog should be shown");
        assert!(
            text.contains("Failed to setup app: simulated failure"),
            "{text}"
        );
        let log = fs::read_to_string(root.join(format!("halv-{LOG_FILE_NAME}")))
            .expect("log should read");
        assert!(log.contains("simulated failure"), "{log}");
        assert!(!log.contains("worker failure"), "{log}");
        fs::remove_dir_all(root).expect("test directory should be removable");
    }
}
