//! The typed stop of a GUI conversation turn (#126).
//!
//! Halv finds a usage limit only in a structured event of the official CLI:
//! the `rate_limit_event` of the Claude Code stream-json output, and the
//! `codexErrorInfo` of the Codex app-server. Halv never reads terminal bytes
//! or error prose to find a limit. A signal that Halv cannot classify gives
//! the reason "unavailable", never "usage limit".

use super::{AgentEvent, AgentKind, SessionLaneKind};
use serde::Serialize;
use serde_json::Value;

/// The latest reset time that Halv shows. A longer time is not a plan
/// window, so Halv does not trust it.
const MAX_RESET_AHEAD_MS: i64 = 8 * 24 * 60 * 60 * 1000;
/// A reset a little in the past can come from clock skew.
const MAX_RESET_BEHIND_MS: i64 = 60 * 1000;
const WEEK_MINUTES: i64 = 7 * 24 * 60;
const FIVE_HOURS_MINUTES: i64 = 5 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UsageLimitWindow {
    /// The weekly window of the plan.
    Weekly,
    /// The five-hour session window of the plan.
    Session,
    /// The provider did not tell which window, or Halv does not know it.
    Unknown,
}

/// One structured limit signal of the provider during the active turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UsageLimitSignal {
    /// The provider refused the turn because of a plan usage limit.
    Reached {
        window: UsageLimitWindow,
        /// Unix milliseconds. Set only when the provider gave a plausible time.
        #[serde(skip_serializing_if = "Option::is_none")]
        resets_at: Option<i64>,
    },
    /// The provider reported a rate limit, but not that a plan limit stopped
    /// the turn (for example an HTTP 429).
    Ambiguous,
    /// A later event of the same turn says that requests are allowed again.
    Cleared,
}

impl UsageLimitSignal {
    /// Adds a later signal of the same turn to the current one. A vague
    /// signal never replaces a precise one.
    pub(super) fn merge(current: Option<Self>, next: Self) -> Option<Self> {
        match (current, next) {
            (_, Self::Cleared) => None,
            (Some(reached @ Self::Reached { .. }), Self::Ambiguous) => Some(reached),
            (
                Some(
                    known @ Self::Reached {
                        window: UsageLimitWindow::Weekly | UsageLimitWindow::Session,
                        ..
                    },
                ),
                Self::Reached {
                    window: UsageLimitWindow::Unknown,
                    ..
                },
            ) => Some(known),
            (_, next) => Some(next),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStopReason {
    /// A structured event of the provider says that a plan usage limit
    /// stopped the turn.
    UsageLimit,
    /// The provider reported an error that is not a usage limit.
    Error,
    /// Halv has no reliable reason, for example the CLI exited or the
    /// signal was ambiguous.
    Unavailable,
}

/// What the turn did before it stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnProgress {
    /// No answer text and no tool activity.
    None,
    /// Some answer text, no tool activity.
    PartialText,
    /// A tool started or asked for approval. Files can have changed.
    ToolActivity,
}

/// How the turn ended without a result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StopCause {
    /// The adapter reported an error event.
    ProviderError,
    /// The CLI exited before the turn completed.
    Exited,
}

/// The stop that the chat card shows. The ids tie it to one execution:
/// the agent session, the account of its launch, and the turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStop {
    pub reason: TurnStopReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<UsageLimitWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    pub progress: TurnProgress,
    pub agent_kind: AgentKind,
    pub lane_kind: SessionLaneKind,
    /// The wallet account of the launch. `None` is System default: the
    /// snapshot of an unpinned launch holds `wallet::SYSTEM_ACCOUNT_ID`,
    /// and `ManagedAgentSession::turn_stop` maps it to `None`.
    pub account_id: Option<String>,
    pub agent_session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

impl TurnStop {
    pub(super) fn permits_automatic_continuation(
        &self,
        target_account: Option<&str>,
        target_agent: AgentKind,
    ) -> bool {
        let source_account = self
            .account_id
            .as_deref()
            .unwrap_or(crate::wallet::SYSTEM_ACCOUNT_ID);
        self.reason == TurnStopReason::UsageLimit
            && self.progress != TurnProgress::ToolActivity
            && matches!(
                (self.agent_kind, self.lane_kind),
                (AgentKind::Claude, SessionLaneKind::ClaudeSubscription)
                    | (AgentKind::Codex, SessionLaneKind::CodexChatGpt)
            )
            && target_account
                .is_some_and(|account| target_agent != self.agent_kind || account != source_account)
    }
}

/// What the bridge saw during one turn.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct TurnActivity {
    pub saw_text: bool,
    pub saw_tool: bool,
    pub limit: Option<UsageLimitSignal>,
}

impl TurnActivity {
    /// Adds one adapter event of the active turn.
    pub(super) fn note(&mut self, event: &AgentEvent) {
        match event {
            AgentEvent::TextDelta { text } if !text.trim().is_empty() => {
                self.saw_text = true;
            }
            // A tool that started can have changed files, even when it did
            // not finish. A permission request is tool activity too.
            AgentEvent::ToolCallStarted { .. }
            | AgentEvent::ToolCallCompleted { .. }
            | AgentEvent::CommandStarted { .. }
            | AgentEvent::CommandOutput { .. }
            | AgentEvent::CommandFinished { .. }
            | AgentEvent::AcpToolCall { .. }
            | AgentEvent::PermissionRequest { .. }
            | AgentEvent::PermissionResolved { .. } => {
                self.saw_tool = true;
            }
            AgentEvent::UsageLimit { signal } => {
                self.limit = UsageLimitSignal::merge(self.limit.take(), signal.clone());
            }
            _ => {}
        }
    }

    pub(super) fn progress(&self) -> TurnProgress {
        if self.saw_tool {
            TurnProgress::ToolActivity
        } else if self.saw_text {
            TurnProgress::PartialText
        } else {
            TurnProgress::None
        }
    }

    /// The reason, the window and the reset time of the stop.
    pub(super) fn classify(
        &self,
        cause: StopCause,
    ) -> (TurnStopReason, Option<UsageLimitWindow>, Option<i64>) {
        match (&self.limit, cause) {
            (Some(UsageLimitSignal::Reached { window, resets_at }), _) => {
                (TurnStopReason::UsageLimit, Some(*window), *resets_at)
            }
            (Some(UsageLimitSignal::Ambiguous), _) | (_, StopCause::Exited) => {
                (TurnStopReason::Unavailable, None, None)
            }
            (_, StopCause::ProviderError) => (TurnStopReason::Error, None, None),
        }
    }
}

/// A provider reset time in Unix seconds, as Unix milliseconds. Halv
/// drops a value that is not a plausible reset of a plan window.
pub(super) fn trusted_reset_ms(seconds: i64, now_ms: i64) -> Option<i64> {
    let reset_ms = seconds.checked_mul(1000)?;
    (reset_ms >= now_ms.saturating_sub(MAX_RESET_BEHIND_MS)
        && reset_ms <= now_ms.saturating_add(MAX_RESET_AHEAD_MS))
    .then_some(reset_ms)
}

/// The signal of a Claude Code `rate_limit_event` line. The status
/// `allowed_warning` is a warning only, so it gives no signal.
pub(super) fn claude_rate_limit_signal(value: &Value, now_ms: i64) -> Option<UsageLimitSignal> {
    let info = value.get("rate_limit_info")?;
    match info.get("status")?.as_str()? {
        "rejected" => {
            let window = match info.get("rateLimitType").and_then(Value::as_str) {
                Some("seven_day" | "seven_day_opus" | "seven_day_sonnet") => {
                    UsageLimitWindow::Weekly
                }
                Some("five_hour") => UsageLimitWindow::Session,
                _ => UsageLimitWindow::Unknown,
            };
            let resets_at = info
                .get("resetsAt")
                .and_then(Value::as_i64)
                .and_then(|seconds| trusted_reset_ms(seconds, now_ms));
            Some(UsageLimitSignal::Reached { window, resets_at })
        }
        "allowed" => Some(UsageLimitSignal::Cleared),
        _ => None,
    }
}

/// True when a Codex `TurnError` says that the plan usage limit stopped
/// the turn.
pub(super) fn codex_usage_limit_error(error: &Value) -> bool {
    error.get("codexErrorInfo").and_then(Value::as_str) == Some("usageLimitExceeded")
}

/// The window of a Codex usage limit, read from the last
/// `account/rateLimits/updated` snapshot of the same app-server process.
/// Only a window at 100 percent counts. With no such window, or with an
/// unknown duration, the window is unknown and Halv shows no reset time.
pub(super) fn codex_limit_signal(rate_limits: Option<&Value>, now_ms: i64) -> UsageLimitSignal {
    let full_windows = rate_limits
        .into_iter()
        .flat_map(|snapshot| [snapshot.get("primary"), snapshot.get("secondary")])
        .flatten()
        .filter(|window| {
            window
                .get("usedPercent")
                .and_then(Value::as_f64)
                .is_some_and(|percent| percent >= 100.0)
        })
        .collect::<Vec<_>>();
    let duration = |window: &&Value| window.get("windowDurationMins").and_then(Value::as_i64);
    let chosen = full_windows
        .iter()
        .find(|window| duration(window) == Some(WEEK_MINUTES))
        .or_else(|| {
            full_windows
                .iter()
                .find(|window| duration(window) == Some(FIVE_HOURS_MINUTES))
        });
    let Some(window) = chosen else {
        return UsageLimitSignal::Reached {
            window: UsageLimitWindow::Unknown,
            resets_at: None,
        };
    };
    let kind = if duration(window) == Some(WEEK_MINUTES) {
        UsageLimitWindow::Weekly
    } else {
        UsageLimitWindow::Session
    };
    UsageLimitSignal::Reached {
        window: kind,
        resets_at: window
            .get("resetsAt")
            .and_then(Value::as_i64)
            .and_then(|seconds| trusted_reset_ms(seconds, now_ms)),
    }
}

pub(super) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW_MS: i64 = 1_800_000_000_000;
    const NOW_S: i64 = NOW_MS / 1000;

    #[test]
    fn replay_eligibility_rejects_tools_unknown_stops_and_the_same_account() {
        let mut stop = TurnStop {
            reason: TurnStopReason::UsageLimit,
            window: Some(UsageLimitWindow::Weekly),
            resets_at: None,
            progress: TurnProgress::PartialText,
            agent_kind: AgentKind::Claude,
            lane_kind: SessionLaneKind::ClaudeSubscription,
            account_id: None,
            agent_session_id: "source-session".to_string(),
            turn_id: None,
        };
        assert!(stop.permits_automatic_continuation(Some("target-wallet"), AgentKind::Claude));
        assert!(stop.permits_automatic_continuation(
            Some(crate::wallet::SYSTEM_ACCOUNT_ID),
            AgentKind::Codex
        ));
        assert!(!stop.permits_automatic_continuation(
            Some(crate::wallet::SYSTEM_ACCOUNT_ID),
            AgentKind::Claude
        ));
        assert!(!stop.permits_automatic_continuation(None, AgentKind::Claude));
        stop.progress = TurnProgress::ToolActivity;
        assert!(!stop.permits_automatic_continuation(Some("target-wallet"), AgentKind::Claude));
        stop.progress = TurnProgress::None;
        stop.reason = TurnStopReason::Unavailable;
        assert!(!stop.permits_automatic_continuation(Some("target-wallet"), AgentKind::Claude));
    }

    fn reached(window: UsageLimitWindow, resets_at: Option<i64>) -> UsageLimitSignal {
        UsageLimitSignal::Reached { window, resets_at }
    }

    #[test]
    fn claude_rejected_seven_day_is_a_weekly_limit_with_a_trusted_reset() {
        let event = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "rejected",
                "rateLimitType": "seven_day",
                "resetsAt": NOW_S + 3600
            }
        });
        assert_eq!(
            claude_rate_limit_signal(&event, NOW_MS),
            Some(reached(
                UsageLimitWindow::Weekly,
                Some((NOW_S + 3600) * 1000)
            ))
        );
    }

    #[test]
    fn claude_model_weekly_windows_are_weekly() {
        for kind in ["seven_day_opus", "seven_day_sonnet"] {
            let event = json!({"rate_limit_info": {"status": "rejected", "rateLimitType": kind}});
            assert_eq!(
                claude_rate_limit_signal(&event, NOW_MS),
                Some(reached(UsageLimitWindow::Weekly, None)),
                "{kind}"
            );
        }
    }

    #[test]
    fn claude_five_hour_is_a_session_limit_not_a_weekly_limit() {
        let event =
            json!({"rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour"}});
        assert_eq!(
            claude_rate_limit_signal(&event, NOW_MS),
            Some(reached(UsageLimitWindow::Session, None))
        );
    }

    #[test]
    fn claude_rejection_without_a_known_window_has_an_unknown_window() {
        for info in [
            json!({"status": "rejected"}),
            json!({"status": "rejected", "rateLimitType": "overage"}),
            json!({"status": "rejected", "rateLimitType": "future_window"}),
        ] {
            let event = json!({ "rate_limit_info": info });
            assert_eq!(
                claude_rate_limit_signal(&event, NOW_MS),
                Some(reached(UsageLimitWindow::Unknown, None)),
                "{event}"
            );
        }
    }

    #[test]
    fn claude_warning_gives_no_signal_and_allowed_clears() {
        let warning =
            json!({"rate_limit_info": {"status": "allowed_warning", "rateLimitType": "seven_day"}});
        assert_eq!(claude_rate_limit_signal(&warning, NOW_MS), None);
        let allowed =
            json!({"rate_limit_info": {"status": "allowed", "rateLimitType": "seven_day"}});
        assert_eq!(
            claude_rate_limit_signal(&allowed, NOW_MS),
            Some(UsageLimitSignal::Cleared)
        );
        assert_eq!(claude_rate_limit_signal(&json!({}), NOW_MS), None);
    }

    #[test]
    fn reset_times_outside_a_plan_window_are_not_trusted() {
        assert_eq!(
            trusted_reset_ms(NOW_S + 60, NOW_MS),
            Some((NOW_S + 60) * 1000)
        );
        assert_eq!(
            trusted_reset_ms(NOW_S - 30, NOW_MS),
            Some((NOW_S - 30) * 1000)
        );
        // Too far in the past.
        assert_eq!(trusted_reset_ms(NOW_S - 3600, NOW_MS), None);
        // Longer than a week and a day.
        assert_eq!(trusted_reset_ms(NOW_S + 9 * 24 * 3600, NOW_MS), None);
        // A value in milliseconds instead of seconds.
        assert_eq!(trusted_reset_ms(NOW_MS + 60_000, NOW_MS), None);
        assert_eq!(trusted_reset_ms(i64::MAX, NOW_MS), None);
    }

    #[test]
    fn codex_usage_limit_reads_the_full_weekly_window_of_the_snapshot() {
        let snapshot = json!({
            "primary": {"usedPercent": 42, "windowDurationMins": 300, "resetsAt": NOW_S + 60},
            "secondary": {"usedPercent": 100, "windowDurationMins": 10080, "resetsAt": NOW_S + 7200}
        });
        assert_eq!(
            codex_limit_signal(Some(&snapshot), NOW_MS),
            reached(UsageLimitWindow::Weekly, Some((NOW_S + 7200) * 1000))
        );
    }

    #[test]
    fn codex_usage_limit_reads_a_full_five_hour_window_as_a_session_limit() {
        let snapshot = json!({
            "primary": {"usedPercent": 100, "windowDurationMins": 300, "resetsAt": NOW_S + 60},
            "secondary": {"usedPercent": 70, "windowDurationMins": 10080}
        });
        assert_eq!(
            codex_limit_signal(Some(&snapshot), NOW_MS),
            reached(UsageLimitWindow::Session, Some((NOW_S + 60) * 1000))
        );
    }

    #[test]
    fn codex_usage_limit_without_a_full_known_window_is_unknown() {
        let partial = json!({"primary": {"usedPercent": 99, "windowDurationMins": 10080}});
        let odd = json!({"primary": {"usedPercent": 100, "windowDurationMins": 1440, "resetsAt": NOW_S + 60}});
        for snapshot in [Some(&partial), Some(&odd), None] {
            assert_eq!(
                codex_limit_signal(snapshot, NOW_MS),
                reached(UsageLimitWindow::Unknown, None)
            );
        }
    }

    #[test]
    fn codex_error_info_must_be_the_usage_limit_code() {
        assert!(codex_usage_limit_error(
            &json!({"codexErrorInfo": "usageLimitExceeded"})
        ));
        for error in [
            json!({"codexErrorInfo": "rateLimitExceeded"}),
            json!({"codexErrorInfo": {"httpConnectionFailed": {"httpStatusCode": 429}}}),
            json!({"message": "You've hit your usage limit"}),
        ] {
            assert!(!codex_usage_limit_error(&error), "{error}");
        }
    }

    #[test]
    fn merge_keeps_the_precise_signal_and_clears_on_allowed() {
        let weekly = reached(UsageLimitWindow::Weekly, Some(1));
        let unknown = reached(UsageLimitWindow::Unknown, None);
        assert_eq!(
            UsageLimitSignal::merge(Some(weekly.clone()), UsageLimitSignal::Ambiguous),
            Some(weekly.clone())
        );
        assert_eq!(
            UsageLimitSignal::merge(Some(weekly.clone()), unknown.clone()),
            Some(weekly.clone())
        );
        assert_eq!(
            UsageLimitSignal::merge(Some(UsageLimitSignal::Ambiguous), weekly.clone()),
            Some(weekly.clone())
        );
        assert_eq!(
            UsageLimitSignal::merge(Some(unknown), weekly.clone()),
            Some(weekly.clone())
        );
        assert_eq!(
            UsageLimitSignal::merge(Some(weekly), UsageLimitSignal::Cleared),
            None
        );
    }

    #[test]
    fn classify_separates_the_four_failure_classes() {
        let weekly = Some(reached(UsageLimitWindow::Weekly, Some(5)));
        let clean_limit = TurnActivity {
            limit: weekly.clone(),
            ..TurnActivity::default()
        };
        assert_eq!(
            clean_limit.classify(StopCause::ProviderError),
            (
                TurnStopReason::UsageLimit,
                Some(UsageLimitWindow::Weekly),
                Some(5)
            )
        );
        assert_eq!(clean_limit.progress(), TurnProgress::None);

        let ordinary = TurnActivity::default();
        assert_eq!(
            ordinary.classify(StopCause::ProviderError),
            (TurnStopReason::Error, None, None)
        );

        let after_text = TurnActivity {
            saw_text: true,
            limit: weekly.clone(),
            ..TurnActivity::default()
        };
        assert_eq!(after_text.progress(), TurnProgress::PartialText);
        assert_eq!(
            after_text.classify(StopCause::ProviderError).0,
            TurnStopReason::UsageLimit
        );

        let after_tool = TurnActivity {
            saw_text: true,
            saw_tool: true,
            limit: weekly,
        };
        assert_eq!(after_tool.progress(), TurnProgress::ToolActivity);
    }

    #[test]
    fn classify_never_calls_an_unknown_signal_a_limit() {
        let ambiguous = TurnActivity {
            limit: Some(UsageLimitSignal::Ambiguous),
            ..TurnActivity::default()
        };
        assert_eq!(
            ambiguous.classify(StopCause::ProviderError),
            (TurnStopReason::Unavailable, None, None)
        );
        assert_eq!(
            TurnActivity::default().classify(StopCause::Exited),
            (TurnStopReason::Unavailable, None, None)
        );
    }

    #[test]
    fn turn_stop_serializes_in_camel_case() {
        let stop = TurnStop {
            reason: TurnStopReason::UsageLimit,
            window: Some(UsageLimitWindow::Weekly),
            resets_at: None,
            progress: TurnProgress::PartialText,
            agent_kind: AgentKind::Claude,
            lane_kind: SessionLaneKind::ClaudeSubscription,
            account_id: Some("acct-a".to_string()),
            agent_session_id: "session-1".to_string(),
            turn_id: None,
        };
        assert_eq!(
            serde_json::to_value(&stop).unwrap(),
            json!({
                "reason": "usageLimit",
                "window": "weekly",
                "progress": "partialText",
                "agentKind": "claude",
                "laneKind": "claudeSubscription",
                "accountId": "acct-a",
                "agentSessionId": "session-1"
            })
        );
    }
}
