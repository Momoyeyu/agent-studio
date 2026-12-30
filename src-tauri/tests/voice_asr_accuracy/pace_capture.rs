use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use agent_studio_lib::voice::types::VoiceError;
use agent_studio_lib::voice::{AudioCapture, CaptureBuffer, CaptureStream};

pub(super) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) struct PaceCapture {
    pub(super) samples: Arc<Vec<f32>>,
    pub(super) chunk_samples: usize,
    pub(super) pace: Duration,
    pub(super) feed_limit_samples: usize,
    pub(super) pushed: Arc<AtomicUsize>,
    pub(super) push_log: Arc<Mutex<Vec<(usize, u64)>>>,
    pub(super) clock: Instant,
}

struct PaceStream {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl CaptureStream for PaceStream {}

impl Drop for PaceStream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            if handle.thread().id() != thread::current().id() {
                let _ = handle.join();
            }
        }
    }
}

fn sleep_interruptible(duration: Duration, stop: &AtomicBool) {
    let mut slept = Duration::ZERO;
    while slept < duration && !stop.load(Ordering::SeqCst) {
        let step = Duration::from_millis(2).min(duration - slept);
        thread::sleep(step);
        slept += step;
    }
}

impl AudioCapture for PaceCapture {
    fn start(
        &self,
        buffer: Arc<Mutex<CaptureBuffer>>,
    ) -> Result<Box<dyn CaptureStream>, VoiceError> {
        let stop = Arc::new(AtomicBool::new(false));
        let feeder_stop = Arc::clone(&stop);
        let samples = Arc::clone(&self.samples);
        let limit = self.feed_limit_samples.min(samples.len());
        let chunk = self.chunk_samples.max(1);
        let pace = self.pace;
        let pushed = Arc::clone(&self.pushed);
        let push_log = Arc::clone(&self.push_log);
        let clock = self.clock;
        let handle = thread::spawn(move || {
            let mut cursor = 0;
            while cursor < limit && !feeder_stop.load(Ordering::SeqCst) {
                let end = (cursor + chunk).min(limit);
                lock(&buffer).push_samples(&samples[cursor..end]);
                cursor = end;
                pushed.store(cursor, Ordering::SeqCst);
                lock(&push_log).push((cursor, clock.elapsed().as_millis() as u64));
                if !pace.is_zero() {
                    sleep_interruptible(pace, &feeder_stop);
                }
            }
        });
        Ok(Box::new(PaceStream {
            stop,
            handle: Some(handle),
        }))
    }
}

pub(super) fn mock_resource_dir() -> std::path::PathBuf {
    static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("as-d7-preflight-{}", std::process::id()));
        let model_dir = dir.join("runtime/voice/sensevoice");
        std::fs::create_dir_all(&model_dir).expect("create preflight dir");
        std::fs::write(model_dir.join("model.int8.onnx"), b"mock").expect("write mock model");
        std::fs::write(model_dir.join("tokens.txt"), b"mock\n").expect("write mock tokens");
        std::fs::write(model_dir.join("silero_vad.onnx"), b"mock").expect("write mock vad");
        dir
    })
    .clone()
}
