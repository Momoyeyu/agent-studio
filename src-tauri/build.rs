use std::path::Path;

const STABLE_ID: &str = "dev.agentstudio.app";
const BETA_ID: &str = "dev.agentstudio.app.beta";

fn main() {
    println!("cargo:rerun-if-changed=../package.json");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=tauri.beta.conf.json");
    println!("cargo:rerun-if-env-changed=AGENT_STUDIO_CHANNEL");
    println!("cargo:rerun-if-env-changed=AGENT_STUDIO_BUILD_SHA");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    assert_channel_matches_identifier();
    tauri_build::build()
}

// Prevents hybrid builds where Rust (`AGENT_STUDIO_CHANNEL`) and the Tauri bundle identity
// (`identifier`, switched via `tauri.beta.conf.json`) disagree, which would break Stable/Beta
// data and single-instance isolation.
fn assert_channel_matches_identifier() {
    let channel = std::env::var("AGENT_STUDIO_CHANNEL").unwrap_or_default();
    let is_beta = channel.trim().eq_ignore_ascii_case("beta");
    let mut config = read_json(Path::new("tauri.conf.json"));
    if let Ok(overlay) = std::env::var("TAURI_CONFIG") {
        let overlay = read_json_text(&overlay, "TAURI_CONFIG");
        merge_json(&mut config, overlay);
    }
    let identifier = config
        .get("identifier")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let identifier_is_beta = identifier == BETA_ID;
    if identifier != STABLE_ID && !identifier_is_beta {
        panic!(
            "unexpected Tauri identifier `{identifier}` (expected `{STABLE_ID}` or `{BETA_ID}`)"
        );
    }
    if is_beta != identifier_is_beta {
        panic!(
            "release channel mismatch: AGENT_STUDIO_CHANNEL beta={is_beta} but Tauri identifier is `{identifier}`; \
             build Beta with AGENT_STUDIO_CHANNEL=beta and `--config src-tauri/tauri.beta.conf.json` together"
        );
    }
}

fn read_json(path: &Path) -> serde_json::Value {
    let text = std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
    read_json_text(&text, &path.display().to_string())
}

fn read_json_text(text: &str, label: &str) -> serde_json::Value {
    serde_json::from_str(text).unwrap_or_else(|error| panic!("invalid JSON in {label}: {error}"))
}

fn merge_json(base: &mut serde_json::Value, overlay: serde_json::Value) {
    match (base, overlay) {
        (serde_json::Value::Object(base_map), serde_json::Value::Object(overlay_map)) => {
            for (key, value) in overlay_map {
                match base_map.get_mut(&key) {
                    Some(existing) if !value.is_null() => merge_json(existing, value),
                    _ => {
                        base_map.insert(key, value);
                    }
                }
            }
        }
        (base_slot, overlay_value) => *base_slot = overlay_value,
    }
}
