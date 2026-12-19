use std::sync::Mutex;

use serde::Deserialize;
use tauri::{AppHandle, Manager, Wry};

use crate::window::MAIN_WINDOW_LABEL;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BadgePresentationInput {
    pub badge_count: i64,
    pub badge_text: String,
    pub title: String,
    pub bounce: bool,
    pub flash: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadgePlatform {
    MacOS,
    Windows,
    Linux,
}

impl BadgePlatform {
    pub const fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOS
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BadgeAction {
    SetBadgeLabel(Option<String>),
    Bounce,
    SetTitle(String),
    SetFlash(bool),
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BadgeCache {
    last_badge_text: Option<String>,
    last_title: Option<String>,
    last_flash: Option<bool>,
}

impl BadgeCache {
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

// Pure dedup planner mirroring `computeBadgePresentation`
// (`src/shared/notifications/badge-presentation.ts`).
// On macOS, clearing must pass `None` (`set_badge_count(Some(0))` renders a red "0" via tao).
pub fn plan_badge_actions(
    platform: BadgePlatform,
    cache: &mut BadgeCache,
    input: &BadgePresentationInput,
) -> Vec<BadgeAction> {
    let mut actions = Vec::new();
    if platform == BadgePlatform::MacOS {
        if cache.last_badge_text.as_deref() != Some(input.badge_text.as_str()) {
            cache.last_badge_text = Some(input.badge_text.clone());
            let label = (!input.badge_text.is_empty()).then(|| input.badge_text.clone());
            actions.push(BadgeAction::SetBadgeLabel(label));
        }
        if input.bounce {
            actions.push(BadgeAction::Bounce);
        }
    }
    if cache.last_title.as_deref() != Some(input.title.as_str()) {
        cache.last_title = Some(input.title.clone());
        actions.push(BadgeAction::SetTitle(input.title.clone()));
    }
    if platform == BadgePlatform::Windows {
        if let Some(flash) = input.flash {
            if cache.last_flash != Some(flash) {
                cache.last_flash = Some(flash);
                actions.push(BadgeAction::SetFlash(flash));
            }
        }
    }
    actions
}

#[derive(Default)]
pub struct BadgePresenter {
    cache: Mutex<BadgeCache>,
}

impl BadgePresenter {
    pub fn reset(&self) {
        self.lock_cache().reset();
    }

    pub fn apply(&self, app: &AppHandle<Wry>, input: &BadgePresentationInput) {
        let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        let actions = {
            let mut cache = self.lock_cache();
            plan_badge_actions(BadgePlatform::current(), &mut cache, input)
        };
        for action in actions {
            match action {
                #[cfg(target_os = "macos")]
                BadgeAction::SetBadgeLabel(label) => {
                    let _ = window.set_badge_label(label);
                }
                #[cfg(target_os = "macos")]
                BadgeAction::Bounce => {
                    let _ = window
                        .request_user_attention(Some(tauri::UserAttentionType::Informational));
                }
                BadgeAction::SetTitle(title) => {
                    let _ = window.set_title(&title);
                }
                #[cfg(windows)]
                BadgeAction::SetFlash(flash) => {
                    let request = flash.then_some(tauri::UserAttentionType::Critical);
                    let _ = window.request_user_attention(request);
                }
                #[allow(unreachable_patterns)]
                _ => {}
            }
        }
    }

    fn lock_cache(&self) -> std::sync::MutexGuard<'_, BadgeCache> {
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(
        count: i64,
        text: &str,
        title: &str,
        bounce: bool,
        flash: Option<bool>,
    ) -> BadgePresentationInput {
        BadgePresentationInput {
            badge_count: count,
            badge_text: text.to_string(),
            title: title.to_string(),
            bounce,
            flash,
        }
    }

    #[test]
    fn deserializes_flat_camel_case_presentation() {
        let parsed: BadgePresentationInput = serde_json::from_value(serde_json::json!({
            "badgeCount": 0,
            "badgeText": "99+",
            "title": "(99+) Agent Studio",
            "bounce": true,
            "flash": null
        }))
        .expect("deserialize");
        assert_eq!(parsed.badge_count, 0);
        assert_eq!(parsed.badge_text, "99+");
        assert_eq!(parsed.flash, None);
    }

    #[test]
    fn macos_maps_99_plus_counts_and_clears_with_none() {
        let mut cache = BadgeCache::default();
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::MacOS,
                &mut cache,
                &input(3, "3", "(3) Agent Studio", true, None)
            ),
            vec![
                BadgeAction::SetBadgeLabel(Some("3".into())),
                BadgeAction::Bounce,
                BadgeAction::SetTitle("(3) Agent Studio".into()),
            ]
        );
        // >99: badgeCount is 0 and badgeText is "99+".
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::MacOS,
                &mut cache,
                &input(0, "99+", "(99+) Agent Studio", false, None)
            ),
            vec![
                BadgeAction::SetBadgeLabel(Some("99+".into())),
                BadgeAction::SetTitle("(99+) Agent Studio".into()),
            ]
        );
        // Unchanged badgeText + title -> no native calls.
        assert!(plan_badge_actions(
            BadgePlatform::MacOS,
            &mut cache,
            &input(0, "99+", "(99+) Agent Studio", false, None)
        )
        .is_empty());
        // Clearing uses None, never Some("0").
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::MacOS,
                &mut cache,
                &input(0, "", "Agent Studio", false, None)
            ),
            vec![
                BadgeAction::SetBadgeLabel(None),
                BadgeAction::SetTitle("Agent Studio".into()),
            ]
        );
        cache.reset();
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::MacOS,
                &mut cache,
                &input(0, "", "Agent Studio", false, None)
            ),
            vec![
                BadgeAction::SetBadgeLabel(None),
                BadgeAction::SetTitle("Agent Studio".into()),
            ]
        );
    }

    #[test]
    fn windows_flash_is_tri_state_and_linux_only_sets_title() {
        let mut cache = BadgeCache::default();
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::Windows,
                &mut cache,
                &input(2, "", "(2) Agent Studio", false, None)
            ),
            vec![BadgeAction::SetTitle("(2) Agent Studio".into())]
        );
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::Windows,
                &mut cache,
                &input(2, "", "(2) Agent Studio", false, Some(true))
            ),
            vec![BadgeAction::SetFlash(true)]
        );
        assert!(plan_badge_actions(
            BadgePlatform::Windows,
            &mut cache,
            &input(2, "", "(2) Agent Studio", false, None)
        )
        .is_empty());
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::Windows,
                &mut cache,
                &input(0, "", "Agent Studio", false, Some(false))
            ),
            vec![
                BadgeAction::SetTitle("Agent Studio".into()),
                BadgeAction::SetFlash(false),
            ]
        );
        let mut linux_cache = BadgeCache::default();
        assert_eq!(
            plan_badge_actions(
                BadgePlatform::Linux,
                &mut linux_cache,
                &input(5, "", "(5) Agent Studio", true, Some(true))
            ),
            vec![BadgeAction::SetTitle("(5) Agent Studio".into())]
        );
    }
}
