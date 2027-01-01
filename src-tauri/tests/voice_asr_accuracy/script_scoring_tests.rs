use super::script_scoring::{
    assert_script_match_except_disputed, canonical_compact, canonical_tokens, find_core_ends,
    is_disputed_word_token, match_script_with_disputed, score_against_script,
};
use super::{EN_SCRIPT, ZH_SCRIPT};

const ZH_DIGIT_FORM: &str = "开饭时间早上九点至下午五点。";
const EN_WORD_FORM: &str =
    "The tribal chieftain called for the boy and presented him with fifty pieces of gold.";
const EN_CODE_DRIFT: &str =
    "The tribal chieftain called for the boy and presented him with 50 pieces of code.";

#[test]
fn digit_normalizer_handles_en_zh_numerals_deterministically() {
    assert_eq!(
        canonical_tokens("FIFTY 50 ＦＩＦＴＹ ５０"),
        ["50", "50", "50", "50"]
    );
    assert_eq!(canonical_tokens("nine five two"), ["9", "5", "2"]);
    assert_eq!(
        canonical_tokens("早上九点至下午五点"),
        canonical_tokens(ZH_SCRIPT).split_off(4)
    );
    assert_eq!(
        canonical_compact(ZH_DIGIT_FORM),
        canonical_compact(ZH_SCRIPT)
    );
    assert_eq!(
        canonical_compact("开饭时间早上９点至下午５点。"),
        canonical_compact(ZH_SCRIPT)
    );
    assert_eq!(canonical_tokens("两"), ["2"]);
    assert_eq!(canonical_tokens(EN_WORD_FORM), canonical_tokens(EN_SCRIPT));
    // Explicit documented scope: multi-digit CJK compounds stay literal (十 kept; char-wise order).
    assert_eq!(canonical_tokens("十五"), ["十", "5"]);
    assert_eq!(canonical_tokens("五十"), ["5", "十"]);
    assert_eq!(canonical_tokens("十五 五十"), ["十", "5", "5", "十"]);
    assert_eq!(
        canonical_tokens("开饭时间早上十点至下午五点。"),
        ["开", "饭", "时", "间", "早", "上", "十", "点", "至", "下", "午", "5", "点"]
    );
    assert_eq!(canonical_tokens("早上9点"), ["早", "上", "9", "点"]);
}

#[test]
fn digit_only_variants_are_exact_without_disputed() {
    for (script, hyp) in [(ZH_SCRIPT, ZH_DIGIT_FORM), (EN_SCRIPT, EN_WORD_FORM)] {
        let m = match_script_with_disputed(script, hyp);
        assert!(m.accepted(0), "{hyp}");
        assert!(m.exact_without_disputed());
        assert_eq!(m.disputed_substitutions, 0);
        let s = score_against_script(script, hyp);
        assert_eq!(s.norm_token_cer, 0.0);
        assert_eq!(s.norm_word_wer, 0.0);
        if script == EN_SCRIPT {
            assert!(
                s.raw_word_wer > 0.0,
                "raw-script drift stays visible for fifty vs 50"
            );
        }
    }
    let (score, m) =
        assert_script_match_except_disputed("en-word-form", EN_SCRIPT, EN_WORD_FORM, 1);
    assert!(m.exact_without_disputed() && score.norm_char_cer == 0.0);
}

#[test]
fn diagnostic_wer_ignores_spacing_but_keeps_numeric_errors() {
    for hyp in ["早 上 9 点 至 下 午 5 点", "早上 9 点至下午 5 点"] {
        let s = score_against_script("早上9点至下午5点", hyp);
        assert_eq!(s.raw_word_wer, 0.0, "{hyp}");
        assert_eq!(s.norm_word_wer, 0.0, "{hyp}");
    }
    let mixed = score_against_script("使用src编译", "使用 src 编译");
    assert_eq!(mixed.raw_word_wer, 0.0);
    assert_eq!(mixed.norm_word_wer, 0.0);

    let numeric = score_against_script("早上9点", "早 上 8 点");
    assert!(numeric.raw_word_wer > 0.0 && numeric.norm_word_wer > 0.0);
    let boundary = score_against_script("the boy and the dog", "theboy and the dog");
    assert!(boundary.raw_word_wer > 0.0 && boundary.norm_word_wer > 0.0);
}

#[test]
fn exact_match_passes_strictly() {
    let (_, m) = assert_script_match_except_disputed("en-exact", EN_SCRIPT, EN_SCRIPT, 0);
    assert!(m.exact_without_disputed() && m.disputed_substitutions == 0);
    assert_script_match_except_disputed("zh-exact", ZH_SCRIPT, ZH_SCRIPT, 1);
}

#[test]
fn single_documented_gold_code_substitution_is_tolerated_and_surfaced() {
    let m = match_script_with_disputed(EN_SCRIPT, EN_CODE_DRIFT);
    assert!(m.accepted(1));
    assert!(!m.accepted(0));
    assert!(!m.exact_without_disputed());
    assert_eq!(m.disputed_substitutions, 1);
    assert_eq!(m.disputed_pairs, [("gold".to_string(), "code".to_string())]);
    // Symmetric documented pair; still counted & surfaced.
    let rev = match_script_with_disputed(EN_CODE_DRIFT, EN_SCRIPT);
    assert_eq!(rev.disputed_substitutions, 1);
    assert!(rev.accepted(1) && !rev.accepted(0));
    // Combined with digit-script variants: still surfaced (raw-script drift visible too).
    let s = score_against_script(EN_SCRIPT, EN_CODE_DRIFT);
    assert!(s.raw_char_cer > 0.0 && s.norm_char_cer > 0.0);
    assert_script_match_except_disputed("en-disputed", EN_SCRIPT, EN_CODE_DRIFT, 1);
    let zh_plus_en_script = format!("{ZH_SCRIPT} {EN_SCRIPT}");
    let zh_plus_en_hyp = format!("{ZH_DIGIT_FORM} {EN_CODE_DRIFT}");
    assert_script_match_except_disputed(
        "mixed-one-disputed",
        &zh_plus_en_script,
        &zh_plus_en_hyp,
        1,
    );
}

#[test]
fn non_disputed_drift_and_edits_fail() {
    for hyp in [
        "The tribal chieftain called for the boy and presented him with 50 pieces of good.",
        "The tribal chieftain called for the boy and presented him with 50 pieces of cold.",
        "The tribal chief called for the boy and presented him with 50 pieces of code.",
        "The tribal chieftain called for the girl and presented him with 50 pieces of gold.",
        "The tribal chieftain called for the boy and presented him with 50 pieces of",
        "The tribal chieftain called for the boy and presented him with 50 pieces of gold today.",
        "The tribal chieftain called for the boy and presented him with 40 pieces of gold.",
    ] {
        let m = match_script_with_disputed(EN_SCRIPT, hyp);
        assert!(m.mismatch_count > 0, "{hyp}");
        assert!(!m.accepted(1), "{hyp}");
    }
    let two_disputed = format!("{EN_SCRIPT} {EN_SCRIPT}");
    let two_code = format!("{EN_CODE_DRIFT} {EN_CODE_DRIFT}");
    let m = match_script_with_disputed(&two_disputed, &two_code);
    assert_eq!(m.disputed_substitutions, 2);
    assert_eq!(m.mismatch_count, 0);
    assert!(!m.accepted(1), "must fail when disputed exceeds cap");
    assert!(
        m.accepted(2),
        "explicit cap=2 only for explicitly multi-clip callers"
    );
    let drift_plus_disputed =
        "The tribal chieftain called for the boy and presented him with 50 piece of code.";
    let m = match_script_with_disputed(EN_SCRIPT, drift_plus_disputed);
    assert_eq!(m.disputed_substitutions, 1);
    assert_eq!(m.mismatch_count, 1);
    assert!(!m.accepted(1));
}

#[test]
#[should_panic(expected = "script mismatch")]
fn assert_helper_panics_on_other_word_drift() {
    assert_script_match_except_disputed(
        "toy",
        EN_SCRIPT,
        "The tribal chieftain called for the toy and presented him with 50 pieces of code.",
        1,
    );
}

#[test]
#[should_panic(expected = "script mismatch")]
fn assert_helper_panics_when_disputed_exceeds_cap() {
    let two_code = format!("{EN_CODE_DRIFT} {EN_CODE_DRIFT}");
    assert_script_match_except_disputed("two", &format!("{EN_SCRIPT} {EN_SCRIPT}"), &two_code, 1);
}

#[test]
fn core_seam_finder_reports_end_offsets_and_disputed_tail_tokens() {
    let core = ["a", "b"].map(str::to_string);
    let toks = ["a", "b", "code", "x", "a", "b", "gold"].map(str::to_string);
    let ends = find_core_ends(&toks, &core);
    assert_eq!(ends, [2, 6]);
    assert_eq!(toks[ends[0]], "code");
    assert_eq!(toks[ends[1]], "gold");
    assert!(ends.iter().all(|e| is_disputed_word_token(&toks[*e])));
    assert!(!is_disputed_word_token("good"));
    assert!(find_core_ends(&toks, &[]).is_empty());
}
