use super::{
    adapter::{InteractiveLaunchContext, LaunchContext, ParsedTurn, PermissionFlags, TurnKind},
    cli_binary, AdapterProcess, AdapterState, AgentAdapter, AgentEvent, AgentKind, AgentProbe,
    AgentSessionResult, CanonicalMode, CodexInitState, CodexMessageDisposition, LaunchSpec,
};
use serde_json::{json, Value};
use std::{
    env,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::RwLock,
    time::Instant,
};

pub(super) struct AcpAdapter(RwLock<String>);
pub(super) static ADAPTER: AcpAdapter = AcpAdapter(RwLock::new(String::new()));

pub(crate) fn configure(command: &str) {
    *ADAPTER.0.write().unwrap() = command.to_owned();
}

fn split(command: &str) -> AgentSessionResult<(String, Vec<String>)> {
    let mut words = shell_words::split(command)
        .map_err(|e| format!("Invalid ACP agent command: {e}"))?
        .into_iter();
    let program = words
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("Set the ACP agent command in Settings → AI connections.")?;
    Ok((program, words.collect()))
}

impl AcpAdapter {
    fn command(&self) -> AgentSessionResult<(PathBuf, Vec<String>)> {
        let (name, args) = split(&self.0.read().unwrap())?;
        let mut candidates = Vec::new();
        if Path::new(&name).is_absolute() {
            candidates.push(PathBuf::from(&name));
        } else if Path::new(&name).components().count() == 1 {
            for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .filter(|p| p.is_absolute())
            {
                cli_binary::push_candidates(
                    &mut candidates,
                    &dir,
                    &name,
                    cli_binary::HostOs::current(),
                );
            }
        }
        let program = candidates
            .into_iter()
            .find(|p| cli_binary::is_executable(p))
            .ok_or_else(|| {
                format!("ACP agent program '{name}' was not found or is not executable.")
            })?;
        Ok((program, args))
    }

    fn spawn(&self, cwd: &Path, state: &mut State) -> AgentSessionResult<AdapterProcess> {
        let (program, args) = self.command()?;
        let launch = cli_binary::launch_for(&program);
        // Windows implicitly runs unresolved batch files through cmd.exe.
        if cfg!(windows)
            && launch.program.extension().is_some_and(|ext| {
                ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat")
            })
        {
            return Err("Use the ACP executable directly instead of a batch file.".into());
        }
        let mut command = std::process::Command::new(launch.program);
        command.args(launch.args);
        crate::process::hide_console(&mut command);
        crate::exec::configure_process_group(&mut command);
        crate::host_env::apply_to_command(&mut command);
        let child = command
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start ACP agent {}: {e}", program.display()))?;
        let mut process = AdapterProcess::persistent(child, "ACP agent")?;
        process.track_family()?;
        state.cwd = cwd.to_owned();
        let init = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": {"readTextFile": false, "writeTextFile": false},
                    "terminal": false
                },
                "clientInfo": {"name": "halv", "version": env!("CARGO_PKG_VERSION")}
            }
        });
        if let Err(error) = writeln!(process.stdin.as_mut().unwrap(), "{init}") {
            process.stop();
            return Err(format!("Failed to initialize ACP agent: {error}"));
        }
        Ok(process)
    }
}

pub(super) struct State {
    pub(super) init: CodexInitState,
    cwd: PathBuf,
    session: Option<String>,
    request: u64,
    pending: bool,
    pub(super) failure: Option<String>,
}

/// `cancelled` means the whole prompt turn was cancelled, so a single tool is
/// refused by selecting the agent's one-off reject option. `reject_always`
/// is never picked: it would persist a choice the user never made.
fn decline(params: &Value) -> Value {
    params["options"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|option| option["kind"] == "reject_once")
        .and_then(|option| option.get("optionId"))
        .map_or_else(
            || json!({"outcome": "cancelled"}),
            |id| json!({"outcome": "selected", "optionId": id}),
        )
}

impl State {
    fn parse(&mut self, msg: Value, out: &mut ParsedTurn) -> AgentSessionResult<()> {
        let params = &msg["params"];
        if let Some(method) = msg["method"].as_str() {
            if let Some(id) = msg.get("id") {
                let reply = if method == "session/request_permission" {
                    let title = params["toolCall"]["title"].as_str().unwrap_or("a tool");
                    out.events.push(AgentEvent::TextDelta { text: format!("\n\nThe ACP agent asked for permission to run {title}. Halv does not grant permissions to ACP agents yet, so the request was declined.\n\n") });
                    json!({"jsonrpc":"2.0","id":id,"result":{"outcome":decline(params)}})
                } else {
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})
                };
                out.responses.push(reply.to_string());
            } else if method == "session/update"
                && self.pending
                && self.session.is_some()
                && params["sessionId"].as_str() == self.session.as_deref()
            {
                let update = &params["update"];
                if update["sessionUpdate"] == "agent_message_chunk"
                    && update["content"]["type"] == "text"
                {
                    if let Some(text) = update["content"]["text"].as_str() {
                        out.events.push(AgentEvent::TextDelta {
                            text: text.to_owned(),
                        });
                    }
                }
            }
            return Ok(());
        }
        if !self.pending || msg["id"].as_u64() != Some(self.request) {
            return Ok(());
        }
        self.pending = false;
        if let Some(error) = msg.get("error") {
            return Err(format!(
                "ACP agent error: {}",
                error["message"].as_str().unwrap_or("request failed")
            ));
        }
        let result = &msg["result"];
        match self.request {
            1 => {
                if result["protocolVersion"] != 1 {
                    return Err(format!(
                        "Unsupported ACP protocol version {}. Halv supports version 1.",
                        result["protocolVersion"]
                    ));
                }
                self.request = 2;
                self.pending = true;
                let new_session = json!({
                    "jsonrpc": "2.0", "id": 2, "method": "session/new",
                    "params": {"cwd": self.cwd, "mcpServers": []}
                });
                out.responses.push(new_session.to_string());
            }
            2 => {
                let id = result["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or("ACP agent did not return a session ID.")?;
                self.session = Some(id.to_owned());
                out.events.push(AgentEvent::SessionInit {
                    cli_session_id: id.to_owned(),
                    model: "acp".into(),
                });
            }
            _ if result["stopReason"].is_string() => out.events.push(AgentEvent::TurnCompleted {
                usage: Default::default(),
            }),
            _ => return Err("ACP prompt response is missing stopReason.".into()),
        }
        Ok(())
    }
}

impl AgentAdapter for AcpAdapter {
    fn kind(&self) -> AgentKind {
        AgentKind::Acp
    }
    fn probe(&self) -> AgentProbe {
        let command = self.command();
        AgentProbe {
            found: command.is_ok(),
            binary: command.as_ref().ok().map(|(p, _)| p.display().to_string()),
            version: None,
            error: command.err(),
        }
    }
    fn binary(&self) -> Option<PathBuf> {
        self.command().ok().map(|(p, _)| p)
    }
    fn permission_flags(&self, _: CanonicalMode) -> AgentSessionResult<PermissionFlags> {
        Ok(PermissionFlags::empty())
    }
    fn login_launch_spec(&self) -> AgentSessionResult<LaunchSpec> {
        Err("ACP agents sign in on their own.".into())
    }
    fn interactive_launch_spec(
        &self,
        _: &InteractiveLaunchContext<'_>,
    ) -> AgentSessionResult<LaunchSpec> {
        Err("ACP agents do not have a terminal UI.".into())
    }
    fn supports_nested_codex_home(&self, _: bool) -> bool {
        false
    }
    fn accepts_initial_prompt(&self) -> bool {
        false
    }
    fn start(
        &self,
        ctx: &LaunchContext<'_>,
        state: &mut AdapterState,
    ) -> AgentSessionResult<AdapterProcess> {
        let AdapterState::Acp(state) = state else {
            return Err("Invalid ACP state".into());
        };
        self.spawn(ctx.cwd, state)
    }
    fn new_state(&self, _: bool, _: CanonicalMode, started: Instant, _: bool) -> AdapterState {
        AdapterState::Acp(State {
            init: CodexInitState::new(started),
            cwd: PathBuf::new(),
            session: None,
            request: 1,
            pending: true,
            failure: None,
        })
    }
    fn parse_line(&self, state: &mut AdapterState, line: &str) -> ParsedTurn {
        let mut out = ParsedTurn::default();
        if let (AdapterState::Acp(state), Ok(msg)) = (state, serde_json::from_str::<Value>(line)) {
            if msg["jsonrpc"] == "2.0" {
                if let Err(message) = state.parse(msg, &mut out) {
                    if state.session.is_none() {
                        state.failure = Some(message.clone());
                        state.init.mark_failed();
                    }
                    out.events.push(AgentEvent::ProtocolError { message });
                }
            }
        }
        out
    }
    fn encode_user_message(
        &self,
        state: &mut AdapterState,
        text: &str,
        turn: TurnKind<'_>,
    ) -> AgentSessionResult<Option<String>> {
        let AdapterState::Acp(state) = state else {
            return Err("Invalid ACP state".into());
        };
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if matches!(turn, TurnKind::Start { .. })
            && matches!(
                state.init.queue_message(text)?,
                CodexMessageDisposition::Queued
            )
        {
            return Ok(None);
        }
        if state.pending || matches!(turn, TurnKind::Steer { .. }) {
            return Err("An ACP prompt is already running.".into());
        }
        let id = state
            .session
            .as_deref()
            .ok_or("ACP agent has not initialized.")?;
        state.request += 1;
        state.pending = true;
        let prompt = json!({
            "jsonrpc": "2.0", "id": state.request, "method": "session/prompt",
            "params": {"sessionId": id, "prompt": [{"type": "text", "text": text}]}
        });
        Ok(Some(prompt.to_string()))
    }
    fn encode_interrupt(
        &self,
        state: &mut AdapterState,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Option<String> {
        let AdapterState::Acp(state) = state else {
            return None;
        };
        let id = state.session.as_ref()?;
        state.pending.then(|| {
            json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}}).to_string()
        })
    }
}

pub(super) fn exit_event(
    state: &mut AdapterState,
    code: Option<i32>,
    tail: &str,
) -> Option<AgentEvent> {
    let AdapterState::Acp(state) = state else {
        return None;
    };
    if state.failure.is_some() {
        return None;
    }
    let status = code
        .map(|c| format!(" with status {c}"))
        .unwrap_or_default();
    let message = format!("ACP agent exited{status}.\n{}", tail.trim())
        .trim()
        .to_owned();
    state.failure = Some(message.clone());
    (state.pending || code != Some(0)).then_some(AgentEvent::ProtocolError { message })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        sync::{mpsc, Arc, Mutex},
        thread,
        time::Duration,
    };

    fn initial() -> AdapterState {
        ADAPTER.new_state(false, CanonicalMode::Ask, Instant::now(), true)
    }

    #[test]
    fn command_words_and_probe() {
        assert_eq!(
            split(r#""/a path/run" one\ two 'three four' "" '$HOME' ;"#).unwrap(),
            (
                "/a path/run".into(),
                vec![
                    "one two".into(),
                    "three four".into(),
                    "".into(),
                    "$HOME".into(),
                    ";".into()
                ]
            )
        );
        for input in ["", "   ", "'' foo", "bad 'quote"] {
            assert!(split(input).is_err())
        }
        assert!(!AcpAdapter(RwLock::default()).probe().found);
        let adapter = AcpAdapter(RwLock::new("python3 -V".into()));
        assert!(adapter.probe().found);
        let binary = adapter.binary().unwrap();
        let absolute = AcpAdapter(RwLock::new(
            shell_words::quote(binary.to_str().unwrap()).into_owned(),
        ));
        assert_eq!(absolute.binary().as_ref(), Some(&binary));
    }

    #[test]
    fn rejects_wrong_versions_and_correlates_errors() {
        let mut state = initial();
        assert_eq!(
            ADAPTER.parse_line(&mut state, "log output"),
            ParsedTurn::default()
        );
        assert_eq!(
            ADAPTER.parse_line(
                &mut state,
                r#"{"jsonrpc":"2.0","id":2,"error":{"message":"late"}}"#
            ),
            ParsedTurn::default()
        );
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":9}}"#,
        );
        assert!(
            matches!(&out.events[..],[AgentEvent::ProtocolError{message}] if message.contains("version 9"))
        );
        assert!(ADAPTER
            .encode_user_message(
                &mut state,
                "hello",
                TurnKind::Start {
                    cli_session_id: None
                }
            )
            .is_err());
    }

    #[test]
    fn cancel_only_an_active_prompt_and_ignore_unrelated_updates() {
        let mut state = initial();
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc"}}"#,
        );
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        assert!(ADAPTER.encode_interrupt(&mut state, None, None).is_none());
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        let prompt = ADAPTER
            .encode_user_message(&mut state, "a\nb", start)
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&prompt).unwrap(),
            json!({"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"abc","prompt":[{"type":"text","text":"a\nb"}]}})
        );
        for (id, kind) in [
            ("abc", "tool_call"),
            ("abc", "agent_thought_chunk"),
            ("other", "agent_message_chunk"),
        ] {
            let update = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":id,"update":{"sessionUpdate":kind,"content":{"type":"text","text":"ignored"}}}});
            assert_eq!(
                ADAPTER.parse_line(&mut state, &update.to_string()),
                ParsedTurn::default()
            );
        }
        let cancel = ADAPTER.encode_interrupt(&mut state, None, None).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&cancel).unwrap(),
            json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"abc"}})
        );
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"error":{"code":-1,"message":"no quota"}}"#,
        );
        assert!(
            matches!(&out.events[..],[AgentEvent::ProtocolError{message}] if message.contains("no quota"))
        );
        assert!(ADAPTER.encode_interrupt(&mut state, None, None).is_none());
    }

    fn permission_reply(state: &mut AdapterState, options: Value) -> Value {
        let request = json!({"jsonrpc":"2.0","id":"p","method":"session/request_permission","params":{"sessionId":"abc","toolCall":{"toolCallId":"t"},"options":options}});
        let out = ADAPTER.parse_line(state, &request.to_string());
        assert!(
            matches!(&out.events[..], [AgentEvent::TextDelta { text }] if text.contains("declined"))
        );
        let [reply] = &out.responses[..] else {
            panic!("{out:?}")
        };
        let reply = serde_json::from_str::<Value>(reply).unwrap();
        assert_eq!(reply["id"], "p");
        reply["result"]["outcome"].clone()
    }

    #[test]
    fn permission_requests_select_the_reject_once_option() {
        let mut state = initial();
        assert_eq!(
            permission_reply(
                &mut state,
                json!([
                    {"optionId":"yes","name":"Allow","kind":"allow_once"},
                    {"optionId":"never","name":"Always reject","kind":"reject_always"},
                    {"optionId":"no","name":"Reject","kind":"reject_once"}
                ])
            ),
            json!({"outcome":"selected","optionId":"no"})
        );
        for options in [
            json!([{"optionId":"never","name":"Always reject","kind":"reject_always"}]),
            json!([{"optionId":"yes","name":"Allow","kind":"allow_once"}]),
            json!([]),
            Value::Null,
        ] {
            assert_eq!(
                permission_reply(&mut state, options),
                json!({"outcome":"cancelled"})
            );
        }
    }

    #[test]
    fn message_chunks_only_stream_while_a_prompt_is_pending() {
        let mut state = initial();
        let chunk = json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"abc","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"late"}}}}).to_string();
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
        );
        ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"abc"}}"#,
        );
        assert!(state.begin_init_flush());
        assert_eq!(state.next_queued_message(), None);
        assert_eq!(
            ADAPTER.parse_line(&mut state, &chunk),
            ParsedTurn::default()
        );
        let start = TurnKind::Start {
            cli_session_id: Some("abc"),
        };
        ADAPTER
            .encode_user_message(&mut state, "hi", start)
            .unwrap()
            .unwrap();
        assert!(matches!(
            &ADAPTER.parse_line(&mut state, &chunk).events[..],
            [AgentEvent::TextDelta { text }] if text == "late"
        ));
        let out = ADAPTER.parse_line(
            &mut state,
            r#"{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}"#,
        );
        assert!(matches!(
            &out.events[..],
            [AgentEvent::TurnCompleted { .. }]
        ));
        assert_eq!(
            ADAPTER.parse_line(&mut state, &chunk),
            ParsedTurn::default()
        );
    }

    #[cfg(unix)]
    const SCRIPT: &str = r#"
import json, os, signal, sys
signal.alarm(5)
def read():
    return json.loads(input())
def send(**msg):
    print(json.dumps(dict(jsonrpc='2.0', **msg)), flush=True)
print('starting up', flush=True)
assert read() == dict(jsonrpc='2.0',id=1,method='initialize',params=dict(
    protocolVersion=1,clientInfo=dict(name='halv',version=sys.argv[1]),
    clientCapabilities=dict(fs=dict(readTextFile=False,writeTextFile=False),terminal=False)))
send(id=1,result=dict(protocolVersion=1,agentCapabilities={}))
assert read() == dict(jsonrpc='2.0',id=2,method='session/new',params=dict(cwd=os.getcwd(),mcpServers=[]))
send(id=2,result=dict(sessionId='s'))
assert read() == dict(jsonrpc='2.0',id=3,method='session/prompt',params=dict(sessionId='s',prompt=[dict(type='text',text='hello')]))
if sys.argv[2]=='child':
    import subprocess
    child = subprocess.Popen(['sleep', '6'], stderr=subprocess.DEVNULL)
    print(child.pid, flush=True)
    signal.pause()
if sys.argv[2]=='exit':
    print('x'*12000, file=sys.stderr)
    print('lost connection', file=sys.stderr)
    sys.exit(7)
send(id=3,method='session/request_permission',params=dict(sessionId='s',toolCall=dict(title='Run tests',toolCallId='t'),options=[dict(optionId='yes',name='Allow',kind='allow_once'),dict(optionId='never',name='Always reject',kind='reject_always'),dict(optionId='no',name='Reject',kind='reject_once')]))
assert read() == dict(jsonrpc='2.0',id=3,result=dict(outcome=dict(outcome='selected',optionId='no')))
send(id='fs',method='fs/read_text_file',params={})
assert read() == dict(jsonrpc='2.0',id='fs',error=dict(code=-32601,message='Method not found'))
for text in ['Hello', ' there']:
    send(method='session/update',params=dict(sessionId='s',update=dict(sessionUpdate='agent_message_chunk',content=dict(type='text',text=text))))
send(id=3,result=dict(stopReason='end_turn'))
"#;

    #[cfg(unix)]
    fn drive(mode: &'static str) -> Vec<AgentEvent> {
        drive_process(mode).1
    }

    #[cfg(unix)]
    fn drive_process(mode: &'static str) -> (u32, Vec<AgentEvent>) {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let command = format!(
                "python3 -c {} {} {mode}",
                shell_words::quote(SCRIPT),
                env!("CARGO_PKG_VERSION")
            );
            let adapter = AcpAdapter(RwLock::new(command));
            let mut state = initial();
            let AdapterState::Acp(inner) = &mut state else {
                unreachable!()
            };
            let mut process = adapter.spawn(&env::current_dir().unwrap(), inner).unwrap();
            let tail = Arc::new(Mutex::new(super::super::StderrTail::new(512)));
            let stderr =
                super::super::spawn_stderr_reader(tail.clone(), process.stderr.take().unwrap());
            let writer = super::super::ProtocolWriter::spawn(process.stdin.take().unwrap());
            assert!(adapter
                .encode_user_message(
                    &mut state,
                    "hello",
                    TurnKind::Start {
                        cli_session_id: None
                    }
                )
                .unwrap()
                .is_none());
            let mut events = vec![];
            for line in BufReader::new(process.stdout.take().unwrap()).lines() {
                let line = line.unwrap();
                if let Ok(pid) = line.parse::<i32>() {
                    assert_eq!(mode, "child");
                    assert!(pid > 1);
                    assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
                    let session = super::super::tests::gui_session_for_stop_tests(
                        AgentKind::Acp,
                        super::super::SessionLane::Custom { env: Vec::new() },
                        None,
                    );
                    *session.process.lock().unwrap() = process.child.take();
                    *session.writer.lock().unwrap() = Some(writer);
                    let mut snapshot = session.snapshot();
                    snapshot.model = Some("acp".into());
                    snapshot.ponytail_mode = Some(crate::ponytail::PonytailMode::Off);
                    let reusable = || {
                        super::super::ConversationLaunch::default().reuses(
                            session.conversation_facts(
                                &snapshot,
                                AgentKind::Acp,
                                &session.lane,
                                &session.permission_mode,
                                crate::ponytail::PonytailMode::Off,
                                "acp",
                            ),
                        )
                    };
                    assert!(reusable());
                    assert!(session.request_kill().unwrap());
                    assert!(!reusable());
                    super::super::stop_managed_child(&session);
                    stderr.join().unwrap();
                    for target in [process.pid as i32, pid] {
                        let deadline = Instant::now() + Duration::from_secs(2);
                        while unsafe { libc::kill(target, 0) } == 0 {
                            assert!(Instant::now() < deadline, "process {target} survived stop");
                            thread::sleep(Duration::from_millis(10));
                        }
                    }
                    tx.send((process.pid, events)).unwrap();
                    return;
                }
                let out = adapter.parse_line(&mut state, &line);
                for event in out.events {
                    if let AgentEvent::SessionInit { cli_session_id, .. } = &event {
                        assert!(state.begin_init_flush());
                        while let Some(text) = state.next_queued_message() {
                            let line = adapter
                                .encode_user_message(
                                    &mut state,
                                    &text,
                                    TurnKind::Queued { cli_session_id },
                                )
                                .unwrap()
                                .unwrap();
                            writer.enqueue_line(&line).unwrap();
                        }
                    }
                    events.push(event);
                }
                for reply in out.responses {
                    writer.enqueue_line(&reply).unwrap();
                }
            }
            let status = process.child.take().unwrap().wait().unwrap();
            stderr.join().unwrap();
            events.extend(exit_event(
                &mut state,
                status.code(),
                &tail.lock().unwrap().snapshot(),
            ));
            tx.send((process.pid, events)).unwrap();
        });
        rx.recv_timeout(Duration::from_secs(8))
            .expect("ACP fixture timed out")
    }

    #[test]
    #[cfg(unix)]
    fn stop_kills_acp_agent_and_child_then_send_starts_fresh() {
        let (first, _) = drive_process("child");
        let (second, events) = drive_process("ok");
        assert_ne!(first, second);
        assert!(matches!(
            events.last(),
            Some(AgentEvent::TurnCompleted { .. })
        ));
    }

    #[test]
    #[cfg(unix)]
    fn stdio_handshake_requests_and_streamed_answer() {
        let events = drive("ok");
        assert!(
            matches!(&events[..],[
            AgentEvent::SessionInit{cli_session_id,..},
            AgentEvent::TextDelta{text:declined},
            AgentEvent::TextDelta{text:first},
            AgentEvent::TextDelta{text:second},
            AgentEvent::TurnCompleted{..}
        ] if cli_session_id=="s" && declined.contains("Run tests") && declined.contains("declined") && first=="Hello" && second==" there"),
            "{events:?}"
        );
    }

    #[test]
    #[cfg(unix)]
    fn mid_prompt_exit_reports_bounded_stderr() {
        let events = drive("exit");
        assert!(
            matches!(&events[..],[AgentEvent::SessionInit{..}, AgentEvent::ProtocolError{message}] if message.contains("status 7") && message.ends_with("lost connection") && message.len()<560),
            "{events:?}"
        );
    }

    #[test]
    fn spawn_failure_is_actionable() {
        let adapter = AcpAdapter(RwLock::new("python3".into()));
        let AdapterState::Acp(mut state) = initial() else {
            unreachable!()
        };
        let result = adapter.spawn(Path::new("/nonexistent-acp-worktree"), &mut state);
        assert!(matches!(result,Err(message) if message.contains("Failed to start ACP agent")));
    }
}
