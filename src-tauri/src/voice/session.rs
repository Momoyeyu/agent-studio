use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, CaptureBuffer, CaptureStream};
use super::slice_guard::SharedBoundaryHints;
use super::types::DEFAULT_SAMPLE_RATE;
use super::vad::SharedDetector;

pub(super) enum Phase {
    Idle,
    Starting { session_id: String, generation: u64 },
    Recording(ActiveRecording),
    Transcribing { session_id: String, generation: u64 },
}

pub(super) enum Detached {
    NotOwned,
    Pending(String),
    Recording(ActiveRecording),
}

// Written only by the live partial worker; read by `stop()` after `release()` joins that worker.
#[derive(Default, Clone)]
pub(super) struct CommittedSegments {
    pub(super) text: String,
    pub(super) end: usize,
    pub(super) count: usize,
}

pub(super) type SharedCommitted = Arc<Mutex<CommittedSegments>>;

pub(super) fn lock_committed(committed: &SharedCommitted) -> MutexGuard<'_, CommittedSegments> {
    committed
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) struct ActiveRecording {
    pub(super) session_id: String,
    pub(super) generation: u64,
    pub(super) buffer: Arc<Mutex<CaptureBuffer>>,
    pub(super) detector: SharedDetector,
    pub(super) committed: SharedCommitted,
    // Detector segment-end offsets drained by the partial worker (consumed for Stop-tail hints).
    pub(super) boundary_hints: SharedBoundaryHints,
    pub(super) partial_text: String,
    started_at: Instant,
    stream: Option<Box<dyn CaptureStream>>,
    worker_stop: Arc<AtomicBool>,
    workers: Vec<JoinHandle<()>>,
}

impl ActiveRecording {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        session_id: String,
        generation: u64,
        buffer: Arc<Mutex<CaptureBuffer>>,
        stream: Box<dyn CaptureStream>,
        detector: SharedDetector,
        committed: SharedCommitted,
        boundary_hints: SharedBoundaryHints,
        worker_stop: Arc<AtomicBool>,
        workers: Vec<JoinHandle<()>>,
    ) -> Self {
        Self {
            session_id,
            generation,
            buffer,
            detector,
            committed,
            boundary_hints,
            partial_text: String::new(),
            started_at: Instant::now(),
            stream: Some(stream),
            worker_stop,
            workers,
        }
    }

    // Must never run while holding `VoiceManager::inner`: joining a worker while it waits on that
    // lock would deadlock. Drops the stream first so the audio callback stops touching the buffer
    // before the samples are drained.
    pub(super) fn stop_capture(&mut self) {
        let Some(stream) = self.stream.take() else {
            return;
        };
        self.worker_stop.store(true, Ordering::SeqCst);
        for worker in &self.workers {
            worker.thread().unpark();
        }
        drop(stream);
    }

    pub(super) fn release(&mut self) -> (Vec<f32>, CommittedSegments) {
        self.stop_capture();
        let current = std::thread::current().id();
        for worker in self.workers.drain(..) {
            if worker.thread().id() != current {
                let _ = worker.join();
            }
        }
        let committed = std::mem::take(&mut *lock_committed(&self.committed));
        (lock_buffer(&self.buffer).take_samples(), committed)
    }

    pub(super) fn elapsed_ms(&self) -> u64 {
        millis(self.started_at.elapsed())
    }
}

impl Drop for ActiveRecording {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

pub(super) fn sleep_unless_stopped(stop: &AtomicBool, duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    while !stop.load(Ordering::Acquire) {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return true;
        }
        std::thread::park_timeout(remaining);
    }
    false
}

pub fn samples_to_ms(sample_count: usize) -> u64 {
    (sample_count as u64).saturating_mul(1_000) / u64::from(DEFAULT_SAMPLE_RATE)
}

pub(super) fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

pub(super) fn new_session_id(generation: u64) -> String {
    let mut bytes = [0_u8; 4];
    if getrandom::fill(&mut bytes).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.subsec_nanos())
            .unwrap_or(0);
        bytes = (nanos ^ std::process::id()).to_le_bytes();
    }
    let mut hex = String::with_capacity(8);
    for byte in bytes {
        hex.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        hex.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    format!("voice-{generation:x}-{hex}")
}
