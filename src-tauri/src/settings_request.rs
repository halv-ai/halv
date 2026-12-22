//! A request to open Settings that comes from outside the page.
//!
//! The macOS app menu works before the page listens for events. The request
//! stays here until the page takes it, so an early Cmd+Comma is not lost.

use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
pub struct SettingsRequest(AtomicBool);

impl SettingsRequest {
    #[cfg(any(target_os = "macos", test))]
    pub fn make(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    fn take(&self) -> bool {
        self.0.swap(false, Ordering::SeqCst)
    }
}

/// True while the keyboard shortcuts panel is open. The Settings item then has
/// no key, because the menu would take the key that the panel records.
#[derive(Default)]
pub struct SettingsShortcutPause(AtomicBool);

impl SettingsShortcutPause {
    #[cfg(any(target_os = "macos", test))]
    pub fn is_on(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    /// True when the value changed.
    fn set(&self, on: bool) -> bool {
        self.0.swap(on, Ordering::SeqCst) != on
    }
}

/// True one time for each request. The page then opens Settings.
#[tauri::command]
pub fn app_take_settings_request(request: tauri::State<'_, SettingsRequest>) -> bool {
    request.take()
}

/// The keyboard shortcuts panel pauses the key of the Settings item while it
/// is open. Only macOS has the item.
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub fn app_pause_settings_shortcut(
    app: tauri::AppHandle,
    pause: tauri::State<'_, SettingsShortcutPause>,
    preferences: tauri::State<'_, crate::preferences::PreferencesManager>,
    paused: bool,
) -> Result<(), String> {
    if !pause.set(paused) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    crate::app_menu::apply_saved_shortcuts(&app, &preferences.get()?.keyboard_shortcuts)
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_waits_for_the_page_and_is_taken_one_time() {
        let request = SettingsRequest::default();
        assert!(!request.take());
        request.make();
        assert!(request.take());
        assert!(!request.take());
    }

    #[test]
    fn the_pause_of_the_shortcut_goes_on_and_off() {
        let pause = SettingsShortcutPause::default();
        assert!(!pause.is_on());
        assert!(!pause.set(false));
        assert!(pause.set(true));
        assert!(pause.is_on());
        assert!(pause.set(false));
        assert!(!pause.is_on());
    }
}
