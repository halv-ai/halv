use super::*;
use crate::terminal::cursor_request::answer_cursor_request;

/// Gives one byte per read, as a slow terminal can.
struct ByteByByte<'a>(&'a [u8]);

impl Read for ByteByByte<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let length = buffer.len().min(1);
        self.0.read(&mut buffer[..length])
    }
}

/// Returns what the pane shows and what the terminal program receives.
fn read_all(output: &[u8], after_prelude: Option<u16>) -> (String, Vec<String>) {
    let mut answers = Vec::new();
    let mut reader = ByteByByte(output);
    let mut shown = answer_cursor_request(&mut reader, after_prelude, |answer| {
        answers.push(answer.to_string());
    });
    reader.read_to_end(&mut shown).unwrap();
    (String::from_utf8(shown).unwrap(), answers)
}

#[test]
fn answers_the_first_cursor_request_once_and_hides_it() {
    assert_eq!(
        read_all(b"\x1b[6n\x1b[?25hready", None),
        ("\x1b[?25hready".into(), vec!["\x1b[1;1R".into()])
    );
}

#[test]
fn leaves_a_later_cursor_request_to_the_pane() {
    assert_eq!(
        read_all(b"\x1b[6nready\x1b[6n", None),
        ("ready\x1b[6n".into(), vec!["\x1b[1;1R".into()])
    );
    assert_eq!(
        read_all(b"ready\x1b[6n", None),
        ("ready\x1b[6n".into(), Vec::new())
    );
}

#[test]
fn keeps_output_that_only_starts_like_a_cursor_request() {
    for output in ["", "\x1b", "\x1b[6", "\x1b[6mready", "\x1b[?25h", "ready"] {
        assert_eq!(
            read_all(output.as_bytes(), Some(24)),
            (output.into(), Vec::new())
        );
    }
}

#[test]
fn starts_below_the_marker_of_an_earlier_transcript() {
    assert_eq!(
        read_all(b"\x1b[6nready", Some(4)),
        ("\r\n\r\n\x1b[2;1Hready".into(), vec!["\x1b[2;1R".into()])
    );
}

#[cfg(windows)]
#[test]
fn a_program_starts_with_no_pane_and_a_later_pane_gets_no_request() {
    let folder = std::env::temp_dir();
    let manager = TerminalManager::default();
    let session = TerminalSession {
        cwd: folder.to_string_lossy().into_owned(),
        ..test_terminal_record("no-pane", None, "running", None)
    };
    spawn_in_process_terminal(
        &manager,
        session,
        folder,
        ResolvedCommand {
            program: terminal_shell(),
            // The caret keeps the command line itself, which can be in the
            // window title, from matching.
            args: ["/D", "/K", "echo", "HALV_^STARTED"]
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
    let terminal = manager.get("no-pane").expect("the shell should be listed");

    let deadline = Instant::now() + Duration::from_secs(20);
    while !terminal.attach().scrollback.contains("HALV_STARTED") {
        assert!(
            Instant::now() < deadline,
            "the shell did not start: {:?}",
            terminal.attach().scrollback
        );
        thread::sleep(Duration::from_millis(25));
    }

    let attached = terminal.attach();
    assert_eq!(attached.session.status, "running");
    assert!(!attached.scrollback.contains("\x1b[6n"));

    write_in_process_input(&terminal, "exit\r").expect("the shell should take input");
    let deadline = Instant::now() + Duration::from_secs(20);
    while terminal.snapshot().status == "running" {
        assert!(Instant::now() < deadline, "the shell did not exit");
        thread::sleep(Duration::from_millis(25));
    }
}
