use std::sync::{Arc, Mutex, MutexGuard};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};
use sherpa_onnx::LinearResampler;

use super::types::{VoiceError, VoiceErrorCode, DEFAULT_SAMPLE_RATE};

pub const MAX_RECORDING_SECONDS: usize = 120;
pub const MAX_RECORDING_SAMPLES: usize = MAX_RECORDING_SECONDS * DEFAULT_SAMPLE_RATE as usize;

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

    pub fn sample_count(&self) -> usize {
        self.samples.len()
    }

    pub fn level(&self) -> f32 {
        self.level
    }

    pub fn is_cap_reached(&self) -> bool {
        self.cap_reached
    }

    pub fn take_error(&mut self) -> Option<VoiceError> {
        self.error.take()
    }
}

pub fn lock_buffer(buffer: &Mutex<CaptureBuffer>) -> MutexGuard<'_, CaptureBuffer> {
    buffer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Buffers below -45 dBFS RMS skip ASR entirely: above quiet-room mic noise (-60..-50 dBFS, which
// SenseVoice hallucinates text on) and ~7 dB below quiet speech (~-38 dBFS).
pub const MIN_SPEECH_LEVEL: f32 = 0.25;

// Maps RMS loudness from -60..0 dBFS onto 0.0..=1.0 so room noise stays near zero and speech
// drives the meter across its full range.
pub fn normalize_rms(chunk: &[f32]) -> f32 {
    if chunk.is_empty() {
        return 0.0;
    }
    let sum_squares: f32 = chunk.iter().map(|sample| sample * sample).sum();
    let rms = (sum_squares / chunk.len() as f32).sqrt();
    if rms <= 1e-6 {
        return 0.0;
    }
    ((20.0 * rms.log10() + 60.0) / 60.0).clamp(0.0, 1.0)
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
            move |error| lock_buffer(&error_buffer).record_error(map_cpal_error(&error)),
            None,
        )
        .map_err(|error| map_cpal_error(&error))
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
    use cpal::ErrorKind;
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
