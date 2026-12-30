// Conservative, meaning-preserving cleanup for raw ASR output, shared by live partials and the
// final transcript. Every pass is a hand-written linear scan with fail-open invariants: cleanup
// never empties a deliberate utterance and never alters the sequence of digit runs.

use super::drop_punctuation_only;

const CJK_FILLERS: [char; 4] = ['嗯', '呃', '额', '唔'];
const ASCII_FILLERS: [&str; 7] = ["umm", "um", "uhh", "uh", "erm", "hmmm", "hmm"];
const FILLER_BOUNDARY: [char; 12] = [
    ',', '，', '、', '。', '！', '？', '!', '?', '；', ';', '：', ':',
];
const MIN_LOOP_REPEATS: usize = 5;
const MAX_LOOP_TOKEN_CHARS: usize = 16;
// Closed whitelist of high-frequency two-character function words prone to onset stuttering
// (`X` + `XY` -> `XY`, e.g. `一一直` -> `一直`). Words whose first character commonly ends a
// preceding word (`一下` in `统一一下`, `问题` in `访问问题`, `现在` in `发现现在`) stay excluded
// so normal text is never rewritten.
const CJK_ONSET_STUTTER_WORDS: [(char, char); 30] = [
    ('一', '直'),
    ('就', '是'),
    ('我', '们'),
    ('他', '们'),
    ('你', '们'),
    ('这', '个'),
    ('那', '个'),
    ('这', '样'),
    ('那', '样'),
    ('可', '以'),
    ('应', '该'),
    ('因', '为'),
    ('所', '以'),
    ('但', '是'),
    ('如', '果'),
    ('已', '经'),
    ('还', '是'),
    ('不', '是'),
    ('没', '有'),
    ('什', '么'),
    ('怎', '么'),
    ('有', '点'),
    ('觉', '得'),
    ('知', '道'),
    ('时', '候'),
    ('然', '后'),
    ('其', '实'),
    ('可', '能'),
    ('或', '者'),
    ('而', '且'),
];

pub(crate) fn postprocess_asr_text(raw: &str) -> String {
    drop_punctuation_only(clean_transcript(raw))
}

// Joins a frozen committed prefix with a freshly decoded tail across a segment cut. Both sides
// were already cleaned per chunk, so only cross-cut artifacts are repaired here:
//   - a digit run split by the cut ("20" + "24") re-joins without a space;
//   - a prefix made only of commas is dropped;
//   - leading clause punctuation on the tail attaches directly, dropping a dangling prefix comma
//     so `，。` / `，，` never appear; a comma before a word is kept because speakers pause at
//     clause and enumeration commas;
//   - otherwise one space separates the sides, except between two CJK characters (or after CJK
//     punctuation followed by CJK), mirroring `space_cjk_latin`.
pub(super) fn join_segments(committed: &str, tail: &str) -> String {
    let left = committed.trim_end();
    let right = tail.trim_start();
    if left.is_empty() {
        return right.to_string();
    }
    if right.is_empty() {
        return left.to_string();
    }
    let last = left.chars().next_back().unwrap_or('\0');
    let first = right.chars().next().unwrap_or('\0');
    if last.is_ascii_digit() && first.is_ascii_digit() {
        return format!("{left}{right}");
    }
    let trimmed = left.trim_end_matches(is_comma);
    if trimmed.is_empty() {
        return right.to_string();
    }
    if is_clause_punct(first) {
        return format!("{trimmed}{right}");
    }
    let cjk_join =
        (is_cjk(last) || is_comma(last) || matches!(last, '。' | '！' | '？')) && is_cjk(first);
    if cjk_join {
        return format!("{left}{right}");
    }
    format!("{left} {right}")
}

fn is_clause_punct(ch: char) -> bool {
    is_comma(ch)
        || matches!(
            ch,
            '。' | '.' | '！' | '？' | '!' | '?' | '；' | ';' | '：' | ':'
        )
}

pub(crate) fn clean_transcript(raw: &str) -> String {
    let original = raw.trim();
    if original.is_empty() {
        return String::new();
    }
    let collapsed = collapse_repeats(original);
    let stripped = strip_fillers(&collapsed);
    let tidied = tidy_punctuation(&stripped);
    let spaced = space_cjk_latin(&tidied);
    let cleaned = spaced.trim();
    if cleaned.is_empty() || digit_runs(cleaned) != digit_runs(original) {
        return original.to_string();
    }
    cleaned.to_string()
}

#[derive(Clone, Copy)]
struct Span {
    start: usize,
    end: usize,
}

fn span_at(spans: &[Span], index: usize) -> Option<usize> {
    let pos = spans.partition_point(|span| span.end <= index);
    spans
        .get(pos)
        .filter(|span| index >= span.start)
        .map(|_| pos)
}

fn in_span(spans: &[Span], index: usize) -> bool {
    span_at(spans, index).is_some()
}

fn same_span(spans: &[Span], a: usize, b: usize) -> bool {
    span_at(spans, a).is_some_and(|i| b < spans[i].end)
}

fn overlaps_span(spans: &[Span], start: usize, end: usize) -> bool {
    let pos = spans.partition_point(|span| span.end <= start);
    spans.get(pos).is_some_and(|span| span.start < end)
}

// Byte ranges left verbatim: code fences/spans, quoted spans, URLs, emails, and file paths.
fn protected_spans(text: &str) -> Vec<Span> {
    let mut spans = Vec::new();
    let mut i = 0;
    let mut unclosed = [false; 3];
    while i < text.len() {
        let rest = &text[i..];
        let ch = rest.chars().next().unwrap_or('\0');
        if let Some(end) = code_span(rest, i).or_else(|| quote_span(rest, i, ch, &mut unclosed)) {
            spans.push(Span { start: i, end });
            i = end;
            continue;
        }
        let starts_token = ch.is_ascii_graphic()
            && !text[..i]
                .chars()
                .next_back()
                .is_some_and(|prev| prev.is_ascii_graphic());
        if starts_token {
            let len = rest
                .find(|c: char| !c.is_ascii_graphic())
                .unwrap_or(rest.len());
            let token = &rest[..len];
            if is_url(token) || is_email(token) || is_path(token) {
                spans.push(Span {
                    start: i,
                    end: i + len,
                });
                i += len;
                continue;
            }
        }
        i += ch.len_utf8();
    }
    spans
}

fn code_span(rest: &str, i: usize) -> Option<usize> {
    if let Some(after) = rest.strip_prefix("```") {
        return Some(i + 6 + after.find("```")?);
    }
    let after = rest.strip_prefix('`')?;
    let line_end = after.find('\n').unwrap_or(after.len());
    Some(i + 2 + after[..line_end].find('`')?)
}

fn quote_span(rest: &str, i: usize, ch: char, unclosed: &mut [bool; 3]) -> Option<usize> {
    if ch == '"' {
        return Some(i + 2 + rest[1..].find('"')?);
    }
    let (slot, close) = match ch {
        '「' => (0, '」'),
        '『' => (1, '』'),
        '“' => (2, '”'),
        _ => return None,
    };
    if unclosed[slot] {
        return None;
    }
    let after = ch.len_utf8();
    match rest[after..].find(close) {
        Some(rel) => Some(i + 2 * after + rel),
        None => {
            unclosed[slot] = true;
            None
        }
    }
}

fn is_url(token: &str) -> bool {
    let Some(pos) = token.find("://") else {
        return false;
    };
    let mut scheme = token[..pos].chars();
    scheme.next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

fn is_email(token: &str) -> bool {
    let Some((local, domain)) = token.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
}

fn is_path(token: &str) -> bool {
    if !token.bytes().any(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    let bytes = token.as_bytes();
    let windows_drive =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    windows_drive || token.contains('/')
}

// Collapses decode loops (>= 5 identical space-separated tokens or >= 5 identical adjacent CJK
// characters) and whitelisted CJK onset stutters (`X` + `XY` -> `XY`). Two to four repeats and
// non-whitelisted reduplication are legitimate emphasis and stay untouched.
fn collapse_repeats(text: &str) -> String {
    let tokens = collapse_token_loops(text, &protected_spans(text));
    let cjk = collapse_cjk_loops(&tokens, &protected_spans(&tokens));
    collapse_onset_stutter(&cjk, &protected_spans(&cjk))
}

fn collapse_token_loops(text: &str, spans: &[Span]) -> String {
    let mut entries: Vec<(&str, &str, usize)> = Vec::new();
    let mut i = 0;
    let mut sep_start = 0;
    while i < text.len() {
        let tok_len = text[i..].find([' ', '\t', '\n']).unwrap_or(text.len() - i);
        entries.push((&text[sep_start..i], &text[i..i + tok_len], i));
        i += tok_len;
        sep_start = i;
        i += text[i..]
            .find(|c: char| !matches!(c, ' ' | '\t' | '\n'))
            .unwrap_or(text.len() - i);
    }
    let mut out = String::with_capacity(text.len());
    let mut k = 0;
    while k < entries.len() {
        let (_, token, start) = entries[k];
        let eligible = token.chars().count() <= MAX_LOOP_TOKEN_CHARS
            && !overlaps_span(spans, start, start + token.len());
        let mut end = k + 1;
        while eligible
            && end < entries.len()
            && entries[end].1 == token
            && !entries[end].0.contains('\n')
        {
            end += 1;
        }
        let keep = if end - k >= MIN_LOOP_REPEATS {
            k + 1
        } else {
            end
        };
        for (sep, repeated, _) in &entries[k..keep] {
            out.push_str(sep);
            out.push_str(repeated);
        }
        k = end;
    }
    out.push_str(&text[sep_start..]);
    out
}

fn collapse_cjk_loops(text: &str, spans: &[Span]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.char_indices().peekable();
    while let Some((start, ch)) = chars.next() {
        if !is_cjk(ch) || in_span(spans, start) {
            out.push(ch);
            continue;
        }
        let mut count = 1;
        while let Some(&(idx, next)) = chars.peek() {
            if next != ch || in_span(spans, idx) {
                break;
            }
            chars.next();
            count += 1;
        }
        let keep = if count >= MIN_LOOP_REPEATS { 1 } else { count };
        for _ in 0..keep {
            out.push(ch);
        }
    }
    out
}

// Collapses onset stutters only: a run of >= 2 identical CJK characters `X` immediately followed
// by `Y` where `XY` is in `CJK_ONSET_STUTTER_WORDS` collapses to a single `X`, leaving `Y` for the
// next scan step so chained stutters (`没没有有点` -> `没有点`) stay idempotent in one pass.
// Bare `XX`, AABB, ABAB, `XYXY`, and non-whitelisted words (`一一对应`, `一直都在`) stay untouched.
fn collapse_onset_stutter(text: &str, spans: &[Span]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.char_indices().peekable();
    while let Some((start, ch)) = chars.next() {
        if !is_cjk(ch) || in_span(spans, start) {
            out.push(ch);
            continue;
        }
        let mut count = 1;
        while let Some(&(idx, next)) = chars.peek() {
            if next != ch || in_span(spans, idx) {
                break;
            }
            chars.next();
            count += 1;
        }
        let is_stutter = count >= 2
            && chars.peek().is_some_and(|&(idx, next)| {
                !in_span(spans, idx) && CJK_ONSET_STUTTER_WORDS.contains(&(ch, next))
            });
        let keep = if is_stutter { 1 } else { count };
        for _ in 0..keep {
            out.push(ch);
        }
    }
    out
}

fn is_filler_boundary(ch: Option<char>) -> bool {
    ch.is_none_or(|c| c.is_whitespace() || FILLER_BOUNDARY.contains(&c))
}

fn word_or_char_len(rest: &str, ch: char) -> usize {
    if !ch.is_ascii_alphabetic() {
        return ch.len_utf8();
    }
    rest.find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(rest.len())
}

// Removes hesitation fillers only when bounded on both sides by string edges, whitespace, or
// clause punctuation, so real words ("umbrella", "那个", "然后") are never touched.
fn strip_fillers(text: &str) -> String {
    let spans = protected_spans(text);
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let rest = &text[i..];
        let ch = rest.chars().next().unwrap_or('\0');
        let len = word_or_char_len(rest, ch);
        let candidate = !in_span(&spans, i)
            && (CJK_FILLERS.contains(&ch)
                || (ch.is_ascii_alphabetic()
                    && ASCII_FILLERS.contains(&rest[..len].to_ascii_lowercase().as_str())));
        let is_filler = candidate
            && is_filler_boundary(text[..i].chars().next_back())
            && is_filler_boundary(text[i + len..].chars().next());
        if !is_filler {
            out.push_str(&rest[..len]);
        }
        i += len;
    }
    out
}

fn is_comma(ch: char) -> bool {
    matches!(ch, ',' | '，' | '、')
}

// Collapses comma runs (even across spaces left by filler removal), drops a comma directly before
// a period, strips a leftover leading comma, and collapses mid-line space runs without touching
// `\n` or line indentation.
fn tidy_punctuation(text: &str) -> String {
    let spans = protected_spans(text);
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let ch = text[i..].chars().next().unwrap_or('\0');
        if is_comma(ch) && !in_span(&spans, i) {
            let after = i + ch.len_utf8();
            let skip = text[after..]
                .find(|c: char| !matches!(c, ' ' | '\t'))
                .unwrap_or(text.len() - after);
            let next = text[after + skip..].chars().next();
            if next.is_some_and(|c| is_comma(c) || matches!(c, '。' | '.')) {
                i = after + skip;
                continue;
            }
        }
        if matches!(ch, ' ' | '\t') && !in_span(&spans, i) {
            let run = text[i..]
                .find(|c: char| !matches!(c, ' ' | '\t'))
                .unwrap_or(text.len() - i);
            if out.is_empty() || out.ends_with('\n') {
                out.push_str(&text[i..i + run]);
            } else {
                out.push(' ');
            }
            i += run;
            continue;
        }
        out.push(ch);
        i += ch.len_utf8();
    }
    let lead_start = out.trim_start_matches([' ', '\t']);
    let after_commas = lead_start.trim_start_matches(is_comma);
    if after_commas.len() == lead_start.len() {
        return out;
    }
    after_commas.trim_start_matches([' ', '\t']).to_string()
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch,
        '\u{3007}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{2EBEF}'
            | '\u{30000}'..='\u{3134F}'
    )
}

fn has_kana(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch,
            '\u{3040}'..='\u{309F}'
                | '\u{30A0}'..='\u{30FF}'
                | '\u{31F0}'..='\u{31FF}'
                | '\u{FF66}'..='\u{FF9D}'
        )
    })
}

fn space_cjk_latin(text: &str) -> String {
    if has_kana(text) {
        return text.to_string();
    }
    let spans = protected_spans(text);
    let mut out = String::with_capacity(text.len() + 8);
    let mut prev: Option<(usize, char)> = None;
    for (idx, ch) in text.char_indices() {
        if let Some((prev_idx, prev_ch)) = prev {
            let mixed = (is_cjk(prev_ch) && ch.is_ascii_alphanumeric())
                || (prev_ch.is_ascii_alphanumeric() && is_cjk(ch));
            if mixed && !same_span(&spans, prev_idx, idx) {
                out.push(' ');
            }
        }
        out.push(ch);
        prev = Some((idx, ch));
    }
    out
}

fn digit_runs(text: &str) -> Vec<&str> {
    let mut runs = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find(|c: char| c.is_ascii_digit()) {
        rest = &rest[pos..];
        let len = rest
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(rest.len());
        runs.push(&rest[..len]);
        rest = &rest[len..];
    }
    runs
}
