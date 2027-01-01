use std::collections::BTreeMap;

use serde::Serialize;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct DistanceScore {
    pub edits: usize,
    pub reference_len: usize,
    pub rate: f64,
}

impl DistanceScore {
    pub(super) fn new(edits: usize, reference_len: usize) -> Self {
        let rate = if reference_len == 0 {
            if edits == 0 {
                0.0
            } else {
                1.0
            }
        } else {
            edits as f64 / reference_len as f64
        };
        Self {
            edits,
            reference_len,
            rate,
        }
    }
}

pub(super) fn fullwidth_fold(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
            '\u{3000}' => ' ',
            other => other,
        })
        .collect()
}

pub(super) fn levenshtein<T: Eq>(a: &[T], b: &[T]) -> usize {
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr: Vec<usize> = vec![0; b.len() + 1];
    for (i, item_a) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, item_b) in b.iter().enumerate() {
            let cost = usize::from(item_a != item_b);
            curr[j + 1] = (curr[j] + 1).min(prev[j + 1] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

pub(super) fn char_units(text: &str) -> Vec<char> {
    fullwidth_fold(text)
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(super) fn char_cer(reference: &str, hypothesis: &str) -> DistanceScore {
    let r = char_units(reference);
    let h = char_units(hypothesis);
    DistanceScore::new(levenshtein(&r, &h), r.len())
}

pub(super) fn word_units(text: &str) -> Vec<String> {
    let folded = fullwidth_fold(text).to_lowercase();
    folded
        .split(|c: char| !c.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

pub(super) fn word_wer(reference: &str, hypothesis: &str) -> DistanceScore {
    word_wer_with(reference, hypothesis, str::to_owned)
}

pub(super) fn word_wer_with(
    reference: &str,
    hypothesis: &str,
    normalize: fn(&str) -> String,
) -> DistanceScore {
    let words = |text: &str| {
        fullwidth_fold(text)
            .to_lowercase()
            .unicode_words()
            .map(normalize)
            .collect::<Vec<_>>()
    };
    let r = words(reference);
    let h = words(hypothesis);
    DistanceScore::new(levenshtein(&r, &h), r.len())
}

pub(super) fn mixed_token_units(text: &str) -> Vec<String> {
    let mut units = Vec::new();
    let mut ascii_run = String::new();
    for ch in fullwidth_fold(text).chars() {
        if ch.is_ascii_alphanumeric() {
            ascii_run.extend(ch.to_lowercase());
        } else {
            if !ascii_run.is_empty() {
                units.push(std::mem::take(&mut ascii_run));
            }
            if ch.is_alphanumeric() {
                units.push(ch.to_string());
            }
        }
    }
    if !ascii_run.is_empty() {
        units.push(ascii_run);
    }
    units
}

pub(super) fn mixed_cer(reference: &str, hypothesis: &str) -> DistanceScore {
    let r = mixed_token_units(reference);
    let h = mixed_token_units(hypothesis);
    DistanceScore::new(levenshtein(&r, &h), r.len())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct IdentifierRecall {
    pub total: usize,
    pub matched: usize,
    pub rate: f64,
    pub missing: Vec<String>,
}

pub(super) fn identifier_exact_recall(text: &str, expected: &[String]) -> IdentifierRecall {
    let missing: Vec<String> = expected
        .iter()
        .filter(|token| !token.is_empty() && !text.contains(token.as_str()))
        .cloned()
        .collect();
    let total = expected.iter().filter(|t| !t.is_empty()).count();
    let matched = total.saturating_sub(missing.len());
    let rate = if total == 0 {
        1.0
    } else {
        matched as f64 / total as f64
    };
    IdentifierRecall {
        total,
        matched,
        rate,
        missing,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct PreservationReport {
    pub digit_runs_equal: bool,
    pub negations_equal: bool,
    pub digit_runs_before: Vec<String>,
    pub digit_runs_after: Vec<String>,
    pub negations_removed: Vec<String>,
    pub negations_added: Vec<String>,
}

fn ascii_digit_runs(text: &str) -> Vec<String> {
    let mut runs = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            current.push(ch);
        } else if !current.is_empty() {
            runs.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        runs.push(current);
    }
    runs
}

const CJK_NEGATIONS: [&str; 10] = [
    "不要", "不能", "没有", "不是", "不得", "别", "没", "不", "未", "无",
];

fn negation_counts(text: &str) -> BTreeMap<String, usize> {
    let folded = fullwidth_fold(text).to_lowercase().replace('\u{2019}', "'");
    let mut counts = BTreeMap::new();
    for word in folded.split(|c: char| !c.is_alphanumeric() && c != '\'') {
        if matches!(
            word,
            "not"
                | "no"
                | "never"
                | "none"
                | "cannot"
                | "don't"
                | "dont"
                | "won't"
                | "wont"
                | "can't"
                | "cant"
        ) {
            *counts.entry(word.to_string()).or_insert(0) += 1;
        }
    }
    let chars: Vec<char> = folded.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let mut matched_len = 0;
        for term in CJK_NEGATIONS {
            let t: Vec<char> = term.chars().collect();
            if t.len() > matched_len && i + t.len() <= chars.len() && chars[i..i + t.len()] == t[..]
            {
                matched_len = t.len();
            }
        }
        if matched_len > 0 {
            let term: String = chars[i..i + matched_len].iter().collect();
            *counts.entry(term).or_insert(0) += 1;
            i += matched_len;
        } else {
            i += 1;
        }
    }
    counts
}

pub(super) fn compare_meaning_preservation(before: &str, after: &str) -> PreservationReport {
    let digit_runs_before = ascii_digit_runs(before);
    let digit_runs_after = ascii_digit_runs(after);
    let before_neg = negation_counts(before);
    let after_neg = negation_counts(after);
    let mut negations_removed = Vec::new();
    let mut negations_added = Vec::new();
    for (key, &b_count) in &before_neg {
        let a_count = after_neg.get(key).copied().unwrap_or(0);
        for _ in 0..b_count.saturating_sub(a_count) {
            negations_removed.push(key.clone());
        }
    }
    for (key, &a_count) in &after_neg {
        let b_count = before_neg.get(key).copied().unwrap_or(0);
        for _ in 0..a_count.saturating_sub(b_count) {
            negations_added.push(key.clone());
        }
    }
    PreservationReport {
        digit_runs_equal: digit_runs_before == digit_runs_after,
        negations_equal: negations_removed.is_empty() && negations_added.is_empty(),
        digit_runs_before,
        digit_runs_after,
        negations_removed,
        negations_added,
    }
}

fn lcp_char_count(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

fn trim_trailing_punct_for_stability(text: &str) -> String {
    text.trim()
        .trim_end_matches(['，', ',', '、', '。', '.', ' '])
        .to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub(super) struct PartialSequenceStats {
    pub partial_events: usize,
    pub non_empty_events: usize,
    pub transitions: usize,
    pub non_prefix_transitions_raw: usize,
    pub backspace_chars_raw: usize,
    pub non_prefix_transitions_stable: usize,
    pub backspace_chars_stable: usize,
    pub to_empty_count: usize,
    pub backspace_chars_per_100_final_chars: f64,
    pub last_partial_to_final_cer: f64,
}

pub(super) fn analyze_partial_sequence(
    sequence: &[String],
    final_text: &str,
) -> PartialSequenceStats {
    let mut s = PartialSequenceStats {
        partial_events: sequence.len(),
        non_empty_events: sequence.iter().filter(|t| !t.is_empty()).count(),
        transitions: sequence.len().saturating_sub(1),
        non_prefix_transitions_raw: 0,
        backspace_chars_raw: 0,
        non_prefix_transitions_stable: 0,
        backspace_chars_stable: 0,
        to_empty_count: 0,
        backspace_chars_per_100_final_chars: 0.0,
        last_partial_to_final_cer: 0.0,
    };
    for pair in sequence.windows(2) {
        let prev = &pair[0];
        let next = &pair[1];
        if !next.starts_with(prev.as_str()) {
            s.non_prefix_transitions_raw += 1;
        }
        s.backspace_chars_raw += prev.chars().count() - lcp_char_count(prev, next);
        if !prev.is_empty() && next.is_empty() {
            s.to_empty_count += 1;
        }
        let prev_s = trim_trailing_punct_for_stability(prev);
        let next_s = trim_trailing_punct_for_stability(next);
        if !next_s.starts_with(prev_s.as_str()) {
            s.non_prefix_transitions_stable += 1;
        }
        s.backspace_chars_stable += prev_s.chars().count() - lcp_char_count(&prev_s, &next_s);
    }
    let final_len = char_units(final_text).len().max(1);
    let last_partial = sequence
        .iter()
        .rev()
        .find(|t| !t.is_empty())
        .map(String::as_str)
        .unwrap_or("");
    s.backspace_chars_per_100_final_chars = s.backspace_chars_raw as f64 * 100.0 / final_len as f64;
    s.last_partial_to_final_cer = char_cer(last_partial, final_text).rate;
    s
}

pub(super) fn percentile_f64(values: &[u64], q: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted: Vec<f64> = values.iter().map(|&v| v as f64).collect();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let pos = (sorted.len() - 1) as f64 * q.clamp(0.0, 1.0);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        return Some(sorted[lo]);
    }
    Some(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64))
}

pub(super) fn mean_f64(values: &[u64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    Some(values.iter().map(|&v| v as f64).sum::<f64>() / values.len() as f64)
}

pub(super) fn language_preserved(reference: &str, candidate: &str) -> bool {
    let is_cjk = |&c: &char| ('\u{4E00}'..='\u{9FFF}').contains(&c);
    char_units(reference).iter().any(is_cjk) == char_units(candidate).iter().any(is_cjk)
}

#[derive(Debug, Default, Clone, Serialize)]
pub(super) struct EngineCallStats {
    pub partial_attempts: usize,
    pub partial_busy_skips: usize,
    pub partial_completed: usize,
    pub partial_errors: usize,
    pub partial_decode_ms_sum: u64,
    pub partial_decode_ms_max: u64,
    pub last_partial_decoded_samples: usize,
    pub final_calls: usize,
    pub final_decode_ms_sum: u64,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct CadenceSummary {
    pub partial_audio_lag_p50_ms: Option<f64>,
    pub partial_audio_lag_p95_ms: Option<f64>,
    pub max_partial_audio_lag_ms: Option<f64>,
    pub mean_partial_audio_lag_ms: Option<f64>,
    pub inter_partial_interval_p50_ms: Option<f64>,
    pub inter_partial_interval_p95_ms: Option<f64>,
    pub max_inter_partial_interval_ms: Option<f64>,
}
