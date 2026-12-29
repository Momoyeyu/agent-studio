use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use super::{harness_with, wait_until, FakeCapture};
use crate::voice::partial::{next_interval, publish};
use crate::voice::{
    VoiceEngine, VoiceError, VoiceErrorCode, VoiceManager, VoiceModelConfig, VoiceStateEvent,
    VoiceStatus,
};

type Reply = Result<Option<String>, VoiceError>;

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
        }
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
        _samples: &[f32],
    ) -> Result<String, VoiceError> {
        self.transcribe_calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.final_text.clone())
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

    fn try_transcribe(&self, _config: &VoiceModelConfig, _samples: &[f32]) -> Reply {
        self.try_calls.fetch_add(1, Ordering::SeqCst);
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
