//! Engine-entry slice guard (Option 1, #17): bounds every native offline decode input BEFORE the
//! uncatchable native abort for ALL callers (previews, commits, post-commit previews, Stop tails,
//! retries, stalled/backlogged workers, direct/test).
//!
//! Ceiling `MAX_DECODE_CHUNK_SAMPLES` = 30 s (480k samples ≈ 3,000 centered frames), ~1,008 frames
//! below the measured sample-exact cliff on pinned X-ASR offline (#17 study): last safe 641,359
//! samples (40.0849 s, 4,008 frames) -> 641,360 samples SIGABRT (identical across greedy/MBS/
//! hotwords/threads/restarts). Bound counts TOTAL fed samples incl. padding (`(n + 80) / 160`).
//! Pre-native hard refusal (`HARD_MAX_NATIVE_SAMPLES` = 35 s; verified clean <=35 s) refuses before
//! native decode; planned pieces also assert <= N_max. Chunking: late-biased zero overlap (no fixed
//! hard cut, no early ~20 s cuts, no overlap text-dedup, no timestamp margins); phrase-first splits
//! absorb all >=0.8 s resumed-pause boundaries (zero remain), so in-phrase hints come from recorder
//! detector segment ends plus late quiet runs.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};

use super::capture::{rms_dbfs, split_at_pauses};
use super::cleanup::join_segments;
use super::types::{VoiceError, DEFAULT_SAMPLE_RATE};
use super::vad::SILERO_WINDOW_SAMPLES;

const RATE: usize = DEFAULT_SAMPLE_RATE as usize;
const FRAME: usize = SILERO_WINDOW_SAMPLES;

pub const MAX_DECODE_CHUNK_SAMPLES: usize = 30 * RATE;
pub const HARD_MAX_NATIVE_SAMPLES: usize = 35 * RATE;
pub const ABORT_CLIFF_LAST_SAFE_SAMPLES: usize = 641_359;
pub const ABORT_CLIFF_MAX_FRAMES: usize = 4_008;

const MIN_ADVANCE_SAMPLES: usize = 2 * RATE;
const BOUNDARY_LO_SAMPLES: usize = 15 * RATE;
const EARLY_BOUNDARY_LO_SAMPLES: usize = 10 * RATE;
// Late-only quiet-run tier: never force-cut early (~20 s) seams (degraded words in seam probe).
const LATE_QUIET_LO_SAMPLES: usize = 22 * RATE;
const QUIET_RUN_MIN_FRAMES: usize = 10;
const QUIET_RUN_DBFS: f32 = -45.0;
const FALLBACK_LO_SAMPLES: usize = 26 * RATE;
const FALLBACK_END_GUARD_SAMPLES: usize = RATE / 10;
const MICRO_TAIL_SAMPLES: usize = (RATE * 3) / 2;

const MAX_HINTS: usize = 256;
const HINT_RETENTION_SAMPLES: usize = 180 * RATE;

/// Recording context for decode hints: recorder offset of `samples[0]` plus detector segment-end
/// offsets (absent context carries no external hints; late quiet/quietest tiers still apply).
#[derive(Debug, Default, Clone)]
pub struct DecodeHints {
    pub base_offset: Option<usize>,
    pub boundary_ends: Vec<usize>,
}

impl DecodeHints {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn at(base_offset: usize, boundary_ends: Vec<usize>) -> Self {
        Self {
            base_offset: Some(base_offset),
            boundary_ends,
        }
    }

    /// Input-slice offsets for recorder boundary ends inside `[lo .. hi]` (slice-relative).
    fn ends_in_window(&self, lo: usize, hi: usize) -> Vec<usize> {
        let Some(base) = self.base_offset else {
            return Vec::new();
        };
        self.boundary_ends
            .iter()
            .copied()
            .filter(|&end| end >= base + lo && end <= base + hi)
            .map(|end| end - base)
            .collect()
    }
}

#[derive(Default)]
pub(super) struct BoundaryHintLog {
    ends: VecDeque<usize>,
}

impl BoundaryHintLog {
    pub(super) fn record(&mut self, ends: &[usize], latest_offset: usize) {
        for &end in ends {
            if !self.ends.contains(&end) {
                self.ends.push_back(end);
            }
        }
        let keep_from = latest_offset.saturating_sub(HINT_RETENTION_SAMPLES);
        let mut sorted: Vec<usize> = self
            .ends
            .iter()
            .copied()
            .filter(|&end| end >= keep_from)
            .collect();
        sorted.sort_unstable();
        sorted.dedup();
        if sorted.len() > MAX_HINTS {
            sorted.drain(..sorted.len() - MAX_HINTS);
        }
        self.ends = sorted.into();
    }

    pub(super) fn snapshot_from(&self, from: usize) -> Vec<usize> {
        self.ends
            .iter()
            .copied()
            .filter(|&end| end >= from)
            .collect()
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.ends.len()
    }
}

pub(super) type SharedBoundaryHints = Arc<Mutex<BoundaryHintLog>>;

pub(super) fn lock_hints(hints: &SharedBoundaryHints) -> MutexGuard<'_, BoundaryHintLog> {
    hints
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn shared_hints() -> SharedBoundaryHints {
    Arc::new(Mutex::new(BoundaryHintLog::default()))
}

/// Centered frame-count estimate `(n + 80) / 160` over total fed samples (padding included).
pub(super) fn estimated_centered_frames(samples: usize) -> usize {
    samples.saturating_add(80) / 160
}

/// Pre-native HARD refusal: total fed samples (padding counted) must stay within the verified
/// <=35 s / <=4,008-frame safe envelope, below the measured sample-exact abort cliff.
pub(super) fn check_hard_native_input(len: usize) -> Result<(), VoiceError> {
    if len > HARD_MAX_NATIVE_SAMPLES
        || len > ABORT_CLIFF_LAST_SAFE_SAMPLES
        || estimated_centered_frames(len) > ABORT_CLIFF_MAX_FRAMES
    {
        return Err(VoiceError::engine_failed(format!(
            "refusing oversized ASR input before native decode: {len} samples ({} frames) exceeds hard cap {HARD_MAX_NATIVE_SAMPLES} (last safe {ABORT_CLIFF_LAST_SAFE_SAMPLES})",
            estimated_centered_frames(len)
        )));
    }
    Ok(())
}

/// Pre-native policy invariant (planned pieces must never exceed N_max); checked before native.
pub(super) fn check_policy_chunk(len: usize) -> Result<(), VoiceError> {
    check_hard_native_input(len)?;
    if len > MAX_DECODE_CHUNK_SAMPLES {
        return Err(VoiceError::engine_failed(format!(
            "internal slice-guard violation: planned chunk {len} samples ({} frames) exceeds ceiling {MAX_DECODE_CHUNK_SAMPLES}",
            estimated_centered_frames(len)
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct PlannedChunk {
    pub(super) start: usize,
    pub(super) end: usize,
    /// Provenance of the cut ending this chunk ("phrase_end" / "clip_end" or a tier cut kind).
    pub(super) cut_kind: &'static str,
}

fn quietest_frame(pcm: &[f32], lo: usize, hi: usize) -> Option<usize> {
    let mut best: Option<(f32, usize)> = None;
    let mut pos = lo;
    while pos + FRAME <= hi {
        let energy: f32 = pcm[pos..pos + FRAME].iter().map(|s| s * s).sum();
        if best.is_none_or(|(best_energy, _)| energy < best_energy) {
            best = Some((energy, pos));
        }
        pos += FRAME;
    }
    best.map(|(_, p)| p)
}

fn latest_quiet_run_mid(pcm: &[f32], lo: usize, hi: usize) -> Option<usize> {
    let mut last_mid = None;
    let mut run_start: Option<usize> = None;
    let mut run_len = 0usize;
    let mut pos = lo;
    while pos + FRAME <= hi {
        if rms_dbfs(&pcm[pos..pos + FRAME]) < QUIET_RUN_DBFS {
            run_start.get_or_insert(pos);
            run_len += 1;
        } else {
            if run_len >= QUIET_RUN_MIN_FRAMES {
                last_mid = run_start.map(|start| (start + pos) / 2);
            }
            run_start = None;
            run_len = 0;
        }
        pos += FRAME;
    }
    if run_len >= QUIET_RUN_MIN_FRAMES {
        last_mid = run_start.map(|start| (start + pos) / 2);
    }
    last_mid.map(|m| m.clamp(lo, hi.saturating_sub(1)))
}

fn choose_late_cut(
    pcm: &[f32],
    ph_end: usize,
    pos: usize,
    hints: &DecodeHints,
) -> Result<(usize, &'static str), VoiceError> {
    let win_end = pos + MAX_DECODE_CHUNK_SAMPLES;
    // Pull back (slightly) if cutting at <=N_max would leave a <MICRO_TAIL piece before phrase end.
    let cap = if ph_end - win_end < MICRO_TAIL_SAMPLES {
        ph_end - MICRO_TAIL_SAMPLES
    } else {
        win_end
    };
    let min_cut = pos + MIN_ADVANCE_SAMPLES;
    let boundary_ends: Vec<usize> = hints
        .ends_in_window(pos + MIN_ADVANCE_SAMPLES + 1, win_end)
        .into_iter()
        .filter(|&cut| cut > min_cut && cut <= cap)
        .collect();
    let latest_from = |lo: usize| boundary_ends.iter().copied().filter(|&c| c >= lo).max();
    if let Some(cut) = latest_from((pos + BOUNDARY_LO_SAMPLES).max(min_cut + 1)) {
        return Ok((cut, "hint_silero"));
    }
    if let Some(cut) = latest_from((pos + EARLY_BOUNDARY_LO_SAMPLES).max(min_cut + 1)) {
        return Ok((cut, "hint_silero_early"));
    }
    // Late-only quiet-run midpoints (catches unresumed post-ceiling gaps; never early ~20 s cuts).
    let late_lo = (pos + LATE_QUIET_LO_SAMPLES).max(min_cut + 1);
    if late_lo < cap {
        if let Some(mid) =
            latest_quiet_run_mid(pcm, late_lo, cap + FRAME).filter(|&c| c > min_cut && c <= cap)
        {
            return Ok((mid, "quiet_run_mid_late"));
        }
    }
    let fb_lo = (pos + FALLBACK_LO_SAMPLES).max(min_cut + 1);
    let fb_hi = cap.min(win_end).saturating_sub(FALLBACK_END_GUARD_SAMPLES);
    if let Some(cut) =
        quietest_frame(pcm, fb_lo, fb_hi.saturating_add(1)).filter(|&c| c > min_cut && c <= cap)
    {
        return Ok((cut, "quietest_near_ceiling"));
    }
    // Defensive last resort: never hard-cut at win_end; pick the midpoint of [late_lo..cap] which
    // only occurs for degenerate near-empty search windows (cap > pos+28.5s in normal plans).
    let fallback = (late_lo + cap) / 2;
    if fallback > min_cut && fallback < cap {
        return Ok((fallback, "late_mid_defensive"));
    }
    Err(VoiceError::engine_failed(format!(
        "slice guard could not plan safe cut at {pos} (phrase end {ph_end})"
    )))
}

/// Pulls the last cut earlier to absorb a trailing <MICRO_TAIL remainder (pieces stay <=N_max).
fn pull_back_trailing_micro_piece(
    pcm: &[f32],
    prior_start: usize,
    ph_end: usize,
    cuts: &mut [(usize, &'static str)],
    hints: &DecodeHints,
) {
    let Some(&(last_cut, _)) = cuts.last() else {
        return;
    };
    if ph_end - last_cut >= MICRO_TAIL_SAMPLES {
        return;
    }
    let lo = prior_start + MIN_ADVANCE_SAMPLES + 1;
    let hi = ph_end - MICRO_TAIL_SAMPLES;
    if lo >= hi {
        return;
    }
    let new_cut = hints
        .ends_in_window(lo, hi)
        .into_iter()
        .filter(|&c| c < last_cut)
        .max()
        .or_else(|| latest_quiet_run_mid(pcm, lo, hi + FRAME).filter(|&c| c < last_cut && c <= hi))
        .or_else(|| quietest_frame(pcm, lo, hi + 1).filter(|&c| c < last_cut));
    if let Some(cut) = new_cut {
        if let Some(last) = cuts.last_mut() {
            *last = (cut, "coalesced_trailing_micro");
        }
    }
}

pub(super) fn plan_chunks(
    pcm: &[f32],
    hints: &DecodeHints,
) -> Result<Vec<PlannedChunk>, VoiceError> {
    if pcm.is_empty() {
        return Ok(Vec::new());
    }
    let mut chunks = Vec::new();
    let mut off = 0usize;
    for phrase in split_at_pauses(pcm) {
        let ph_start = off;
        let ph_end = off + phrase.len();
        off = ph_end;
        let mut cuts: Vec<(usize, &'static str)> = Vec::new();
        let mut pos = ph_start;
        while ph_end - pos > MAX_DECODE_CHUNK_SAMPLES {
            let (cut, kind) = choose_late_cut(pcm, ph_end, pos, hints)?;
            if cut <= pos + MIN_ADVANCE_SAMPLES
                || cut >= ph_end
                || cut > pos + MAX_DECODE_CHUNK_SAMPLES
            {
                return Err(VoiceError::engine_failed(format!(
                    "slice-guard progress invariant failed at {pos} (cut {cut})"
                )));
            }
            cuts.push((cut, kind));
            pos = cut;
        }
        if ph_end - pos < MICRO_TAIL_SAMPLES && !cuts.is_empty() {
            let prior_start = cuts
                .get(cuts.len().wrapping_sub(2))
                .map_or(ph_start, |&(prev, _)| prev);
            pull_back_trailing_micro_piece(pcm, prior_start, ph_end, &mut cuts, hints);
        }
        let mut cursor = ph_start;
        for &(cut, kind) in &cuts {
            chunks.push(PlannedChunk {
                start: cursor,
                end: cut,
                cut_kind: kind,
            });
            cursor = cut;
        }
        chunks.push(PlannedChunk {
            start: cursor,
            end: ph_end,
            cut_kind: if ph_end == pcm.len() {
                "clip_end"
            } else {
                "phrase_end"
            },
        });
    }
    validate_plan(&chunks, pcm.len())?;
    Ok(chunks)
}

fn validate_plan(chunks: &[PlannedChunk], total_len: usize) -> Result<(), VoiceError> {
    let mut cursor = 0;
    for chunk in chunks {
        if chunk.start != cursor || chunk.end <= chunk.start {
            return Err(VoiceError::engine_failed(
                "slice-guard coverage invariant failed (gap/overlap/empty chunk)",
            ));
        }
        check_policy_chunk(chunk.end - chunk.start)?;
        cursor = chunk.end;
    }
    if cursor != total_len {
        return Err(VoiceError::engine_failed(
            "slice-guard coverage invariant failed (length mismatch)",
        ));
    }
    Ok(())
}

/// Plans then decodes in order; policy + hard pre-native checks run BEFORE each `decode_piece`
/// call. Trimmed texts are joined via `join_segments` (zero overlap; digits rejoined, comma seams
/// tidied, real words never merged). Empty input performs zero decode calls.
pub(super) fn decode_bounded<F>(
    pcm: &[f32],
    hints: &DecodeHints,
    mut decode_piece: F,
) -> Result<String, VoiceError>
where
    F: FnMut(&[f32]) -> Result<String, VoiceError>,
{
    let plan = plan_chunks(pcm, hints)?;
    let mut text = String::new();
    for chunk in plan {
        check_policy_chunk(chunk.end - chunk.start)?;
        let piece = decode_piece(&pcm[chunk.start..chunk.end])?;
        let trimmed = piece.trim();
        if !trimmed.is_empty() {
            text = join_segments(&text, trimmed);
        }
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sec_val(seconds: f64) -> usize {
        (seconds * RATE as f64).round() as usize
    }

    fn loud(seconds: usize) -> Vec<f32> {
        vec![0.2_f32; seconds * RATE]
    }

    fn with_gap(mut pcm: Vec<f32>, at_sec: f64, dur_sec: f64) -> Vec<f32> {
        let start = sec_val(at_sec);
        let end = (start + sec_val(dur_sec)).min(pcm.len());
        pcm[start..end].fill(0.0);
        pcm
    }

    #[test]
    fn guard_constants_match_measured_cliff_and_total_sample_rule() {
        assert_eq!(MAX_DECODE_CHUNK_SAMPLES, 480_000);
        assert_eq!(estimated_centered_frames(MAX_DECODE_CHUNK_SAMPLES), 3_000);
        assert_eq!(
            estimated_centered_frames(ABORT_CLIFF_LAST_SAFE_SAMPLES),
            ABORT_CLIFF_MAX_FRAMES
        );
        assert_eq!(
            estimated_centered_frames(ABORT_CLIFF_LAST_SAFE_SAMPLES + 1),
            ABORT_CLIFF_MAX_FRAMES + 1
        );
        assert!(check_policy_chunk(MAX_DECODE_CHUNK_SAMPLES).is_ok());
        assert!(check_policy_chunk(MAX_DECODE_CHUNK_SAMPLES + 1).is_err());
        assert!(check_hard_native_input(HARD_MAX_NATIVE_SAMPLES).is_ok());
        assert!(check_hard_native_input(HARD_MAX_NATIVE_SAMPLES + 1).is_err());
        assert!(check_hard_native_input(ABORT_CLIFF_LAST_SAFE_SAMPLES + 1).is_err());
    }

    #[test]
    fn empty_and_short_inputs_cover_exactly() {
        let mut calls = Vec::new();
        let out = decode_bounded(&[], &DecodeHints::none(), |piece| {
            calls.push(piece.len());
            Ok("x".into())
        })
        .expect("empty");
        assert!(calls.is_empty() && out.is_empty());
        let short = loud(5);
        let mut calls = Vec::new();
        let out = decode_bounded(&short, &DecodeHints::none(), |piece| {
            calls.push(piece.len());
            Ok("片段。".into())
        })
        .expect("short");
        assert_eq!(calls, [short.len()]);
        assert_eq!(out, "片段。");
    }

    #[test]
    fn silero_hint_tiers_prefer_latest_hint_in_window_with_offset_mapping() {
        let pcm = loud(70);
        let base = 400 * RATE;
        let hints = DecodeHints::at(
            base,
            vec![
                base + 16 * RATE,
                base + 26 * RATE,
                base + 38 * RATE, // early tier for the second window ([26+10..26+15))
            ],
        );
        let plan = plan_chunks(&pcm, &hints).expect("plan");
        assert_eq!(plan[0].end, 26 * RATE);
        assert_eq!(plan[0].cut_kind, "hint_silero");
        assert_eq!(plan[1].end, 38 * RATE);
        assert_eq!(plan[1].cut_kind, "hint_silero_early");
        let mut cursor = 0;
        for c in &plan {
            assert_eq!(c.start, cursor);
            assert!(c.end - c.start <= MAX_DECODE_CHUNK_SAMPLES);
            cursor = c.end;
        }
        assert_eq!(cursor, pcm.len());
        // Missing base offset (direct/uninstrumented call) carries no external hints -> safe tiers.
        let no_ctx = DecodeHints {
            base_offset: None,
            boundary_ends: hints.boundary_ends.clone(),
        };
        let p = plan_chunks(&pcm, &no_ctx).expect("no ctx plan");
        assert_eq!(p[0].cut_kind, "quietest_near_ceiling");
    }

    #[test]
    fn never_cuts_early_quiet_runs_and_uses_late_quiet_runs_and_narrow_fallback() {
        // Only an early (~20.1 s) breath: must NOT cut early (forced seam lesson); falls back late.
        let early = with_gap(loud(70), 20.0, 0.45);
        let plan = plan_chunks(&early, &DecodeHints::none()).expect("plan");
        assert_eq!(plan[0].cut_kind, "quietest_near_ceiling");
        let cut0 = plan[0].end;
        assert!(
            (26 * RATE..=30 * RATE - sec_val(0.1)).contains(&cut0),
            "cut at {:.2}s",
            cut0 as f64 / RATE as f64
        );
        // Late quiet run (27.0..27.5 s) -> midpoint tier fires inside the run.
        let late = with_gap(loud(70), 27.0, 0.5);
        let p2 = plan_chunks(&late, &DecodeHints::none()).expect("late plan");
        assert_eq!(p2[0].cut_kind, "quiet_run_mid_late");
        assert!(sec_val(27.0) < p2[0].end && p2[0].end < sec_val(27.5));
        // Pure silence straddling the ceiling (29.5..33.0 s): cut lands inside the silence (late tier).
        let sil = with_gap(loud(70), 29.5, 3.5);
        let p3 = plan_chunks(&sil, &DecodeHints::none()).expect("silence plan");
        assert!(
            sec_val(29.5) <= p3[0].end && p3[0].end <= sec_val(30.0),
            "{:?}",
            p3[0]
        );
        for p in [&p2[0], &p3[0], &plan[0]] {
            assert_ne!(p.end, p.start + MAX_DECODE_CHUNK_SAMPLES);
        }
    }

    #[test]
    fn micro_pieces_near_phrase_ends_and_clip_tails_are_avoided_when_quiet_points_exist() {
        // Phrase split right past the ceiling (resumed silence ~29.5..31.5 s) + a hint ~0.4 s before
        // the phrase-end cut would leave a tiny phrase remainder -> cut must be pulled earlier.
        let mut pcm = loud(61);
        let lo = sec_val(29.5);
        pcm[lo..sec_val(31.5)].fill(0.0);
        pcm[sec_val(31.5)..sec_val(32.5)].fill(0.2);
        let hint_near_phrase_end = sec_val(31.35);
        let hints = DecodeHints::at(0, vec![hint_near_phrase_end]);
        let plan = plan_chunks(&pcm, &hints).expect("plan");
        assert!(
            plan[0].end <= sec_val(30.0),
            "must not land at the phrase-adjacent hint leaving a micro tail"
        );
        assert!(plan
            .iter()
            .all(|c| c.end - c.start <= MAX_DECODE_CHUNK_SAMPLES));

        // Trailing micro-piece at exact 30 s cut (60.3 s clip) gets pulled back to a quiet region
        // (planted dip at 57..58 s) so no <1.5 s piece remains.
        let mut tail = with_gap(loud(61), 57.0, 1.0);
        tail.truncate(sec_val(60.3));
        let p = plan_chunks(&tail, &DecodeHints::none()).expect("tail plan");
        assert_eq!(p.iter().map(|c| c.end - c.start).sum::<usize>(), tail.len());
        for c in &p {
            let dur = (c.end - c.start) as f64 / RATE as f64;
            assert!(dur >= 1.5, "micro piece {dur:.2}s ({:?})", c.cut_kind);
        }
    }

    #[test]
    fn zero_overlap_decoding_rejoins_digits_and_never_merges_words() {
        let pcm = loud(65);
        let mut idx = 0usize;
        let texts = ["版本 20", "24，部署完成。", "好的。"];
        let joined = decode_bounded(&pcm, &DecodeHints::none(), |_| {
            let t = texts.get(idx).copied().unwrap_or("追加。");
            idx += 1;
            Ok(t.into())
        })
        .expect("decode");
        assert!(idx >= 3);
        assert!(joined.contains("版本 2024，部署完成。"), "{joined}");
        let mut calls = 0;
        let words = decode_bounded(&pcm, &DecodeHints::none(), |_| {
            calls += 1;
            Ok(if calls % 2 == 1 { "first." } else { "second" }.into())
        })
        .expect("words");
        assert!(!words.contains("firstsecond"), "{words}");
    }

    #[test]
    fn oversized_inputs_are_sliced_and_refusal_blocks_native_before_call() {
        let mut calls = Vec::new();
        let pcm = loud(36);
        let out = decode_bounded(&pcm, &DecodeHints::none(), |piece| {
            calls.push(piece.len());
            Ok("ok".into())
        })
        .expect("36s sliced under ceiling");
        // Word chunks stay separated (Latin words are never merged across seams).
        assert_eq!(out, "ok ok");
        assert!(calls.len() >= 2);
        assert!(calls.iter().all(|&len| len <= MAX_DECODE_CHUNK_SAMPLES));
        // Direct pre-native guard refuses >35 s (and >30 s policy chunks) before native decode.
        assert!(check_hard_native_input(36 * RATE).is_err());
        assert!(check_policy_chunk(30 * RATE + 1).is_err());
    }

    #[test]
    fn hint_log_dedups_prunes_and_caps() {
        let mut log = BoundaryHintLog::default();
        log.record(&[RATE, 2 * RATE, RATE], 2 * RATE);
        assert_eq!(log.snapshot_from(RATE), [RATE, 2 * RATE]);
        let far = 400 * RATE;
        log.record(&[far], far);
        assert_eq!(log.snapshot_from(0), [far], "old hints (>180 s) are pruned");
        // Pack 400 distinct hints within 40 s (<180 s retention) so only MAX_HINTS caps the log.
        let step = RATE / 10;
        let batch: Vec<usize> = (1..=400usize).map(|k| far + k * step).collect();
        log.record(&batch, far + 400 * step);
        assert_eq!(log.len(), MAX_HINTS);
        let kept = log.snapshot_from(0);
        assert_eq!(kept.len(), MAX_HINTS);
        assert_eq!(kept.last().copied(), Some(far + 400 * step));
    }

    #[test]
    fn coverage_and_progress_hold_for_varied_lengths_and_silences() {
        for secs in [0usize, 1, 15, 29, 30, 31, 35, 45, 60, 61, 65, 90] {
            let pcm = loud(secs);
            let plan = plan_chunks(&pcm, &DecodeHints::none()).expect("plan");
            let mut pos = 0;
            for c in &plan {
                assert_eq!(c.start, pos);
                assert!(c.end - c.start <= MAX_DECODE_CHUNK_SAMPLES);
                assert!(c.end > c.start);
                pos = c.end;
            }
            assert_eq!(pos, pcm.len(), "{secs}s");
        }
    }
}
