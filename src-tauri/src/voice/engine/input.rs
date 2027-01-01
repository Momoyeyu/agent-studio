use std::borrow::Cow;

use crate::voice::DEFAULT_SAMPLE_RATE;

const MAX_ZERO_PADDING: usize = DEFAULT_SAMPLE_RATE as usize / 2;
const MIN_PEAK: f32 = 0.1;
const MAX_GAIN: f32 = 4.0;

pub(super) fn decoder_input(samples: &[f32]) -> Option<Cow<'_, [f32]>> {
    let leading = samples.iter().position(|&sample| sample != 0.0)?;
    let trailing = samples
        .iter()
        .rev()
        .take_while(|&&sample| sample == 0.0)
        .count();
    let start = leading.saturating_sub(MAX_ZERO_PADDING);
    let end = samples.len() - trailing.saturating_sub(MAX_ZERO_PADDING);
    let audio = &samples[start..end];
    let mut peak = 0.0_f32;
    for sample in audio {
        peak = peak.max(sample.abs());
        if peak >= MIN_PEAK {
            return Some(Cow::Borrowed(audio));
        }
    }
    let gain = (MIN_PEAK / peak).min(MAX_GAIN);
    Some(Cow::Owned(audio.iter().map(|s| s * gain).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_all_zero_pieces_and_bounds_only_exact_digital_silence_at_the_edges() {
        assert!(decoder_input(&[]).is_none());
        assert!(decoder_input(&[0.0, -0.0]).is_none());
        let mut speech = vec![0.0; 2 * MAX_ZERO_PADDING];
        speech[0] = 0.000001;
        speech[1] = 0.25;
        *speech.last_mut().unwrap() = -0.000001;
        let mut samples = vec![0.0; 3 * MAX_ZERO_PADDING];
        samples.extend_from_slice(&speech);
        samples.extend_from_slice(&vec![0.0; 2 * MAX_ZERO_PADDING]);
        let input = decoder_input(&samples).unwrap();
        assert!(matches!(input, Cow::Borrowed(_)));
        assert_eq!(input.len(), speech.len() + 2 * MAX_ZERO_PADDING);
        assert_eq!(&input[MAX_ZERO_PADDING..][..speech.len()], speech);
    }

    #[test]
    fn protects_quiet_peaks_without_clipping_or_changing_the_capture_buffer() {
        let samples = [0.0, -0.05, 0.025, 0.0];
        assert_eq!(&*decoder_input(&samples).unwrap(), &[0.0, -0.1, 0.05, 0.0]);
        assert_eq!(samples[1], -0.05);
        assert_eq!(&*decoder_input(&[0.001]).unwrap(), &[0.004]);
        assert!(matches!(
            decoder_input(&[0.0, -1.0]),
            Some(Cow::Borrowed(_))
        ));
    }
}
