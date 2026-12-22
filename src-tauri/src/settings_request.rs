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

/// True one time for each request. The page then opens Settings.
#[tauri::command]
pub fn app_take_settings_request(request: tauri::State<'_, SettingsRequest>) -> bool {
    request.take()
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
}
