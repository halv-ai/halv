pub(crate) mod install;
#[cfg(unix)]
mod server;
#[cfg(test)]
mod tests;
mod threads;

use serde::{Deserialize, Serialize};
#[cfg(unix)]
pub(crate) use server::ServerState;
use std::{
    env,
    ffi::OsString,
    io,
    path::{Path, PathBuf},
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(2);
const VERSION: &str = env!("CARGO_PKG_VERSION");
const USAGE: &str = "Usage: halv [--data-dir <dir>] <panes|threads|status> [--json]
       halv --help | -h | --version

Exit codes:
  0  Success
  1  Other error
  2  Invalid arguments
  3  Halv is not running
  4  No Halv data
  5  Halv is busy
  6  Halv timed out
  7  The halv command line is turned off";
const OFFLINE: &str = "Halv is not running. Open the Halv app, then try again.";
#[cfg(unix)]
const DISABLED: &str = "The halv command line is turned off. Run /labs-halv-cli in Halv’s command palette to turn it on.";
#[cfg(unix)]
const BUSY: &str = "Halv is busy answering other halv commands. Try again in a moment.";

fn require_main(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("Only the main Halv window can change command line settings.".into())
    }
}

#[tauri::command]
pub(crate) fn cli_set_enabled(webview: tauri::Webview, enabled: bool) -> Result<(), String> {
    require_main(&webview)?;
    #[cfg(unix)]
    {
        use tauri::Manager;
        let app = webview.app_handle();
        app.state::<ServerState>().set_enabled(app, enabled)?;
    }
    #[cfg(not(unix))]
    let _ = enabled;
    Ok(())
}

#[derive(Debug, PartialEq)]
enum Command {
    Help,
    Version,
    Panes,
    Threads,
    Status,
}
#[derive(Debug)]
struct Args {
    dir: Option<PathBuf>,
    command: Command,
    json: bool,
}
fn parse(args: impl Iterator<Item = OsString>) -> Option<Args> {
    let mut args = args.peekable();
    let dir = if args.next_if(|s| s == "--data-dir").is_some() {
        let path = args.next()?;
        if path.is_empty() || path.to_string_lossy().starts_with('-') {
            return None;
        }
        Some(path.into())
    } else {
        None
    };
    let command = match args.next()?.to_str()? {
        "--help" | "-h" => Command::Help,
        "--version" => Command::Version,
        "threads" => Command::Threads,
        "panes" => Command::Panes,
        "status" => Command::Status,
        _ => return None,
    };
    let json = !matches!(command, Command::Help | Command::Version)
        && args.next_if(|s| s == "--json").is_some();
    args.next().is_none().then_some(Args { dir, command, json })
}

fn default_dir() -> Option<PathBuf> {
    let home = || {
        env::var_os("HOME")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(target_os = "macos") {
        home()?.join("Library/Application Support")
    } else if cfg!(windows) {
        PathBuf::from(env::var_os("APPDATA")?)
    } else {
        env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| Some(home()?.join(".local/share")))?
    };
    Some(base.join("ai.halv.app"))
}

#[derive(Serialize, Deserialize, Debug, PartialEq, Copy, Clone)]
#[serde(rename_all = "lowercase")]
enum Status {
    Idle,
    Running,
    Waiting,
}
impl Status {
    #[cfg(unix)]
    fn label(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::Waiting => "waiting",
        }
    }
}
#[derive(Serialize, Deserialize)]
struct Pane {
    id: String,
    title: String,
    agent: Option<String>,
    cwd: Option<String>,
    status: Status,
}
#[derive(Serialize, Deserialize, Default)]
struct Counts {
    idle: usize,
    running: usize,
    waiting: usize,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    schema: u8,
    cli_version: String,
    app_version: Option<String>,
    running: bool,
    panes: Counts,
}
impl Report {
    fn new(app_version: Option<String>, rows: &[Pane]) -> Self {
        let mut panes = Counts::default();
        for row in rows {
            match row.status {
                Status::Idle => panes.idle += 1,
                Status::Running => panes.running += 1,
                Status::Waiting => panes.waiting += 1,
            }
        }
        Self {
            schema: 1,
            cli_version: VERSION.into(),
            running: app_version.is_some(),
            app_version,
            panes,
        }
    }
    fn render(&self, json: bool) -> io::Result<String> {
        if json {
            return Ok(serde_json::to_string(self)?);
        }
        Ok(format!(
            "cliVersion: {VERSION}\nappVersion: {}\nrunning: {}\npanes.idle: {}\npanes.running: {}\npanes.waiting: {}",
            self.app_version.as_deref().unwrap_or("-"),
            self.running,
            self.panes.idle,
            self.panes.running,
            self.panes.waiting
        ))
    }
}
#[cfg(unix)]
#[derive(Serialize, Deserialize)]
struct Panes {
    schema: u8,
    panes: Vec<Pane>,
}

fn table<const N: usize>(header: [&str; N], rows: impl Iterator<Item = [String; N]>) -> String {
    let mut lines = vec![header.map(String::from)];
    lines.extend(rows.map(|row| row.map(|s| s.replace(char::is_control, " "))));
    let widths = header.map(|_| 0);
    let widths = lines.iter().fold(widths, |mut widths, row| {
        for (width, cell) in widths.iter_mut().zip(row) {
            *width = (*width).max(cell.chars().count());
        }
        widths
    });
    lines
        .into_iter()
        .map(|row| {
            row.into_iter()
                .enumerate()
                .map(|(i, cell)| {
                    if i == N - 1 {
                        cell
                    } else {
                        format!("{cell:<width$}", width = widths[i])
                    }
                })
                .collect::<Vec<_>>()
                .join("  ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(unix)]
fn live(dir: &Path, status: bool, json: bool, timeout: Duration) -> io::Result<String> {
    if status {
        let mut report: Report = server::request(dir, "status", timeout)?;
        report.cli_version = VERSION.into();
        return report.render(json);
    }
    let result: Panes = server::request(dir, "panes", timeout)?;
    if json {
        return Ok(serde_json::to_string(&result)?);
    }
    if result.panes.is_empty() {
        return Ok("No panes.".into());
    }
    Ok(table(
        ["ID", "TITLE", "AGENT", "CWD", "STATUS"],
        result.panes.into_iter().map(|p| {
            [
                p.id,
                p.title,
                p.agent.unwrap_or_else(|| "-".into()),
                p.cwd.unwrap_or_else(|| "-".into()),
                p.status.label().into(),
            ]
        }),
    ))
}

#[cfg(not(unix))]
fn live(_: &Path, _: bool, _: bool, _: Duration) -> io::Result<String> {
    Err(io::Error::other(
        "Live panes and status are not supported on Windows yet.",
    ))
}

fn run(
    args: impl Iterator<Item = OsString>,
    mut out: impl io::Write,
    mut err: impl io::Write,
    timeout: Duration,
) -> i32 {
    let Some(args) = parse(args) else {
        let _ = writeln!(err, "{USAGE}");
        return 2;
    };
    let result = match args.command {
        Command::Help => Ok(USAGE.into()),
        Command::Version => Ok(format!("halv {VERSION}")),
        command => {
            let Some(dir) = args.dir.or_else(default_dir) else {
                let _ = writeln!(err, "Cannot locate Halv data. Use --data-dir <dir>.");
                return 1;
            };
            if command == Command::Threads {
                let path = dir.join(crate::storage::DB_FILENAME);
                if matches!(path.try_exists(), Ok(false)) {
                    let _ = writeln!(
                        err,
                        "No Halv data at {}. Open the Halv app once, then try again.",
                        path.display()
                    );
                    return 4;
                }
                threads::read(&path, args.json)
            } else {
                let status = command == Command::Status;
                match live(&dir, status, args.json, timeout) {
                    #[cfg(unix)]
                    Err(e) if e.kind() == io::ErrorKind::ResourceBusy => {
                        let _ = writeln!(err, "{e}");
                        return 5;
                    }
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        let _ = writeln!(
                            err,
                            "Halv did not answer within {} seconds. Try again in a moment.",
                            TIMEOUT.as_secs()
                        );
                        return 6;
                    }
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                        ) =>
                    {
                        #[cfg(unix)]
                        if server::app_running(&dir) {
                            let _ = writeln!(err, "{DISABLED}");
                            return 7;
                        }
                        if status {
                            if let Ok(report) = Report::new(None, &[]).render(args.json) {
                                let _ = writeln!(out, "{report}");
                            }
                        }
                        let _ = writeln!(err, "{OFFLINE}");
                        return 3;
                    }
                    other => other,
                }
            }
        }
    };
    match result.and_then(|text| writeln!(out, "{text}")) {
        Ok(()) => 0,
        Err(e) => {
            let _ = writeln!(err, "Halv: {e}");
            1
        }
    }
}

pub fn run_from_args(args: impl Iterator<Item = OsString>) -> i32 {
    run(args, io::stdout().lock(), io::stderr().lock(), TIMEOUT)
}
