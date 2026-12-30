use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, MAX_RECORDING_SAMPLES};
use super::*;

mod cleanup;
mod contract;
mod lifecycle;
mod partial;

struct TempModelDir {
    path: PathBuf,
}

impl TempModelDir {
    fn populated() -> Self {
        let dir = Self::empty();
        std::fs::write(dir.path.join("model.int8.onnx"), b"stub").expect("write model");
        std::fs::write(dir.path.join("tokens.txt"), b"stub").expect("write tokens");
        std::fs::write(dir.path.join("silero_vad.onnx"), b"stub").expect("write vad");
        dir
    }

    fn empty() -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "agent-studio-voice-test-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temp model dir");
        Self { path }
    }
}

impl Drop for TempModelDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct FakeStream {
    released: Arc<AtomicBool>,
}

impl CaptureStream for FakeStream {}

impl Drop for FakeStream {
    fn drop(&mut self) {
        self.released.store(true, Ordering::SeqCst);
    }
}

struct FakeCapture {
    released: Arc<AtomicBool>,
    starts: AtomicUsize,
    fail_with: Option<VoiceError>,
    buffer: Mutex<Option<Arc<Mutex<CaptureBuffer>>>>,
}

impl FakeCapture {
    fn ok() -> Arc<Self> {
        Arc::new(Self {
            released: Arc::new(AtomicBool::new(false)),
            starts: AtomicUsize::new(0),
            fail_with: None,
            buffer: Mutex::new(None),
        })
    }

    fn failing(code: VoiceErrorCode) -> Arc<Self> {
        Arc::new(Self {
            released: Arc::new(AtomicBool::new(false)),
            starts: AtomicUsize::new(0),
            fail_with: Some(VoiceError::new(code, "fake capture failure")),
            buffer: Mutex::new(None),
        })
    }

    fn is_released(&self) -> bool {
        self.released.load(Ordering::SeqCst)
    }

    fn active_buffer(&self) -> Arc<Mutex<CaptureBuffer>> {
        self.buffer
            .lock()
            .expect("buffer slot")
            .clone()
            .expect("capture started")
    }

    // 100 ms blocks in a 2 quiet : 1 loud pattern give speech-like dynamics (p50 quiet, p95 loud).
    fn push_audio(&self, samples: usize) {
        const BLOCK: usize = 1_600;
        let audio: Vec<f32> = (0..samples)
            .map(|i| if (i / BLOCK) % 3 == 2 { 0.25 } else { 0.001 })
            .collect();
        self.push_samples(&audio);
    }

    fn push_samples(&self, samples: &[f32]) {
        lock_buffer(&self.active_buffer()).push_samples(samples);
    }

    fn fill_to_cap(&self) {
        self.push_audio(MAX_RECORDING_SAMPLES);
    }

    fn push_error(&self, code: VoiceErrorCode) {
        lock_buffer(&self.active_buffer()).record_error(VoiceError::new(code, "device lost"));
    }
}

impl AudioCapture for FakeCapture {
    fn start(
        &self,
        buffer: Arc<Mutex<CaptureBuffer>>,
    ) -> Result<Box<dyn CaptureStream>, VoiceError> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        if let Some(error) = &self.fail_with {
            return Err(error.clone());
        }
        *self.buffer.lock().expect("buffer slot") = Some(buffer);
        Ok(Box::new(FakeStream {
            released: Arc::clone(&self.released),
        }))
    }
}

struct FakeEngine {
    text: String,
    fail: bool,
    calls: AtomicUsize,
    gate: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}

impl FakeEngine {
    fn ok(text: &str) -> Arc<Self> {
        Arc::new(Self {
            text: text.to_string(),
            fail: false,
            calls: AtomicUsize::new(0),
            gate: Mutex::new(None),
        })
    }

    fn failing() -> Arc<Self> {
        Arc::new(Self {
            text: String::new(),
            fail: true,
            calls: AtomicUsize::new(0),
            gate: Mutex::new(None),
        })
    }

    fn gated() -> (Arc<Self>, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let engine = Arc::new(Self {
            text: "late".to_string(),
            fail: false,
            calls: AtomicUsize::new(0),
            gate: Mutex::new(Some((entered_tx, release_rx))),
        });
        (engine, entered_rx, release_tx)
    }
}

impl VoiceEngine for FakeEngine {
    fn transcribe(
        &self,
        _config: &VoiceModelConfig,
        _samples: &[f32],
    ) -> Result<String, VoiceError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some((entered, release)) = self.gate.lock().expect("gate").take() {
            let _ = entered.send(());
            let _ = release.recv();
        }
        if self.fail {
            return Err(VoiceError::engine_failed("decode failed"));
        }
        Ok(self.text.clone())
    }
}

fn harness(
    capture: Arc<FakeCapture>,
    engine: Arc<FakeEngine>,
) -> (
    Arc<VoiceManager>,
    Arc<Mutex<Vec<VoiceStateEvent>>>,
    TempModelDir,
) {
    harness_with(capture, engine)
}

fn harness_with(
    capture: Arc<FakeCapture>,
    engine: Arc<dyn VoiceEngine>,
) -> (
    Arc<VoiceManager>,
    Arc<Mutex<Vec<VoiceStateEvent>>>,
    TempModelDir,
) {
    let dir = TempModelDir::populated();
    let manager = Arc::new(VoiceManager::new(capture, engine));
    manager.set_model_config(VoiceModelConfig::in_dir(dir.path.clone()));
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink_events = Arc::clone(&events);
    manager.set_event_sink(Arc::new(move |event| {
        sink_events.lock().expect("events").push(event);
    }));
    (manager, events, dir)
}

fn wait_until(timeout: Duration, mut predicate: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    predicate()
}

#[test]
fn start_then_stop_returns_transcript_and_releases_stream() {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("帮我跑一下测试");
    let (manager, events, _dir) = harness(Arc::clone(&capture), Arc::clone(&engine));

    let started = manager.start().expect("start");
    assert_eq!(manager.state().status, VoiceStatus::Recording);
    assert_eq!(
        manager.state().session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    capture.push_audio(16_000);

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(transcript.session_id, started.session_id);
    assert_eq!(transcript.text, "帮我跑一下测试");
    assert_eq!(transcript.duration_ms, 1_000);
    assert_eq!(engine.calls.load(Ordering::SeqCst), 1);
    assert!(capture.is_released(), "stream must be dropped on stop");
    assert_eq!(manager.state().status, VoiceStatus::Idle);

    // A live partial may land between `push_audio` and `stop`; assert the phase order, not ticks.
    let mut statuses: Vec<VoiceStatus> = events
        .lock()
        .expect("events")
        .iter()
        .map(|e| e.status)
        .collect();
    statuses.dedup();
    assert_eq!(
        statuses,
        [
            VoiceStatus::Recording,
            VoiceStatus::Transcribing,
            VoiceStatus::Idle
        ]
    );
}

#[test]
fn second_start_while_recording_returns_busy() {
    let capture = FakeCapture::ok();
    let (manager, _events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    let started = manager.start().expect("start");
    let error = manager.start().expect_err("second start must fail");
    assert_eq!(error.code, VoiceErrorCode::Busy);
    assert_eq!(manager.state().status, VoiceStatus::Recording);
    manager.cancel(&started.session_id).expect("cleanup");
}

#[test]
fn stop_with_unknown_or_idle_session_returns_engine_failed() {
    let capture = FakeCapture::ok();
    let (manager, _events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    let idle_error = manager.stop("voice-missing").expect_err("idle stop");
    assert_eq!(idle_error.code, VoiceErrorCode::EngineFailed);

    let started = manager.start().expect("start");
    let wrong_error = manager.stop("voice-other").expect_err("wrong id");
    assert_eq!(wrong_error.code, VoiceErrorCode::EngineFailed);
    assert_eq!(manager.state().status, VoiceStatus::Recording);
    manager.cancel(&started.session_id).expect("cleanup");
    let stale_error = manager.stop(&started.session_id).expect_err("stale id");
    assert_eq!(stale_error.code, VoiceErrorCode::EngineFailed);
}

#[test]
fn cancel_releases_stream_returns_idle_and_is_idempotent() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    let started = manager.start().expect("start");

    manager.cancel("voice-not-owner").expect("non-owner cancel");
    assert!(!capture.is_released());
    assert_eq!(manager.state().status, VoiceStatus::Recording);

    manager.cancel(&started.session_id).expect("cancel");
    assert!(capture.is_released(), "stream must be dropped on cancel");
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    assert_eq!(manager.state().session_id, None);

    let count = events.lock().expect("events").len();
    manager
        .cancel(&started.session_id)
        .expect("idempotent cancel");
    assert_eq!(events.lock().expect("events").len(), count);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("event");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert_eq!(last.error, None);
}

#[test]
fn capture_start_error_returns_to_idle_and_emits_error_event() {
    let capture = FakeCapture::failing(VoiceErrorCode::PermissionDenied);
    let (manager, events, _dir) = harness(capture, FakeEngine::ok("x"));
    let error = manager.start().expect_err("start must fail");
    assert_eq!(error.code, VoiceErrorCode::PermissionDenied);
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("event");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert_eq!(last.error, Some(error));
}

#[test]
fn missing_model_fails_before_opening_microphone() {
    let capture = FakeCapture::ok();
    let empty_dir = TempModelDir::empty();
    let manager = Arc::new(VoiceManager::new(
        Arc::clone(&capture) as Arc<dyn AudioCapture>,
        FakeEngine::ok("x"),
    ));
    manager.set_model_config(VoiceModelConfig::in_dir(empty_dir.path.clone()));
    let error = manager.start().expect_err("missing model");
    assert_eq!(error.code, VoiceErrorCode::ModelMissing);
    assert_eq!(capture.starts.load(Ordering::SeqCst), 0);
    assert_eq!(manager.state().status, VoiceStatus::Idle);
}
