use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, phrase_boundaries, CaptureBuffer};
use super::cleanup::{join_segments, postprocess_asr_text};
use super::session::{
    lock_committed, sleep_unless_stopped, CommittedSegments, Phase, SharedCommitted,
};
use super::types::DEFAULT_SAMPLE_RATE;
use super::vad::{lock_detector, SharedDetector, SILERO_WINDOW_SAMPLES};
use super::{
    VoiceEngine, VoiceManager, VoiceModelConfig, VoiceStateEvent, VoiceStatus,
    MIN_TRANSCRIBE_SAMPLES,
};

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

// Before speech is heard no segment can commit, so leading silence is trimmed to a short lead-in
// to keep an open mic in a quiet room from growing the capture buffer without bound.
const PRE_SPEECH_TRIM_SAMPLES: usize = 30 * DEFAULT_SAMPLE_RATE as usize;
const PRE_SPEECH_KEEP_SAMPLES: usize = 5 * DEFAULT_SAMPLE_RATE as usize;

pub(super) fn next_interval(last_decode: Duration) -> Duration {
    (last_decode * 2).clamp(MIN_PARTIAL_INTERVAL, MAX_PARTIAL_INTERVAL)
}

pub(super) fn spawn_prewarm(engine: Arc<dyn VoiceEngine>, config: VoiceModelConfig) {
    std::thread::spawn(move || {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| engine.prewarm(&config)));
    });
}

struct SessionHandles {
    buffer: Arc<Mutex<CaptureBuffer>>,
    detector: SharedDetector,
    committed: SharedCommitted,
    config: VoiceModelConfig,
    stop: Arc<AtomicBool>,
}

pub(super) fn spawn(
    manager: &Arc<VoiceManager>,
    generation: u64,
    buffer: Arc<Mutex<CaptureBuffer>>,
    detector: SharedDetector,
    committed: SharedCommitted,
    config: VoiceModelConfig,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let manager = Arc::clone(manager);
    let handles = SessionHandles {
        buffer,
        detector,
        committed,
        config,
        stop,
    };
    std::thread::spawn(move || {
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

// Quietest 32 ms frame inside `[COMMIT_MIN_TAIL, tail_len - KEEP_TAIL]`, so a forced cut lands on
// the softest phoneme available and never clips the audio still being spoken.
fn quietest_frame_offset(tail: &[f32], tail_len: usize) -> usize {
    let lo = COMMIT_MIN_TAIL_SAMPLES;
    let hi = tail_len
        .saturating_sub(FORCE_CUT_KEEP_TAIL_SAMPLES)
        .min(tail.len());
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
    if audio.pending_cut.is_none() {
        audio.pending_cut =
            choose_commit_cut(audio.committed.end, end, &boundaries, &audio.samples);
    }
    if let Some(cut) = audio.pending_cut.filter(|&cut| cut > audio.committed.end) {
        return commit_segment(manager, generation, handles, audio, cut.min(end), end);
    }
    let started = Instant::now();
    let text = match manager
        .engine
        .try_transcribe(&handles.config, &audio.samples)
    {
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
    let segment = match manager
        .engine
        .try_transcribe(&handles.config, &audio.samples[..split])
    {
        Ok(Some(text)) => postprocess_asr_text(&text),
        Ok(None) => return Step::PollSoon,
        Err(_) => return Step::Backoff,
    };
    let mut decode = started.elapsed();
    audio.advance_commit(cut, &segment);
    audio.pending_cut = None;
    *lock_committed(&handles.committed) = audio.committed.clone();
    lock_buffer(&handles.buffer).discard_before(cut);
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
    if audio.samples.len() >= MIN_TRANSCRIBE_SAMPLES {
        let tail_started = Instant::now();
        if let Ok(Some(tail)) = manager
            .engine
            .try_transcribe(&handles.config, &audio.samples)
        {
            decode += tail_started.elapsed();
            text = join_segments(&audio.committed.text, &postprocess_asr_text(&tail));
        }
    }
    if !publish(manager, generation, &handles.buffer, text) {
        return Step::Stop;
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
}
