use std::path::Path;
use std::ptr::NonNull;
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_foundation::{NSBundle, NSError};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNNotificationSettings, UNUserNotificationCenter,
};

const SETTINGS_TIMEOUT: Duration = Duration::from_secs(5);
// Long enough for a user to read and answer the system prompt; never blocks the main thread
// because callers run this inside `spawn_blocking`.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

// `UNUserNotificationCenter::currentNotificationCenter()` raises an ObjC exception (aborting the
// process) in an unbundled process (`cargo test`, `tauri dev`), so never touch it there.
fn is_bundled_app() -> bool {
    let bundle = NSBundle::mainBundle();
    bundle.bundleIdentifier().is_some()
        && Path::new(&bundle.bundlePath().to_string())
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
}

pub(super) fn map_authorization_status(status: UNAuthorizationStatus) -> &'static str {
    match status {
        UNAuthorizationStatus::Authorized
        | UNAuthorizationStatus::Provisional
        | UNAuthorizationStatus::Ephemeral => "granted",
        UNAuthorizationStatus::Denied => "denied",
        _ => "default",
    }
}

pub(super) fn permission() -> &'static str {
    if !is_bundled_app() {
        return "granted";
    }
    let (tx, rx) = mpsc::sync_channel(1);
    let handler = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        // SAFETY: the system passes a valid, live `UNNotificationSettings` for the block's duration.
        let status = unsafe { settings.as_ref() }.authorizationStatus();
        let _ = tx.send(status);
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .getNotificationSettingsWithCompletionHandler(&handler);
    rx.recv_timeout(SETTINGS_TIMEOUT)
        .map(map_authorization_status)
        .unwrap_or("default")
}

pub(super) fn request_permission() -> &'static str {
    if !is_bundled_app() {
        return "granted";
    }
    // macOS only shows the prompt once; re-requesting after a decision is a no-op.
    let current = permission();
    if current != "default" {
        return current;
    }
    let (tx, rx) = mpsc::sync_channel(1);
    let handler = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        let _ = tx.send((granted.as_bool(), error.is_null()));
    });
    let options = UNAuthorizationOptions::Alert
        | UNAuthorizationOptions::Sound
        | UNAuthorizationOptions::Badge;
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(options, &handler);
    match rx.recv_timeout(REQUEST_TIMEOUT) {
        Ok((true, true)) => "granted",
        Ok((false, true)) => "denied",
        _ => permission(),
    }
}
