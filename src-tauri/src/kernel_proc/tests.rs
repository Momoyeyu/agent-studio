use super::child::plan_stop_budget;
use super::stdio::{parse_kernel_line, read_kernel_stdout, KernelLine, ReadyOutcome};
use super::support::LOCKED_LINE_TYPE;
use super::*;
use std::sync::mpsc;

#[test]
fn parses_ready_locked_and_forward_lines() {
    let token = "a".repeat(64);
    assert_eq!(
        parse_kernel_line(
            &format!("  {{\"type\":\"studio-kernel-ready\",\"url\":\"http://127.0.0.1:1234\",\"token\":\"{token}\"}}\r\n"),
            &token
        ),
        Some(KernelLine::Ready {
            url: "http://127.0.0.1:1234".into(),
            token_matches: true,
            restored_from_backup: None,
        })
    );
    assert_eq!(
        parse_kernel_line(
            "{\"type\":\"studio-kernel-ready\",\"url\":\"http://127.0.0.1:9\",\"token\":\"other\"}",
            &token
        ),
        Some(KernelLine::Ready {
            url: "http://127.0.0.1:9".into(),
            token_matches: false,
            restored_from_backup: None,
        })
    );
    assert_eq!(
        parse_kernel_line("{\"type\":\"studio-kernel-locked\"}\n", &token),
        Some(KernelLine::Locked)
    );
    assert_eq!(parse_kernel_line("   \r\n", &token), None);
    assert_eq!(
        parse_kernel_line("plain diagnostic", &token),
        Some(KernelLine::Forward("plain diagnostic".into()))
    );
    assert_eq!(
        parse_kernel_line("{\"type\":\"studio-kernel-ready\"}", &token),
        Some(KernelLine::Forward(
            "{\"type\":\"studio-kernel-ready\"}".into()
        ))
    );
}

#[test]
fn parses_restored_from_backup_on_ready_and_drops_invalid_shapes() {
    let token = "b".repeat(64);
    let valid = format!(
        "{{\"type\":\"studio-kernel-ready\",\"url\":\"http://127.0.0.1:7\",\"token\":\"{token}\",\"restored_from_backup\":{{\"backup_file\":\"studio-20261220T010203Z-0.7.12-to-0.8.0.db\",\"created_at\":1760000000000}}}}"
    );
    assert_eq!(
        parse_kernel_line(&valid, &token),
        Some(KernelLine::Ready {
            url: "http://127.0.0.1:7".into(),
            token_matches: true,
            restored_from_backup: Some(RestoredFromBackup {
                backup_file: "studio-20261220T010203Z-0.7.12-to-0.8.0.db".into(),
                created_at: 1_760_000_000_000,
            }),
        })
    );
    for invalid in [
        r#"{"backup_file":"","created_at":1760000000000}"#,
        r#"{"backup_file":"a.db","created_at":0}"#,
        r#"{"backup_file":"a.db","created_at":"1760000000000"}"#,
        r#"{"backup_file":42,"created_at":1760000000000}"#,
        "null",
    ] {
        let line = format!(
            "{{\"type\":\"studio-kernel-ready\",\"url\":\"http://127.0.0.1:7\",\"restored_from_backup\":{invalid}}}"
        );
        assert_eq!(
            parse_kernel_line(&line, &token),
            Some(KernelLine::Ready {
                url: "http://127.0.0.1:7".into(),
                token_matches: true,
                restored_from_backup: None,
            }),
            "{invalid}"
        );
    }
}

#[test]
fn parses_studio_kernel_error_codes_with_unknown_mapped_to_spawn_failed() {
    let token = "c".repeat(64);
    for (raw, code) in [
        ("backup_failed", KernelErrorCode::BackupFailed),
        ("db_corrupt", KernelErrorCode::DbCorrupt),
        ("kernel_crash_loop", KernelErrorCode::SpawnFailed),
        ("future_code", KernelErrorCode::SpawnFailed),
    ] {
        let line = format!(
            "{{\"type\":\"studio-kernel-error\",\"code\":\"{raw}\",\"message\":\"请从 backups 恢复\"}}"
        );
        assert_eq!(
            parse_kernel_line(&line, &token),
            Some(KernelLine::BootError(KernelError::new(
                code,
                "请从 backups 恢复"
            ))),
            "{raw}"
        );
    }
    assert_eq!(
        parse_kernel_line(
            "{\"type\":\"studio-kernel-error\",\"code\":\"db_corrupt\"}",
            &token
        ),
        Some(KernelLine::BootError(KernelError::new(
            KernelErrorCode::DbCorrupt,
            "db_corrupt"
        )))
    );
    assert_eq!(
        parse_kernel_line("{\"type\":\"studio-kernel-error\"}", &token),
        Some(KernelLine::BootError(KernelError::new(
            KernelErrorCode::SpawnFailed,
            "spawn_failed"
        )))
    );
}

#[test]
fn stdout_reader_delivers_boot_error_before_exit() {
    let token = "d".repeat(64);
    let stream = b"diagnostic\n{\"type\":\"studio-kernel-error\",\"code\":\"backup_failed\",\"message\":\"backup failed\"}\n";
    let (sender, receiver) = mpsc::channel();
    read_kernel_stdout(&stream[..], &token, &sender);
    assert_eq!(
        receiver.try_recv().expect("boot error"),
        ReadyOutcome::BootError(KernelError::new(
            KernelErrorCode::BackupFailed,
            "backup failed"
        ))
    );
}

#[test]
fn master_token_is_64_lowercase_hex_and_unique() {
    let first = generate_master_token().expect("token");
    let second = generate_master_token().expect("token");
    assert_eq!(first.len(), 64);
    assert!(first
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    assert_ne!(first, second);
}

#[test]
fn stop_budget_preserves_kernel_grace_and_reserves_kill_time() {
    // Cmd+Q (11s - 250ms): RPC capped so the kernel keeps its full 9s grace + 300ms kill reserve.
    let cmd_q = plan_stop_budget(Duration::from_millis(10_750), false);
    assert_eq!(cmd_q.kill_reserve, Duration::from_millis(300));
    assert_eq!(cmd_q.rpc_timeout, Duration::from_millis(1_450));

    let generous = plan_stop_budget(Duration::from_secs(20), false);
    assert_eq!(generous.rpc_timeout, SHUTDOWN_RPC_TIMEOUT);

    // Dock Quit (3s last resort): skip the RPC and hand the whole budget to stdin EOF + SIGTERM.
    let dock = plan_stop_budget(Duration::from_secs(3), false);
    assert_eq!(dock.rpc_timeout, Duration::ZERO);
    assert_eq!(dock.kill_reserve, Duration::from_millis(300));

    let tight = plan_stop_budget(Duration::from_millis(700), false);
    assert_eq!(tight.rpc_timeout, Duration::ZERO);
    assert_eq!(tight.kill_reserve, Duration::from_millis(300));

    let windows = plan_stop_budget(Duration::from_secs(11), true);
    assert_eq!(windows.kill_reserve, Duration::from_millis(1_500));
    assert_eq!(windows.rpc_timeout, Duration::from_millis(500));
}

#[test]
fn kernel_error_serializes_with_contract_codes() {
    let error = KernelError::new(KernelErrorCode::KernelLocked, LOCKED_LINE_TYPE);
    let json = serde_json::to_value(&error).expect("json");
    assert_eq!(json["code"], "kernel_locked");
    assert_eq!(json["message"], "studio-kernel-locked");
    for (code, expected) in [
        (KernelErrorCode::NodeNotFound, "node_not_found"),
        (KernelErrorCode::ReadyTimeout, "ready_timeout"),
        (KernelErrorCode::SpawnFailed, "spawn_failed"),
        (KernelErrorCode::BackupFailed, "backup_failed"),
        (KernelErrorCode::DbCorrupt, "db_corrupt"),
        (KernelErrorCode::KernelCrashLoop, "kernel_crash_loop"),
    ] {
        assert_eq!(code.as_str(), expected);
        assert_eq!(
            serde_json::to_value(KernelError::new(code, "m")).expect("json")["code"],
            expected
        );
    }
}
