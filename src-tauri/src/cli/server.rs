use super::{Pane, Panes, Report, Status, VERSION};
use crate::{
    agent_status::{self, AgentStatus},
    app_data, remote,
    terminal::TerminalManager,
};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::json;
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            fs::{FileTypeExt, MetadataExt, PermissionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const TIMEOUT: Duration = Duration::from_secs(2);
fn path(dir: &Path) -> PathBuf {
    dir.join(if cfg!(debug_assertions) {
        "cli-dev.sock"
    } else {
        "cli.sock"
    })
}

pub(super) fn request<T: DeserializeOwned>(dir: &Path, method: &str) -> io::Result<T> {
    let mut stream = UnixStream::connect(path(dir))?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    writeln!(stream, "{}", json!({"schema":1,"method":method}))?;
    let mut line = String::new();
    BufReader::new(stream)
        .take(16 * 1024 * 1024)
        .read_line(&mut line)?;
    let doc: serde_json::Value = serde_json::from_str(&line)?;
    if doc["schema"] != 1 {
        return Err(io::Error::other("Unsupported Halv socket schema"));
    }
    if let Some(message) = doc["error"]["message"].as_str() {
        return Err(io::Error::other(message.to_owned()));
    }
    Ok(serde_json::from_value(doc)?)
}

trait SnapshotSource: Send + Sync + 'static {
    fn panes(&self) -> Vec<Pane>;
    fn app_version(&self) -> String;
}
fn status(state: Option<AgentStatus>) -> Status {
    match state {
        Some(AgentStatus::NeedsApproval | AgentStatus::NeedsInput) => Status::Waiting,
        Some(AgentStatus::Working) => Status::Running,
        _ => Status::Idle,
    }
}
impl SnapshotSource for AppHandle {
    fn app_version(&self) -> String {
        VERSION.into()
    }
    fn panes(&self) -> Vec<Pane> {
        let entries = agent_status::snapshot(self);
        self.state::<TerminalManager>()
            .list()
            .into_iter()
            .filter(|s| s.status == "running")
            .map(|s| {
                let pane = remote::pane_from_session(&s, None, None);
                let state = entries
                    .iter()
                    .find(|e| e.session_id == s.id)
                    .map(|e| e.status);
                Pane {
                    id: pane.session,
                    title: pane.title,
                    cwd: pane.cwd,
                    agent: s.agent_kind,
                    status: status(state),
                }
            })
            .collect()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    schema: u8,
    method: String,
}
fn read_request(stream: &UnixStream) -> Option<Request> {
    let deadline = Instant::now() + TIMEOUT;
    let mut data = Vec::new();
    let mut reader = BufReader::with_capacity(4096, stream);
    while data.len() < 4096 {
        stream
            .set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?))
            .ok()?;
        let bytes = reader.fill_buf().ok()?;
        if bytes.is_empty() {
            return None;
        }
        if let Some(end) = bytes.iter().position(|b| *b == b'\n') {
            if data.len() + end >= 4096 {
                return None;
            }
            data.extend_from_slice(&bytes[..end]);
            return serde_json::from_slice(&data).ok();
        }
        data.extend_from_slice(bytes);
        let n = bytes.len();
        reader.consume(n);
    }
    None
}
fn serve(
    mut stream: UnixStream,
    source: &dyn SnapshotSource,
    stopped: &AtomicBool,
) -> io::Result<()> {
    // macOS hands out accepted sockets with the listener's O_NONBLOCK, which
    // would turn a request that is still in flight into WouldBlock.
    stream.set_nonblocking(false)?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    let req = read_request(&stream);
    if stopped.load(Ordering::Acquire) {
        return Ok(());
    }
    let response = match req
        .filter(|r| r.schema == 1)
        .as_ref()
        .map(|r| r.method.as_str())
    {
        Some("panes") => serde_json::to_value(Panes {
            schema: 1,
            panes: source.panes(),
        })?,
        Some("status") => {
            serde_json::to_value(Report::new(Some(source.app_version()), &source.panes()))?
        }
        Some(_) => json!({"schema":1,"error":{"code":"unknownMethod","message":"Unknown method."}}),
        None => {
            json!({"schema":1,"error":{"code":"badRequest","message":"Expected a schema 1 JSON line within 4 KiB."}})
        }
    };
    writeln!(stream, "{response}")
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn same_user(stream: &UnixStream) -> bool {
    unsafe {
        let mut cred: libc::ucred = std::mem::zeroed();
        let mut size = std::mem::size_of_val(&cred) as libc::socklen_t;
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut size,
        ) == 0
            && cred.uid == libc::geteuid()
    }
}
#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn same_user(stream: &UnixStream) -> bool {
    let (mut uid, mut gid) = (0, 0);
    unsafe {
        libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::geteuid()
    }
}

struct SocketFile {
    path: PathBuf,
    inode: u64,
}
impl Drop for SocketFile {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path)
            .is_ok_and(|m| m.file_type().is_socket() && m.ino() == self.inode)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
struct Server {
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Server {
    fn start(dir: &Path, source: Arc<dyn SnapshotSource>) -> io::Result<Self> {
        let path = path(dir);
        match fs::symlink_metadata(&path) {
            Ok(meta) => {
                if !meta.file_type().is_socket() {
                    return Err(io::Error::other(format!(
                        "Refusing to replace {}",
                        path.display()
                    )));
                }
                match UnixStream::connect(&path) {
                    Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
                        fs::remove_file(&path)?
                    }
                    Err(e) => return Err(e),
                    Ok(_) => {
                        return Err(io::Error::new(
                            io::ErrorKind::AddrInUse,
                            "Halv socket is already active",
                        ))
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        let listener = UnixListener::bind(&path)?;
        let file = SocketFile {
            inode: fs::symlink_metadata(&path)?.ino(),
            path,
        };
        fs::set_permissions(&file.path, fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let worker = thread::Builder::new()
            .name("halv-cli".into())
            .spawn(move || {
                let _socket = file;
                let slots = Arc::new(());
                while !stopped.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            if Arc::strong_count(&slots) > 8 || !same_user(&stream) {
                                continue;
                            }
                            let slot = slots.clone();
                            let source = source.clone();
                            let stopped = stopped.clone();
                            let _ = thread::Builder::new().spawn(move || {
                                let _slot = slot;
                                let _ = serve(stream, source.as_ref(), &stopped);
                            });
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            thread::park_timeout(Duration::from_millis(40))
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => {
                            eprintln!("Halv CLI accept failed: {e}");
                            break;
                        }
                    }
                }
            })?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            worker.thread().unpark();
            let _ = worker.join();
        }
    }
}
#[derive(Default)]
pub(crate) struct ServerState(Mutex<Option<Server>>);
impl ServerState {
    pub(crate) fn stop(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
    pub(super) fn set_enabled(&self, app: &AppHandle, enabled: bool) -> Result<(), String> {
        if !enabled {
            self.stop();
            return Ok(());
        }
        let mut server = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if server.is_none() {
            *server = Some(
                Server::start(
                    &app_data::resolved_app_data_dir(app)?,
                    Arc::new(app.clone()),
                )
                .map_err(|e| {
                    eprintln!("Halv CLI failed to start: {e}");
                    e.to_string()
                })?,
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::tests::{invoke, Temp};
    struct Fake;
    impl SnapshotSource for Fake {
        fn app_version(&self) -> String {
            "9.0".into()
        }
        fn panes(&self) -> Vec<Pane> {
            [Status::Idle, Status::Running, Status::Waiting]
                .into_iter()
                .enumerate()
                .map(|(i, status)| Pane {
                    id: i.to_string(),
                    title: "Shell".into(),
                    agent: None,
                    cwd: Some("/".into()),
                    status,
                })
                .collect()
        }
    }

    #[test]
    fn states_and_counts() {
        use AgentStatus::*;
        for state in [NeedsApproval, NeedsInput] {
            assert_eq!(status(Some(state)), Status::Waiting)
        }
        assert_eq!(status(Some(Working)), Status::Running);
        for state in [Done, Idle, Exited, Failed, Interrupted] {
            assert_eq!(status(Some(state)), Status::Idle)
        }
        assert_eq!(status(None), Status::Idle);
        let counts = Report::new(None, &Fake.panes()).panes;
        assert_eq!((counts.idle, counts.running, counts.waiting), (1, 1, 1));
    }

    #[test]
    fn socket_roundtrip() {
        let dir = Temp::new();
        let socket = path(&dir.0);
        let state = ServerState(Mutex::new(Some(
            Server::start(&dir.0, Arc::new(Fake)).unwrap(),
        )));
        assert_eq!(fs::metadata(&socket).unwrap().mode() & 0o777, 0o600);
        let (code, out, err) = invoke(&dir.0, &["panes", "--json"]);
        assert_eq!((code, err), (0, String::new()));
        let doc: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(
            doc["panes"][0],
            json!({"id":"0","title":"Shell","agent":null,"cwd":"/","status":"idle"})
        );
        assert!(invoke(&dir.0, &["panes"]).1.contains("waiting"));
        let (code, out, _) = invoke(&dir.0, &["status", "--json"]);
        assert_eq!(code, 0);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&out).unwrap(),
            json!({"schema":1,"cliVersion":VERSION,"appVersion":"9.0","running":true,"panes":{"idle":1,"running":1,"waiting":1}})
        );
        for (input, expected) in [
            (
                "{\"schema\":1,\"method\":\"write\"}".into(),
                "unknownMethod",
            ),
            ("garbage".into(), "badRequest"),
            ("x".repeat(4097), "badRequest"),
        ] {
            let mut stream = UnixStream::connect(&socket).unwrap();
            stream.set_read_timeout(Some(TIMEOUT)).unwrap();
            writeln!(stream, "{input}").unwrap();
            let mut line = String::new();
            BufReader::new(stream).read_line(&mut line).unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&line).unwrap()["error"]["code"],
                expected
            );
        }
        state.stop();
        assert!(!socket.exists());
    }

    #[test]
    fn waits_for_late_request() {
        let dir = Temp::new();
        let _server = Server::start(&dir.0, Arc::new(Fake)).unwrap();
        let mut stream = UnixStream::connect(path(&dir.0)).unwrap();
        stream.set_read_timeout(Some(TIMEOUT)).unwrap();
        thread::sleep(Duration::from_millis(100));
        stream.write_all(b"{\"schema\":1,").unwrap();
        thread::sleep(Duration::from_millis(100));
        stream.write_all(b"\"method\":\"panes\"}\n").unwrap();
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).unwrap();
        let doc: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(doc["panes"].as_array().map(Vec::len), Some(3), "{line}");
    }

    #[test]
    fn refuses_regular_file() {
        let dir = Temp::new();
        let socket = path(&dir.0);
        fs::write(&socket, "foreign").unwrap();
        assert!(Server::start(&dir.0, Arc::new(Fake)).is_err());
        assert_eq!(fs::read_to_string(socket).unwrap(), "foreign");
    }
}
