use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use halv_remote::rpc::{AttentionKind, AttentionRequested};

use crate::agent_status::notify::{clip, MAX_BODY_CHARS, MAX_TITLE_CHARS};
use crate::agent_status::{AgentStatus, AgentStatusEntry, PromptDetail, StatusSource};

const WAIT_DELAY: Duration = Duration::from_millis(1_000);
const COMPLETION_DELAY: Duration = Duration::from_millis(1_500);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Key {
    Wait(StatusSource, u64),
    Turn(StatusSource, u64, AgentStatus),
}

fn key(entry: &AgentStatusEntry) -> Option<Key> {
    // The webview supplies its heuristic only when Rust has no agent signal.
    if entry.source == StatusSource::None {
        return None;
    }
    match entry.status {
        AgentStatus::NeedsApproval | AgentStatus::NeedsInput => {
            Some(Key::Wait(entry.source, entry.wait_seq))
        }
        AgentStatus::Done | AgentStatus::Failed if entry.unread => {
            Some(Key::Turn(entry.source, entry.turn_seq, entry.status))
        }
        _ => None,
    }
}

#[derive(Default)]
struct Pane {
    pending: Option<(Key, Instant)>,
    handled: HashSet<Key>,
}

#[derive(Default)]
pub(super) struct Attention {
    panes: HashMap<String, Pane>,
}

impl Attention {
    pub(super) fn update(&mut self, entry: &AgentStatusEntry, now: Instant) {
        let Some(next) = key(entry) else {
            if let Some(pane) = self.panes.get_mut(&entry.session_id) {
                pane.pending = None;
            }
            return;
        };
        let pane = self.panes.entry(entry.session_id.clone()).or_default();
        if pane.pending.is_some_and(|(current, _)| current == next) {
            return;
        }
        let delay = match next {
            Key::Wait(..) => WAIT_DELAY,
            Key::Turn(..) => COMPLETION_DELAY,
        };
        pane.pending = (!pane.handled.contains(&next)).then_some((next, now + delay));
    }

    pub(super) fn forget(&mut self, session: &str) {
        self.panes.remove(session);
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.panes
            .values()
            .filter_map(|pane| pane.pending.map(|(_, due)| due))
            .min()
    }

    pub(super) fn due<'a>(
        &mut self,
        now: Instant,
        entries: &'a [AgentStatusEntry],
    ) -> Vec<&'a AgentStatusEntry> {
        let mut due = Vec::new();
        for (id, pane) in &mut self.panes {
            let Some((expected, deadline)) = pane.pending else {
                continue;
            };
            if now < deadline {
                continue;
            }
            pane.pending = None;
            if let Some(entry) = entries
                .iter()
                .find(|entry| entry.session_id == *id && key(entry) == Some(expected))
            {
                pane.handled.insert(expected);
                due.push(entry);
            }
        }
        due
    }
}

pub(super) fn notification(
    entry: &AgentStatusEntry,
    agent_kind: &str,
    title: &str,
    at: u64,
) -> AttentionRequested {
    let agent = match agent_kind {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "gemini" => "Gemini",
        "kimi" => "Kimi",
        "zai" | "glm" => "GLM",
        "grok" => "Grok",
        _ => "Agent",
    };
    let (kind, heading) = match entry.status {
        AgentStatus::NeedsApproval => (AttentionKind::Approval, "needs your approval"),
        AgentStatus::NeedsInput if entry.reason.as_deref() == Some("question") => {
            (AttentionKind::Question, "has a question")
        }
        AgentStatus::NeedsInput => (AttentionKind::Question, "needs your input"),
        AgentStatus::Done => (AttentionKind::TurnDone, "finished"),
        AgentStatus::Failed => (AttentionKind::Failed, "failed"),
        _ => unreachable!("only due entries produce notifications"),
    };
    let detail = match &entry.prompt {
        Some(PromptDetail::Approval {
            command,
            file_path,
            tool_name,
            ..
        }) => command
            .as_deref()
            .or(file_path.as_deref())
            .unwrap_or(tool_name),
        Some(PromptDetail::Question { text, .. }) => text,
        None => "",
    };
    let body = if detail.is_empty() {
        title.to_owned()
    } else {
        format!("{title} · {detail}")
    };
    AttentionRequested {
        session: entry.session_id.clone(),
        kind,
        title: clip(&format!("{agent} {heading}"), MAX_TITLE_CHARS),
        body: clip(&body, MAX_BODY_CHARS),
        at,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AgentStatus::*;

    fn entry(status: AgentStatus) -> AgentStatusEntry {
        AgentStatusEntry {
            session_id: "pane".into(),
            status,
            reason: Some("question".into()),
            updated_at: 0,
            unread: true,
            wait_seq: 1,
            turn_seq: 1,
            source: StatusSource::Hook,
            prompt: None,
            stop_failure: None,
        }
    }

    #[test]
    fn transitions_wait_for_the_deadline_and_emit_once_per_key() {
        for (status, delay, kind, heading) in [
            (
                NeedsApproval,
                1000,
                AttentionKind::Approval,
                "needs your approval",
            ),
            (NeedsInput, 1000, AttentionKind::Question, "has a question"),
            (Done, 1500, AttentionKind::TurnDone, "finished"),
            (Failed, 1500, AttentionKind::Failed, "failed"),
        ] {
            let mut state = Attention::default();
            let mut current = [entry(status)];
            let now = Instant::now();
            let deadline = now + Duration::from_millis(delay);
            state.update(&current[0], now);
            state.update(&current[0], now + Duration::from_millis(500));
            assert!(state
                .due(deadline - Duration::from_millis(1), &current)
                .is_empty());
            let due = state.due(deadline, &current);
            assert_eq!(due, [&current[0]]);
            let request = notification(due[0], "codex", "Build", 123);
            assert_eq!(request.kind, kind);
            assert_eq!(request.title, format!("Codex {heading}"));
            assert_eq!(request.body, "Build");
            assert_eq!(request.at, 123);
            state.update(&current[0], deadline);
            assert_eq!(state.next_deadline(), None);
            if delay == 1000 {
                current[0].wait_seq += 1;
            } else {
                current[0].turn_seq += 1;
            }
            state.update(&current[0], deadline);
            assert_eq!(
                state.due(deadline + Duration::from_millis(delay), &current),
                [&current[0]]
            );
            state.update(&entry(status), deadline);
            assert_eq!(state.next_deadline(), None);
        }
    }

    #[test]
    fn heuristic_fallback_read_turns_and_stale_snapshots_do_not_notify() {
        let mut state = Attention::default();
        let now = Instant::now();
        for status in [NeedsInput, NeedsApproval, Done, Failed] {
            let mut current = entry(status);
            current.source = StatusSource::None;
            state.update(&current, now);
            assert_eq!(state.next_deadline(), None);
            state.update(&entry(status), now);
            assert!(state
                .due(now + COMPLETION_DELAY, &[entry(Working)])
                .is_empty());
        }
        let mut read = entry(Done);
        read.unread = false;
        state.update(&read, now);
        assert_eq!(state.next_deadline(), None);
        state.update(&entry(Done), now);
        assert!(state.due(now + COMPLETION_DELAY, &[read]).is_empty());
    }

    #[test]
    fn replacement_and_removal_only_affect_their_pane() {
        let mut state = Attention::default();
        let now = Instant::now();
        let mut other = entry(NeedsInput);
        other.session_id = "other".into();
        state.update(&entry(NeedsApproval), now);
        state.update(&other, now);
        state.update(&entry(Done), now);
        assert_eq!(
            state.due(now + WAIT_DELAY, &[entry(Done), other.clone()]),
            [&other]
        );
        state.forget("pane");
        assert!(state.due(now + COMPLETION_DELAY, &[entry(Done)]).is_empty());
        state.forget("other");
        state.update(&other, now);
        assert_eq!(state.next_deadline(), Some(now + WAIT_DELAY));
    }

    #[test]
    fn text_uses_prompt_detail_and_clips_unicode() {
        let mut current = entry(NeedsApproval);
        for (command, path, expected) in [
            (Some("ls"), Some("/tmp"), "ls"),
            (None, Some("/tmp"), "/tmp"),
            (None, None, "Bash"),
        ] {
            current.prompt = Some(PromptDetail::Approval {
                command: command.map(String::from),
                file_path: path.map(String::from),
                tool_name: "Bash".into(),
                message: None,
            });
            let request = notification(&current, "claude", "Tests", 0);
            assert_eq!(request.title, "Claude Code needs your approval");
            assert_eq!(request.body, format!("Tests · {expected}"));
        }
        let mut input = entry(NeedsInput);
        input.reason = None;
        input.prompt = Some(PromptDetail::Question {
            text: "Continue?".into(),
            options: None,
        });
        let request = notification(&input, "codex", "Build", 0);
        assert_eq!(request.kind, AttentionKind::Question);
        assert_eq!(request.title, "Codex needs your input");
        assert_eq!(request.body, "Build · Continue?");
        let long = notification(&input, "codex", &"界".repeat(500), 0);
        assert_eq!(long.body, format!("{}…", "界".repeat(359)));
    }
}
