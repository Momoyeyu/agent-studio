use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{harness, wait_until, FakeCapture, FakeEngine};
use crate::voice::cleanup::{clean_transcript, join_segments, postprocess_asr_text};

#[test]
fn strips_bounded_filler_at_start() {
    assert_eq!(clean_transcript("嗯，帮我开个会"), "帮我开个会");
    assert_eq!(clean_transcript("um, let's ship it"), "let's ship it");
}

#[test]
fn strips_bounded_filler_in_middle() {
    assert_eq!(clean_transcript("帮我，呃，开个会"), "帮我，开个会");
    assert_eq!(clean_transcript("ship it, uh, today"), "ship it, today");
}

#[test]
fn strips_bounded_filler_at_end() {
    assert_eq!(clean_transcript("先这样吧，嗯。"), "先这样吧。");
    assert_eq!(clean_transcript("sounds good hmm"), "sounds good");
}

#[test]
fn keeps_ascii_period_adjacent_filler_to_protect_dotted_tokens() {
    assert_eq!(clean_transcript("open foo.um"), "open foo.um");
}

#[test]
fn strips_bounded_filler_between_punctuation() {
    assert_eq!(clean_transcript("第一，额、第二"), "第一、第二");
    assert_eq!(clean_transcript("嗯、唔，好的"), "好的");
}

#[test]
fn strips_ascii_filler_variants_case_insensitively() {
    for raw in ["Umm, ok", "Uhh, ok", "Erm, ok", "Hmmm, ok", "Uh, ok"] {
        assert_eq!(clean_transcript(raw), "ok", "{raw}");
    }
}

#[test]
fn keeps_filler_substrings_inside_words() {
    assert_eq!(clean_transcript("umbrella forum"), "umbrella forum");
    assert_eq!(clean_transcript("erotic humming"), "erotic humming");
}

#[test]
fn keeps_cjk_filler_glued_to_a_word() {
    assert_eq!(clean_transcript("嗯hello"), "嗯 hello");
    assert_eq!(clean_transcript("好嗯"), "好嗯");
}

#[test]
fn lone_deliberate_filler_survives_via_fail_open() {
    assert_eq!(clean_transcript("嗯"), "嗯");
    assert_eq!(postprocess_asr_text("嗯"), "嗯");
    assert_eq!(postprocess_asr_text("  嗯  "), "嗯");
}

#[test]
fn repeated_deliberate_filler_survives() {
    assert_eq!(postprocess_asr_text("嗯嗯"), "嗯嗯");
}

#[test]
fn keeps_meaningful_discourse_words() {
    assert_eq!(
        clean_transcript("那个方案然后我们再看"),
        "那个方案然后我们再看"
    );
    assert_eq!(
        clean_transcript("我想说那个，然后继续"),
        "我想说那个，然后继续"
    );
}

#[test]
fn filler_plus_punctuation_drops_to_empty_via_funnel() {
    assert_eq!(clean_transcript("嗯，。"), "。");
    assert_eq!(postprocess_asr_text("嗯，。"), "");
    assert_eq!(postprocess_asr_text("嗯。"), "");
}

#[test]
fn punctuation_only_and_empty_inputs_become_empty() {
    for raw in ["", "   ", "\n\t ", ".", "。", " ,?! ", "，。"] {
        assert_eq!(postprocess_asr_text(raw), "", "{raw:?}");
    }
}

#[test]
fn digit_run_fail_open_restores_original_when_collapse_would_drop_digits() {
    assert_eq!(clean_transcript("1 1 1 1 1"), "1 1 1 1 1");
    assert_eq!(
        clean_transcript("2024 2024 2024 2024 2024 年"),
        "2024 2024 2024 2024 2024 年"
    );
}

#[test]
fn digit_runs_survive_cjk_spacing() {
    assert_eq!(clean_transcript("第3章第4节"), "第 3 章第 4 节");
    assert_eq!(clean_transcript("版本2.0.1发布了"), "版本 2.0.1 发布了");
}

#[test]
fn collapses_comma_runs() {
    assert_eq!(clean_transcript("你好，，世界"), "你好，世界");
    assert_eq!(clean_transcript("a,,,b"), "a,b");
    assert_eq!(clean_transcript("你好，、世界"), "你好、世界");
}

#[test]
fn collapses_comma_run_across_spaces() {
    assert_eq!(clean_transcript("hello, , world"), "hello, world");
}

#[test]
fn drops_comma_before_sentence_period() {
    assert_eq!(clean_transcript("你好，。"), "你好。");
    assert_eq!(clean_transcript("hello,."), "hello.");
    assert_eq!(clean_transcript("好了,。"), "好了。");
}

#[test]
fn keeps_thousands_separator_and_decimal_point() {
    assert_eq!(clean_transcript("3,000.50"), "3,000.50");
}

#[test]
fn strips_leftover_leading_comma() {
    assert_eq!(clean_transcript("，你好"), "你好");
    assert_eq!(clean_transcript("， ，你好"), "你好");
    assert_eq!(clean_transcript(", hello"), "hello");
}

#[test]
fn collapses_accidental_double_spaces() {
    assert_eq!(clean_transcript("hello   world"), "hello world");
    assert_eq!(clean_transcript("你好 嗯 世界"), "你好 世界");
}

#[test]
fn preserves_newlines_and_line_indentation() {
    assert_eq!(clean_transcript("a\n  b\n\nc"), "a\n  b\n\nc");
}

#[test]
fn collapses_five_or_more_repeated_ascii_tokens() {
    assert_eq!(clean_transcript("the the the the the cat"), "the cat");
    assert_eq!(clean_transcript("go go go go go"), "go");
    assert_eq!(clean_transcript("a b b b b b c"), "a b c");
}

#[test]
fn keeps_two_to_four_repeated_ascii_tokens() {
    assert_eq!(clean_transcript("very very good"), "very very good");
    assert_eq!(clean_transcript("no no no no"), "no no no no");
}

#[test]
fn collapses_five_or_more_repeated_cjk_chars() {
    assert_eq!(clean_transcript("哈哈哈哈哈哈，真的"), "哈，真的");
    assert_eq!(clean_transcript("好好好好好"), "好");
}

#[test]
fn keeps_two_to_four_repeated_cjk_chars() {
    assert_eq!(clean_transcript("不不"), "不不");
    assert_eq!(clean_transcript("好好好"), "好好好");
    assert_eq!(clean_transcript("好好好好"), "好好好好");
}

#[test]
fn collapses_whitelisted_cjk_onset_stutters() {
    assert_eq!(clean_transcript("它就一一直就是"), "它就一直就是");
    assert_eq!(postprocess_asr_text("它就一一直就是"), "它就一直就是");
    assert_eq!(
        clean_transcript("它就一一直就是那个voxt"),
        "它就一直就是那个 voxt"
    );
    assert_eq!(clean_transcript("那个voxt"), "那个 voxt");

    for (stutter, expected) in [
        ("一一直", "一直"),
        ("就就是", "就是"),
        ("我我们", "我们"),
        ("他他们", "他们"),
        ("你你们", "你们"),
        ("这这个", "这个"),
        ("那那个", "那个"),
        ("这这样", "这样"),
        ("那那样", "那样"),
        ("可可以", "可以"),
        ("应应该", "应该"),
        ("因因为", "因为"),
        ("所所以", "所以"),
        ("但但是", "但是"),
        ("如如果", "如果"),
        ("已已经", "已经"),
        ("还还是", "还是"),
        ("不不是", "不是"),
        ("没没有", "没有"),
        ("什什么", "什么"),
        ("怎怎么", "怎么"),
        ("有有点", "有点"),
        ("觉觉得", "觉得"),
        ("知知道", "知道"),
        ("时时候", "时候"),
        ("然然后", "然后"),
        ("其其实", "其实"),
        ("可可能", "可能"),
        ("或或者", "或者"),
        ("而而且", "而且"),
    ] {
        assert_eq!(clean_transcript(stutter), expected, "{stutter}");
        let embedded = format!("我觉得{stutter}没问题");
        assert_eq!(
            clean_transcript(&embedded),
            format!("我觉得{expected}没问题"),
            "{embedded}"
        );
    }
}

#[test]
fn collapses_repeated_and_chained_onset_stutters() {
    assert_eq!(clean_transcript("一一一直"), "一直");
    assert_eq!(clean_transcript("我我我们"), "我们");
    assert_eq!(clean_transcript("就就就是这么"), "就是这么");
    assert_eq!(clean_transcript("没没有有点"), "没有点");
    assert_eq!(clean_transcript("我我们就就就是这么"), "我们就是这么");
}

#[test]
fn keeps_legitimate_reduplication_and_normal_text() {
    for raw in [
        "看看",
        "想想",
        "缓缓",
        "看看书",
        "想一想",
        "缓缓地说",
        "一一对应",
        "一一列举",
        "研究研究",
        "讨论讨论",
        "干干净净",
        "整整齐齐",
        "明明白白",
        "考虑考虑",
        "商量商量",
        "也就是说",
        "一般来说",
        "一直都在",
        "一直都有",
        "我们我们",
        "一直一直",
        "就是就是",
        "统一一下",
        "访问问题",
        "提问问题",
        "发现现在",
        "那个方案",
    ] {
        assert_eq!(clean_transcript(raw), raw, "{raw}");
    }
}

#[test]
fn onset_stutter_respects_protected_spans() {
    for raw in ["「一一直」", "“就就是”", "`一一直`"] {
        assert_eq!(clean_transcript(raw), raw, "{raw}");
    }
    assert_eq!(
        clean_transcript("看「一一直」和一一直"),
        "看「一一直」和一直"
    );
}

#[test]
fn onset_stutter_handles_string_and_punctuation_boundaries() {
    assert_eq!(clean_transcript("一一直就是那个"), "一直就是那个");
    assert_eq!(
        clean_transcript("我觉得这个方案可可以"),
        "我觉得这个方案可以"
    );
    assert_eq!(clean_transcript("，一一直，"), "一直，");
    assert_eq!(
        clean_transcript("它就，一一直，就是那个。"),
        "它就，一直，就是那个。"
    );
    assert_eq!(clean_transcript("一一直。"), "一直。");
    assert_eq!(clean_transcript("（一一直）"), "（一直）");
    assert_eq!(
        clean_transcript("嗯，它就一一直就是那个"),
        "它就一直就是那个"
    );
    assert_eq!(clean_transcript("第3版一一直失败"), "第 3 版一直失败");
}

#[test]
fn loop_collapse_does_not_cross_newlines() {
    assert_eq!(clean_transcript("a a a\na a a"), "a a a\na a a");
}

#[test]
fn inserts_cjk_latin_and_cjk_digit_spacing() {
    assert_eq!(clean_transcript("用Python写代码"), "用 Python 写代码");
    assert_eq!(clean_transcript("下午3点开会"), "下午 3 点开会");
}

#[test]
fn leaves_urls_untouched() {
    assert_eq!(
        clean_transcript("看https://example.com/a?b=1这个"),
        "看 https://example.com/a?b=1 这个"
    );
}

#[test]
fn leaves_emails_untouched() {
    assert_eq!(
        clean_transcript("发到dev@example.com谢谢"),
        "发到 dev@example.com 谢谢"
    );
}

#[test]
fn leaves_posix_paths_untouched() {
    assert_eq!(
        clean_transcript("改~/src/main.rs和./a/b.ts"),
        "改~/src/main.rs 和./a/b.ts"
    );
    assert_eq!(clean_transcript("/usr/local/bin"), "/usr/local/bin");
}

#[test]
fn leaves_windows_paths_untouched() {
    assert_eq!(
        clean_transcript(r"打开C:\Users\dev\a.rs看看"),
        r"打开 C:\Users\dev\a.rs 看看"
    );
}

#[test]
fn leaves_inline_and_fenced_code_untouched() {
    assert_eq!(
        clean_transcript("运行`cargoTest`看看"),
        "运行`cargoTest`看看"
    );
    assert_eq!(clean_transcript("看`嗯，，a`好"), "看`嗯，，a`好");
    assert_eq!(
        clean_transcript("```\na,,b  中文abc\n```"),
        "```\na,,b  中文abc\n```"
    );
}

#[test]
fn leaves_markdown_links_untouched() {
    assert_eq!(
        clean_transcript("[文档](https://a.com)在这里"),
        "[文档](https://a.com)在这里"
    );
}

#[test]
fn leaves_currency_and_percent_forms_untouched() {
    assert_eq!(clean_transcript("花了$100和50%off"), "花了$100 和 50%off");
}

#[test]
fn skips_spacing_when_text_contains_kana() {
    assert_eq!(clean_transcript("これはtestです"), "これはtestです");
    assert_eq!(clean_transcript("カタカナABC"), "カタカナABC");
}

#[test]
fn freezes_quoted_spans_verbatim() {
    for raw in [
        "「嗯，，中文abc」",
        "『不不不不不』",
        "“嗯，test”",
        "\"嗯，中文abc\"",
    ] {
        assert_eq!(clean_transcript(raw), raw, "{raw}");
    }
}

#[test]
fn treats_unmatched_ascii_quote_literally() {
    assert_eq!(clean_transcript("他说\"你好world"), "他说\"你好 world");
    assert_eq!(clean_transcript("5\"屏幕"), "5\"屏幕");
}

#[test]
fn keeps_trailing_cjk_period() {
    assert_eq!(postprocess_asr_text("今天天气不错。"), "今天天气不错。");
}

#[test]
fn never_rewrites_self_corrections() {
    assert_eq!(clean_transcript("不对是明天"), "不对是明天");
    assert_eq!(clean_transcript("我是说3点"), "我是说 3 点");
}

#[test]
fn cleanup_is_idempotent() {
    for raw in [
        "嗯，帮我跑一下Python测试，。",
        "the the the the the cat, , uh, very very fast",
        "看https://example.com/a?b=1这个，，",
        "「嗯，，中文abc」和~/src/main.rs",
        "1 1 1 1 1",
        "a\n  b\n\nc",
        "嗯，。",
        "它就一一直就是那个",
        "一一一直",
        "没没有有点",
        "我我我们就就就是这么",
        "看「一一直」和一一直",
    ] {
        let once = postprocess_asr_text(raw);
        assert_eq!(postprocess_asr_text(&once), once, "not idempotent: {raw:?}");
    }
}

#[test]
fn pathological_long_inputs_stay_linear_time() {
    let cases = [
        "「".repeat(50_000),
        "\"".repeat(50_000),
        "a".repeat(100_000),
        "嗯,".repeat(20_000),
        "x ".repeat(50_000),
        "`".repeat(50_000),
        "一".repeat(50_000),
        "一一直".repeat(20_000),
    ];
    for input in cases {
        let started = Instant::now();
        let cleaned = clean_transcript(&input);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "cleanup took {:?} on len {}",
            started.elapsed(),
            input.len()
        );
        assert!(cleaned.len() <= input.len());
    }
}

#[test]
fn realistic_dictation_samples() {
    assert_eq!(
        clean_transcript("嗯，帮我看一下src-tauri/src/voice.rs第42行，呃，然后跑一下cargo test。"),
        "帮我看一下 src-tauri/src/voice.rs 第 42 行，然后跑一下 cargo test。"
    );
    assert_eq!(
        clean_transcript("Um, let's check the the the the the logs, uh, and ship version 2.0."),
        "let's check the logs, and ship version 2.0."
    );
    assert_eq!(
        clean_transcript("哈哈哈哈哈哈，这个bug太离谱了"),
        "哈，这个 bug 太离谱了"
    );
}

#[test]
fn final_transcript_routes_through_cleanup() {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("嗯，帮我跑一下Python测试，。");
    let (manager, _events, _dir) = harness(Arc::clone(&capture), engine);
    let started = manager.start().expect("start");
    capture.push_audio(16_000);
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(transcript.text, "帮我跑一下 Python 测试。");
    assert_eq!(transcript.duration_ms, 1_000);
}

#[test]
fn final_filler_only_transcript_becomes_empty() {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("嗯，。");
    let (manager, _events, _dir) = harness(Arc::clone(&capture), engine);
    let started = manager.start().expect("start");
    capture.push_audio(16_000);
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(transcript.text, "");
}

#[test]
fn partial_path_routes_through_cleanup() {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("呃，hello世界");
    let (manager, _events, _dir) = harness(Arc::clone(&capture), engine);
    let started = manager.start().expect("start");
    capture.push_audio(16_000);
    assert!(
        wait_until(Duration::from_secs(3), || manager.state().partial_text
            == "hello 世界"),
        "partial was not cleaned; got {:?}",
        manager.state().partial_text
    );
    manager.cancel(&started.session_id).expect("cleanup");
}

#[test]
fn join_segments_repairs_cross_cut_seams() {
    // Empty sides pass the other side through with the seam edge trimmed.
    assert_eq!(join_segments("", " hello "), "hello ");
    assert_eq!(join_segments(" hello ", ""), " hello");
    assert_eq!(join_segments("", ""), "");
    // A digit run split by the cut re-joins without a space.
    assert_eq!(join_segments("版本 20", "24 发布"), "版本 2024 发布");
    assert_eq!(join_segments("一共 5", "0 个"), "一共 50 个");
    // A comma before a word is kept (speakers pause at clause/enumeration commas); a comma
    // dangling before tail punctuation is dropped so `，。` / `，，` never appear.
    assert_eq!(
        join_segments("第一句话，", "第二句话"),
        "第一句话，第二句话"
    );
    assert_eq!(
        join_segments("今天天气不错，我们下午三点开会，", "讨论一下发布计划。"),
        "今天天气不错，我们下午三点开会，讨论一下发布计划。"
    );
    assert_eq!(
        join_segments("first part, ", "second part"),
        "first part, second part"
    );
    assert_eq!(join_segments("第一句话，", "。第二句"), "第一句话。第二句");
    assert_eq!(join_segments("第一句话，", "，第二句"), "第一句话，第二句");
    assert_eq!(join_segments("hello,", "."), "hello.");
    assert_eq!(join_segments("，，", "tail"), "tail");
    // Leading clause punctuation on the tail attaches directly.
    assert_eq!(join_segments("hello", ", world"), "hello, world");
    assert_eq!(join_segments("你好", "。"), "你好。");
    // CJK-CJK joins without a space; CJK-Latin and Latin-Latin get one space.
    assert_eq!(
        join_segments("早上9点。", "下午5点。"),
        "早上9点。下午5点。"
    );
    assert_eq!(
        join_segments("开饭时间早上9点", "至下午5点"),
        "开饭时间早上9点至下午5点"
    );
    assert_eq!(
        join_segments("开饭时间早上9点至下午5点。", "The tribal chieftain"),
        "开饭时间早上9点至下午5点。 The tribal chieftain"
    );
    assert_eq!(join_segments("50 pieces", "of code."), "50 pieces of code.");
}
