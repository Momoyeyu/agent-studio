pub mod capture;
mod cleanup;
pub mod engine;
mod partial;
mod session;
mod ticker;
pub mod types;
mod vad;

#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Instant;

pub use capture::{AudioCapture, CaptureBuffer, CaptureStream, CpalCapture};
pub use engine::{SenseVoiceEngine, VoiceEngine};
pub use session::samples_to_ms;
pub use types::{
    VoiceError, VoiceErrorCode, VoiceModelConfig, VoiceStartResult, VoiceStateEvent, VoiceStatus,
    VoiceTranscript, DEFAULT_SAMPLE_RATE, MODEL_DIR_ENV,
};
pub use vad::SpeechDetector;

use capture::{lock_buffer, measure_speech_activity};
use session::{millis, new_session_id, ActiveRecording, Detached, Phase, SharedCommitted};
use vad::{lock_detector, EnergySpeechDetector, SharedDetector};

pub const VOICE_STATE_EVENT: &str = "host://voice-state";

pub(super) const MIN_TRANSCRIBE_SAMPLES: usize = 4_000; // 250 ms at 16 kHz
const CANCELLED_MESSAGE: &str = "录音已取消";

pub type VoiceEventSink = Arc<dyn Fn(VoiceStateEvent) + Send + Sync>;

struct VoiceInner {
    phase: Phase,
    model_config: VoiceModelConfig,
}

pub struct VoiceManager {
    inner: Mutex<VoiceInner>,
    // Serializes live `recording` emissions (`ticker::tick` vs `partial::publish`) so a 10 Hz tick
    // can never emit a stale snapshot after a newer partial. Lock order: `emit_lock` -> `inner` ->
    // `buffer`; `inner` is always released before `emit`, and `emit_lock` is never held across
    // `ActiveRecording::release`.
    emit_lock: Mutex<()>,
    next_generation: AtomicU64,
    // Segment commits performed by the most recent `stop()`; read by accuracy harnesses to prove
    // pause-aligned commits actually fired.
    last_commit_count: AtomicUsize,
    event_sink: OnceLock<VoiceEventSink>,
    capture: Arc<dyn AudioCapture>,
    engine: Arc<dyn VoiceEngine>,
}

impl Default for VoiceManager {
    fn default() -> Self {
        Self::new(Arc::new(CpalCapture), Arc::new(SenseVoiceEngine::default()))
    }
}

impl VoiceManager {
    pub fn new(capture: Arc<dyn AudioCapture>, engine: Arc<dyn VoiceEngine>) -> Self {
        Self {
            inner: Mutex::new(VoiceInner {
                phase: Phase::Idle,
                model_config: VoiceModelConfig::resolve(None),
            }),
            emit_lock: Mutex::new(()),
            next_generation: AtomicU64::new(0),
            last_commit_count: AtomicUsize::new(0),
            event_sink: OnceLock::new(),
            capture,
            engine,
        }
    }

    // Number of pause-aligned segment commits frozen during the last completed `stop()`.
    #[doc(hidden)]
    pub fn last_commit_count(&self) -> usize {
        self.last_commit_count.load(Ordering::Acquire)
    }

    pub fn set_event_sink(&self, sink: VoiceEventSink) {
        let _ = self.event_sink.set(sink);
    }

    pub fn set_resource_dir(&self, resource_dir: Option<PathBuf>) {
        self.lock_inner().model_config = VoiceModelConfig::resolve(resource_dir.as_deref());
    }

    #[cfg(test)]
    pub(crate) fn set_model_config(&self, model_config: VoiceModelConfig) {
        self.lock_inner().model_config = model_config;
    }

    pub fn state(&self) -> VoiceStateEvent {
        let inner = self.lock_inner();
        match &inner.phase {
            Phase::Idle => VoiceStateEvent::idle(None, 0, None),
            Phase::Starting { session_id, .. } => VoiceStateEvent {
                session_id: Some(session_id.clone()),
                status: VoiceStatus::Recording,
                elapsed_ms: 0,
                level: 0.0,
                partial_text: String::new(),
                cap_reached: false,
                error: None,
            },
            Phase::Recording(recording) => {
                let (level, cap_reached) = {
                    let guard = lock_buffer(&recording.buffer);
                    (guard.level(), guard.is_cap_reached())
                };
                VoiceStateEvent {
                    session_id: Some(recording.session_id.clone()),
                    status: VoiceStatus::Recording,
                    elapsed_ms: recording.elapsed_ms(),
                    level,
                    partial_text: recording.partial_text.clone(),
                    cap_reached,
                    error: None,
                }
            }
            Phase::Transcribing { session_id, .. } => VoiceStateEvent {
                session_id: Some(session_id.clone()),
                status: VoiceStatus::Transcribing,
                elapsed_ms: 0,
                level: 0.0,
                partial_text: String::new(),
                cap_reached: false,
                error: None,
            },
        }
    }

    pub fn start(self: &Arc<Self>) -> Result<VoiceStartResult, VoiceError> {
        let model_config = {
            let inner = self.lock_inner();
            if !matches!(inner.phase, Phase::Idle) {
                return Err(VoiceError::busy("Voice session already active"));
            }
            inner.model_config.clone()
        };
        model_config.check_files()?;
        partial::spawn_prewarm(Arc::clone(&self.engine), model_config.clone());
        // One detector per recording session; built outside `inner` so model load never blocks
        // `state()` / `cancel()`.
        let detector: SharedDetector = Arc::new(Mutex::new(
            self.engine
                .create_speech_detector(&model_config)
                .unwrap_or_else(|| Box::new(EnergySpeechDetector::default())),
        ));
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let session_id = new_session_id(generation);
        self.reserve_start(&session_id, generation)?;
        self.emit(VoiceStateEvent {
            session_id: Some(session_id.clone()),
            status: VoiceStatus::Recording,
            elapsed_ms: 0,
            level: 0.0,
            partial_text: String::new(),
            cap_reached: false,
            error: None,
        });
        let buffer = Arc::new(Mutex::new(CaptureBuffer::default()));
        match self.capture.start(Arc::clone(&buffer)) {
            Ok(stream) => self.finish_start(session_id, generation, buffer, stream, detector),
            Err(error) => Err(self.fail_start(&session_id, generation, error)),
        }
    }

    pub fn stop(self: &Arc<Self>, session_id: &str) -> Result<VoiceTranscript, VoiceError> {
        let (mut recording, model_config) = self.begin_stop(session_id)?;
        let generation = recording.generation;
        let (samples, committed) = recording.release();
        self.last_commit_count
            .store(committed.count, Ordering::Release);
        let duration_ms = samples_to_ms(samples.len());
        // release joins an in-flight partial. The user can switch nodes or
        // cancel while that decode finishes. Do not start a second decode.
        if !matches!(self.lock_inner().phase, Phase::Transcribing { generation: active, .. } if active == generation)
        {
            return Err(VoiceError::engine_failed(CANCELLED_MESSAGE));
        }
        // `take_samples` only drains `samples`, so `cap_reached` survives `release()`.
        let (failure, cap_reached) = {
            let buffer = lock_buffer(&recording.buffer);
            (buffer.failure(), buffer.is_cap_reached())
        };
        if let Some(error) = failure {
            return self.finish_transcript(
                session_id,
                generation,
                Err(error),
                duration_ms,
                0,
                cap_reached,
            );
        }
        self.emit(VoiceStateEvent {
            session_id: Some(session_id.to_string()),
            status: VoiceStatus::Transcribing,
            elapsed_ms: duration_ms,
            level: 0.0,
            partial_text: String::new(),
            cap_reached,
            error: None,
        });
        let activity = measure_speech_activity(&samples);
        let (is_speech, vad_backend, vad_summary) = {
            let mut detector = lock_detector(&recording.detector);
            detector.accept(0, &samples);
            (detector.finish(), detector.backend(), detector.summary())
        };
        eprintln!(
            "[voice] stop samples={} duration_ms={duration_ms} rms_dbfs={:.1} frame_p50_dbfs={:.1} frame_p95_dbfs={:.1} dynamic_db={:.1} speech={}",
            samples.len(),
            activity.rms_dbfs,
            activity.frame_p50_dbfs,
            activity.frame_p95_dbfs,
            activity.dynamic_db(),
            is_speech,
        );
        eprintln!("[voice] vad backend={vad_backend} {vad_summary}");
        if samples.len() < MIN_TRANSCRIBE_SAMPLES || !is_speech {
            return self.finish_transcript(
                session_id,
                generation,
                Ok(String::new()),
                duration_ms,
                0,
                cap_reached,
            );
        }
        // Segment commits froze `[0..committed_end)` during recording, so Stop decodes only the
        // uncommitted tail. A tail shorter than `MIN_TRANSCRIBE_SAMPLES` implies `committed_end > 0`
        // (the full buffer already passed the length check above) and is skipped outright.
        let committed_end = committed.end.min(samples.len());
        let tail = &samples[committed_end..];
        if committed.count > 0 {
            eprintln!(
                "[voice] commits={} committed_samples={committed_end} tail_samples={}",
                committed.count,
                tail.len()
            );
        }
        if tail.len() < MIN_TRANSCRIBE_SAMPLES {
            return self.finish_transcript(
                session_id,
                generation,
                Ok(committed.text),
                duration_ms,
                0,
                cap_reached,
            );
        }
        let decode_started = Instant::now();
        let result = self.engine.transcribe(&model_config, tail);
        let elapsed_ms = millis(decode_started.elapsed());
        let result = result.map(|text| {
            cleanup::join_segments(&committed.text, &cleanup::postprocess_asr_text(&text))
        });
        self.finish_transcript(
            session_id,
            generation,
            result,
            duration_ms,
            elapsed_ms,
            cap_reached,
        )
    }

    // Idempotent: already idle, or a `session_id` that does not own the active session, is a no-op.
    pub fn cancel(&self, session_id: &str) -> Result<(), VoiceError> {
        self.cancel_matching(Some(session_id));
        Ok(())
    }

    // macOS window-hide keeps the WebView alive: cancel whatever session is active and emit `idle`
    // so the renderer voice controller resets instead of staying stuck in `recording`.
    pub fn cancel_active(&self) {
        self.cancel_matching(None);
    }

    // App quit / non-macOS window close: release the microphone without emitting to a closing WebView.
    pub fn shutdown(&self) {
        if let Detached::Recording(mut recording) = self.detach_session(None) {
            recording.release();
        }
    }

    fn cancel_matching(&self, session_id: Option<&str>) {
        let (session_id, elapsed_ms) = match self.detach_session(session_id) {
            Detached::NotOwned => return,
            Detached::Pending(session_id) => (session_id, 0),
            Detached::Recording(mut recording) => {
                let session_id = recording.session_id.clone();
                let elapsed_ms = recording.elapsed_ms();
                recording.release();
                (session_id, elapsed_ms)
            }
        };
        self.emit(VoiceStateEvent::idle(Some(session_id), elapsed_ms, None));
    }

    fn lock_inner(&self) -> MutexGuard<'_, VoiceInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_emit(&self) -> MutexGuard<'_, ()> {
        self.emit_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn emit(&self, event: VoiceStateEvent) {
        if let Some(sink) = self.event_sink.get() {
            sink(event);
        }
    }

    fn reserve_start(&self, session_id: &str, generation: u64) -> Result<(), VoiceError> {
        let mut inner = self.lock_inner();
        if !matches!(inner.phase, Phase::Idle) {
            return Err(VoiceError::busy("Voice session already active"));
        }
        inner.phase = Phase::Starting {
            session_id: session_id.to_string(),
            generation,
        };
        Ok(())
    }

    fn finish_start(
        self: &Arc<Self>,
        session_id: String,
        generation: u64,
        buffer: Arc<Mutex<CaptureBuffer>>,
        stream: Box<dyn CaptureStream>,
        detector: SharedDetector,
    ) -> Result<VoiceStartResult, VoiceError> {
        let mut inner = self.lock_inner();
        if !matches!(inner.phase, Phase::Starting { generation: active, .. } if active == generation)
        {
            drop(inner);
            drop(stream);
            return Err(VoiceError::engine_failed(CANCELLED_MESSAGE));
        }
        let worker_stop = Arc::new(AtomicBool::new(false));
        let committed = SharedCommitted::default();
        let ticker = ticker::spawn(
            self,
            generation,
            Arc::clone(&buffer),
            Arc::clone(&worker_stop),
        );
        let partials = partial::spawn(
            self,
            generation,
            Arc::clone(&buffer),
            Arc::clone(&detector),
            Arc::clone(&committed),
            inner.model_config.clone(),
            Arc::clone(&worker_stop),
        );
        inner.phase = Phase::Recording(ActiveRecording::new(
            session_id.clone(),
            generation,
            buffer,
            stream,
            detector,
            committed,
            worker_stop,
            vec![ticker, partials],
        ));
        drop(inner);
        Ok(VoiceStartResult { session_id })
    }

    fn fail_start(&self, session_id: &str, generation: u64, error: VoiceError) -> VoiceError {
        let still_starting = {
            let mut inner = self.lock_inner();
            let ours = matches!(inner.phase, Phase::Starting { generation: active, .. } if active == generation);
            if ours {
                inner.phase = Phase::Idle;
            }
            ours
        };
        if still_starting {
            self.emit(VoiceStateEvent::idle(
                Some(session_id.to_string()),
                0,
                Some(error.clone()),
            ));
        }
        error
    }

    fn begin_stop(
        &self,
        session_id: &str,
    ) -> Result<(ActiveRecording, VoiceModelConfig), VoiceError> {
        let mut inner = self.lock_inner();
        let is_owner = matches!(&inner.phase, Phase::Recording(recording) if recording.session_id == session_id);
        if !is_owner {
            return Err(VoiceError::engine_failed(format!(
                "Unknown or inactive voice session: {session_id}"
            )));
        }
        let Phase::Recording(recording) = std::mem::replace(&mut inner.phase, Phase::Idle) else {
            return Err(VoiceError::engine_failed(
                "Voice session is no longer recording",
            ));
        };
        inner.phase = Phase::Transcribing {
            session_id: session_id.to_string(),
            generation: recording.generation,
        };
        Ok((recording, inner.model_config.clone()))
    }

    fn finish_transcript(
        &self,
        session_id: &str,
        generation: u64,
        result: Result<String, VoiceError>,
        duration_ms: u64,
        elapsed_ms: u64,
        cap_reached: bool,
    ) -> Result<VoiceTranscript, VoiceError> {
        if !self.clear_transcribing(generation) {
            return Err(VoiceError::engine_failed(CANCELLED_MESSAGE));
        }
        match result {
            Ok(text) => {
                self.emit(VoiceStateEvent::idle(
                    Some(session_id.to_string()),
                    duration_ms,
                    None,
                ));
                Ok(VoiceTranscript {
                    session_id: session_id.to_string(),
                    text,
                    duration_ms,
                    elapsed_ms,
                    cap_reached,
                })
            }
            Err(error) => {
                self.emit(VoiceStateEvent::idle(
                    Some(session_id.to_string()),
                    duration_ms,
                    Some(error.clone()),
                ));
                Err(error)
            }
        }
    }

    fn clear_transcribing(&self, generation: u64) -> bool {
        let mut inner = self.lock_inner();
        if !matches!(inner.phase, Phase::Transcribing { generation: active, .. } if active == generation)
        {
            return false;
        }
        inner.phase = Phase::Idle;
        true
    }

    // Transitions an active session to `Idle`. With `Some(id)`, only the owning session is
    // detached; with `None` (shutdown), whatever is active is detached.
    fn detach_session(&self, session_id: Option<&str>) -> Detached {
        let mut inner = self.lock_inner();
        let owns = match (&inner.phase, session_id) {
            (Phase::Idle, _) => false,
            (_, None) => true,
            (
                Phase::Starting {
                    session_id: active, ..
                },
                Some(id),
            )
            | (
                Phase::Transcribing {
                    session_id: active, ..
                },
                Some(id),
            ) => active == id,
            (Phase::Recording(recording), Some(id)) => recording.session_id == id,
        };
        if !owns {
            return Detached::NotOwned;
        }
        match std::mem::replace(&mut inner.phase, Phase::Idle) {
            Phase::Recording(recording) => Detached::Recording(recording),
            Phase::Starting { session_id, .. } | Phase::Transcribing { session_id, .. } => {
                Detached::Pending(session_id)
            }
            Phase::Idle => Detached::NotOwned,
        }
    }
}

// Noise that slips past the speech gate can decode to bare punctuation (".", "。"): a transcript
// with no letter or digit (Latin, CJK, Hangul, etc.) carries no speech and never reaches the composer.
pub(super) fn drop_punctuation_only(text: String) -> String {
    if text.chars().any(char::is_alphanumeric) {
        return text;
    }
    if !text.is_empty() {
        eprintln!("[voice] dropped punctuation-only transcript: {text:?}");
    }
    String::new()
}
