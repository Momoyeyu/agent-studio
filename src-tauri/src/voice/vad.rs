use std::sync::{Arc, Mutex, MutexGuard};

use sherpa_onnx::{SileroVadModelConfig, VadModelConfig, VoiceActivityDetector};

use super::capture::{LiveSpeechGate, MIN_SPEECH_DYNAMIC_DB, MIN_SPEECH_FRAME_DBFS};
use super::types::{VoiceModelConfig, DEFAULT_SAMPLE_RATE};

// Silero VAD v5 at 16 kHz consumes exact 512-sample (32 ms) windows; sherpa-onnx mis-computes its
// recurrent state on any other chunk length, so `ChunkedVad` re-frames arbitrary callback sizes.
pub(super) const SILERO_WINDOW_SAMPLES: usize = 512;
// Tuned with `tests/voice_asr_accuracy` (D7) against the bundled SenseVoiceSmall model: 0.35
// matched 0.50 on every non-speech and quiet-recall case, while 0.25 let a -35 dB melodic sweep
// emit false partials. 0.50 is also Silero's upstream default.
const SILERO_THRESHOLD: f32 = 0.5;
const SILERO_MIN_SILENCE_SECONDS: f32 = 0.3;
const SILERO_MIN_SPEECH_SECONDS: f32 = 0.1;
const SILERO_MAX_SPEECH_SECONDS: f32 = 30.0;
const VAD_BUFFER_SECONDS: f32 = 30.0;
const VAD_NUM_THREADS: i32 = 1;

// One detector per recording session, shared by the live partial loop (`accept`) and the Stop
// gate (`finish`). `samples` passed to `accept` is always a prefix of the whole recording, so
// callers may hand over the growing buffer repeatedly without duplicating work.
pub trait SpeechDetector: Send {
    fn accept(&mut self, samples: &[f32]) -> bool;

    fn finish(&mut self) -> bool;

    fn backend(&self) -> &'static str;

    fn summary(&self) -> String;
}

pub(super) type SharedDetector = Arc<Mutex<Box<dyn SpeechDetector>>>;

pub(super) fn lock_detector(detector: &SharedDetector) -> MutexGuard<'_, Box<dyn SpeechDetector>> {
    detector
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Fixed-window scorer behind `ChunkedVad`; abstracted so 512-sample framing is testable without
// loading an ONNX model.
pub(super) trait WindowVad: Send {
    fn accept_window(&mut self, window: &[f32]) -> bool;

    fn finish(&mut self) -> bool;
}

pub(super) struct ChunkedVad<V: WindowVad> {
    vad: V,
    window: [f32; SILERO_WINDOW_SAMPLES],
    filled: usize,
    fed_samples: usize,
    pub(super) windows: usize,
    heard_speech: bool,
}

impl<V: WindowVad> ChunkedVad<V> {
    pub(super) fn new(vad: V) -> Self {
        Self {
            vad,
            window: [0.0; SILERO_WINDOW_SAMPLES],
            filled: 0,
            fed_samples: 0,
            windows: 0,
            heard_speech: false,
        }
    }

    pub(super) fn accept(&mut self, samples: &[f32]) -> bool {
        if self.heard_speech || samples.len() <= self.fed_samples {
            return self.heard_speech;
        }
        let mut pending = &samples[self.fed_samples..];
        self.fed_samples = samples.len();
        while !pending.is_empty() && !self.heard_speech {
            let take = (SILERO_WINDOW_SAMPLES - self.filled).min(pending.len());
            self.window[self.filled..self.filled + take].copy_from_slice(&pending[..take]);
            self.filled += take;
            pending = &pending[take..];
            if self.filled == SILERO_WINDOW_SAMPLES {
                self.push_window();
            }
        }
        self.heard_speech
    }

    pub(super) fn finish(&mut self) -> bool {
        if self.filled > 0 {
            self.window[self.filled..].fill(0.0);
            self.push_window();
        }
        self.heard_speech = self.heard_speech || self.vad.finish();
        self.heard_speech
    }

    fn push_window(&mut self) {
        self.windows += 1;
        self.heard_speech = self.vad.accept_window(&self.window);
        self.filled = 0;
    }
}

struct SileroWindowVad {
    detector: VoiceActivityDetector,
}

impl WindowVad for SileroWindowVad {
    // `detected()` covers ongoing speech; a queued segment covers speech that just closed. Drain
    // the queue each window so long recordings stay bounded.
    fn accept_window(&mut self, window: &[f32]) -> bool {
        self.detector.accept_waveform(window);
        let speech = self.detector.detected() || !self.detector.is_empty();
        self.detector.clear();
        speech
    }

    fn finish(&mut self) -> bool {
        self.detector.flush();
        let speech = self.detector.detected() || !self.detector.is_empty();
        self.detector.clear();
        speech
    }
}

pub(super) struct SileroVadDetector {
    inner: ChunkedVad<SileroWindowVad>,
}

impl SileroVadDetector {
    pub(super) fn create(config: &VoiceModelConfig) -> Option<Self> {
        if config.sample_rate != DEFAULT_SAMPLE_RATE {
            return None;
        }
        // `VadModelConfig::default()` zeroes every numeric field, so every Silero parameter is
        // set explicitly here.
        let vad_config = VadModelConfig {
            silero_vad: SileroVadModelConfig {
                model: Some(config.vad_path().to_string_lossy().into_owned()),
                threshold: SILERO_THRESHOLD,
                min_silence_duration: SILERO_MIN_SILENCE_SECONDS,
                min_speech_duration: SILERO_MIN_SPEECH_SECONDS,
                window_size: SILERO_WINDOW_SAMPLES as i32,
                max_speech_duration: SILERO_MAX_SPEECH_SECONDS,
            },
            sample_rate: config.sample_rate as i32,
            num_threads: VAD_NUM_THREADS,
            provider: Some(config.provider.clone()),
            debug: false,
            ..VadModelConfig::default()
        };
        let detector = VoiceActivityDetector::create(&vad_config, VAD_BUFFER_SECONDS)?;
        Some(Self {
            inner: ChunkedVad::new(SileroWindowVad { detector }),
        })
    }
}

impl SpeechDetector for SileroVadDetector {
    fn accept(&mut self, samples: &[f32]) -> bool {
        self.inner.accept(samples)
    }

    fn finish(&mut self) -> bool {
        self.inner.finish()
    }

    fn backend(&self) -> &'static str {
        "silero"
    }

    fn summary(&self) -> String {
        let min_speech_ms = (SILERO_MIN_SPEECH_SECONDS * 1_000.0).round() as u32;
        format!(
            "threshold={SILERO_THRESHOLD:.2} min_speech_ms={min_speech_ms} windows={}",
            self.inner.windows,
        )
    }
}

// Model-free fallback: the 100 ms frame-percentile energy heuristic. Unlike Silero, this gate is
// not latched — a brief loud burst followed by steady room tone releases back to non-speech.
#[derive(Default)]
pub(super) struct EnergySpeechDetector {
    gate: LiveSpeechGate,
    is_speech: bool,
}

impl SpeechDetector for EnergySpeechDetector {
    fn accept(&mut self, samples: &[f32]) -> bool {
        self.is_speech = self.gate.detect(samples);
        self.is_speech
    }

    fn finish(&mut self) -> bool {
        self.is_speech
    }

    fn backend(&self) -> &'static str {
        "energy"
    }

    fn summary(&self) -> String {
        format!("frame_dbfs>={MIN_SPEECH_FRAME_DBFS:.0} dynamic_db>={MIN_SPEECH_DYNAMIC_DB:.0}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Deterministic stand-in for Silero: flags any window whose mean |sample| crosses `level`.
    #[derive(Default)]
    struct LevelWindowVad {
        level: f32,
        seen: Vec<Vec<f32>>,
        flushed_speech: bool,
    }

    impl WindowVad for LevelWindowVad {
        fn accept_window(&mut self, window: &[f32]) -> bool {
            assert_eq!(window.len(), SILERO_WINDOW_SAMPLES);
            self.seen.push(window.to_vec());
            let energy: f32 = window.iter().map(|s| s.abs()).sum::<f32>() / window.len() as f32;
            energy >= self.level
        }

        fn finish(&mut self) -> bool {
            self.flushed_speech
        }
    }

    fn run_split(splits: &[usize]) -> (bool, usize, Vec<Vec<f32>>) {
        let audio: Vec<f32> = (0..4_000).map(|i| ((i % 97) as f32) / 400.0).collect();
        let mut vad = ChunkedVad::new(LevelWindowVad {
            level: 1.0,
            ..LevelWindowVad::default()
        });
        let mut offset = 0;
        for length in splits.iter().copied().cycle() {
            if offset >= audio.len() {
                break;
            }
            let end = (offset + length).min(audio.len());
            vad.accept(&audio[..end]);
            // Re-feeding the same prefix (busy-engine retry) must be a no-op.
            vad.accept(&audio[..end]);
            offset = end;
        }
        let decision = vad.finish();
        let windows = vad.windows;
        (decision, windows, vad.vad.seen)
    }

    #[test]
    fn arbitrary_chunk_splits_produce_identical_512_sample_windows() {
        let baseline = run_split(&[4_000]);
        assert_eq!(baseline.1, 4_000_usize.div_ceil(SILERO_WINDOW_SAMPLES));
        for splits in [
            vec![1],
            vec![1_599],
            vec![37],
            vec![10_000],
            vec![511, 1, 513, 0, 7],
            vec![512],
        ] {
            let run = run_split(&splits);
            assert_eq!(run.0, baseline.0, "{splits:?}");
            assert_eq!(run.1, baseline.1, "{splits:?}");
            assert_eq!(run.2, baseline.2, "{splits:?}");
        }
    }

    #[test]
    fn finish_zero_pads_tail_only_when_partial_window_exists() {
        let mut exact = ChunkedVad::new(LevelWindowVad {
            level: 1.0,
            ..LevelWindowVad::default()
        });
        exact.accept(&vec![0.0; SILERO_WINDOW_SAMPLES * 2]);
        assert!(!exact.finish());
        assert_eq!(exact.windows, 2);

        let mut partial = ChunkedVad::new(LevelWindowVad {
            level: 1.0,
            ..LevelWindowVad::default()
        });
        partial.accept(&vec![0.5; SILERO_WINDOW_SAMPLES + 3]);
        assert!(!partial.finish());
        assert_eq!(partial.windows, 2);
        let tail = &partial.vad.seen[1];
        assert_eq!(&tail[..3], &[0.5, 0.5, 0.5]);
        assert!(tail[3..].iter().all(|s| *s == 0.0));
    }

    #[test]
    fn stops_inference_after_the_first_speech_decision() {
        let mut vad = ChunkedVad::new(LevelWindowVad {
            level: 0.4,
            ..LevelWindowVad::default()
        });
        let mut audio = vec![0.0; SILERO_WINDOW_SAMPLES];
        audio.extend_from_slice(&[0.9; SILERO_WINDOW_SAMPLES * 8]);
        assert!(vad.accept(&audio));
        audio.extend_from_slice(&[0.9; SILERO_WINDOW_SAMPLES * 3 + 20]);
        assert!(vad.accept(&audio));
        assert!(vad.finish());
        assert_eq!(vad.vad.seen.len(), 2);
    }

    #[test]
    fn heard_speech_latches_and_flush_can_promote_short_utterances() {
        let mut vad = ChunkedVad::new(LevelWindowVad {
            level: 0.4,
            ..LevelWindowVad::default()
        });
        let mut audio = vec![0.0; SILERO_WINDOW_SAMPLES];
        assert!(!vad.accept(&audio));
        audio.extend_from_slice(&[0.9; SILERO_WINDOW_SAMPLES]);
        assert!(vad.accept(&audio));
        audio.extend_from_slice(&[0.0; SILERO_WINDOW_SAMPLES * 3]);
        assert!(vad.accept(&audio), "speech decision must stay latched");
        assert!(vad.finish());

        let mut flushed = ChunkedVad::new(LevelWindowVad {
            level: 0.4,
            flushed_speech: true,
            ..LevelWindowVad::default()
        });
        assert!(!flushed.accept(&[0.0; 100]));
        assert!(flushed.finish());
    }

    #[test]
    fn energy_detector_pins_frame_level_and_dynamic_range_thresholds() {
        fn two_level(quiet_dbfs: f32, loud_dbfs: f32) -> Vec<f32> {
            let amp = |dbfs: f32| 10_f32.powf(dbfs / 20.0);
            (0..30)
                .flat_map(|i| {
                    let level = if i % 3 == 2 {
                        amp(loud_dbfs)
                    } else {
                        amp(quiet_dbfs)
                    };
                    std::iter::repeat_n(level, 1_600)
                })
                .collect()
        }
        let decide = |quiet, loud| {
            let mut detector = EnergySpeechDetector::default();
            detector.accept(&two_level(quiet, loud));
            detector.finish()
        };
        assert!(!decide(-70.0, -41.0));
        assert!(decide(-70.0, -39.0));
        assert!(!decide(-23.5, -20.0));
        assert!(decide(-25.0, -20.0));
        assert_eq!(EnergySpeechDetector::default().backend(), "energy");
    }
}
