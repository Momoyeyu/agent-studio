//! Deterministic faithful-polish ideal builder (#36): bounded leading filler/opener removal
//! and punctuation/spacing/initial-prose-case tidy only; numeric representation and words stay
//! unchanged (never converts spoken numerals to digits, never adds terminal punctuation).

use super::digit_relation::digit_runs;

const CJK_FILLER_CHARS: [char; 3] = ['嗯', '呃', '额'];
const ASCII_FILLER_WORDS: [&str; 8] = ["um", "umm", "uh", "uhh", "erm", "er", "hmm", "hmmm"];
const LEADING_OPENERS: [&str; 2] = ["我想说一下", "我想说"];
const LEADING_ORPHAN_PUNCT: [char; 8] = ['。', '，', '、', '；', '：', '.', ',', ';'];
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::opt_in_baseline) struct FaithfulTarget {
    pub(in crate::opt_in_baseline) text: String,
    pub(in crate::opt_in_baseline) applied: Vec<&'static str>,
}

fn is_han(ch: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&ch)
}

fn is_ascii_clause_punct(ch: char) -> bool {
    matches!(ch, ',' | '.' | ';' | ':' | '!' | '?')
}

fn is_cjk_clause_punct(ch: char) -> bool {
    matches!(ch, '。' | '，' | '、' | '；' | '：' | '！' | '？')
}

fn is_boundary_after_lead(ch: Option<char>) -> bool {
    match ch {
        None => true,
        Some(c) => {
            c.is_whitespace()
                || is_cjk_clause_punct(c)
                || is_ascii_clause_punct(c)
                || matches!(c, '，' | '、')
        }
    }
}

fn strip_leading_fillers(input: &str) -> (String, bool) {
    let mut rest = input.trim_start();
    let mut changed = false;
    for _ in 0..4 {
        if rest.is_empty() {
            break;
        }
        let first = rest.chars().next();
        let cjk_len = first
            .filter(|c| CJK_FILLER_CHARS.contains(c))
            .map(char::len_utf8);
        let ascii_len = if first.is_some_and(|c| c.is_ascii_alphabetic()) {
            let word: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphabetic())
                .collect();
            ASCII_FILLER_WORDS
                .contains(&word.to_ascii_lowercase().as_str())
                .then_some(word.len())
        } else {
            None
        };
        let Some(len) = cjk_len.or(ascii_len) else {
            break;
        };
        rest = rest[len..]
            .trim_start_matches(|c: char| {
                c.is_whitespace() || is_cjk_clause_punct(c) || matches!(c, ',' | '，' | '、')
            })
            .trim_start();
        changed = true;
    }
    (rest.to_string(), changed)
}

fn strip_leading_openers(input: &str) -> (String, bool) {
    let mut text = input.to_string();
    let mut changed = false;
    for opener in LEADING_OPENERS {
        if let Some(tail) = text.strip_prefix(opener) {
            let tail_trimmed = tail.trim_start();
            if is_boundary_after_lead(tail_trimmed.chars().next())
                && tail_trimmed
                    .trim_start_matches(|c: char| {
                        c.is_whitespace() || is_cjk_clause_punct(c) || matches!(c, ',' | ':')
                    })
                    .chars()
                    .any(|c| c.is_alphanumeric())
            {
                text = tail_trimmed
                    .trim_start_matches(|c: char| {
                        c.is_whitespace() || is_cjk_clause_punct(c) || matches!(c, ',' | ':')
                    })
                    .to_string();
                changed = true;
                break;
            }
        }
    }
    (text, changed)
}

fn strip_leading_orphan_punct(input: &str) -> (String, bool) {
    let mut rest = input.trim_start();
    let mut changed = false;
    while let Some(first) = rest.chars().next() {
        if !LEADING_ORPHAN_PUNCT.contains(&first) {
            break;
        }
        let after = rest[first.len_utf8()..].trim_start();
        if !after.chars().next().is_some_and(|c| c.is_alphanumeric()) {
            break;
        }
        rest = after;
        changed = true;
    }
    (rest.to_string(), changed)
}

fn collapse_adjacent_punct(input: &str) -> (String, bool) {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut changed = false;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if matches!(ch, '。' | '，') {
            let mut j = i;
            let mut has_period = false;
            while j < chars.len() && matches!(chars[j], '。' | '，') {
                has_period |= chars[j] == '。';
                j += 1;
            }
            if j - i > 1 || (has_period && ch == '，') {
                changed = true;
            }
            out.push(if has_period { '。' } else { '，' });
            i = j;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    (out, changed)
}

fn normalize_spacing(input: &str) -> (String, bool) {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if matches!(ch, ' ' | '\t') {
            let mut j = i;
            while j < chars.len() && matches!(chars[j], ' ' | '\t') {
                j += 1;
            }
            let prev = out.chars().next_back();
            let next = chars.get(j).copied();
            let emit = match (prev, next) {
                (None, _) | (_, None) => false,
                (_, Some(n)) if is_cjk_clause_punct(n) || is_ascii_clause_punct(n) => false,
                (Some(p), Some(n)) if is_cjk_clause_punct(p) => n.is_ascii_alphanumeric(),
                (Some(p), Some(n)) if is_han(p) && is_han(n) => false,
                (Some(p), Some(n))
                    if (is_han(p) && n.is_ascii_alphanumeric())
                        || (p.is_ascii_alphanumeric() && is_han(n)) =>
                {
                    true
                }
                _ => true,
            };
            if emit {
                out.push(' ');
            }
            i = j;
            continue;
        }
        if let Some(prev) = out.chars().next_back() {
            if ((is_han(prev) && ch.is_ascii_alphanumeric())
                || (prev.is_ascii_alphanumeric() && is_han(ch)))
                && !is_cjk_clause_punct(ch)
            {
                out.push(' ');
            }
        }
        out.push(ch);
        i += 1;
    }
    let trimmed = out.trim().to_string();
    let changed = trimmed != input;
    (trimmed, changed)
}

fn capitalize_initial_plain_word(input: &str) -> (String, bool) {
    let Some(first) = input.chars().next() else {
        return (input.to_string(), false);
    };
    if !first.is_ascii_lowercase() {
        return (input.to_string(), false);
    }
    let token: String = input
        .chars()
        .take_while(|c| !c.is_whitespace() && !is_cjk_clause_punct(*c) && !is_han(*c))
        .collect();
    if token.chars().count() < 2 || !token.chars().all(|c| c.is_ascii_alphabetic()) {
        return (input.to_string(), false);
    }
    let mut out = String::with_capacity(input.len());
    out.push(first.to_ascii_uppercase());
    out.push_str(&input[1..]);
    (out, true)
}

/// Minimal deterministic faithful tidy for ideal-polish targets (issue #36): keeps raw numeric
/// form (incl. spoken numerals), never edits digits/identifiers/words beyond bounded leading
/// filler/opener removal and punctuation/spacing/initial-prose-case tidy, and never adds terminal
/// punctuation (sentence type stays untouched).
pub(in crate::opt_in_baseline) fn faithful_ideal_from_raw(raw: &str) -> FaithfulTarget {
    let mut applied = Vec::new();
    let mut text = raw.trim().to_string();
    if text.len() != raw.len() {
        applied.push("trim");
    }
    let (next, changed) = strip_leading_fillers(&text);
    if changed {
        applied.push("drop_leading_fillers");
    }
    text = next;
    let (next, changed) = strip_leading_openers(&text);
    if changed {
        applied.push("drop_leading_opener");
    }
    text = next;
    let (next, changed) = strip_leading_orphan_punct(&text);
    if changed {
        applied.push("drop_leading_orphan_punct");
    }
    text = next;
    let (next, c1) = collapse_adjacent_punct(&text);
    let (next, sp1) = normalize_spacing(&next);
    let (next, c2) = collapse_adjacent_punct(&next);
    let (next, sp2) = normalize_spacing(&next);
    if sp1 || sp2 {
        applied.push("tidy_spacing");
    }
    if c1 || c2 {
        applied.push("collapse_adjacent_punct");
    }
    text = next;
    let (next, changed) = capitalize_initial_plain_word(&text);
    if changed {
        applied.push("capitalize_initial_prose");
    }
    FaithfulTarget {
        text: next,
        applied,
    }
}

/// Builder invariants: numeric representation stays untouched (ordered digit runs unchanged),
/// and no alphanumeric characters are invented, reordered, or translated (only bounded leading
/// filler/opener deletion is permitted; prose-case tidy is checked case-folded).
pub(in crate::opt_in_baseline) fn assert_faithful_builder_invariants(
    raw: &str,
    target: &FaithfulTarget,
) {
    assert_eq!(
        digit_runs(&target.text),
        digit_runs(raw),
        "faithful ideal builder must not change digit runs"
    );
    if target.applied.iter().all(|a| *a == "trim") {
        assert_eq!(target.text, raw.trim());
    }
    let is_ordered_subseq = |needle: &str, hay: &str| {
        let mut it = hay.chars();
        needle.chars().all(|c| it.any(|h| h == c))
    };
    let han = |s: &str| s.chars().filter(|c| is_han(*c)).collect::<String>();
    let ascii_letters = |s: &str| {
        s.chars()
            .filter(char::is_ascii_alphabetic)
            .map(|c| c.to_ascii_lowercase())
            .collect::<String>()
    };
    assert!(
        is_ordered_subseq(&han(&target.text), &han(raw)),
        "builder reordered or invented Han characters"
    );
    assert!(
        is_ordered_subseq(&ascii_letters(&target.text), &ascii_letters(raw)),
        "builder reordered or invented ASCII letters"
    );
}
