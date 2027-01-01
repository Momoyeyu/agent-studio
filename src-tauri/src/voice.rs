pub mod capture;
mod cleanup;
pub mod engine;
mod hotwords;
mod partial;
mod session;
mod slice_guard;
mod ticker;
pub mod types;
mod vad;
mod worker;

#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Once, OnceLock};
use std::time::Instant;

pub use capture::{AudioCapture, CaptureBuffer, CaptureStream, CpalCapture};
// Harness-only funnel hook so attribution probes can score text before vs after cleanup.
#[doc(hidden)]
pub use cleanup::postprocess_asr_text;
#[doc(hidden)]
pub use engine::DecodeMode;
pub use engine::{OfflineAsrEngine, VoiceEngine};
pub use session::samples_to_ms;
pub use slice_guard::DecodeHints;
pub use types::{
    VoiceError, VoiceErrorCode, VoiceModelConfig, VoiceStartResult, VoiceStateEvent, VoiceStatus,
    VoiceTranscript, DEFAULT_SAMPLE_RATE, MODEL_DIR_ENV,
};
pub use vad::SpeechDetector;

use capture::{lock_buffer, measure_speech_activity};
use session::{millis, new_session_id, ActiveRecording, Detached, Phase, SharedCommitted};
use vad::{lock_detector, EnergySpeechDetector, SharedDetector};

pub const VOICE_STATE_EVENT: &str = "host://voice-state";

pub(super) const MIN_TRANSCRIBE_SAMPLES: usize = 4_000;
const CANCELLED_MESSAGE: &str = "录音已取消";

pub type VoiceEventSink = Arc<dyn Fn(VoiceStateEvent) + Send + Sync>;

struct VoiceInner {
    phase: Phase,
    model_config: VoiceModelConfig,
    first_use_marker: Option<PathBuf>,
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
    prewarm: Once,
    capture: Arc<dyn AudioCapture>,
    engine: Arc<dyn VoiceEngine>,
}

impl Default for VoiceManager {
    fn default() -> Self {
        Self::new(Arc::new(CpalCapture), Arc::new(OfflineAsrEngine::default()))
    }
}

impl VoiceManager {
    pub fn new(capture: Arc<dyn AudioCapture>, engine: Arc<dyn VoiceEngine>) -> Self {
        Self {
            inner: Mutex::new(VoiceInner {
                phase: Phase::Idle,
                model_config: VoiceModelConfig::resolve(None),
                first_use_marker: None,
            }),
            emit_lock: Mutex::new(()),
            next_generation: AtomicU64::new(0),
            last_commit_count: AtomicUsize::new(0),
            event_sink: OnceLock::new(),
            prewarm: Once::new(),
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
                error: None,
            },
            Phase::Recording(recording) => {
                let level = lock_buffer(&recording.buffer).level();
                VoiceStateEvent {
                    session_id: Some(recording.session_id.clone()),
                    status: VoiceStatus::Recording,
                    elapsed_ms: recording.elapsed_ms(),
                    level,
                    partial_text: recording.partial_text.clone(),
                    error: None,
                }
            }
            Phase::Transcribing { session_id, .. } => VoiceStateEvent {
                session_id: Some(session_id.clone()),
                status: VoiceStatus::Transcribing,
                elapsed_ms: 0,
                level: 0.0,
                partial_text: String::new(),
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
        let (tail, committed) = recording.release();
        self.last_commit_count
            .store(committed.count, Ordering::Release);
        // `tail` holds `[committed.end .. total_samples)`; earlier PCM was discarded as segments
        // committed (or as leading silence was trimmed), so duration comes from the absolute count.
        let total_samples = committed.end + tail.len();
        let duration_ms = samples_to_ms(total_samples);
        if !matches!(self.lock_inner().phase, Phase::Transcribing { generation: active, .. } if active == generation)
        {
            return Err(VoiceError::engine_failed(CANCELLED_MESSAGE));
        }
        let failure = lock_buffer(&recording.buffer).failure();
        if let Some(error) = failure {
            return self.finish_transcript(session_id, generation, Err(error), duration_ms, 0);
        }
        self.emit(VoiceStateEvent {
            session_id: Some(session_id.to_string()),
            status: VoiceStatus::Transcribing,
            elapsed_ms: duration_ms,
            level: 0.0,
            partial_text: String::new(),
            error: None,
        });
        let activity = measure_speech_activity(&tail);
        let (is_speech, vad_backend, vad_summary, flushed_ends) = {
            let mut detector = lock_detector(&recording.detector);
            detector.accept(committed.end, &tail);
            let heard = detector.finish();
            // Draining flushed pause-end offsets after speech scoring feeds Stop-tail slice hints.
            let ends = detector.take_pause_boundaries();
            (heard, detector.backend(), detector.summary(), ends)
        };
        slice_guard::lock_hints(&recording.boundary_hints).record(&flushed_ends, total_samples);
        eprintln!(
            "[voice] stop samples={total_samples} retained_samples={} duration_ms={duration_ms} rms_dbfs={:.1} frame_p50_dbfs={:.1} frame_p95_dbfs={:.1} dynamic_db={:.1} speech={}",
            tail.len(),
            activity.rms_dbfs,
            activity.frame_p50_dbfs,
            activity.frame_p95_dbfs,
            activity.dynamic_db(),
            is_speech,
        );
        eprintln!("[voice] vad backend={vad_backend} {vad_summary}");
        if total_samples < MIN_TRANSCRIBE_SAMPLES || !is_speech {
            return self.finish_transcript(
                session_id,
                generation,
                Ok(String::new()),
                duration_ms,
                0,
            );
        }
        // Segment commits froze `[0..committed.end)` during recording, so Stop decodes only the
        // retained tail. A tail shorter than `MIN_TRANSCRIBE_SAMPLES` implies `committed.end > 0`
        // (the total length already passed the check above) and is skipped outright.
        if committed.count > 0 {
            eprintln!(
                "[voice] commits={} committed_samples={} tail_samples={}",
                committed.count,
                committed.end,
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
            );
        }
        let decode_started = Instant::now();
        let hints = DecodeHints::at(
            committed.end,
            slice_guard::lock_hints(&recording.boundary_hints).snapshot_from(committed.end),
        );
        let result = self
            .engine
            .transcribe_with_hints(&model_config, &tail, &hints);
        let elapsed_ms = millis(decode_started.elapsed());
        let result = result.map(|text| {
            cleanup::join_segments(&committed.text, &cleanup::postprocess_asr_text(&text))
        });
        self.finish_transcript(session_id, generation, result, duration_ms, elapsed_ms)
    }

    pub fn cancel(&self, session_id: &str) -> Result<(), VoiceError> {
        self.cancel_matching(Some(session_id));
        Ok(())
    }

    pub fn cancel_active(&self) {
        self.cancel_matching(None);
    }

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
        let boundary_hints = slice_guard::shared_hints();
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
            Arc::clone(&boundary_hints),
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
            boundary_hints,
            worker_stop,
            vec![ticker, partials],
        ));
        let marker = inner.first_use_marker.take();
        drop(inner);
        self.prewarm_once();
        if let Some(path) = marker {
            let _ = std::fs::File::create_new(path);
        }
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

pub(super) fn drop_punctuation_only(text: String) -> String {
    if text.chars().any(char::is_alphanumeric) {
        return text;
    }
    if !text.is_empty() {
        eprintln!("[voice] dropped punctuation-only transcript: {text:?}");
    }
    String::new()
}
