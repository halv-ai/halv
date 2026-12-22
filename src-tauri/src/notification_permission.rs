//! What macOS lets Halv show.
//!
//! A user who denied Halv once, or who switched "Allow Notifications" off,
//! sees no banner. This module gives the real macOS state, so the interface
//! can name the reason and the fix. `notification_center.rs` holds the calls
//! to macOS.
//!
//! A dev build has no app bundle and reports `unknown`. So does every other
//! system.

#![cfg_attr(not(desktop), allow(dead_code))]

#[cfg(target_os = "macos")]
use crate::notification_center;
use serde::Serialize;

/// The macOS state of Halv notifications. The names reach the interface.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum NotificationPermissionState {
    /// macOS lets Halv show banners.
    Granted,
    /// The user denied Halv. No banner, no sound, no history entry.
    Denied,
    /// macOS has not asked yet. The first request shows the prompt.
    NotDetermined,
    /// Halv may notify, but the alert style is "None". No banner shows.
    BannersOff,
    /// Halv cannot read the state on this system.
    Unknown,
}

const SETTINGS_PANE: &str = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";

/// Maps `UNAuthorizationStatus` and `UNAlertStyle` to a state.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn state_from_settings(authorization: isize, alert_style: isize) -> NotificationPermissionState {
    match authorization {
        0 => NotificationPermissionState::NotDetermined,
        1 => NotificationPermissionState::Denied,
        // Authorized, provisional, and ephemeral all deliver.
        2..=4 if alert_style == 0 => NotificationPermissionState::BannersOff,
        2..=4 => NotificationPermissionState::Granted,
        _ => NotificationPermissionState::Unknown,
    }
}

/// The link that opens the notification settings of an app. An identifier
/// with an unexpected character opens the list of apps instead.
fn settings_url(identifier: &str) -> String {
    let safe = !identifier.is_empty()
        && identifier
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if safe {
        format!("{SETTINGS_PANE}?id={identifier}")
    } else {
        SETTINGS_PANE.to_string()
    }
}

/// Reads the state. It blocks for a few milliseconds, so call it off the
/// main thread.
fn current_state() -> NotificationPermissionState {
    #[cfg(target_os = "macos")]
    if let Some((authorization, alert_style)) = notification_center::read_settings() {
        return state_from_settings(authorization, alert_style);
    }
    NotificationPermissionState::Unknown
}

/// Shows the macOS prompt when macOS has not decided yet. Any other state
/// stays as it is, because macOS shows the prompt only once. It waits for the
/// user, so call it off the main thread.
pub(crate) fn request_state() -> NotificationPermissionState {
    let state = current_state();
    #[cfg(target_os = "macos")]
    if state == NotificationPermissionState::NotDetermined {
        notification_center::request_authorization();
        return current_state();
    }
    state
}

#[tauri::command]
pub async fn notification_permission_state() -> NotificationPermissionState {
    tauri::async_runtime::spawn_blocking(current_state)
        .await
        .unwrap_or(NotificationPermissionState::Unknown)
}

#[tauri::command]
pub async fn notification_request_permission() -> NotificationPermissionState {
    tauri::async_runtime::spawn_blocking(request_state)
        .await
        .unwrap_or(NotificationPermissionState::Unknown)
}

/// Opens the notification settings of Halv in System Settings.
#[tauri::command]
pub fn notification_open_system_settings(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg(settings_url(&app.config().identifier))
            .status()
            .map_err(|error| format!("could not open System Settings: {error}"))?;
        if status.success() {
            return Ok(());
        }
        Err(format!("System Settings did not open ({status})"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&app, settings_url);
        Err("System notification settings open only on macOS.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_denied_authorization_reads_as_denied_whatever_the_alert_style() {
        for style in 0..=2 {
            assert_eq!(
                state_from_settings(1, style),
                NotificationPermissionState::Denied
            );
        }
    }

    #[test]
    fn an_authorized_app_with_alert_style_none_shows_no_banner() {
        assert_eq!(
            state_from_settings(2, 0),
            NotificationPermissionState::BannersOff
        );
        assert_eq!(
            state_from_settings(2, 1),
            NotificationPermissionState::Granted
        );
        assert_eq!(
            state_from_settings(2, 2),
            NotificationPermissionState::Granted
        );
    }

    #[test]
    fn an_undecided_or_new_status_never_reads_as_granted() {
        assert_eq!(
            state_from_settings(0, 1),
            NotificationPermissionState::NotDetermined
        );
        assert_eq!(
            state_from_settings(99, 1),
            NotificationPermissionState::Unknown
        );
        assert_eq!(
            state_from_settings(-1, 1),
            NotificationPermissionState::Unknown
        );
    }

    #[test]
    fn provisional_and_ephemeral_authorization_deliver() {
        assert_eq!(
            state_from_settings(3, 1),
            NotificationPermissionState::Granted
        );
        assert_eq!(
            state_from_settings(4, 1),
            NotificationPermissionState::Granted
        );
    }

    #[test]
    fn the_state_names_match_the_interface() {
        let names = [
            (NotificationPermissionState::Granted, "granted"),
            (NotificationPermissionState::Denied, "denied"),
            (NotificationPermissionState::NotDetermined, "notDetermined"),
            (NotificationPermissionState::BannersOff, "bannersOff"),
            (NotificationPermissionState::Unknown, "unknown"),
        ];
        for (state, name) in names {
            assert_eq!(serde_json::to_value(state).unwrap(), name);
        }
    }

    #[test]
    fn a_process_outside_a_bundle_reports_unknown() {
        // The test binary runs from target/, so no framework call happens.
        assert_eq!(current_state(), NotificationPermissionState::Unknown);
    }

    #[test]
    fn the_settings_link_names_the_app() {
        assert_eq!(
            settings_url("ai.halv.app"),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=ai.halv.app"
        );
        assert_eq!(settings_url(""), SETTINGS_PANE);
        assert_eq!(settings_url("bad id&x=1"), SETTINGS_PANE);
    }
}
