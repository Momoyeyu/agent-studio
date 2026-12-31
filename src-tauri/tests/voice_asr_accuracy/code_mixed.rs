// Code-mixed zh+en dictation probe (#10): isolates direct recognizer decode from pause
// splitting, live segment commits, and Stop-tail handling. Opens zero audio devices; fixtures are
// synthesized out-of-tree and never committed. Opt-in via `AGENT_STUDIO_VOICE_CODEMIX_DIR`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agent_studio_lib::voice::types::{VoiceError, VoiceModelConfig, MODEL_DIR_ENV};
use agent_studio_lib::voice::{
    postprocess_asr_text, OfflineAsrEngine, SpeechDetector, VoiceEngine, VoiceManager,
    DEFAULT_SAMPLE_RATE,
};
use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineTransducerModelConfig,
};

use super::metrics::{mixed_cer, word_units};
use super::streaming::ChunkedCapture;
use super::wav::load_fixture_16k;

const CODEMIX_DIR_ENV: &str = "AGENT_STUDIO_VOICE_CODEMIX_DIR";
const POST_WAIT_ENV: &str = "AGENT_STUDIO_VOICE_CODEMIX_POST_WAIT_MS";
const PACE_REALTIME: Duration = Duration::from_millis(100);
const RAW_OFFLINE_MAX_SAMPLES: usize = 35 * DEFAULT_SAMPLE_RATE as usize;
const PATH_COUNT: usize = 5;
const PATH_LABELS: [&str; PATH_COUNT] = [
    "raw_single_pass",
    "engine_split",
    "engine_clean",
    "pipeline_silero",
    "pipeline_energy",
];

struct Case {
    group: &'static str,
    stem: &'static str,
    script: &'static str,
    english: &'static [&'static str],
}

const fn c(
    group: &'static str,
    stem: &'static str,
    script: &'static str,
    english: &'static [&'static str],
) -> Case {
    Case {
        group,
        stem,
        script,
        english,
    }
}

const ZH: &str = "zh_mixed";
const EN: &str = "en_control";
const PA: &str = "pause_probe";

const CASES: &[Case] = &[
    c(ZH, "zh01_llm", "帮我用 LLM 总结一下这段代码", &["llm"]),
    c(ZH, "zh02_token", "这个接口每次请求都会消耗很多 token", &["token"]),
    c(ZH, "zh03_subagent", "你可以起一个 subagent 去跑测试", &["subagent"]),
    c(ZH, "zh04_polish", "先把这个文案 polish 一下再发出去", &["polish"]),
    c(ZH, "zh05_harness", "我们需要一个测试 harness 来复现这个问题", &["harness"]),
    c(ZH, "zh06_api", "调用 API 的时候记得加上超时", &["api"]),
    c(ZH, "zh07_json", "把返回的 JSON 解析成对象", &["json"]),
    c(ZH, "zh08_commit_branch", "请先 commit 代码再切到新的 branch", &["commit", "branch"]),
    c(ZH, "zh09_deploy", "这个改动在 deploy 之后才生效", &["deploy"]),
    c(ZH, "zh10_token_api", "把 token 和 API key 放到环境变量里", &["token", "api", "key"]),
    c(ZH, "zh11_subagent_harness", "让 subagent 用 harness 跑一遍回归测试", &["subagent", "harness"]),
    c(ZH, "zh12_llm_polish_json", "用 LLM polish 这段提示词然后检查 JSON 格式", &["llm", "polish", "json"]),
    c(EN, "en01_llm", "Please use the LLM to summarize this code", &["llm"]),
    c(EN, "en02_token", "Each request will consume one token", &["token"]),
    c(EN, "en03_subagent_harness", "Spawn a subagent to run the test harness", &["subagent", "harness"]),
    c(EN, "en04_polish_api_json", "Polish the API response and check the JSON format", &["polish", "api", "json"]),
    c(PA, "pa01_before_llm", "帮我用 LLM 总结一下这段代码", &["llm"]),
    c(PA, "pa02_before_token", "这个接口每次请求都会消耗很多 token", &["token"]),
    c(PA, "pa03_before_subagent", "你可以起一个 subagent 去跑测试", &["subagent"]),
    c(PA, "pa04_after_polish", "先把这个文案 polish 一下再发出去", &["polish"]),
    c(PA, "pa05_after_harness", "我们需要一个测试 harness 来复现这个问题", &["harness"]),
    c(PA, "pa06_400ms_subagent", "你可以起一个 subagent 去跑测试", &["subagent"]),
    c(PA, "pa07_400ms_token", "这个接口每次请求都会消耗很多 token 请优化一下", &["token"]),
    c(
        PA,
        "pa08_long_codemix",
        "帮我用 LLM 总结一下这段代码 这个接口每次请求都会消耗很多 token 你可以起一个 subagent 去跑测试 先把这个文案 polish 一下再发出去 我们需要一个测试 harness 来复现这个问题 调用 API 拿到 JSON 之后再做校验",
        &["llm", "token", "subagent", "polish", "harness", "api", "json"],
    ),
    c(
        PA,
        "pa09_long_en_tail",
        "帮我用 LLM 总结一下这段代码 这个接口每次请求都会消耗很多 你可以起一个 去跑测试 先把这个文案 polish 一下再发出去 调用 API 拿到 JSON 之后再做校验 token 和 harness",
        &["llm", "polish", "api", "json", "token", "harness"],
    ),
    c(PA, "pa10_tail_token", "帮我优化一下这个 token", &["token"]),
    c(PA, "pa11_tail_llm", "这个模型是不是 LLM", &["llm"]),
    c(PA, "pa12_en_fox", "The quick brown fox jumps over the lazy dog", &[]),
];

#[derive(Default, Clone)]
struct Tally {
    expected: usize,
    matched: usize,
    cer_sum: f64,
    cases: usize,
}

impl Tally {
    fn record(&mut self, case: &Case, text: &str) {
        let missing = missing_tokens(text, case.english);
        self.expected += case.english.len();
        self.matched += case.english.len() - missing.len();
        self.cer_sum += mixed_cer(case.script, text).rate;
        self.cases += 1;
    }

    fn line(&self, label: &str) -> String {
        let recall = if self.expected == 0 {
            1.0
        } else {
            self.matched as f64 / self.expected as f64
        };
        let cer = if self.cases == 0 {
            0.0
        } else {
            self.cer_sum / self.cases as f64
        };
        format!(
            "{label:<16} en_recall={:>2}/{:<2} ({recall:.3})  mean_mixed_cer={cer:.4}",
            self.matched, self.expected
        )
    }
}

#[derive(Default, Clone)]
struct TextProbe {
    partials: Vec<(usize, String)>,
    finals: Vec<(usize, String)>,
}

struct TextProbedEngine {
    inner: Arc<OfflineAsrEngine>,
    probe: Arc<Mutex<TextProbe>>,
    suppress_detector: bool,
}

impl TextProbedEngine {
    fn record(&self, samples: usize, text: &str, is_final: bool) {
        let mut probe = self
            .probe
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if is_final {
            probe.finals.push((samples, text.to_string()));
        } else {
            probe.partials.push((samples, text.to_string()));
        }
    }
}

impl VoiceEngine for TextProbedEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        let result = self.inner.transcribe(config, samples);
        if let Ok(text) = &result {
            self.record(samples.len(), text, true);
        }
        result
    }

    fn prewarm(&self, config: &VoiceModelConfig) {
        self.inner.prewarm(config);
    }

    fn create_speech_detector(&self, config: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
        if self.suppress_detector {
            return None;
        }
        self.inner.create_speech_detector(config)
    }

    fn try_transcribe(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        let result = self.inner.try_transcribe(config, samples);
        if let Ok(Some(text)) = &result {
            self.record(samples.len(), text, false);
        }
        result
    }
}

fn resolve_codemix_env() -> Option<(VoiceModelConfig, PathBuf, Duration)> {
    if std::env::var_os(MODEL_DIR_ENV).is_none_or(|v| v.is_empty()) {
        println!("SKIP code_mixed: {MODEL_DIR_ENV} is not set");
        return None;
    }
    let config = VoiceModelConfig::resolve(None);
    if let Err(error) = config.check_files() {
        println!("SKIP code_mixed: {error}");
        return None;
    }
    let Some(dir) = std::env::var_os(CODEMIX_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|dir| dir.is_dir())
    else {
        println!("SKIP code_mixed: {CODEMIX_DIR_ENV} is unset or not a directory");
        return None;
    };
    let post_wait_ms = std::env::var(POST_WAIT_ENV)
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(1_000);
    Some((config, dir, Duration::from_millis(post_wait_ms)))
}

// Unchunked reference decode on the pinned offline transducer (greedy, plain stream).
fn raw_recognizer(config: &VoiceModelConfig) -> OfflineRecognizer {
    OfflineRecognizer::create(&OfflineRecognizerConfig {
        model_config: OfflineModelConfig {
            transducer: OfflineTransducerModelConfig {
                encoder: Some(config.encoder_path().to_string_lossy().into_owned()),
                decoder: Some(config.decoder_path().to_string_lossy().into_owned()),
                joiner: Some(config.joiner_path().to_string_lossy().into_owned()),
            },
            tokens: Some(config.tokens_path().to_string_lossy().into_owned()),
            num_threads: config.num_threads,
            provider: Some(config.provider.clone()),
            ..OfflineModelConfig::default()
        },
        decoding_method: Some("greedy_search".to_string()),
        ..OfflineRecognizerConfig::default()
    })
    .expect("create raw recognizer")
}

// Safety guard: this offline transducer hard-aborts (uncatchable SIGABRT) past ~40.08 s of total
// input (measured in #17 abort study); never feed >35 s into an unchunked reference decode.
fn raw_single_pass(
    recognizer: &OfflineRecognizer,
    config: &VoiceModelConfig,
    pcm: &[f32],
) -> String {
    assert!(
        pcm.len() <= RAW_OFFLINE_MAX_SAMPLES,
        "raw single-pass reference decode only runs <=35 s inputs ({} samples)",
        pcm.len()
    );
    let stream = recognizer.create_stream();
    stream.accept_waveform(config.sample_rate as i32, pcm);
    recognizer.decode(&stream);
    stream
        .get_result()
        .map(|result| result.text.trim().to_string())
        .unwrap_or_default()
}

struct PipelineRun {
    text: String,
    commits: usize,
    stop_samples: usize,
    total_samples: usize,
    probe: TextProbe,
}

fn run_pipeline(
    engine: Arc<OfflineAsrEngine>,
    samples: Vec<f32>,
    suppress_detector: bool,
    post_wait: Duration,
) -> PipelineRun {
    let total_samples = samples.len();
    let pushed = Arc::new(AtomicUsize::new(0));
    let probe = Arc::new(Mutex::new(TextProbe::default()));
    let manager = Arc::new(VoiceManager::new(
        Arc::new(ChunkedCapture {
            samples,
            pace: PACE_REALTIME,
            pushed: Arc::clone(&pushed),
            ..Default::default()
        }),
        Arc::new(TextProbedEngine {
            inner: engine,
            probe: Arc::clone(&probe),
            suppress_detector,
        }),
    ));
    let started = manager.start().expect("start");
    let deadline = Instant::now() + Duration::from_secs(120);
    while pushed.load(Ordering::SeqCst) < total_samples && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        pushed.load(Ordering::SeqCst) >= total_samples,
        "feeder stalled"
    );
    if !post_wait.is_zero() {
        std::thread::sleep(post_wait);
    }
    let text = manager.stop(&started.session_id).expect("stop").text;
    let commits = manager.last_commit_count();
    let probe = probe
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let stop_samples = probe.finals.last().map(|(n, _)| *n).unwrap_or(0);
    PipelineRun {
        text,
        commits,
        stop_samples,
        total_samples,
        probe,
    }
}

fn missing_tokens(text: &str, english: &[&str]) -> Vec<String> {
    let lowered = text.to_lowercase();
    english
        .iter()
        .filter(|token| !lowered.contains(&token.to_lowercase()))
        .map(|token| (*token).to_string())
        .collect()
}

fn ascii_words(text: &str) -> Vec<String> {
    word_units(text)
        .into_iter()
        .filter(|word| word.is_ascii())
        .collect()
}

fn describe(text: &str, english: &[&str]) -> String {
    format!(
        "{text:?} | ascii={:?} missing={:?}",
        ascii_words(text),
        missing_tokens(text, english)
    )
}

// Isolates what cleanup alone changes on identical pre-cleanup decodes: recovered tokens (missing
// pre-cleanup, present after) vs broken ones (present before, missing after — must stay empty).
#[derive(Default)]
struct CleanupDelta {
    edited: usize,
    recovered: Vec<(String, Vec<String>)>,
    broken: Vec<(String, Vec<String>)>,
}

impl CleanupDelta {
    fn record(&mut self, label: String, raw: &str, english: &[&str]) -> (Vec<String>, Vec<String>) {
        let clean = postprocess_asr_text(raw);
        self.edited += usize::from(clean != raw.trim());
        let raw_missing = missing_tokens(raw, english);
        let clean_missing = missing_tokens(&clean, english);
        let recovered: Vec<String> = raw_missing
            .iter()
            .filter(|token| !clean_missing.contains(token))
            .cloned()
            .collect();
        let broken: Vec<String> = clean_missing
            .iter()
            .filter(|token| !raw_missing.contains(token))
            .cloned()
            .collect();
        if !recovered.is_empty() {
            self.recovered.push((label.clone(), recovered.clone()));
        }
        if !broken.is_empty() {
            self.broken.push((label, broken.clone()));
        }
        (recovered, broken)
    }

    fn summary_line(&self, name: &str) -> String {
        format!(
            "{name:<13} edited={} recovered={:?} broken={:?}",
            self.edited, self.recovered, self.broken
        )
    }
}

#[test]
fn code_mixed_english_token_recall_across_decode_paths() {
    let Some((config, dir, post_wait)) = resolve_codemix_env() else {
        return;
    };
    let engine = Arc::new(OfflineAsrEngine::default());
    let raw = raw_recognizer(&config);
    let rate = DEFAULT_SAMPLE_RATE as f64;

    let mut groups: Vec<(&str, [Tally; PATH_COUNT])> = Vec::new();
    let mut overall: [Tally; PATH_COUNT] = Default::default();
    let mut engine_delta = CleanupDelta::default();
    let mut stop_delta = CleanupDelta::default();
    let mut non_empty = 0;
    // Additive reporting-only counters (explicit tiers + empty-clip counts); existing Tally,
    // labels, scoring & assertions above/below remain completely unchanged.
    let mut exact_hits = [0usize; PATH_COUNT];
    let mut letters_hits = [0usize; PATH_COUNT];
    let mut target_total = 0usize;
    let mut empty_clips = [0usize; PATH_COUNT];
    let mut clips_loaded = 0usize;

    println!(
        "=== code_mixed per-phrase results (post_wait={}ms) ===",
        post_wait.as_millis()
    );
    for case in CASES {
        if !dir.join(format!("{}.wav", case.stem)).is_file() {
            println!("[{}] MISSING FIXTURE", case.stem);
            continue;
        }
        let pcm = load_fixture_16k(&dir, &format!("{}.wav", case.stem));
        let engine_text = engine.transcribe(&config, &pcm).expect("engine decode");
        let engine_clean = postprocess_asr_text(&engine_text);
        let texts = [
            raw_single_pass(&raw, &config, &pcm),
            engine_text,
            engine_clean,
        ];
        let silero = run_pipeline(Arc::clone(&engine), pcm.clone(), false, post_wait);
        let energy = run_pipeline(Arc::clone(&engine), pcm.clone(), true, post_wait);
        let all = [
            texts[0].as_str(),
            texts[1].as_str(),
            texts[2].as_str(),
            silero.text.as_str(),
            energy.text.as_str(),
        ];
        let slot = match groups.iter_mut().find(|(name, _)| *name == case.group) {
            Some((_, tallies)) => tallies,
            None => {
                groups.push((case.group, Default::default()));
                &mut groups.last_mut().expect("just pushed").1
            }
        };
        for (index, text) in all.iter().enumerate() {
            slot[index].record(case, text);
            overall[index].record(case, text);
        }
        // Additive reporting-only tiers (exact / permissive letters-only) + empty-output tracking.
        clips_loaded += 1;
        target_total += case.english.len();
        for (index, text) in all.iter().enumerate() {
            empty_clips[index] += usize::from(text.trim().is_empty());
            for token in case.english {
                let hits = super::swap_guardrails::score_target(text, token);
                exact_hits[index] += usize::from(hits.exact_token);
                letters_hits[index] += usize::from(hits.letters_only);
            }
        }
        if !silero.text.is_empty() {
            non_empty += 1;
        }

        println!(
            "\n[{}] ({}) {:.2}s script={:?} want={:?}",
            case.stem,
            case.group,
            pcm.len() as f64 / rate,
            case.script,
            case.english
        );
        for (index, text) in all.iter().take(3).enumerate() {
            println!(
                "  {:<16}: {}",
                PATH_LABELS[index],
                describe(text, case.english)
            );
        }
        let (recovered, broken) =
            engine_delta.record(case.stem.to_string(), &texts[1], case.english);
        if !recovered.is_empty() || !broken.is_empty() {
            println!("  cleanup(engine)  : recovered={recovered:?} broken={broken:?}");
        }
        println!(
            "  pipeline_silero : {} | commits={} stop={}/{}",
            describe(&silero.text, case.english),
            silero.commits,
            silero.stop_samples,
            silero.total_samples
        );
        for (n, text) in &silero.probe.partials {
            println!("      partial@{:.2}s: {text:?}", *n as f64 / rate);
        }
        for (n, text) in &silero.probe.finals {
            println!("      final@{:.2}s  : {text:?}", *n as f64 / rate);
        }
        println!(
            "  pipeline_energy : {} | commits={} stop={}/{}",
            describe(&energy.text, case.english),
            energy.commits,
            energy.stop_samples,
            energy.total_samples
        );
        println!(
            "      energy_live: engine_partial_calls={} engine_final_calls={} empty_final={}",
            energy.probe.partials.len(),
            energy.probe.finals.len(),
            energy.text.trim().is_empty()
        );
        // Probe finals capture pre-cleanup Stop-tail decodes (committed chunks are cleaned per commit).
        for (label, run) in [("silero", &silero), ("energy", &energy)] {
            for (n, final_text) in &run.probe.finals {
                let (recovered, broken) = stop_delta.record(
                    format!("{}({label})@{:.2}s", case.stem, *n as f64 / rate),
                    final_text,
                    case.english,
                );
                if !recovered.is_empty() || !broken.is_empty() {
                    println!("  cleanup(stop {label}) : recovered={recovered:?} broken={broken:?}");
                }
            }
        }
    }

    println!("\n=== code_mixed summary ===");
    for (group, tallies) in groups
        .iter()
        .chain(std::iter::once(&("ALL", overall.clone())))
    {
        println!("[{group}]");
        for (index, tally) in tallies.iter().enumerate() {
            println!("  {}", tally.line(PATH_LABELS[index]));
        }
    }
    println!("\n=== cleanup stage delta (pre-cleanup decode -> postprocess_asr_text) ===");
    println!("  {}", engine_delta.summary_line("engine_split"));
    println!("  {}", stop_delta.summary_line("stop_tail"));
    // Additive reporting-only tier summary (existing Tally & assertions unchanged). Recognizer
    // shape in this test: ONE persistent shipped Q3a engine (shared by clips/pipelines) PLUS one
    // harness-only raw single-pass reference recognizer (co-resident probe shape).
    println!(
        "\n=== additive explicit tiers (clips={clips_loaded}, targets={target_total}, post_wait={}ms) ===",
        post_wait.as_millis()
    );
    for (index, label) in PATH_LABELS.iter().enumerate() {
        println!(
            "  {label:<16} exact={}/{} substring={}/{} letters_only={}/{} empty_clips={}/{clips_loaded}",
            exact_hits[index],
            target_total,
            overall[index].matched,
            target_total,
            letters_hits[index],
            target_total,
            empty_clips[index],
        );
    }
    println!(
        "  note: energy-fallback path disables Silero (TTS dynamic-range caveat applies; empty/gated clips shown above)."
    );
    assert!(
        engine_delta.broken.is_empty() && stop_delta.broken.is_empty(),
        "cleanup lost previously recognized English tokens"
    );
    assert!(
        overall[0].cases > 0,
        "no fixtures loaded from {CODEMIX_DIR_ENV}"
    );
    assert!(non_empty > 0, "pipeline produced no transcripts");
}

// #10 three-arm A/B (persistent recognizer per arm, file-only): greedy (unassisted) vs MBS
// (unassisted) vs shipped Q3a per-stream hotwords@1.5 (MBS@4). Reports exact-token, historical
// case-insensitive substring, and permissive letters-only (spacing-insensitive) hits separately
// (labeled — never conflated) plus cleanup-stage deltas (shipped arm keeps hard broken==[]).
#[test]
fn code_mixed_q3a_hotword_ab_three_arms() {
    use super::swap_guardrails::{score_target, shipped_arms};

    let Some((config, dir, _post_wait)) = resolve_codemix_env() else {
        return;
    };
    let arms = shipped_arms();
    let mut load_ms = Vec::new();
    let mut tallies: Vec<Tally> = vec![Tally::default(); arms.len()];
    let mut exact_hits = vec![0usize; arms.len()];
    let mut letters_hits = vec![0usize; arms.len()];
    let mut total_targets = 0usize;
    let mut deltas: Vec<CleanupDelta> = arms.iter().map(|_| CleanupDelta::default()).collect();
    let mut decode_ms = vec![0u128; arms.len()];
    let mut cases_seen = 0usize;
    let mbs_idx = arms
        .iter()
        .position(|(name, _)| *name == "mbs_unassisted")
        .expect("mbs arm");
    let shipped_idx = arms
        .iter()
        .position(|(name, _)| *name == "q3a_shipped")
        .expect("shipped arm");
    let mut fixed_exact_vs_mbs: Vec<String> = Vec::new();
    let mut lost_exact_vs_mbs: Vec<String> = Vec::new();
    let mut fixed_letters_vs_mbs: Vec<String> = Vec::new();
    let mut lost_letters_vs_mbs: Vec<String> = Vec::new();
    let mut spacing_splits_shipped: Vec<String> = Vec::new();
    for (_, engine) in &arms {
        let t = Instant::now();
        engine.prewarm(&config);
        load_ms.push(t.elapsed().as_millis());
    }
    for case in CASES {
        let wav = dir.join(format!("{}.wav", case.stem));
        if !wav.is_file() {
            continue;
        }
        cases_seen += 1;
        let pcm = load_fixture_16k(&dir, &format!("{}.wav", case.stem));
        total_targets += case.english.len();
        let mut per_arm_flags: Vec<Vec<(bool, bool)>> = Vec::with_capacity(arms.len());
        for (index, (name, engine)) in arms.iter().enumerate() {
            let t = Instant::now();
            let raw = engine
                .transcribe(&config, &pcm)
                .unwrap_or_else(|e| panic!("{} {name} decode failed: {e}", case.stem));
            decode_ms[index] += t.elapsed().as_millis();
            deltas[index].record(case.stem.to_string(), &raw, case.english);
            let text = postprocess_asr_text(&raw);
            tallies[index].record(case, &text);
            let flags: Vec<(bool, bool)> = case
                .english
                .iter()
                .map(|target| {
                    let hit = score_target(&text, target);
                    exact_hits[index] += usize::from(hit.exact_token);
                    letters_hits[index] += usize::from(hit.letters_only);
                    if index == shipped_idx && hit.letters_only && !hit.exact_token {
                        spacing_splits_shipped.push(format!("{}:{target}", case.stem));
                    }
                    (hit.exact_token, hit.letters_only)
                })
                .collect();
            per_arm_flags.push(flags);
        }
        for (target_idx, target) in case.english.iter().enumerate() {
            let (mbs_exact, mbs_letters) = per_arm_flags[mbs_idx][target_idx];
            let (ship_exact, ship_letters) = per_arm_flags[shipped_idx][target_idx];
            let label = format!("{}:{target}", case.stem);
            if !mbs_exact && ship_exact {
                fixed_exact_vs_mbs.push(label.clone());
            }
            if mbs_exact && !ship_exact {
                lost_exact_vs_mbs.push(label.clone());
            }
            if !mbs_letters && ship_letters {
                fixed_letters_vs_mbs.push(label.clone());
            }
            if mbs_letters && !ship_letters {
                lost_letters_vs_mbs.push(label);
            }
        }
    }
    println!("\n=== #10 Q3a A/B (cases={cases_seen}, targets={total_targets}) ===");
    for (index, (name, _)) in arms.iter().enumerate() {
        println!(
            "  {name:<18} load_ms={:<5} decode_ms_total={:<6} {} | exact_token={}/{} letters_only={}/{}",
            load_ms[index],
            decode_ms[index],
            tallies[index].line("substring"),
            exact_hits[index],
            total_targets,
            letters_hits[index],
            total_targets
        );
        println!("    {}", deltas[index].summary_line("cleanup"));
    }
    println!("  shipped_vs_mbs exact fixed={fixed_exact_vs_mbs:?} lost={lost_exact_vs_mbs:?}");
    println!(
        "  shipped_vs_mbs letters_only fixed={fixed_letters_vs_mbs:?} lost={lost_letters_vs_mbs:?} shipped_spacing_splits(letters_only && !exact)={spacing_splits_shipped:?}"
    );
    assert!(cases_seen > 0, "no fixtures loaded from {CODEMIX_DIR_ENV}");
    assert!(
        deltas[shipped_idx].broken.is_empty(),
        "cleanup broke tokens on shipped arm"
    );
}

// Model-free checks (run in default `cargo test`): pin the out-of-crate funnel exposure to the
// documented cleanup contract and pin CleanupDelta's recovered/broken classification.
#[test]
fn exposed_cleanup_funnel_matches_documented_contract() {
    assert_eq!(
        postprocess_asr_text("嗯，先把这个文案polish一下，。"),
        "先把这个文案 polish 一下。"
    );
    assert_eq!(
        postprocess_asr_text("它就一一直就是那个 voxt"),
        "它就一直就是那个 voxt"
    );
    assert_eq!(postprocess_asr_text("，。！"), "");
    assert_eq!(
        postprocess_asr_text("ship version 2.0.3 for 3 users"),
        "ship version 2.0.3 for 3 users"
    );
    assert_eq!(
        postprocess_asr_text("see https://example.com/a?b=1 now"),
        "see https://example.com/a?b=1 now"
    );

    let mut delta = CleanupDelta::default();
    let (recovered, broken) = delta.record("rec".into(), "polish", &["polish"]);
    assert!(recovered.is_empty() && broken.is_empty());
    assert_eq!(delta.edited, 0);
    // Cleanup never repairs model-bound truncation/substitution (spacing only).
    let (recovered, broken) = delta.record("miss".into(), "先把这个文案polilish一下", &["polish"]);
    assert!(recovered.is_empty() && broken.is_empty());
    assert_eq!(delta.edited, 1);
    assert!(delta.recovered.is_empty() && delta.broken.is_empty());
}
