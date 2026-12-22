use super::*;
use std::collections::HashSet;

fn entries(pairs: &[(&str, &str)]) -> EnvEntries {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
        .collect()
}

fn get<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
}

#[test]
fn key_sets_match_contract_counts_and_uniqueness() {
    let host: HashSet<&str> = HOST_CLI_SESSION_ENV_KEYS.into_iter().collect();
    let node: HashSet<&str> = AGENT_STUDIO_NODE_ENV_KEYS.into_iter().collect();
    assert_eq!(host.len(), 106);
    assert_eq!(node.len(), 7);
    assert!(host.is_disjoint(&node));
}

#[test]
fn strips_exact_keys_case_insensitively_and_preserves_user_config() {
    let input = entries(&[
        ("claude_code_child_session", "1"),
        ("Kimi_Code_Session_Id", "secret"),
        ("AGENT_STUDIO_TOKEN", "tok"),
        ("agent_studio_url", "http://127.0.0.1:1"),
        ("NO_COLOR", ""),
        ("NODE_DISABLE_COLORS", "0"),
        ("TMUX", "/tmp/tmux"),
        ("WT_SESSION", "guid"),
        ("CLAUDE_CONFIG_DIR", "/keep/claude"),
        ("CLAUDE_CODE_AUTO_MODE_MODEL", "keep-model"),
        ("CODEX_HOME", "/keep/codex"),
        ("KIMI_CODE_HOME", "/keep/kimi"),
        ("ANTHROPIC_API_KEY", "keep-key"),
        ("TERM", "xterm-256color"),
        ("COLORTERM", "truecolor"),
        ("AGENT_STUDIO_NO_RESTORE", "1"),
        ("AGENT_STUDIO_NODE", "/opt/node"),
    ]);
    let cleaned = sanitize_inherited_env(&input, false);
    let keys: Vec<&str> = cleaned.iter().map(|(key, _)| key.as_str()).collect();
    assert_eq!(
        keys,
        vec![
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_CODE_AUTO_MODE_MODEL",
            "CODEX_HOME",
            "KIMI_CODE_HOME",
            "ANTHROPIC_API_KEY",
            "TERM",
            "COLORTERM",
            "AGENT_STUDIO_NO_RESTORE",
            "AGENT_STUDIO_NODE",
        ]
    );
    let strict = sanitize_inherited_env(&input, true);
    assert!(!strict
        .iter()
        .any(|(key, _)| key.starts_with("AGENT_STUDIO_")));
}

#[test]
fn color_disabling_values_follow_exact_rules() {
    let input = entries(&[
        ("CLICOLOR", " 0 "),
        ("clicolor_force", "0"),
        ("FORCE_COLOR", "FALSE"),
        ("CLICOLOR_FORCE", "1"),
        ("FORCE_COLOR", "1"),
    ]);
    let cleaned = sanitize_inherited_env(&input, false);
    assert_eq!(get(&cleaned, "CLICOLOR"), None);
    assert_eq!(get(&cleaned, "clicolor_force"), None);
    assert_eq!(get(&cleaned, "FORCE_COLOR"), Some("1"));
    assert_eq!(get(&cleaned, "CLICOLOR_FORCE"), Some("1"));
}

#[test]
fn loopback_proxy_detection_matches_whatwg_table() {
    let loopback = [
        "http://127.0.0.1:7890",
        "127.0.0.1:7890",
        "127.255.255.254:80",
        "127.1",
        "0x7f000001",
        "2130706433",
        "localhost:8080",
        "LOCALHOST.:8080",
        "http://localhost.:8080",
        "::1",
        "[::1]",
        "[::1]:1080",
        "::1:1080",
        "0:0:0:0:0:0:0:1",
        "[0:0:0:0:0:0:0:1]:8080",
        "socks5://[::1]:1080",
    ];
    for value in loopback {
        assert!(is_loopback_proxy_value(value), "{value}");
    }
    let remote_or_invalid = [
        "",
        "   ",
        "http://127.0.0.1:99999",
        "http://127.0.0.999:80",
        "localhost..",
        "http://localhost.evil.example:8080",
        "http://[::ffff:127.0.0.1]:8080",
        "http://proxy.corp.example:8080",
        "not a valid url",
    ];
    for value in remote_or_invalid {
        assert!(!is_loopback_proxy_value(value), "{value}");
    }
}

#[test]
fn proxy_stripping_is_case_insensitive_and_keeps_remote_proxies() {
    let input = entries(&[
        ("HTTP_PROXY", "http://127.0.0.1:7890"),
        ("https_proxy", "http://localhost:7890"),
        ("All_Proxy", "http://proxy.example.com:8080"),
        ("NO_PROXY", "example.com"),
    ]);
    let cleaned = sanitize_inherited_env(&input, false);
    assert_eq!(get(&cleaned, "HTTP_PROXY"), None);
    assert_eq!(get(&cleaned, "https_proxy"), None);
    assert_eq!(
        get(&cleaned, "All_Proxy"),
        Some("http://proxy.example.com:8080")
    );
    assert_eq!(get(&cleaned, "NO_PROXY"), Some("example.com"));
}

#[test]
fn no_proxy_merge_respects_platform_key_semantics_and_wildcard() {
    let merged = with_loopback_no_proxy(&entries(&[("no_proxy", "Example.com, example.com")]));
    assert_eq!(
        lookup_key(&merged, "NO_PROXY"),
        Some("Example.com,example.com,127.0.0.1,localhost,::1,[::1]")
    );
    assert_eq!(
        lookup_key(&merged, "no_proxy"),
        lookup_key(&merged, "NO_PROXY")
    );

    let wildcard = with_loopback_no_proxy(&entries(&[("NO_PROXY", "*")]));
    assert_eq!(lookup_key(&wildcard, "NO_PROXY"), Some("*"));
    assert_eq!(lookup_key(&wildcard, "no_proxy"), Some("*"));

    // Unix can carry distinct values for both spellings. Windows has a single
    // case-insensitive variable, including when supplied in mixed case.
    #[cfg(windows)]
    {
        let mixed = with_loopback_no_proxy(&entries(&[("No_Proxy", "corp")]));
        assert_eq!(mixed.len(), 1);
        assert_eq!(
            lookup_key(&mixed, "NO_PROXY"),
            Some("corp,127.0.0.1,localhost,::1,[::1]")
        );
    }
    #[cfg(not(windows))]
    {
        let empty_upper =
            with_loopback_no_proxy(&entries(&[("NO_PROXY", ""), ("no_proxy", "corp")]));
        assert_eq!(
            lookup_key(&empty_upper, "NO_PROXY"),
            Some("127.0.0.1,localhost,::1,[::1]")
        );
        assert_eq!(
            lookup_key(&empty_upper, "no_proxy"),
            Some("corp,127.0.0.1,localhost,::1,[::1]")
        );
    }
    let none = with_loopback_no_proxy(&[]);
    assert_eq!(
        lookup_key(&none, "NO_PROXY"),
        Some("127.0.0.1,localhost,::1,[::1]")
    );
}

#[test]
fn kernel_env_sets_explicit_vars_after_sanitizing() {
    let base = entries(&[
        ("AGENT_STUDIO_TOKEN", "leak"),
        ("HTTP_PROXY", "http://127.0.0.1:7890"),
        ("AGENT_STUDIO_SKILL_HOME", "/keep/skill-home"),
        ("AGENT_STUDIO_MASTER_TOKEN", "stale"),
    ]);
    let env = build_kernel_env(
        &base,
        &"a".repeat(64),
        "/tmp/iso/studio.db",
        Some("/tmp/iso"),
    );
    assert_eq!(get(&env, "AGENT_STUDIO_TOKEN"), None);
    assert_eq!(get(&env, "HTTP_PROXY"), None);
    assert_eq!(
        get(&env, "AGENT_STUDIO_SKILL_HOME"),
        Some("/keep/skill-home")
    );
    assert_eq!(
        get(&env, "AGENT_STUDIO_MASTER_TOKEN"),
        Some("a".repeat(64).as_str())
    );
    assert_eq!(get(&env, "AGENT_STUDIO_DB"), Some("/tmp/iso/studio.db"));
    assert_eq!(get(&env, "AGENT_STUDIO_HOME"), Some("/tmp/iso"));
    assert_eq!(
        lookup_key(&env, "NO_PROXY"),
        Some("127.0.0.1,localhost,::1,[::1]")
    );
}

#[test]
fn explicit_vars_override_any_earlier_case_variant_last() {
    let base = entries(&[
        ("AGENT_STUDIO_MASTER_TOKEN", "stale-1"),
        ("agent_studio_master_token", "stale-2"),
    ]);
    let env = build_kernel_env(&base, "fresh", "/tmp/db", None);
    let matching: Vec<&str> = env
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("AGENT_STUDIO_MASTER_TOKEN"))
        .map(|(_, value)| value.as_str())
        .collect();
    assert_eq!(matching.last(), Some(&"fresh"));
    if cfg!(windows) {
        assert_eq!(matching.len(), 1);
    }
}
