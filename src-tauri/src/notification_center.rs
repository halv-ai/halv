//! The macOS notification center of Halv.
//!
//! macOS has two notification APIs: `UNUserNotificationCenter` and the old
//! `NSUserNotificationCenter`. It accepts only one of them from a process.
//! After a process opens the first one, macOS refuses the other one with
//! "You can't mix modern clients with legacy clients", and no banner shows.
//! Halv reads its permission through `UNUserNotificationCenter`, so it also
//! sends, removes, and answers its banners there. Do not add a crate that
//! uses the old API to the macOS build. `notify-rust` is such a crate.
//!
//! The framework raises an exception in a process without an app bundle, so
//! each public function does nothing in a dev build.

use block2::{DynBlock, RcBlock};
use objc2::{
    define_class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject},
    AnyThread, DefinedClass,
};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
    UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
    UNNotificationRequest, UNNotificationResponse, UNNotificationSettings,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::{
    path::Path,
    ptr::NonNull,
    sync::{mpsc, Mutex, PoisonError},
    time::Duration,
};

/// The framework answers within milliseconds. This bound keeps a stuck
/// answer from holding a thread.
const ANSWER_WAIT: Duration = Duration::from_secs(3);
/// The prompt waits for the user. This bound ends a prompt that nobody
/// answers.
const PROMPT_WAIT: Duration = Duration::from_secs(120);
/// Halv leaves at most this many banners in Notification Center.
const MAX_DELIVERED: usize = 16;
/// A trim keeps this many banners, so not every new banner needs a trim.
const DELIVERED_AFTER_TRIM: usize = 12;
/// The key of the pane id in the `userInfo` of a banner.
const SESSION_KEY: &str = "sessionId";

/// Two banners at the same time must not trim the same list.
static POST_LOCK: Mutex<()> = Mutex::new(());

type ClickHandler = Box<dyn Fn(String) + Send + Sync>;

/// True when the executable sits inside a `.app` bundle.
fn runs_from_app_bundle(executable: &Path) -> bool {
    executable
        .ancestors()
        .skip(1)
        .any(|ancestor| ancestor.extension().is_some_and(|ext| ext == "app"))
}

fn center() -> Option<Retained<UNUserNotificationCenter>> {
    std::env::current_exe()
        .is_ok_and(|executable| runs_from_app_bundle(&executable))
        .then(UNUserNotificationCenter::currentNotificationCenter)
}

/// Returns `(authorizationStatus, alertStyle)`, or `None` without an answer.
pub(crate) fn read_settings() -> Option<(isize, isize)> {
    let center = center()?;
    let (sender, receiver) = mpsc::channel();
    let handler = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        // SAFETY: The settings are alive for the length of this call.
        let settings = unsafe { settings.as_ref() };
        let _ = sender.send((settings.authorizationStatus().0, settings.alertStyle().0));
    });
    center.getNotificationSettingsWithCompletionHandler(&handler);
    receiver.recv_timeout(ANSWER_WAIT).ok()
}

/// Shows the macOS prompt and waits for the answer.
pub(crate) fn request_authorization() {
    let Some(center) = center() else {
        return;
    };
    let (sender, receiver) = mpsc::channel();
    let handler = RcBlock::new(move |_granted: Bool, _error: *mut NSError| {
        let _ = sender.send(());
    });
    center.requestAuthorizationWithOptions_completionHandler(
        UNAuthorizationOptions::Sound | UNAuthorizationOptions::Alert,
        &handler,
    );
    let _ = receiver.recv_timeout(PROMPT_WAIT);
}

/// Sends one banner. A click on it gives `session_id` to the handler of
/// `answer_clicks`. It waits for macOS, so call it off the main thread.
pub(crate) fn post(title: &str, body: &str, session_id: &str) -> Result<(), String> {
    let center = center().ok_or("a build without an app bundle cannot show banners")?;
    let _guard = POST_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    autoreleasepool(|_| {
        trim_delivered(&center);
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        let info = NSDictionary::from_retained_objects(
            &[&*NSString::from_str(SESSION_KEY)],
            &[NSString::from_str(session_id)],
        );
        // SAFETY: The dictionary holds only strings, which are property list
        // values.
        unsafe { content.setUserInfo(info.cast_unchecked()) };
        // A request with a used identifier replaces the older banner.
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&uuid::Uuid::new_v4().to_string()),
            &content,
            None,
        );
        let (sender, receiver) = mpsc::channel();
        let handler = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: The error is null or alive for the length of this call.
            let error = unsafe { error.as_ref() };
            let _ = sender.send(error.map(|error| error.localizedDescription().to_string()));
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&handler));
        match receiver.recv_timeout(ANSWER_WAIT) {
            Ok(None) => Ok(()),
            Ok(Some(error)) => Err(error),
            Err(_) => Err("macOS did not answer".to_string()),
        }
    })
}

/// Removes the oldest delivered banners when Halv has too many of them.
fn trim_delivered(center: &UNUserNotificationCenter) {
    let (sender, receiver) = mpsc::channel();
    let handler = RcBlock::new(move |delivered: NonNull<NSArray<UNNotification>>| {
        // SAFETY: The list is alive for the length of this call.
        let delivered = unsafe { delivered.as_ref() };
        let banners = delivered
            .iter()
            .map(|banner| {
                (
                    banner.date().timeIntervalSince1970(),
                    banner.request().identifier().to_string(),
                )
            })
            .collect::<Vec<_>>();
        let _ = sender.send(banners);
    });
    center.getDeliveredNotificationsWithCompletionHandler(&handler);
    let old = old_banners(receiver.recv_timeout(ANSWER_WAIT).unwrap_or_default());
    if old.is_empty() {
        return;
    }
    let identifiers = old
        .iter()
        .map(|identifier| NSString::from_str(identifier))
        .collect::<Vec<_>>();
    center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&identifiers));
}

/// Picks the banners that a trim removes from `(delivery time, identifier)`.
fn old_banners(mut banners: Vec<(f64, String)>) -> Vec<String> {
    if banners.len() < MAX_DELIVERED {
        return Vec::new();
    }
    banners.sort_by(|left, right| left.0.total_cmp(&right.0));
    banners.truncate(banners.len() - DELIVERED_AFTER_TRIM);
    banners
        .into_iter()
        .map(|(_, identifier)| identifier)
        .collect()
}

struct DelegateIvars {
    on_click: ClickHandler,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and the class does
    // not implement Drop.
    #[unsafe(super(NSObject))]
    #[name = "HalvNotificationDelegate"]
    #[ivars = DelegateIvars]
    struct Delegate;

    // SAFETY: NSObjectProtocol has no safety requirements.
    unsafe impl NSObjectProtocol for Delegate {}

    // SAFETY: Both methods have the signature of the protocol.
    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        /// macOS asks this only while Halv is in front. The banner then goes
        /// to Notification Center and does not show, because the
        /// "background" setting promises no banner over Halv.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion.call((UNNotificationPresentationOptions::List,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion: &DynBlock<dyn Fn()>,
        ) {
            // SAFETY: The framework defines this constant string.
            let default_action = unsafe { UNNotificationDefaultActionIdentifier };
            if response.actionIdentifier().isEqualToString(default_action) {
                let content = response.notification().request().content();
                (self.ivars().on_click)(session_id(&content.userInfo()));
            }
            completion.call(());
        }
    }
);

/// Reads the pane id of a banner. A banner without one gives an empty id.
fn session_id(info: &NSDictionary) -> String {
    info.objectForKey(&NSString::from_str(SESSION_KEY))
        .and_then(|value| value.downcast::<NSString>().ok())
        .map(|value| value.to_string())
        .unwrap_or_default()
}

/// Calls `on_click` with the pane id of each banner that the user clicks. A
/// banner that the user clears calls nothing. Call it before the launch
/// ends, or macOS drops the click that started Halv.
pub(crate) fn answer_clicks(on_click: impl Fn(String) + Send + Sync + 'static) {
    let Some(center) = center() else {
        return;
    };
    let delegate = Delegate::alloc().set_ivars(DelegateIvars {
        on_click: Box::new(on_click),
    });
    // SAFETY: `init` of NSObject takes no argument and returns the object.
    let delegate: Retained<Delegate> = unsafe { msg_send![super(delegate), init] };
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The center keeps only a weak reference, and the app needs the delegate
    // until it quits.
    std::mem::forget(delegate);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn banners(count: usize) -> Vec<(f64, String)> {
        (0..count)
            .map(|index| (index as f64, format!("banner-{index}")))
            .collect()
    }

    #[test]
    fn only_a_process_inside_an_app_bundle_may_call_the_framework() {
        let bundled = PathBuf::from("/Applications/Halv.app/Contents/MacOS/halv");
        let dev = PathBuf::from("/Users/dev/halv/src-tauri/target/debug/halv");
        let app_named_file = PathBuf::from("/Users/dev/tools/halv.app");
        assert!(runs_from_app_bundle(&bundled));
        assert!(!runs_from_app_bundle(&dev));
        // A binary that is itself named x.app is not inside a bundle.
        assert!(!runs_from_app_bundle(&app_named_file));
    }

    #[test]
    fn a_process_outside_a_bundle_never_reaches_the_framework() {
        // The test binary runs from target/. A framework call raises an
        // exception there and ends the test process.
        assert_eq!(read_settings(), None);
        request_authorization();
        answer_clicks(|_| {});
        assert!(post("title", "body", "pane-1").is_err());
    }

    #[test]
    fn a_trim_starts_at_the_limit_and_removes_the_oldest_banners() {
        assert!(old_banners(banners(MAX_DELIVERED - 1)).is_empty());
        let mut full = banners(MAX_DELIVERED);
        full.reverse();
        assert_eq!(
            old_banners(full),
            ["banner-0", "banner-1", "banner-2", "banner-3"]
        );
        assert_eq!(
            old_banners(banners(40)).len(),
            40 - DELIVERED_AFTER_TRIM,
            "banners of an earlier run also count"
        );
    }

    #[test]
    fn a_banner_keeps_its_pane_id() {
        let info = NSDictionary::from_retained_objects(
            &[&*NSString::from_str(SESSION_KEY)],
            &[NSString::from_str("terminal-1")],
        );
        // SAFETY: Each key and each value of the dictionary is an object.
        assert_eq!(session_id(unsafe { info.cast_unchecked() }), "terminal-1");
        assert_eq!(session_id(&NSDictionary::new()), "");
    }
}
