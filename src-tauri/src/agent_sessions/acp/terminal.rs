//! The terminal/* client methods of ACP v1: the agent runs a command in the
//! project and reads its output. Each command is a plain child process with
//! pipes, like the commands of the native chat, and runs in the same sandbox
//! as those. A pseudo terminal would leave pagers and prompts waiting for a
//! key, and the terminal supervisor keeps processes alive after Halv quits,
//! which a session must never do.

use super::{resolve_in_root, FsError, INTERNAL_ERROR, INVALID_PARAMS, RESOURCE_NOT_FOUND};
use crate::agent_sessions::AgentEvent;
use crate::exec::{ProcessFamily, SandboxMode, WorkspaceRoots};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::Sender,
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

/// What a terminal sends after its request returned: the deferred reply of
/// terminal/wait_for_exit and the events of the command card.
#[derive(Debug)]
pub(in crate::agent_sessions) enum Late {
    Reply(String),
    Event(AgentEvent),
}

/// The most output a terminal keeps, whatever outputByteLimit asks.
const OUTPUT_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Ids are unique in the app, so two sessions of one conversation never
/// share a command card.
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(in crate::agent_sessions) struct Terminals {
    registry: Mutex<Registry>,
    sink: Mutex<Option<Sender<Late>>>,
}

#[derive(Default)]
struct Registry {
    open: HashMap<String, Arc<Terminal>>,
    closed: bool,
}

struct Terminal {
    family: ProcessFamily,
    output: Mutex<Output>,
}

struct Output {
    bytes: Vec<u8>,
    limit: usize,
    truncated: bool,
    exit: Option<Exit>,
    /// Request ids of terminal/wait_for_exit calls that wait for the exit.
    waiters: Vec<Value>,
}

#[derive(Clone, Debug, PartialEq)]
struct Exit {
    code: Option<i32>,
    signal: Option<String>,
}

impl Exit {
    fn of(status: Option<ExitStatus>) -> Self {
        #[cfg(unix)]
        let signal = {
            use std::os::unix::process::ExitStatusExt;
            status.and_then(|s| s.signal()).map(signal_name)
        };
        #[cfg(not(unix))]
        let signal = None;
        Self {
            code: status.and_then(|s| s.code()),
            signal,
        }
    }

    fn to_json(&self) -> Value {
        json!({"exitCode": self.code, "signal": self.signal})
    }
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGALRM => "SIGALRM".into(),
        libc::SIGTERM => "SIGTERM".into(),
        other => other.to_string(),
    }
}

impl Output {
    /// Keeps the last `limit` bytes and starts the kept part at a character.
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() <= self.limit {
            return;
        }
        let mut cut = self.bytes.len() - self.limit;
        while self
            .bytes
            .get(cut)
            .is_some_and(|b| b & 0b1100_0000 == 0b1000_0000)
        {
            cut += 1;
        }
        self.bytes.drain(..cut);
        self.truncated = true;
    }
}

/// Turns a chunk into text for the card. An unfinished character waits in
/// `carry` for the next chunk.
fn decode(carry: &mut Vec<u8>, chunk: &[u8]) -> String {
    carry.extend_from_slice(chunk);
    let keep = match std::str::from_utf8(carry) {
        Err(error) if error.error_len().is_none() => carry.len() - error.valid_up_to(),
        _ => 0,
    };
    let rest = carry.split_off(carry.len() - keep);
    let text = String::from_utf8_lossy(carry).into_owned();
    *carry = rest;
    text
}

fn send(sink: &Option<Sender<Late>>, late: Late) {
    if let Some(sink) = sink {
        let _ = sink.send(late);
    }
}

fn error(code: i64, message: impl Into<String>) -> FsError {
    FsError::new(code, message)
}

fn optional_strings(params: &Value, key: &str) -> Result<Vec<String>, FsError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned))
            .collect::<Option<_>>()
            .ok_or_else(|| error(INVALID_PARAMS, format!("'{key}' must be a list of text."))),
        Some(_) => Err(error(
            INVALID_PARAMS,
            format!("'{key}' must be a list of text."),
        )),
    }
}

fn optional_env(params: &Value) -> Result<Vec<(String, String)>, FsError> {
    let invalid = || error(INVALID_PARAMS, "'env' must be a list of name and value.");
    match params.get("env") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                let name = item["name"]
                    .as_str()
                    .filter(|n| !n.is_empty() && !n.contains('='));
                match (name, item["value"].as_str()) {
                    (Some(name), Some(value)) => Ok((name.to_owned(), value.to_owned())),
                    _ => Err(invalid()),
                }
            })
            .collect(),
        Some(_) => Err(invalid()),
    }
}

/// The command line the card shows.
pub(super) fn display_command(command: &str, args: &[String]) -> String {
    std::iter::once(command.to_owned())
        .chain(args.iter().map(|arg| shell_words::quote(arg).into_owned()))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Without args, `command` is a shell line. With args, it is the program,
/// and the line quotes it and each arg.
fn shell_line(command: &str, args: &[String]) -> String {
    if args.is_empty() {
        command.to_owned()
    } else {
        std::iter::once(shell_words::quote(command).into_owned())
            .chain(args.iter().map(|arg| shell_words::quote(arg).into_owned()))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// The command without a sandbox, for sessions in Full access.
fn shell_command(command: &str, args: &[String]) -> Command {
    #[cfg(unix)]
    {
        let mut shell = Command::new("/bin/sh");
        shell.arg("-c").arg(shell_line(command, args));
        shell
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if args.is_empty() {
            let mut shell = Command::new(
                std::env::var_os("COMSPEC")
                    .map(PathBuf::from)
                    .filter(|path| path.is_file())
                    .unwrap_or_else(|| PathBuf::from("cmd.exe")),
            );
            shell
                .arg("/D")
                .arg("/S")
                .arg("/C")
                .raw_arg(format!("\"{command}\""));
            shell
        } else {
            let mut program = Command::new(command);
            program.args(args);
            program
        }
    }
}

/// The checked parameters of terminal/create.
pub(super) struct Request {
    pub(super) command: String,
    pub(super) args: Vec<String>,
    env: Vec<(String, String)>,
    pub(super) cwd: PathBuf,
    limit: usize,
}

impl Request {
    pub(super) fn parse(root: &Path, params: &Value) -> Result<Self, FsError> {
        let command = params["command"]
            .as_str()
            .filter(|c| !c.trim().is_empty())
            .ok_or_else(|| error(INVALID_PARAMS, "'command' is required."))?
            .to_owned();
        let args = optional_strings(params, "args")?;
        let env = optional_env(params)?;
        let cwd = match params.get("cwd") {
            None | Some(Value::Null) => resolve_in_root(root, &root.to_string_lossy())?,
            Some(Value::String(raw)) => resolve_in_root(root, raw)?,
            Some(_) => return Err(error(INVALID_PARAMS, "'cwd' must be a path.")),
        };
        if !cwd.is_dir() {
            return Err(error(
                INVALID_PARAMS,
                format!("Not a folder: {}", cwd.display()),
            ));
        }
        let limit = match params.get("outputByteLimit") {
            None | Some(Value::Null) => OUTPUT_MAX_BYTES,
            Some(value) => value
                .as_u64()
                .map(|n| {
                    usize::try_from(n)
                        .unwrap_or(usize::MAX)
                        .min(OUTPUT_MAX_BYTES)
                })
                .ok_or_else(|| {
                    error(
                        INVALID_PARAMS,
                        "'outputByteLimit' must be a whole number of at least 0.",
                    )
                })?,
        };
        Ok(Self {
            command,
            args,
            env,
            cwd,
            limit,
        })
    }
}

impl Terminals {
    /// Where terminals send what comes after their request. Terminals created
    /// before a sink exists send nothing late.
    pub(in crate::agent_sessions) fn set_sink(&self, sink: Sender<Late>) {
        *self.sink.lock().unwrap() = Some(sink);
    }

    /// Kills every terminal and refuses new ones. The session ends.
    pub(in crate::agent_sessions) fn kill_all(&self) {
        let open = {
            let mut registry = self.registry.lock().unwrap();
            registry.closed = true;
            std::mem::take(&mut registry.open)
        };
        for terminal in open.into_values() {
            terminal.kill();
        }
    }

    fn get(&self, params: &Value) -> Result<Arc<Terminal>, FsError> {
        let id = params["terminalId"]
            .as_str()
            .ok_or_else(|| error(INVALID_PARAMS, "'terminalId' is required."))?;
        self.registry
            .lock()
            .unwrap()
            .open
            .get(id)
            .cloned()
            .ok_or_else(|| error(RESOURCE_NOT_FOUND, format!("Unknown terminal: {id}")))
    }

    /// Starts the command in `sandbox`, or without one when it is
    /// `DangerFullAccess`. The command dies when `switch` goes off.
    pub(super) fn create(
        &self,
        request: Request,
        sandbox: SandboxMode,
        roots: &WorkspaceRoots,
        switch: &'static AtomicBool,
    ) -> Result<Value, FsError> {
        if self.registry.lock().unwrap().closed {
            return Err(error(INTERNAL_ERROR, "The session is closing."));
        }
        let prepare = |command: &mut Command| {
            crate::host_env::apply_to_command(command);
            command
                .envs(request.env.iter().map(|(name, value)| (name, value)))
                .current_dir(&request.cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
        };
        let (mut child, family) = if sandbox == SandboxMode::DangerFullAccess {
            let mut command = shell_command(&request.command, &request.args);
            crate::process::hide_console(&mut command);
            crate::exec::configure_process_group(&mut command);
            prepare(&mut command);
            let mut child = command
                .spawn()
                .map_err(|e| error(INTERNAL_ERROR, format!("Failed to start the command: {e}")))?;
            match ProcessFamily::for_agent(&child) {
                Ok(family) => (child, family),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error(
                        INTERNAL_ERROR,
                        format!("Failed to watch the command: {e}"),
                    ));
                }
            }
        } else {
            let line = shell_line(&request.command, &request.args);
            crate::exec::spawn_sandboxed_shell(&line, sandbox, roots, prepare).map_err(|e| {
                error(
                    INTERNAL_ERROR,
                    format!("Halv did not run the command because it could not sandbox it: {e}"),
                )
            })?
        };
        let id = format!("halv-term-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
        let terminal = Arc::new(Terminal {
            family,
            output: Mutex::new(Output {
                bytes: Vec::new(),
                limit: request.limit,
                truncated: false,
                exit: None,
                waiters: Vec::new(),
            }),
        });
        {
            let mut registry = self.registry.lock().unwrap();
            if registry.closed {
                drop(registry);
                terminal.family.terminate();
                let _ = child.wait();
                return Err(error(INTERNAL_ERROR, "The session is closing."));
            }
            registry.open.insert(id.clone(), terminal.clone());
        }
        let sink = self.sink.lock().unwrap().clone();
        send(
            &sink,
            Late::Event(AgentEvent::CommandStarted {
                call_id: id.clone(),
                command: display_command(&request.command, &request.args),
                cwd: request.cwd.to_string_lossy().into_owned(),
            }),
        );
        let pumps = [
            child
                .stdout
                .take()
                .map(|r| Box::new(r) as Box<dyn Read + Send>),
            child
                .stderr
                .take()
                .map(|r| Box::new(r) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        .map(|reader| pump(reader, terminal.clone(), id.clone(), sink.clone()))
        .collect();
        watch(child, terminal, id.clone(), sink, pumps, switch);
        Ok(json!({ "terminalId": id }))
    }

    pub(super) fn output(&self, params: &Value) -> Result<Value, FsError> {
        let terminal = self.get(params)?;
        let output = terminal.output.lock().unwrap();
        let mut result = json!({
            "output": String::from_utf8_lossy(&output.bytes),
            "truncated": output.truncated,
        });
        if let Some(exit) = &output.exit {
            result["exitStatus"] = exit.to_json();
        }
        Ok(result)
    }

    /// The exit status, or None when the reply waits for the command.
    pub(super) fn wait_for_exit(
        &self,
        params: &Value,
        request_id: &Value,
    ) -> Result<Option<Value>, FsError> {
        let terminal = self.get(params)?;
        let mut output = terminal.output.lock().unwrap();
        match &output.exit {
            Some(exit) => Ok(Some(exit.to_json())),
            None => {
                output.waiters.push(request_id.clone());
                Ok(None)
            }
        }
    }

    pub(super) fn kill(&self, params: &Value) -> Result<Value, FsError> {
        self.get(params)?.kill();
        Ok(json!({}))
    }

    pub(super) fn release(&self, params: &Value) -> Result<Value, FsError> {
        let terminal = self.get(params)?;
        let id = params["terminalId"].as_str().unwrap_or_default();
        self.registry.lock().unwrap().open.remove(id);
        terminal.kill();
        Ok(json!({}))
    }
}

impl Terminal {
    fn kill(&self) {
        // After the exit the process id may belong to another process.
        if self.output.lock().unwrap().exit.is_none() {
            self.family.terminate();
        }
    }
}

fn pump(
    mut reader: Box<dyn Read + Send>,
    terminal: Arc<Terminal>,
    id: String,
    sink: Option<Sender<Late>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        let mut carry = Vec::new();
        loop {
            let read = match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            terminal.output.lock().unwrap().push(&buffer[..read]);
            let text = decode(&mut carry, &buffer[..read]);
            if !text.is_empty() {
                send(
                    &sink,
                    Late::Event(AgentEvent::CommandOutput {
                        call_id: id.clone(),
                        text,
                    }),
                );
            }
        }
        if !carry.is_empty() {
            send(
                &sink,
                Late::Event(AgentEvent::CommandOutput {
                    call_id: id,
                    text: String::from_utf8_lossy(&carry).into_owned(),
                }),
            );
        }
    })
}

/// Reaps the command, kills what it left in its process group, then answers
/// the waiting terminal/wait_for_exit calls and closes the card. Turning
/// `switch` off kills the command, in every session.
fn watch(
    mut child: Child,
    terminal: Arc<Terminal>,
    id: String,
    sink: Option<Sender<Late>>,
    pumps: Vec<thread::JoinHandle<()>>,
    switch: &'static AtomicBool,
) {
    let started = Instant::now();
    thread::spawn(move || {
        let mut switched_off = false;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {
                    if !switched_off && !switch.load(Ordering::Relaxed) {
                        switched_off = true;
                        terminal.family.terminate();
                    }
                    thread::sleep(Duration::from_millis(25));
                }
                Err(_) => {
                    terminal.family.terminate();
                    break child.wait().ok();
                }
            }
        };
        terminal.family.terminate();
        // A process outside the group may still hold a pipe open.
        let deadline = Instant::now() + Duration::from_millis(500);
        for pump in pumps {
            while !pump.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if pump.is_finished() {
                let _ = pump.join();
            }
        }
        let exit = Exit::of(status);
        let (waiters, truncated) = {
            let mut output = terminal.output.lock().unwrap();
            output.exit = Some(exit.clone());
            (std::mem::take(&mut output.waiters), output.truncated)
        };
        for waiter in waiters {
            let reply = json!({"jsonrpc":"2.0","id":waiter,"result":exit.to_json()});
            send(&sink, Late::Reply(reply.to_string()));
        }
        send(
            &sink,
            Late::Event(AgentEvent::CommandFinished {
                call_id: id,
                exit_code: exit.code,
                signal: exit.signal,
                wall_time_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                truncated,
            }),
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_keeps_the_end_from_a_character() {
        let mut output = Output {
            bytes: Vec::new(),
            limit: 5,
            truncated: false,
            exit: None,
            waiters: Vec::new(),
        };
        output.push(b"abc");
        assert_eq!((&output.bytes[..], output.truncated), (&b"abc"[..], false));
        // "é" is two bytes. The last 3 bytes start inside the first one.
        output.limit = 3;
        output.push("éé".as_bytes());
        assert_eq!(String::from_utf8(output.bytes.clone()).unwrap(), "é");
        assert!(output.truncated);
        output.limit = 0;
        output.push(b"x");
        assert!(output.bytes.is_empty());
    }

    #[test]
    fn decode_waits_for_a_split_character() {
        let bytes = "aé".as_bytes();
        let mut carry = Vec::new();
        assert_eq!(decode(&mut carry, &bytes[..2]), "a");
        assert_eq!(carry, &bytes[1..2]);
        assert_eq!(decode(&mut carry, &bytes[2..]), "é");
        assert!(carry.is_empty());
        assert_eq!(decode(&mut carry, &[0xff, b'x']), "\u{fffd}x");
    }

    #[test]
    fn display_command_quotes_args() {
        assert_eq!(display_command("npm test", &[]), "npm test");
        assert_eq!(
            display_command("git", &["commit".into(), "-m".into(), "a b".into()]),
            "git commit -m 'a b'"
        );
    }
}
