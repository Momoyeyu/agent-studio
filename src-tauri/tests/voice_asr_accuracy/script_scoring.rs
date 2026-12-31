// Upstream-script scoring (provenance: block above `ZH_SCRIPT` in main.rs). Symmetric digit/number
// normalization for scoring plus a narrow matcher tolerating (and counting) only gold<->code swaps.
use super::metrics::{char_cer, fullwidth_fold, levenshtein, mixed_cer, word_wer, DistanceScore};

pub(super) const DISPUTED_SCRIPT_WORD: &str = "gold";
pub(super) const DISPUTED_BASELINE_WORD: &str = "code";

const EN_NUMBER_WORDS: &[(&str, &str)] = &[
    ("zero", "0"),
    ("one", "1"),
    ("two", "2"),
    ("three", "3"),
    ("four", "4"),
    ("five", "5"),
    ("six", "6"),
    ("seven", "7"),
    ("eight", "8"),
    ("nine", "9"),
    ("ten", "10"),
    ("fifty", "50"),
];

// Single-character CJK digits (incl. 两) only; multi-digit compounds (十, 十五, 五十) are left literal.
fn zh_digit(ch: char) -> Option<char> {
    const PAIRS: &[(char, char)] = &[
        ('〇', '0'),
        ('零', '0'),
        ('一', '1'),
        ('二', '2'),
        ('两', '2'),
        ('三', '3'),
        ('四', '4'),
        ('五', '5'),
        ('六', '6'),
        ('七', '7'),
        ('八', '8'),
        ('九', '9'),
    ];
    PAIRS.iter().find(|(c, _)| *c == ch).map(|(_, d)| *d)
}

fn map_ascii_word(word: &str) -> String {
    EN_NUMBER_WORDS
        .iter()
        .find(|(w, _)| *w == word)
        .map_or_else(|| word.to_string(), |(_, digits)| (*digits).to_string())
}

/// Token stream for alignment/strict matching: ASCII alphanumeric runs as one number-mapped token,
/// every other alphanumeric char (e.g. CJK, number-mapped) as its own token; punctuation dropped.
pub(super) fn canonical_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_run = String::new();
    for ch in fullwidth_fold(text).chars().flat_map(char::to_lowercase) {
        if !ch.is_alphanumeric() {
            if !ascii_run.is_empty() {
                tokens.push(map_ascii_word(&std::mem::take(&mut ascii_run)));
            }
            continue;
        }
        if ch.is_ascii() {
            ascii_run.push(ch);
        } else {
            if !ascii_run.is_empty() {
                tokens.push(map_ascii_word(&std::mem::take(&mut ascii_run)));
            }
            tokens.push(zh_digit(ch).unwrap_or(ch).to_string());
        }
    }
    if !ascii_run.is_empty() {
        tokens.push(map_ascii_word(&ascii_run));
    }
    tokens
}

/// Compact, digit-normalized key (word-units grouped like `normalize_for_compare`, punctuation dropped).
pub(super) fn canonical_compact(text: &str) -> String {
    canonical_word_units(text).concat()
}

fn canonical_word_units(text: &str) -> Vec<String> {
    let mut units = Vec::new();
    let mut run = String::new();
    let mut all_ascii = true;
    let flush = |run: &mut String, all_ascii: &mut bool, units: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        if *all_ascii {
            units.push(map_ascii_word(run));
        } else {
            units.push(run.chars().map(|c| zh_digit(c).unwrap_or(c)).collect());
        }
        run.clear();
        *all_ascii = true;
    };
    for ch in fullwidth_fold(text).chars().flat_map(char::to_lowercase) {
        if ch.is_alphanumeric() {
            all_ascii &= ch.is_ascii();
            run.push(ch);
        } else {
            flush(&mut run, &mut all_ascii, &mut units);
        }
    }
    flush(&mut run, &mut all_ascii, &mut units);
    units
}

fn canonical_chars(text: &str) -> Vec<String> {
    canonical_word_units(text)
        .into_iter()
        .flat_map(|u| u.chars().map(|c| c.to_string()).collect::<Vec<_>>())
        .collect()
}

#[derive(Debug, Clone)]
pub(super) struct ScriptScore {
    pub raw_char_cer: f64,
    pub raw_word_wer: f64,
    pub raw_mixed_cer: f64,
    pub norm_char_cer: f64,
    pub norm_word_wer: f64,
    pub norm_token_cer: f64,
}

pub(super) fn score_against_script(script: &str, hyp: &str) -> ScriptScore {
    let ref_chars = canonical_chars(script);
    let ref_words = canonical_word_units(script);
    let ref_tokens = canonical_tokens(script);
    let edits = |a: &[String], b: &[String]| DistanceScore::new(levenshtein(a, b), a.len()).rate;
    ScriptScore {
        raw_char_cer: char_cer(script, hyp).rate,
        raw_word_wer: word_wer(script, hyp).rate,
        raw_mixed_cer: mixed_cer(script, hyp).rate,
        norm_char_cer: edits(&ref_chars, &canonical_chars(hyp)),
        norm_word_wer: edits(&ref_words, &canonical_word_units(hyp)),
        norm_token_cer: edits(&ref_tokens, &canonical_tokens(hyp)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Op {
    Match,
    Sub,
    Del,
    Ins,
}

fn align(reference: &[String], hyp: &[String]) -> Vec<Op> {
    let (n, m) = (reference.len(), hyp.len());
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for (i, row) in dp.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in dp[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=n {
        for j in 1..=m {
            let cost = usize::from(reference[i - 1] != hyp[j - 1]);
            dp[i][j] = (dp[i - 1][j] + 1)
                .min(dp[i][j - 1] + 1)
                .min(dp[i - 1][j - 1] + cost);
        }
    }
    let (mut i, mut j, mut ops) = (n, m, Vec::with_capacity(n.max(m)));
    while i > 0 || j > 0 {
        if i > 0 && j > 0 {
            let cost = usize::from(reference[i - 1] != hyp[j - 1]);
            if dp[i][j] == dp[i - 1][j - 1] + cost {
                ops.push(if cost == 0 { Op::Match } else { Op::Sub });
                i -= 1;
                j -= 1;
                continue;
            }
        }
        if i > 0 && dp[i][j] == dp[i - 1][j] + 1 {
            ops.push(Op::Del);
            i -= 1;
        } else {
            ops.push(Op::Ins);
            j -= 1;
        }
    }
    ops.reverse();
    ops
}

fn is_disputed_pair(script_tok: &str, hyp_tok: &str) -> bool {
    (script_tok == DISPUTED_SCRIPT_WORD && hyp_tok == DISPUTED_BASELINE_WORD)
        || (script_tok == DISPUTED_BASELINE_WORD && hyp_tok == DISPUTED_SCRIPT_WORD)
}

#[derive(Debug, Clone)]
pub(super) struct ScriptMatch {
    pub normalized_exact: bool,
    pub disputed_substitutions: usize,
    pub disputed_pairs: Vec<(String, String)>,
    pub mismatch_count: usize,
    pub mismatches: Vec<String>,
}

impl ScriptMatch {
    /// True only when digit-normalized tokens match verbatim (no disputed-word reliance).
    pub fn exact_without_disputed(&self) -> bool {
        self.normalized_exact
    }

    pub fn accepted(&self, max_disputed: usize) -> bool {
        self.mismatch_count == 0 && self.disputed_substitutions <= max_disputed
    }
}

pub(super) fn match_script_with_disputed(script: &str, hyp: &str) -> ScriptMatch {
    let reference = canonical_tokens(script);
    let actual = canonical_tokens(hyp);
    let ops = align(&reference, &actual);
    let (mut ri, mut hi) = (0usize, 0usize);
    let mut pairs = Vec::new();
    let mut mismatches = Vec::new();
    let mut mismatch_count = 0usize;
    for op in ops {
        match op {
            Op::Match => {
                ri += 1;
                hi += 1;
            }
            Op::Sub => {
                let (a, b) = (&reference[ri], &actual[hi]);
                if is_disputed_pair(a, b) {
                    pairs.push((a.clone(), b.clone()));
                } else {
                    mismatch_count += 1;
                    if mismatches.len() < 8 {
                        mismatches.push(format!("tok#{ri} {a}->{b}"));
                    }
                }
                ri += 1;
                hi += 1;
            }
            Op::Del => {
                mismatch_count += 1;
                if mismatches.len() < 8 {
                    mismatches.push(format!("drop tok#{ri} {:?}", reference[ri]));
                }
                ri += 1;
            }
            Op::Ins => {
                mismatch_count += 1;
                if mismatches.len() < 8 {
                    mismatches.push(format!("extra {:?}@hyp#{hi}", actual[hi]));
                }
                hi += 1;
            }
        }
    }
    ScriptMatch {
        normalized_exact: mismatch_count == 0 && pairs.is_empty(),
        disputed_substitutions: pairs.len(),
        disputed_pairs: pairs,
        mismatch_count,
        mismatches,
    }
}

/// Strict reference-script gate: digit-normalized match, tolerating (and surfacing) at most
/// `max_disputed` `gold`<->`code` substitutions; every other edit or excess substitution panics.
pub(super) fn assert_script_match_except_disputed(
    label: &str,
    script: &str,
    hyp: &str,
    max_disputed: usize,
) -> (ScriptScore, ScriptMatch) {
    let score = score_against_script(script, hyp);
    let m = match_script_with_disputed(script, hyp);
    let raw_exact = super::normalize_for_compare(script) == super::normalize_for_compare(hyp);
    println!(
        "  [{label}] raw_cer/wer/mixed={:.4}/{:.4}/{:.4} norm_cer/wer/tok={:.4}/{:.4}/{:.4} norm_exact_no_disputed={} raw_norm_exact={raw_exact} disputed={} {:?}",
        score.raw_char_cer, score.raw_word_wer, score.raw_mixed_cer,
        score.norm_char_cer, score.norm_word_wer, score.norm_token_cer,
        m.exact_without_disputed(), m.disputed_substitutions, m.disputed_pairs
    );
    let mismatches = m.mismatch_count;
    let disputed = m.disputed_substitutions;
    assert!(
        m.accepted(max_disputed),
        "{label}: script mismatch (mismatches={mismatches}, disputed={disputed} (cap {max_disputed}); disputed_pairs={:?}; first_mismatches={:?})\n  script: {script}\n  actual: {hyp}",
        m.disputed_pairs, m.mismatches
    );
    (score, m)
}

/// Start offsets of non-overlapping matches of `core` within `tokens`.
pub(super) fn find_core_ends(tokens: &[String], core: &[String]) -> Vec<usize> {
    if core.is_empty() || tokens.len() < core.len() {
        return Vec::new();
    }
    let (mut ends, mut i) = (Vec::new(), 0);
    while i + core.len() <= tokens.len() {
        if &tokens[i..i + core.len()] == core {
            ends.push(i + core.len());
            i += core.len();
        } else {
            i += 1;
        }
    }
    ends
}

pub(super) fn is_disputed_word_token(tok: &str) -> bool {
    tok == DISPUTED_SCRIPT_WORD || tok == DISPUTED_BASELINE_WORD
}
