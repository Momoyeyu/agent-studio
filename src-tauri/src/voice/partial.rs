use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, phrase_boundaries, CaptureBuffer};
use super::cleanup::{join_segments, postprocess_asr_text};
use super::engine::DecodeHints;
use super::session::{
    lock_committed, sleep_unless_stopped, CommittedSegments, Phase, SharedCommitted,
};
use super::slice_guard::{lock_hints, SharedBoundaryHints};
use super::types::DEFAULT_SAMPLE_RATE;
use super::vad::{lock_detector, SharedDetector, SILERO_WINDOW_SAMPLES};
use super::{VoiceManager, VoiceModelConfig, VoiceStateEvent, VoiceStatus, MIN_TRANSCRIBE_SAMPLES};

const POLL_INTERVAL: Duration = Duration::from_millis(200);
const MIN_PARTIAL_INTERVAL: Duration = Duration::from_millis(700);
const MAX_PARTIAL_INTERVAL: Duration = Duration::from_secs(5);
const MIN_NEW_SAMPLES: usize = MIN_TRANSCRIBE_SAMPLES;

const COMMIT_MIN_TAIL_SECONDS: usize = 15;
const FORCE_CUT_SECONDS: usize = 20;
const FORCE_CUT_KEEP_TAIL_SECONDS: usize = 2;
const COMMIT_MIN_TAIL_SAMPLES: usize = COMMIT_MIN_TAIL_SECONDS * DEFAULT_SAMPLE_RATE as usize;
const FORCE_CUT_SAMPLES: usize = FORCE_CUT_SECONDS * DEFAULT_SAMPLE_RATE as usize;
const FORCE_CUT_KEEP_TAIL_SAMPLES: usize =
    FORCE_CUT_KEEP_TAIL_SECONDS * DEFAULT_SAMPLE_RATE as usize;
// Live previews decode only tails up to the commit-trigger size (defense-in-depth; beyond this,
// segment commits own decoding — also skips oversized immediate post-commit previews (P3)).
const MAX_PREVIEW_SAMPLES: usize = FORCE_CUT_SAMPLES;

// Before speech is heard no segment can commit, so leading silence is trimmed to a short lead-in
// to keep an open mic in a quiet room from growing the capture buffer without bound.
const PRE_SPEECH_TRIM_SAMPLES: usize = 30 * DEFAULT_SAMPLE_RATE as usize;
const PRE_SPEECH_KEEP_SAMPLES: usize = 5 * DEFAULT_SAMPLE_RATE as usize;

pub(super) fn next_interval(last_decode: Duration) -> Duration {
    (last_decode * 2).clamp(MIN_PARTIAL_INTERVAL, MAX_PARTIAL_INTERVAL)
}

struct SessionHandles {
    buffer: Arc<Mutex<CaptureBuffer>>,
    detector: SharedDetector,
    committed: SharedCommitted,
    boundary_hints: SharedBoundaryHints,
    config: VoiceModelConfig,
    stop: Arc<AtomicBool>,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn spawn(
    manager: &Arc<VoiceManager>,
    generation: u64,
    buffer: Arc<Mutex<CaptureBuffer>>,
    detector: SharedDetector,
    committed: SharedCommitted,
    boundary_hints: SharedBoundaryHints,
    config: VoiceModelConfig,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let manager = Arc::clone(manager);
    let handles = SessionHandles {
        buffer,
        detector,
        committed,
        boundary_hints,
        config,
        stop,
    };
    std::thread::spawn(move || {
        super::worker::request_interactive_performance();
        let mut next_poll = Instant::now() + POLL_INTERVAL;
        let mut audio = PartialAudio::default();
        loop {
            let wait = next_poll.saturating_duration_since(Instant::now());
            if !sleep_unless_stopped(&handles.stop, wait.min(POLL_INTERVAL)) {
                return;
            }
            if Instant::now() < next_poll
                && !audio.commit_due(lock_buffer(&handles.buffer).sample_count())
            {
                continue;
            }
            let delay = match run_once(&manager, generation, &handles, &mut audio) {
                Step::Stop => return,
                Step::CatchUp => Duration::ZERO,
                Step::PollSoon => POLL_INTERVAL,
                Step::Backoff => MIN_PARTIAL_INTERVAL,
                Step::Decoded(decode) => next_interval(decode),
            };
            next_poll = Instant::now() + delay;
        }
    })
}

enum Step {
    Stop,
    CatchUp,
    PollSoon,
    Backoff,
    Decoded(Duration),
}

// Tail-only mirror of `buffer[committed.end..copied_end()]`. Committed PCM is dropped on every
// commit so the mirror holds one copy of the uncommitted tail, not the whole recording.
#[derive(Default)]
struct PartialAudio {
    samples: Vec<f32>,
    committed: CommittedSegments,
    last_decoded: usize,
    // Cut chosen on a poll whose decode was skipped or failed; pause boundaries are drained once,
    // so the pending cut must survive until the commit lands.
    pending_cut: Option<usize>,
}

impl PartialAudio {
    fn commit_due(&self, captured: usize) -> bool {
        self.pending_cut.is_none() && captured >= self.committed.end + FORCE_CUT_SAMPLES
    }

    fn decoded(&mut self, end: usize, elapsed: Duration, buffer: &Mutex<CaptureBuffer>) -> Step {
        let first = self.last_decoded == 0;
        self.last_decoded = end;
        if first && lock_buffer(buffer).sample_count() >= end + MIN_NEW_SAMPLES {
            return Step::PollSoon;
        }
        Step::Decoded(elapsed)
    }

    fn copied_end(&self) -> usize {
        self.committed.end + self.samples.len()
    }

    fn advance_commit(&mut self, cut: usize, segment_text: &str) {
        self.committed.text = join_segments(&self.committed.text, segment_text);
        self.samples.drain(..cut - self.committed.end);
        self.committed.end = cut;
        self.committed.count += 1;
    }

    fn trim_leading_silence(&mut self, buffer: &Mutex<CaptureBuffer>) -> bool {
        if self.samples.len() < PRE_SPEECH_TRIM_SAMPLES {
            return false;
        }
        let cut = self.copied_end() - PRE_SPEECH_KEEP_SAMPLES;
        self.samples.drain(..cut - self.committed.end);
        self.committed.end = cut;
        lock_buffer(buffer).discard_before(cut);
        true
    }
}

fn choose_commit_cut(
    committed_end: usize,
    end: usize,
    boundaries: &[usize],
    tail: &[f32],
) -> Option<usize> {
    let tail_len = end.saturating_sub(committed_end);
    let window = &tail[..tail_len.min(tail.len()).min(FORCE_CUT_SAMPLES)];
    if let Some(cut) = phrase_boundaries(window).last() {
        return Some(committed_end + cut);
    }
    if tail_len < COMMIT_MIN_TAIL_SAMPLES {
        return None;
    }
    let pause = boundaries
        .iter()
        .copied()
        .filter(|&cut| cut <= end && cut.saturating_sub(committed_end) >= COMMIT_MIN_TAIL_SAMPLES)
        .max();
    if pause.is_some() {
        return pause;
    }
    if tail_len < FORCE_CUT_SAMPLES {
        return None;
    }
    Some(committed_end + quietest_frame_offset(tail, tail_len))
}

// Quietest 32 ms frame inside a FIXED search window `[COMMIT_MIN_TAIL, min(tail_len - KEEP_TAIL,
// FORCE_CUT_SAMPLES)]`: lands on the softest phoneme available and never lets stalled/high-RTF
// backlogs push a single forced segment past the force-cut window (backlogs drain via commits).
fn quietest_frame_offset(tail: &[f32], tail_len: usize) -> usize {
    let lo = COMMIT_MIN_TAIL_SAMPLES;
    let hi = tail_len
        .saturating_sub(FORCE_CUT_KEEP_TAIL_SAMPLES)
        .min(tail.len())
        .min(FORCE_CUT_SAMPLES);
    let mut best: Option<(f32, usize)> = None;
    let mut offset = lo;
    while offset + SILERO_WINDOW_SAMPLES <= hi {
        let energy: f32 = tail[offset..offset + SILERO_WINDOW_SAMPLES]
            .iter()
            .map(|sample| sample * sample)
            .sum();
        if best.is_none_or(|(best_energy, _)| energy < best_energy) {
            best = Some((energy, offset));
        }
        offset += SILERO_WINDOW_SAMPLES;
    }
    best.map_or(lo, |(_, offset)| offset)
}

fn run_once(
    manager: &VoiceManager,
    generation: u64,
    handles: &SessionHandles,
    audio: &mut PartialAudio,
) -> Step {
    let end = {
        let capture = lock_buffer(&handles.buffer);
        if capture.failure().is_some() {
            return Step::Stop;
        }
        capture.sample_count()
    };
    if end < MIN_TRANSCRIBE_SAMPLES {
        return Step::PollSoon;
    }
    if end < audio.last_decoded + MIN_NEW_SAMPLES {
        return Step::Backoff;
    }
    let copied_end = audio.copied_end();
    if copied_end < end {
        audio.samples.reserve(end - copied_end);
        lock_buffer(&handles.buffer).copy_range(&mut audio.samples, copied_end, end);
    }
    // `copied_end` is the detector's high-water mark: the mirror already fed `[..copied_end)`.
    let (heard_speech, boundaries) = {
        let mut guard = lock_detector(&handles.detector);
        let unseen = copied_end.saturating_sub(audio.committed.end);
        let heard = guard.accept(copied_end, &audio.samples[unseen..]);
        (heard, guard.take_pause_boundaries())
    };
    lock_hints(&handles.boundary_hints).record(&boundaries, end);
    if !heard_speech {
        // Publish the trimmed offset too, so Stop still derives `total_samples` from `committed.end`.
        if audio.trim_leading_silence(&handles.buffer) {
            *lock_committed(&handles.committed) = audio.committed.clone();
        }
        return Step::PollSoon;
    }
    if handles.stop.load(Ordering::Acquire) {
        return Step::Stop;
    }
    // Stored cuts at or behind `committed.end` (unreachable today: cuts are chosen strictly ahead
    // and cleared on commit) are dropped so selection re-evaluates below instead of previewing an
    // over-long tail and leaving due-commit preemption blocked.
    if audio
        .pending_cut
        .is_some_and(|cut| cut <= audio.committed.end)
    {
        audio.pending_cut = None;
    }
    if audio.pending_cut.is_none() {
        audio.pending_cut =
            choose_commit_cut(audio.committed.end, end, &boundaries, &audio.samples);
    }
    if let Some(cut) = audio.pending_cut {
        return commit_segment(manager, generation, handles, audio, cut.min(end), end);
    }
    // Only preview bounded tails (segment commits above own decoding of due/backlogged audio).
    if audio.samples.len() > MAX_PREVIEW_SAMPLES {
        return Step::PollSoon;
    }
    let started = Instant::now();
    let preview_hints = DecodeHints::at(
        audio.committed.end,
        lock_hints(&handles.boundary_hints).snapshot_from(audio.committed.end),
    );
    let text = match manager.engine.try_transcribe_with_hints(
        &handles.config,
        &audio.samples,
        &preview_hints,
    ) {
        Ok(Some(text)) => postprocess_asr_text(&text),
        Ok(None) => return Step::PollSoon,
        Err(_) => return Step::Backoff,
    };
    let decode = started.elapsed();
    let joined = join_segments(&audio.committed.text, &text);
    if !publish(manager, generation, &handles.buffer, joined) {
        return Step::Stop;
    }
    audio.decoded(end, decode, &handles.buffer)
}

fn commit_segment(
    manager: &VoiceManager,
    generation: u64,
    handles: &SessionHandles,
    audio: &mut PartialAudio,
    cut: usize,
    end: usize,
) -> Step {
    let started = Instant::now();
    let split = cut - audio.committed.end;
    let commit_hints = DecodeHints::at(
        audio.committed.end,
        lock_hints(&handles.boundary_hints).snapshot_from(audio.committed.end),
    );
    let segment = match manager.engine.try_transcribe_with_hints(
        &handles.config,
        &audio.samples[..split],
        &commit_hints,
    ) {
        Ok(Some(text)) => postprocess_asr_text(&text),
        Ok(None) => return Step::PollSoon,
        Err(_) => return Step::Backoff,
    };
    let mut decode = started.elapsed();
    audio.advance_commit(cut, &segment);
    audio.pending_cut = None;
    *lock_committed(&handles.committed) = audio.committed.clone();
    let captured = {
        let mut buffer = lock_buffer(&handles.buffer);
        buffer.discard_before(cut);
        buffer.sample_count()
    };
    if handles.stop.load(Ordering::Acquire) {
        return Step::Stop;
    }
    eprintln!(
        "[voice] commit #{} committed_samples={} tail_samples={} decode_ms={}",
        audio.committed.count,
        audio.committed.end,
        audio.samples.len(),
        decode.as_millis(),
    );
    let mut text = audio.committed.text.clone();
    let due = audio.commit_due(captured);
    if !due && audio.samples.len() >= MIN_TRANSCRIBE_SAMPLES {
        let tail_started = Instant::now();
        let tail_hints = DecodeHints::at(
            audio.committed.end,
            lock_hints(&handles.boundary_hints).snapshot_from(audio.committed.end),
        );
        if let Ok(Some(tail)) =
            manager
                .engine
                .try_transcribe_with_hints(&handles.config, &audio.samples, &tail_hints)
        {
            decode += tail_started.elapsed();
            text = join_segments(&audio.committed.text, &postprocess_asr_text(&tail));
        }
    }
    if !publish(manager, generation, &handles.buffer, text) {
        return Step::Stop;
    }
    if due && captured >= end + MIN_NEW_SAMPLES {
        return Step::CatchUp;
    }
    audio.decoded(end, decode, &handles.buffer)
}

pub(super) fn publish(
    manager: &VoiceManager,
    generation: u64,
    buffer: &Arc<Mutex<CaptureBuffer>>,
    partial_text: String,
) -> bool {
    let _emit = manager.lock_emit();
    let event = {
        let mut inner = manager.lock_inner();
        let Phase::Recording(recording) = &mut inner.phase else {
            return false;
        };
        if recording.generation != generation {
            return false;
        }
        if recording.partial_text == partial_text {
            return true;
        }
        recording.partial_text = partial_text.clone();
        let level = lock_buffer(buffer).level();
        VoiceStateEvent {
            session_id: Some(recording.session_id.clone()),
            status: VoiceStatus::Recording,
            elapsed_ms: recording.elapsed_ms(),
            level,
            partial_text,
            error: None,
        }
    };
    manager.emit(event);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::measure_speech_activity;
    use crate::voice::vad::{EnergySpeechDetector, SpeechDetector};
    use crate::voice::VoiceEngine;

    #[test]
    fn only_a_full_uncommitted_tail_preempts_the_decode_delay() {
        let mut audio = PartialAudio::default();
        audio.committed.end = COMMIT_MIN_TAIL_SAMPLES;
        let deadline = audio.committed.end + FORCE_CUT_SAMPLES;
        assert!(!audio.commit_due(deadline - 1));
        assert!(audio.commit_due(deadline));
        audio.pending_cut = Some(deadline);
        assert!(!audio.commit_due(deadline));
    }

    #[test]
    fn only_the_first_decode_catches_up_if_audio_accumulated() {
        let mut audio = PartialAudio::default();
        let buffer = Mutex::new(CaptureBuffer::default());
        let frame = vec![0.02; MIN_NEW_SAMPLES];
        let lag = Duration::from_secs(1);
        lock_buffer(&buffer).push_samples(&frame);
        assert!(matches!(
            PartialAudio::default().decoded(frame.len(), lag, &buffer),
            Step::Decoded(d) if d == lag
        ));
        lock_buffer(&buffer).push_samples(&frame);
        assert!(matches!(
            audio.decoded(frame.len(), lag, &buffer),
            Step::PollSoon
        ));
        lock_buffer(&buffer).push_samples(&frame);
        assert!(matches!(
            audio.decoded(2 * frame.len(), lag, &buffer),
            Step::Decoded(d) if d == lag
        ));
        assert_eq!(audio.last_decoded, 2 * frame.len());
    }

    #[test]
    fn incremental_energy_detector_matches_the_whole_recording_across_frame_boundaries() {
        let mut buffer = CaptureBuffer::default();
        let mut audio = PartialAudio::default();
        let mut detector = EnergySpeechDetector::default();
        let mut reference = Vec::new();
        let mut heard = false;
        for (i, length) in [
            1599, 1, 2, 3199, 432, 9801, 640, 1120, 1600, 37, 0, 10000, 1,
        ]
        .into_iter()
        .cycle()
        .take(117)
        .enumerate()
        {
            let level = if i % 7 == 2 { 0.19 } else { 0.001 };
            let chunk = vec![level; length];
            reference.extend_from_slice(&chunk);
            buffer.push_samples(&chunk);
            let end = buffer.sample_count();
            let copied = audio.copied_end();
            buffer.copy_range(&mut audio.samples, copied, end);
            let copied = audio.copied_end();
            buffer.copy_range(&mut audio.samples, copied, end);
            assert_eq!(reference, audio.samples);
            let expected = measure_speech_activity(&reference).is_speech;
            assert_eq!(detector.accept(0, &audio.samples), expected);
            assert_eq!(detector.accept(0, &audio.samples), expected);
            assert_eq!(detector.finish(), expected);
            heard |= expected;
        }
        assert!(heard);
        assert_eq!(buffer.take_samples(), reference);
    }

    #[test]
    fn late_samples_stay_out_of_the_current_poll() {
        let mut buffer = CaptureBuffer::default();
        buffer.push_samples(&[1.0, 2.0]);
        let end = buffer.sample_count();
        buffer.push_samples(&[3.0]);
        let mut mirror = Vec::new();
        buffer.copy_range(&mut mirror, 0, end);
        assert_eq!(mirror, [1.0, 2.0]);
        buffer.copy_range(&mut mirror, 2, buffer.sample_count());
        assert_eq!(mirror, [1.0, 2.0, 3.0]);
    }

    #[test]
    fn commit_cut_waits_for_min_tail_and_prefers_the_latest_pause_boundary() {
        let rate = DEFAULT_SAMPLE_RATE as usize;
        let tail = vec![0.0_f32; FORCE_CUT_SAMPLES];
        let early = COMMIT_MIN_TAIL_SAMPLES - 1;
        assert_eq!(choose_commit_cut(0, early, &[rate], &tail), None);

        // Pause boundaries below the minimum tail are ignored; the latest eligible one wins.
        let end = 19 * rate;
        let boundaries = [2 * rate, 16 * rate, 18 * rate, 20 * rate];
        assert_eq!(
            choose_commit_cut(0, end, &boundaries, &tail),
            Some(18 * rate)
        );
        // Offsets are absolute: a boundary already behind `committed_end` cannot be re-committed.
        assert_eq!(
            choose_commit_cut(3 * rate, end, &[2 * rate, 19 * rate], &tail),
            Some(19 * rate)
        );
        assert_eq!(choose_commit_cut(5 * rate, end, &[2 * rate], &tail), None);
    }

    #[test]
    fn commit_cut_forces_the_quietest_frame_when_no_pause_arrives() {
        // Loud continuous speech with a single soft 32 ms frame ~2 s into the search window.
        let mut tail = vec![0.2_f32; FORCE_CUT_SAMPLES];
        let quiet_at = COMMIT_MIN_TAIL_SAMPLES + 62 * SILERO_WINDOW_SAMPLES;
        tail[quiet_at..quiet_at + SILERO_WINDOW_SAMPLES].fill(0.001);
        assert_eq!(
            choose_commit_cut(0, FORCE_CUT_SAMPLES, &[], &tail),
            Some(quiet_at)
        );

        // Below the force-cut ceiling and without a pause, the tail keeps growing.
        assert_eq!(
            choose_commit_cut(0, FORCE_CUT_SAMPLES - 1, &[], &tail),
            None
        );
        // Uniform loudness falls back to the earliest in-window 32 ms frame (>= COMMIT_MIN_TAIL).
        let uniform = vec![0.2_f32; FORCE_CUT_SAMPLES];
        let cut = choose_commit_cut(0, FORCE_CUT_SAMPLES, &[], &uniform).expect("force cut");
        assert!(cut >= COMMIT_MIN_TAIL_SAMPLES);
        assert!(cut + FORCE_CUT_KEEP_TAIL_SAMPLES <= FORCE_CUT_SAMPLES);
    }

    #[test]
    fn advance_commit_freezes_text_and_drops_committed_pcm() {
        let mut audio = PartialAudio {
            samples: (0..10).map(|i| i as f32).collect(),
            ..PartialAudio::default()
        };
        assert_eq!(audio.copied_end(), 10);
        audio.advance_commit(4, "第一句");
        assert_eq!(audio.committed.end, 4);
        assert_eq!(audio.committed.count, 1);
        assert_eq!(audio.committed.text, "第一句");
        assert_eq!(audio.samples, [4.0, 5.0, 6.0, 7.0, 8.0, 9.0]);
        assert_eq!(audio.copied_end(), 10);

        audio.samples.extend_from_slice(&[10.0, 11.0]);
        audio.advance_commit(9, "第二句");
        assert_eq!(audio.committed.end, 9);
        assert_eq!(audio.committed.count, 2);
        assert_eq!(audio.committed.text, "第一句第二句");
        assert_eq!(audio.samples, [9.0, 10.0, 11.0]);
    }

    #[test]
    fn pre_speech_silence_trims_both_mirror_and_capture_buffer() {
        let buffer = Mutex::new(CaptureBuffer::default());
        let mut audio = PartialAudio::default();
        let lead = PRE_SPEECH_TRIM_SAMPLES - 1;
        lock_buffer(&buffer).push_samples(&vec![0.0; lead]);
        lock_buffer(&buffer).copy_range(&mut audio.samples, 0, lead);
        assert!(!audio.trim_leading_silence(&buffer));
        assert_eq!(audio.committed.end, 0, "below threshold keeps the lead-in");

        let total = PRE_SPEECH_TRIM_SAMPLES + DEFAULT_SAMPLE_RATE as usize;
        lock_buffer(&buffer).push_samples(&vec![0.0; total - lead]);
        lock_buffer(&buffer).copy_range(&mut audio.samples, lead, total);
        assert!(audio.trim_leading_silence(&buffer));

        let expected_end = total - PRE_SPEECH_KEEP_SAMPLES;
        assert_eq!(audio.committed.end, expected_end);
        assert_eq!(audio.committed.count, 0);
        assert_eq!(audio.samples.len(), PRE_SPEECH_KEEP_SAMPLES);
        assert_eq!(audio.copied_end(), total);
        let guard = lock_buffer(&buffer);
        assert_eq!(guard.sample_count(), total);
        assert_eq!(guard.retained_samples(), PRE_SPEECH_KEEP_SAMPLES);
    }

    // #30 (audit finding): a stored `pending_cut <= committed.end` is unreachable via public flows
    // today (cuts are chosen strictly ahead and cleared on commit). These module-level tests build
    // that state explicitly to pin the invariant before a model swap / hard length cap: stale cuts
    // are discarded, selection re-evaluates immediately (so previews stay bounded to non-committing
    // tails), due-commit preemption is restored, and frozen prefixes are never lost/re-committed.
    use std::collections::VecDeque;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;

    use crate::voice::capture::{AudioCapture, CaptureStream};
    use crate::voice::types::VoiceError;

    type ScriptedReply = Result<Option<String>, VoiceError>;

    const RATE: usize = DEFAULT_SAMPLE_RATE as usize;

    fn reply_text(text: &str) -> ScriptedReply {
        Ok(Some(text.to_string()))
    }

    struct TempModelDir(PathBuf);

    impl TempModelDir {
        fn populated() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let unique = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "agent-studio-voice-partial-test-{}-{unique}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).expect("create temp model dir");
            for name in [
                "encoder.int8.onnx",
                "decoder.onnx",
                "joiner.int8.onnx",
                "tokens.txt",
                "silero_vad.onnx",
            ] {
                std::fs::write(dir.join(name), b"stub").expect("write stub");
            }
            Self(dir)
        }
    }

    impl Drop for TempModelDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // Gives `VoiceManager::start()` an idle capture that never pushes samples (its own worker
    // stays silent), so every engine decode below comes from direct `run_once` calls.
    struct EmptyStream;

    impl CaptureStream for EmptyStream {}

    struct EmptyCapture;

    impl AudioCapture for EmptyCapture {
        fn start(
            &self,
            _buffer: Arc<Mutex<CaptureBuffer>>,
        ) -> Result<Box<dyn CaptureStream>, VoiceError> {
            Ok(Box::new(EmptyStream))
        }
    }

    struct ScriptedDetector {
        fed: usize,
        ready_after: usize,
        boundaries: Vec<usize>,
    }

    impl ScriptedDetector {
        fn hearing(boundaries: Vec<usize>) -> Self {
            Self {
                fed: 0,
                ready_after: 0,
                boundaries,
            }
        }
    }

    impl SpeechDetector for ScriptedDetector {
        fn accept(&mut self, start: usize, samples: &[f32]) -> bool {
            self.fed = self.fed.max(start + samples.len());
            self.fed >= self.ready_after
        }

        fn finish(&mut self) -> bool {
            self.fed >= self.ready_after
        }

        fn backend(&self) -> &'static str {
            "scripted"
        }

        fn summary(&self) -> String {
            format!("fed={}", self.fed)
        }

        fn take_pause_boundaries(&mut self) -> Vec<usize> {
            let ready: Vec<usize> = self
                .boundaries
                .iter()
                .copied()
                .filter(|&b| b <= self.fed)
                .collect();
            self.boundaries.retain(|&b| b > self.fed);
            ready
        }
    }

    #[derive(Default)]
    struct DecodeProbeEngine {
        replies: Mutex<VecDeque<ScriptedReply>>,
        fallback: String,
        decode_lens: Mutex<Vec<usize>>,
        forwarded_hints: Mutex<Vec<(Option<usize>, Vec<usize>)>>,
    }

    impl DecodeProbeEngine {
        fn new(replies: Vec<ScriptedReply>, fallback: &str) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into()),
                fallback: fallback.to_string(),
                decode_lens: Mutex::new(Vec::new()),
                forwarded_hints: Mutex::new(Vec::new()),
            })
        }

        fn decode_lens(&self) -> Vec<usize> {
            self.decode_lens.lock().expect("decode lens").clone()
        }

        fn forwarded_hints(&self) -> Vec<(Option<usize>, Vec<usize>)> {
            self.forwarded_hints
                .lock()
                .expect("forwarded hints")
                .clone()
        }

        fn next(&self, samples: &[f32]) -> ScriptedReply {
            self.decode_lens
                .lock()
                .expect("decode lens")
                .push(samples.len());
            let next = self.replies.lock().expect("replies").pop_front();
            next.unwrap_or_else(|| Ok(Some(self.fallback.clone())))
        }
    }

    impl VoiceEngine for DecodeProbeEngine {
        fn transcribe(&self, _: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
            self.next(samples)
                .and_then(|opt| opt.ok_or_else(|| VoiceError::busy("probe recognizer busy")))
        }

        fn try_transcribe(&self, _: &VoiceModelConfig, samples: &[f32]) -> ScriptedReply {
            self.next(samples)
        }

        fn try_transcribe_with_hints(
            &self,
            _: &VoiceModelConfig,
            samples: &[f32],
            hints: &DecodeHints,
        ) -> ScriptedReply {
            self.forwarded_hints
                .lock()
                .expect("forwarded hints")
                .push((hints.base_offset, hints.boundary_ends.clone()));
            self.next(samples)
        }
    }

    struct ConstructedRig {
        _model_dir: TempModelDir,
        manager: Arc<VoiceManager>,
        session_id: String,
        engine: Arc<DecodeProbeEngine>,
        handles: SessionHandles,
    }

    impl ConstructedRig {
        fn start(
            replies: Vec<ScriptedReply>,
            boundaries: Vec<usize>,
            prior_committed: CommittedSegments,
            total_samples: usize,
        ) -> (Self, PartialAudio) {
            let model_dir = TempModelDir::populated();
            let config = VoiceModelConfig::in_dir(model_dir.0.clone());
            let engine = DecodeProbeEngine::new(replies, "预览句。");
            let manager = Arc::new(VoiceManager::new(
                Arc::new(EmptyCapture),
                engine.clone() as Arc<dyn VoiceEngine>,
            ));
            manager.set_model_config(config.clone());
            let started = manager.start().expect("start recording");
            let buffer = Arc::new(Mutex::new(CaptureBuffer::default()));
            lock_buffer(&buffer).push_samples(&vec![0.2_f32; total_samples]);
            let committed: SharedCommitted = Arc::new(Mutex::new(prior_committed.clone()));
            let handles = SessionHandles {
                buffer,
                detector: Arc::new(Mutex::new(
                    Box::new(ScriptedDetector::hearing(boundaries)) as Box<dyn SpeechDetector>
                )),
                committed,
                boundary_hints: super::super::slice_guard::shared_hints(),
                config,
                stop: Arc::new(AtomicBool::new(false)),
            };
            let audio = PartialAudio {
                committed: prior_committed,
                ..PartialAudio::default()
            };
            (
                Self {
                    _model_dir: model_dir,
                    manager,
                    session_id: started.session_id,
                    engine,
                    handles,
                },
                audio,
            )
        }

        fn captured(&self) -> usize {
            lock_buffer(&self.handles.buffer).sample_count()
        }

        fn push_loud(&self, samples: usize) {
            lock_buffer(&self.handles.buffer).push_samples(&vec![0.2_f32; samples]);
        }

        fn committed_text(&self) -> String {
            lock_committed(&self.handles.committed).text.clone()
        }
    }

    impl Drop for ConstructedRig {
        fn drop(&mut self) {
            self.manager
                .cancel(&self.session_id)
                .expect("cleanup cancel");
        }
    }

    fn assert_contains_once(text: &str, needle: &str) {
        assert_eq!(
            text.matches(needle).count(),
            1,
            "expected {needle:?} exactly once in {text:?}"
        );
    }

    #[test]
    fn stale_pending_cut_is_cleared_and_re_evaluates_fresh_commit_immediately() {
        let prev_end = 20 * RATE;
        let boundary = prev_end + 17 * RATE;
        for stale in [prev_end, prev_end - 3 * RATE] {
            let prior = CommittedSegments {
                text: "第一句。".into(),
                end: prev_end,
                count: 1,
            };
            // 45 s tail; committing 17 s leaves 28 s (> MAX_PREVIEW) so immediate P3 preview is
            // skipped (frozen text published) while due commits keep draining bounded segments.
            let (rig, mut audio) = ConstructedRig::start(
                vec![reply_text("第二句。"), reply_text("第二段。")],
                vec![boundary],
                prior,
                prev_end + 45 * RATE,
            );
            audio.pending_cut = Some(stale);

            run_once(&rig.manager, 1, &rig.handles, &mut audio);

            assert_eq!(audio.committed.count, 2, "stale cut {stale}");
            assert_eq!(audio.committed.end, boundary, "stale cut {stale}");
            assert!(audio.pending_cut.is_none(), "stale cut {stale}");
            assert!(
                audio.commit_due(rig.captured()),
                "due-commit preemption must be unblocked (stale cut {stale})"
            );
            assert_eq!(
                rig.engine.decode_lens(),
                [17 * RATE],
                "commit decodes only the fresh segment (no oversized preview) (stale cut {stale})"
            );
            assert_eq!(rig.committed_text(), "第一句。第二句。");
            assert_contains_once(&rig.committed_text(), "第一句。");
            assert_contains_once(&rig.committed_text(), "第二句。");
            assert_eq!(rig.manager.state().partial_text, "第一句。第二句。");
            assert_eq!(
                lock_buffer(&rig.handles.buffer).retained_samples(),
                28 * RATE
            );
            assert_eq!(rig.captured(), prev_end + 45 * RATE);
            let hints_after_first = rig.engine.forwarded_hints();
            assert_eq!(hints_after_first[0].0, Some(prev_end));
            assert!(hints_after_first[0].1.contains(&boundary));

            // No new audio: backoff with zero extra decodes; +1 s commits a bounded segment then
            // previews only the now <=MAX_PREVIEW remainder (14 s) with post-commit base offset.
            let before = rig.engine.decode_lens().len();
            assert!(matches!(
                run_once(&rig.manager, 1, &rig.handles, &mut audio),
                Step::Backoff
            ));
            assert_eq!(rig.engine.decode_lens().len(), before);
            rig.push_loud(RATE);
            run_once(&rig.manager, 1, &rig.handles, &mut audio);
            assert_eq!(audio.committed.count, 3);
            assert_eq!(audio.committed.end, boundary + COMMIT_MIN_TAIL_SAMPLES);
            assert_eq!(rig.committed_text(), "第一句。第二句。第二段。");
            assert_contains_once(&rig.committed_text(), "第一句。");
            assert_eq!(
                rig.engine.decode_lens(),
                [17 * RATE, COMMIT_MIN_TAIL_SAMPLES, 14 * RATE],
                "post-clear backlog commits advance by bounded segments (stale cut {stale})"
            );
            assert_eq!(
                rig.manager.state().partial_text,
                "第一句。第二句。第二段。预览句。"
            );
            let hints_all = rig.engine.forwarded_hints();
            assert_eq!(hints_all[1].0, Some(boundary));
            assert_eq!(
                hints_all[2].0,
                Some(boundary + COMMIT_MIN_TAIL_SAMPLES),
                "tail preview hints carry the post-commit mirror base"
            );
        }
    }

    #[test]
    fn a_full_tail_arriving_during_a_commit_supersedes_the_old_preview() {
        let end = 19 * RATE;
        let cut = 16 * RATE;
        let (rig, mut audio) = ConstructedRig::start(
            vec![reply_text("第一句。"), reply_text("第二句。")],
            vec![],
            CommittedSegments::default(),
            end,
        );
        audio.samples.resize(end, 0.2);
        audio.pending_cut = Some(cut);
        rig.push_loud(18 * RATE);
        assert!(matches!(
            commit_segment(&rig.manager, 1, &rig.handles, &mut audio, cut, end),
            Step::CatchUp
        ));
        assert_eq!(rig.engine.decode_lens(), [cut]);
        assert_eq!(rig.manager.state().partial_text, "第一句。");

        run_once(&rig.manager, 1, &rig.handles, &mut audio);
        assert_eq!(rig.engine.decode_lens(), [cut, 15 * RATE, 6 * RATE]);
        assert_eq!(rig.committed_text(), "第一句。第二句。");
        assert_eq!(
            lock_buffer(&rig.handles.buffer).retained_samples(),
            6 * RATE
        );
    }

    #[test]
    fn fixed_force_cut_window_bounds_stalled_backlogs_and_oversized_previews_are_skipped() {
        // Audit hygiene: even after a stall/backlog leaves a huge tail, forced cut offsets stay
        // within the fixed [COMMIT_MIN_TAIL, FORCE_CUT_SAMPLES) search window (never T-keep_tail).
        let tail = vec![0.2_f32; 65 * RATE];
        let cut = choose_commit_cut(0, tail.len(), &[], &tail).expect("forced cut");
        assert!(
            (COMMIT_MIN_TAIL_SAMPLES..FORCE_CUT_SAMPLES).contains(&cut),
            "cut={cut}"
        );
        // Distinct single quiet dip near 19 s picks it inside the fixed window.
        let mut dipped = vec![0.2_f32; 65 * RATE];
        let dip = 19 * RATE;
        dipped[dip..dip + SILERO_WINDOW_SAMPLES].fill(0.001);
        assert_eq!(
            choose_commit_cut(0, dipped.len(), &[], &dipped),
            Some(dip),
            "forced search stays bounded even when tail is 65 s"
        );

        // Constructed long-tail drain: 65 s loud tail commits bounded segments; immediate P3
        // previews stay skipped while remainders exceed MAX_PREVIEW (frozen text published).
        let prev_end = 20 * RATE;
        let (rig, mut audio) = ConstructedRig::start(
            Vec::new(),
            Vec::new(),
            CommittedSegments {
                text: "首句。".into(),
                end: prev_end,
                count: 1,
            },
            prev_end + 65 * RATE,
        );
        for _ in 0..3 {
            run_once(&rig.manager, 1, &rig.handles, &mut audio);
            rig.push_loud(MIN_NEW_SAMPLES);
        }
        assert_eq!(audio.committed.count, 4);
        assert!(
            rig.engine
                .decode_lens()
                .iter()
                .all(|&len| len <= MAX_PREVIEW_SAMPLES && len <= FORCE_CUT_SAMPLES),
            "{:?}",
            rig.engine.decode_lens()
        );
        assert_contains_once(&rig.committed_text(), "首句。");
    }

    #[test]
    fn stale_pending_cut_at_start_is_cleared_and_commits_at_force_cut() {
        let (rig, mut audio) = ConstructedRig::start(
            vec![reply_text("第一句。")],
            Vec::new(),
            CommittedSegments::default(),
            24 * RATE,
        );
        audio.pending_cut = Some(0);

        run_once(&rig.manager, 1, &rig.handles, &mut audio);

        assert_eq!(audio.committed.count, 1);
        assert_eq!(audio.committed.end, COMMIT_MIN_TAIL_SAMPLES);
        assert!(audio.pending_cut.is_none());
        assert_eq!(
            rig.engine.decode_lens(),
            [COMMIT_MIN_TAIL_SAMPLES, 9 * RATE],
            "stale zero cut must not block a uniform-energy force cut"
        );
        assert_eq!(rig.manager.state().partial_text, "第一句。预览句。");
        // Remainder is 9 s (< FORCE_CUT): not due yet, and unblocked for the next crossing.
        assert!(!audio.commit_due(rig.captured()));
    }

    #[test]
    fn valid_pending_cut_retries_the_pinned_slice_on_busy_or_error_then_commits_once() {
        let prev_end = 20 * RATE;
        let pinned = prev_end + 16 * RATE;
        for retry in [
            Ok(None),
            Err(VoiceError::engine_failed("transient decode error")),
        ] {
            let label = format!("{retry:?}");
            let (rig, mut audio) = ConstructedRig::start(
                vec![retry, reply_text("第二句。"), reply_text("预览句。")],
                Vec::new(),
                CommittedSegments {
                    text: "第一句。".into(),
                    end: prev_end,
                    count: 1,
                },
                prev_end + 25 * RATE,
            );
            audio.pending_cut = Some(pinned);

            run_once(&rig.manager, 1, &rig.handles, &mut audio);

            assert_eq!(audio.committed.count, 1, "retry {label}");
            assert_eq!(audio.pending_cut, Some(pinned), "retry {label}");
            assert_eq!(rig.engine.decode_lens(), [16 * RATE]);

            // New audio arrives during the retry gap; the pinned slice must stay identical.
            rig.push_loud(RATE);
            run_once(&rig.manager, 1, &rig.handles, &mut audio);

            assert_eq!(audio.committed.count, 2);
            assert_eq!(audio.committed.end, pinned);
            assert!(audio.pending_cut.is_none());
            assert_eq!(rig.engine.decode_lens(), [16 * RATE, 16 * RATE, 10 * RATE]);
            assert_eq!(rig.committed_text(), "第一句。第二句。");
            assert_contains_once(&rig.committed_text(), "第一句。");
            assert_contains_once(&rig.committed_text(), "第二句。");
            assert_eq!(rig.manager.state().partial_text, "第一句。第二句。预览句。");
        }
    }

    #[test]
    fn normal_preview_and_stop_paths_stay_identical_without_commits() {
        let prev_end = 20 * RATE;
        let (rig, mut audio) = ConstructedRig::start(
            vec![reply_text("预览句。")],
            vec![prev_end + 5 * RATE],
            CommittedSegments {
                text: "第一句。".into(),
                end: prev_end,
                count: 1,
            },
            prev_end + 10 * RATE,
        );
        assert!(matches!(
            run_once(&rig.manager, 1, &rig.handles, &mut audio),
            Step::Decoded(_)
        ));
        assert_eq!(audio.committed.count, 1);
        assert!(audio.pending_cut.is_none());
        assert_eq!(rig.engine.decode_lens(), [10 * RATE]);
        assert_eq!(rig.manager.state().partial_text, "第一句。预览句。");

        rig.handles.stop.store(true, Ordering::SeqCst);
        rig.push_loud(RATE);
        assert!(matches!(
            run_once(&rig.manager, 1, &rig.handles, &mut audio),
            Step::Stop
        ));
        assert_eq!(rig.engine.decode_lens().len(), 1, "stop avoids decoding");
    }
}
