use std::path::Path;
use std::sync::Arc;

use super::{Phase, VoiceManager};

impl VoiceManager {
    pub(crate) fn prewarm_if_used(&self, studio_home: &Path) {
        let marker = studio_home.join("voice-used");
        if marker.is_file() {
            self.prewarm_once();
        } else {
            self.lock_inner().first_use_marker = Some(marker);
        }
    }

    pub(super) fn prewarm_once(&self) {
        self.prewarm.call_once(|| {
            let engine = Arc::clone(&self.engine);
            let (config, recording) = {
                let inner = self.lock_inner();
                (
                    inner.model_config.clone(),
                    matches!(inner.phase, Phase::Recording(_)),
                )
            };
            let _ = std::thread::Builder::new()
                .name("voice-prewarm".into())
                .spawn(move || {
                    if recording {
                        request_interactive_performance();
                    }
                    engine.prewarm(&config);
                });
        });
    }
}

pub(super) fn request_interactive_performance() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadInformation, ThreadPowerThrottling,
            THREAD_POWER_THROTTLING_CURRENT_VERSION, THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            THREAD_POWER_THROTTLING_STATE,
        };

        let policy = THREAD_POWER_THROTTLING_STATE {
            Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: 0,
        };
        unsafe {
            SetThreadInformation(
                GetCurrentThread(),
                ThreadPowerThrottling,
                std::ptr::from_ref(&policy).cast(),
                std::mem::size_of_val(&policy) as u32,
            );
        }
    }
}
