// Deterministic synthetic signals for the headless ASR gate harness (no audio devices).

use agent_studio_lib::voice::capture::rms_dbfs;
use agent_studio_lib::voice::types::DEFAULT_SAMPLE_RATE;

// Rescales `samples` in place so whole-buffer RMS sits exactly at `target_dbfs`.
fn scale_to_dbfs(samples: &mut [f32], target_dbfs: f32) {
    let current = rms_dbfs(samples);
    if current <= -179.0 {
        return;
    }
    let gain = 10.0_f32.powf((target_dbfs - current) / 20.0);
    for sample in samples.iter_mut() {
        *sample *= gain;
    }
}

pub(super) fn attenuate(samples: &[f32], db: f32) -> Vec<f32> {
    let gain = 10.0_f32.powf(-db / 20.0);
    samples.iter().map(|s| s * gain).collect()
}

fn uniform_noise(len: usize, seed: u32) -> Vec<f32> {
    let mut state = seed;
    (0..len)
        .map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 8) as f32 / 16_777_216.0 * 2.0 - 1.0
        })
        .collect()
}

pub(super) fn white_noise(len: usize, dbfs: f32) -> Vec<f32> {
    let mut out = uniform_noise(len, 0x2545_F491);
    scale_to_dbfs(&mut out, dbfs);
    out
}

// Paul Kellet's economy 1/f ("pink") filter: models room/fan broadband noise better than white.
pub(super) fn pink_noise(len: usize, dbfs: f32) -> Vec<f32> {
    let (mut b0, mut b1, mut b2) = (0.0_f32, 0.0_f32, 0.0_f32);
    let mut out: Vec<f32> = uniform_noise(len, 0x9E37_79B9)
        .into_iter()
        .map(|white| {
            b0 = 0.99765 * b0 + white * 0.0990460;
            b1 = 0.96300 * b1 + white * 0.2965164;
            b2 = 0.57000 * b2 + white * 1.0526913;
            b0 + b1 + b2 + white * 0.1848
        })
        .collect();
    scale_to_dbfs(&mut out, dbfs);
    out
}

// Steady 60 Hz mains hum + harmonics: flat envelope, yet SenseVoice decodes it into words.
pub(super) fn mains_hum(len: usize, dbfs: f32) -> Vec<f32> {
    let rate = DEFAULT_SAMPLE_RATE as f32;
    let harmonics = [
        (60.0_f32, 1.0_f32),
        (120.0, 0.5),
        (180.0, 0.25),
        (240.0, 0.125),
    ];
    let mut out: Vec<f32> = (0..len)
        .map(|i| {
            let t = i as f32 / rate;
            harmonics
                .iter()
                .map(|(hz, weight)| weight * (2.0 * std::f32::consts::PI * hz * t).sin())
                .sum()
        })
        .collect();
    scale_to_dbfs(&mut out, dbfs);
    out
}

// Slow HVAC-like swell: pink noise under a +/-`swing_db` sinusoidal envelope across the buffer.
// Over 14 s its p95-p50 spread reaches ~4.1 dB, so it clears the speech gate and exercises the
// punctuation-only transcript filter against the real model (SenseVoice decodes it to ".").
pub(super) fn swelling_pink_noise(len: usize, dbfs: f32, swing_db: f32) -> Vec<f32> {
    pink_noise(len, dbfs)
        .into_iter()
        .enumerate()
        .map(|(i, sample)| {
            let phase = 2.0 * std::f32::consts::PI * i as f32 / len as f32;
            sample * 10.0_f32.powf(swing_db * phase.sin() / 20.0)
        })
        .collect()
}

// Room-tone buffers over both QA repro durations (3 s and 14 s) at -50..-30 dBFS.
pub(super) fn room_noise_cases() -> Vec<(String, Vec<f32>)> {
    let mut cases = Vec::new();
    for seconds in [3_usize, 14] {
        let len = seconds * DEFAULT_SAMPLE_RATE as usize;
        cases.push((format!("silence {seconds}s"), vec![0.0_f32; len]));
        for dbfs in [-50.0_f32, -45.0, -40.0, -35.0, -30.0] {
            for (kind, samples) in [
                ("white", white_noise(len, dbfs)),
                ("pink", pink_noise(len, dbfs)),
                ("hum", mains_hum(len, dbfs)),
            ] {
                cases.push((format!("{kind} {dbfs:.0}dBFS {seconds}s"), samples));
            }
        }
    }
    cases
}
