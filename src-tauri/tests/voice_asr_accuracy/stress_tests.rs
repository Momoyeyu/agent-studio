use agent_studio_lib::voice::capture::{measure_speech_activity, rms_dbfs};

use super::stress_gate::{
    click_gate_sweep, latch_curve_gate_points, speech_onset_sample, swell_gate_points,
};
use super::synth::{
    click_train_with_floor, concat_segments, mix_at_snr, pink_noise, scale_to_dbfs,
};

#[test]
fn click_generator_places_exact_loud_frames_and_matches_p95_knee() {
    let pcm = click_train_with_floor(3, &[0, 5, 10], -20.0, -50.0);
    for idx in [0_usize, 5, 10] {
        let db = rms_dbfs(&pcm[idx * 1_600..(idx + 1) * 1_600]);
        assert!(
            (db - -20.0).abs() < 0.01,
            "frame {idx} rms {db} should be -20"
        );
    }
    assert!((rms_dbfs(&pcm[1_600..3_200]) - -50.0).abs() < 1.0);

    // At 3 s (N=30) exact p95 math: 1 loud frame fails, 2 loud frames pass.
    let k1 = click_train_with_floor(3, &[0], -20.0, -50.0);
    let k2 = click_train_with_floor(3, &[0, 1], -20.0, -50.0);
    assert!(!measure_speech_activity(&k1).is_speech);
    assert!(measure_speech_activity(&k2).is_speech);

    // At 1 s (N=10) 1 loud frame suffices.
    let k1_at_1s = click_train_with_floor(1, &[0], -20.0, -50.0);
    assert!(measure_speech_activity(&k1_at_1s).is_speech);
}

#[test]
fn two_frame_burst_latch_releases_at_exact_32_frame_boundary() {
    let base = click_train_with_floor(4, &[0, 1], -20.0, -50.0);
    // Verified p95 index math: N=30 and N=31 have min_loud=2; N=32 needs 3 loud frames.
    for n in [30_usize, 31] {
        assert!(
            measure_speech_activity(&base[..n * 1_600]).is_speech,
            "should latch at {n}"
        );
    }
    for n in [32_usize, 33, 40] {
        assert!(
            !measure_speech_activity(&base[..n * 1_600]).is_speech,
            "should release at {n}"
        );
    }
    assert_eq!(latch_curve_gate_points().len(), 56);
    assert_eq!(click_gate_sweep().len(), 18);
}

#[test]
fn snr_mix_sets_exact_noise_level_and_swell_gate_sweep_is_deterministic() {
    let speech = vec![0.1_f32; 32_000];
    let noise = pink_noise(10_000, -50.0);
    let mixed = mix_at_snr(&speech, &noise, 10.0);
    assert_eq!(mixed.len(), speech.len());
    let noise_recovered: Vec<f32> = mixed
        .iter()
        .zip(speech.iter())
        .map(|(m, s)| m - s)
        .collect();
    let speech_db = rms_dbfs(&speech);
    let noise_db = rms_dbfs(&noise_recovered);
    assert!(
        ((speech_db - noise_db) - 10.0).abs() < 0.05,
        "snr error: {} vs 10",
        speech_db - noise_db
    );

    let mut scaled = vec![0.5_f32; 16_000];
    scale_to_dbfs(&mut scaled, -25.0);
    assert!((rms_dbfs(&scaled) - -25.0).abs() < 1e-4);

    let parts = concat_segments(&[&[1.0, 2.0], &[3.0], &[]]);
    assert_eq!(parts, vec![1.0, 2.0, 3.0]);
    assert_eq!(swell_gate_points().len(), 8);
    assert_eq!(swell_gate_points(), swell_gate_points());
    assert_eq!(speech_onset_sample(&base_silence_then_loud()), 3_200);
}

fn base_silence_then_loud() -> Vec<f32> {
    let mut out = vec![0.0_f32; 3_200];
    out.extend(vec![0.2_f32; 16_000]);
    out
}
