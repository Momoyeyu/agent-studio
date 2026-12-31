// DISCLOSED NON-GATING diagnostics (#17; never wired into any strict gate; asserts only
// completion/invariants — never script/content correctness). Goals:
// (i) execute the two product-manager sub-checks left unexecuted after the inline strict assert
// in `leading_silence_over_35s_decodes_tail_script_accurately` (instant and 2 ms/chunk
// trimmed-paced) on the identical 38 s digital-zero lead-in fixture with measured path
// provenance; (ii) bounded direct engine-entry isolation (NO detector gate — loud label) over
// <=10 fixtures measuring WHERE filler emissions arise (per-piece shipped-engine replay on a
// test-side RECONSTRUCTED no-hint plan — product capture/slice-guard internals are private and
// are not modified by this diagnostic; shipped whole-fixture output stays authoritative).
// Measurement separation: silence/noise-induced filler insertions (e.g. `嗯。`) and `饭->放`
// (`开饭/开放` homophone variation) are reported as strictly SEPARATE buckets (distinct
// causes/policies/fixes).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agent_studio_lib::voice::capture::{measure_speech_activity, rms_dbfs, MIN_SPEECH_FRAME_DBFS};
use agent_studio_lib::voice::types::DEFAULT_SAMPLE_RATE;
use agent_studio_lib::voice::{
    postprocess_asr_text, AudioCapture, DecodeHints, OfflineAsrEngine, SpeechDetector, VoiceEngine,
    VoiceManager, VoiceModelConfig,
};

use super::super::script_scoring::{match_script_with_disputed, score_against_script};
use super::super::streaming::ChunkedCapture;
use super::super::synth::pink_noise;
use super::super::wav::load_fixture_16k;
use super::super::{normalize_for_compare, resolve_harness_env, BufferCapture, ZH_SCRIPT};
use std::sync::atomic::{AtomicUsize, Ordering};

const RATE: usize = DEFAULT_SAMPLE_RATE as usize;
const FRAME: usize = 512;
const N_MAX: usize = 30 * RATE;
const MIN_ADV: usize = 2 * RATE;
const LATE_QUIET_LO: usize = 22 * RATE;
const QUIET_MIN_FRAMES: usize = 10;
const QUIET_DBFS: f32 = -45.0;
const FALLBACK_LO: usize = 26 * RATE;
const FALLBACK_GUARD: usize = RATE / 10;
const MICRO_TAIL: usize = (RATE * 3) / 2;
const SPEECH_FRAME: usize = RATE / 10;
const QUIET_SPLIT_DBFS: f32 = -48.0;
const PAUSE_FRAMES: usize = 8;

fn sec_val(seconds: f64) -> usize {
    (seconds * RATE as f64).round() as usize
}

fn sec_str(samples: usize) -> String {
    format!("{:.2}s", samples as f64 / RATE as f64)
}

/// Mechanical reporting-only scan for filler interjections in emitted text (NOT ground truth;
/// verbatim text printed alongside is authoritative).
fn filler_hits(text: &str) -> Vec<String> {
    const FILLERS: [&str; 6] = ["嗯", "啊", "呃", "哼", "哦", "唔"];
    text.split(|ch: char| "，。！？、,.!? \n".contains(ch))
        .filter(|seg| !seg.is_empty() && FILLERS.contains(seg))
        .map(str::to_string)
        .collect()
}

// ---- RECONSTRUCTED test-side mirror (phrase-first capture split + no-hint late slicer) ----
fn mirror_phrase_bounds(samples: &[f32]) -> Vec<usize> {
    let mut previous_end: Option<usize> = None;
    let mut pending_cut: Option<usize> = None;
    let mut out = Vec::new();
    let (frames, _) = samples.as_chunks::<SPEECH_FRAME>();
    for (index, frame) in frames.iter().enumerate() {
        let level = rms_dbfs(frame);
        let speech = level >= MIN_SPEECH_FRAME_DBFS;
        if level < QUIET_SPLIT_DBFS || (!speech && previous_end.is_none()) {
            continue;
        }
        let end = previous_end.replace(index + 1);
        if let Some(prev) = end {
            if index - prev >= PAUSE_FRAMES {
                pending_cut = Some((prev + index) / 2 * SPEECH_FRAME);
            }
        }
        if speech {
            if let Some(cut) = pending_cut.take() {
                out.push(cut);
            }
        }
    }
    out
}

fn quietest_frame(pcm: &[f32], lo: usize, hi: usize) -> Option<usize> {
    let mut best: Option<(f32, usize)> = None;
    let mut pos = lo;
    while pos + FRAME <= hi {
        let energy: f32 = pcm[pos..pos + FRAME].iter().map(|s| s * s).sum();
        if best.is_none_or(|(e, _)| energy < e) {
            best = Some((energy, pos));
        }
        pos += FRAME;
    }
    best.map(|(_, p)| p)
}

fn latest_quiet_run_mid(pcm: &[f32], lo: usize, hi: usize) -> Option<usize> {
    let (mut last_mid, mut start, mut len) = (None, None, 0usize);
    let mut pos = lo;
    while pos + FRAME <= hi {
        if rms_dbfs(&pcm[pos..pos + FRAME]) < QUIET_DBFS {
            start.get_or_insert(pos);
            len += 1;
        } else {
            if len >= QUIET_MIN_FRAMES {
                last_mid = start.map(|st| (st + pos) / 2);
            }
            start = None;
            len = 0;
        }
        pos += FRAME;
    }
    if len >= QUIET_MIN_FRAMES {
        last_mid = start.map(|st| (st + pos) / 2);
    }
    last_mid.map(|m| m.clamp(lo, hi.saturating_sub(1)))
}

#[derive(Debug, Clone, Copy)]
struct MirrorPiece {
    start: usize,
    end: usize,
    cut: &'static str,
}

fn choose_cut_no_hint(pcm: &[f32], ph_end: usize, pos: usize) -> (usize, &'static str) {
    let win_end = pos + N_MAX;
    let cap = if ph_end - win_end < MICRO_TAIL {
        ph_end - MICRO_TAIL
    } else {
        win_end
    };
    let min_cut = pos + MIN_ADV;
    let late_lo = (pos + LATE_QUIET_LO).max(min_cut + 1);
    if late_lo < cap {
        if let Some(mid) =
            latest_quiet_run_mid(pcm, late_lo, cap + FRAME).filter(|&c| c > min_cut && c <= cap)
        {
            return (mid, "quiet_run_mid_late");
        }
    }
    let fb_lo = (pos + FALLBACK_LO).max(min_cut + 1);
    let fb_hi = cap.min(win_end).saturating_sub(FALLBACK_GUARD);
    if let Some(cut) = quietest_frame(pcm, fb_lo, fb_hi + 1).filter(|&c| c > min_cut && c <= cap) {
        return (cut, "quietest_near_ceiling");
    }
    ((late_lo + cap) / 2, "late_mid_defensive")
}

/// RECONSTRUCTED no-hint plan (test-side mirror; NOT shipped-internal telemetry).
fn mirror_plan_no_hint(pcm: &[f32]) -> Vec<MirrorPiece> {
    let mut bounds = mirror_phrase_bounds(pcm);
    bounds.push(pcm.len());
    let (mut pieces, mut off) = (Vec::new(), 0usize);
    for ph_end in bounds {
        let (ph_start, mut pos) = (off, off);
        off = ph_end;
        let mut cuts: Vec<(usize, &'static str)> = Vec::new();
        while ph_end - pos > N_MAX {
            let (cut, kind) = choose_cut_no_hint(pcm, ph_end, pos);
            assert!(cut > pos + MIN_ADV && cut < ph_end && cut <= pos + N_MAX);
            cuts.push((cut, kind));
            pos = cut;
        }
        if ph_end - pos < MICRO_TAIL {
            let prior = cuts
                .get(cuts.len().wrapping_sub(2))
                .map_or(ph_start, |c| c.0);
            let lo = prior + MIN_ADV + 1;
            let hi = ph_end.saturating_sub(MICRO_TAIL);
            if lo < hi {
                if let Some(&mut (ref mut last_cut, ref mut kind)) = cuts.last_mut() {
                    let prev = *last_cut;
                    let new_cut = latest_quiet_run_mid(pcm, lo, hi + FRAME)
                        .filter(|&c| c < prev && c <= hi)
                        .or_else(|| quietest_frame(pcm, lo, hi + 1).filter(|&c| c < prev));
                    if let Some(c) = new_cut {
                        *last_cut = c;
                        *kind = "coalesced_trailing_micro";
                    }
                }
            }
        }
        let mut cursor = ph_start;
        for (cut, kind) in cuts {
            pieces.push(MirrorPiece {
                start: cursor,
                end: cut,
                cut: kind,
            });
            cursor = cut;
        }
        pieces.push(MirrorPiece {
            start: cursor,
            end: ph_end,
            cut: if ph_end == pcm.len() {
                "clip_end"
            } else {
                "phrase_end"
            },
        });
    }
    pieces
}

fn digital_zero_exact(samples: &[f32]) -> bool {
    samples.iter().all(|s| *s == 0.0)
}

fn nonzero_span_s(samples: &[f32]) -> Option<(String, String)> {
    let first = samples.iter().position(|s| *s != 0.0)?;
    let last = samples.iter().rposition(|s| *s != 0.0)?;
    Some((sec_str(first), sec_str(last + 1)))
}

fn clip_with_lead(lead: Vec<f32>, speech: &[f32], tail: &[f32]) -> Vec<f32> {
    let mut out = lead;
    out.extend_from_slice(speech);
    out.extend_from_slice(tail);
    out
}

fn print_metrics(label: &str, script: &str, hyp: &str) {
    let s = score_against_script(script, hyp);
    let m = match_script_with_disputed(script, hyp);
    // Measurement separation: filler insertions vs `开放/开饭` homophone vs other edits.
    let homophone_known = (hyp.contains("开放时间") || hyp.contains("開放"))
        && script.contains("开饭时间")
        && !hyp.contains("开饭");
    println!(
        "D-DIAG-METRICS [{label}] text={hyp:?} | norm_tok_cer={:.4} raw_mixed_cer={:.4} exact_no_disputed={} disputed={} {:?} mismatches={} {:?} | cap0_would_accept={} cap1_would_accept(info)={} | SEPARATED: filler_scan={:?} known_open_meal_homophone(开放/开饭)={homophone_known} norm_raw_exact={}",
        s.norm_token_cer,
        s.raw_mixed_cer,
        m.exact_without_disputed(),
        m.disputed_substitutions,
        m.disputed_pairs,
        m.mismatch_count,
        m.mismatches.iter().take(4).collect::<Vec<_>>(),
        m.accepted(0),
        m.accepted(1),
        filler_hits(hyp),
        normalize_for_compare(script) == normalize_for_compare(hyp),
    );
}

#[derive(Default, Clone)]
struct DetRecord {
    heard_polls: usize,
    accepted_samples: usize,
    finish_result: Option<bool>,
    backend: String,
    drained_ends: usize,
}

struct TrackedDetector {
    inner: Box<dyn SpeechDetector>,
    rec: Arc<Mutex<DetRecord>>,
}

impl SpeechDetector for TrackedDetector {
    fn accept(&mut self, start: usize, samples: &[f32]) -> bool {
        let heard = self.inner.accept(start, samples);
        let mut r = self.rec.lock().expect("det rec");
        r.accepted_samples += samples.len();
        r.heard_polls += usize::from(heard);
        heard
    }
    fn finish(&mut self) -> bool {
        let done = self.inner.finish();
        self.rec.lock().expect("det rec").finish_result = Some(done);
        done
    }
    fn backend(&self) -> &'static str {
        self.inner.backend()
    }
    fn summary(&self) -> String {
        self.inner.summary()
    }
    fn take_pause_boundaries(&mut self) -> Vec<usize> {
        let ends = self.inner.take_pause_boundaries();
        let mut r = self.rec.lock().expect("det rec");
        r.drained_ends += ends.len();
        r.backend = self.backend().to_string();
        ends
    }
}

#[derive(Debug, Clone)]
struct MirrorPieceView {
    span: (usize, usize),
    cut: &'static str,
    digital_zero: bool,
    rms_dbfs: f32,
}

#[derive(Clone)]
struct EngineCall {
    mode: &'static str,
    samples: usize,
    base: Option<usize>,
    hints_rel: Vec<usize>,
    digital_zero: bool,
    nonzero_s: Option<(String, String)>,
    raw_out: Option<String>,
    status: String,
    reconstructed_view: Vec<MirrorPieceView>,
}

struct ProvenanceEngine {
    inner: Arc<OfflineAsrEngine>,
    calls: Arc<Mutex<Vec<EngineCall>>>,
    det: Arc<Mutex<DetRecord>>,
}

impl ProvenanceEngine {
    fn capture(
        &self,
        mode: &'static str,
        samples: &[f32],
        hints: &DecodeHints,
        out: Result<Option<String>, String>,
    ) -> EngineCall {
        let base = hints.base_offset;
        let hints_rel = base.map_or_else(Vec::new, |b| {
            hints
                .boundary_ends
                .iter()
                .map(|e| e.saturating_sub(b))
                .collect()
        });
        let (raw_out, status) = match out {
            Ok(Some(t)) => (Some(t), "ok".to_string()),
            Ok(None) => (None, "busy/skip".to_string()),
            Err(e) => (None, e),
        };
        let reconstructed_view = if samples.len() > N_MAX {
            mirror_plan_no_hint(samples)
                .into_iter()
                .map(|p| {
                    let piece = &samples[p.start..p.end];
                    MirrorPieceView {
                        span: (p.start, p.end),
                        cut: p.cut,
                        digital_zero: digital_zero_exact(piece),
                        rms_dbfs: rms_dbfs(piece),
                    }
                })
                .collect()
        } else {
            Vec::new()
        };
        EngineCall {
            mode,
            samples: samples.len(),
            base,
            hints_rel,
            digital_zero: digital_zero_exact(samples),
            nonzero_s: nonzero_span_s(samples),
            raw_out,
            status,
            reconstructed_view,
        }
    }
}

impl VoiceEngine for ProvenanceEngine {
    fn transcribe(
        &self,
        cfg: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<String, agent_studio_lib::voice::VoiceError> {
        self.transcribe_with_hints(cfg, samples, &DecodeHints::none())
    }

    fn transcribe_with_hints(
        &self,
        cfg: &VoiceModelConfig,
        samples: &[f32],
        hints: &DecodeHints,
    ) -> Result<String, agent_studio_lib::voice::VoiceError> {
        let out = self.inner.transcribe_with_hints(cfg, samples, hints);
        let mapped = out.clone().map(Some).map_err(|e| format!("{e}"));
        let call = self.capture("stop_blocking", samples, hints, mapped);
        self.calls.lock().expect("calls").push(call);
        out
    }

    fn try_transcribe_with_hints(
        &self,
        cfg: &VoiceModelConfig,
        samples: &[f32],
        hints: &DecodeHints,
    ) -> Result<Option<String>, agent_studio_lib::voice::VoiceError> {
        let out = self.inner.try_transcribe_with_hints(cfg, samples, hints);
        let mapped = out.clone().map_err(|e| format!("{e}"));
        let call = self.capture("worker_try", samples, hints, mapped);
        self.calls.lock().expect("calls").push(call);
        out
    }

    fn create_speech_detector(&self, cfg: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
        let inner = self.inner.create_speech_detector(cfg)?;
        self.det.lock().expect("det rec").backend = inner.backend().to_string();
        Some(Box::new(TrackedDetector {
            inner,
            rec: Arc::clone(&self.det),
        }))
    }
}

fn dump_calls(label: &str, calls: &[EngineCall]) {
    println!(
        "D-DIAG-PROVENANCE [{label}] engine_calls={} (worker_try={}, stop_blocking={})",
        calls.len(),
        calls.iter().filter(|c| c.mode == "worker_try").count(),
        calls.iter().filter(|c| c.mode == "stop_blocking").count()
    );
    for (i, c) in calls.iter().enumerate() {
        let raw = c.raw_out.as_deref().unwrap_or("");
        let cleaned = postprocess_asr_text(raw);
        println!(
            "  call#{i} {} samples={} ({}) base_off={:?} hints_rel(count={},first4={:?}) digital_zero_exact={} nonzero_span={:?} status={} | raw={raw:?} -> cleaned={cleaned:?} fillers={:?}",
            c.mode,
            c.samples,
            sec_str(c.samples),
            c.base.map(sec_str),
            c.hints_rel.len(),
            c.hints_rel
                .iter()
                .take(4)
                .map(|h| sec_str(*h))
                .collect::<Vec<_>>(),
            c.digital_zero,
            c.nonzero_s,
            c.status,
            filler_hits(raw)
        );
        if !c.reconstructed_view.is_empty() {
            println!(
                "    call#{i} >30s input: RECONSTRUCTED no-hint mirror view (product plan is private; forwarded hints={} mean shipped plan may differ where hints land in-window) pieces={}",
                c.hints_rel.len(),
                c.reconstructed_view.len()
            );
            for (k, v) in c.reconstructed_view.iter().enumerate() {
                println!(
                    "      mirror_piece#{k} [{}..{}] ({}) cut={} digital_zero_exact={} rms_dbfs={:.1} (per-piece shipped replay for the identical 43.9s fixture is in F5 of direct block)",
                    sec_str(v.span.0),
                    sec_str(v.span.1),
                    sec_str(v.span.1 - v.span.0),
                    v.cut,
                    v.digital_zero,
                    v.rms_dbfs
                );
            }
        }
    }
}

/// #17 non-gating diagnostic (i): run BOTH product-manager sub-checks left unexecuted after the
/// inline strict assert in the leading-silence guardrail test (instant + trimmed-paced
/// @2ms/chunk, same pacing) on the IDENTICAL 38 s zeros lead-in fixture. NON-GATING.
#[test]
fn ddiag_manager_paths_provenance_non_gating() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let lead_samples = 38 * RATE;
    let pcm = clip_with_lead(vec![0.0; lead_samples], &zh, &vec![0.0; sec_val(0.3)]);
    println!(
        "D-DIAG [managers] fixture: lead_zeros={lead_samples} ({}) speech_samples={} tail_zeros={} total={} ({}) gate_helper(100ms) is_speech={}",
        sec_str(lead_samples),
        zh.len(),
        sec_val(0.3),
        pcm.len(),
        sec_str(pcm.len()),
        measure_speech_activity(&pcm).is_speech
    );
    let engine = Arc::new(OfflineAsrEngine::new());
    let t_warm = Instant::now();
    engine.prewarm(&config);
    println!("D-DIAG [managers] prewarm_ms={} (single persistent shipped engine across both manager paths)", t_warm.elapsed().as_millis());

    // (1) Instant manager (unpolled Stop path — same sub-check as the leading-silence guardrail).
    let calls = Arc::new(Mutex::new(Vec::new()));
    let det = Arc::new(Mutex::new(DetRecord::default()));
    let prov = Arc::new(ProvenanceEngine {
        inner: Arc::clone(&engine),
        calls: Arc::clone(&calls),
        det: Arc::clone(&det),
    });
    let manager = Arc::new(VoiceManager::new(
        Arc::new(BufferCapture {
            samples: pcm.clone(),
        }) as Arc<dyn AudioCapture>,
        prov as Arc<dyn VoiceEngine>,
    ));
    let started = manager.start().expect("start");
    let t_stop = Instant::now();
    let instant = manager.stop(&started.session_id).expect("stop").text;
    let instant_stop_ms = t_stop.elapsed().as_millis();
    let commits_i = manager.last_commit_count();
    let (det_i, calls_i) = (
        det.lock().expect("d").clone(),
        calls.lock().expect("c").clone(),
    );
    println!(
        "D-DIAG-PROVENANCE [instant] commits={commits_i} stop_wall_ms={instant_stop_ms} det_backend={:?} det_heard_polls={} det_finish={:?} drained_ends={} (trim CANNOT run if worker never observed !heard_speech; measured via calls/buffer below)",
        det_i.backend, det_i.heard_polls, det_i.finish_result, det_i.drained_ends
    );
    dump_calls("instant", &calls_i);
    print_metrics("manager-instant final", ZH_SCRIPT, &instant);

    // (2) Trimmed-paced manager (same condition as the leading-silence guardrail: 2 ms/chunk
    // feeder, labeled fast-paced).
    let calls = Arc::new(Mutex::new(Vec::new()));
    let det = Arc::new(Mutex::new(DetRecord::default()));
    let prov = Arc::new(ProvenanceEngine {
        inner: Arc::clone(&engine),
        calls: Arc::clone(&calls),
        det: Arc::clone(&det),
    });
    let pushed = Arc::new(AtomicUsize::new(0));
    let capture = Arc::new(ChunkedCapture {
        samples: pcm.clone(),
        pace: Duration::from_millis(2),
        pushed: Arc::clone(&pushed),
        ..Default::default()
    });
    let active = Arc::clone(&capture.active);
    let manager = Arc::new(VoiceManager::new(
        capture as Arc<dyn AudioCapture>,
        prov as Arc<dyn VoiceEngine>,
    ));
    let partial_snaps = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink_snaps = Arc::clone(&partial_snaps);
    manager.set_event_sink(Arc::new(move |event| {
        let mut snaps = sink_snaps.lock().expect("snaps");
        if snaps.last() != Some(&event.partial_text) && !event.partial_text.is_empty() {
            snaps.push(event.partial_text);
        }
    }));
    let started = manager.start().expect("start");
    let deadline = Instant::now() + Duration::from_secs(60);
    while pushed.load(Ordering::SeqCst) < pcm.len() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(pushed.load(Ordering::SeqCst), pcm.len(), "feeder stalled");
    // Mirror the guardrail paced-run settle (bounded <=1.5 s, labeled).
    let (mut prev_c, mut stable) = (manager.last_commit_count(), 0);
    let settle = Instant::now() + Duration::from_millis(1_500);
    while stable < 3 && Instant::now() < settle {
        std::thread::sleep(Duration::from_millis(120));
        let now = manager.last_commit_count();
        stable = if now == prev_c { stable + 1 } else { 0 };
        prev_c = now;
    }
    let (captured_p, retained_p) = active
        .get()
        .map(|b| {
            let buf = b.lock().unwrap_or_else(|p| p.into_inner());
            (buf.sample_count(), buf.retained_samples())
        })
        .unwrap_or((0, 0));
    let t_stop = Instant::now();
    let paced = manager.stop(&started.session_id).expect("stop").text;
    let paced_stop_ms = t_stop.elapsed().as_millis();
    let commits_p = manager.last_commit_count();
    let (det_p, calls_p) = (
        det.lock().expect("d").clone(),
        calls.lock().expect("c").clone(),
    );
    let snaps_p = partial_snaps.lock().expect("snaps").clone();
    println!(
        "D-DIAG-PROVENANCE [trimmed-paced 2ms/chunk] buffer_captured={captured_p} ({}) retained_before_stop={retained_p} ({}) discarded_before_stop={} ({}) -> trim/retention MEASURED | commits={commits_p} stop_wall_ms={paced_stop_ms} det_backend={:?} heard_polls={} det_finish={:?} drained_ends={} partial_events={} last_partial={:?}",
        sec_str(captured_p),
        sec_str(retained_p),
        captured_p.saturating_sub(retained_p),
        sec_str(captured_p.saturating_sub(retained_p)),
        det_p.backend,
        det_p.heard_polls,
        det_p.finish_result,
        det_p.drained_ends,
        snaps_p.len(),
        snaps_p.last().map(|s| s.chars().take(60).collect::<String>())
    );
    dump_calls("trimmed-paced", &calls_p);
    print_metrics("manager-trimmed-paced final", ZH_SCRIPT, &paced);
}

// ---- #17 non-gating diagnostic (ii): bounded direct engine-entry origin isolation (NO detector gate) ----
struct DirectFixture {
    name: &'static str,
    pcm: Vec<f32>,
    has_script: bool,
    replay_pieces: bool,
    notes: &'static str,
}

/// #17 non-gating diagnostic (ii): exactly 10 fixtures (direct engine entry ONLY — NO detector
/// gate!). Zeros-alone
/// [1, 5, 15, 30] s; (d) verbatim (38 s zeros); matched seeded pink-noise lead-ins (-50 / -40 dBFS,
/// pinned synth seed 0x9E3779B9); ceiling-straddling zero lead-ins at 28.0 s (448,000 samples) and
/// 33.0 s (528,000 samples); post-speech retained trailing zeros (zh+en speech + 25.0 s zeros).
#[test]
fn ddiag_direct_origin_isolation_non_gating() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let tail = vec![0.0; sec_val(0.3)];
    let z = |secs: f64| vec![0.0; sec_val(secs)];
    let pink_lead_tail = |dbfs: f32| -> (Vec<f32>, Vec<f32>) {
        // Deterministic pinned-seed harness pink noise (seed 0x9E3779B9) scaled to target RMS dBFS.
        (
            pink_noise(sec_val(38.0), dbfs),
            pink_noise(sec_val(0.3), dbfs),
        )
    };
    let (pink50_lead, pink50_tail) = pink_lead_tail(-50.0);
    let (pink40_lead, pink40_tail) = pink_lead_tail(-40.0);
    let mut speech_zh_en = zh.clone();
    speech_zh_en.extend_from_slice(&en);
    let fixtures = vec![
        DirectFixture { name: "F1_zeros_1s", pcm: z(1.0), has_script: false, replay_pieces: false, notes: "digital zeros alone (16,000 samples)" },
        DirectFixture { name: "F2_zeros_5s", pcm: z(5.0), has_script: false, replay_pieces: false, notes: "digital zeros alone (80,000 samples)" },
        DirectFixture { name: "F3_zeros_15s", pcm: z(15.0), has_script: false, replay_pieces: false, notes: "digital zeros alone (240,000 samples)" },
        DirectFixture { name: "F4_zeros_30s", pcm: z(30.0), has_script: false, replay_pieces: false, notes: "digital zeros alone (480,000 samples; =ceiling)" },
        DirectFixture { name: "F5_d_verbatim_zeros38s", pcm: clip_with_lead(z(38.0), &zh, &tail), has_script: true, replay_pieces: true, notes: "S2(d) verbatim (608,000 zero samples + zh + 4,800)" },
        DirectFixture { name: "F6_pink_m50_lead_matched", pcm: clip_with_lead(pink50_lead, &zh, &pink50_tail), has_script: true, replay_pieces: true, notes: "matched pink -50dBFS lead/tail (seeded); gate-context: below -40dBFS frame floor" },
        DirectFixture { name: "F7_pink_m40_lead_matched", pcm: clip_with_lead(pink40_lead, &zh, &pink40_tail), has_script: true, replay_pieces: true, notes: "matched pink -40dBFS lead/tail (seeded); gate-context ONLY: at -40dBFS speech-frame floor (live interpretation labeled)" },
        DirectFixture { name: "F8_straddle_zeros28s", pcm: clip_with_lead(z(28.0), &zh, &tail), has_script: true, replay_pieces: true, notes: "zero lead 28.0s (448,000 samples; sub-ceiling, straddles cut search)" },
        DirectFixture { name: "F9_straddle_zeros33s", pcm: clip_with_lead(z(33.0), &zh, &tail), has_script: true, replay_pieces: true, notes: "zero lead 33.0s (528,000 samples; crosses 30s ceiling)" },
        DirectFixture { name: "F10_post_speech_zeros25s", pcm: clip_with_lead(speech_zh_en, &[], &z(25.0)), has_script: false, replay_pieces: true, notes: "zh+en speech then 25.0s trailing zeros (400,000 samples; post-speech zero-stretch exposure; no strict script here)" },
    ];
    assert_eq!(fixtures.len(), 10);
    let engine = OfflineAsrEngine::new();
    let t_warm = Instant::now();
    engine.prewarm(&config);
    println!(
        "D-DIAG [direct] prewarm_ms={} (ONE persistent shipped engine; DIRECT-ONLY = NO detector gate!) fixtures=10",
        t_warm.elapsed().as_millis()
    );
    for f in &fixtures {
        println!(
            "\nD-DIAG-FIXTURE {} samples={} ({}) digital_zero_exact={} nonzero_span={:?} gate_helper_is_speech={} | {}",
            f.name,
            f.pcm.len(),
            sec_str(f.pcm.len()),
            digital_zero_exact(&f.pcm),
            nonzero_span_s(&f.pcm),
            measure_speech_activity(&f.pcm).is_speech,
            f.notes
        );
        let t = Instant::now();
        let whole = engine.transcribe(&config, &f.pcm).expect("direct decode");
        let clean_whole = postprocess_asr_text(&whole);
        println!(
            "  WHOLE(shipped) decode_ms={} raw={whole:?} -> cleanup_funnel={clean_whole:?} fillers_raw={:?} fillers_after_cleanup={:?} (funnel_effect_separate: changed={})",
            t.elapsed().as_millis(),
            filler_hits(&whole),
            filler_hits(&clean_whole),
            whole.trim() != clean_whole
        );
        if f.has_script {
            print_metrics(&format!("{} whole", f.name), ZH_SCRIPT, &whole);
        }
        if f.replay_pieces {
            let plan = mirror_plan_no_hint(&f.pcm);
            println!(
                "  RECONSTRUCTED_NO_HINT_PLAN (test-side mirror; NOT shipped telemetry) pieces={} lens_samples={:?}",
                plan.len(),
                plan.iter().map(|p| p.end - p.start).collect::<Vec<_>>()
            );
            for (i, p) in plan.iter().enumerate() {
                let piece = &f.pcm[p.start..p.end];
                assert!(piece.len() <= N_MAX, "replay piece exceeds 30 s ceiling");
                let t = Instant::now();
                let out = engine
                    .transcribe(&config, piece)
                    .expect("piece replay decode");
                println!(
                    "    piece#{i} [{}..{}] len={} ({}) cut={} digital_zero_exact={} rms_dbfs={:.1} nonzero_span={:?} | decode_ms={} shipped_piece_raw={out:?} -> cleaned={:?} fillers={:?}",
                    sec_str(p.start),
                    sec_str(p.end),
                    piece.len(),
                    sec_str(piece.len()),
                    p.cut,
                    digital_zero_exact(piece),
                    rms_dbfs(piece),
                    nonzero_span_s(piece),
                    t.elapsed().as_millis(),
                    postprocess_asr_text(&out),
                    filler_hits(&out)
                );
            }
        }
    }
}
