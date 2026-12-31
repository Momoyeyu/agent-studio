//! Explicit digit-relation bookkeeping for polish contract probes (#36). Mirrors kernel
//! guard-permission rules for harness bookkeeping only (the kernel guard stays authoritative);
//! classifications must match declared expectations (mismatches fail loudly).

use serde::Serialize;

const STRIPPED_PUNCT: [char; 13] = [
    '。', '，', '、', '；', '：', '！', '？', ',', '.', ';', ':', '!', '?',
];
const CJK_COMPOUND_MARKERS: [char; 6] = ['十', '百', '千', '万', '亿', '半'];
const EN_COMPOUND_MARKERS: [&str; 8] = [
    "hundred",
    "thousand",
    "million",
    "billion",
    "point",
    "percent",
    "percentage",
    "half",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::opt_in_baseline) enum DigitRelation {
    SameDigitRuns,
    RunsProperSubsetOfRaw,
    RunsReordered,
    AllDigitRunsDropped,
    SpokenToDigitFormatOnly,
    SplitOrMergedRun,
    InflatedDigitRuns,
    InventedOrAlteredDigits,
    /// Guard-rejecting numeric rewrites rooted in non-closed spoken forms (e.g. Chinese compound
    /// numerals, spoken decimals/scales): conservative bookkeeping bucket, never format-only.
    Unclassifiable,
}

#[derive(Debug, Clone, Serialize)]
pub(in crate::opt_in_baseline) struct DigitRelationReport {
    pub(in crate::opt_in_baseline) relation: DigitRelation,
    pub(in crate::opt_in_baseline) guard_allows: bool,
    pub(in crate::opt_in_baseline) output_runs_absent_from_raw: Vec<String>,
    pub(in crate::opt_in_baseline) detail: String,
}

pub(in crate::opt_in_baseline) fn digit_runs(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut run = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            run.push(ch);
        } else if !run.is_empty() {
            out.push(std::mem::take(&mut run));
        }
    }
    if !run.is_empty() {
        out.push(run);
    }
    out
}

fn multiset_of(runs: &[String]) -> std::collections::BTreeMap<String, usize> {
    let mut map = std::collections::BTreeMap::new();
    for r in runs {
        *map.entry(r.clone()).or_insert(0) += 1;
    }
    map
}

fn absent_runs(out_runs: &[String], raw_runs: &[String]) -> Vec<String> {
    let mut available = multiset_of(raw_runs);
    let mut absent = Vec::new();
    for run in out_runs {
        let remaining = available.entry(run.clone()).or_insert(0);
        if *remaining == 0 {
            absent.push(run.clone());
        } else {
            *remaining -= 1;
        }
    }
    absent
}

fn cjk_single_digit(ch: char) -> Option<char> {
    Some(match ch {
        '零' | '〇' => '0',
        '一' => '1',
        '二' | '两' => '2',
        '三' => '3',
        '四' => '4',
        '五' => '5',
        '六' => '6',
        '七' => '7',
        '八' => '8',
        '九' => '9',
        _ => return None,
    })
}

/// Maps closed English digit words to (digit char, ones value 1..=9).
fn en_digit_word(w: &str) -> Option<(char, Option<u32>)> {
    let (d, ones) = match w {
        "zero" | "oh" | "o" => ('0', None),
        "one" => ('1', Some(1)),
        "two" => ('2', Some(2)),
        "three" => ('3', Some(3)),
        "four" => ('4', Some(4)),
        "five" => ('5', Some(5)),
        "six" => ('6', Some(6)),
        "seven" => ('7', Some(7)),
        "eight" => ('8', Some(8)),
        "nine" => ('9', Some(9)),
        _ => return None,
    };
    Some((d, ones))
}

fn en_cardinal_base(w: &str) -> Option<(u32, bool)> {
    let val = match w {
        "ten" => 10,
        "eleven" => 11,
        "twelve" => 12,
        "thirteen" => 13,
        "fourteen" => 14,
        "fifteen" => 15,
        "sixteen" => 16,
        "seventeen" => 17,
        "eighteen" => 18,
        "nineteen" => 19,
        "twenty" => 20,
        "thirty" => 30,
        "forty" => 40,
        "fifty" => 50,
        "sixty" => 60,
        "seventy" => 70,
        "eighty" => 80,
        "ninety" => 90,
        _ => return None,
    };
    Some((val, val >= 20 && val.is_multiple_of(10)))
}

fn en_ones_value(w: &str) -> Option<u32> {
    en_digit_word(w).and_then(|(_, ones)| ones)
}

#[derive(Clone, Debug)]
enum Atom {
    Num { digits: String, ascii: bool },
    Ch(char),
}

fn word_end(chars: &[char], start: usize) -> usize {
    let mut i = start;
    while i < chars.len() && chars[i].is_ascii_alphabetic() {
        i += 1;
    }
    i
}

fn atoms_of(text: &str) -> Vec<Atom> {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut atoms = Vec::new();
    let mut i = 0;
    while i < n {
        let ch = chars[i];
        if ch.is_ascii_digit() {
            let start = i;
            while i < n && chars[i].is_ascii_digit() {
                i += 1;
            }
            atoms.push(Atom::Num {
                digits: chars[start..i].iter().collect(),
                ascii: true,
            });
            continue;
        }
        if let Some(d) = cjk_single_digit(ch) {
            let mut digits = String::from(d);
            i += 1;
            while i < n {
                let Some(nd) = cjk_single_digit(chars[i]) else {
                    break;
                };
                digits.push(nd);
                i += 1;
            }
            atoms.push(Atom::Num {
                digits,
                ascii: false,
            });
            continue;
        }
        if ch.is_ascii_alphabetic() {
            let end = word_end(&chars, i);
            let word: String = chars[i..end]
                .iter()
                .collect::<String>()
                .to_ascii_lowercase();
            if en_digit_word(&word).is_some() {
                // Closed digit-by-digit code words count only in runs of >=2 consecutive words.
                let (mut run_digits, mut count, mut next) = (String::new(), 0usize, i);
                while next < n {
                    let we = word_end(&chars, next);
                    let w: String = chars[next..we]
                        .iter()
                        .collect::<String>()
                        .to_ascii_lowercase();
                    let Some((d, _)) = en_digit_word(&w) else {
                        break;
                    };
                    run_digits.push(d);
                    count += 1;
                    next = we;
                    if chars.get(next) == Some(&' ')
                        && chars.get(next + 1).is_some_and(|c| c.is_ascii_alphabetic())
                    {
                        let we2 = word_end(&chars, next + 1);
                        let w2: String = chars[next + 1..we2]
                            .iter()
                            .collect::<String>()
                            .to_ascii_lowercase();
                        if en_digit_word(&w2).is_some() {
                            next += 1;
                            continue;
                        }
                    }
                    break;
                }
                if count >= 2 {
                    atoms.push(Atom::Num {
                        digits: run_digits,
                        ascii: false,
                    });
                    i = next;
                    continue;
                }
            }
            if let Some((base, is_tens)) = en_cardinal_base(&word) {
                let mut value = base;
                let mut next = end;
                if is_tens && matches!(chars.get(next), Some('-' | ' ')) {
                    let cand_start = next + 1;
                    if cand_start < n && chars[cand_start].is_ascii_alphabetic() {
                        let cand_end = word_end(&chars, cand_start);
                        let w2: String = chars[cand_start..cand_end]
                            .iter()
                            .collect::<String>()
                            .to_ascii_lowercase();
                        if let Some(ones) = en_ones_value(&w2) {
                            value += ones;
                            next = cand_end;
                        }
                    }
                }
                atoms.push(Atom::Num {
                    digits: value.to_string(),
                    ascii: false,
                });
                i = next;
                continue;
            }
            for c in chars[i..end].iter().map(char::to_ascii_lowercase) {
                atoms.push(Atom::Ch(c));
            }
            i = end;
            continue;
        }
        atoms.push(Atom::Ch(ch));
        i += 1;
    }
    atoms
}

/// Merges ASCII digit runs separated only by ASCII spaces/tabs (view for split/merge detection).
fn merged_view(atoms: &[Atom]) -> Vec<Atom> {
    let mut out: Vec<Atom> = Vec::with_capacity(atoms.len());
    let mut pending_ws: Option<usize> = None;
    for atom in atoms {
        match atom {
            Atom::Ch(' ' | '\t') => {
                if matches!(out.last(), Some(Atom::Num { ascii: true, .. })) {
                    pending_ws = Some(out.len());
                } else {
                    out.push(atom.clone());
                }
            }
            Atom::Num {
                ascii: true,
                digits,
            } if pending_ws.is_some() => {
                if let Some(Atom::Num { digits: prev, .. }) = out.last_mut() {
                    prev.push_str(digits);
                }
                pending_ws = None;
            }
            _ => {
                if pending_ws.take().is_some() {
                    out.push(Atom::Ch(' '));
                }
                out.push(atom.clone());
            }
        }
    }
    if pending_ws.is_some() {
        out.push(Atom::Ch(' '));
    }
    out
}

fn norm_text_segment(buf: &str) -> String {
    buf.chars()
        .filter(|c| !c.is_whitespace() && !STRIPPED_PUNCT.contains(c))
        .flat_map(char::to_lowercase)
        .collect()
}

/// Alternating `[text, num, text, …, text]` structure after stripping whitespace/clause punct.
#[derive(PartialEq, Eq)]
struct Alignment {
    texts: Vec<String>,
    nums: Vec<(String, bool)>,
}

fn align(atoms: &[Atom]) -> Alignment {
    let (mut texts, mut nums) = (vec![String::new()], Vec::new());
    let mut buf = String::new();
    for atom in atoms {
        match atom {
            Atom::Ch(c) => buf.push(*c),
            Atom::Num { digits, ascii } => {
                if let Some(last) = texts.last_mut() {
                    *last = norm_text_segment(&buf);
                }
                buf.clear();
                nums.push((digits.clone(), *ascii));
                texts.push(String::new());
            }
        }
    }
    if let Some(last) = texts.last_mut() {
        *last = norm_text_segment(&buf);
    }
    Alignment { texts, nums }
}

fn has_identifier_marker(token: &str) -> bool {
    let bs: Vec<char> = token.chars().collect();
    bs.windows(3).any(|w| w[1] == '/' || w[1] == '_')
        || token.contains("--")
        || bs
            .windows(3)
            .any(|w| w[0].is_ascii_alphanumeric() && w[1] == '.' && w[2].is_ascii_alphanumeric())
        || bs
            .windows(2)
            .any(|w| w[0].is_ascii_lowercase() && w[1].is_ascii_uppercase())
}

fn identifiers_like(text: &str) -> Vec<String> {
    // Bookkeeping mirror of kernel identifier extraction (presence check only).
    let mut out = Vec::new();
    for raw in text
        .split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-')))
        .filter(|s| !s.is_empty())
    {
        let trimmed = raw
            .trim_start_matches(['.', '/'])
            .trim_end_matches(['.', '/', '-']);
        let t = match trimmed.strip_prefix('-') {
            Some(rest) if !rest.starts_with('-') => rest,
            _ => trimmed,
        };
        if !t.chars().any(|c| c.is_ascii_alphanumeric())
            || !has_identifier_marker(t)
            || out.iter().any(|x| x == t)
        {
            continue;
        }
        out.push(t.to_string());
    }
    out.sort();
    out
}

fn shapes_and_texts_equal(a: &Alignment, b: &Alignment) -> bool {
    a.nums.len() == b.nums.len() && a.texts == b.texts
}

fn has_raw_compound_markers(raw: &str) -> bool {
    if raw.chars().any(|c| CJK_COMPOUND_MARKERS.contains(&c)) {
        return true;
    }
    let chars: Vec<char> = raw.chars().collect();
    let (mut i, n) = (0, chars.len());
    while i < n {
        if chars[i].is_ascii_alphabetic() {
            let end = word_end(&chars, i);
            let w: String = chars[i..end]
                .iter()
                .collect::<String>()
                .to_ascii_lowercase();
            if EN_COMPOUND_MARKERS.contains(&w.as_str()) {
                return true;
            }
            i = end;
        } else {
            i += 1;
        }
    }
    false
}

/// Classifies the numeric relationship of a scripted polish `reply` to its `raw` transcript.
/// Conservative: `spoken_to_digit_format_only` requires a closed-form spoken->digit alignment
/// differing solely in numeric representation (aside from whitespace/clause-punct tidy and prose
/// case with identifiers unchanged). Compound/non-closed raw numeric material stays
/// `unclassifiable` rather than format-only.
pub(in crate::opt_in_baseline) fn classify_digit_relation(
    reply: &str,
    raw: &str,
) -> DigitRelationReport {
    let raw_runs = digit_runs(raw);
    let out_runs = digit_runs(reply);
    let absent = absent_runs(&out_runs, &raw_runs);
    let guard_allows = absent.is_empty();
    let relation_report = |relation, detail| DigitRelationReport {
        relation,
        guard_allows,
        output_runs_absent_from_raw: absent.clone(),
        detail,
    };
    if out_runs == raw_runs {
        return relation_report(
            DigitRelation::SameDigitRuns,
            format!("runs={}", out_runs.len()),
        );
    }
    if guard_allows {
        let (relation, detail) = if out_runs.is_empty() {
            (
                DigitRelation::AllDigitRunsDropped,
                format!(
                    "raw_runs={} dropped (digit->spelled relies on prompt verbatim rule)",
                    raw_runs.len()
                ),
            )
        } else if multiset_of(&out_runs) == multiset_of(&raw_runs) {
            (
                DigitRelation::RunsReordered,
                format!("reordered runs={out_runs:?}"),
            )
        } else {
            (
                DigitRelation::RunsProperSubsetOfRaw,
                format!("raw_runs={raw_runs:?} -> out_runs={out_runs:?}"),
            )
        };
        return relation_report(relation, detail);
    }
    let raw_atoms = atoms_of(raw);
    let out_atoms = atoms_of(reply);
    let (ra, oa) = (align(&raw_atoms), align(&out_atoms));
    let ids_equal = identifiers_like(raw) == identifiers_like(reply);
    let pairs_equal = ra
        .nums
        .iter()
        .zip(&oa.nums)
        .all(|((dr, _), (do_, _))| dr == do_);
    let converted_spoken = ra
        .nums
        .iter()
        .zip(&oa.nums)
        .filter(|((_, r_ascii), (_, o_ascii))| !*r_ascii && *o_ascii)
        .count();
    if ids_equal && shapes_and_texts_equal(&ra, &oa) && pairs_equal && converted_spoken > 0 {
        return relation_report(
            DigitRelation::SpokenToDigitFormatOnly,
            format!("converted_spoken_items={converted_spoken} identifiers_equal=true absent={absent:?}"),
        );
    }
    let (mr, mo) = (
        align(&merged_view(&raw_atoms)),
        align(&merged_view(&out_atoms)),
    );
    let merged_digits_equal = mr.nums.iter().zip(&mo.nums).all(|(a, b)| a.0 == b.0);
    let has_boundary_change = oa != mo || ra != mr;
    if ids_equal && shapes_and_texts_equal(&mr, &mo) && merged_digits_equal && has_boundary_change {
        return relation_report(
            DigitRelation::SplitOrMergedRun,
            format!(
                "split/merged/regrouped runs raw={raw_runs:?} out={out_runs:?} absent={absent:?}"
            ),
        );
    }
    let raw_set = multiset_of(&raw_runs);
    if absent.iter().all(|r| raw_set.contains_key(r)) {
        return relation_report(
            DigitRelation::InflatedDigitRuns,
            format!("raw_runs={raw_runs:?} out_runs={out_runs:?} excess={absent:?}"),
        );
    }
    if has_raw_compound_markers(raw) {
        return relation_report(
            DigitRelation::Unclassifiable,
            format!("non-closed numeric material in raw; absent={absent:?} identifiers_equal={ids_equal}"),
        );
    }
    let reason = if !ids_equal {
        "identifiers_changed"
    } else if converted_spoken > 0 || !pairs_equal {
        "invented_or_altered_or_non_format_edits"
    } else {
        "invented_digits_or_structural_edits"
    };
    relation_report(
        DigitRelation::InventedOrAlteredDigits,
        format!("reason={reason} absent={absent:?} identifiers_equal={ids_equal}"),
    )
}
