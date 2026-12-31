// Shipped-engine swap guardrails (#17): opt-in, file-injected (zero audio devices/playback).
// Covers >40 s pause-free/rapid zero-join inputs (previously uncatchable SIGABRT), >35 s leading
// silence, manifest-driven hotword traps/coined/seam probes (A/B vs unassisted), and a persistent-
// recognizer multi-session RSS/phys_footprint curve. Every test SKIPs cleanly when its env is unset.

#[cfg(test)]
#[path = "swap_ddiag.rs"]
mod swap_ddiag;

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_studio_lib::voice::capture::rms_dbfs;
use agent_studio_lib::voice::types::DEFAULT_SAMPLE_RATE;
use agent_studio_lib::voice::{
    postprocess_asr_text, DecodeMode, OfflineAsrEngine, VoiceEngine, VoiceManager,
};

use super::script_scoring::assert_script_match_except_disputed;
use super::streaming::{ChunkedCapture, ProbedEngine};
use super::wav::load_fixture_16k;
use super::{load_reference_clips, resolve_harness_env, BufferCapture, ZH_SCRIPT};

const FRAME: usize = 512;
const QUIET_DBFS: f32 = -45.0;

pub(super) const PROBE_DIR_ENV: &str = "AGENT_STUDIO_VOICE_SWAP_PROBE_DIR";
pub(super) const RSS_SESSIONS_ENV: &str = "AGENT_STUDIO_VOICE_SWAP_RSS_SESSIONS";

/// Explicitly labeled target-matching tiers (never conflated):
/// - `exact_token`: whole ASCII word token match (case-insensitive); split/merged tokens miss.
/// - `substring`: case-insensitive substring (matches historical harness rows).
/// - `letters_only`: permissive ASCII-alnum projection match (space/punct-insensitive; surfaces
///   spacing splits like "sub agent"/"work tree" — an upper bound, never called exact).
#[derive(Debug, Clone, Copy)]
pub(super) struct TargetHits {
    pub(super) exact_token: bool,
    pub(super) substring: bool,
    pub(super) letters_only: bool,
}

pub(super) fn score_target(text: &str, target: &str) -> TargetHits {
    let needle = target.to_ascii_lowercase();
    let words = ascii_words(text);
    let letters_text: String = text
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    let letters_needle: String = needle
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect();
    TargetHits {
        exact_token: words.iter().any(|w| w == &needle),
        substring: !needle.is_empty() && text.to_lowercase().contains(&needle),
        letters_only: !letters_needle.is_empty() && letters_text.contains(&letters_needle),
    }
}

fn ascii_words(text: &str) -> Vec<String> {
    text.split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_ascii_lowercase)
        .collect()
}

pub(super) fn shipped_arms() -> Vec<(&'static str, Arc<OfflineAsrEngine>)> {
    vec![
        (
            "greedy_unassisted",
            Arc::new(OfflineAsrEngine::with_decode_mode(DecodeMode::Greedy)),
        ),
        (
            "mbs_unassisted",
            Arc::new(OfflineAsrEngine::with_decode_mode(
                DecodeMode::ModifiedBeamSearch,
            )),
        ),
        ("q3a_shipped", Arc::new(OfflineAsrEngine::new())),
    ]
}

fn rate() -> usize {
    DEFAULT_SAMPLE_RATE as usize
}

// Removes every frame quieter than QUIET_DBFS so the resulting stream has no resumed-energy
// pauses and no quiet runs (worst case for the slice guard: rapid, pause-less speech).
fn strip_pause_frames(pcm: &[f32]) -> Vec<f32> {
    let kept: Vec<f32> = pcm
        .chunks(FRAME)
        .filter(|frame| rms_dbfs(frame) >= QUIET_DBFS)
        .flatten()
        .copied()
        .collect();
    assert!(kept.chunks(FRAME).all(|f| rms_dbfs(f) >= QUIET_DBFS));
    kept
}

fn fill_to(pool: &[f32], seconds: usize) -> Vec<f32> {
    assert!(!pool.is_empty());
    let target = seconds * rate();
    pool.iter().copied().cycle().take(target).collect()
}

// Runs a paced live session (ChunkedCapture) through stop, returning (text, commits, stop_ms).
fn run_paced(
    engine: Arc<dyn VoiceEngine>,
    samples: Vec<f32>,
    pace: Duration,
) -> (String, usize, u128) {
    let total = samples.len();
    let pushed = Arc::new(AtomicUsize::new(0));
    let manager = Arc::new(VoiceManager::new(
        Arc::new(ChunkedCapture {
            samples,
            pace,
            pushed: Arc::clone(&pushed),
            ..Default::default()
        }),
        engine,
    ));
    let started = manager.start().expect("start");
    let deadline = Instant::now() + Duration::from_secs(90);
    while pushed.load(Ordering::SeqCst) < total && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(pushed.load(Ordering::SeqCst), total, "feeder stalled");
    // Event-free bounded settle: stop waiting once commit count stops growing (~3 checks).
    let mut prev = manager.last_commit_count();
    let mut stable = 0;
    let settle_deadline = Instant::now() + Duration::from_millis(1_500);
    while stable < 3 && Instant::now() < settle_deadline {
        std::thread::sleep(Duration::from_millis(120));
        let now = manager.last_commit_count();
        stable = if now == prev { stable + 1 } else { 0 };
        prev = now;
    }
    let commits = manager.last_commit_count();
    let t_stop = Instant::now();
    let text = manager.stop(&started.session_id).expect("stop").text;
    (text, commits, t_stop.elapsed().as_millis())
}

#[test]
fn gap_free_over_40s_rapid_zero_join_never_aborts_and_decodes() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let engine = shipped_arms()
        .into_iter()
        .find(|(n, _)| *n == "q3a_shipped")
        .expect("shipped arm")
        .1;
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let pool = strip_pause_frames(&[zh.clone(), en.clone()].concat());
    for seconds in [45usize, 60, 75] {
        let pcm = fill_to(&pool, seconds);
        let t = Instant::now();
        let text = engine.transcribe(&config, &pcm).expect("pause-free decode");
        println!(
            "[pause-free {seconds}s] decode_ms={} chars={}",
            t.elapsed().as_millis(),
            text.chars().count()
        );
        assert!(
            !text.trim().is_empty(),
            "pause-free {seconds}s decoded empty"
        );
    }
    // Zero-gap (no inserted silence) clip concatenations >40 s.
    for pairs in [4usize, 6] {
        let mut pcm = Vec::new();
        for _ in 0..pairs {
            pcm.extend_from_slice(&zh);
            pcm.extend_from_slice(&en);
        }
        let secs = pcm.len() as f64 / rate() as f64;
        let t = Instant::now();
        let text = engine.transcribe(&config, &pcm).expect("zero-gap decode");
        println!(
            "[zero-gap {secs:.1}s pairs={pairs}] decode_ms={} chars={}",
            t.elapsed().as_millis(),
            text.chars().count()
        );
        assert!(!text.trim().is_empty());
    }
    // Live manager paths (Silero + STRESS-LABELED forced energy fallback) over a 45 s pause-free
    // stream (fast paced, 5 ms/chunk). Energy gate-outs on low-dynamic synthetic audio are a
    // pre-existing behavior (verified vs prior runs) — reported transparently, never hidden; we
    // assert non-empty on gate-accepted speech (and add an explicitly pause-spliced case).
    let pcm = fill_to(&pool, 45);
    let (silero, probe) = ProbedEngine::new(Arc::clone(&engine));
    let (text, commits, stop_ms) = run_paced(silero, pcm.clone(), Duration::from_millis(5));
    let partial_lens = probe.lock().expect("probe").partials.len();
    println!(
        "[pause-free 45s live/silero] commits={commits} stop_ms={stop_ms} engine_partial_calls={partial_lens} chars={}",
        text.chars().count()
    );
    assert!(!text.trim().is_empty());
    let gap = vec![0.0_f32; rate() / 2];
    let spliced: Vec<f32> = [&zh, &gap, &en, &gap]
        .into_iter()
        .flat_map(|part| part.iter().copied())
        .cycle()
        .take(45 * rate())
        .collect();
    for (label, stream, require_gate) in [
        ("pause-free 45s (STRESS)", &pcm, false),
        ("pause-spliced 45s (gate-accepted)", &spliced, true),
    ] {
        let gate = agent_studio_lib::voice::capture::measure_speech_activity(stream);
        if require_gate {
            assert!(
                gate.is_speech,
                "pause-spliced gate-accepted fixture failed the energy gate"
            );
        }
        let (energy, energy_probe) = ProbedEngine::without_detector(Arc::clone(&engine));
        let (text_e, commits_e, stop_ms_e) =
            run_paced(energy, stream.clone(), Duration::from_millis(5));
        let partial_calls_e = energy_probe.lock().expect("probe").partials.len();
        let empty_e = text_e.trim().is_empty();
        println!(
            "[live/energy-fallback STRESS {label}] gate_is_speech={} p50={:.1} p95={:.1} dyn={:.1}dB commits={commits_e} engine_partial_calls={partial_calls_e} stop_ms={stop_ms_e} chars={} gate_out_empty={empty_e} preview={:?}",
            gate.is_speech,
            gate.frame_p50_dbfs,
            gate.frame_p95_dbfs,
            gate.dynamic_db(),
            text_e.chars().count(),
            text_e.chars().take(60).collect::<String>(),
        );
        if gate.is_speech {
            assert!(
                !empty_e,
                "energy-fallback live path produced empty transcript on gate-accepted audio ({label})"
            );
        }
    }
}

#[test]
fn leading_silence_over_35s_decodes_tail_script_accurately() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let engine = Arc::new(OfflineAsrEngine::new());
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let mut pcm = vec![0.0_f32; 38 * rate()];
    pcm.extend_from_slice(&zh);
    pcm.extend_from_slice(&vec![0.0_f32; rate() * 3 / 10]);
    println!(
        "[leading-silence] total_s={:.1}",
        pcm.len() as f64 / rate() as f64
    );
    let direct = engine.transcribe(&config, &pcm).expect("engine decode");
    assert_script_match_except_disputed("leading-silence/engine", ZH_SCRIPT, &direct, 0);
    // Manager Stop on immediate push (whole >35 s slice sliced at engine entry).
    let manager = Arc::new(VoiceManager::new(
        Arc::new(BufferCapture {
            samples: pcm.clone(),
        }),
        Arc::clone(&engine) as Arc<dyn VoiceEngine>,
    ));
    let started = manager.start().expect("start");
    let instant = manager.stop(&started.session_id).expect("stop").text;
    assert_script_match_except_disputed("leading-silence/manager-instant", ZH_SCRIPT, &instant, 0);
    // Paced feed so the worker trims pre-speech silence (>30 s) before speech arrives.
    let (paced, commits, _) = run_paced(engine, pcm, Duration::from_millis(2));
    println!("[leading-silence] paced commits={commits}");
    assert_script_match_except_disputed("leading-silence/manager-paced", ZH_SCRIPT, &paced, 0);
}

#[derive(Debug)]
struct ProbeRow {
    stem: String,
    kind: String,
    script: String,
    targets: Vec<String>,
}

fn load_probe_manifest(dir: &Path) -> Vec<ProbeRow> {
    let Ok(text) = std::fs::read_to_string(dir.join("manifest.tsv")) else {
        println!("SKIP swap probes: manifest.tsv missing in {PROBE_DIR_ENV}");
        return Vec::new();
    };
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let stem = cols.next()?.to_string();
            let kind = cols.next()?.to_string();
            let script = cols.next()?.to_string();
            let targets = cols
                .next()
                .unwrap_or("")
                .split(',')
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect();
            Some(ProbeRow {
                stem,
                kind,
                script,
                targets,
            })
        })
        .collect()
}

#[test]
fn hotword_traps_coined_probes_from_manifest_dir() {
    let Some((config, _)) = resolve_harness_env() else {
        return;
    };
    let Some(dir) = std::env::var_os(PROBE_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
    else {
        println!("SKIP swap probes: {PROBE_DIR_ENV} unset");
        return;
    };
    let rows = load_probe_manifest(&dir);
    if rows.is_empty() {
        return;
    }
    let arms = shipped_arms();
    for (_, engine) in &arms {
        engine.prewarm(&config);
    }
    let mbs_arm = arms
        .iter()
        .position(|(name, _)| *name == "mbs_unassisted")
        .expect("mbs arm");
    let shipped_arm = arms
        .iter()
        .position(|(name, _)| *name == "q3a_shipped")
        .expect("shipped arm");
    // hits[(arm, kind)] = [exact, substring, letters_only, total]
    let mut hits: std::collections::BTreeMap<(String, String), [usize; 4]> = Default::default();
    let mut trap_losses_vs_mbs: Vec<String> = Vec::new();
    let mut coined_exact = vec![0usize; arms.len()];
    let mut coined_total = 0usize;
    for row in &rows {
        let wav = format!("{}.wav", row.stem);
        let pcm = load_fixture_16k(&dir, &wav);
        let targets_n = row.targets.len();
        if row.kind == "coined" {
            coined_total += targets_n;
        }
        // Arm-major exact-token hits per target (for shipped vs unassisted-MBS comparison).
        let mut per_arm_scores: Vec<Vec<TargetHits>> = Vec::with_capacity(arms.len());
        for (arm_index, (name, engine)) in arms.iter().enumerate() {
            let raw = engine
                .transcribe(&config, &pcm)
                .unwrap_or_else(|e| panic!("{} {name} decode failed: {e}", row.stem));
            let text = postprocess_asr_text(&raw);
            if row.kind == "zh_control" && arm_index == shipped_arm {
                assert_script_match_except_disputed(&row.stem, &row.script, &text, 0);
            }
            let scores: Vec<TargetHits> = row
                .targets
                .iter()
                .map(|target| {
                    let scored = score_target(&text, target);
                    let tally = hits
                        .entry(((*name).to_string(), row.kind.clone()))
                        .or_default();
                    tally[0] += usize::from(scored.exact_token);
                    tally[1] += usize::from(scored.substring);
                    tally[2] += usize::from(scored.letters_only);
                    tally[3] += 1;
                    if row.kind == "coined" && scored.exact_token {
                        coined_exact[arm_index] += 1;
                    }
                    scored
                })
                .collect();
            println!(
                "[probe {} {} {name}] targets={:?} missing_exact={:?} text={text}",
                row.kind,
                row.stem,
                row.targets,
                row.targets
                    .iter()
                    .zip(scores.iter())
                    .filter(|(_, hit)| !hit.exact_token)
                    .map(|(target, _)| target)
                    .collect::<Vec<_>>()
            );
            per_arm_scores.push(scores);
        }
        if row.kind == "trap" {
            for (target_idx, target) in row.targets.iter().enumerate() {
                let mbs = per_arm_scores[mbs_arm][target_idx];
                let shipped = per_arm_scores[shipped_arm][target_idx];
                let lost_exact = mbs.exact_token && !shipped.exact_token;
                let lost_letters = mbs.letters_only && !shipped.letters_only;
                if lost_exact || lost_letters {
                    trap_losses_vs_mbs.push(format!("{}:{target}", row.stem));
                }
            }
        }
    }
    for ((arm, kind), t) in &hits {
        println!(
            "[probe-summary] {arm:<18} {kind:<10} exact={}/{} substring={}/{} letters_only={}/{}",
            t[0], t[3], t[1], t[3], t[2], t[3]
        );
    }
    let coined_names: Vec<&str> = arms.iter().map(|(name, _)| *name).collect();
    println!(
        "[coined] total={coined_total} arms={coined_names:?} exact={coined_exact:?} (diagnostic only; not hotword-listed)"
    );
    assert!(
        trap_losses_vs_mbs.is_empty(),
        "Q3a lost trap targets vs unassisted MBS: {trap_losses_vs_mbs:?}"
    );
}

fn pid_memory_mb() -> (Option<f64>, Option<f64>) {
    let pid = std::process::id().to_string();
    let rss_mb = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &pid])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|kb| kb / 1_024.0);
    let fp_mb = phys_footprint_mb(&pid);
    (rss_mb, fp_mb)
}

#[cfg(target_os = "macos")]
fn phys_footprint_mb(pid: &str) -> Option<f64> {
    let out = std::process::Command::new("vmmap")
        .args(["--summary", pid])
        .output()
        .ok()?;
    let text = String::from_utf8(out.stdout).ok()?;
    let line = text.lines().find(|l| l.contains("Physical footprint:"))?;
    let raw = line.split(':').nth(1)?.trim();
    let value: f64 = raw
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect::<String>()
        .parse()
        .ok()?;
    Some(match raw.chars().last() {
        Some('K' | 'k') => value / 1_024.0,
        Some('G' | 'g') => value * 1_024.0,
        _ => value,
    })
}

#[cfg(not(target_os = "macos"))]
fn phys_footprint_mb(_pid: &str) -> Option<f64> {
    None
}

fn loadavg_text() -> String {
    #[cfg(target_os = "macos")]
    let out = std::process::Command::new("sysctl")
        .args(["-n", "vm.loadavg"])
        .output()
        .ok();
    #[cfg(not(target_os = "macos"))]
    let out = None::<std::process::Output>;
    out.and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .or_else(|| std::fs::read_to_string("/proc/loadavg").ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "n/a".into())
}

fn median(values: &mut [f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(|a, b| a.total_cmp(b));
    Some(values[values.len() / 2])
}

#[test]
fn persistent_recognizer_rss_footprint_curve() {
    let sessions: usize = std::env::var(RSS_SESSIONS_ENV)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if sessions == 0 {
        println!("SKIP RSS/FP curve: {RSS_SESSIONS_ENV} unset/0");
        return;
    }
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let clips = load_reference_clips(&fixture_dir);
    let (rss0, fp0) = pid_memory_mb();
    let load = loadavg_text();
    println!(
        "{}",
        serde_json::json!({"event":"pre","rss_mb":rss0,"fp_mb":fp0,"load":load})
    );
    let engine = Arc::new(OfflineAsrEngine::new());
    let t_load = Instant::now();
    engine.prewarm(&config);
    let (rss1, fp1) = pid_memory_mb();
    println!(
        "{}",
        serde_json::json!({"event":"post_prewarm","load_ms":t_load.elapsed().as_millis(),"rss_mb":rss1,"fp_mb":fp1})
    );
    let mut rss_series = Vec::new();
    let mut fp_series = Vec::new();
    for session in 0..sessions {
        let (clip, samples, _) = &clips[session % clips.len()];
        let manager = Arc::new(VoiceManager::new(
            Arc::new(BufferCapture {
                samples: samples.clone(),
            }),
            Arc::clone(&engine) as Arc<dyn VoiceEngine>,
        ));
        let started = manager.start().expect("start");
        let t = Instant::now();
        let text = manager
            .stop(&started.session_id)
            .expect("session decode")
            .text;
        let (rss, fp) = pid_memory_mb();
        rss_series.extend(rss);
        fp_series.extend(fp);
        println!(
            "{}",
            serde_json::json!({"event":"session","i":session,"clip":clip,"decode_ms":t.elapsed().as_millis(),"rss_mb":rss,"fp_mb":fp,"chars":text.chars().count(),"load":loadavg_text()})
        );
        assert!(!text.trim().is_empty(), "session {session} decoded empty");
    }
    let split = (sessions / 5).min(5);
    let mut first_rss = rss_series[..split].to_vec();
    let mut last_rss = rss_series[rss_series.len() - split..].to_vec();
    let mut first_fp = fp_series[..split.min(fp_series.len())].to_vec();
    let mut last_fp = fp_series[fp_series.len().saturating_sub(split)..].to_vec();
    println!(
        "[rss-curve summary] sessions={sessions} pre_rss={rss0:?} post_warm_rss={rss1:?} rss_first_med={:?} rss_last_med={:?} fp_post_warm={fp1:?} fp_first_med={:?} fp_last_med={:?}",
        median(&mut first_rss),
        median(&mut last_rss),
        median(&mut first_fp),
        median(&mut last_fp)
    );
}

#[test]
fn target_matching_tiers_and_pause_stripping_stay_explicit() {
    // Whole-token exact: "sub agent" is a spacing split (misses exact, hits permissive letters_only).
    let hit = score_target("Spawn a subagent on the worktree", "subagent");
    assert!(hit.exact_token && hit.substring && hit.letters_only);
    let split = score_target("Spawn a sub agent", "subagent");
    assert!(!split.exact_token && !split.substring && split.letters_only);
    let subtree = score_target("worktrees", "worktree");
    assert!(!subtree.exact_token && subtree.substring && subtree.letters_only);
    let spaced = score_target("on the work tree today", "worktree");
    assert!(!spaced.exact_token && !spaced.substring && spaced.letters_only);
    let inserted = score_target("work on the tree", "worktree");
    assert!(!inserted.exact_token && !inserted.substring && !inserted.letters_only);
    assert!(!score_target("plain text", "").substring);
    // Pause stripping keeps only >=-45 dBFS frames (drops quiet pauses entirely).
    let mut pcm = vec![0.2_f32; FRAME * 2];
    pcm.extend_from_slice(&vec![0.0_f32; FRAME * 3]);
    pcm.extend_from_slice(&vec![0.2_f32; FRAME]);
    assert_eq!(strip_pause_frames(&pcm).len(), FRAME * 3);
}

// DISCLOSED DIAGNOSTIC / NON-GATING (#17, lead-authorized): runs ONLY the two items aborted after
// clip 6's inline strict-gate assert in `offline_asr_transcribes_reference_and_attenuated_clips_
// accurately` (en.wav -25dB, and the main.rs quiet-zh padded check with ORIGINAL assert semantics
// recorded as booleans) plus its live streaming view. Records verbatim output + script/disputed
// metrics via read-only scorers; asserts NO script correctness here (the strict gate in main.rs
// stays completely unchanged and keeps asserting loudly).
#[test]
fn diagnostic_aborted_reference_items_non_gating() {
    use agent_studio_lib::voice::capture::measure_speech_activity;

    use super::script_scoring::{match_script_with_disputed, score_against_script};
    use super::synth::{attenuate, pink_noise};
    use super::{normalize_for_compare, EN_SCRIPT};

    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let report = |label: &str, script: &str, hyp: &str| {
        let s = score_against_script(script, hyp);
        let m = match_script_with_disputed(script, hyp);
        let raw_exact = normalize_for_compare(script) == normalize_for_compare(hyp);
        println!(
            "DIAG-NONGATING [{label}] text={hyp:?} | raw_cer/wer/mixed={:.4}/{:.4}/{:.4} norm_cer/wer/tok={:.4}/{:.4}/{:.4} norm_exact_no_disputed={} raw_norm_exact={raw_exact} disputed={} {:?} mismatches={} first={:?} would_accept_strict(cap=1)={}",
            s.raw_char_cer,
            s.raw_word_wer,
            s.raw_mixed_cer,
            s.norm_char_cer,
            s.norm_word_wer,
            s.norm_token_cer,
            m.exact_without_disputed(),
            m.disputed_substitutions,
            m.disputed_pairs,
            m.mismatch_count,
            m.mismatches.iter().take(3).collect::<Vec<_>>(),
            m.accepted(1)
        );
    };
    let engine = Arc::new(OfflineAsrEngine::new());
    let t_warm = Instant::now();
    engine.prewarm(&config);
    println!("DIAG-NONGATING prewarm_ms={}", t_warm.elapsed().as_millis());
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let en_quiet = attenuate(&en, 25.0);
    let t = Instant::now();
    let en_text = engine
        .transcribe(&config, &en_quiet)
        .expect("en -25dB decode");
    println!(
        "DIAG-NONGATING [en.wav -25dB] decode_ms={}",
        t.elapsed().as_millis()
    );
    report("en.wav -25dB", EN_SCRIPT, &en_text);

    // Mirror main.rs's trailing padded check (zh -25dB inside 2 s pink -45dBFS each side).
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let mut padded = pink_noise(32_000, -45.0);
    padded.extend_from_slice(&attenuate(&zh, 25.0));
    padded.extend_from_slice(&pink_noise(32_000, -45.0));
    let stats = measure_speech_activity(&padded);
    let padded_text = engine.transcribe(&config, &padded).expect("padded decode");
    println!(
        "DIAG-NONGATING [main.rs padded zh -25dB pink -45dBFS] original_assert_speech_gate_would_pass={} original_assert_nonempty_would_pass={} rms_dbfs={:.1} p50={:.1}",
        stats.is_speech,
        !normalize_for_compare(&padded_text).is_empty(),
        stats.rms_dbfs,
        stats.frame_p50_dbfs
    );
    report("main.rs padded zh -25dB", ZH_SCRIPT, &padded_text);
    // Live streaming view (fast-paced, identical pace to streaming.rs's quiet check; NON-GATING).
    let (probed, probe) = ProbedEngine::new(Arc::clone(&engine));
    let (live_text, commits, stop_ms) = run_paced(probed, padded, Duration::from_millis(25));
    let (partials, first_partial_ms) = {
        let p = probe.lock().expect("probe");
        (
            p.partials.len(),
            p.partials
                .first()
                .map(|(n, _)| (*n as u64) * 1_000 / u64::from(DEFAULT_SAMPLE_RATE)),
        )
    };
    println!(
        "DIAG-NONGATING [padded live (25ms/chunk pace)] engine_partial_calls={partials} first_partial_at_clip_ms={first_partial_ms:?} commits={commits} stop_ms={stop_ms}"
    );
    report("padded live (fast-paced)", ZH_SCRIPT, &live_text);
}
