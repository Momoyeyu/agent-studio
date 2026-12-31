// Pause-aligned segment commit accuracy gate against the bundled offline ASR transducer + Silero
// VAD models, fed through `VoiceManager` from in-memory PCM. Opens zero audio devices.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_studio_lib::voice::types::{VoiceModelConfig, DEFAULT_SAMPLE_RATE};
use agent_studio_lib::voice::{OfflineAsrEngine, VoiceEngine, VoiceManager};

use super::metrics::{char_cer, compare_meaning_preservation, identifier_exact_recall};
use super::script_scoring::{match_script_with_disputed, score_against_script};
use super::streaming::{ChunkedCapture, DecodeProbe, ProbedEngine};
use super::wav::load_fixture_16k;
use super::{resolve_harness_env, EN_SCRIPT, ZH_SCRIPT};

const PACE_2X: Duration = Duration::from_millis(50);

struct SegmentedRun {
    commits: usize,
    total_samples: usize,
    final_text: String,
    unsegmented_text: String,
    probe: DecodeProbe,
}

fn run_segmented(
    engine: Arc<OfflineAsrEngine>,
    config: &VoiceModelConfig,
    samples: Vec<f32>,
    use_silero: bool,
) -> SegmentedRun {
    let total_samples = samples.len();
    let unsegmented_text = engine
        .transcribe(config, &samples)
        .expect("unsegmented decode");
    let pushed = Arc::new(AtomicUsize::new(0));
    let (probed, probe) = if use_silero {
        ProbedEngine::new(engine)
    } else {
        ProbedEngine::without_detector(engine)
    };
    let manager = Arc::new(VoiceManager::new(
        Arc::new(ChunkedCapture {
            samples,
            pace: PACE_2X,
            pushed: Arc::clone(&pushed),
            ..Default::default()
        }),
        probed,
    ));
    let started = manager.start().expect("start");
    let deadline = Instant::now() + Duration::from_secs(60);
    while pushed.load(Ordering::SeqCst) < total_samples && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        pushed.load(Ordering::SeqCst) >= total_samples,
        "feeder stalled"
    );
    // Let at least one post-feed partial poll observe the final pause boundary before Stop.
    std::thread::sleep(Duration::from_millis(1_000));
    let final_text = manager.stop(&started.session_id).expect("stop").text;
    let commits = manager.last_commit_count();
    let probe = probe
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    SegmentedRun {
        commits,
        total_samples,
        final_text,
        unsegmented_text,
        probe,
    }
}

// Prints the accuracy row (raw-script + symmetric digit-normalized upstream-script scores) and
// returns `(segmented_norm_cer_vs_script, unsegmented_norm_cer_vs_script)`.
fn report_case(label: &str, script: &str, run: &SegmentedRun, identifiers: &[&str]) -> (f64, f64) {
    let rate = DEFAULT_SAMPLE_RATE as usize;
    let seg_raw_cer = char_cer(script, &run.final_text).rate;
    let raw_raw_cer = char_cer(script, &run.unsegmented_text).rate;
    let seg_norm = score_against_script(script, &run.final_text);
    let raw_norm = score_against_script(script, &run.unsegmented_text);
    let seg_match = match_script_with_disputed(script, &run.final_text);
    let raw_match = match_script_with_disputed(script, &run.unsegmented_text);
    let (seg_cer, raw_cer) = (seg_norm.norm_char_cer, raw_norm.norm_char_cer);
    let seam_cer = char_cer(&run.unsegmented_text, &run.final_text).rate;
    let seg_script = compare_meaning_preservation(script, &run.final_text);
    let raw_script = compare_meaning_preservation(script, &run.unsegmented_text);
    let expected_ids: Vec<String> = identifiers.iter().map(|id| (*id).to_string()).collect();
    let recall = identifier_exact_recall(&run.final_text, &expected_ids);
    let (stop_samples, stop_ms) = run.probe.finals.last().copied().unwrap_or((0, 0));
    let max_tick_ms = run
        .probe
        .partials
        .iter()
        .map(|(_, ms)| *ms)
        .max()
        .unwrap_or(0);
    println!(
        "[segment-commit:{label}] duration_s={:.2} commits={} partial_ticks={} max_tick_ms={max_tick_ms} stop_decoded_s={:.2} stop_ms={stop_ms} cer_seg={seg_cer:.4} cer_unseg={raw_cer:.4} cer_vs_unseg={seam_cer:.4} raw_script_cer_seg/unseg={seg_raw_cer:.4}/{raw_raw_cer:.4} norm_wer_seg/unseg={:.4}/{:.4} disputed_seg/unseg={}/{} mismatches_seg/unseg={}/{} script_digits_seg={}/{} script_digits_unseg={}/{} script_neg_eq={} id_recall={:.4} missing={:?}",
        run.total_samples as f64 / rate as f64,
        run.commits,
        run.probe.partials.len(),
        stop_samples as f64 / rate as f64,
        seg_norm.norm_word_wer,
        raw_norm.norm_word_wer,
        seg_match.disputed_substitutions,
        raw_match.disputed_substitutions,
        seg_match.mismatch_count,
        raw_match.mismatch_count,
        kept_digit_runs(&seg_script.digit_runs_before, &seg_script.digit_runs_after),
        seg_script.digit_runs_before.len(),
        kept_digit_runs(&raw_script.digit_runs_before, &raw_script.digit_runs_after),
        raw_script.digit_runs_before.len(),
        seg_script.negations_equal,
        recall.rate,
        recall.missing,
    );
    println!("  unsegmented: {:?}", run.unsegmented_text);
    println!("  segmented:   {:?}", run.final_text);
    (seg_cer, raw_cer)
}

fn kept_digit_runs(expected: &[String], actual: &[String]) -> usize {
    let mut remaining = actual.to_vec();
    let mut kept = 0;
    for digit in expected {
        if let Some(index) = remaining.iter().position(|candidate| candidate == digit) {
            remaining.remove(index);
            kept += 1;
        }
    }
    kept
}

// ~27 s: zh + 500 ms + en + 500 ms + zh + 500 ms + en. Speech in the third clip ends at ~18.93 s
// (past the 15 s minimum tail) and Silero emits that pause boundary after 300 ms of trailing
// silence (~19.23 s, before the 20 s force-cut ceiling), so a pause-aligned commit deterministically
// freezes `zh + en + zh` and leaves the final English sentence as the tail decoded by Stop.
#[test]
fn pause_aligned_commit_matches_unsegmented_accuracy_on_multi_sentence_speech() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let rate = DEFAULT_SAMPLE_RATE as usize;
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let pause = vec![0.0_f32; rate / 2];
    let mut pcm = Vec::new();
    for clip in [&zh, &en, &zh, &en] {
        pcm.extend_from_slice(clip);
        pcm.extend_from_slice(&pause);
    }
    pcm.truncate(pcm.len() - pause.len());
    let script = format!("{ZH_SCRIPT} {EN_SCRIPT} {ZH_SCRIPT} {EN_SCRIPT}");

    let engine = Arc::new(OfflineAsrEngine::default());
    let run = run_segmented(engine, &config, pcm, true);
    let (seg_cer, raw_cer) = report_case("pause-27s", &script, &run, &["9", "5", "50"]);

    assert!(run.commits >= 1, "pause-aligned commit must fire");
    let (stop_samples, _) = run.probe.finals.last().copied().expect("Stop decode");
    assert!(
        stop_samples < run.total_samples,
        "Stop must decode only the uncommitted tail ({stop_samples} of {})",
        run.total_samples
    );
    assert!(
        seg_cer <= raw_cer + 0.02,
        "segmented CER {seg_cer:.4} regressed vs unsegmented {raw_cer:.4}"
    );
    // Unchunked single-pass decode has a hard ~40.08 s input ceiling on this offline transducer
    // (SIGABRT, measured in #17 abort study); only inputs within that safe range are decoded unchunked here. Assert the
    // committed pipeline keeps at least as many script digit runs as the unchunked reference and
    // preserves the script's negations (check CER/safety cap when fixtures change).
    let seg_script = compare_meaning_preservation(&script, &run.final_text);
    let raw_script = compare_meaning_preservation(&script, &run.unsegmented_text);
    let seg_kept = kept_digit_runs(&seg_script.digit_runs_before, &seg_script.digit_runs_after);
    let raw_kept = kept_digit_runs(&raw_script.digit_runs_before, &raw_script.digit_runs_after);
    assert!(
        seg_kept >= raw_kept,
        "segment commit kept fewer script digits ({seg_kept}) than unsegmented ({raw_kept})"
    );
    assert!(
        seg_script.negations_equal,
        "segment commit altered script negations: {seg_script:?}"
    );
}

// ~25.5 s: zh + en + zh + en with zero inserted gap (> 20 s force-cut ceiling). Bounds accuracy
// loss when dictation runs without an explicit inter-sentence pause, on both the Silero path and
// the energy-gate fallback (missing/corrupt `silero_vad.onnx`).
#[test]
fn long_dictation_without_inserted_pauses_bounds_commit_accuracy_loss() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let mut pcm = Vec::new();
    for clip in [&zh, &en, &zh, &en] {
        pcm.extend_from_slice(clip);
    }
    let script = format!("{ZH_SCRIPT} {EN_SCRIPT} {ZH_SCRIPT} {EN_SCRIPT}");
    let engine = Arc::new(OfflineAsrEngine::default());

    for (label, use_silero) in [
        ("silero-zero-gap-25.5s", true),
        ("energy-fallback-25.5s", false),
    ] {
        let run = run_segmented(Arc::clone(&engine), &config, pcm.clone(), use_silero);
        let (seg_cer, raw_cer) = report_case(label, &script, &run, &["9", "5", "50"]);
        assert!(run.commits >= 1, "{label}: segment commit must fire");
        let (stop_samples, _) = run.probe.finals.last().copied().expect("Stop decode");
        assert!(
            stop_samples < run.total_samples,
            "{label}: Stop must decode only the tail"
        );
        assert!(
            seg_cer <= raw_cer + 0.05,
            "{label}: segmented CER {seg_cer:.4} regressed vs unsegmented {raw_cer:.4}"
        );
    }
}
