use super::*;

#[test]
fn allows_http_https_mailto_and_local_file_urls() {
    let external = [
        ("https://example.com/a?b=1", "https://example.com/a?b=1"),
        (
            "  http://localhost:5173/docs  ",
            "http://localhost:5173/docs",
        ),
        ("mailto:dev@example.com", "mailto:dev@example.com"),
    ];
    for (raw, expected) in external {
        assert_eq!(
            classify_external_url(raw),
            Some(ExternalUrlTarget::External(expected.to_string())),
            "{raw}"
        );
    }
    for raw in [
        "file:///Users/dev/project/notes.md",
        "file:///C:/Users/dev/notes.md",
        "file://localhost/tmp/notes.md",
        "file://LOCALHOST/C:/Users/dev/notes.md",
        "file:///Users/dev/%E4%B8%AD%E6%96%87%20notes.md",
    ] {
        assert!(
            matches!(classify_external_url(raw), Some(ExternalUrlTarget::File(_))),
            "{raw}"
        );
    }
    #[cfg(unix)]
    {
        assert_eq!(
            file_url_to_local_path("file:///Users/dev/%E4%B8%AD%E6%96%87%20notes.md"),
            Some(PathBuf::from("/Users/dev/中文 notes.md"))
        );
        assert_eq!(
            file_url_to_local_path("file://localhost/tmp/notes.md"),
            Some(PathBuf::from("/tmp/notes.md"))
        );
    }
    #[cfg(windows)]
    {
        assert_eq!(
            file_url_to_local_path("file:///C:/Users/dev/notes.md"),
            Some(PathBuf::from(r"C:\Users\dev\notes.md"))
        );
        assert_eq!(
            file_url_to_local_path("file:///C|/Users/dev/notes.md"),
            Some(PathBuf::from(r"C:\Users\dev\notes.md"))
        );
        assert_eq!(file_url_to_local_path("file:///tmp/notes.md"), None);
    }
}

#[test]
fn normalizes_only_the_local_windows_drive_segment() {
    let legacy = Url::parse("file:///d|/test/a%20b.md").unwrap();
    assert_eq!(
        normalize_windows_file_drive(legacy).as_str(),
        "file:///d:/test/a%20b.md"
    );
    for raw in [
        "file:///C:/work/report.md",
        "file:///nested/d|/test.md",
        "file:///1|/test.md",
        "file:///d%7C/test.md",
        "https://example.com/d|/test.md",
    ] {
        let parsed = Url::parse(raw).unwrap();
        assert_eq!(normalize_windows_file_drive(parsed.clone()), parsed);
    }
}

#[test]
fn enforces_utf16_length_boundary() {
    let prefix = "https://example.com/";
    let exact = format!(
        "{prefix}{}",
        "a".repeat(MAX_EXTERNAL_URL_LENGTH - prefix.len())
    );
    assert_eq!(
        classify_external_url(&exact),
        Some(ExternalUrlTarget::External(exact.clone()))
    );
    assert_eq!(classify_external_url(&format!("{exact}a")), None);
    assert_eq!(classify_external_url(&format!("  {exact}a  ")), None);
    // 4096 emoji = 8192 UTF-16 code units (passes), +1 more exceeds 8192.
    let emoji_prefix = "https://example.com/";
    let pad = MAX_EXTERNAL_URL_LENGTH - emoji_prefix.len();
    let emoji_ok = format!("{emoji_prefix}{}", "😀".repeat(pad / 2));
    assert!(classify_external_url(&emoji_ok).is_some());
    let emoji_over = format!("{emoji_ok}a");
    assert_eq!(classify_external_url(&emoji_over), None);
}

#[test]
fn blocks_dangerous_schemes_remote_hosts_and_traversal_encodings() {
    let blocked = [
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "ms-msdt:/id PCWDiagnostic",
        "search-ms:query=evil",
        "file://evil.example.com/share/payload.exe",
        "file:///",
        "file:///tmp/%2e%2e%2fetc/passwd",
        "file:///C:/foo%5c..%5cWindows/System32/cmd.exe",
        "file:///tmp/bad%00.txt",
        "mailto:not-an-address",
        "mailto:a@b@c.com",
        "mailto:a b@c.com",
        "https://",
        "https://example.com/\nInjected",
        "https://example.com/\u{0000}",
        "https://example.com/\u{007f}",
        "",
        "   ",
        "not a url",
    ];
    for raw in blocked {
        assert_eq!(classify_external_url(raw), None, "{raw:?}");
    }
}

#[test]
fn flags_all_29_executable_extensions_case_insensitively() {
    assert_eq!(EXECUTABLE_FILE_EXTENSIONS.len(), 29);
    for ext in EXECUTABLE_FILE_EXTENSIONS {
        assert!(
            is_executable_file_path(&format!("/tmp/payload{ext}")),
            "{ext}"
        );
        assert!(
            is_executable_file_path(&format!(r"C:\tools\PAYLOAD{}", ext.to_uppercase())),
            "{ext}"
        );
    }
    let executables = [
        r"C:\tools\setup.exe\",
        "/Applications/Example.app/",
        r"C:\tools\build.PY",
        "/home/dev/script.SH",
    ];
    for path in executables {
        assert!(is_executable_file_path(path), "{path}");
    }
    let safe = [
        "/Users/dev/notes.md",
        r"C:\Users\dev\main.ts",
        "README.txt",
        "archive.tar.gz",
        "/usr/local/bin/mytool",
        "/Users/dev/.bashrc",
        ".sh",
        "/tmp/folder.exe/notes.txt",
        "   ",
        "/",
        "",
    ];
    for path in safe {
        assert!(!is_executable_file_path(path), "{path:?}");
    }
}
