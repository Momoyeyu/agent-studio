use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::polish_score::score_cases;
pub(super) use super::polish_score::PolishScorecardReport;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PolishMockCase {
    pub id: String,
    pub text: String,
    pub reference: String,
    pub identifiers: Vec<String>,
    pub polish_enabled: bool,
    pub runner_polish_active: bool,
    pub run_runner: bool,
    pub responses: Vec<Value>,
}

pub(super) fn sse_response(
    text: &str,
    initial_delay_ms: u64,
    chunk_delay_ms: u64,
    finish_reason: &str,
) -> Value {
    // Split into two chunks so SSE streaming merge is exercised on every SSE case.
    let mid = text.len() / 2;
    let mut split = mid;
    while split > 0 && !text.is_char_boundary(split) {
        split -= 1;
    }
    json!({
        "kind": "sse",
        "chunks": [text[..split].to_string(), text[split..].to_string()],
        "initialDelayMs": initial_delay_ms,
        "chunkDelayMs": chunk_delay_ms,
        "finishReason": finish_reason,
        "done": true,
    })
}

pub(super) fn temperature_400_plan() -> Value {
    json!({
        "kind": "status",
        "status": 400,
        "body": { "error": { "message": "invalid temperature: only 1 is allowed for this model", "type": "invalid_request_error" } },
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExecMeta {
    pub(super) request_count: usize,
    pub(super) temperature_fields_present: Vec<bool>,
    pub(super) served_finish_reasons: Vec<Option<String>>,
    pub(super) paths: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DirectOutcome {
    pub(super) text: String,
    pub(super) polished: bool,
    pub(super) reason: Option<String>,
    pub(super) elapsed_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CaseRunJson {
    pub(super) id: String,
    pub(super) runner_ran: bool,
    pub(super) direct: DirectOutcome,
    pub(super) runner_text: String,
    pub(super) runner_rejected: bool,
    pub(super) runner_wall_ms: u64,
    pub(super) runner_polish_calls: usize,
    pub(super) direct_exec: ExecMeta,
    pub(super) runner_exec: ExecMeta,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarnessJson {
    bound_address: String,
    dummy_key_marker: String,
    cases: Vec<CaseRunJson>,
}

fn locate_node_with_transform_types() -> Option<String> {
    let bin = std::env::var("AGENT_STUDIO_NODE_BIN").unwrap_or_else(|_| "node".to_string());
    let output = Command::new(&bin).arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let version = text.trim().trim_start_matches('v');
    let mut parts = version.split('.').filter_map(|p| p.parse::<u32>().ok());
    let major = parts.next()?;
    let minor = parts.next().unwrap_or(0);
    if major > 22 || (major == 22 && minor >= 7) {
        Some(bin)
    } else {
        None
    }
}

struct TempScriptDir(PathBuf);

impl TempScriptDir {
    fn create() -> std::io::Result<Self> {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("as-d7-polish-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("harness.mjs"), include_str!("polish-harness.mjs"))?;
        Ok(Self(dir))
    }
}

impl Drop for TempScriptDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) struct LoopbackRunResult {
    pub(super) scorecard: PolishScorecardReport,
    pub(super) raw_cases: Vec<CaseRunJson>,
    pub(super) stderr_text: String,
}

pub(super) fn run_loopback_harness(cases: &[PolishMockCase]) -> Option<LoopbackRunResult> {
    let node = locate_node_with_transform_types()?;
    let temp = TempScriptDir::create().ok()?;
    let src_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("src");
    let payload = serde_json::to_vec(&json!({ "cases": cases })).ok()?;

    let mut child = Command::new(&node)
        .arg("--experimental-transform-types")
        .arg("--no-warnings")
        .arg(temp.0.join("harness.mjs"))
        .arg(src_root.to_string_lossy().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;

    let write_ok = child.stdin.take().is_some_and(|mut stdin| {
        let ok = stdin.write_all(&payload).is_ok();
        drop(stdin);
        ok
    });
    if !write_ok {
        let _ = child.kill();
        return None;
    }
    let output = child.wait_with_output().ok()?;
    let stderr_text = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        let preview: String = stderr_text.chars().take(3000).collect();
        panic!(
            "loopback polish harness failed ({status}): {preview}",
            status = output.status
        );
    }
    let parsed: HarnessJson = serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
        let preview: String = stderr_text.chars().take(1000).collect();
        panic!("invalid loopback harness JSON: {e}; stderr={preview}")
    });
    assert_eq!(
        parsed.bound_address, "127.0.0.1",
        "mock server must bind loopback IPv4 only"
    );
    assert_eq!(
        parsed.cases.len(),
        cases.len(),
        "harness must return exactly one result per input case"
    );
    for case in &parsed.cases {
        assert!(
            case.direct_exec
                .paths
                .iter()
                .all(|p| p.ends_with("/chat/completions"))
                && case
                    .runner_exec
                    .paths
                    .iter()
                    .all(|p| p.ends_with("/chat/completions")),
            "all mock requests must hit normalized /chat/completions path"
        );
    }
    assert!(
        !stderr_text.contains(&parsed.dummy_key_marker),
        "kernel stderr must never log the API key (dummy marker found)"
    );
    let scorecard = score_cases(cases, &parsed.cases);
    Some(LoopbackRunResult {
        scorecard,
        raw_cases: parsed.cases,
        stderr_text,
    })
}
