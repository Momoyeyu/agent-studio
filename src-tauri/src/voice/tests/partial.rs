use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use super::{harness_with, wait_until, FakeCapture};
use crate::voice::partial::{next_interval, publish};
use crate::voice::{
    SpeechDetector, VoiceEngine, VoiceError, VoiceErrorCode, VoiceManager, VoiceModelConfig,
    VoiceStateEvent, VoiceStatus, DEFAULT_SAMPLE_RATE,
};

type Reply = Result<Option<String>, VoiceError>;

// Deterministic detector: reports speech once `speech_after` samples have been fed and releases
// each scripted pause boundary once the stream has been fed past it.
struct ScriptedPauseDetector {
    fed: usize,
    speech_after: usize,
    pending: Vec<usize>,
}

impl SpeechDetector for ScriptedPauseDetector {
    fn accept(&mut self, start: usize, samples: &[f32]) -> bool {
        self.fed = self.fed.max(start + samples.len());
        self.fed >= self.speech_after
    }

    fn finish(&mut self) -> bool {
        self.fed >= self.speech_after
    }

    fn backend(&self) -> &'static str {
        "scripted"
    }

    fn summary(&self) -> String {
        format!("fed={}", self.fed)
    }

    fn take_pause_boundaries(&mut self) -> Vec<usize> {
        let ready: Vec<usize> = self
            .pending
            .iter()
            .copied()
            .filter(|&boundary| boundary <= self.fed)
            .collect();
        self.pending.retain(|&boundary| boundary > self.fed);
        ready
    }
}

// Deterministic engine: `try_transcribe` pops scripted replies (then repeats the last one), so
// busy-skip, punctuation filtering, and stale-result races can be driven without the real model.
struct ScriptedEngine {
    replies: Mutex<VecDeque<Reply>>,
    fallback: Reply,
    final_text: String,
    try_calls: AtomicUsize,
    transcribe_calls: AtomicUsize,
    prewarm_calls: AtomicUsize,
    try_gate: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    prewarm_gate: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    prewarm_panics: bool,
    // `Some(boundaries)` injects a `ScriptedPauseDetector`; `None` exercises the energy fallback.
    pause_boundaries: Option<Vec<usize>>,
    try_lengths: Mutex<Vec<usize>>,
    final_lengths: Mutex<Vec<usize>>,
}

impl ScriptedEngine {
    fn new(replies: Vec<Reply>, final_text: &str) -> Self {
        let fallback = replies
            .last()
            .cloned()
            .unwrap_or_else(|| Ok(Some(String::new())));
        Self {
            replies: Mutex::new(replies.into()),
            fallback,
            final_text: final_text.to_string(),
            try_calls: AtomicUsize::new(0),
            transcribe_calls: AtomicUsize::new(0),
            prewarm_calls: AtomicUsize::new(0),
            try_gate: Mutex::new(None),
            prewarm_gate: Mutex::new(None),
            prewarm_panics: false,
            pause_boundaries: None,
            try_lengths: Mutex::new(Vec::new()),
            final_lengths: Mutex::new(Vec::new()),
        }
    }

    fn with_pause_boundaries(
        replies: Vec<Reply>,
        final_text: &str,
        boundaries: Vec<usize>,
    ) -> Arc<Self> {
        let mut engine = Self::new(replies, final_text);
        engine.pause_boundaries = Some(boundaries);
        Arc::new(engine)
    }

    fn try_lengths(&self) -> Vec<usize> {
        self.try_lengths.lock().expect("try lengths").clone()
    }

    fn final_lengths(&self) -> Vec<usize> {
        self.final_lengths.lock().expect("final lengths").clone()
    }

    fn scripted(replies: Vec<Reply>, final_text: &str) -> Arc<Self> {
        Arc::new(Self::new(replies, final_text))
    }

    fn text(text: &str) -> Reply {
        Ok(Some(text.to_string()))
    }

    // Blocks the first `try_transcribe` until the test releases it, simulating a slow partial that
    // finishes after `stop()` / `cancel()` already moved the session out of `Recording`.
    fn gated_try(
        reply: &str,
        final_text: &str,
    ) -> (Arc<Self>, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let mut engine = Self::new(vec![Self::text(reply)], final_text);
        engine.try_gate = Mutex::new(Some((entered_tx, release_rx)));
        (Arc::new(engine), entered_rx, release_tx)
    }

    fn blocking_prewarm() -> (Arc<Self>, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let mut engine = Self::new(Vec::new(), "final");
        engine.prewarm_gate = Mutex::new(Some((entered_tx, release_rx)));
        (Arc::new(engine), entered_rx, release_tx)
    }
}

impl VoiceEngine for ScriptedEngine {
    fn transcribe(
        &self,
        _config: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<String, VoiceError> {
        self.transcribe_calls.fetch_add(1, Ordering::SeqCst);
        self.final_lengths
            .lock()
            .expect("final lengths")
            .push(samples.len());
        Ok(self.final_text.clone())
    }

    fn create_speech_detector(
        &self,
        _config: &VoiceModelConfig,
    ) -> Option<Box<dyn SpeechDetector>> {
        let boundaries = self.pause_boundaries.clone()?;
        Some(Box::new(ScriptedPauseDetector {
            fed: 0,
            speech_after: DEFAULT_SAMPLE_RATE as usize / 2,
            pending: boundaries,
        }))
    }

    fn prewarm(&self, _config: &VoiceModelConfig) {
        self.prewarm_calls.fetch_add(1, Ordering::SeqCst);
        if self.prewarm_panics {
            panic!("simulated prewarm panic");
        }
        if let Some((entered, release)) = self.prewarm_gate.lock().expect("gate").take() {
            let _ = entered.send(());
            let _ = release.recv();
        }
    }

    fn try_transcribe(&self, _config: &VoiceModelConfig, samples: &[f32]) -> Reply {
        self.try_calls.fetch_add(1, Ordering::SeqCst);
        self.try_lengths
            .lock()
            .expect("try lengths")
            .push(samples.len());
        if let Some((entered, release)) = self.try_gate.lock().expect("gate").take() {
            let _ = entered.send(());
            let _ = release.recv();
        }
        let mut replies = self.replies.lock().expect("replies");
        replies.pop_front().unwrap_or_else(|| self.fallback.clone())
    }
}

fn snapshot(events: &Arc<Mutex<Vec<VoiceStateEvent>>>) -> Vec<VoiceStateEvent> {
    events.lock().expect("events").clone()
}

fn wait_for_partial(manager: &VoiceManager, expected: &str) {
    assert!(
        wait_until(Duration::from_secs(3), || manager.state().partial_text
            == expected),
        "timed out waiting for partial {expected:?}; current={:?}",
        manager.state().partial_text
    );
}

#[test]
fn next_interval_tracks_decode_time_within_bounds() {
    assert_eq!(next_interval(Duration::ZERO), Duration::from_millis(700));
    assert_eq!(
        next_interval(Duration::from_millis(150)),
        Duration::from_millis(700)
    );
    assert_eq!(
        next_interval(Duration::from_millis(450)),
        Duration::from_millis(900)
    );
    assert_eq!(
        next_interval(Duration::from_millis(2_100)),
        Duration::from_millis(4_200)
    );
    assert_eq!(
        next_interval(Duration::from_secs(10)),
        Duration::from_secs(5)
    );
}

#[test]
fn publish_emits_only_on_change_and_drops_stale_generations() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::scripted(Vec::new(), "final");
    let (manager, events, _dir) = harness_with(Arc::clone(&capture), engine);
    let started = manager.start().expect("start");
    let buffer = capture.active_buffer();
    let before = snapshot(&events).len();

    assert!(publish(&manager, 1, &buffer, "你好".into()));
    assert!(publish(&manager, 1, &buffer, "你好".into()));
    assert!(publish(&manager, 1, &buffer, "你好世界".into()));
    let emitted: Vec<String> = snapshot(&events)[before..]
        .iter()
        .map(|event| event.partial_text.clone())
        .collect();
    assert_eq!(
        emitted,
        ["你好", "你好世界"],
        "unchanged partial re-emitted"
    );
    assert_eq!(manager.state().partial_text, "你好世界");

    assert!(!publish(&manager, 99, &buffer, "wrong generation".into()));
    manager.cancel(&started.session_id).expect("cancel");
    assert!(!publish(&manager, 1, &buffer, "after cancel".into()));
    let partials: Vec<String> = snapshot(&events)[before..]
        .iter()
        .filter(|event| !event.partial_text.is_empty())
        .map(|event| event.partial_text.clone())
        .collect();
    assert_eq!(partials, ["你好", "你好世界"]);
}

type ArmedEmit = (String, mpsc::Sender<()>, mpsc::Receiver<()>);

#[derive(Default)]
struct EmitGate {
    armed: Mutex<Option<ArmedEmit>>,
}

impl EmitGate {
    fn arm(&self, partial_text: &str) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        *self.armed.lock().expect("gate") =
            Some((partial_text.to_string(), entered_tx, release_rx));
        (entered_rx, release_tx)
    }
}

struct GatedHarness {
    manager: Arc<VoiceManager>,
    capture: Arc<FakeCapture>,
    events: Arc<Mutex<Vec<VoiceStateEvent>>>,
    gate: Arc<EmitGate>,
    _dir: super::TempModelDir,
}

fn gated_harness() -> GatedHarness {
    let capture = FakeCapture::ok();
    let dir = super::TempModelDir::populated();
    let manager = Arc::new(VoiceManager::new(
        Arc::clone(&capture) as _,
        ScriptedEngine::scripted(Vec::new(), "final"),
    ));
    manager.set_model_config(VoiceModelConfig::in_dir(dir.path.clone()));
    let events = Arc::new(Mutex::new(Vec::new()));
    let gate = Arc::new(EmitGate::default());
    let sink_events = Arc::clone(&events);
    let sink_gate = Arc::clone(&gate);
    manager.set_event_sink(Arc::new(move |event| {
        let wait = {
            let mut armed = sink_gate.armed.lock().expect("gate");
            if armed
                .as_ref()
                .is_some_and(|(target, _, _)| *target == event.partial_text)
            {
                armed.take()
            } else {
                None
            }
        };
        if let Some((_, entered, release)) = wait {
            let _ = entered.send(());
            let _ = release.recv();
        }
        sink_events.lock().expect("events").push(event);
    }));
    GatedHarness {
        manager,
        capture,
        events,
        gate,
        _dir: dir,
    }
}

#[test]
fn tick_holds_emit_lock_so_a_newer_partial_never_emits_before_an_in_flight_tick() {
    let GatedHarness {
        manager,
        capture,
        events,
        gate,
        _dir,
    } = gated_harness();
    let started = manager.start().expect("start");
    let buffer = capture.active_buffer();
    assert!(publish(&manager, 1, &buffer, "v1".into()));
    let baseline = snapshot(&events).len();

    let (entered_rx, release_tx) = gate.arm("v1");
    let ticker_thread = {
        let manager = Arc::clone(&manager);
        let buffer = Arc::clone(&buffer);
        std::thread::spawn(move || crate::voice::ticker::tick(&manager, 1, &buffer))
    };
    entered_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("tick entered emit");
    assert!(
        manager.emit_lock.try_lock().is_err(),
        "tick must hold emit_lock across emit"
    );
    // `inner` is released before `emit`, so state queries never block behind an in-flight emit.
    assert_eq!(manager.state().partial_text, "v1");

    let partial_thread = {
        let manager = Arc::clone(&manager);
        let buffer = Arc::clone(&buffer);
        std::thread::spawn(move || publish(&manager, 1, &buffer, "v2".into()))
    };
    release_tx.send(()).expect("release tick");
    assert!(ticker_thread.join().expect("ticker thread"));
    assert!(partial_thread.join().expect("partial thread"));

    let after: Vec<String> = snapshot(&events)[baseline..]
        .iter()
        .map(|event| event.partial_text.clone())
        .collect();
    manager.cancel(&started.session_id).expect("cleanup");
    let first_v2 = after
        .iter()
        .position(|text| text == "v2")
        .expect("v2 emitted");
    assert!(
        first_v2 >= 1 && after[..first_v2].iter().all(|text| text == "v1"),
        "v2 must follow the in-flight v1 tick: {after:?}"
    );
    assert!(
        after[first_v2..].iter().all(|text| text == "v2"),
        "no tick may regress after v2: {after:?}"
    );
}

#[test]
fn publish_holds_emit_lock_so_a_concurrent_tick_never_emits_a_stale_partial() {
    let GatedHarness {
        manager,
        capture,
        events,
        gate,
        _dir,
    } = gated_harness();
    let started = manager.start().expect("start");
    let buffer = capture.active_buffer();
    assert!(publish(&manager, 1, &buffer, "old".into()));
    let baseline = snapshot(&events).len();

    let (entered_rx, release_tx) = gate.arm("new");
    let partial_thread = {
        let manager = Arc::clone(&manager);
        let buffer = Arc::clone(&buffer);
        std::thread::spawn(move || publish(&manager, 1, &buffer, "new".into()))
    };
    entered_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("publish entered emit");
    assert!(
        manager.emit_lock.try_lock().is_err(),
        "publish must hold emit_lock across emit"
    );

    let ticker_thread = {
        let manager = Arc::clone(&manager);
        let buffer = Arc::clone(&buffer);
        std::thread::spawn(move || crate::voice::ticker::tick(&manager, 1, &buffer))
    };
    release_tx.send(()).expect("release publish");
    assert!(partial_thread.join().expect("partial thread"));
    assert!(ticker_thread.join().expect("ticker thread"));

    let after: Vec<String> = snapshot(&events)[baseline..]
        .iter()
        .map(|event| event.partial_text.clone())
        .collect();
    manager.cancel(&started.session_id).expect("cleanup");
    let first_new = after
        .iter()
        .position(|text| text == "new")
        .expect("new partial emitted");
    assert!(
        after.len() - first_new >= 2,
        "tick must emit after publish released emit_lock: {after:?}"
    );
    assert!(
        after[first_new..].iter().all(|text| text == "new"),
        "stale partial emitted after newer partial: {after:?}"
    );
}

#[test]
fn partial_streams_while_recording_and_skips_busy_engine() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::scripted(
        vec![Ok(None), Ok(None), ScriptedEngine::text("你好")],
        "final",
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");
    capture.push_audio(16_000);

    wait_for_partial(&manager, "你好");
    assert!(
        engine.try_calls.load(Ordering::SeqCst) >= 3,
        "busy engine must be skipped and retried, not queued"
    );
    assert_eq!(engine.transcribe_calls.load(Ordering::SeqCst), 0);
    manager.cancel(&started.session_id).expect("cleanup");
}

#[test]
fn partial_is_gated_on_silence_and_steady_noise() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::scripted(vec![ScriptedEngine::text("noise")], "final");
    let (manager, events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");
    capture.push_samples(&vec![0.0_f32; 48_000]);
    capture.push_samples(&vec![0.1_f32; 48_000]); // loud but flat: 0 dB dynamic range

    std::thread::sleep(Duration::from_millis(900));
    assert_eq!(engine.try_calls.load(Ordering::SeqCst), 0);
    assert_eq!(manager.state().partial_text, "");
    assert!(snapshot(&events)
        .iter()
        .all(|event| event.partial_text.is_empty()));
    manager.cancel(&started.session_id).expect("cleanup");
}

#[test]
fn punctuation_only_partials_are_dropped() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::scripted(
        vec![
            ScriptedEngine::text("."),
            ScriptedEngine::text("。"),
            ScriptedEngine::text("嗯，。"),
            ScriptedEngine::text("好的。"),
        ],
        "final",
    );
    let (manager, events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    for expected_calls in 1..=4 {
        capture.push_audio(8_000);
        assert!(
            wait_until(Duration::from_secs(3), || engine
                .try_calls
                .load(Ordering::SeqCst)
                >= expected_calls),
            "partial decode #{expected_calls} did not run"
        );
    }
    wait_for_partial(&manager, "好的。");
    assert!(snapshot(&events)
        .iter()
        .all(|event| !matches!(event.partial_text.as_str(), "." | "。" | "嗯，。")));
    manager.cancel(&started.session_id).expect("cleanup");
}

#[test]
fn slow_partial_finishing_after_stop_or_cancel_is_dropped() {
    for ending in ["stop", "cancel", "stop_then_cancel"] {
        let stop_session = ending != "cancel";
        let capture = FakeCapture::ok();
        let (engine, entered_rx, release_tx) = ScriptedEngine::gated_try("late partial", "final");
        let (manager, events, _dir) = harness_with(Arc::clone(&capture), engine.clone());
        let started = manager.start().expect("start");
        capture.push_audio(16_000);
        entered_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("partial decode entered");

        let session_id = started.session_id.clone();
        let worker = {
            let manager = Arc::clone(&manager);
            std::thread::spawn(move || {
                if stop_session {
                    manager.stop(&session_id).map(|_| ())
                } else {
                    manager.cancel(&session_id)
                }
            })
        };
        let expected = if stop_session {
            VoiceStatus::Transcribing
        } else {
            VoiceStatus::Idle
        };
        assert!(
            wait_until(Duration::from_secs(2), || manager.state().status
                == expected),
            "session did not reach {expected:?}"
        );
        if ending == "stop_then_cancel" {
            manager
                .cancel(&started.session_id)
                .expect("cancel while joining partial");
        }
        release_tx.send(()).expect("release partial");
        let result = worker.join().expect("worker thread");
        assert_eq!(result.is_ok(), ending != "stop_then_cancel");
        assert_eq!(
            engine.transcribe_calls.load(Ordering::SeqCst),
            usize::from(ending == "stop")
        );

        let events = snapshot(&events);
        assert!(
            events
                .iter()
                .all(|event| event.partial_text != "late partial"),
            "stale partial leaked after leaving Recording"
        );
        assert!(events
            .iter()
            .filter(|event| event.status != VoiceStatus::Recording)
            .all(|event| event.partial_text.is_empty()));
        assert_eq!(manager.state().partial_text, "");
    }
}

#[test]
fn partial_text_rides_ticks_and_clears_on_stop_cancel_and_error() {
    for ending in ["stop", "cancel", "error"] {
        let capture = FakeCapture::ok();
        let engine = ScriptedEngine::scripted(vec![ScriptedEngine::text("你好")], "final");
        let (manager, events, _dir) = harness_with(Arc::clone(&capture), engine);
        let started = manager.start().expect("start");
        capture.push_audio(16_000);
        wait_for_partial(&manager, "你好");

        // The regular 10 Hz tick must also carry the latest partial for late subscribers.
        assert!(
            wait_until(Duration::from_secs(1), || snapshot(&events)
                .iter()
                .filter(|event| event.status == VoiceStatus::Recording)
                .filter(|event| event.partial_text == "你好")
                .count()
                >= 2),
            "10 Hz tick did not carry the latest partial"
        );

        match ending {
            "stop" => {
                manager.stop(&started.session_id).expect("stop");
            }
            "cancel" => {
                manager.cancel(&started.session_id).expect("cancel");
            }
            _ => {
                capture.push_error(VoiceErrorCode::NoInputDevice);
                assert!(wait_until(Duration::from_secs(2), || {
                    snapshot(&events)
                        .last()
                        .is_some_and(|event| event.status == VoiceStatus::Idle)
                }));
            }
        }

        let events = snapshot(&events);
        assert!(
            events
                .iter()
                .filter(|event| event.status != VoiceStatus::Recording)
                .all(|event| event.partial_text.is_empty()),
            "{ending}: non-recording event carried partial text"
        );
        assert_eq!(manager.state().status, VoiceStatus::Idle);
        assert_eq!(manager.state().partial_text, "", "{ending}");
    }
}

#[test]
fn prewarm_never_blocks_start() {
    let capture = FakeCapture::ok();
    let (engine, entered_rx, release_tx) = ScriptedEngine::blocking_prewarm();
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);

    let started_at = Instant::now();
    let started = manager.start().expect("start");
    assert!(
        started_at.elapsed() < Duration::from_millis(500),
        "start() blocked on prewarm"
    );
    entered_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("prewarm ran in background");
    release_tx.send(()).expect("release prewarm");
    assert_eq!(engine.prewarm_calls.load(Ordering::SeqCst), 1);
    manager.cancel(&started.session_id).expect("cleanup");
}

#[test]
fn prewarm_panic_does_not_break_recording_or_final_decode() {
    let capture = FakeCapture::ok();
    let mut engine = ScriptedEngine::new(Vec::new(), "final");
    engine.prewarm_panics = true;
    let engine = Arc::new(engine);
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);

    let started = manager.start().expect("start");
    assert!(wait_until(Duration::from_secs(2), || engine
        .prewarm_calls
        .load(Ordering::SeqCst)
        == 1));
    capture.push_audio(16_000);
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(transcript.text, "final");
}

const RATE: usize = DEFAULT_SAMPLE_RATE as usize;

#[test]
fn pause_commit_freezes_prefix_and_stop_decodes_only_the_tail() {
    let capture = FakeCapture::ok();
    let boundary = 15 * RATE;
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("第二句。"),
        ],
        "第二句。",
        vec![boundary],
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    // 16 s of audio with a pause boundary at 15 s freezes `[0..15 s)` on the very first poll and
    // publishes the committed prefix joined with the freshly decoded 1 s tail.
    capture.push_audio(16 * RATE);
    wait_for_partial(&manager, "第一句。第二句。");
    capture.push_audio(4 * RATE);
    assert!(
        wait_until(Duration::from_secs(3), || engine
            .try_lengths()
            .last()
            .is_some_and(|&len| len == 5 * RATE)),
        "post-commit partial did not decode only the 5 s tail: {:?}",
        engine.try_lengths()
    );

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(transcript.text, "第一句。第二句。");
    assert_eq!(transcript.duration_ms, 20_000);
    assert_eq!(engine.final_lengths(), [5 * RATE]);
    let lengths = engine.try_lengths();
    assert!(
        lengths.contains(&boundary),
        "commit decode missing: {lengths:?}"
    );
    let after_commit = lengths.iter().skip_while(|&&len| len != boundary).skip(1);
    assert!(
        after_commit.into_iter().all(|&len| len <= 5 * RATE),
        "a post-commit partial decoded more than the uncommitted tail: {lengths:?}"
    );
}

#[test]
fn busy_engine_at_commit_retries_the_same_pause_cut() {
    let capture = FakeCapture::ok();
    let boundary = 15 * RATE;
    // `Ok(None)` on the commit tick simulates a busy engine after the pause boundary was already
    // drained; the pending cut must be retried rather than waiting for the 20 s force-cut.
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![
            Ok(None),
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("第二句。"),
        ],
        "第二句。",
        vec![boundary],
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    capture.push_audio(16 * RATE);
    wait_for_partial(&manager, "第一句。第二句。");
    let lengths = engine.try_lengths();
    assert!(
        lengths.starts_with(&[boundary, boundary]),
        "busy commit must retry the same pause cut: {lengths:?}"
    );
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(transcript.text, "第一句。第二句。");
}

#[test]
fn pause_commit_with_sub_min_tail_skips_the_stop_decode() {
    let capture = FakeCapture::ok();
    // Pause 125 ms before the end leaves a 2 000-sample tail (< MIN_TRANSCRIBE_SAMPLES).
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![ScriptedEngine::text("第一句。")],
        "unused",
        vec![16 * RATE - 2_000],
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    capture.push_audio(16 * RATE);
    wait_for_partial(&manager, "第一句。");
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(engine.transcribe_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transcript.text, "第一句。");
    assert_eq!(transcript.elapsed_ms, 0);
    assert_eq!(transcript.duration_ms, 16_000);
}

#[test]
fn energy_fallback_force_cuts_long_dictation_and_transcribes_correctly() {
    let capture = FakeCapture::ok();
    // `pause_boundaries: None` -> no Silero detector -> `EnergySpeechDetector` fallback.
    let engine = ScriptedEngine::scripted(
        vec![
            ScriptedEngine::text("第一句"),
            ScriptedEngine::text("第二句"),
        ],
        "第二句",
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    capture.push_audio(21 * RATE);
    wait_for_partial(&manager, "第一句第二句");
    let cut = engine.try_lengths()[0];
    assert!(
        (15 * RATE..=18 * RATE).contains(&cut),
        "force cut {cut} must stay inside [15 s, 20 s - 2 s]"
    );
    capture.push_audio(RATE);
    assert!(
        wait_until(Duration::from_secs(3), || engine
            .try_lengths()
            .last()
            .is_some_and(|&len| len == 22 * RATE - cut)),
        "post-cut partial did not decode only the tail: {:?}",
        engine.try_lengths()
    );

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(transcript.text, "第一句第二句");
    assert_eq!(transcript.duration_ms, 22_000);
    assert_eq!(engine.final_lengths(), [22 * RATE - cut]);

    // A short recording on the energy path never commits and decodes the whole buffer on Stop.
    let short = manager.start().expect("second start");
    capture.push_audio(3 * RATE);
    wait_for_partial(&manager, "第二句");
    let transcript = manager.stop(&short.session_id).expect("short stop");
    assert_eq!(manager.last_commit_count(), 0);
    assert_eq!(transcript.text, "第二句");
    assert_eq!(engine.final_lengths().last().copied(), Some(3 * RATE));
}
