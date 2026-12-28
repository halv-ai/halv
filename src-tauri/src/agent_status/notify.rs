//! OS notifications for terminal panes, with click to focus.
//!
//! The notification plugin shows a banner but drops it, so the app never
//! learns about a click. This command shows the banner itself. A click brings
//! the window forward and emits `terminal-notification-clicked` with the
//! session id.
//!
//! On macOS the notification center calls `answer_clicks` after a click, and
//! no thread waits. On Linux each banner holds one thread until the user
//! clicks or clears it. A cap limits the waiting threads, and a banner above
//! the cap shows without a click action. On Windows a click has no action.
//!
//! Each banner adds one line to `notifications.log`.

use crate::notification_permission::NotificationPermissionState;
#[cfg(any(not(windows), test))]
use serde::Serialize;
#[cfg(all(not(target_os = "macos"), any(not(windows), test)))]
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::AppHandle;

#[cfg(all(desktop, not(windows)))]
pub(crate) const NOTIFICATION_CLICKED_EVENT: &str = "terminal-notification-clicked";
#[cfg(all(not(target_os = "macos"), not(windows)))]
const MAX_WAITING_NOTIFICATIONS: usize = 16;
pub(crate) const MAX_TITLE_CHARS: usize = 120;
pub(crate) const MAX_BODY_CHARS: usize = 360;

#[cfg(all(not(target_os = "macos"), not(windows)))]
#[cfg_attr(not(desktop), allow(dead_code))]
static WAITERS: WaiterSlots = WaiterSlots::new(MAX_WAITING_NOTIFICATIONS);

#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NotificationClicked {
    session_id: String,
}

/// Counts the threads that wait for a click.
#[cfg(all(not(target_os = "macos"), any(not(windows), test)))]
pub(crate) struct WaiterSlots {
    used: AtomicUsize,
    capacity: usize,
}

/// One waiting thread. Drop releases the slot.
#[cfg(all(not(target_os = "macos"), any(not(windows), test)))]
pub(crate) struct WaiterSlot<'a> {
    slots: &'a WaiterSlots,
}

#[cfg(all(not(target_os = "macos"), any(not(windows), test)))]
impl WaiterSlots {
    pub(crate) const fn new(capacity: usize) -> Self {
        Self {
            used: AtomicUsize::new(0),
            capacity,
        }
    }

    pub(crate) fn try_acquire(&self) -> Option<WaiterSlot<'_>> {
        let mut used = self.used.load(Ordering::SeqCst);
        loop {
            if used >= self.capacity {
                return None;
            }
            // Keep the declared MSRV without using the deprecated fetch_update API.
            match self.used.compare_exchange_weak(
                used,
                used + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return Some(WaiterSlot { slots: self }),
                Err(current) => used = current,
            }
        }
    }
}

#[cfg(all(not(target_os = "macos"), any(not(windows), test)))]
impl Drop for WaiterSlot<'_> {
    fn drop(&mut self) {
        self.slots.used.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) fn clip(text: &str, limit: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut clipped = text
        .chars()
        .take(limit.saturating_sub(1))
        .collect::<String>();
    clipped.push('…');
    clipped
}

/// What a click on a banner announces. A banner without a pane, such as the
/// test banner of Settings, only brings the window forward.
#[cfg(any(not(windows), test))]
#[cfg_attr(not(desktop), allow(dead_code))]
fn click_announcement(session_id: String) -> Option<NotificationClicked> {
    (!session_id.is_empty()).then_some(NotificationClicked { session_id })
}

/// True when macOS may take a banner. It refuses one after a denial and one
/// without an answer to the prompt. With the banners off, Notification Center
/// still keeps the entry.
#[cfg(target_os = "macos")]
fn may_post(state: NotificationPermissionState) -> bool {
    !matches!(
        state,
        NotificationPermissionState::Denied | NotificationPermissionState::NotDetermined
    )
}

/// Writes the line of one banner to the log. A failed write only costs a line.
#[cfg(desktop)]
fn record_banner(
    app: &AppHandle,
    session_id: &str,
    kind: Option<&str>,
    trace: Option<&str>,
    state: NotificationPermissionState,
) {
    let state = serde_json::to_value(state)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default();
    let line = crate::notification_log::banner_line(
        &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        session_id,
        kind,
        trace,
        &state,
    );
    let written = crate::app_data::resolved_app_data_dir(app).and_then(|dir| {
        crate::notification_log::append(&dir.join("logs"), &line).map_err(|error| error.to_string())
    });
    if let Err(error) = written {
        eprintln!("agent status: could not log a notification: {error}");
    }
}

/// Shows an OS notification for a terminal pane. A click on it focuses the
/// app and names the pane in `terminal-notification-clicked`. `kind` and
/// `trace` name the reason of the banner for the log.
#[tauri::command]
pub fn terminal_notify(
    app: AppHandle,
    session_id: String,
    title: String,
    body: String,
    kind: Option<String>,
    trace: Option<String>,
) -> Result<(), String> {
    let title = clip(&title, MAX_TITLE_CHARS);
    if title.is_empty() {
        return Err("the notification needs a title".to_string());
    }
    deliver(
        app,
        session_id,
        title,
        clip(&body, MAX_BODY_CHARS),
        kind,
        trace,
    );
    Ok(())
}

#[cfg(all(desktop, not(windows)))]
fn clicked(app: &AppHandle, session_id: String) {
    use tauri::Emitter;
    if let Err(error) = crate::tray::show_main_window(app) {
        eprintln!("agent status: could not show the window: {error}");
    }
    let Some(announcement) = click_announcement(session_id) else {
        return;
    };
    if let Err(error) = app.emit(NOTIFICATION_CLICKED_EVENT, announcement) {
        eprintln!("agent status: could not announce a notification click: {error}");
    }
}

/// Connects the clicks on macOS banners to the window. The app setup calls it.
#[cfg(target_os = "macos")]
pub(crate) fn answer_clicks(app: &AppHandle) {
    let app = app.clone();
    crate::notification_center::answer_clicks(move |session_id| clicked(&app, session_id));
}

#[cfg(target_os = "macos")]
fn deliver(
    app: AppHandle,
    session_id: String,
    title: String,
    body: String,
    kind: Option<String>,
    trace: Option<String>,
) {
    std::thread::spawn(move || {
        // The first banner shows the macOS prompt and waits for the answer.
        let state = crate::notification_permission::request_state();
        record_banner(&app, &session_id, kind.as_deref(), trace.as_deref(), state);
        if !may_post(state) {
            return;
        }
        if let Err(error) = crate::notification_center::post(&title, &body, &session_id) {
            eprintln!("agent status: could not show a notification: {error}");
        }
    });
}

#[cfg(all(desktop, not(windows), not(target_os = "macos")))]
fn deliver(
    app: AppHandle,
    session_id: String,
    title: String,
    body: String,
    kind: Option<String>,
    trace: Option<String>,
) {
    std::thread::spawn(move || {
        record_banner(
            &app,
            &session_id,
            kind.as_deref(),
            trace.as_deref(),
            NotificationPermissionState::Unknown,
        );
        let shown = zbus::block_on(async {
            let connection = zbus::Connection::session().await?;
            super::linux_banner::show(&connection, &WAITERS, &title, &body).await
        });
        match shown {
            Ok(true) => clicked(&app, session_id),
            Ok(false) => {}
            Err(error) => eprintln!("agent status: could not show a notification: {error}"),
        }
    });
}

#[cfg(all(desktop, windows))]
fn deliver(
    app: AppHandle,
    session_id: String,
    title: String,
    body: String,
    kind: Option<String>,
    trace: Option<String>,
) {
    std::thread::spawn(move || {
        record_banner(
            &app,
            &session_id,
            kind.as_deref(),
            trace.as_deref(),
            NotificationPermissionState::Unknown,
        );
        if let Err(error) = notify_rust::Notification::new()
            .summary(&title)
            .body(&body)
            .show()
        {
            eprintln!("agent status: could not show a notification: {error}");
        }
    });
}

#[cfg(not(desktop))]
fn deliver(
    _app: AppHandle,
    _session_id: String,
    _title: String,
    _body: String,
    _kind: Option<String>,
    _trace: Option<String>,
) {
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn the_waiter_cap_sends_extra_banners_without_a_wait() {
        let slots = WaiterSlots::new(2);
        let first = slots.try_acquire();
        let second = slots.try_acquire();
        assert!(first.is_some());
        assert!(second.is_some());
        assert!(slots.try_acquire().is_none());
        drop(first);
        let third = slots.try_acquire();
        assert!(third.is_some());
        assert!(slots.try_acquire().is_none());
        drop(second);
        drop(third);
        assert_eq!(slots.used.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn long_text_is_clipped_on_a_character_boundary() {
        assert_eq!(clip("  short  ", 10), "short");
        assert_eq!(clip("ééééé", 3), "éé…");
        assert_eq!(
            clip(&"x".repeat(500), MAX_BODY_CHARS).chars().count(),
            MAX_BODY_CHARS
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_gets_no_banner_that_it_would_refuse() {
        for (state, posts) in [
            (NotificationPermissionState::Granted, true),
            (NotificationPermissionState::BannersOff, true),
            (NotificationPermissionState::Unknown, true),
            (NotificationPermissionState::Denied, false),
            (NotificationPermissionState::NotDetermined, false),
        ] {
            assert_eq!(may_post(state), posts, "{state:?}");
        }
    }

    #[test]
    fn a_banner_without_a_pane_announces_no_click() {
        assert!(click_announcement(String::new()).is_none());
        let announcement = click_announcement("terminal-1".to_string()).unwrap();
        assert_eq!(announcement.session_id, "terminal-1");
    }

    #[test]
    fn the_click_event_names_the_session() {
        let payload = serde_json::to_value(NotificationClicked {
            session_id: "terminal-1".to_string(),
        })
        .unwrap();
        assert_eq!(payload, serde_json::json!({ "sessionId": "terminal-1" }));
    }
}
