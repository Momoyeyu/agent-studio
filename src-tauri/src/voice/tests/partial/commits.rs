use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::{harness_with, wait_for_partial, wait_until, FakeCapture, ScriptedEngine};
use crate::voice::DEFAULT_SAMPLE_RATE;

const RATE: usize = DEFAULT_SAMPLE_RATE as usize;

#[test]
fn stopping_during_a_phrase_commit_decodes_the_tail_only_once() {
    let capture = FakeCapture::ok();
    let (engine, entered, release) = ScriptedEngine::gated_try("第一句。", "第二句。");
    let (manager, _events, _dir) = harness_with(capture.clone(), engine.clone());
    let started = manager.start().expect("start");
    let mut audio = vec![0.0; 5 * RATE];
    audio[..RATE].fill(0.25);
    audio[2 * RATE..3 * RATE].fill(0.25);
    capture.push_samples(&audio);
    entered
        .recv_timeout(Duration::from_secs(3))
        .expect("decode began");

    let stop = std::thread::spawn(move || manager.stop(&started.session_id));
    assert!(wait_until(Duration::from_secs(3), || capture.is_released()));
    release.send(()).unwrap();
    let transcript = stop.join().unwrap().expect("stop");
    assert_eq!(engine.try_lengths(), [3 * RATE / 2]);
    assert_eq!(engine.final_lengths(), [7 * RATE / 2]);
    assert_eq!(transcript.text, "第一句。第二句。");
}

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

    let short = manager.start().expect("second start");
    capture.push_audio(3 * RATE);
    wait_for_partial(&manager, "第二句");
    let transcript = manager.stop(&short.session_id).expect("short stop");
    assert_eq!(manager.last_commit_count(), 0);
    assert_eq!(transcript.text, "第二句");
    assert_eq!(engine.final_lengths().last().copied(), Some(3 * RATE));
}

#[test]
fn continuous_dictation_past_two_minutes_commits_every_segment_and_keeps_the_tail() {
    let capture = FakeCapture::ok();
    let boundaries: Vec<usize> = (1..=6).map(|i| i * 20 * RATE).collect();
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![ScriptedEngine::text("句子。")],
        "尾句。",
        boundaries,
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    for step in 1..=6 {
        capture.push_audio(20 * RATE);
        assert!(
            wait_until(Duration::from_secs(3), || {
                let buffer = capture.active_buffer();
                let guard = crate::voice::capture::lock_buffer(&buffer);
                guard.sample_count() == step * 20 * RATE && guard.retained_samples() == 0
            }),
            "segment {step} did not commit and release its PCM"
        );
    }
    capture.push_audio(10 * RATE);

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 6);
    assert_eq!(transcript.duration_ms, 130_000);
    assert_eq!(transcript.text, format!("{}尾句。", "句子。".repeat(6)));
    assert_eq!(engine.final_lengths(), [10 * RATE]);
}

const FRAME_100MS: usize = RATE / 10;
const LOUD_SPEECH: f32 = 0.25;
const BREATH_DIP: f32 = 0.0001;

fn frame_blocks(runs: &[(f32, usize)]) -> Vec<f32> {
    let mut samples = Vec::with_capacity(runs.iter().map(|&(_, n)| n * FRAME_100MS).sum());
    for &(level, frames) in runs {
        samples.extend(std::iter::repeat_n(level, frames * FRAME_100MS));
    }
    samples
}

// 100 ms loud speech with single-frame breath dips (< 800 ms): no phrase boundaries, but >50% loud
// frames once appended to an early dynamic lead-in, collapsing the whole-session p95-p50 range.
fn push_dense_cycles(capture: &FakeCapture, cycles: usize) -> Vec<f32> {
    let mut samples = Vec::with_capacity(cycles * 10 * FRAME_100MS);
    for _ in 0..cycles {
        samples.extend(std::iter::repeat_n(LOUD_SPEECH, 9 * FRAME_100MS));
        samples.extend(std::iter::repeat_n(BREATH_DIP, FRAME_100MS));
    }
    capture.push_samples(&samples);
    samples
}

fn capture_retained(capture: &FakeCapture) -> usize {
    let buffer = capture.active_buffer();
    let guard = crate::voice::capture::lock_buffer(&buffer);
    guard.retained_samples()
}

#[test]
fn energy_fallback_flip_after_speech_never_trims_real_speech_away() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::scripted(
        vec![
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("第二句。"),
            ScriptedEngine::text("尾句。"),
        ],
        "尾句。",
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    let lead_in = frame_blocks(&[(0.0, 25), (LOUD_SPEECH, 10)]);
    capture.push_samples(&lead_in);
    wait_for_partial(&manager, "第一句。");

    // +32 s (mirror 35.5 s >= 30 s trim threshold, no commit yet before the flip).
    let mut session = lead_in;
    session.extend(push_dense_cycles(&capture, 32));
    assert!(
        !crate::voice::capture::measure_speech_activity(&session).is_speech,
        "fixture must fail the unlatched whole-session gate"
    );
    assert!(
        wait_until(Duration::from_secs(3), || capture_retained(&capture)
            < 22 * RATE),
        "worker never reacted to the dense continuation"
    );
    assert!(
        capture_retained(&capture) > 10 * RATE,
        "pre-speech trim deleted spoken PCM after the gate flipped back to false (retained {} samples)",
        capture_retained(&capture)
    );

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(transcript.text, "第二句。尾句。");
    assert_eq!(engine.transcribe_calls.load(Ordering::SeqCst), 1);
    assert_eq!(transcript.duration_ms, 35_500);
}

#[test]
fn energy_fallback_stop_keeps_committed_segments_after_gate_would_flip() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::scripted(
        vec![
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("第二句。"),
        ],
        "第二句。",
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    // Phrase-pause-phrase lead-in (energy commit at frame 33) whose median stays quiet.
    let lead_in = frame_blocks(&[
        (0.0, 20),
        (LOUD_SPEECH, 8),
        (0.0, 10),
        (LOUD_SPEECH, 8),
        (0.0, 4),
    ]);
    capture.push_samples(&lead_in);
    wait_for_partial(&manager, "第一句。第二句。");
    assert_eq!(capture_retained(&capture), 17 * FRAME_100MS);

    // 17.7 s total tail (< 20 s force-cut, no boundaries), so no further commit can fire either way.
    let mut session = lead_in;
    session.extend(push_dense_cycles(&capture, 16));
    assert!(
        !crate::voice::capture::measure_speech_activity(&session).is_speech,
        "fixture must fail the unlatched whole-session gate"
    );

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(
        transcript.text, "第一句。第二句。",
        "Stop dropped the transcript (incl. committed segment) after a dense continuation"
    );
    assert_eq!(engine.final_lengths(), [177 * FRAME_100MS]);
    assert_eq!(transcript.duration_ms, 21_000);
}
