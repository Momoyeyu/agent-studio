// Code-mixed zh+en dictation probe (#10): isolates raw SenseVoiceSmall-int8 decode from pause
// splitting, live segment commits, and Stop-tail handling. Opens zero audio devices; fixtures are
// synthesized out-of-tree and never committed. Opt-in via `AGENT_STUDIO_VOICE_CODEMIX_DIR`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agent_studio_lib::voice::types::{
    VoiceError, VoiceModelConfig, DEFAULT_SAMPLE_RATE, MODEL_DIR_ENV,
};
use agent_studio_lib::voice::{SenseVoiceEngine, SpeechDetector, VoiceEngine, VoiceManager};
use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineSenseVoiceModelConfig,
};

use super::metrics::{mixed_cer, word_units};
use super::streaming::ChunkedCapture;
use super::wav::load_fixture_16k;

const CODEMIX_DIR_ENV: &str = "AGENT_STUDIO_VOICE_CODEMIX_DIR";
const POST_WAIT_ENV: &str = "AGENT_STUDIO_VOICE_CODEMIX_POST_WAIT_MS";
const PACE_REALTIME: Duration = Duration::from_millis(100);
// sherpa-onnx hotwords require `modified_beam_search`, which its SenseVoice backend rejects
// (`Only greedy_search is supported at present`) by exiting the process, so no hotword path exists.
const PATH_LABELS: [&str; 5] = [
    "raw_single_pass",
    "raw_lang_zh",
    "engine_split",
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
    inner: Arc<SenseVoiceEngine>,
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

fn raw_recognizer(config: &VoiceModelConfig, language: &str) -> OfflineRecognizer {
    OfflineRecognizer::create(&OfflineRecognizerConfig {
        model_config: OfflineModelConfig {
            sense_voice: OfflineSenseVoiceModelConfig {
                model: Some(config.model_path().to_string_lossy().into_owned()),
                language: Some(language.to_string()),
                use_itn: config.use_itn,
            },
            tokens: Some(config.tokens_path().to_string_lossy().into_owned()),
            num_threads: config.num_threads,
            provider: Some(config.provider.clone()),
            ..OfflineModelConfig::default()
        },
        ..OfflineRecognizerConfig::default()
    })
    .expect("create raw recognizer")
}

fn raw_single_pass(
    recognizer: &OfflineRecognizer,
    config: &VoiceModelConfig,
    pcm: &[f32],
) -> String {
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
    engine: Arc<SenseVoiceEngine>,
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

#[test]
fn code_mixed_english_token_recall_across_decode_paths() {
    let Some((config, dir, post_wait)) = resolve_codemix_env() else {
        return;
    };
    let engine = Arc::new(SenseVoiceEngine::default());
    let raw = raw_recognizer(&config, &config.language);
    let raw_zh = raw_recognizer(&config, "zh");
    let rate = DEFAULT_SAMPLE_RATE as f64;

    let mut groups: Vec<(&str, [Tally; 5])> = Vec::new();
    let mut overall: [Tally; 5] = Default::default();
    let mut non_empty = 0;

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
        let texts = [
            raw_single_pass(&raw, &config, &pcm),
            raw_single_pass(&raw_zh, &config, &pcm),
            engine.transcribe(&config, &pcm).expect("engine decode"),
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
    assert!(
        overall[0].cases > 0,
        "no fixtures loaded from {CODEMIX_DIR_ENV}"
    );
    assert!(non_empty > 0, "pipeline produced no transcripts");
}
