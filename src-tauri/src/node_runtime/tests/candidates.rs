use super::*;

#[test]
fn unix_candidates_follow_exact_order_and_nvm_numeric_desc() {
    let mut host = FakeHost::unix("/home/dev");
    host.env = env_map(&[
        ("AGENT_STUDIO_NODE", "/opt/custom/node"),
        ("PATH", "/first/bin::/second/bin:"),
    ]);
    host.dirs.insert(
        "/home/dev/.nvm/versions/node".to_string(),
        vec![
            "v9.0.0".into(),
            "v24.9.0".into(),
            "v24.10.0".into(),
            "v24.10.2".into(),
            "v24.10.10".into(),
            "v100.0.0".into(),
            "v24.0.0-rc.1".into(),
            "v24.1".into(),
            "24.0.0".into(),
            "v24.x.0".into(),
            "not-a-version".into(),
        ],
    );
    let nvm = "/home/dev/.nvm/versions/node";
    assert_eq!(
        candidate_node_paths(&host),
        vec![
            "/opt/custom/node",
            "/first/bin/node",
            "/second/bin/node",
            &format!("{nvm}/v100.0.0/bin/node"),
            &format!("{nvm}/v24.10.10/bin/node"),
            &format!("{nvm}/v24.10.2/bin/node"),
            &format!("{nvm}/v24.10.0/bin/node"),
            &format!("{nvm}/v24.9.0/bin/node"),
            &format!("{nvm}/v9.0.0/bin/node"),
            "/home/dev/.local/bin/node",
            "/home/dev/.local/share/mise/shims/node",
            "/home/dev/.asdf/shims/node",
            "/home/dev/.volta/bin/node",
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ]
    );
}

#[test]
fn nvm_sort_is_deterministic_for_leading_zeros_and_arbitrary_precision() {
    let mut versions = vec![
        "v24.10.0".to_string(),
        "v024.10.0".to_string(),
        "v24.010.0".to_string(),
        "v99999999999999999999999999999999.0.0".to_string(),
        "v100000000000000000000.0.0".to_string(),
        "v24.10.1".to_string(),
    ];
    versions.sort();
    versions.sort_by(|a, b| compare_nvm_versions_desc(a, b));
    assert_eq!(
        versions,
        vec![
            "v99999999999999999999999999999999.0.0",
            "v100000000000000000000.0.0",
            "v24.10.1",
            "v024.10.0",
            "v24.010.0",
            "v24.10.0",
        ]
    );
    assert!(is_nvm_version_dir("v0.0.0"));
    assert!(!is_nvm_version_dir("v\u{0662}\u{0664}.0.0"));
    assert!(!is_nvm_version_dir("v24.0.0.1"));
    assert!(!is_nvm_version_dir("v24..0"));
}

#[test]
fn nvm_falls_through_old_versions_and_unreadable_dir() {
    let nvm = "/home/dev/.nvm/versions/node";
    let mut host = FakeHost::unix("/home/dev");
    host.dirs.insert(
        nvm.to_string(),
        vec!["v24.2.0".into(), "v22.9.0".into(), "v20.1.0".into()],
    );
    host.existing.extend([
        format!("{nvm}/v22.9.0/bin/node"),
        format!("{nvm}/v24.2.0/bin/node"),
        format!("{nvm}/v20.1.0/bin/node"),
    ]);
    host.versions = HashMap::from([
        (format!("{nvm}/v22.9.0/bin/node"), 22),
        (format!("{nvm}/v24.2.0/bin/node"), 24),
    ]);
    assert_eq!(
        find_node24_with(&host).as_deref(),
        Ok(format!("{nvm}/v24.2.0/bin/node").as_str())
    );

    let mut unreadable = FakeHost::unix("/home/dev");
    unreadable.existing.extend([
        "/home/dev/.nvm/versions/node".to_string(),
        "/opt/homebrew/bin/node".to_string(),
    ]);
    unreadable
        .versions
        .insert("/opt/homebrew/bin/node".to_string(), 24);
    assert_eq!(
        find_node24_with(&unreadable).as_deref(),
        Ok("/opt/homebrew/bin/node")
    );
}

#[test]
fn explicit_node_falls_through_when_old_missing_or_whitespace() {
    for explicit in ["/opt/node22/bin/node", "/missing/node", "   "] {
        let mut host = FakeHost::unix("/home/dev");
        host.env = env_map(&[("AGENT_STUDIO_NODE", explicit), ("PATH", "/opt/node24/bin")]);
        host.existing.extend([
            "/opt/node22/bin/node".to_string(),
            "/opt/node24/bin/node".to_string(),
        ]);
        host.versions = HashMap::from([
            ("/opt/node22/bin/node".to_string(), 22),
            ("/opt/node24/bin/node".to_string(), 24),
        ]);
        assert_eq!(
            find_node24_with(&host).as_deref(),
            Ok("/opt/node24/bin/node"),
            "{explicit:?}"
        );
    }
}

#[test]
fn duplicate_explicit_and_path_candidate_is_probed_once() {
    let mut host = FakeHost::unix("/home/dev");
    host.env = env_map(&[
        ("AGENT_STUDIO_NODE", "/opt/node/bin/node"),
        ("PATH", "/opt/node/./bin/:/opt/node/bin"),
    ]);
    host.existing.insert("/opt/node/bin/node".to_string());
    host.versions.insert("/opt/node/bin/node".to_string(), 22);
    assert!(find_node24_with(&host).is_err());
    assert_eq!(*host.probed.borrow(), vec!["/opt/node/bin/node"]);
}

#[test]
fn unset_or_empty_path_emits_no_spurious_candidates() {
    let mut unix = FakeHost::unix("/home/dev");
    assert_eq!(candidate_node_paths(&unix)[0], "/home/dev/.local/bin/node");
    unix.env.insert("PATH".to_string(), String::new());
    assert_eq!(candidate_node_paths(&unix)[0], "/home/dev/.local/bin/node");

    let mut windows = FakeHost::windows(r"C:\Users\dev");
    assert_eq!(
        candidate_node_paths(&windows)[0],
        r"C:\Program Files\nodejs\node.exe"
    );
    windows.env.insert("PATH".to_string(), String::new());
    assert_eq!(
        candidate_node_paths(&windows)[0],
        r"C:\Program Files\nodejs\node.exe"
    );
}

#[test]
fn windows_candidates_match_node_runtime_order_and_fallbacks() {
    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.env = env_map(&[
        ("AGENT_STUDIO_NODE", r"D:\tools\node.exe"),
        ("PATH", r"C:\a;C:\b"),
        ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        ("NVM_SYMLINK", r"C:\nvm4w\nodejs"),
        ("NVM_HOME", r"C:\nvm4w"),
    ]);
    assert_eq!(
        candidate_node_paths(&host),
        vec![
            r"D:\tools\node.exe",
            r"C:\a\node.exe",
            r"C:\b\node.exe",
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Program Files (x86)\nodejs\node.exe",
            r"C:\Users\dev\AppData\Local\Programs\nodejs\node.exe",
            r"C:\Users\dev\AppData\Local\Volta\bin\node.exe",
            r"C:\Users\dev\AppData\Local\Microsoft\WinGet\Links\node.exe",
            r"C:\Users\dev\AppData\Roaming\nvm\current\node.exe",
            r"C:\Users\dev\scoop\shims\node.exe",
            r"C:\Users\dev\scoop\apps\nodejs\current\node.exe",
            r"C:\Users\dev\.fnm\aliases\default\node.exe",
            r"C:\nvm4w\nodejs\node.exe",
            r"C:\nvm4w\current\node.exe",
            "node.exe",
            "node",
        ]
    );
}

#[test]
fn windows_nullish_vs_truthy_env_fallbacks_match_js() {
    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.env = env_map(&[
        ("AGENT_STUDIO_NODE", ""),
        ("ProgramFiles", ""),
        ("ProgramFiles(x86)", ""),
        ("LOCALAPPDATA", ""),
        ("APPDATA", r"D:\Roaming"),
        ("NVM_SYMLINK", ""),
        ("NVM_HOME", ""),
    ]);
    let candidates = candidate_node_paths(&host);
    assert_eq!(candidates[0], r"nodejs\node.exe");
    assert_eq!(candidates[1], r"Programs\nodejs\node.exe");
    assert_eq!(candidates[2], r"Volta\bin\node.exe");
    assert_eq!(candidates[3], r"Microsoft\WinGet\Links\node.exe");
    assert_eq!(candidates[4], r"D:\Roaming\nvm\current\node.exe");
    assert!(!candidates.iter().any(|path| path.contains("x86")));
    assert_eq!(candidates.last().map(String::as_str), Some("node"));
}

#[test]
fn windows_where_is_lazy_deduped_case_insensitively_and_ordered_last() {
    let mut fast = FakeHost::windows(r"C:\Users\dev");
    fast.env = env_map(&[("AGENT_STUDIO_NODE", r"D:\node\node.exe")]);
    fast.existing.insert(r"D:\node\node.exe".to_string());
    fast.versions.insert(r"D:\node\node.exe".to_string(), 24);
    assert_eq!(find_node24_with(&fast).as_deref(), Ok(r"D:\node\node.exe"));
    assert_eq!(fast.where_calls.get(), 0);

    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.env = env_map(&[("PATH", r"C:\Node")]);
    host.existing.extend([
        r"C:\Node\node.exe".to_string(),
        r"C:\WHERE\node.exe".to_string(),
    ]);
    host.where_results = vec![r"c:\node\node.exe".into(), r"C:\WHERE\node.exe".into()];
    host.versions = HashMap::from([
        (r"C:\Node\node.exe".to_string(), 20),
        (r"C:\WHERE\node.exe".to_string(), 24),
    ]);
    assert_eq!(find_node24_with(&host).as_deref(), Ok(r"C:\WHERE\node.exe"));
    assert_eq!(host.where_calls.get(), 1);
    let probed = host.probed.borrow();
    assert_eq!(
        probed
            .iter()
            .filter(|path| path.eq_ignore_ascii_case(r"C:\Node\node.exe"))
            .count(),
        1
    );
    assert_eq!(
        probed.last().map(String::as_str),
        Some(r"C:\WHERE\node.exe")
    );
}

#[test]
fn windows_skips_batch_script_candidates() {
    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.env = env_map(&[("AGENT_STUDIO_NODE", r"C:\shim\node.CMD")]);
    host.existing.insert(r"C:\shim\node.CMD".to_string());
    host.versions = HashMap::from([
        (r"C:\shim\node.CMD".to_string(), 24),
        (r"C:\Program Files\nodejs\node.exe".to_string(), 24),
    ]);
    host.existing
        .insert(r"C:\Program Files\nodejs\node.exe".to_string());
    assert_eq!(
        find_node24_with(&host).as_deref(),
        Ok(r"C:\Program Files\nodejs\node.exe")
    );
    assert!(!host.probed.borrow().iter().any(|p| p.ends_with(".CMD")));
}

#[test]
fn unix_dedup_is_case_sensitive_and_skips_old_versions() {
    let mut host = FakeHost::unix("/home/dev");
    host.env = env_map(&[("PATH", "/a:/A:/a")]);
    host.existing
        .extend(["/a/node".to_string(), "/A/node".to_string()]);
    host.versions = HashMap::from([("/a/node".to_string(), 22), ("/A/node".to_string(), 25)]);
    assert_eq!(find_node24_with(&host).as_deref(), Ok("/A/node"));
    assert_eq!(*host.probed.borrow(), vec!["/a/node", "/A/node"]);
}

#[test]
fn path_like_candidates_require_existence_but_bare_names_do_not() {
    for path_like in [
        "/usr/bin/node",
        r"C:\node\node.exe",
        "relative/node",
        r"rel\node",
        r"\root\node",
    ] {
        assert!(requires_existing_path(path_like), "{path_like}");
    }
    for bare in ["node", "node.exe", "C:node.exe"] {
        assert!(!requires_existing_path(bare), "{bare}");
    }
    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.env = env_map(&[("PATH", "/missing/bin")]);
    host.versions.insert("node".to_string(), 24);
    assert_eq!(find_node24_with(&host).as_deref(), Ok("node"));
    assert!(!host.probed.borrow().iter().any(|p| p.contains('/')));
}

#[test]
fn missing_node_returns_exact_electron_error_message() {
    let error = find_node24_with(&FakeHost::unix("/home/dev")).unwrap_err();
    assert_eq!(
        error,
        "Agent Studio requires Node.js 24+ to run its local kernel. Install Node 24 or set AGENT_STUDIO_NODE."
    );
}

#[test]
fn parse_node_major_handles_boundaries_and_rejects_garbage() {
    let accepted = [
        ("24\n", 24),
        ("24\r\n", 24),
        ("  25  ", 25),
        ("\u{FEFF}24\n", 24),
        ("24.0", 24),
        ("+24", 24),
        ("24e0", 24),
        ("23", 23),
        ("1e1", 10),
        ("4294967294", u32::MAX - 1),
        ("4294967295", u32::MAX),
        ("4294967296", u32::MAX),
    ];
    for (input, expected) in accepted {
        assert_eq!(parse_node_major(input), expected, "{input:?}");
    }
    for input in [
        "",
        "   ",
        "v24",
        "24.1.0",
        "24abc",
        "NaN",
        "Infinity",
        "1e309",
        "-5",
        "-0",
        "22.0.0",
        "24\n25",
        "0x18",
        "24.5",
        "\u{0085}24",
    ] {
        assert_eq!(parse_node_major(input), 0, "{input:?}");
    }
}

#[test]
fn parse_where_output_trims_bom_crlf_and_keeps_only_exe() {
    let stdout = "\u{FEFF}C:\\Node\\node.exe\r\n\r\n  C:\\Shim\\node.cmd  \nC:\\Other\\NODE.EXE\nC:\\中文 用户\\node.bat\n";
    assert_eq!(
        parse_where_output(stdout),
        vec![r"C:\Node\node.exe", r"C:\Other\NODE.EXE"]
    );
}

#[test]
fn taskkill_args_guard_invalid_and_own_pid() {
    assert_eq!(taskkill_args(0), None);
    assert_eq!(taskkill_args(1), None);
    assert_eq!(taskkill_args(std::process::id()), None);
    let pid = std::process::id().wrapping_add(1);
    assert_eq!(
        taskkill_args(pid),
        Some(["/pid".into(), pid.to_string(), "/T".into(), "/F".into()])
    );
}
