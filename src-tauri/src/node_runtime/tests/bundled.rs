use super::*;

const MAC_RESOURCES: &str = "/Applications/Agent Studio 中文.app/Contents/Resources";
const MAC_BUNDLED: &str =
    "/Applications/Agent Studio 中文.app/Contents/Resources/runtime/node/bin/node";
const WIN_RESOURCES: &str = r"\\?\C:\Users\中文 用户\AppData\Local\Agent Studio";
const WIN_BUNDLED_BIN: &str =
    r"\\?\C:\Users\中文 用户\AppData\Local\Agent Studio\runtime\node\bin\node.exe";
const WIN_BUNDLED_ROOT: &str =
    r"\\?\C:\Users\中文 用户\AppData\Local\Agent Studio\runtime\node\node.exe";

#[test]
fn unix_order_is_explicit_then_bundled_then_path_then_system() {
    let mut host = FakeHost::unix("/home/dev");
    host.env = env_map(&[
        ("AGENT_STUDIO_NODE", "/opt/custom/node"),
        ("PATH", "/first/bin:/second/bin"),
    ]);
    host.resource_dir = Some(format!("{MAC_RESOURCES}/"));
    host.existing.extend([
        "/opt/custom/node".to_string(),
        MAC_BUNDLED.to_string(),
        "/first/bin/node".to_string(),
    ]);
    host.versions = HashMap::from([
        ("/opt/custom/node".to_string(), 24),
        (MAC_BUNDLED.to_string(), 24),
        ("/first/bin/node".to_string(), 25),
    ]);

    let candidates = candidate_node_paths(&host);
    assert_eq!(
        &candidates[..4],
        [
            "/opt/custom/node",
            MAC_BUNDLED,
            "/first/bin/node",
            "/second/bin/node",
        ]
    );
    assert_eq!(candidates.last().map(String::as_str), Some("/usr/bin/node"));
    assert_eq!(find_node24_with(&host).as_deref(), Ok("/opt/custom/node"));

    host.env.remove("AGENT_STUDIO_NODE");
    assert_eq!(find_node24_with(&host).as_deref(), Ok(MAC_BUNDLED));
    assert_eq!(*host.probed.borrow(), vec!["/opt/custom/node", MAC_BUNDLED]);
}

#[test]
fn windows_joins_bundled_layouts_with_verbatim_unc_and_trailing_separators() {
    let cases = [
        (WIN_RESOURCES, WIN_BUNDLED_BIN, WIN_BUNDLED_ROOT),
        (
            &format!("{WIN_RESOURCES}\\"),
            WIN_BUNDLED_BIN,
            WIN_BUNDLED_ROOT,
        ),
        (
            r"C:\Program Files\Agent Studio/",
            r"C:\Program Files\Agent Studio\runtime\node\bin\node.exe",
            r"C:\Program Files\Agent Studio\runtime\node\node.exe",
        ),
        (
            "C:/Program Files (x86)/Agent Studio",
            r"C:\Program Files (x86)\Agent Studio\runtime\node\bin\node.exe",
            r"C:\Program Files (x86)\Agent Studio\runtime\node\node.exe",
        ),
        (
            r"\\server\share\Agent Studio",
            r"\\server\share\Agent Studio\runtime\node\bin\node.exe",
            r"\\server\share\Agent Studio\runtime\node\node.exe",
        ),
        (
            r"\\?\UNC\srv\share\Agent Studio",
            r"\\?\UNC\srv\share\Agent Studio\runtime\node\bin\node.exe",
            r"\\?\UNC\srv\share\Agent Studio\runtime\node\node.exe",
        ),
    ];
    for (resource_dir, bin_path, root_path) in cases {
        let mut host = FakeHost::windows(r"C:\Users\dev");
        host.env = env_map(&[("PATH", r"C:\path-bin")]);
        host.resource_dir = Some(resource_dir.to_string());
        let candidates = candidate_node_paths(&host);
        assert_eq!(
            &candidates[..3],
            [
                bin_path.to_string(),
                root_path.to_string(),
                r"C:\path-bin\node.exe".to_string(),
            ],
            "{resource_dir}"
        );
        assert!(!candidates[0].contains('/'), "{}", candidates[0]);
        assert!(!candidates[1].contains('/'), "{}", candidates[1]);
    }
}

#[test]
fn windows_explicit_beats_bundled_and_where_remains_lazy_last_resort() {
    let mut explicit = FakeHost::windows(r"C:\Users\dev");
    explicit.env = env_map(&[("AGENT_STUDIO_NODE", r"D:\tools\node.exe")]);
    explicit.resource_dir = Some(WIN_RESOURCES.to_string());
    explicit.existing.extend([
        r"D:\tools\node.exe".to_string(),
        WIN_BUNDLED_BIN.to_string(),
    ]);
    explicit.versions = HashMap::from([
        (r"D:\tools\node.exe".to_string(), 24),
        (WIN_BUNDLED_BIN.to_string(), 25),
    ]);
    assert_eq!(
        find_node24_with(&explicit).as_deref(),
        Ok(r"D:\tools\node.exe")
    );
    assert_eq!(*explicit.probed.borrow(), vec![r"D:\tools\node.exe"]);
    assert_eq!(explicit.where_calls.get(), 0);

    let mut last_resort = FakeHost::windows(r"C:\Users\dev");
    last_resort.env = env_map(&[("AGENT_STUDIO_NODE", ""), ("PATH", r"C:\old")]);
    last_resort.resource_dir = Some(WIN_RESOURCES.to_string());
    last_resort.existing.extend([
        WIN_BUNDLED_BIN.to_string(),
        r"C:\old\node.exe".to_string(),
        r"C:\WHERE\node.exe".to_string(),
    ]);
    last_resort.versions = HashMap::from([
        (WIN_BUNDLED_BIN.to_string(), 22),
        (r"C:\old\node.exe".to_string(), 20),
        (r"C:\WHERE\node.exe".to_string(), 24),
    ]);
    last_resort.where_results = vec![r"C:\WHERE\node.exe".into()];
    assert_eq!(
        find_node24_with(&last_resort).as_deref(),
        Ok(r"C:\WHERE\node.exe")
    );
    assert_eq!(
        *last_resort.probed.borrow(),
        vec![
            WIN_BUNDLED_BIN,
            r"C:\old\node.exe",
            "node.exe",
            "node",
            r"C:\WHERE\node.exe",
        ]
    );
    assert_eq!(last_resort.where_calls.get(), 1);
}

#[test]
fn windows_bundled_bin_wins_over_root_path_system_and_skips_where() {
    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.env = env_map(&[("PATH", r"C:\path-bin")]);
    host.resource_dir = Some(WIN_RESOURCES.to_string());
    host.existing.extend([
        WIN_BUNDLED_BIN.to_string(),
        WIN_BUNDLED_ROOT.to_string(),
        r"C:\path-bin\node.exe".to_string(),
        r"C:\Program Files\nodejs\node.exe".to_string(),
    ]);
    host.versions = HashMap::from([
        (WIN_BUNDLED_BIN.to_string(), 24),
        (WIN_BUNDLED_ROOT.to_string(), 26),
        (r"C:\path-bin\node.exe".to_string(), 25),
        (r"C:\Program Files\nodejs\node.exe".to_string(), 25),
    ]);
    host.where_results = vec![r"C:\where\node.exe".into()];

    assert_eq!(find_node24_with(&host).as_deref(), Ok(WIN_BUNDLED_BIN));
    assert_eq!(*host.probed.borrow(), vec![WIN_BUNDLED_BIN]);
    assert_eq!(host.where_calls.get(), 0);
}

#[test]
fn windows_root_layout_is_probed_only_when_bin_layout_is_missing_or_old() {
    for (bin_exists, bin_major) in [(false, 0), (true, 22)] {
        let mut host = FakeHost::windows(r"C:\Users\dev");
        host.env = env_map(&[("PATH", r"C:\path-bin")]);
        host.resource_dir = Some(WIN_RESOURCES.to_string());
        if bin_exists {
            host.existing.insert(WIN_BUNDLED_BIN.to_string());
            host.versions.insert(WIN_BUNDLED_BIN.to_string(), bin_major);
        }
        host.existing.extend([
            WIN_BUNDLED_ROOT.to_string(),
            r"C:\path-bin\node.exe".to_string(),
        ]);
        host.versions.insert(WIN_BUNDLED_ROOT.to_string(), 24);
        host.versions
            .insert(r"C:\path-bin\node.exe".to_string(), 25);

        assert_eq!(find_node24_with(&host).as_deref(), Ok(WIN_BUNDLED_ROOT));
        assert_eq!(host.where_calls.get(), 0);
        let probed = host.probed.borrow();
        if bin_exists {
            assert_eq!(*probed, vec![WIN_BUNDLED_BIN, WIN_BUNDLED_ROOT]);
        } else {
            assert_eq!(*probed, vec![WIN_BUNDLED_ROOT]);
        }
    }
}

#[test]
fn invalid_explicit_falls_through_to_bundled_before_path() {
    for explicit in ["/opt/node22/bin/node", "/missing/node", "   "] {
        let mut host = FakeHost::unix("/home/dev");
        host.env = env_map(&[("AGENT_STUDIO_NODE", explicit), ("PATH", "/path-bin")]);
        host.resource_dir = Some(MAC_RESOURCES.to_string());
        host.existing.extend([
            "/opt/node22/bin/node".to_string(),
            MAC_BUNDLED.to_string(),
            "/path-bin/node".to_string(),
        ]);
        host.versions = HashMap::from([
            ("/opt/node22/bin/node".to_string(), 22),
            (MAC_BUNDLED.to_string(), 24),
            ("/path-bin/node".to_string(), 25),
        ]);
        assert_eq!(
            find_node24_with(&host).as_deref(),
            Ok(MAC_BUNDLED),
            "{explicit:?}"
        );
        assert!(!host.probed.borrow().iter().any(|p| p == "/path-bin/node"));
    }

    for script in [r"C:\shim\node.CMD", r"C:\shim\node.BAT"] {
        let mut windows = FakeHost::windows(r"C:\Users\dev");
        windows.env = env_map(&[("AGENT_STUDIO_NODE", script)]);
        windows.resource_dir = Some(WIN_RESOURCES.to_string());
        windows
            .existing
            .extend([script.to_string(), WIN_BUNDLED_BIN.to_string()]);
        windows.versions.insert(WIN_BUNDLED_BIN.to_string(), 24);
        assert_eq!(find_node24_with(&windows).as_deref(), Ok(WIN_BUNDLED_BIN));
        assert_eq!(*windows.probed.borrow(), vec![WIN_BUNDLED_BIN]);
    }
}

#[test]
fn missing_old_or_unprobeable_bundled_falls_back_to_path_then_system() {
    for (bundled_exists, bundled_major) in [(false, 0), (true, 23), (true, 0)] {
        let mut with_path = FakeHost::unix("/home/dev");
        with_path.env = env_map(&[("PATH", "/path-bin")]);
        with_path.resource_dir = Some(MAC_RESOURCES.to_string());
        if bundled_exists {
            with_path.existing.insert(MAC_BUNDLED.to_string());
            with_path
                .versions
                .insert(MAC_BUNDLED.to_string(), bundled_major);
        }
        with_path.existing.insert("/path-bin/node".to_string());
        with_path.versions.insert("/path-bin/node".to_string(), 24);
        assert_eq!(
            find_node24_with(&with_path).as_deref(),
            Ok("/path-bin/node")
        );
        if !bundled_exists {
            assert_eq!(*with_path.probed.borrow(), vec!["/path-bin/node"]);
        }

        let mut system_only = FakeHost::windows(r"C:\Users\dev");
        system_only.resource_dir = Some(WIN_RESOURCES.to_string());
        if bundled_exists {
            system_only.existing.insert(WIN_BUNDLED_BIN.to_string());
            system_only
                .versions
                .insert(WIN_BUNDLED_BIN.to_string(), bundled_major);
        }
        system_only
            .existing
            .insert(r"C:\Program Files\nodejs\node.exe".to_string());
        system_only
            .versions
            .insert(r"C:\Program Files\nodejs\node.exe".to_string(), 24);
        assert_eq!(
            find_node24_with(&system_only).as_deref(),
            Ok(r"C:\Program Files\nodejs\node.exe")
        );
        assert_eq!(system_only.where_calls.get(), 0);
    }
}

#[test]
fn explicit_matching_bundled_is_probed_once() {
    let mut unix = FakeHost::unix("/home/dev");
    unix.env = env_map(&[("AGENT_STUDIO_NODE", MAC_BUNDLED), ("PATH", "/path-bin")]);
    unix.resource_dir = Some(MAC_RESOURCES.to_string());
    unix.existing
        .extend([MAC_BUNDLED.to_string(), "/path-bin/node".to_string()]);
    unix.versions = HashMap::from([
        (MAC_BUNDLED.to_string(), 22),
        ("/path-bin/node".to_string(), 24),
    ]);
    assert_eq!(find_node24_with(&unix).as_deref(), Ok("/path-bin/node"));
    assert_eq!(
        unix.probed
            .borrow()
            .iter()
            .filter(|path| path.as_str() == MAC_BUNDLED)
            .count(),
        1
    );

    let mut windows = FakeHost::windows(r"C:\Users\dev");
    windows.env = env_map(&[
        ("AGENT_STUDIO_NODE", &WIN_BUNDLED_BIN.to_uppercase()),
        ("PATH", r"C:\path-bin"),
    ]);
    windows.resource_dir = Some(WIN_RESOURCES.to_string());
    windows.existing.extend([
        WIN_BUNDLED_BIN.to_uppercase(),
        r"C:\path-bin\node.exe".to_string(),
    ]);
    windows.versions = HashMap::from([
        (WIN_BUNDLED_BIN.to_uppercase(), 22),
        (r"C:\path-bin\node.exe".to_string(), 24),
    ]);
    assert_eq!(
        find_node24_with(&windows).as_deref(),
        Ok(r"C:\path-bin\node.exe")
    );
    assert_eq!(windows.probed.borrow().len(), 2);
}

#[test]
fn absent_empty_or_missing_resource_dir_emits_no_or_unprobed_bundled_candidates() {
    for resource_dir in [None, Some(String::new())] {
        let mut host = FakeHost::unix("/home/dev");
        host.resource_dir = resource_dir;
        assert!(!candidate_node_paths(&host)
            .iter()
            .any(|path| path.contains("runtime/node")));
    }

    let mut missing = FakeHost::unix("/home/dev");
    missing.resource_dir = Some(MAC_RESOURCES.to_string());
    assert_eq!(
        find_node24_with(&missing).unwrap_err(),
        NODE_NOT_FOUND_MESSAGE
    );
    assert!(missing.probed.borrow().is_empty());
}

#[test]
fn relative_resource_dir_still_requires_existing_path() {
    let mut host = FakeHost::unix("/home/dev");
    host.resource_dir = Some("target/debug".to_string());
    host.existing
        .insert("target/debug/runtime/node/bin/node".to_string());
    host.versions
        .insert("target/debug/runtime/node/bin/node".to_string(), 24);
    assert_eq!(
        find_node24_with(&host).as_deref(),
        Ok("target/debug/runtime/node/bin/node")
    );

    let missing = FakeHost {
        resource_dir: Some("target/missing".to_string()),
        ..FakeHost::unix("/home/dev")
    };
    assert!(find_node24_with(&missing).is_err());
    assert!(missing.probed.borrow().is_empty());
}

#[test]
fn system_host_filters_empty_resource_dir_and_simplified_verbatim_dedups_against_path() {
    assert_eq!(SystemHost::new(Some(Path::new(""))).resource_dir(), None);
    assert_eq!(SystemHost::new(None).resource_dir(), None);
    assert_eq!(
        SystemHost::new(Some(Path::new(MAC_RESOURCES))).resource_dir(),
        Some(MAC_RESOURCES)
    );

    use std::path::PathBuf;
    let simplified = crate::process_util::simplify_verbatim_path(PathBuf::from(WIN_RESOURCES));
    let plain_dir = r"C:\Users\中文 用户\AppData\Local\Agent Studio";
    assert_eq!(simplified, PathBuf::from(plain_dir));
    let plain_bin = r"C:\Users\中文 用户\AppData\Local\Agent Studio\runtime\node\bin\node.exe";
    let mut host = FakeHost::windows(r"C:\Users\dev");
    host.resource_dir = Some(simplified.to_string_lossy().into_owned());
    host.env = env_map(&[(
        "PATH",
        r"c:\users\中文 用户\appdata\local\agent studio\runtime\node\bin",
    )]);
    host.existing.insert(plain_bin.to_string());
    host.versions.insert(plain_bin.to_string(), 22);
    assert!(find_node24_with(&host).is_err());
    assert_eq!(*host.probed.borrow(), vec![plain_bin, "node.exe", "node"]);
}
