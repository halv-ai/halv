//! The terminal/* client methods of ACP v1: the agent runs a command in the
//! project and reads its output. Each command is a plain child process with
//! pipes, like the commands of the native chat, and runs in the same sandbox
//! as those. A pseudo terminal would leave pagers and prompts waiting for a
//! key, and the terminal supervisor keeps processes alive after Halv quits,
//! which a session must never do.

use super::{
    resolve_in_root, FsError, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, RESOURCE_NOT_FOUND,
};
use crate::agent_sessions::AgentEvent;
use crate::exec::{ProcessFamily, SandboxMode, WorkspaceRoots};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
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

/// The most terminals a session keeps before terminal/release. A terminal
/// that exited still counts: it keeps its output until the agent releases it.
pub(super) const MAX_OPEN_TERMINALS: usize = 8;

/// The card gets the output in pieces of at least this many bytes, or of
/// what came in `BATCH_DELAY`, whichever comes first.
const BATCH_BYTES: usize = 8 * 1024;
const BATCH_DELAY: Duration = Duration::from_millis(50);

/// How long a reader waits for its pipe before it checks whether to stop.
const READ_POLL: Duration = Duration::from_millis(50);

/// How long the readers may drain the pipes after the command exited. A
/// process that left the family can hold a pipe open for ever.
const DRAIN_AFTER_EXIT: Duration = Duration::from_millis(500);

/// How long the end of a command waits for the processes that it left. They
/// end in milliseconds, but one that a driver holds may never end.
const END_AFTER_KILL: Duration = Duration::from_secs(5);

/// How long `watch` waits after the command exited.
struct Waits {
    /// For the readers to drain the pipes.
    drain: Duration,
    /// For the end of the processes that the command left.
    end: Duration,
}

/// Ids are unique in the app, so two sessions of one conversation never
/// share a command card.
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(in crate::agent_sessions) struct Terminals {
    registry: Mutex<Registry>,
    sink: Mutex<Option<Sender<Late>>>,
    /// Runs once between the room check before the spawn and the one at the
    /// insert, so a test can fill the session in that window.
    #[cfg(test)]
    before_insert: Mutex<Option<InsertHook>>,
}

#[cfg(test)]
type InsertHook = Box<dyn FnOnce(&Terminals, &Terminal) + Send>;

#[derive(Default)]
struct Registry {
    open: HashMap<String, Arc<Terminal>>,
    closed: bool,
}

struct Terminal {
    family: ProcessFamily,
    stream: Arc<Stream>,
}

/// What the readers of a terminal fill.
struct Stream {
    output: Mutex<Output>,
    card: Mutex<Card>,
    /// Tells the readers to stop, whether or not the pipes are closed.
    stop: AtomicBool,
    /// The readers still running.
    readers: AtomicUsize,
}

/// The output events of a command card. The lock also orders the sends.
struct Card {
    id: String,
    sink: Option<Sender<Late>>,
    batch: Batch,
}

/// Output text that waits to be sent to the card.
#[derive(Default)]
struct Batch {
    text: String,
    since: Option<Instant>,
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

impl Batch {
    /// Adds text and returns what is due.
    fn push(&mut self, text: &str, now: Instant) -> Option<String> {
        if !text.is_empty() {
            self.since.get_or_insert(now);
            self.text.push_str(text);
        }
        self.due(now)
    }

    /// The waiting text, once it is big or old enough.
    fn due(&mut self, now: Instant) -> Option<String> {
        let ready = self.text.len() >= BATCH_BYTES
            || self
                .since
                .is_some_and(|since| now.saturating_duration_since(since) >= BATCH_DELAY);
        if ready {
            self.take()
        } else {
            None
        }
    }

    /// All the waiting text.
    fn take(&mut self) -> Option<String> {
        self.since = None;
        (!self.text.is_empty()).then(|| std::mem::take(&mut self.text))
    }
}

impl Card {
    fn send(&mut self, pick: impl FnOnce(&mut Batch) -> Option<String>) {
        if let Some(text) = pick(&mut self.batch) {
            send(
                &self.sink,
                Late::Event(AgentEvent::CommandOutput {
                    call_id: self.id.clone(),
                    text,
                }),
            );
        }
    }
}

impl Stream {
    fn new(id: String, sink: Option<Sender<Late>>, limit: usize) -> Self {
        Self {
            output: Mutex::new(Output {
                bytes: Vec::new(),
                limit,
                truncated: false,
                exit: None,
                waiters: Vec::new(),
            }),
            card: Mutex::new(Card {
                id,
                sink,
                batch: Batch::default(),
            }),
            stop: AtomicBool::new(false),
            readers: AtomicUsize::new(0),
        }
    }

    fn send_due(&self) {
        let now = Instant::now();
        self.card.lock().unwrap().send(|batch| batch.due(now));
    }

    fn send_rest(&self) {
        self.card.lock().unwrap().send(Batch::take);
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
            terminal.release();
        }
    }

    pub(super) fn any_running(&self) -> bool {
        let registry = self.registry.lock().unwrap();
        registry
            .open
            .values()
            .any(|terminal| terminal.stream.output.lock().unwrap().exit.is_none())
    }

    /// Refuses a new terminal when the session is closing or full.
    fn check_room(registry: &Registry) -> Result<(), FsError> {
        if registry.closed {
            return Err(error(INTERNAL_ERROR, "The session is closing."));
        }
        if registry.open.len() >= MAX_OPEN_TERMINALS {
            return Err(error(
                INVALID_REQUEST,
                format!(
                    "This session already has {MAX_OPEN_TERMINALS} terminals, the most Halv allows. Release one with terminal/release before creating another."
                ),
            ));
        }
        Ok(())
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
        Self::check_room(&self.registry.lock().unwrap())?;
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
            let child = command
                .spawn()
                .map_err(|e| error(INTERNAL_ERROR, format!("Failed to start the command: {e}")))?;
            ProcessFamily::for_command(child)
                .map_err(|e| error(INTERNAL_ERROR, format!("Failed to watch the command: {e}")))?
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
        let sink = self.sink.lock().unwrap().clone();
        let terminal = Arc::new(Terminal {
            family,
            stream: Arc::new(Stream::new(id.clone(), sink.clone(), request.limit)),
        });
        #[cfg(test)]
        {
            let hook = self.before_insert.lock().unwrap().take();
            if let Some(hook) = hook {
                hook(self, &terminal);
            }
        }
        {
            // Another create may have taken the last place, or the session may
            // have closed, while this one started its command.
            let mut registry = self.registry.lock().unwrap();
            if let Err(refused) = Self::check_room(&registry) {
                drop(registry);
                terminal.family.terminate();
                // The caller holds the adapter state, which Stop needs, and
                // nobody needs the end of this command.
                crate::exec::reap_killed(child);
                return Err(refused);
            }
            registry.open.insert(id.clone(), terminal.clone());
        }
        send(
            &sink,
            Late::Event(AgentEvent::CommandStarted {
                call_id: id.clone(),
                command: display_command(&request.command, &request.args),
                cwd: request.cwd.to_string_lossy().into_owned(),
            }),
        );
        let pumps = [
            child.stdout.take().map(|r| Box::new(r) as Box<dyn Pipe>),
            child.stderr.take().map(|r| Box::new(r) as Box<dyn Pipe>),
        ]
        .into_iter()
        .flatten()
        .map(|reader| pump(reader, terminal.stream.clone()))
        .collect();
        watch(
            child,
            terminal,
            id.clone(),
            sink,
            pumps,
            switch,
            Waits {
                drain: DRAIN_AFTER_EXIT,
                end: END_AFTER_KILL,
            },
        );
        Ok(json!({ "terminalId": id }))
    }

    pub(super) fn output(&self, params: &Value) -> Result<Value, FsError> {
        let terminal = self.get(params)?;
        let output = terminal.stream.output.lock().unwrap();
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
        let mut output = terminal.stream.output.lock().unwrap();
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
        terminal.release();
        Ok(json!({}))
    }
}

impl Terminal {
    fn kill(&self) {
        // After the exit the process id may belong to another process.
        if self.stream.output.lock().unwrap().exit.is_none() {
            self.family.terminate();
        }
    }

    /// Kills the command and stops reading its output, even when a process
    /// outside the family still holds a pipe open.
    fn release(&self) {
        self.stream.stop.store(true, Ordering::SeqCst);
        self.kill();
    }
}

/// A pipe of the command that a reader can wait on without blocking for ever.
trait Pipe: Read + Send {
    /// Whether a read would return at once. False when `timeout` passed first.
    fn ready(&self, timeout: Duration) -> io::Result<bool>;
}

#[cfg(unix)]
impl<T: Read + Send + std::os::fd::AsRawFd> Pipe for T {
    fn ready(&self, timeout: Duration) -> io::Result<bool> {
        let mut poll = libc::pollfd {
            fd: self.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let millis = libc::c_int::try_from(timeout.as_millis()).unwrap_or(libc::c_int::MAX);
        // SAFETY: `poll` points to one pollfd that lives for the call.
        match unsafe { libc::poll(&mut poll, 1, millis) } {
            0 => Ok(false),
            n if n > 0 => Ok(true),
            _ => {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    Ok(false)
                } else {
                    Err(error)
                }
            }
        }
    }
}

#[cfg(windows)]
impl<T: Read + Send + std::os::windows::io::AsRawHandle> Pipe for T {
    fn ready(&self, timeout: Duration) -> io::Result<bool> {
        use windows_sys::Win32::System::Pipes::PeekNamedPipe;
        // Anonymous pipes cannot be waited on, so this looks at the pipe
        // until data comes or the time is up.
        let deadline = Instant::now() + timeout;
        loop {
            let mut available = 0u32;
            // SAFETY: the handle is the open pipe of `self`, and the only
            // pointer written is `available`, which lives for the call.
            let ok = unsafe {
                PeekNamedPipe(
                    self.as_raw_handle(),
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut available,
                    std::ptr::null_mut(),
                )
            };
            // A closed or broken pipe is ready too: the read reports it.
            if ok == 0 || available > 0 {
                return Ok(true);
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(false);
            }
            thread::sleep((deadline - now).min(Duration::from_millis(10)));
        }
    }
}

/// Reads a pipe of the command into the terminal output and the card,
/// until the pipe closes or the stream stops.
fn pump(mut reader: Box<dyn Pipe>, stream: Arc<Stream>) -> thread::JoinHandle<()> {
    stream.readers.fetch_add(1, Ordering::SeqCst);
    thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        let mut carry = Vec::new();
        while !stream.stop.load(Ordering::SeqCst) {
            match reader.ready(READ_POLL) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => break,
            }
            let read = match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            stream.output.lock().unwrap().push(&buffer[..read]);
            let text = decode(&mut carry, &buffer[..read]);
            let now = Instant::now();
            stream
                .card
                .lock()
                .unwrap()
                .send(|batch| batch.push(&text, now));
        }
        if !carry.is_empty() {
            let text = String::from_utf8_lossy(&carry).into_owned();
            stream
                .card
                .lock()
                .unwrap()
                .send(|batch| batch.push(&text, Instant::now()));
        }
        stream.readers.fetch_sub(1, Ordering::SeqCst);
    })
}

/// Reaps the command, kills what it left in its process group and waits for
/// the end of those processes. Then it answers the waiting
/// terminal/wait_for_exit calls and closes the card. Turning `switch` off
/// kills the command, in every session.
fn watch(
    mut child: Child,
    terminal: Arc<Terminal>,
    id: String,
    sink: Option<Sender<Late>>,
    pumps: Vec<thread::JoinHandle<()>>,
    switch: &'static AtomicBool,
    waits: Waits,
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
                    terminal.stream.send_due();
                    thread::sleep(Duration::from_millis(25));
                }
                Err(_) => {
                    terminal.family.terminate();
                    break child.wait().ok();
                }
            }
        };
        terminal.family.terminate();
        // A process outside the family may still hold a pipe open. The
        // readers drain what the command wrote, then stop.
        let deadline = Instant::now() + waits.drain;
        while pumps.iter().any(|pump| !pump.is_finished()) && Instant::now() < deadline {
            terminal.stream.send_due();
            thread::sleep(Duration::from_millis(5));
        }
        terminal.stream.stop.store(true, Ordering::SeqCst);
        for pump in pumps {
            let _ = pump.join();
        }
        terminal.stream.send_rest();
        // The agent may remove the folder of the command as soon as it knows
        // of the exit.
        terminal.family.wait_for_end(waits.end);
        let exit = Exit::of(status);
        let (waiters, truncated) = {
            let mut output = terminal.stream.output.lock().unwrap();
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
    #[cfg(windows)]
    use crate::exec::held_process::HeldProcess;
    use std::{io::Write, sync::mpsc};

    fn folder(label: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "halv-acp-terminal-{label}-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    /// Runs `command` in Full access and returns the terminals, what they send
    /// late and the terminal id.
    fn run(dir: &Path, command: &str) -> (Terminals, mpsc::Receiver<Late>, String) {
        static ON: AtomicBool = AtomicBool::new(true);
        let terminals = Terminals::default();
        let (sink, late) = mpsc::channel();
        terminals.set_sink(sink);
        let request = Request::parse(dir, &json!({ "command": command })).unwrap();
        let reply = terminals
            .create(
                request,
                SandboxMode::DangerFullAccess,
                &WorkspaceRoots::for_cwd(dir),
                &ON,
            )
            .unwrap();
        let id = reply["terminalId"].as_str().unwrap().to_owned();
        (terminals, late, id)
    }

    /// The card events of the terminal, up to its end.
    fn card_events(late: &mpsc::Receiver<Late>) -> Vec<AgentEvent> {
        let mut events = Vec::new();
        loop {
            match late
                .recv_timeout(Duration::from_secs(10))
                .expect("the terminal did not finish")
            {
                Late::Event(event) => {
                    let done = matches!(event, AgentEvent::CommandFinished { .. });
                    events.push(event);
                    if done {
                        return events;
                    }
                }
                Late::Reply(reply) => panic!("unexpected reply {reply}"),
            }
        }
    }

    /// Nobody waits for the end of a refused command, and on Windows it holds
    /// its folder until then.
    fn remove_folder_of_refused(dir: &Path) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while let Err(error) = std::fs::remove_dir_all(dir) {
            assert!(Instant::now() < deadline, "{error}");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn outputs(events: &[AgentEvent]) -> Vec<&str> {
        events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::CommandOutput { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn batch_sends_after_the_delay_or_the_size_in_order() {
        let start = Instant::now();
        let mut batch = Batch::default();
        assert_eq!(batch.push("a", start), None);
        assert_eq!(batch.push("", start + Duration::from_millis(10)), None);
        assert_eq!(batch.push("b", start + Duration::from_millis(49)), None);
        assert_eq!(batch.due(start + Duration::from_millis(49)), None);
        assert_eq!(
            batch.due(start + BATCH_DELAY).as_deref(),
            Some("ab"),
            "the delay counts from the first text of the batch"
        );
        assert_eq!(batch.due(start + Duration::from_secs(1)), None);
        let later = start + Duration::from_secs(2);
        assert_eq!(batch.push("c", later), None);
        let big = "x".repeat(BATCH_BYTES);
        assert_eq!(
            batch.push(&big, later).as_deref(),
            Some(format!("c{big}").as_str())
        );
        assert_eq!(batch.push("d", later), None);
        assert_eq!(batch.take().as_deref(), Some("d"));
        assert_eq!(batch.take(), None);
    }

    #[test]
    fn a_reader_stops_while_the_pipe_is_still_open() {
        let (reader, mut writer) = io::pipe().unwrap();
        let (sink, late) = mpsc::channel();
        let stream = Arc::new(Stream::new("t".into(), Some(sink), 1024));
        let handle = pump(Box::new(reader), stream.clone());
        writer.write_all(b"one ").unwrap();
        writer.write_all(b"two").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while stream.output.lock().unwrap().bytes != b"one two" {
            assert!(Instant::now() < deadline, "the reader read nothing");
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(stream.readers.load(Ordering::SeqCst), 1);
        // The writer stays open, as with a process that left the family.
        stream.stop.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !handle.is_finished() {
            assert!(Instant::now() < deadline, "the reader outlived its stop");
            thread::sleep(Duration::from_millis(5));
        }
        handle.join().unwrap();
        assert_eq!(stream.readers.load(Ordering::SeqCst), 0);
        stream.send_rest();
        drop(stream);
        let sent = late
            .try_iter()
            .map(|late| match late {
                Late::Event(AgentEvent::CommandOutput { text, .. }) => text,
                other => panic!("{other:?}"),
            })
            .collect::<String>();
        assert_eq!(sent, "one two");
        drop(writer);
    }

    #[test]
    fn fast_output_reaches_the_card_whole_in_few_events() {
        let dir = folder("batch");
        #[cfg(unix)]
        let command = "i=0; while [ $i -lt 3000 ]; do echo $i; i=$((i+1)); done";
        #[cfg(windows)]
        let command = "for /L %i in (0,1,2999) do @echo %i";
        let started = Instant::now();
        let (_terminals, late, _) = run(&dir, command);
        let events = card_events(&late);
        let elapsed = started.elapsed();
        let expected = (0..3000).map(|i| format!("{i}\n")).collect::<String>();
        let texts = outputs(&events);
        assert_eq!(texts.concat().replace("\r\n", "\n"), expected);
        // Each event holds BATCH_BYTES or what came in BATCH_DELAY, plus the
        // rest at the end.
        let most = usize::try_from(elapsed.as_millis() / BATCH_DELAY.as_millis()).unwrap()
            + texts.concat().len() / BATCH_BYTES
            + 2;
        assert!(
            texts.len() <= most,
            "{} output events in {elapsed:?}, at most {most}",
            texts.len()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn readers_end_with_the_command_when_an_escaped_process_holds_the_pipe() {
        let dir = folder("escape");
        // The python process leaves the process group, keeps the pipes and
        // outlives the command.
        let (terminals, late, id) = run(
            &dir,
            "python3 -c 'import os, time; os.setsid(); open(\"ready\", \"w\").close(); time.sleep(30)' & \
             while [ ! -e ready ]; do sleep 0.05; done; echo $!",
        );
        let terminal = terminals.get(&json!({ "terminalId": id })).unwrap();
        let started = Instant::now();
        let events = card_events(&late);
        let pid = outputs(&events).concat().trim().parse::<i32>().unwrap();
        let escaped = unsafe { libc::kill(pid, 0) } == 0;
        unsafe { libc::kill(pid, libc::SIGKILL) };
        assert!(escaped, "process {pid} did not outlive the command");
        assert!(matches!(
            events.last(),
            Some(AgentEvent::CommandFinished {
                exit_code: Some(0),
                ..
            })
        ));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(terminal.stream.readers.load(Ordering::SeqCst), 0);
        terminals.release(&json!({ "terminalId": id })).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn release_stops_the_readers_of_a_running_command() {
        let dir = folder("release");
        let (terminals, late, id) = run(&dir, "echo started; sleep 30");
        let terminal = terminals.get(&json!({ "terminalId": id })).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while terminal.stream.output.lock().unwrap().bytes != b"started\n" {
            assert!(Instant::now() < deadline, "no output");
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(terminal.stream.readers.load(Ordering::SeqCst), 2);
        terminals.release(&json!({ "terminalId": id })).unwrap();
        assert!(terminals.get(&json!({ "terminalId": id })).is_err());
        let events = card_events(&late);
        assert_eq!(outputs(&events).concat(), "started\n");
        assert_eq!(terminal.stream.readers.load(Ordering::SeqCst), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn release_stops_the_readers_without_the_drain_while_the_pipe_is_open() {
        static ON: AtomicBool = AtomicBool::new(true);
        #[cfg(unix)]
        let line = "sleep 30";
        #[cfg(windows)]
        let line = "ping -n 31 127.0.0.1 >nul";
        let mut command = shell_command(line, &[]);
        crate::process::hide_console(&mut command);
        crate::exec::configure_process_group(&mut command);
        let child = command.stdin(Stdio::null()).spawn().unwrap();
        // The test holds the writer, as a process that left the family does.
        let (reader, writer) = io::pipe().unwrap();
        let (sink, late) = mpsc::channel();
        let id = "t".to_owned();
        let terminal = Arc::new(Terminal {
            family: ProcessFamily::for_agent(&child).unwrap(),
            stream: Arc::new(Stream::new(id.clone(), Some(sink.clone()), 1024)),
        });
        let terminals = Terminals::default();
        terminals
            .registry
            .lock()
            .unwrap()
            .open
            .insert(id.clone(), terminal.clone());
        let pumps = vec![pump(Box::new(reader), terminal.stream.clone())];
        // The pipe stays open and the drain outlasts the test, so only the
        // stop from the release can end the reader and close the card. A
        // limit on the elapsed time would also measure the kill, which runs
        // pgrep and is slow on a busy machine.
        let waits = Waits {
            drain: Duration::from_secs(60 * 60),
            end: END_AFTER_KILL,
        };
        watch(
            child,
            terminal.clone(),
            id.clone(),
            Some(sink),
            pumps,
            &ON,
            waits,
        );
        terminals.release(&json!({ "terminalId": id })).unwrap();
        let events = card_events(&late);
        assert!(matches!(
            events.last(),
            Some(AgentEvent::CommandFinished { .. })
        ));
        assert_eq!(terminal.stream.readers.load(Ordering::SeqCst), 0);
        drop(writer);
    }

    #[test]
    fn a_full_session_refuses_a_terminal_before_starting_its_command() {
        static ON: AtomicBool = AtomicBool::new(true);
        let dir = folder("cap-before-spawn");
        let terminals = Terminals::default();
        let (sink, late) = mpsc::channel();
        terminals.set_sink(sink);
        let create = |cwd: &Path| {
            let request = Request::parse(cwd, &json!({ "command": "echo hi" })).unwrap();
            terminals.create(
                request,
                SandboxMode::DangerFullAccess,
                &WorkspaceRoots::for_cwd(cwd),
                &ON,
            )
        };
        for _ in 0..MAX_OPEN_TERMINALS {
            create(&dir).unwrap();
        }
        // A command started in a folder that no longer exists fails to
        // start, so the cap error proves that nothing was started.
        let gone = dir.join("gone");
        std::fs::create_dir(&gone).unwrap();
        let request = Request::parse(&gone, &json!({ "command": "echo hi" })).unwrap();
        std::fs::remove_dir(&gone).unwrap();
        let refused = terminals
            .create(
                request,
                SandboxMode::DangerFullAccess,
                &WorkspaceRoots::for_cwd(&dir),
                &ON,
            )
            .unwrap_err();
        assert_eq!(refused.code, INVALID_REQUEST, "{}", refused.message);
        assert!(
            refused.message.contains("terminal/release"),
            "{}",
            refused.message
        );
        // On Windows a running command holds its folder.
        let mut finished = 0;
        while finished < MAX_OPEN_TERMINALS {
            if let Late::Event(AgentEvent::CommandFinished { .. }) =
                late.recv_timeout(Duration::from_secs(10)).unwrap()
            {
                finished += 1;
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_insert_refuses_a_terminal_when_another_create_took_the_last_place() {
        static ON: AtomicBool = AtomicBool::new(true);
        let dir = folder("cap-at-insert");
        let terminals = Terminals::default();
        let (sink, late) = mpsc::channel();
        terminals.set_sink(sink);
        let create = |terminals: &Terminals, cwd: &Path| {
            let request = Request::parse(cwd, &json!({ "command": "echo hi" })).unwrap();
            terminals.create(
                request,
                SandboxMode::DangerFullAccess,
                &WorkspaceRoots::for_cwd(cwd),
                &ON,
            )
        };
        for _ in 0..MAX_OPEN_TERMINALS - 1 {
            create(&terminals, &dir).unwrap();
        }
        // The last place is free when this create checks before its spawn,
        // and taken by another create before it inserts.
        let other_dir = dir.clone();
        *terminals.before_insert.lock().unwrap() = Some(Box::new(move |terminals, _| {
            create(terminals, &other_dir).unwrap();
        }));
        let refused = create(&terminals, &dir).unwrap_err();
        assert!(terminals.before_insert.lock().unwrap().is_none());
        assert_eq!(refused.code, INVALID_REQUEST, "{}", refused.message);
        assert!(
            refused.message.contains("terminal/release"),
            "{}",
            refused.message
        );
        assert_eq!(
            terminals.registry.lock().unwrap().open.len(),
            MAX_OPEN_TERMINALS
        );
        let mut started = 0;
        let mut finished = 0;
        while finished < MAX_OPEN_TERMINALS {
            match late.recv_timeout(Duration::from_secs(10)).unwrap() {
                Late::Event(AgentEvent::CommandStarted { .. }) => started += 1,
                Late::Event(AgentEvent::CommandFinished { .. }) => finished += 1,
                _ => {}
            }
        }
        assert_eq!(
            started, MAX_OPEN_TERMINALS,
            "the refused command got a card"
        );
        remove_folder_of_refused(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn a_refused_create_does_not_wait_for_the_end_of_its_command() {
        static ON: AtomicBool = AtomicBool::new(true);
        let dir = folder("refused-end");
        let terminals = Terminals::default();
        let (hold, held) = mpsc::channel();
        // The session closes after the command started, as with a Stop.
        *terminals.before_insert.lock().unwrap() = Some(Box::new(move |terminals, refused| {
            terminals.kill_all();
            let shell = refused.family.hold_end_of("cmd.exe");
            hold.send((shell, Instant::now())).unwrap();
        }));
        let request =
            Request::parse(&dir, &json!({ "command": "ping -n 31 127.0.0.1 >nul" })).unwrap();
        let refused = refused_while_held(&held, || {
            terminals.create(
                request,
                SandboxMode::DangerFullAccess,
                &WorkspaceRoots::for_cwd(&dir),
                &ON,
            )
        });
        assert_eq!(refused.message, "The session is closing.");
        remove_folder_of_refused(&dir);
    }

    /// Runs `create`, which sends the shell that it holds, and checks that
    /// the refusal does not wait for the end of that shell.
    #[cfg(windows)]
    fn refused_while_held(
        held: &mpsc::Receiver<(HeldProcess, Instant)>,
        create: impl FnOnce() -> Result<Value, FsError> + Send,
    ) -> FsError {
        thread::scope(|scope| {
            let create = scope.spawn(|| (create(), Instant::now()));
            let (shell, since) = held.recv_timeout(Duration::from_secs(60)).unwrap();
            shell.wait_until_ending();
            while !create.is_finished() {
                assert!(
                    since.elapsed() < END_AFTER_KILL * 2,
                    "the refusal waits for the shell"
                );
                thread::sleep(Duration::from_millis(5));
            }
            let (reply, returned) = create.join().unwrap();
            // The shell is still held, so a wait for it took all its time. A
            // wait on Windows can end some milliseconds early.
            let took = returned - since;
            let limit = END_AFTER_KILL - Duration::from_secs(1);
            assert!(took < limit, "the refusal took {took:?}");
            shell.release();
            reply.unwrap_err()
        })
    }

    #[test]
    #[cfg(windows)]
    fn a_failed_attach_does_not_wait_for_the_end_of_the_command() {
        static ON: AtomicBool = AtomicBool::new(true);
        let dir = folder("unattached-end");
        let request =
            Request::parse(&dir, &json!({ "command": "ping -n 3 127.0.0.1 >nul" })).unwrap();
        let (hold, held) = mpsc::channel();
        let refused = refused_while_held(&held, || {
            ProcessFamily::fail_next_attach(move |shell| {
                hold.send((HeldProcess::of(shell), Instant::now())).unwrap();
            });
            Terminals::default().create(
                request,
                SandboxMode::DangerFullAccess,
                &WorkspaceRoots::for_cwd(&dir),
                &ON,
            )
        });
        assert_eq!(
            refused.message,
            "Failed to watch the command: the test refused the attach"
        );
        remove_folder_of_refused(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn a_failed_attach_leaves_no_process() {
        static ON: AtomicBool = AtomicBool::new(true);
        let mut modes = vec![SandboxMode::DangerFullAccess];
        if crate::exec::sandbox_available() {
            modes.push(SandboxMode::WorkspaceWrite);
        }
        for (place, mode) in modes.into_iter().enumerate() {
            let dir = folder("unattached");
            // No other process sleeps for this time.
            let sleep = format!("sleep {}{place}", 100_000 + std::process::id());
            let command = format!("{sleep} & echo > started; wait");
            let request = Request::parse(&dir, &json!({ "command": command })).unwrap();
            let started = dir.join("started");
            let (shell, shells) = mpsc::channel();
            let name = sleep.clone();
            ProcessFamily::fail_next_attach(move |child| {
                let deadline = Instant::now() + Duration::from_secs(10);
                while !started.exists() || !runs(&name) {
                    assert!(Instant::now() < deadline, "the command did not start");
                    thread::sleep(Duration::from_millis(5));
                }
                shell.send(child.id()).unwrap();
            });
            let refused = Terminals::default()
                .create(request, mode, &WorkspaceRoots::for_cwd(&dir), &ON)
                .unwrap_err();
            assert!(
                refused.message.ends_with("the test refused the attach"),
                "{}",
                refused.message
            );
            let shell = shells.try_recv().unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while runs(&sleep) || !is_reaped(shell) {
                assert!(
                    Instant::now() < deadline,
                    "{mode:?}: runs {}, reaped {}",
                    runs(&sleep),
                    is_reaped(shell)
                );
                thread::sleep(Duration::from_millis(5));
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    /// Whether a process has `text` in its command line.
    #[cfg(unix)]
    fn runs(text: &str) -> bool {
        let found = Command::new("pgrep").args(["-f", text]).output().unwrap();
        found.status.success()
    }

    #[cfg(unix)]
    fn is_reaped(child: u32) -> bool {
        // SAFETY: zeros are a valid `siginfo_t`, and it lives for the call.
        let result = unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
            libc::waitid(libc::P_PID, child, &mut info, options)
        };
        result == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD)
    }

    #[test]
    #[cfg(windows)]
    fn the_card_stays_open_until_every_process_of_the_command_ended() {
        static ON: AtomicBool = AtomicBool::new(true);
        let mut command = shell_command("ping -n 31 127.0.0.1 >nul", &[]);
        crate::process::hide_console(&mut command);
        let child = command.stdin(Stdio::null()).spawn().unwrap();
        let (sink, late) = mpsc::channel();
        let id = "t".to_owned();
        let terminal = Arc::new(Terminal {
            family: ProcessFamily::for_agent(&child).unwrap(),
            stream: Arc::new(Stream::new(id.clone(), Some(sink.clone()), 1024)),
        });
        let ping = terminal.family.hold_end_of("ping.exe");
        // The wait outlasts the test, so only the end of ping closes the card.
        let waits = Waits {
            drain: DRAIN_AFTER_EXIT,
            end: Duration::from_secs(60 * 60),
        };
        watch(
            child,
            terminal.clone(),
            id,
            Some(sink),
            Vec::new(),
            &ON,
            waits,
        );
        terminal.release();
        ping.wait_until_ending();
        let early = late.recv_timeout(Duration::from_secs(2));
        assert!(
            matches!(early, Err(mpsc::RecvTimeoutError::Timeout)),
            "{early:?} before the end of ping"
        );
        ping.release();
        card_events(&late);
    }

    #[test]
    fn output_reaches_the_card_while_the_command_still_runs() {
        let dir = folder("periodic");
        #[cfg(unix)]
        let command = "echo started; sleep 30";
        #[cfg(windows)]
        let command = "echo started& ping -n 31 127.0.0.1 >nul";
        let (terminals, late, id) = run(&dir, command);
        let terminal = terminals.get(&json!({ "terminalId": id })).unwrap();
        // Nothing more comes for 30 s, so without the sends while the command
        // runs, "started" would wait in the batch until the exit.
        let text = loop {
            match late
                .recv_timeout(Duration::from_secs(10))
                .expect("no output while the command runs")
            {
                Late::Event(AgentEvent::CommandStarted { .. }) => {}
                Late::Event(AgentEvent::CommandOutput { text, .. }) => break text,
                other => panic!("{other:?} before the output"),
            }
        };
        assert!(text.contains("started"), "{text:?}");
        assert!(terminal.stream.output.lock().unwrap().exit.is_none());
        terminals.release(&json!({ "terminalId": id })).unwrap();
        card_events(&late);
        std::fs::remove_dir_all(dir).unwrap();
    }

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
