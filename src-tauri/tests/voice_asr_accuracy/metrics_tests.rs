use super::metrics::*;

#[test]
fn cer_wer_and_mixed_distances_match_hand_computed_values() {
    assert_eq!(levenshtein(&[1, 2, 3], &[1, 2, 3]), 0);
    assert_eq!(levenshtein::<char>(&[], &['a', 'b']), 2);
    assert_eq!(
        char_cer("早上九点", "早上9点"),
        DistanceScore {
            edits: 1,
            reference_len: 4,
            rate: 0.25
        }
    );
    assert_eq!(char_cer("", "好").rate, 1.0);
    assert_eq!(char_cer("", "").rate, 0.0);
    assert!((word_wer("the boy and the dog", "the boy and a dog").rate - 0.2).abs() < 1e-9);
    assert_eq!(word_wer("Hello, Ｗorld!", "hello world").rate, 0.0);
    assert_eq!(word_wer("", "word").rate, 1.0);
    assert_eq!(mixed_cer("42 号 src", "42 号 src").rate, 0.0);
    assert!(mixed_cer("第42行src", "第24行src").edits > 0);
    assert_eq!(fullwidth_fold("ＡＢＣ！\u{3000}"), "ABC! ");
}

#[test]
fn word_wer_ignores_cjk_and_script_boundary_spacing_only() {
    assert_eq!(word_wer("早上9点", "早 上 9 点").rate, 0.0);
    assert_eq!(word_wer("使用src编译", "使用 src 编译").rate, 0.0);
    assert_eq!(word_wer("It's 3.14", "It's 3.15"), DistanceScore::new(1, 2));
    assert!(word_wer("the boy and the dog", "theboy and the dog").rate > 0.0);
    assert!(word_wer("早上9点", "早上8点").rate > 0.0);
}

#[test]
fn identifier_recall_is_strict_and_reports_missing_tokens() {
    let expected = vec![
        "src-tauri/src/voice.rs".to_string(),
        "42".to_string(),
        "main.rs".to_string(),
        "".to_string(),
    ];
    let rec = identifier_exact_recall("修改 src-tauri/src/voice.rs 第 42 行", &expected);
    assert_eq!(rec.total, 3);
    assert_eq!(rec.matched, 2);
    assert_eq!(rec.missing, vec!["main.rs".to_string()]);
    assert!((rec.rate - 2.0 / 3.0).abs() < 1e-9);
    assert_eq!(identifier_exact_recall("anything", &[]).rate, 1.0);
    assert_eq!(
        identifier_exact_recall("SRC-MAIN.RS", &["main.rs".to_string()]).matched,
        0
    );
}

#[test]
fn meaning_preservation_handles_negation_overlap_and_word_boundaries() {
    let ok = compare_meaning_preservation("不要删 src/a.rs 的 42 行", "不要删 src/a.rs 第 42 行");
    assert!(ok.digit_runs_equal);
    assert!(ok.negations_equal);
    assert_eq!(ok.digit_runs_before, vec!["42".to_string()]);

    let overlap_free = compare_meaning_preservation("不要重复说不要", "重复说");
    assert_eq!(
        overlap_free.negations_removed,
        vec!["不要".to_string(), "不要".to_string()]
    );
    assert!(overlap_free.negations_removed.iter().all(|s| s != "不"));

    let eng = compare_meaning_preservation("please note the number 10", "please note number 10");
    assert!(eng.negations_equal);
    let eng_flip = compare_meaning_preservation("do not stop", "do stop");
    assert!(!eng_flip.negations_equal);
    assert_eq!(eng_flip.negations_removed, vec!["not".to_string()]);

    let digit_change = compare_meaning_preservation("第 42 行", "第 24 行");
    assert!(!digit_change.digit_runs_equal);
    assert_eq!(digit_change.digit_runs_after, vec!["24".to_string()]);
}

#[test]
fn partial_sequence_metrics_count_backspace_and_to_empty_not_initial_state() {
    let seq = vec![
        "你".to_string(),
        "你好".to_string(),
        "你".to_string(),
        "".to_string(),
        "世界".to_string(),
    ];
    let stats = analyze_partial_sequence(&seq, "世界");
    assert_eq!(stats.partial_events, 5);
    assert_eq!(stats.non_empty_events, 4);
    assert_eq!(stats.transitions, 4);
    assert_eq!(stats.backspace_chars_raw, 2);
    assert_eq!(stats.to_empty_count, 1);
    assert_eq!(stats.non_prefix_transitions_raw, 2);
    assert_eq!(stats.last_partial_to_final_cer, 0.0);
    assert!(stats.backspace_chars_per_100_final_chars > 99.0);

    let punct_only =
        analyze_partial_sequence(&["你好，".to_string(), "你好".to_string()], "你好。");
    assert_eq!(punct_only.non_prefix_transitions_raw, 1);
    assert_eq!(punct_only.non_prefix_transitions_stable, 0);
    assert_eq!(punct_only.backspace_chars_stable, 0);

    assert_eq!(percentile_f64(&[40, 10, 30, 20], 0.5), Some(25.0));
    assert_eq!(percentile_f64(&[], 0.5), None);
    assert_eq!(mean_f64(&[10, 20, 30]), Some(20.0));
    assert!(language_preserved("明天开会", "下午开会"));
    assert!(!language_preserved("明天开会", "meeting tomorrow"));
    assert!(language_preserved("ship v2 now", "Ship version 2 now"));
    assert!(!language_preserved("ship v2", "现在发布"));
}
