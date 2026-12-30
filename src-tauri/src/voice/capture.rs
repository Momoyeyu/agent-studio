use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, Sample, SampleFormat, SizedSample};
use sherpa_onnx::LinearResampler;

use super::types::{VoiceError, VoiceErrorCode, DEFAULT_SAMPLE_RATE};

const TRANSIENT_ERROR_WINDOW: Duration = Duration::from_secs(2);
const TRANSIENT_ERROR_LIMIT: usize = 10;

/// Retains only `[dropped .. sample_count())`: once the partial worker freezes a prefix (segment
/// commit or leading-silence trim), that PCM is discarded so recording length does not grow memory.
#[derive(Default)]
pub struct CaptureBuffer {
    samples: Vec<f32>,
    dropped: usize,
    level: f32,
    error: Option<VoiceError>,
}

impl CaptureBuffer {
    pub fn push_samples(&mut self, chunk: &[f32]) {
        if chunk.is_empty() {
            return;
        }
        self.samples.extend_from_slice(chunk);
        self.level = normalize_rms(chunk);
    }

    pub fn record_error(&mut self, error: VoiceError) {
        if self.error.is_none() {
            self.error = Some(error);
        }
    }

    /// Drops retained samples below absolute offset `end`. Never rewinds if `end` was already
    /// dropped.
    pub(super) fn discard_before(&mut self, end: usize) {
        let cut = end.saturating_sub(self.dropped).min(self.samples.len());
        self.samples.drain(..cut);
        self.dropped += cut;
    }

    /// Takes the retained tail `[dropped .. sample_count())`.
    pub fn take_samples(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.samples)
    }

    /// Copies absolute range `[start .. end)`; `start` must not precede discarded audio.
    pub(super) fn copy_range(&self, dest: &mut Vec<f32>, start: usize, end: usize) {
        dest.extend_from_slice(&self.samples[start - self.dropped..end - self.dropped]);
    }

    /// Total samples captured since start, including discarded ones.
    pub fn sample_count(&self) -> usize {
        self.dropped + self.samples.len()
    }

    /// Samples currently held in memory.
    #[doc(hidden)]
    pub fn retained_samples(&self) -> usize {
        self.samples.len()
    }

    pub fn level(&self) -> f32 {
        self.level
    }

    pub(super) fn failure(&self) -> Option<VoiceError> {
        self.error.clone()
    }
}

pub fn lock_buffer(buffer: &Mutex<CaptureBuffer>) -> MutexGuard<'_, CaptureBuffer> {
    buffer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn normalize_rms(chunk: &[f32]) -> f32 {
    ((rms_dbfs(chunk) + 60.0) / 60.0).clamp(0.0, 1.0)
}

pub const SPEECH_FRAME_MS: usize = 100;
pub const MIN_SPEECH_FRAME_DBFS: f32 = -40.0;
pub const MIN_SPEECH_DYNAMIC_DB: f32 = 4.0;

const SILENCE_DBFS: f32 = -180.0;
const SPEECH_FRAME_SAMPLES: usize = DEFAULT_SAMPLE_RATE as usize * SPEECH_FRAME_MS / 1_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpeechActivity {
    pub rms_dbfs: f32,
    pub frame_p50_dbfs: f32,
    pub frame_p95_dbfs: f32,
    pub is_speech: bool,
}

impl SpeechActivity {
    pub fn dynamic_db(&self) -> f32 {
        self.frame_p95_dbfs - self.frame_p50_dbfs
    }
}

pub fn rms_dbfs(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return SILENCE_DBFS;
    }
    let sum_squares: f64 = samples.iter().map(|s| f64::from(*s) * f64::from(*s)).sum();
    let rms = (sum_squares / samples.len() as f64).sqrt();
    if rms <= 1e-9 {
        return SILENCE_DBFS;
    }
    (20.0 * rms.log10()) as f32
}

pub(super) fn phrase_boundaries(samples: &[f32]) -> impl Iterator<Item = usize> + '_ {
    const QUIET_DBFS: f32 = -48.0;
    const PAUSE_FRAMES: usize = 800 / SPEECH_FRAME_MS;

    let (frames, _) = samples.as_chunks::<SPEECH_FRAME_SAMPLES>();
    let mut previous_end = None;
    let mut pending_cut = None;
    frames.iter().enumerate().filter_map(move |(index, frame)| {
        let level = rms_dbfs(frame);
        let speech = level >= MIN_SPEECH_FRAME_DBFS;
        if level < QUIET_DBFS || (!speech && previous_end.is_none()) {
            return None;
        }
        let end = previous_end.replace(index + 1)?;
        if index - end >= PAUSE_FRAMES {
            pending_cut = Some(end.midpoint(index) * SPEECH_FRAME_SAMPLES);
        }
        if !speech {
            return None;
        }
        pending_cut.take()
    })
}

pub(super) fn split_at_pauses(samples: &[f32]) -> impl Iterator<Item = &[f32]> {
    let mut start = 0;
    phrase_boundaries(samples)
        .chain(std::iter::once(samples.len()))
        .map(move |end| {
            let phrase = &samples[start..end];
            start = end;
            phrase
        })
}

pub fn measure_speech_activity(samples: &[f32]) -> SpeechActivity {
    let mut frames: Vec<f32> = samples.chunks(SPEECH_FRAME_SAMPLES).map(rms_dbfs).collect();
    let (frame_p50_dbfs, frame_p95_dbfs) = percentiles(&mut frames);
    SpeechActivity {
        rms_dbfs: rms_dbfs(samples),
        frame_p50_dbfs,
        frame_p95_dbfs,
        is_speech: passes_gate(frame_p50_dbfs, frame_p95_dbfs),
    }
}

fn percentiles(frames: &mut [f32]) -> (f32, f32) {
    if frames.is_empty() {
        return (SILENCE_DBFS, SILENCE_DBFS);
    }
    frames.sort_unstable_by(f32::total_cmp);
    let percentile = |q: f32| frames[((frames.len() - 1) as f32 * q).round() as usize];
    (percentile(0.50), percentile(0.95))
}

fn passes_gate(median: f32, loud: f32) -> bool {
    loud >= MIN_SPEECH_FRAME_DBFS && loud - median >= MIN_SPEECH_DYNAMIC_DB
}

#[derive(Default)]
pub(super) struct LiveSpeechGate {
    complete: Vec<f32>,
    ordered: Vec<f32>,
    pending: Vec<f32>,
    fed: usize,
}

impl LiveSpeechGate {
    /// `samples` begins at absolute recording offset `start`. Already-seen audio is skipped, so
    /// callers may re-feed a growing prefix (`start == 0`) or feed contiguous tail chunks.
    pub(super) fn detect_from(&mut self, start: usize, samples: &[f32]) -> bool {
        let skip = self.fed.saturating_sub(start);
        if skip < samples.len() {
            self.pending.extend_from_slice(&samples[skip..]);
            self.fed += samples.len() - skip;
            let whole = self.pending.len() / SPEECH_FRAME_SAMPLES * SPEECH_FRAME_SAMPLES;
            self.complete.extend(
                self.pending[..whole]
                    .chunks(SPEECH_FRAME_SAMPLES)
                    .map(rms_dbfs),
            );
            self.pending.drain(..whole);
        }
        self.ordered.clone_from(&self.complete);
        if !self.pending.is_empty() {
            self.ordered.push(rms_dbfs(&self.pending));
        }
        let (median, loud) = percentiles(&mut self.ordered);
        passes_gate(median, loud)
    }
}

pub trait CaptureStream: Send {}

pub trait AudioCapture: Send + Sync {
    fn start(
        &self,
        buffer: Arc<Mutex<CaptureBuffer>>,
    ) -> Result<Box<dyn CaptureStream>, VoiceError>;
}

#[derive(Default)]
pub struct CpalCapture;

impl CaptureStream for cpal::Stream {}

impl AudioCapture for CpalCapture {
    fn start(
        &self,
        buffer: Arc<Mutex<CaptureBuffer>>,
    ) -> Result<Box<dyn CaptureStream>, VoiceError> {
        let device = cpal::default_host().default_input_device().ok_or_else(|| {
            VoiceError::new(VoiceErrorCode::NoInputDevice, "未检测到可用的麦克风设备")
        })?;
        let supported = device
            .default_input_config()
            .map_err(|error| map_cpal_error(&error))?;
        let sample_format = supported.sample_format();
        let config: cpal::StreamConfig = supported.into();
        let stream = match sample_format {
            SampleFormat::F32 => build_stream::<f32>(&device, config, buffer),
            SampleFormat::I16 => build_stream::<i16>(&device, config, buffer),
            SampleFormat::U16 => build_stream::<u16>(&device, config, buffer),
            other => Err(VoiceError::engine_failed(format!(
                "Unsupported microphone sample format: {other}"
            ))),
        }?;
        stream.play().map_err(|error| map_cpal_error(&error))?;
        Ok(Box::new(stream))
    }
}

fn build_stream<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    buffer: Arc<Mutex<CaptureBuffer>>,
) -> Result<cpal::Stream, VoiceError>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels).max(1);
    let input_rate = config.sample_rate;
    let resampler = if input_rate == DEFAULT_SAMPLE_RATE {
        None
    } else {
        let resampler = LinearResampler::create(input_rate as i32, DEFAULT_SAMPLE_RATE as i32)
            .ok_or_else(|| {
                VoiceError::engine_failed(format!(
                    "Unsupported microphone sample rate: {input_rate} Hz"
                ))
            })?;
        Some(resampler)
    };
    let error_buffer = Arc::clone(&buffer);
    let mut transients = TransientErrorWindow::default();
    let mut mono = Vec::new();
    device
        .build_input_stream::<T, _, _>(
            config,
            move |data: &[T], _info| {
                downmix_into(data, channels, &mut mono);
                match &resampler {
                    Some(resampler) => {
                        let resampled = resampler.resample(&mono, false);
                        lock_buffer(&buffer).push_samples(&resampled);
                    }
                    None => lock_buffer(&buffer).push_samples(&mono),
                }
            },
            move |error| {
                record_stream_error(
                    &mut lock_buffer(&error_buffer),
                    &mut transients,
                    &error,
                    Instant::now(),
                );
            },
            None,
        )
        .map_err(|error| map_cpal_error(&error))
}

#[derive(Default)]
pub(super) struct TransientErrorWindow {
    recent: [Option<Instant>; TRANSIENT_ERROR_LIMIT],
    next: usize,
}

impl TransientErrorWindow {
    pub(super) fn record(&mut self, now: Instant) -> bool {
        self.recent[self.next] = Some(now);
        self.next = (self.next + 1) % TRANSIENT_ERROR_LIMIT;
        self.recent[self.next]
            .is_some_and(|oldest| now.saturating_duration_since(oldest) < TRANSIENT_ERROR_WINDOW)
    }
}

pub(super) fn record_stream_error(
    buffer: &mut CaptureBuffer,
    transients: &mut TransientErrorWindow,
    error: &cpal::Error,
    now: Instant,
) {
    let is_transient = matches!(
        error.kind(),
        ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::DeviceBusy
    );
    if !is_transient {
        buffer.record_error(map_cpal_error(error));
        return;
    }
    if transients.record(now) {
        buffer.record_error(VoiceError::engine_failed(format!(
            "麦克风采集持续异常：{error}"
        )));
    }
}

fn downmix_into<T>(data: &[T], channels: usize, out: &mut Vec<f32>)
where
    T: Sample,
    f32: FromSample<T>,
{
    out.clear();
    if channels == 1 {
        out.extend(data.iter().map(|sample| sample.to_sample::<f32>()));
        return;
    }
    let scale = 1.0 / channels as f32;
    out.extend(data.chunks_exact(channels).map(|frame| {
        frame
            .iter()
            .map(|sample| sample.to_sample::<f32>())
            .sum::<f32>()
            * scale
    }));
}

pub(crate) fn map_cpal_error(error: &cpal::Error) -> VoiceError {
    let code = match error.kind() {
        ErrorKind::PermissionDenied => VoiceErrorCode::PermissionDenied,
        ErrorKind::DeviceNotAvailable
        | ErrorKind::HostUnavailable
        | ErrorKind::DeviceChanged
        | ErrorKind::StreamInvalidated => VoiceErrorCode::NoInputDevice,
        _ => VoiceErrorCode::EngineFailed,
    };
    let message = match code {
        VoiceErrorCode::PermissionDenied => {
            format!("麦克风权限被拒绝，请在系统设置中允许 Agent Studio 使用麦克风（{error}）")
        }
        VoiceErrorCode::NoInputDevice => format!("麦克风设备不可用（{error}）"),
        _ => format!("麦克风采集失败：{error}"),
    };
    VoiceError::new(code, message)
}
