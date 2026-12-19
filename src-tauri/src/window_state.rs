use std::sync::atomic::{AtomicBool, Ordering};

// Renderer-reported focus/visibility (`document.hasFocus()`, `visibilityState !== 'hidden'`).
// Non-boolean reports leave the previous values unchanged, as filtered by
// `host_report_window_focus` (`src-tauri/src/commands.rs:288-301`).
#[derive(Debug)]
pub struct WindowFocusState {
    renderer_focused: AtomicBool,
    renderer_visible: AtomicBool,
}

impl Default for WindowFocusState {
    fn default() -> Self {
        Self {
            renderer_focused: AtomicBool::new(true),
            renderer_visible: AtomicBool::new(true),
        }
    }
}

impl WindowFocusState {
    pub fn report(&self, focused: Option<bool>, visible: Option<bool>) {
        if let Some(focused) = focused {
            self.renderer_focused.store(focused, Ordering::SeqCst);
        }
        if let Some(visible) = visible {
            self.renderer_visible.store(visible, Ordering::SeqCst);
        }
    }

    pub fn reset(&self) {
        self.report(Some(true), Some(true));
    }

    pub fn snapshot(&self) -> (bool, bool) {
        (
            self.renderer_focused.load(Ordering::SeqCst),
            self.renderer_visible.load(Ordering::SeqCst),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updates_only_provided_fields_and_resets_on_recreate() {
        let state = WindowFocusState::default();
        assert_eq!(state.snapshot(), (true, true));
        state.report(Some(false), None);
        assert_eq!(state.snapshot(), (false, true));
        state.report(None, Some(false));
        assert_eq!(state.snapshot(), (false, false));
        state.reset();
        assert_eq!(state.snapshot(), (true, true));
    }
}
