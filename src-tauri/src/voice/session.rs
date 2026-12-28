use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, CaptureBuffer, CaptureStream};
use super::types::DEFAULT_SAMPLE_RATE;

pub(super) enum Phase {
    Idle,
    Starting { session_id: String, generation: u64 },
    Recording(ActiveRecording),
    Transcribing { session_id: String, generation: u64 },
}

pub(super) enum Detached {
    NotOwned,
    Pending,
    Recording(ActiveRecording),
}

// Owns the live microphone stream, its 16 kHz buffer, and the 100 ms progress ticker. Dropping
// or releasing it always stops the microphone first.
pub(super) struct ActiveRecording {
    pub(super) session_id: String,
    pub(super) generation: u64,
    pub(super) buffer: Arc<Mutex<CaptureBuffer>>,
    started_at: Instant,
    stream: Option<Box<dyn CaptureStream>>,
    ticker_stop: Arc<AtomicBool>,
    ticker: Option<JoinHandle<()>>,
}

impl ActiveRecording {
    pub(super) fn new(
        session_id: String,
        generation: u64,
        buffer: Arc<Mutex<CaptureBuffer>>,
        stream: Box<dyn CaptureStream>,
        ticker_stop: Arc<AtomicBool>,
        ticker: JoinHandle<()>,
    ) -> Self {
        Self {
            session_id,
            generation,
            buffer,
            started_at: Instant::now(),
            stream: Some(stream),
            ticker_stop,
            ticker: Some(ticker),
        }
    }

    // Must never run while holding `VoiceManager::inner`: joining the ticker while it waits on
    // that lock would deadlock. Drops the stream first so the audio callback stops touching the
    // buffer before the samples are drained.
    pub(super) fn release(&mut self) -> Vec<f32> {
        self.ticker_stop.store(true, Ordering::SeqCst);
        drop(self.stream.take());
        if let Some(ticker) = self.ticker.take() {
            if ticker.thread().id() != std::thread::current().id() {
                let _ = ticker.join();
            }
        }
        lock_buffer(&self.buffer).take_samples()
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
