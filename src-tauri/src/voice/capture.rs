use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, Sample, SampleFormat, SizedSample};
use sherpa_onnx::LinearResampler;

use super::types::{VoiceError, VoiceErrorCode, DEFAULT_SAMPLE_RATE};

pub const MAX_RECORDING_SECONDS: usize = 120;
pub const MAX_RECORDING_SAMPLES: usize = MAX_RECORDING_SECONDS * DEFAULT_SAMPLE_RATE as usize;

// CoreAudio emits `Xrun` (`kAudioDeviceProcessorOverload`) on the first callback of a healthy
// stream without pausing it, and `DeviceChanged` / `DeviceBusy` likewise leave the stream active.
// Only sustained starvation — `TRANSIENT_ERROR_LIMIT` transient errors inside one rolling window —
// latches a fatal error.
const TRANSIENT_ERROR_WINDOW: Duration = Duration::from_secs(2);
const TRANSIENT_ERROR_LIMIT: u32 = 10;

// Shared between the real-time audio callback and the 100 ms ticker; holds 16 kHz mono f32 PCM.
#[derive(Default)]
pub struct CaptureBuffer {
    samples: Vec<f32>,
    level: f32,
    cap_reached: bool,
    error: Option<VoiceError>,
}

impl CaptureBuffer {
    pub fn push_samples(&mut self, chunk: &[f32]) {
        if self.cap_reached || chunk.is_empty() {
            return;
        }
        let remaining = MAX_RECORDING_SAMPLES.saturating_sub(self.samples.len());
        let take = remaining.min(chunk.len());
        let accepted = &chunk[..take];
        self.samples.extend_from_slice(accepted);
        self.level = normalize_rms(accepted);
        if self.samples.len() >= MAX_RECORDING_SAMPLES {
            self.cap_reached = true;
        }
    }

    pub fn record_error(&mut self, error: VoiceError) {
        if self.error.is_none() {
            self.error = Some(error);
        }
    }

    pub fn take_samples(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.samples)
    }

    // A partial decoder owns one tail-only mirror for this recording. Reserve
    // outside the callback lock and copy only the range observed by this poll.
    pub(super) fn copy_range(&self, dest: &mut Vec<f32>, start: usize, end: usize) {
        dest.extend_from_slice(&self.samples[start..end]);
    }

    pub fn sample_count(&self) -> usize {
        self.samples.len()
    }

    pub fn level(&self) -> f32 {
        self.level
    }

    pub fn is_cap_reached(&self) -> bool {
        self.cap_reached
    }

    // The ticker and Stop compete to finish the same recording. A capture error belongs to the
    // recording and must remain visible to whichever wins. Reaching the 120 s cap is not an
    // error: the renderer observes `cap_reached` and runs the normal Stop flow so the captured
    // audio is transcribed instead of discarded.
    pub(super) fn failure(&self) -> Option<VoiceError> {
        self.error.clone()
    }
}

pub fn lock_buffer(buffer: &Mutex<CaptureBuffer>) -> MutexGuard<'_, CaptureBuffer> {
    buffer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Maps RMS loudness from -60..0 dBFS onto 0.0..=1.0 so room noise stays near zero and speech
// drives the meter across its full range.
pub fn normalize_rms(chunk: &[f32]) -> f32 {
    ((rms_dbfs(chunk) + 60.0) / 60.0).clamp(0.0, 1.0)
}

// Silence-gate tuning, measured by `tests/voice_asr_accuracy` against the bundled SenseVoiceSmall
// model (100 ms frame RMS percentiles over the whole buffer):
//   - steady ambient noise (white / pink / 60 Hz hum, -50..-30 dBFS, 3 s and 14 s) is flat:
//     p95 - p50 <= 2.3 dB, and a single click adds <= 2.3 dB, yet SenseVoice still decodes such
//     buffers into ".", "。", or hallucinated words — whole-buffer RMS alone cannot reject them.
//   - real speech (zh / en / mixed, clean or attenuated by up to 25 dB, with or without room tone)
//     has p95 >= -37.3 dBFS and p95 - p50 >= 4.6 dB, and still decodes accurately down there.
// Whole-buffer RMS also penalizes short utterances inside long recordings; frame p95 does not.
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

// Whole-buffer RMS in dBFS, floored at `SILENCE_DBFS` for digital silence.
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

// A buffer counts as speech only when its loud 100 ms frames reach `MIN_SPEECH_FRAME_DBFS` AND sit
// at least `MIN_SPEECH_DYNAMIC_DB` above the median frame (p95 resists isolated clicks).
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

/// One per partial worker. Only whole 100 ms frames are immutable. The tail
/// must be recomputed as it grows, including on a non-aligned audio callback.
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

// Dropping the handle must stop and release the microphone (`cpal::Stream` stops on drop).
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

/// O(1), allocation-free counter for the real-time error callback: counts transient errors inside
/// a fixed window that restarts once `TRANSIENT_ERROR_WINDOW` has elapsed.
#[derive(Default)]
pub(super) struct TransientErrorWindow {
    window_start: Option<Instant>,
    count: u32,
}

impl TransientErrorWindow {
    pub(super) fn record(&mut self, now: Instant) -> bool {
        let active = self
            .window_start
            .is_some_and(|start| now.saturating_duration_since(start) < TRANSIENT_ERROR_WINDOW);
        if !active {
            self.window_start = Some(now);
            self.count = 0;
        }
        self.count += 1;
        self.count >= TRANSIENT_ERROR_LIMIT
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
