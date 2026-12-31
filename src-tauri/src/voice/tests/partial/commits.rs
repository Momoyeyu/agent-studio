use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::{harness_with, wait_for_partial, wait_until, FakeCapture, ScriptedEngine};
use crate::voice::capture::lock_buffer;
use crate::voice::session::samples_to_ms;
use crate::voice::{DEFAULT_SAMPLE_RATE, MIN_TRANSCRIBE_SAMPLES};

const RATE: usize = DEFAULT_SAMPLE_RATE as usize;
const FRAME: usize = RATE / 10;
const SPEECH: f32 = 0.25;
const QUIET: f32 = 0.0;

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

fn push_frames(capture: &FakeCapture, runs: &[(f32, usize)]) {
    let capacity: usize = runs.iter().map(|&(_, frames)| frames * FRAME).sum();
    let mut samples = Vec::with_capacity(capacity);
    for &(level, frames) in runs {
        samples.extend(std::iter::repeat_n(level, frames * FRAME));
    }
    capture.push_samples(&samples);
}

fn retained(capture: &FakeCapture) -> usize {
    lock_buffer(&capture.active_buffer()).retained_samples()
}

fn wait_for_retained(capture: &FakeCapture, expected: usize) {
    assert!(
        wait_until(Duration::from_secs(3), || retained(capture) == expected),
        "retained PCM did not reach {expected} samples (now {})",
        retained(capture)
    );
}

fn assert_phrases_once(text: &str, phrases: &[&str]) {
    assert_eq!(text, phrases.concat(), "every phrase must appear once");
    for phrase in phrases {
        assert_eq!(
            text.matches(phrase).count(),
            1,
            "{phrase:?} repeated in {text:?}"
        );
    }
}

// The commit decode leads every run; later decodes must never re-read committed PCM.
fn assert_single_prefix_decode(engine: &ScriptedEngine, prefix_len: usize, max_tail: usize) {
    let lengths = engine.try_lengths();
    assert_eq!(lengths.first(), Some(&prefix_len), "{lengths:?}");
    assert_eq!(
        lengths.iter().filter(|&&len| len == prefix_len).count(),
        1,
        "committed prefix decoded more than once: {lengths:?}"
    );
    assert!(
        lengths[1..]
            .iter()
            .all(|&len| (MIN_TRANSCRIBE_SAMPLES..=max_tail).contains(&len)),
        "post-commit decode escaped the uncommitted tail: {lengths:?}"
    );
}

#[test]
fn commit_at_exact_end_leaves_zero_pcm_and_skips_the_stop_decode() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![ScriptedEngine::text("第一句。")],
        "unused",
        vec![16 * RATE],
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    capture.push_audio(16 * RATE);
    wait_for_retained(&capture, 0);
    wait_for_partial(&manager, "第一句。");
    assert_eq!(engine.try_lengths(), [16 * RATE]);

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_eq!(engine.transcribe_calls.load(Ordering::SeqCst), 0);
    assert_phrases_once(&transcript.text, &["第一句。"]);
    assert_eq!(transcript.duration_ms, 16_000);
}

#[test]
fn zero_pcm_commit_then_short_tail_keeps_tail_words_at_stop_without_recommitting() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("第二句。"),
        ],
        "第二句。",
        vec![16 * RATE],
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    capture.push_audio(16 * RATE);
    wait_for_retained(&capture, 0);
    wait_for_partial(&manager, "第一句。");

    // A sub-`MIN_TRANSCRIBE_SAMPLES` chunk (backs off without committing) then one short phrase with
    // sub-pause gaps (< 800 ms): `phrase_boundaries` yields nothing, so no second commit fires.
    push_frames(&capture, &[(SPEECH, 2)]);
    push_frames(&capture, &[(QUIET, 3), (SPEECH, 10), (QUIET, 2)]);
    wait_for_partial(&manager, "第一句。第二句。");
    assert_eq!(retained(&capture), 17 * FRAME);
    assert_eq!(engine.try_lengths(), [16 * RATE, 17 * FRAME]);

    // Pushed right before Stop, possibly before any worker poll sees it (gap 2 + 2 < 8 frames).
    push_frames(&capture, &[(QUIET, 2), (SPEECH, 4)]);
    let transcript = manager.stop(&started.session_id).expect("stop");
    let tail = 23 * FRAME;
    assert_eq!(manager.last_commit_count(), 1);
    assert_phrases_once(&transcript.text, &["第一句。", "第二句。"]);
    assert_eq!(engine.final_lengths(), [tail]);
    assert_single_prefix_decode(&engine, 16 * RATE, tail);
    assert_eq!(transcript.duration_ms, samples_to_ms(16 * RATE + tail));
}

#[test]
fn tiny_tail_after_commit_still_decodes_the_grown_short_tail_at_stop() {
    let capture = FakeCapture::ok();
    let boundary = 16 * RATE - 2_000;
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
    wait_for_retained(&capture, 2_000);
    wait_for_partial(&manager, "第一句。");
    // Sub-`MIN_TRANSCRIBE_SAMPLES` leftover: skipped for the post-commit tail decode, kept for later.
    assert_eq!(engine.try_lengths(), [boundary]);

    push_frames(&capture, &[(QUIET, 3), (SPEECH, 8), (QUIET, 2)]);
    wait_for_partial(&manager, "第一句。第二句。");
    let tail = 2_000 + 13 * FRAME;
    assert_eq!(retained(&capture), tail);

    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_phrases_once(&transcript.text, &["第一句。", "第二句。"]);
    assert_eq!(engine.final_lengths(), [tail]);
    assert_single_prefix_decode(&engine, boundary, tail);
}

#[test]
fn energy_phrase_commit_below_min_tail_keeps_short_tail_words_without_recommitting() {
    let capture = FakeCapture::ok();
    // No scripted detector: exercises the energy pause commit added in 3b675e82, which commits well
    // below the 15 s VAD minimum. Quiet frames stay the majority for the energy fallback gate.
    let engine = ScriptedEngine::scripted(
        vec![
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("尾句。"),
        ],
        "尾句。",
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    // 1.0 s phrase, 1.0 s pause, 0.2 s phrase, 0.9 s pause, 0.2 s resumed phrase, 0.2 s quiet:
    // two energy boundaries (frames 15 and 26) -> commits up to the latest (2.6 s), leaving 0.9 s.
    push_frames(
        &capture,
        &[
            (SPEECH, 10),
            (QUIET, 10),
            (SPEECH, 2),
            (QUIET, 9),
            (SPEECH, 2),
            (QUIET, 2),
        ],
    );
    wait_for_partial(&manager, "第一句。尾句。");
    let cut = 26 * FRAME;
    let tail = 9 * FRAME;
    assert_eq!(retained(&capture), tail);
    assert_eq!(engine.try_lengths(), [cut, tail]);

    // Gap 2 + 3 = 5 frames (< 800 ms): no second commit even if polled before Stop.
    push_frames(&capture, &[(QUIET, 3), (SPEECH, 1), (QUIET, 2)]);
    let grown_tail = tail + 6 * FRAME;
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 1);
    assert_phrases_once(&transcript.text, &["第一句。", "尾句。"]);
    assert_eq!(engine.final_lengths(), [grown_tail]);
    assert_single_prefix_decode(&engine, cut, grown_tail);
    assert_eq!(transcript.duration_ms, samples_to_ms(cut + grown_tail));
}

#[test]
fn second_commit_after_zero_pcm_commit_uses_absolute_offsets_without_recommitting_prefix() {
    let capture = FakeCapture::ok();
    let engine = ScriptedEngine::with_pause_boundaries(
        vec![
            ScriptedEngine::text("第一句。"),
            ScriptedEngine::text("第二句。"),
            ScriptedEngine::text("第三句。"),
        ],
        "第三句。",
        vec![16 * RATE],
    );
    let (manager, _events, _dir) = harness_with(Arc::clone(&capture), Arc::clone(&engine) as _);
    let started = manager.start().expect("start");

    capture.push_audio(16 * RATE);
    wait_for_retained(&capture, 0);
    wait_for_partial(&manager, "第一句。");

    // Fresh tail after the zero-PCM commit: leading quiet (0.3 s), phrase (1.0 s), 0.9 s pause,
    // resumed phrase (0.4 s) -> energy cut at frame 17 (1.7 s into the tail), leaving 0.9 s.
    push_frames(
        &capture,
        &[(QUIET, 3), (SPEECH, 10), (QUIET, 9), (SPEECH, 4)],
    );
    wait_for_partial(&manager, "第一句。第二句。第三句。");
    let second_segment = 17 * FRAME;
    let tail = 9 * FRAME;
    assert_eq!(retained(&capture), tail);
    assert_eq!(
        engine.try_lengths(),
        [16 * RATE, second_segment, tail],
        "commit #2 must decode only its uncommitted segment, never the 16 s prefix"
    );

    push_frames(&capture, &[(QUIET, 4), (SPEECH, 2)]);
    let grown_tail = tail + 6 * FRAME;
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(manager.last_commit_count(), 2);
    assert_phrases_once(&transcript.text, &["第一句。", "第二句。", "第三句。"]);
    assert_eq!(engine.final_lengths(), [grown_tail]);
    assert_single_prefix_decode(&engine, 16 * RATE, second_segment + tail);
    assert!(
        engine.try_lengths()[3..]
            .iter()
            .all(|&len| len <= grown_tail),
        "decodes after commit #2 must stay inside the post-#2 tail"
    );
    assert_eq!(
        transcript.duration_ms,
        samples_to_ms(16 * RATE + second_segment + grown_tail)
    );
}
