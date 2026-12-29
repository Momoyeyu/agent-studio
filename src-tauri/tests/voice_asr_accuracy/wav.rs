// Minimal RIFF/WAVE reader + 16 kHz loader for the ASR harness. No WAV crate is in `Cargo.lock`
// and all gates run `--locked`, so parsing lives here with zero dependency changes.

use std::path::Path;

use agent_studio_lib::voice::types::DEFAULT_SAMPLE_RATE;
use sherpa_onnx::LinearResampler;

struct WavClip {
    sample_rate: u32,
    samples: Vec<f32>,
}

// Walks RIFF chunks so extra `LIST`/`fact` metadata is skipped; accepts PCM16 and float32 and
// downmixes multi-channel audio to mono by frame mean.
fn parse_wav(bytes: &[u8]) -> Result<WavClip, String> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("not a RIFF/WAVE file".to_string());
    }
    let mut format = None;
    let mut data = None;
    let mut offset = 12;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(read_le(bytes, offset + 4)?) as usize;
        let start = offset + 8;
        let end = start
            .checked_add(size)
            .filter(|end| *end <= bytes.len())
            .ok_or_else(|| "truncated RIFF chunk".to_string())?;
        match id {
            b"fmt " if size >= 16 => {
                format = Some((
                    u16::from_le_bytes(read_le(bytes, start)?),
                    u16::from_le_bytes(read_le(bytes, start + 2)?),
                    u32::from_le_bytes(read_le(bytes, start + 4)?),
                    u16::from_le_bytes(read_le(bytes, start + 14)?),
                ));
            }
            b"data" => data = Some(&bytes[start..end]),
            _ => {}
        }
        offset = end + (size % 2); // RIFF chunks are word-aligned
    }
    let (tag, channels, sample_rate, bits) =
        format.ok_or_else(|| "missing fmt chunk".to_string())?;
    let data = data.ok_or_else(|| "missing data chunk".to_string())?;
    let bytes_per_sample = match (tag, bits) {
        (1, 16) => 2,
        (3, 32) => 4,
        _ => return Err(format!("unsupported WAV format: tag={tag}, bits={bits}")),
    };
    let channels = usize::from(channels);
    if channels == 0 || sample_rate == 0 {
        return Err("invalid WAV channel count or sample rate".to_string());
    }
    let frame_bytes = bytes_per_sample * channels;
    if data.len() % frame_bytes != 0 {
        return Err("WAVE data chunk is not frame-aligned".to_string());
    }
    let samples = data
        .chunks_exact(frame_bytes)
        .map(|frame| {
            frame
                .chunks_exact(bytes_per_sample)
                .map(|raw| match tag {
                    1 => f32::from(i16::from_le_bytes([raw[0], raw[1]])) / 32_768.0,
                    _ => f32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
                })
                .sum::<f32>()
                / channels as f32
        })
        .collect();
    Ok(WavClip {
        sample_rate,
        samples,
    })
}

fn read_le<const N: usize>(bytes: &[u8], at: usize) -> Result<[u8; N], String> {
    let slice = bytes
        .get(at..at + N)
        .ok_or_else(|| "short read".to_string())?;
    let mut out = [0_u8; N];
    out.copy_from_slice(slice);
    Ok(out)
}

// Same resampling path as `voice/capture.rs`: 16 kHz clips pass through untouched.
pub(super) fn load_fixture_16k(dir: &Path, name: &str) -> Vec<f32> {
    let path = dir.join(name);
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    let clip = parse_wav(&bytes).unwrap_or_else(|e| panic!("parse {}: {e}", path.display()));
    if clip.sample_rate == DEFAULT_SAMPLE_RATE {
        return clip.samples;
    }
    let resampler = LinearResampler::create(clip.sample_rate as i32, DEFAULT_SAMPLE_RATE as i32)
        .unwrap_or_else(|| panic!("resample {} Hz", clip.sample_rate));
    resampler.resample(&clip.samples, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_wav(
        tag: u16,
        channels: u16,
        rate: u32,
        bits: u16,
        extra: &[(&[u8; 4], &[u8])],
        data: &[u8],
    ) -> Vec<u8> {
        let block_align = channels * (bits / 8);
        let mut body = Vec::new();
        body.extend_from_slice(b"WAVEfmt ");
        body.extend_from_slice(&16_u32.to_le_bytes());
        body.extend_from_slice(&tag.to_le_bytes());
        body.extend_from_slice(&channels.to_le_bytes());
        body.extend_from_slice(&rate.to_le_bytes());
        body.extend_from_slice(&(rate * u32::from(block_align)).to_le_bytes());
        body.extend_from_slice(&block_align.to_le_bytes());
        body.extend_from_slice(&bits.to_le_bytes());
        for (id, payload) in extra {
            body.extend_from_slice(*id);
            body.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            body.extend_from_slice(payload);
            if payload.len() % 2 == 1 {
                body.push(0);
            }
        }
        body.extend_from_slice(b"data");
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
        body.extend_from_slice(data);
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn wav_parser_decodes_pcm16_float32_and_downmixes_to_mono() {
        // Stereo PCM16: frames (32767, -32768) -> ~0.0 and (16384, 16384) -> 0.5.
        let mut pcm_data = Vec::new();
        for sample in [32767_i16, -32768, 16384, 16384] {
            pcm_data.extend_from_slice(&sample.to_le_bytes());
        }
        let pcm16 = build_wav(1, 2, 16_000, 16, &[], &pcm_data);
        let clip = parse_wav(&pcm16).expect("pcm16");
        assert_eq!(clip.sample_rate, 16_000);
        assert_eq!(clip.samples.len(), 2);
        assert!(clip.samples[0].abs() < 1e-4);
        assert!((clip.samples[1] - 0.5).abs() < 1e-4);

        // Mono float32 with an odd-sized metadata chunk (word-aligned) before `data`.
        let f32_wav = build_wav(
            3,
            1,
            48_000,
            32,
            &[(b"LIST", b"abc")],
            &0.25_f32.to_le_bytes(),
        );
        let clip = parse_wav(&f32_wav).expect("float32");
        assert_eq!(clip.sample_rate, 48_000);
        assert_eq!(clip.samples, vec![0.25]);

        assert!(parse_wav(b"not a wav").is_err());
        let a_law = build_wav(6, 1, 16_000, 16, &[], &pcm_data); // unsupported format tag
        assert!(parse_wav(&a_law).is_err());
    }
}
