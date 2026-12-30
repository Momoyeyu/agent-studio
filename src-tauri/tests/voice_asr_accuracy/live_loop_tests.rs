use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_studio_lib::voice::types::{VoiceError, VoiceModelConfig};
use agent_studio_lib::voice::VoiceEngine;

use super::live_loop::{run_live_loop, LiveLoopOptions, RecordingEngine};

fn amplitude_speech(seconds: usize) -> Vec<f32> {
    const FRAME: usize = 1_600;
    (0..seconds * 10)
        .flat_map(|i| {
            let amplitude = if i % 3 == 2 { 0.1_f32 } else { 0.003_162_3 };
            std::iter::repeat_n(amplitude, FRAME)
        })
        .collect()
}

struct MockInner {
    partial_calls: AtomicUsize,
    prewarm_calls: AtomicUsize,
}

impl VoiceEngine for MockInner {
    fn transcribe(&self, _c: &VoiceModelConfig, _s: &[f32]) -> Result<String, VoiceError> {
        std::thread::sleep(Duration::from_millis(10));
        Ok("最终".to_string())
    }
    fn prewarm(&self, _c: &VoiceModelConfig) {
        self.prewarm_calls.fetch_add(1, Ordering::SeqCst);
    }
    fn try_transcribe(
        &self,
        _c: &VoiceModelConfig,
        _s: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        let n = self.partial_calls.fetch_add(1, Ordering::SeqCst);
        if n.is_multiple_of(2) {
            Ok(None)
        } else {
            Ok(Some("部分".to_string()))
        }
    }
}

#[test]
fn recording_engine_counts_attempts_skips_completions_and_delegates_nonblocking() {
    let inner = Arc::new(MockInner {
        partial_calls: AtomicUsize::new(0),
        prewarm_calls: AtomicUsize::new(0),
    });
    let (wrapper, stats) = RecordingEngine::new(inner.clone());
    let cfg = VoiceModelConfig::in_dir(std::path::PathBuf::from("/nonexistent"));
    wrapper.prewarm(&cfg);
    assert_eq!(inner.prewarm_calls.load(Ordering::SeqCst), 1);
    assert_eq!(wrapper.try_transcribe(&cfg, &[0.0; 4000]).unwrap(), None);
    assert_eq!(
        wrapper.try_transcribe(&cfg, &[0.0; 8000]).unwrap(),
        Some("部分".to_string())
    );
    let final_text = wrapper.transcribe(&cfg, &[0.0; 4000]).unwrap();
    assert_eq!(final_text, "最终");
    let s = stats.lock().unwrap_or_else(|e| e.into_inner()).clone();
    assert_eq!(s.partial_attempts, 2);
    assert_eq!(s.partial_busy_skips, 1);
    assert_eq!(s.partial_completed, 1);
    assert_eq!(s.last_partial_decoded_samples, 8000);
    assert_eq!(s.final_calls, 1);
    assert!(s.partial_decode_ms_sum < 5); // non-blocking inner calls did not block on sleep
}

#[test]
fn recording_engine_forwards_create_speech_detector_to_inner() {
    use agent_studio_lib::voice::SpeechDetector;

    struct MarkerDetector;
    impl SpeechDetector for MarkerDetector {
        fn accept(&mut self, _start: usize, _samples: &[f32]) -> bool {
            true
        }
        fn finish(&mut self) -> bool {
            true
        }
        fn backend(&self) -> &'static str {
            "marker"
        }
        fn summary(&self) -> String {
            String::new()
        }
    }

    struct VadInner;
    impl VoiceEngine for VadInner {
        fn transcribe(&self, _c: &VoiceModelConfig, _s: &[f32]) -> Result<String, VoiceError> {
            Ok(String::new())
        }
        fn create_speech_detector(&self, _c: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
            Some(Box::new(MarkerDetector))
        }
    }

    let cfg = VoiceModelConfig::in_dir(std::path::PathBuf::from("/nonexistent"));
    let (wrapper, _) = RecordingEngine::new(Arc::new(VadInner));
    let detector = wrapper
        .create_speech_detector(&cfg)
        .expect("wrapper must forward the inner detector");
    assert_eq!(detector.backend(), "marker");
    let (no_vad, _) = RecordingEngine::new(Arc::new(MockInner {
        partial_calls: AtomicUsize::new(0),
        prewarm_calls: AtomicUsize::new(0),
    }));
    assert!(no_vad.create_speech_detector(&cfg).is_none());
}

struct SeqPartialInner {
    calls: AtomicUsize,
}

impl VoiceEngine for SeqPartialInner {
    fn transcribe(&self, _c: &VoiceModelConfig, _s: &[f32]) -> Result<String, VoiceError> {
        std::thread::sleep(Duration::from_millis(15));
        Ok("最终确认文本".to_string())
    }
    fn prewarm(&self, _c: &VoiceModelConfig) {}
    fn try_transcribe(
        &self,
        _c: &VoiceModelConfig,
        _s: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(15));
        let text = match n {
            0 => "你",
            1 => "",
            _ => "你好",
        };
        Ok(Some(text.to_string()))
    }
}

#[test]
fn live_loop_records_empty_partial_transitions_and_stop_join_without_stale_events() {
    let inner = Arc::new(SeqPartialInner {
        calls: AtomicUsize::new(0),
    });
    let samples = amplitude_speech(8);
    let options = LiveLoopOptions {
        pace: Duration::from_millis(30),
        feed_limit_samples: None,
        wait_min_partial_decodes: 3,
        extra_wait_after_feed_ms: 0,
        max_wait_ms: 6_000,
    };
    let report = run_live_loop(inner, samples, 0, options);
    assert_eq!(report.stop_error, None);
    assert!(
        !report.wait_deadline_hit,
        "must reach 3 partial decodes before deadline"
    );
    assert_eq!(report.stale_recording_events_after_terminal, 0);
    let texts = &report.partial_texts;
    let empty_pos = texts
        .iter()
        .position(|t| t.is_empty())
        .expect("empty partial must be recorded");
    assert!(
        empty_pos > 0,
        "initial start event must not be counted as to_empty"
    );
    assert!(texts[empty_pos - 1] == "你");
    assert!(texts[empty_pos + 1] == "你好");
    assert_eq!(report.sequence.to_empty_count, 1);
    assert!(report.engine_stats.partial_completed >= 3);
    assert_eq!(report.engine_stats.final_calls, 1);
    assert!(report.stop_decode_ms >= 10);
    assert!(report.stop_wall_ms >= report.stop_decode_ms);
    assert_eq!(
        report.stop_join_and_overhead_ms,
        report.stop_wall_ms - report.stop_decode_ms
    );
}

#[test]
fn immediate_stop_mode_uses_sample_limit_without_700ms_pre_stop_sleep() {
    let inner = Arc::new(MockInner {
        partial_calls: AtomicUsize::new(0),
        prewarm_calls: AtomicUsize::new(0),
    });
    let samples = amplitude_speech(5);
    let t0 = Instant::now();
    let report = run_live_loop(
        inner,
        samples,
        0,
        LiveLoopOptions {
            pace: Duration::ZERO,
            feed_limit_samples: Some(32_000), // exactly 2 s of audio
            wait_min_partial_decodes: 0,
            extra_wait_after_feed_ms: 0,
            max_wait_ms: 3_000,
        },
    );
    assert!(t0.elapsed() < Duration::from_millis(1_500));
    assert!(!report.wait_deadline_hit);
    assert_eq!(report.pre_stop_audio_buffered_samples, 32_000);
    assert_eq!(
        report.pre_stop_audio_buffered_samples,
        report.feed_limit_samples
    );
    assert_eq!(report.stop_error, None);
}
