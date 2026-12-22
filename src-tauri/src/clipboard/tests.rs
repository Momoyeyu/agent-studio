use super::*;
use std::cell::Cell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

mod storage;

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("as-clipboard-{}-{id}", std::process::id()));
        std::fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixed_time() -> OffsetDateTime {
    time::macros::datetime!(2026-12-09 08:05:03 UTC)
}

#[test]
fn sanitizes_task_ids_per_safe_id_regex() {
    for valid in [
        "123e4567-e89b-42d3-a456-426614174000",
        " t-abc_123 ",
        "a",
        &"a".repeat(80),
    ] {
        assert!(sanitize_clipboard_task_id(Some(valid)).is_some(), "{valid}");
    }
    assert_eq!(
        sanitize_clipboard_task_id(Some(" t-abc_123 ")).as_deref(),
        Some("t-abc_123")
    );
    let too_long = "a".repeat(81);
    for invalid in [
        "",
        "   ",
        "..",
        "../etc",
        "a/b",
        r"a\b",
        "a\0b",
        "-leading-dash",
        "_leading_underscore",
        "a.b",
        too_long.as_str(),
    ] {
        assert_eq!(
            sanitize_clipboard_task_id(Some(invalid)),
            None,
            "{invalid:?}"
        );
    }
    assert_eq!(sanitize_clipboard_task_id(None), None);
}

#[test]
fn builds_file_names_with_8_hex_suffix_and_safe_relative_paths() {
    let name = build_clipboard_image_file_name(fixed_time());
    let suffix = name
        .strip_prefix("20261209-080503-")
        .and_then(|rest| rest.strip_suffix(".png"))
        .expect("stamp prefix and .png suffix");
    assert_eq!(suffix.len(), 8, "{name}");
    assert!(
        suffix
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "{name}"
    );
    assert!(is_managed_png_name(&name), "{name}");
    assert_ne!(name, build_clipboard_image_file_name(fixed_time()));
    assert!(is_managed_png_name(&build_clipboard_image_file_name(
        OffsetDateTime::now_utc()
    )));
    assert_eq!(
        build_clipboard_image_relative_path("t-123", &name).as_deref(),
        Some(format!(".agent-studio/tasks/t-123/clipboard/{name}").as_str())
    );
    assert_eq!(
        build_clipboard_image_relative_path("../escape", &name),
        None
    );
    assert_eq!(
        build_clipboard_image_relative_path("t-123", "../../evil.png"),
        None
    );
    assert!(!is_managed_png_name("20261209-080503-abcd1234.png\n"));
    assert!(!is_managed_png_name("20261209-080503-ABCD.png"));
}

#[test]
fn persists_into_legacy_storage_and_ensures_gitignore() {
    let dir = TempDir::new();
    let root = dir.0.join("project 中文");
    let home = dir.0.join("home/.agent-studio");
    std::fs::create_dir_all(&root).expect("root");
    let png = [0x89, 0x50, 0x4e, 0x47];
    let result = persist_clipboard_image(
        &png,
        Some("t-123"),
        &|id| (id == "t-123").then(|| root.join(".agent-studio/tasks/t-123")),
        &home,
        &dir.0.join("temp"),
        Some(fixed_time()),
    )
    .expect("persist");
    let expected_path = root.join(".agent-studio/tasks/t-123/clipboard").join(
        result
            .file_path
            .as_deref()
            .and_then(|path| Path::new(path).file_name())
            .expect("name"),
    );
    assert!(result.has_image);
    assert_eq!(
        result.file_path.as_deref().map(Path::new),
        Some(expected_path.as_path())
    );
    assert!(result.relative_path.as_deref().is_some_and(|rel| rel
        .starts_with(".agent-studio/tasks/t-123/clipboard/")
        && !rel.contains('\\')));
    assert_eq!(std::fs::read(&expected_path).expect("bytes"), png);
    assert_eq!(
        std::fs::read_to_string(root.join(".agent-studio/.gitignore")).expect("gitignore"),
        "*\n"
    );

    let custom_gitignore = dir.0.join("custom/.agent-studio/.gitignore");
    ensure_studio_gitignore(&dir.0.join("custom")).expect("custom gitignore");
    std::fs::write(&custom_gitignore, "# custom\n!keep").expect("write");
    ensure_studio_gitignore(&dir.0.join("custom")).expect("append");
    assert_eq!(
        std::fs::read_to_string(&custom_gitignore).expect("read"),
        "# custom\n!keep\n*\n"
    );
    std::fs::write(&custom_gitignore, " * \r\n").expect("write crlf");
    ensure_studio_gitignore(&dir.0.join("custom")).expect("keep");
    assert_eq!(
        std::fs::read_to_string(&custom_gitignore).expect("read crlf"),
        " * \r\n"
    );
}

#[test]
fn falls_back_to_temp_for_invalid_missing_or_failed_roots() {
    let dir = TempDir::new();
    let temp = dir.0.join("temp");
    let project = dir.0.join("project");
    let home = dir.0.join("home/.agent-studio");
    let calls = Cell::new(0_u32);
    let resolver = |_id: &str| {
        calls.set(calls.get() + 1);
        None
    };
    for task_id in [None, Some("../../outside")] {
        let result = persist_clipboard_image(
            &[1, 2, 3],
            task_id,
            &resolver,
            &home,
            &temp,
            Some(fixed_time()),
        )
        .expect("fallback");
        assert!(result.has_image);
        assert_eq!(result.relative_path, None);
        assert!(result
            .file_path
            .as_deref()
            .is_some_and(|path| Path::new(path).parent()
                == Some(temp.join("agent-studio-clipboard").as_path())));
    }
    assert_eq!(calls.get(), 0, "invalid task ids must not query snapshot");
    let deleted = persist_clipboard_image(
        &[1],
        Some("deleted-task"),
        &resolver,
        &home,
        &temp,
        Some(fixed_time()),
    )
    .expect("fallback");
    assert_eq!(calls.get(), 1);
    assert_eq!(deleted.relative_path, None);
    assert!(!project.join(".agent-studio").exists());

    let empty_dir = persist_clipboard_image(
        &[1],
        Some("t-empty"),
        &|_| Some(PathBuf::new()),
        &home,
        &temp,
        Some(fixed_time()),
    )
    .expect("fallback");
    assert_eq!(empty_dir.relative_path, None);
    assert!(empty_dir.file_path.as_deref().is_some_and(
        |path| Path::new(path).parent() == Some(temp.join("agent-studio-clipboard").as_path())
    ));

    let empty = persist_clipboard_image(
        &[],
        Some("t-1"),
        &resolver,
        &home,
        &temp,
        Some(fixed_time()),
    )
    .expect("empty");
    assert_eq!(empty, ClipboardImageResult::empty());
    assert_eq!(calls.get(), 1, "empty png must not resolve storage dir");
    assert_eq!(
        serde_json::to_value(&empty).expect("json"),
        serde_json::json!({ "hasImage": false })
    );
}

#[cfg(unix)]
#[test]
fn managed_path_checks_are_purely_lexical() {
    let temp = Path::new("/var/tmp/t5-lexical");
    let home = Path::new("/home/dev/.agent-studio");
    let name = "20261214-120000-abcd1234.png";
    assert!(is_managed_clipboard_image_path(
        &format!("/var/tmp/t5-lexical/agent-studio-clipboard/{name}"),
        temp,
        home
    ));
    assert!(is_managed_clipboard_image_path(
        &format!("/repo/.agent-studio/tasks/t-1/clipboard/sub/../{name}"),
        temp,
        home
    ));
    assert!(is_managed_clipboard_image_path(
        &format!("/home/dev/.agent-studio/tasks/t-1/clipboard/sub/../{name}"),
        temp,
        home
    ));
    for bad in [
        format!("/repo/{name}"),
        "/tmp/notes.txt".to_string(),
        "relative/20261214-120000-abcd1234.png".to_string(),
        format!("/var/tmp/t5-lexical/agent-studio-clipboard/../{name}"),
        format!("/repo/.agent-studio/tasks/../bad-id/clipboard/{name}"),
        format!("/repo/.agent-studio/tasks/-bad/clipboard/{name}"),
        format!("/home/dev/.agent-studio/tasks/../bad-id/clipboard/{name}"),
    ] {
        assert!(!is_managed_clipboard_image_path(&bad, temp, home), "{bad}");
    }
}

#[cfg(windows)]
#[test]
fn managed_path_checks_are_purely_lexical_on_windows() {
    let temp = Path::new(r"C:\Users\dev\AppData\Local\Temp");
    let home = Path::new(r"C:\Users\dev\.agent-studio-beta");
    let name = "20261214-120000-abcd1234.png";
    assert!(is_managed_clipboard_image_path(
        &format!(r"C:/Users/dev/AppData/Local/Temp/agent-studio-clipboard/{name}"),
        temp,
        home
    ));
    assert!(is_managed_clipboard_image_path(
        &format!(r"C:\repo\.agent-studio\tasks\t-1\clipboard\sub\..\{name}"),
        temp,
        home
    ));
    assert!(is_managed_clipboard_image_path(
        &format!(r"C:\Users\dev\.agent-studio-beta\tasks\t-1\clipboard\{name}"),
        temp,
        home
    ));
    for bad in [
        format!(r"\\?\C:\repo\.agent-studio\tasks\t-1\clipboard\..\..\..\{name}"),
        format!(r"\repo\.agent-studio\tasks\t-1\clipboard\{name}"),
        format!(r"C:\Users\dev\.agent-studio-beta-evil\tasks\t-1\clipboard\{name}"),
        format!(r"C:\Users\dev\.agent-studio-beta\tasks\-bad\clipboard\{name}"),
    ] {
        assert!(!is_managed_clipboard_image_path(&bad, temp, home), "{bad}");
    }
}

#[test]
fn gitignore_update_preserves_non_utf8_bytes_and_bom() {
    let dir = TempDir::new();
    let root = dir.0.join("latin1");
    let gitignore = root.join(".agent-studio/.gitignore");
    ensure_studio_gitignore(&root).expect("init");
    let mut latin1 = b"# caf\xe9\n!keep".to_vec();
    std::fs::write(&gitignore, &latin1).expect("write latin1");
    ensure_studio_gitignore(&root).expect("append");
    latin1.extend_from_slice(b"\n*\n");
    assert_eq!(std::fs::read(&gitignore).expect("read latin1"), latin1);

    std::fs::write(&gitignore, b"\xef\xbb\xbf*\r\n").expect("write bom");
    ensure_studio_gitignore(&root).expect("keep bom");
    assert_eq!(
        std::fs::read(&gitignore).expect("read bom"),
        b"\xef\xbb\xbf*\r\n"
    );
}

#[test]
fn preview_enforces_size_symlink_and_scope_and_encodes_base64() {
    let dir = TempDir::new();
    let temp = dir.0.join("temp");
    let clipboard = temp.join("agent-studio-clipboard");
    std::fs::create_dir_all(&clipboard).expect("mkdir");
    let good = clipboard.join("20261214-120000-abcd1234.png");
    let home = dir.0.join("home/.agent-studio-beta");
    std::fs::write(&good, [0x89, 0x50, 0x4e, 0x47]).expect("write");

    let preview = read_managed_clipboard_image_preview(
        good.to_str(),
        &temp,
        &home,
        CLIPBOARD_PREVIEW_MAX_BYTES,
    );
    assert_eq!(
        preview.data_url.as_deref(),
        Some("data:image/png;base64,iVBORw==")
    );
    assert_eq!(
        serde_json::to_value(read_managed_clipboard_image_preview(
            good.to_str(),
            &temp,
            &home,
            2
        ))
        .expect("json"),
        serde_json::json!({ "dataUrl": null })
    );
    assert!(
        read_managed_clipboard_image_preview(good.to_str(), &temp, &home, 4)
            .data_url
            .is_some()
    );
    let empty = clipboard.join("20261214-120002-abcd1234.png");
    std::fs::write(&empty, []).expect("empty");
    assert!(
        read_managed_clipboard_image_preview(empty.to_str(), &temp, &home, 10)
            .data_url
            .is_none()
    );
    let secret = dir.0.join("secret.png");
    std::fs::write(&secret, [1, 2]).expect("secret");
    assert!(
        read_managed_clipboard_image_preview(secret.to_str(), &temp, &home, 10)
            .data_url
            .is_none()
    );
    let traversal = clipboard.join("../outside.png");
    std::fs::write(temp.join("outside.png"), [1]).expect("outside");
    assert!(
        read_managed_clipboard_image_preview(traversal.to_str(), &temp, &home, 10)
            .data_url
            .is_none()
    );

    #[cfg(unix)]
    {
        let link = clipboard.join("20261214-120001-abcd1234.png");
        std::os::unix::fs::symlink(&good, &link).expect("symlink");
        assert!(
            read_managed_clipboard_image_preview(link.to_str(), &temp, &home, 10)
                .data_url
                .is_none()
        );
    }
    assert_eq!(encode_base64(b""), "");
    assert_eq!(encode_base64(b"f"), "Zg==");
    assert_eq!(encode_base64(b"fo"), "Zm8=");
    assert_eq!(encode_base64(b"foo"), "Zm9v");
    assert_eq!(
        encode_base64(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "iVBORw0KGgo="
    );
}

#[test]
fn release_schedules_delayed_delete_only_for_managed_paths() {
    let dir = TempDir::new();
    let temp = dir.0.join("temp");
    let clipboard = temp.join("agent-studio-clipboard");
    std::fs::create_dir_all(&clipboard).expect("mkdir");
    let managed = clipboard.join("20261214-120003-abcd1234.png");
    std::fs::write(&managed, [1]).expect("write");
    let unmanaged = dir.0.join("keep.png");
    std::fs::write(&unmanaged, [1]).expect("write");
    let home = dir.0.join("home/.agent-studio");

    assert!(!schedule_unused_clipboard_image_cleanup(
        unmanaged.to_str(),
        &temp,
        &home,
        Duration::from_millis(10)
    ));
    assert!(!schedule_unused_clipboard_image_cleanup(
        None,
        &temp,
        &home,
        Duration::from_millis(10)
    ));
    assert!(schedule_unused_clipboard_image_cleanup(
        managed.to_str(),
        &temp,
        &home,
        Duration::from_millis(20)
    ));
    assert!(managed.exists());
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while managed.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!managed.exists());
    assert!(unmanaged.exists());
}

#[test]
fn encodes_rgba_png_round_trip_and_rejects_bad_dimensions() {
    let rgba = [255, 0, 0, 255, 0, 255, 0, 128];
    let encoded = encode_rgba_png(2, 1, &rgba).expect("encode").expect("some");
    assert!(encoded.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    let decoder = png::Decoder::new(std::io::Cursor::new(encoded));
    let mut reader = decoder.read_info().expect("info");
    let mut buffer = vec![0; reader.output_buffer_size().expect("size")];
    let info = reader.next_frame(&mut buffer).expect("frame");
    assert_eq!((info.width, info.height), (2, 1));
    assert_eq!(&buffer[..info.buffer_size()], &rgba);

    assert_eq!(encode_rgba_png(0, 0, &[]).expect("empty"), None);
    assert!(encode_rgba_png(2, 1, &rgba[..4]).is_err());
}

#[test]
fn clipboard_text_or_empty_returns_text_and_swallows_errors() {
    assert_eq!(
        clipboard_text_or_empty(Ok("hello 世界".to_string())),
        "hello 世界"
    );
    assert_eq!(clipboard_text_or_empty(Ok(String::new())), "");
    assert_eq!(
        clipboard_text_or_empty(Err(arboard::Error::ContentNotAvailable)),
        ""
    );
    assert_eq!(
        clipboard_text_or_empty(Err(arboard::Error::Unknown {
            description: "pasteboard unavailable".to_string(),
        })),
        ""
    );
    let at_limit = "a".repeat(CLIPBOARD_TEXT_MAX_BYTES);
    assert_eq!(
        clipboard_text_or_empty(Ok(at_limit.clone())).len(),
        at_limit.len()
    );
    assert_eq!(
        clipboard_text_or_empty(Ok("a".repeat(CLIPBOARD_TEXT_MAX_BYTES + 1))),
        ""
    );
}
