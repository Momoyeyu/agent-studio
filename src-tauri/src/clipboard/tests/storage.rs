use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::{fixed_time, TempDir};
use crate::clipboard::snapshot::{storage_dir_from_snapshot, SnapshotRoots};
use crate::clipboard::{
    is_managed_clipboard_image_path, legacy_project_root, persist_clipboard_image,
    read_managed_clipboard_image_preview, schedule_unused_clipboard_image_cleanup,
    CLIPBOARD_PREVIEW_MAX_BYTES,
};
use crate::release_channel::{resolve_studio_home, ReleaseChannel, ReleaseIdentity};

const NAME: &str = "20261214-120000-abcd1234.png";
const PNG: [u8; 4] = [0x89, 0x50, 0x4e, 0x47];

fn preset_home(channel: ReleaseChannel, env_home: Option<&str>, os_home: &Path) -> PathBuf {
    let identity = ReleaseIdentity::for_channel(channel, "");
    resolve_studio_home(env_home, Some(os_home), identity.home_dir_name)
}

#[test]
fn resolves_task_storage_dir_from_snapshot_with_home_fallback() {
    let snapshot: SnapshotRoots = serde_json::from_value(serde_json::json!({
        "tasks": [
            { "id": "t-new", "project_id": null, "storage_dir": " /data/home/tasks/t-new " },
            { "id": "t-legacy", "project_id": "p1", "storage_dir": "/repo/.agent-studio/tasks/t-legacy" },
            { "id": "t-null", "project_id": "p1", "storage_dir": null },
            { "id": "t-old-kernel", "project_id": "p1" },
            { "id": "t-blank", "storage_dir": "   " }
        ],
        "projects": [{ "id": "p1", "root_dir": "/repo", "directories": ["/repo"] }],
        "nodes": []
    }))
    .expect("snapshot");
    let home = Path::new("/home/dev/.agent-studio-beta");
    let lookup = |id: &str| storage_dir_from_snapshot(&snapshot, id, home);
    assert_eq!(
        lookup("t-new"),
        Some(PathBuf::from("/data/home/tasks/t-new"))
    );
    assert_eq!(
        lookup("t-legacy"),
        Some(PathBuf::from("/repo/.agent-studio/tasks/t-legacy"))
    );
    assert_eq!(
        lookup("t-null"),
        Some(home.join("tasks").join("t-null")),
        "null storage_dir falls back to current preset home"
    );
    assert_eq!(
        lookup("t-old-kernel"),
        Some(home.join("tasks").join("t-old-kernel")),
        "snapshots without storage_dir fall back to current preset home"
    );
    assert_eq!(lookup("t-blank"), Some(home.join("tasks").join("t-blank")));
    assert_eq!(lookup("missing"), None);
}

#[test]
fn persists_into_home_or_custom_storage_without_gitignore_or_relative_path() {
    let dir = TempDir::new();
    let temp = dir.0.join("temp");
    let os_home = dir.0.join("home");
    let stable_home = preset_home(ReleaseChannel::Stable, None, &os_home);
    let beta_home = preset_home(ReleaseChannel::Beta, None, &os_home);
    let custom_dir = dir.0.join("elsewhere/task-store");
    let custom_dot_home = preset_home(
        ReleaseChannel::Stable,
        Some(
            dir.0
                .join("elsewhere/.agent-studio")
                .to_str()
                .expect("utf8"),
        ),
        &os_home,
    );
    let cases = [
        (&stable_home, stable_home.join("tasks/t-1")),
        (&beta_home, beta_home.join("tasks/t-1")),
        (&custom_dir, custom_dir.clone()),
        (&custom_dot_home, custom_dot_home.join("tasks/t-1")),
    ];
    for (studio_home, storage_dir) in cases {
        let result = persist_clipboard_image(
            &PNG,
            Some("t-1"),
            &|_| Some(storage_dir.clone()),
            studio_home,
            &temp,
            Some(fixed_time()),
        )
        .expect("persist");
        assert!(result.has_image);
        assert_eq!(result.relative_path, None, "{storage_dir:?}");
        let file_path = PathBuf::from(result.file_path.expect("file path"));
        assert_eq!(
            file_path.parent(),
            Some(storage_dir.join("clipboard").as_path())
        );
        assert_eq!(std::fs::read(&file_path).expect("bytes"), PNG);
        assert!(
            !studio_home.join(".gitignore").exists(),
            "{studio_home:?} must not get a .gitignore"
        );
    }
    assert!(!dir.0.join(".agent-studio").exists());

    // Under the Stable home, a real legacy `<repo>/.agent-studio/tasks/<id>` still keeps `.gitignore`
    // and the repo-relative `@` mention path.
    let repo = dir.0.join("repo");
    let legacy_dir = repo.join(".agent-studio/tasks/t-1");
    let legacy = persist_clipboard_image(
        &PNG,
        Some("t-1"),
        &|_| Some(legacy_dir.clone()),
        &stable_home,
        &temp,
        Some(fixed_time()),
    )
    .expect("persist legacy");
    let saved_name = Path::new(legacy.file_path.as_deref().expect("file path"))
        .file_name()
        .and_then(|name| name.to_str())
        .expect("name");
    assert_eq!(
        legacy.relative_path.as_deref(),
        Some(format!(".agent-studio/tasks/t-1/clipboard/{saved_name}").as_str())
    );
    assert_eq!(
        std::fs::read_to_string(repo.join(".agent-studio/.gitignore")).expect("gitignore"),
        "*\n"
    );
}

#[test]
fn legacy_project_root_requires_agent_studio_tasks_id_under_non_root() {
    let stable_home = Path::new("/home/dev/.agent-studio");
    assert_eq!(
        legacy_project_root(
            Path::new("/repo/.agent-studio/tasks/t-1"),
            "t-1",
            stable_home
        ),
        Some(Path::new("/repo"))
    );
    assert_eq!(
        legacy_project_root(
            Path::new("/repo/.agent-studio/tasks/t-2"),
            "t-1",
            stable_home
        ),
        None
    );
    assert_eq!(
        legacy_project_root(
            Path::new("/home/dev/.agent-studio/tasks/t-1"),
            "t-1",
            stable_home
        ),
        None,
        "Stable's own home is centralized storage, not a legacy project root"
    );
    assert_eq!(
        legacy_project_root(
            Path::new("/home/dev/.agent-studio/tasks/t-1"),
            "t-1",
            Path::new("/home/dev/./.agent-studio/")
        ),
        None,
        "home comparison is lexical-normalized"
    );
    assert_eq!(
        legacy_project_root(
            Path::new("/srv/.agent-studio/tasks/t-1"),
            "t-1",
            Path::new("/srv/.agent-studio")
        ),
        None,
        "custom AGENT_STUDIO_HOME ending in .agent-studio is centralized storage"
    );
    assert_eq!(
        legacy_project_root(
            Path::new("/home/dev/.agent-studio-beta/tasks/t-1"),
            "t-1",
            Path::new("/home/dev/.agent-studio-beta")
        ),
        None
    );
    assert_eq!(
        legacy_project_root(Path::new("/home/dev/tasks/t-1"), "t-1", stable_home),
        None
    );
    assert_eq!(
        legacy_project_root(Path::new("/.agent-studio/tasks/t-1"), "t-1", stable_home),
        None,
        "filesystem root is never a project root"
    );
}

#[cfg(unix)]
#[test]
fn managed_path_scope_tracks_stable_beta_and_custom_homes() {
    let temp = Path::new("/var/tmp/clip");
    let os_home = Path::new("/home/dev");
    let stable = preset_home(ReleaseChannel::Stable, None, os_home);
    let beta = preset_home(ReleaseChannel::Beta, None, os_home);
    let custom = preset_home(ReleaseChannel::Stable, Some("/srv/studio home/"), os_home);
    assert_eq!(stable, PathBuf::from("/home/dev/.agent-studio"));
    assert_eq!(beta, PathBuf::from("/home/dev/.agent-studio-beta"));

    let managed = |root: &str| format!("{root}/tasks/t-1/clipboard/{NAME}");
    let legacy = format!("/any/repo/.agent-studio/tasks/t-1/clipboard/{NAME}");
    let beta_path = managed("/home/dev/.agent-studio-beta");
    let custom_path = managed("/srv/studio home");
    let custom_sibling = managed("/srv/studio home-evil");

    assert!(is_managed_clipboard_image_path(
        &managed("/home/dev/.agent-studio"),
        temp,
        &stable
    ));
    assert!(!is_managed_clipboard_image_path(&beta_path, temp, &stable));
    assert!(!is_managed_clipboard_image_path(
        &custom_path,
        temp,
        &stable
    ));

    assert!(is_managed_clipboard_image_path(&beta_path, temp, &beta));
    assert!(is_managed_clipboard_image_path(&legacy, temp, &beta));
    assert!(!is_managed_clipboard_image_path(&custom_path, temp, &beta));

    assert!(is_managed_clipboard_image_path(&custom_path, temp, &custom));
    assert!(is_managed_clipboard_image_path(
        &format!("/srv/studio home/sub/../tasks/t-1/clipboard/{NAME}"),
        temp,
        &custom
    ));
    assert!(is_managed_clipboard_image_path(&legacy, temp, &custom));
    assert!(!is_managed_clipboard_image_path(
        &custom_sibling,
        temp,
        &custom
    ));
    assert!(!is_managed_clipboard_image_path(&beta_path, temp, &custom));
    assert!(!is_managed_clipboard_image_path(
        &managed(&std::env::current_dir().expect("cwd").to_string_lossy()),
        temp,
        Path::new("")
    ));
}

#[test]
fn preview_and_cleanup_follow_current_home_and_legacy_scope() {
    let dir = TempDir::new();
    let temp = dir.0.join("temp");
    let beta_home = dir.0.join("home/.agent-studio-beta");
    let other_home = dir.0.join("home/custom-other");
    let write_png = |dir_path: PathBuf, name: &str| {
        std::fs::create_dir_all(&dir_path).expect("mkdir");
        let file = dir_path.join(name);
        std::fs::write(&file, PNG).expect("write");
        file
    };
    let in_beta = write_png(beta_home.join("tasks/t-1/clipboard"), NAME);
    let in_legacy = write_png(
        dir.0.join("repo/.agent-studio/tasks/t-2/clipboard"),
        "20261214-120001-abcd1234.png",
    );
    let in_other = write_png(
        other_home.join("tasks/t-3/clipboard"),
        "20261214-120002-abcd1234.png",
    );
    let bad_id = write_png(
        beta_home.join("tasks/-bad/clipboard"),
        "20261214-120003-abcd1234.png",
    );

    let preview = |path: &Path| {
        read_managed_clipboard_image_preview(
            path.to_str(),
            &temp,
            &beta_home,
            CLIPBOARD_PREVIEW_MAX_BYTES,
        )
        .data_url
    };
    assert!(preview(&in_beta).is_some());
    assert!(preview(&in_legacy).is_some());
    assert_eq!(preview(&in_other), None);
    assert_eq!(preview(&bad_id), None);

    let release = |path: &Path| {
        schedule_unused_clipboard_image_cleanup(
            path.to_str(),
            &temp,
            &beta_home,
            Duration::from_millis(20),
        )
    };
    assert!(!release(&in_other));
    assert!(!release(&bad_id));
    assert!(release(&in_beta));
    assert!(release(&in_legacy));
    let deadline = Instant::now() + Duration::from_secs(2);
    while (in_beta.exists() || in_legacy.exists()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!in_beta.exists(), "beta-home image deleted after delay");
    assert!(!in_legacy.exists(), "legacy image deleted after delay");
    assert!(in_other.exists(), "other-home image untouched");
    assert!(bad_id.exists(), "invalid task id image untouched");
}
