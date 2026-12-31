//! ASR-time hotword encoding for the pinned X-ASR offline transducer (sherpa-onnx 2.0.4).
//!
//! Per-stream injection ONLY (`create_stream_with_hotwords` with `/`-joined, pretokenized entries;
//! never hotword files/buffers). With empty `modeling_unit` (kept unset), upstream aborts/exits
//! if any entry lacks a leading U+2581 word-boundary mark or uses a piece outside `tokens.txt`,
//! so entries are built from codepoints by minimum-piece-count segmentation and gated before use;
//! unrepresentable or invalid terms are dropped deterministically (empty payload => plain stream).

use std::collections::{HashMap, HashSet};

const MARK: char = '▁';

/// Recognizer-config boost applied to hotword-scored paths (no per-entry `:score` suffixes).
pub(super) const HOTWORD_BOOST: f32 = 1.5;
pub(super) const MAX_ACTIVE_PATHS: i32 = 4;

/// Fixed built-in public generic developer-tech list (49 terms, <=50, table order = payload order).
/// All-ASCII alphabetic single words/acronyms; deliberately excludes vendor/product/brand, project,
/// company, and internal terms (open-standard acronyms and generic engineering nouns only).
pub(super) const BUILTIN_DEV_TECH_HOTWORDS: &[&str] = &[
    "LLM", "API", "JSON", "PR", "CI", "CLI", "SDK", "URL", "SQL", "HTTP", "SSH", "YAML", "IPC",
    "SSE", "token", "deploy", "repo", "commit", "merge", "backend", "frontend", "auth", "endpoint",
    "schema", "queue", "retry", "cache", "kernel", "shell", "prompt", "agent", "subagent",
    "polish", "harness", "branch", "release", "diff", "test", "debug", "error", "config",
    "webhook", "rollback", "stream", "worker", "batch", "build", "thread", "proxy",
];

#[derive(Debug, Default)]
pub(super) struct HotwordVocab {
    pieces: HashMap<String, i64>,
    max_piece_chars: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct HotwordEntry {
    pub(super) term: String,
    pub(super) cased: String,
    pub(super) pieces: Vec<String>,
    pub(super) line: String,
}

#[derive(Debug, Default)]
pub(super) struct EncodedHotwords {
    pub(super) requested: usize,
    pub(super) entries: Vec<HotwordEntry>,
    pub(super) dropped: Vec<String>,
    pub(super) payload: String,
}

impl EncodedHotwords {
    /// Non-empty per-stream payload (`/`-joined), or `None` so callers fall back to plain streams.
    pub(super) fn payload(&self) -> Option<&str> {
        (!self.payload.is_empty()).then_some(self.payload.as_str())
    }

    pub(super) fn piece_count(&self) -> usize {
        self.entries.iter().map(|entry| entry.pieces.len()).sum()
    }
}

fn is_eligible_term(term: &str) -> bool {
    !term.is_empty() && term.bytes().all(|b| b.is_ascii_alphabetic())
}

fn title_case(term: &str) -> String {
    // Matches ASCII case rules (all terms are ASCII letters): first upper, remainder lower.
    let lower = term.to_ascii_lowercase();
    let mut chars = lower.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_ascii_uppercase().to_string() + chars.as_str()
    })
}

fn casing_variants(term: &str) -> Vec<String> {
    let mut out = Vec::with_capacity(4);
    for cand in [
        term.to_string(),
        title_case(term),
        term.to_ascii_uppercase(),
        term.to_ascii_lowercase(),
    ] {
        if !out.contains(&cand) {
            out.push(cand);
        }
    }
    out
}

/// Minimum-piece-count segmentation of `MARK + cand` over the vocabulary (codepoint aligned).
/// Piece-length order is longest-first (or shortest-first) and ties resolve to the earlier scan
/// order (same semantics as the verified reference probe tokenizer for byte parity).
fn segment(text: &str, vocab: &HotwordVocab, prefer_longest: bool) -> Option<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut best: Vec<Option<Vec<(usize, usize)>>> = vec![None; n + 1];
    best[0] = Some(Vec::new());
    for i in 0..n {
        let Some(prefix) = best[i].clone() else {
            continue;
        };
        let limit = vocab.max_piece_chars.min(n - i);
        let mut lengths: Vec<usize> = (1..=limit).collect();
        if prefer_longest {
            lengths.reverse();
        }
        for len in lengths {
            let piece: String = chars[i..i + len].iter().collect();
            if !vocab.pieces.contains_key(&piece) {
                continue;
            }
            let mut cand = prefix.clone();
            cand.push((i, i + len));
            let end = i + len;
            if best[end]
                .as_ref()
                .is_none_or(|prev| cand.len() < prev.len())
            {
                best[end] = Some(cand);
            }
        }
    }
    let spans = best.pop()??;
    Some(
        spans
            .into_iter()
            .map(|(start, end)| chars[start..end].iter().collect())
            .collect(),
    )
}

/// One emitted line (leading mark, vocab-only pieces, no continuation marks/whitespace) or None.
fn encode_term(term: &str, vocab: &HotwordVocab) -> Option<HotwordEntry> {
    if !is_eligible_term(term) || vocab.max_piece_chars == 0 {
        return None;
    }
    let valid_line = |pieces: &[String]| {
        !pieces.is_empty()
            && pieces[0].starts_with(MARK)
            && pieces.iter().all(|p| {
                !p.is_empty() && !p.chars().any(char::is_whitespace) && vocab.pieces.contains_key(p)
            })
            && pieces[1..].iter().all(|p| !p.starts_with(MARK))
    };
    for cased in casing_variants(term) {
        let marked: String = MARK.to_string() + &cased;
        for prefer_longest in [true, false] {
            let Some(pieces) = segment(&marked, vocab, prefer_longest) else {
                continue;
            };
            if valid_line(&pieces) {
                return Some(HotwordEntry {
                    term: term.to_string(),
                    cased,
                    line: pieces.join(" "),
                    pieces,
                });
            }
        }
    }
    None
}

impl HotwordVocab {
    /// Parses sherpa-onnx `tokens.txt` lines (`<piece> <id>`), skipping blanks and `<unk>`.
    pub(super) fn from_tokens_text(tokens_text: &str) -> Self {
        let mut vocab = HotwordVocab::default();
        for raw in tokens_text.lines() {
            let line = raw.trim_end();
            if line.trim().is_empty() {
                continue;
            }
            let (piece, id) = match line.rsplit_once(' ') {
                Some((piece, id)) if id.parse::<i64>().is_ok() => (piece, id.parse::<i64>().ok()),
                _ => (line, None),
            };
            if piece.is_empty() || piece == "<unk>" {
                continue;
            }
            vocab.max_piece_chars = vocab.max_piece_chars.max(piece.chars().count());
            if let Some(id) = id {
                vocab.pieces.entry(piece.to_string()).or_insert(id);
            } else {
                vocab.pieces.entry(piece.to_string()).or_insert(-1);
            }
        }
        vocab
    }

    pub(super) fn encode_terms(&self, terms: &[&str]) -> EncodedHotwords {
        let mut seen = HashSet::new();
        let mut out = EncodedHotwords::default();
        let mut lines = Vec::new();
        for &term in terms {
            if !seen.insert(term.to_string()) {
                continue;
            }
            out.requested += 1;
            match encode_term(term, self) {
                Some(entry) => {
                    lines.push(entry.line.clone());
                    out.entries.push(entry);
                }
                None => out.dropped.push(term.to_string()),
            }
        }
        out.payload = lines.join("/");
        out
    }

    /// Loads built-in generic dev-tech hotwords from a model directory's `tokens.txt` (missing or
    /// unreadable vocabulary yields an empty payload -> plain streams, never invalid entries).
    pub(super) fn builtin_from_dir(tokens_path: &std::path::Path) -> EncodedHotwords {
        match std::fs::read_to_string(tokens_path) {
            Ok(text) => Self::from_tokens_text(&text).encode_terms(BUILTIN_DEV_TECH_HOTWORDS),
            Err(_) => EncodedHotwords {
                requested: BUILTIN_DEV_TECH_HOTWORDS.len(),
                dropped: BUILTIN_DEV_TECH_HOTWORDS
                    .iter()
                    .map(|t| t.to_string())
                    .collect(),
                ..EncodedHotwords::default()
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::types::MODEL_DIR_ENV;

    fn tokens(pieces: &[(usize, &str)]) -> String {
        pieces
            .iter()
            .map(|(id, p)| format!("{p} {id}"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn demo_tokens() -> String {
        tokens(&[
            (0, "<unk>"),
            (1, "▁"),
            (2, "▁L"),
            (3, "L"),
            (4, "M"),
            (5, "▁d"),
            (6, "ep"),
            (7, "lo"),
            (8, "y"),
            (9, "▁de"),
            (10, "▁deploy"),
            (11, "▁Deploy"),
            (12, "▁sub"),
            (13, "age"),
            (14, "nt"),
            (15, "▁q"),
            (16, "u"),
            (17, "e"),
            (18, "▁A"),
            (19, "P"),
            (20, "I"),
            (21, "中"),
        ])
    }

    #[test]
    fn segmentation_is_min_piece_count_with_longest_first_then_case_variants() {
        let vocab = HotwordVocab::from_tokens_text(&demo_tokens());
        let encoded = vocab.encode_terms(&["deploy", "Deploy", "subagent", "LLM", "API", "queue"]);
        let lines: Vec<&str> = encoded.entries.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            lines,
            [
                "▁deploy",
                "▁Deploy",
                "▁sub age nt",
                "▁L L M",
                "▁A P I",
                "▁q u e u e"
            ]
        );
        assert_eq!(encoded.entries[2].cased, "subagent");
        assert!(encoded.dropped.is_empty());
        assert_eq!(encoded.payload(), Some(lines.join("/").as_str()));
        assert_eq!(encoded.piece_count(), 16);
        // Continuation pieces never contain the word-boundary mark; blank pieces never emitted.
        assert!(encoded
            .entries
            .iter()
            .all(|e| e.pieces[0].starts_with(MARK)
                && e.pieces[1..].iter().all(|p| !p.starts_with(MARK))));
    }

    #[test]
    fn invalid_or_unrepresentable_terms_drop_deterministically_and_empty_payload_is_plain() {
        let tokens = tokens(&[(1, "▁"), (2, "▁test"), (3, "▁x"), (4, "z")]);
        let vocab = HotwordVocab::from_tokens_text(&tokens);
        let terms = [
            "test",
            "missing",
            "",
            "with space",
            "v2",
            "中文",
            "test",
            "xz",
        ];
        let first = vocab.encode_terms(&terms);
        let second = vocab.encode_terms(&terms);
        assert_eq!(
            first
                .entries
                .iter()
                .map(|e| e.line.as_str())
                .collect::<Vec<_>>(),
            ["▁test", "▁x z"]
        );
        assert_eq!(first.dropped, ["missing", "", "with space", "v2", "中文"]);
        assert_eq!(first.requested, 7, "duplicate input counted once");
        assert_eq!(first.entries.len(), second.entries.len());
        assert_eq!(first.payload, second.payload);
        assert!(first.payload.ends_with("z") && !first.payload.starts_with('/'));
        // <unk> excluded; missing vocab file yields empty payload (callers use plain streams).
        assert!(!vocab.pieces.contains_key("<unk>"));
        let empty = vocab.encode_terms(&["missing"]);
        assert_eq!(empty.payload(), None);
        assert_eq!(empty.dropped, ["missing"]);
        let missing = HotwordVocab::builtin_from_dir(std::path::Path::new("/nonexistent"));
        assert_eq!(missing.payload(), None);
        assert_eq!(missing.dropped.len(), BUILTIN_DEV_TECH_HOTWORDS.len());
    }

    #[test]
    fn builtin_list_is_small_unique_public_dev_tech_and_valid() {
        let terms = BUILTIN_DEV_TECH_HOTWORDS;
        assert!(terms.len() <= 50);
        let unique: HashSet<&&str> = terms.iter().collect();
        assert_eq!(unique.len(), terms.len());
        assert!(terms.iter().all(|t| is_eligible_term(t)));
        for required in [
            "LLM", "token", "JSON", "API", "deploy", "repo", "commit", "merge", "PR", "CI", "CLI",
            "SDK", "backend", "frontend", "auth", "endpoint", "schema", "queue", "retry", "cache",
            "kernel", "shell", "prompt", "agent", "subagent", "polish", "harness", "branch",
            "release", "diff",
        ] {
            assert!(terms.contains(&required), "missing {required}");
        }
        // Casing convention pinned: acronym entries uppercase, generic words lowercase.
        assert!(terms
            .iter()
            .take(14)
            .all(|t| t.chars().all(|c| c.is_ascii_uppercase())));
        assert!(terms[14..]
            .iter()
            .all(|t| t.chars().all(|c| c.is_ascii_lowercase())));
        assert_eq!((HOTWORD_BOOST, MAX_ACTIVE_PATHS), (1.5, 4));
    }

    // Frozen Q3a spec v1 entries (table order; byte-checked against the reference probe
    // tokenizer output, UTF-8 payload SHA-256 below).
    const FROZEN_ENTRIES: [&str; 49] = [
        "▁ L L M",
        "▁A P I",
        "▁ J S O N",
        "▁P R",
        "▁C I",
        "▁C L I",
        "▁S D K",
        "▁U R L",
        "▁S Q L",
        "▁ H T T P",
        "▁S S H",
        "▁ Y A M L",
        "▁I P C",
        "▁S S E",
        "▁to k en",
        "▁d ep lo y",
        "▁re po",
        "▁com m it",
        "▁me r ge",
        "▁back end",
        "▁front end",
        "▁a u th",
        "▁end po i nt",
        "▁s che ma",
        "▁ q u e u e",
        "▁re t ry",
        "▁ca che",
        "▁ ke rn el",
        "▁she ll",
        "▁pro mp t",
        "▁age nt",
        "▁sub age nt",
        "▁p ol ish",
        "▁ha r ness",
        "▁b r an ch",
        "▁re le a se",
        "▁di ff",
        "▁test",
        "▁de bu g",
        "▁ er r or",
        "▁con f ig",
        "▁we b ho o k",
        "▁ro ll ba ck",
        "▁st re am",
        "▁work er",
        "▁ba tch",
        "▁build",
        "▁ th re ad",
        "▁pro x y",
    ];
    // File-only (zero model load) parity check against pinned vocab; SKIPs cleanly when unset.
    #[test]
    fn builtin_payload_matches_frozen_spec_against_pinned_tokens() {
        const FROZEN_PAYLOAD_SHA256: &str =
            "7fd8f1ad8d1356c25465d8b71057895f4a8eb5141be5fc22b0f4ba64a29fc749";
        let Some(dir) = std::env::var_os(MODEL_DIR_ENV).filter(|v| !v.is_empty()) else {
            println!("SKIP hotword spec parity: {MODEL_DIR_ENV} unset");
            return;
        };
        let tokens_path = std::path::PathBuf::from(dir).join("tokens.txt");
        let Ok(text) = std::fs::read_to_string(&tokens_path) else {
            println!("SKIP hotword spec parity: tokens.txt unavailable");
            return;
        };
        let vocab = HotwordVocab::from_tokens_text(&text);
        let encoded = vocab.encode_terms(BUILTIN_DEV_TECH_HOTWORDS);
        let emitted = encoded.entries.len();
        let mark_pieces = vocab.pieces.keys().filter(|p| p.starts_with(MARK)).count();
        println!(
            "[hotwords-parity] vocab={} mark_pieces={} emitted={}/{} pieces={} bytes={} slashes={} expected_sha256={FROZEN_PAYLOAD_SHA256}",
            vocab.pieces.len(),
            mark_pieces,
            emitted,
            encoded.requested,
            encoded.piece_count(),
            encoded.payload.len(),
            encoded.payload.matches('/').count()
        );
        assert_eq!(emitted, 49);
        assert!(encoded.dropped.is_empty());
        assert_eq!(encoded.piece_count(), 152);
        assert_eq!(encoded.payload.len(), 543);
        assert_eq!(encoded.payload.matches('/').count(), 48);
        let frozen_payload = FROZEN_ENTRIES.join("/");
        assert_eq!(frozen_payload.len(), 543);
        for (index, entry) in encoded.entries.iter().enumerate() {
            assert_eq!(
                entry.line, FROZEN_ENTRIES[index],
                "entry #{index} ({}) drifted from frozen spec",
                entry.term
            );
            assert_eq!(entry.term, BUILTIN_DEV_TECH_HOTWORDS[index]);
        }
        assert_eq!(
            encoded.payload, frozen_payload,
            "payload not byte-identical"
        );
        let bare_lead: Vec<&str> = encoded
            .entries
            .iter()
            .filter(|e| e.pieces[0] == MARK.to_string())
            .map(|e| e.term.as_str())
            .collect();
        assert_eq!(
            bare_lead,
            ["LLM", "JSON", "HTTP", "YAML", "queue", "kernel", "error", "thread"]
        );
        let ids_for = |pieces: &[String]| -> Vec<i64> {
            pieces
                .iter()
                .map(|p| vocab.pieces.get(p).copied().expect("piece resolves to id"))
                .collect()
        };
        for entry in &encoded.entries {
            assert!(ids_for(&entry.pieces).into_iter().all(|id| id >= 0));
        }
        assert_eq!(
            ids_for(&encoded.entries[0].pieces),
            [4765, 4985, 4985, 4973]
        );
    }
}
