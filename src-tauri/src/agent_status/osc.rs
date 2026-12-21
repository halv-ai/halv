//! Terminal titles and Codex terminal notifications.
//!
//! Halv starts interactive Codex with `tui.notification_method="osc9"`. Codex
//! then writes `ESC ] 9 ; <text> BEL` when it asks for an approval, asks a
//! question, or shows a plan prompt. Each agent also sets the terminal title
//! with `ESC ] 0 ; <text> BEL` or `ESC ] 2 ; <text> BEL`. The scanner finds
//! these sequences in the live PTY output. `ESC \` can end a sequence in
//! place of BEL. The scanner keeps its state across chunk borders, because a
//! sequence can arrive in two reads.
//!
//! Antigravity (agy) reports its state with the OSC 7501 program status
//! protocol: `ESC ] 7501 ; state=working:app=antigravity BEL`, with `kind`
//! for a blocked state and a base64 `msg`. Halv starts agy with
//! `AGY_CLI_OSC7501=on`, because xterm.js does not answer the `ESC ] 7501 ; ?`
//! probe that turns the reports on.

use super::machine::{BlockKind, ProgramState, ProgramStatus, TerminalNotice};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use halv_supervisor::agent_hook::{preview, PREVIEW_CHARS};

const ESC: char = '\u{1b}';
const BEL: char = '\u{7}';
/// The C1 string terminator.
const ST: char = '\u{9c}';
/// A longer OSC body is not a notification or an agent title. The scanner
/// drops it, so the body buffer of a pane never grows past this size.
const MAX_OSC_BYTES: usize = 4 * 1024;

/// One complete OSC sequence that agent status reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OscEvent {
    /// The text of an OSC 9 notification.
    Notification(String),
    /// The text of an OSC 0 or OSC 2 title.
    Title(String),
    /// An OSC 7501 report about the root record of the program.
    ProgramStatus(ProgramStatus),
}

/// The protocol caps the text of `msg` at 2048 bytes (2732 base64 bytes).
/// The OSC body cap already bounds the base64 text that gets decoded.
const MAX_MESSAGE_BYTES: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Ground,
    Escape,
    Osc,
    /// An ESC inside an OSC body. `\` ends the body.
    OscEscape,
}

#[derive(Debug)]
pub(crate) struct OscScanner {
    state: State,
    body: String,
    overflow: bool,
}

impl Default for OscScanner {
    fn default() -> Self {
        Self {
            state: State::Ground,
            body: String::new(),
            overflow: false,
        }
    }
}

impl OscScanner {
    /// Returns each complete notification and title in `data`, in order.
    pub(crate) fn feed(&mut self, data: &str) -> Vec<OscEvent> {
        let mut found = Vec::new();
        if self.state == State::Ground && !data.contains(ESC) {
            return found;
        }
        for character in data.chars() {
            match self.state {
                State::Ground => {
                    if character == ESC {
                        self.state = State::Escape;
                    }
                }
                State::Escape => self.begin(character),
                State::Osc => match character {
                    BEL | ST => self.finish(&mut found),
                    ESC => self.state = State::OscEscape,
                    _ => self.push(character),
                },
                State::OscEscape => {
                    if character == '\\' {
                        self.finish(&mut found);
                    } else {
                        // A new escape sequence cuts the body short.
                        self.begin(character);
                    }
                }
            }
        }
        found
    }

    /// Handles the character after an ESC.
    fn begin(&mut self, character: char) {
        self.state = match character {
            ']' => {
                self.body.clear();
                self.overflow = false;
                State::Osc
            }
            ESC => State::Escape,
            _ => State::Ground,
        };
    }

    fn push(&mut self, character: char) {
        if self.body.len() + character.len_utf8() > MAX_OSC_BYTES {
            self.overflow = true;
        } else if !self.overflow {
            self.body.push(character);
        }
    }

    fn finish(&mut self, found: &mut Vec<OscEvent>) {
        self.state = State::Ground;
        let body = std::mem::take(&mut self.body);
        if self.overflow {
            return;
        }
        // `9;4;` is the progress bar form of OSC 9, not a notification.
        if let Some(text) = body.strip_prefix("9;") {
            if !text.starts_with("4;") {
                found.push(OscEvent::Notification(text.to_string()));
            }
        } else if let Some(text) = body.strip_prefix("0;").or_else(|| body.strip_prefix("2;")) {
            found.push(OscEvent::Title(text.to_string()));
        } else if let Some(text) = body.strip_prefix("7501;") {
            if let Some(status) = parse_program_status(text) {
                found.push(OscEvent::ProgramStatus(status));
            }
        }
    }
}

/// Reads the body of an OSC 7501 report after `7501;`. The probe and its
/// answer start with `?` and give `None`, as do a report with an unknown or
/// missing state, a report about a record with an `id` (a subtask; the root
/// record is the program), and a report whose `msg` is not valid. A pair
/// that is not `key=value` or has an unknown key is skipped, and the last
/// value of a key wins. Only the exact state and kind names count, so a
/// value is not checked further; `msg` is checked when it is decoded.
pub(crate) fn parse_program_status(text: &str) -> Option<ProgramStatus> {
    // A probe answer lists the states it supports and is never a report.
    if text.starts_with('?') {
        return None;
    }
    let (mut state, mut kind, mut id, mut message) = (None, None, None, None);
    for pair in text.split(':') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        match key {
            "state" => state = Some(value),
            "kind" => kind = Some(value),
            "id" => id = Some(value),
            "msg" => message = Some(value),
            _ => {}
        }
    }
    if id.is_some_and(|id| !id.is_empty()) {
        return None;
    }
    let state = match state? {
        "idle" => ProgramState::Idle,
        "working" => ProgramState::Working,
        "done" => ProgramState::Done,
        "error" => ProgramState::Error,
        "clear" => ProgramState::Clear,
        "blocked" => ProgramState::Blocked(match kind {
            Some("permission") => BlockKind::Permission,
            Some("question") => BlockKind::Question,
            Some("auth") => BlockKind::Auth,
            _ => BlockKind::Other,
        }),
        _ => return None,
    };
    let message = match message.filter(|message| !message.is_empty()) {
        Some(encoded) => Some(decode_program_message(encoded)?),
        None => None,
    };
    Some(ProgramStatus {
        state,
        message: message.and_then(|message| preview(&message, PREVIEW_CHARS)),
    })
}

/// The text of a base64 `msg`. A message that is too long, is not UTF-8, or
/// holds a control character makes the whole report invalid.
fn decode_program_message(encoded: &str) -> Option<String> {
    let bytes = STANDARD.decode(encoded).ok()?;
    if bytes.len() > MAX_MESSAGE_BYTES {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    (!text.chars().any(char::is_control)).then_some(text)
}

/// The last complete title and program status report of a scrollback.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LastSignals {
    pub(crate) title: Option<String>,
    pub(crate) program: Option<ProgramStatus>,
}

/// The last complete title and program status report in `data`, such as the
/// scrollback of a pane. The scan goes in slices, so a long scrollback with
/// many spinner frames never holds all of its titles at once.
pub(crate) fn last_signals(data: &str) -> LastSignals {
    const SLICE_BYTES: usize = 64 * 1024;
    let mut scanner = OscScanner::default();
    let mut last = LastSignals::default();
    let mut rest = data;
    while !rest.is_empty() {
        let mut end = rest.len().min(SLICE_BYTES);
        while !rest.is_char_boundary(end) {
            end += 1;
        }
        let (slice, tail) = rest.split_at(end);
        for event in scanner.feed(slice) {
            match event {
                OscEvent::Title(title) => last.title = Some(title),
                OscEvent::ProgramStatus(status) => last.program = Some(status),
                OscEvent::Notification(_) => {}
            }
        }
        rest = tail;
    }
    last
}

/// Maps the text of a Codex notification to a wait. Other texts, such as
/// the turn-complete text, give `None`: the rollout reports the turn end.
pub(crate) fn classify_codex_notification(text: &str) -> Option<TerminalNotice> {
    let text = text.trim();
    let short = |value: &str| preview(value, PREVIEW_CHARS);
    if let Some(command) = text.strip_prefix("Approval requested: ") {
        return Some(TerminalNotice::Approval {
            command: short(command),
            file_path: None,
            message: None,
        });
    }
    if text.starts_with("Approval requested by ") {
        return Some(TerminalNotice::Approval {
            command: None,
            file_path: None,
            message: short(text),
        });
    }
    if let Some(file) = text.strip_prefix("Codex wants to edit ") {
        return Some(TerminalNotice::Approval {
            command: None,
            file_path: short(file),
            message: None,
        });
    }
    if text == "Approval requested" || text == "Approval requested:" {
        return Some(TerminalNotice::Approval {
            command: None,
            file_path: None,
            message: None,
        });
    }
    if let Some(question) = text.strip_prefix("Question:") {
        return Some(TerminalNotice::Question(
            short(question).unwrap_or_default(),
        ));
    }
    if let Some(plan) = text.strip_prefix("Plan mode prompt:") {
        return Some(TerminalNotice::Plan(short(plan).unwrap_or_default()));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(text: &str) -> OscEvent {
        OscEvent::Notification(text.to_string())
    }

    fn title(text: &str) -> OscEvent {
        OscEvent::Title(text.to_string())
    }

    fn last_title(data: &str) -> Option<String> {
        last_signals(data).title
    }

    fn program(state: ProgramState, message: Option<&str>) -> ProgramStatus {
        ProgramStatus {
            state,
            message: message.map(str::to_string),
        }
    }

    // Reports that agy 1.6.1 wrote in a pty, with `AGY_CLI_OSC7501=on`: the
    // sign-in screen and the exit after Ctrl-C. `U2lnbiBpbiByZXF1aXJlZA==` is
    // "Sign in required".
    #[test]
    fn reads_the_program_status_reports_of_agy() {
        let mut scanner = OscScanner::default();
        let found = scanner.feed(
            "\u{1b}]7501;?\u{7}\u{1b}]11;?\u{7}\u{1b}]7501;state=blocked:kind=auth:app=antigravity:msg=U2lnbiBpbiByZXF1aXJlZA==\u{7}screen\u{1b}]7501;state=idle:app=antigravity\u{7}",
        );
        assert_eq!(
            found,
            [
                OscEvent::ProgramStatus(program(
                    ProgramState::Blocked(BlockKind::Auth),
                    Some("Sign in required")
                )),
                OscEvent::ProgramStatus(program(ProgramState::Idle, None)),
            ]
        );
        // ST ends a report too, and a report can span two chunks.
        assert!(scanner.feed("\u{1b}]7501;state=wor").is_empty());
        assert_eq!(
            scanner.feed("king:app=antigravity\u{1b}\\"),
            [OscEvent::ProgramStatus(program(
                ProgramState::Working,
                None
            ))]
        );
    }

    #[test]
    fn parses_each_program_state_and_kind() {
        let parse = |text: &str| parse_program_status(text).map(|status| status.state);
        assert_eq!(parse("state=idle"), Some(ProgramState::Idle));
        assert_eq!(parse("state=working"), Some(ProgramState::Working));
        assert_eq!(parse("state=done"), Some(ProgramState::Done));
        assert_eq!(parse("state=error"), Some(ProgramState::Error));
        assert_eq!(parse("state=clear"), Some(ProgramState::Clear));
        assert_eq!(
            parse("state=blocked:kind=permission"),
            Some(ProgramState::Blocked(BlockKind::Permission))
        );
        assert_eq!(
            parse("kind=question:state=blocked"),
            Some(ProgramState::Blocked(BlockKind::Question))
        );
        assert_eq!(
            parse("state=blocked"),
            Some(ProgramState::Blocked(BlockKind::Other))
        );
        assert_eq!(
            parse("state=blocked:kind=later"),
            Some(ProgramState::Blocked(BlockKind::Other))
        );
        // The last value of a key wins, and a bad pair is skipped.
        assert_eq!(
            parse("state=idle:state=working"),
            Some(ProgramState::Working)
        );
        assert_eq!(
            parse("bogus:STATE=idle:state=done:x=a b"),
            Some(ProgramState::Done)
        );
        assert_eq!(
            parse("state=working:progress=40:future=1"),
            Some(ProgramState::Working)
        );
    }

    #[test]
    fn ignores_probes_subtasks_and_unknown_states() {
        for text in [
            "?",
            "?:states=idle,working,done,blocked,error,clear:kinds=permission,question,auth",
            "",
            "app=antigravity",
            "state=sleeping",
            "state=Working",
            "state=working:id=subagent-1",
            // A probe answer, even one that holds a state pair.
            "?:state=working",
            // Names are exact: no other case, no space, no control character.
            "STATE=working",
            "state=working ",
            "state=working\u{0}",
            "state =working",
        ] {
            assert_eq!(parse_program_status(text), None, "{text}");
        }
        assert_eq!(
            parse_program_status("state=working:id="),
            Some(program(ProgramState::Working, None))
        );
    }

    #[test]
    fn drops_a_report_with_a_bad_message() {
        // "a\nb" holds a control character.
        assert_eq!(parse_program_status("state=blocked:msg=YQpi"), None);
        assert_eq!(parse_program_status("state=blocked:msg=abc"), None);
        // Bytes that are not UTF-8.
        assert_eq!(parse_program_status("state=blocked:msg=/w=="), None);
        // A message that is not base64 drops the whole report, not only the
        // message.
        assert_eq!(parse_program_status("state=working:msg=a b"), None);
        assert_eq!(parse_program_status("state=working:msg=YQ==\u{1b}"), None);
        let long = STANDARD.encode("x".repeat(MAX_MESSAGE_BYTES + 1));
        assert_eq!(
            parse_program_status(&format!("state=blocked:msg={long}")),
            None
        );
        // The longest message the OSC body cap lets through is still dropped.
        let longest = STANDARD.encode("x".repeat(3 * (MAX_OSC_BYTES - 32) / 4));
        let report = format!("7501;state=blocked:msg={longest}");
        assert!(report.len() <= MAX_OSC_BYTES);
        let mut scanner = OscScanner::default();
        assert!(scanner.feed(&format!("\u{1b}]{report}\u{7}")).is_empty());
        // An empty message is no message.
        assert_eq!(
            parse_program_status("state=done:msg="),
            Some(program(ProgramState::Done, None))
        );
        // A long message is cut for the status entry.
        let text = "y".repeat(MAX_MESSAGE_BYTES);
        let status = parse_program_status(&format!(
            "state=blocked:kind=question:msg={}",
            STANDARD.encode(&text)
        ))
        .expect("a message at the limit is valid");
        assert_eq!(status.message, preview(&text, PREVIEW_CHARS));
    }

    #[test]
    fn the_last_program_status_of_a_scrollback_wins() {
        let signals = last_signals(
            "\u{1b}]7501;state=working:app=antigravity\u{7}\u{1b}]0;agy\u{7}\u{1b}]7501;state=idle:app=antigravity\u{7}\u{1b}]7501;state=done",
        );
        assert_eq!(signals.title.as_deref(), Some("agy"));
        assert_eq!(signals.program, Some(program(ProgramState::Idle, None)));
        assert_eq!(last_signals("plain output"), LastSignals::default());
    }

    #[test]
    fn finds_notifications_with_both_terminators() {
        let mut scanner = OscScanner::default();
        let found = scanner.feed(
            "work\u{1b}]9;Approval requested: npm test\u{7}more\u{1b}]9;Question: Which?\u{1b}\\end",
        );
        assert_eq!(
            found,
            [
                notice("Approval requested: npm test"),
                notice("Question: Which?")
            ]
        );
    }

    #[test]
    fn keeps_state_across_chunks() {
        let mut scanner = OscScanner::default();
        assert!(scanner.feed("text \u{1b}").is_empty());
        assert!(scanner.feed("]9;Plan mode").is_empty());
        assert!(scanner.feed(" prompt: Ship it?\u{1b}").is_empty());
        assert_eq!(scanner.feed("\\"), [notice("Plan mode prompt: Ship it?")]);
    }

    #[test]
    fn finds_titles_with_both_terminators_in_order() {
        let mut scanner = OscScanner::default();
        let found = scanner.feed(
            "\u{1b}]0;\u{2733} Claude Code\u{7}text\u{1b}]2;\u{25d0} Fix the parser\u{1b}\\\u{1b}]9;Question: b\u{7}\u{1b}]0;\u{2733} Fix the parser\u{9c}",
        );
        assert_eq!(
            found,
            [
                title("\u{2733} Claude Code"),
                title("\u{25d0} Fix the parser"),
                notice("Question: b"),
                title("\u{2733} Fix the parser"),
            ]
        );
    }

    #[test]
    fn keeps_a_split_title_across_chunks() {
        let mut scanner = OscScanner::default();
        // A chunk border can fall in the introducer, the body, or the ST.
        assert!(scanner.feed("output \u{1b}").is_empty());
        assert!(scanner.feed("]").is_empty());
        assert!(scanner.feed("0;\u{280b} scr").is_empty());
        assert_eq!(scanner.feed("atch\u{7}more"), [title("\u{280b} scratch")]);
        assert!(scanner
            .feed("\u{1b}]2;[ ! ] Action Required | scratch\u{1b}")
            .is_empty());
        assert_eq!(
            scanner.feed("\\"),
            [title("[ ! ] Action Required | scratch")]
        );
        // A multibyte glyph in one chunk is whole, as the PTY reader decodes
        // the bytes before it sends the text.
        assert_eq!(
            scanner.feed("\u{1b}]0;\u{2733} Idle\u{7}"),
            [title("\u{2733} Idle")]
        );
    }

    #[test]
    fn ignores_icon_names_progress_and_other_sequences() {
        let mut scanner = OscScanner::default();
        let found = scanner.feed(
            "\u{1b}]1;icon\u{7}\u{1b}]7;file:///tmp\u{7}\u{1b}]9;4;1;50\u{7}\u{1b}[31mred\u{1b}[0m\u{7}",
        );
        assert!(found.is_empty());
        // A plain BEL outside an OSC is not a notification.
        assert!(scanner.feed("\u{7}").is_empty());
        // An empty title is still a title: the agent cleared it.
        assert_eq!(scanner.feed("\u{1b}]2;\u{7}"), [title("")]);
    }

    #[test]
    fn drops_an_oversized_body_and_recovers() {
        let mut scanner = OscScanner::default();
        let long = format!("\u{1b}]9;{}\u{7}", "x".repeat(MAX_OSC_BYTES + 10));
        assert!(scanner.feed(&long).is_empty());
        assert_eq!(
            scanner.feed("\u{1b}]9;Question: ok\u{7}"),
            [notice("Question: ok")]
        );
        let long_title = format!("\u{1b}]0;{}\u{7}", "x".repeat(MAX_OSC_BYTES + 10));
        assert!(scanner.feed(&long_title).is_empty());
        assert_eq!(scanner.feed("\u{1b}]0;ok\u{7}"), [title("ok")]);
    }

    #[test]
    fn a_new_escape_cuts_a_body_short() {
        let mut scanner = OscScanner::default();
        assert!(scanner.feed("\u{1b}]9;Approval\u{1b}[0m").is_empty());
        assert_eq!(
            scanner.feed("\u{1b}]9;Question: b\u{7}"),
            [notice("Question: b")]
        );
        // An abandoned title before a new one gives only the new one.
        assert_eq!(
            scanner.feed("\u{1b}]0;abandoned\u{1b}]0;Fresh title\u{7}"),
            [title("Fresh title")]
        );
    }

    #[test]
    fn the_last_title_of_a_scrollback_wins() {
        assert_eq!(
            last_title(
                "\u{1b}]0;\u{2733} Claude Code\u{7}hello\u{1b}]0;\u{25d1} Fix it\u{7}\u{1b}]9;Question: x\u{7}"
            )
            .as_deref(),
            Some("\u{25d1} Fix it")
        );
        assert_eq!(last_title("plain output"), None);
        // An unfinished title at the end is not a title yet.
        assert_eq!(
            last_title("\u{1b}]0;one\u{7}\u{1b}]0;two").as_deref(),
            Some("one")
        );
        // A title across a slice border of a long scrollback stays whole.
        // The 64 KiB border falls inside the three bytes of the spinner.
        let long = format!(
            "{}\u{1b}]0;\u{2733} early\u{7}{}\u{1b}]0;\u{25d0} across the border\u{7}tail",
            "\u{2500}".repeat(20_000),
            "x".repeat(64 * 1024 - 60_000 - 14 - 5),
        );
        assert!(!long.is_char_boundary(64 * 1024));
        assert_eq!(
            last_title(&long).as_deref(),
            Some("\u{25d0} across the border")
        );
    }

    #[test]
    fn classifies_codex_texts() {
        assert_eq!(
            classify_codex_notification("Approval requested: cargo build --release"),
            Some(TerminalNotice::Approval {
                command: Some("cargo build --release".to_string()),
                file_path: None,
                message: None,
            })
        );
        assert_eq!(
            classify_codex_notification("Codex wants to edit src/main.rs"),
            Some(TerminalNotice::Approval {
                command: None,
                file_path: Some("src/main.rs".to_string()),
                message: None,
            })
        );
        assert!(matches!(
            classify_codex_notification("Approval requested by deploy-server"),
            Some(TerminalNotice::Approval {
                message: Some(_),
                ..
            })
        ));
        assert_eq!(
            classify_codex_notification("Question: Which branch?"),
            Some(TerminalNotice::Question("Which branch?".to_string()))
        );
        assert_eq!(
            classify_codex_notification("Plan mode prompt: Implement this plan?"),
            Some(TerminalNotice::Plan("Implement this plan?".to_string()))
        );
        assert_eq!(classify_codex_notification("Agent turn complete"), None);
        assert_eq!(classify_codex_notification("All tests pass."), None);
    }
}
