use agent_studio_lib::voice::capture::{measure_speech_activity, rms_dbfs, MIN_SPEECH_FRAME_DBFS};
use serde::Serialize;

use super::synth::{
    attenuate, click_train_with_floor, melodic_sweep, mix_at_snr, pink_noise, swelling_pink_noise,
};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct GatePoint {
    pub label: String,
    pub frame_count: usize,
    pub loud_frames: usize,
    pub p50_dbfs: f32,
    pub p95_dbfs: f32,
    pub dynamic_db: f32,
    pub is_speech: bool,
}

fn gate_point(label: String, samples: &[f32], loud_frames: usize) -> GatePoint {
    let s = measure_speech_activity(samples);
    GatePoint {
        label,
        frame_count: samples.len().div_ceil(1_600),
        loud_frames,
        p50_dbfs: s.frame_p50_dbfs,
        p95_dbfs: s.frame_p95_dbfs,
        dynamic_db: s.dynamic_db(),
        is_speech: s.is_speech,
    }
}

pub(super) fn click_gate_sweep() -> Vec<GatePoint> {
    let mut out = Vec::new();
    for seconds in [1_usize, 3, 6] {
        for k in 1..=6_usize {
            let idx: Vec<usize> = (0..k).collect();
            let pcm = click_train_with_floor(seconds, &idx, -20.0, -50.0);
            out.push(gate_point(
                format!("click {k} contiguous frames in {seconds}s at -20dB on -50dB floor"),
                &pcm,
                k,
            ));
        }
    }
    out
}

pub(super) fn latch_curve_gate_points() -> Vec<GatePoint> {
    // Two loud 100 ms frames in first 200 ms, then pink noise floor at -50 dBFS up to each N.
    let base = click_train_with_floor(7, &[0, 1], -20.0, -50.0);
    let mut out = Vec::new();
    for n in (5..=60_usize).step_by(1) {
        let slice = &base[..n * 1_600];
        out.push(gate_point(
            format!("2-frame burst held over {n} frames"),
            slice,
            2,
        ));
    }
    out
}

pub(super) fn snr_gate_sweep(zh: &[f32]) -> Vec<GatePoint> {
    let mut out = Vec::new();
    for att in [0.0_f32, -20.0, -25.0] {
        let speech = attenuate(zh, -att);
        for snr in [0.0_f32, 5.0, 10.0, 15.0, 20.0, 30.0] {
            let noise = pink_noise(zh.len().max(1), -40.0);
            let mixed = mix_at_snr(&speech, &noise, snr);
            out.push(gate_point(
                format!("zh att={att}dB pink SNR={snr}dB"),
                &mixed,
                0,
            ));
        }
    }
    out
}

pub(super) fn swell_gate_points() -> Vec<GatePoint> {
    let mut out = Vec::new();
    for seconds in [3_usize, 14, 30] {
        for swing in [4.0_f32, 6.0] {
            let pcm = swelling_pink_noise(seconds * 16_000, -35.0, swing);
            out.push(gate_point(
                format!("pink swell {seconds}s -35dB +/-{swing}dB"),
                &pcm,
                0,
            ));
        }
    }
    for level in [-38.0_f32, -35.0] {
        let pcm = melodic_sweep(6, level);
        out.push(gate_point(
            format!("melodic sweep 6s at {level}dB"),
            &pcm,
            0,
        ));
    }
    out
}

pub(super) fn speech_onset_sample(samples: &[f32]) -> usize {
    for (idx, frame) in samples.chunks(1_600).enumerate() {
        if rms_dbfs(frame) >= MIN_SPEECH_FRAME_DBFS {
            return idx * 1_600;
        }
    }
    0
}

pub(super) fn overlay_at(background: &[f32], insert: &[f32], start_sample: usize) -> Vec<f32> {
    let mut out = background.to_vec();
    for (i, s) in insert.iter().enumerate() {
        if start_sample + i < out.len() {
            out[start_sample + i] += s;
        }
    }
    out
}
