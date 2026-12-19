pub type EnvEntries = Vec<(String, String)>;

const HOST_CLI_SESSION_ENV_KEYS: [&str; 106] = [
    "NO_COLOR",
    "NODE_DISABLE_COLORS",
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_STARTER_SAVES_NOTHING",
    "CLAUDE_CODE_SKIP_PROMPT_HISTORY",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_PARENT_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_AUTO_MODE_SERVER",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_AGENT_SDK_CLIENT_APP",
    "CLAUDE_PID",
    "CLAUDE_PROJECT_UUID",
    "GEMINI_CLI",
    "GEMINI_CLI_IDE_SERVER_PORT",
    "GEMINI_CLI_IDE_WORKSPACE_PATH",
    "GEMINI_CLI_IDE_AUTH_TOKEN",
    "GEMINI_CLI_IDE_PID",
    "GEMINI_CLI_IDE_SERVER_STDIO_ARGS",
    "GEMINI_CLI_IDE_SERVER_STDIO_COMMAND",
    "GEMINI_CLI_SURFACE",
    "GEMINI_CLI_WORKTREE_HANDLED",
    "GEMINI_PTY_INFO",
    "GEMINI_SANDBOX",
    "SANDBOX",
    "SANDBOX_ENV",
    "SANDBOX_FLAGS",
    "SANDBOX_MOUNTS",
    "SANDBOX_PORTS",
    "SANDBOX_SET_UID_GID",
    "SHPOOL_SESSION_NAME",
    "GEMINI_SESSION_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
    "CODEX_NETWORK_PROXY_ACTIVE",
    "CODEX_NON_INTERACTIVE",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    "CODEX_SNAPSHOT_SOURCE",
    "CODEX_EXEC_SERVER_URL",
    "CODEX_MCP_PROTOCOL_VERSION",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "KIMI_SESSION_ID",
    "KIMI_CODE_SESSION_ID",
    "KIMI_CODE_WORKSPACE_ID",
    "KIMI_CODE_DEV_SERVER",
    "KIMI_CODE_PLATFORM_ID",
    "KIMI_CODE_SSH_ASKPASS_PORT",
    "KIMI_CODE_SSH_ASKPASS_TOKEN",
    "KIMI_CODE_SESSION_LOCK",
    "KIMI_CODE_SWARM",
    "KIMI_CLI_SESSION_ID",
    "QWEN_CODE",
    "QWEN_CODE_CLI",
    "QWEN_CODE_AGENT_ID",
    "QWEN_CODE_ENTRYPOINT",
    "QWEN_CODE_PROMPT_ID",
    "QWEN_CODE_LAUNCHER_PID",
    "QWEN_CODE_RELAUNCH_ARGS",
    "QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN",
    "QWEN_CODE_HOOK_APPROVALS_PATH",
    "QWEN_CODE_MCP_APPROVALS_PATH",
    "QWEN_HOOK_COMMAND_ENV",
    "QWEN_HOSTED_HARNESS_INSTANCE_ID",
    "QWEN_CODE_DESKTOP",
    "QWEN_CODE_IDE_SERVER_PORT",
    "QWEN_CODE_IDE_SERVER_STDIO_ARGS",
    "QWEN_CODE_IDE_SERVER_STDIO_COMMAND",
    "QWEN_CODE_IDE_WORKSPACE_PATH",
    "QWEN_CODE_SESSION_ID",
    "QWEN_SANDBOX",
    "OPENCODE",
    "OPENCODE_CLIENT",
    "OPENCODE_SESSION_ID",
    "OPENCODE_PID",
    "OPENCODE_EDITOR_SSE_PORT",
    "OPENCODE_WORKSPACE_ID",
    "OPENCODE_AUTO_SHARE",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_PROJECT_ID",
    "ANTIGRAVITY_CONTROL_OUT",
    "ANTIGRAVITY_CSRF_TOKEN",
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_SIDECAR_UI_TOKEN",
    "ANTIGRAVITY_SIDECAR_WEB_PORT",
    "ANTIGRAVITY_EDITOR_READY",
    "ANTIGRAVITY_EXTENSION_ACTIVATED",
    "ANTIGRAVITY_EXTENSION_START",
    "ANTIGRAVITY_AGENTAPI_EXE",
    "ANTIGRAVITY_PERM_GRANTS",
    "ANTIGRAVITY_SOURCE_METADATA",
    "AGY_CLI_SWARM_BEE",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "WT_SESSION",
    "WT_PROFILE_ID",
];

const AGENT_STUDIO_NODE_ENV_KEYS: [&str; 7] = [
    "AGENT_STUDIO_NODE_ID",
    "AGENT_STUDIO_TASK_ID",
    "AGENT_STUDIO_PARENT_ID",
    "AGENT_STUDIO_ROLE",
    "AGENT_STUDIO_NAME",
    "AGENT_STUDIO_TOKEN",
    "AGENT_STUDIO_URL",
];

const PROXY_ENV_KEYS: [&str; 3] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
const LOOPBACK_NO_PROXY_ENTRIES: [&str; 4] = ["127.0.0.1", "localhost", "::1", "[::1]"];
const IPV6_LOOPBACK_LONG: &str = "0:0:0:0:0:0:0:1";

pub fn current_process_env() -> EnvEntries {
    std::env::vars_os()
        .map(|(key, value)| {
            (
                key.to_string_lossy().into_owned(),
                value.to_string_lossy().into_owned(),
            )
        })
        .collect()
}

pub fn sanitize_inherited_env(
    entries: &[(String, String)],
    all_agent_studio_keys: bool,
) -> EnvEntries {
    entries
        .iter()
        .filter(|(key, value)| {
            let upper = key.to_uppercase();
            if contains_key(&HOST_CLI_SESSION_ENV_KEYS, &upper) {
                return false;
            }
            if is_color_disabling_value(&upper, value) {
                return false;
            }
            if contains_key(&AGENT_STUDIO_NODE_ENV_KEYS, &upper) {
                return false;
            }
            if all_agent_studio_keys && upper.starts_with("AGENT_STUDIO_") {
                return false;
            }
            !(contains_key(&PROXY_ENV_KEYS, &upper) && is_loopback_proxy_value(value))
        })
        .cloned()
        .collect()
}

pub fn with_loopback_no_proxy(entries: &[(String, String)]) -> EnvEntries {
    let original_upper = lookup_key(entries, "NO_PROXY").map(str::to_string);
    let original_lower = lookup_key(entries, "no_proxy").map(str::to_string);
    let mut next = entries.to_vec();
    for key in ["NO_PROXY", "no_proxy"] {
        let raw = lookup_key(&next, key)
            .map(str::to_string)
            .or_else(|| original_upper.clone())
            .or_else(|| original_lower.clone())
            .unwrap_or_default();
        set_key(&mut next, key, merge_no_proxy(&raw));
    }
    next
}

pub fn build_kernel_env(
    base: &[(String, String)],
    master_token: &str,
    db_path: &str,
    studio_home: Option<&str>,
) -> EnvEntries {
    let mut env = sanitize_inherited_env(&with_loopback_no_proxy(base), false);
    set_key(
        &mut env,
        "AGENT_STUDIO_MASTER_TOKEN",
        master_token.to_string(),
    );
    set_key(&mut env, "AGENT_STUDIO_DB", db_path.to_string());
    if let Some(home) = studio_home.filter(|home| !home.is_empty()) {
        set_key(&mut env, "AGENT_STUDIO_HOME", home.to_string());
    }
    env
}

fn contains_key(list: &[&str], upper_key: &str) -> bool {
    list.contains(&upper_key)
}

fn is_color_disabling_value(upper_key: &str, value: &str) -> bool {
    let normalized = crate::node_runtime::trim_js_whitespace(value).to_lowercase();
    if upper_key == "CLICOLOR" || upper_key == "CLICOLOR_FORCE" {
        return normalized == "0";
    }
    if upper_key == "FORCE_COLOR" {
        return normalized == "0" || normalized == "false";
    }
    false
}

fn merge_no_proxy(raw: &str) -> String {
    let mut entries: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_string)
        .collect();
    let mut seen: Vec<String> = entries.iter().map(|entry| entry.to_lowercase()).collect();
    if !seen.iter().any(|entry| entry == "*") {
        for host in LOOPBACK_NO_PROXY_ENTRIES {
            if !seen.iter().any(|entry| entry == host) {
                entries.push(host.to_string());
                seen.push(host.to_string());
            }
        }
    }
    entries.join(",")
}

fn keys_match(name: &str, key: &str) -> bool {
    if cfg!(windows) {
        return name.eq_ignore_ascii_case(key);
    }
    name == key
}

fn lookup_key<'a>(entries: &'a [(String, String)], key: &str) -> Option<&'a str> {
    entries
        .iter()
        .find(|(name, _)| keys_match(name, key))
        .map(|(_, value)| value.as_str())
}

// Removes any previous entry (all case variants on Windows, where `Command::envs` is
// last-write-wins case-insensitively) and appends the new value last.
fn set_key(entries: &mut EnvEntries, key: &str, value: String) {
    entries.retain(|(name, _)| !keys_match(name, key));
    entries.push((key.to_string(), value));
}

pub fn is_loopback_proxy_value(raw: &str) -> bool {
    let trimmed = crate::node_runtime::trim_js_whitespace(raw);
    if trimmed.is_empty() {
        return false;
    }
    if is_bare_ipv6_loopback(trimmed) {
        return true;
    }
    let candidate = if has_scheme(trimmed) {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let Ok(parsed) = url::Url::parse(&candidate) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    host == "localhost" || host == "::1" || host == IPV6_LOOPBACK_LONG || is_ipv4_loopback(host)
}

fn is_bare_ipv6_loopback(trimmed: &str) -> bool {
    let rest = trimmed.strip_prefix('[').unwrap_or(trimmed);
    let long = IPV6_LOOPBACK_LONG.as_bytes();
    let bytes = rest.as_bytes();
    let rest = if bytes.len() >= long.len() && bytes[..long.len()].eq_ignore_ascii_case(long) {
        &rest[long.len()..]
    } else if let Some(after) = rest.strip_prefix("::1") {
        after
    } else {
        return false;
    };
    let rest = rest.strip_prefix(']').unwrap_or(rest);
    if rest.is_empty() {
        return true;
    }
    let Some(port) = rest.strip_prefix(':') else {
        return false;
    };
    !port.is_empty() && port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit())
}

fn has_scheme(value: &str) -> bool {
    let Some(index) = value.find("://") else {
        return false;
    };
    let mut bytes = value[..index].bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-'))
}

fn is_ipv4_loopback(host: &str) -> bool {
    let mut parts = host.split('.');
    let Some(first) = parts.next() else {
        return false;
    };
    if first != "127" {
        return false;
    }
    let mut count = 0;
    for part in parts {
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
        count += 1;
    }
    count == 3
}

#[cfg(test)]
mod tests;
