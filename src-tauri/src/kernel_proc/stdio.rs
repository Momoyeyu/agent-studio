use std::io::{BufRead, BufReader, Read, Write};
use std::sync::mpsc;

use super::support::{
    KernelError, KernelErrorCode, RestoredFromBackup, ERROR_LINE_TYPE, LOCKED_LINE_TYPE,
    READY_LINE_TYPE,
};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum KernelLine {
    Ready {
        url: String,
        token_matches: bool,
        restored_from_backup: Option<RestoredFromBackup>,
    },
    Locked,
    BootError(KernelError),
    Forward(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReadyOutcome {
    Ready {
        url: String,
        restored_from_backup: Option<RestoredFromBackup>,
    },
    Locked,
    BootError(KernelError),
}

fn parse_restored_from_backup(value: &serde_json::Value) -> Option<RestoredFromBackup> {
    let restore = value.get("restored_from_backup")?;
    let backup_file = restore
        .get("backup_file")
        .and_then(serde_json::Value::as_str)
        .filter(|name| !name.is_empty())?;
    let created_at = restore
        .get("created_at")
        .and_then(serde_json::Value::as_i64)
        .filter(|millis| *millis > 0)?;
    Some(RestoredFromBackup {
        backup_file: backup_file.to_string(),
        created_at,
    })
}

fn parse_boot_error(value: &serde_json::Value) -> KernelError {
    let code = value
        .get("code")
        .and_then(serde_json::Value::as_str)
        .map(KernelErrorCode::from_kernel_error_code)
        .unwrap_or(KernelErrorCode::SpawnFailed);
    let message = value
        .get("message")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| code.as_str());
    KernelError::new(code, message)
}

pub(super) fn parse_kernel_line(raw: &str, expected_token: &str) -> Option<KernelLine> {
    let line = raw.trim();
    if line.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
        let kind = value.get("type").and_then(serde_json::Value::as_str);
        if kind == Some(READY_LINE_TYPE) {
            if let Some(url) = value
                .get("url")
                .and_then(serde_json::Value::as_str)
                .filter(|url| !url.is_empty())
            {
                let token_matches = value
                    .get("token")
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|token| token == expected_token);
                return Some(KernelLine::Ready {
                    url: url.to_string(),
                    token_matches,
                    restored_from_backup: parse_restored_from_backup(&value),
                });
            }
        }
        if kind == Some(LOCKED_LINE_TYPE) {
            return Some(KernelLine::Locked);
        }
        if kind == Some(ERROR_LINE_TYPE) {
            return Some(KernelLine::BootError(parse_boot_error(&value)));
        }
    }
    Some(KernelLine::Forward(line.to_string()))
}

fn forward_stdout(text: &str) {
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    let _ = stdout.flush();
}

pub(super) fn read_kernel_stdout(
    stdout: impl Read,
    expected_token: &str,
    sender: &mpsc::Sender<ReadyOutcome>,
) {
    let mut reader = BufReader::new(stdout);
    let mut buffer = Vec::new();
    let mut announced = false;
    loop {
        buffer.clear();
        match reader.read_until(b'\n', &mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = String::from_utf8_lossy(&buffer);
                if announced {
                    forward_stdout(&text);
                    continue;
                }
                match parse_kernel_line(&text, expected_token) {
                    None => {}
                    Some(KernelLine::Forward(line)) => forward_stdout(&format!("{line}\n")),
                    Some(KernelLine::Ready {
                        url,
                        token_matches,
                        restored_from_backup,
                    }) => {
                        if !token_matches {
                            eprintln!(
                                "[kernel] ready line token mismatch; using shell-injected master token"
                            );
                        }
                        announced = true;
                        let _ = sender.send(ReadyOutcome::Ready {
                            url,
                            restored_from_backup,
                        });
                    }
                    Some(KernelLine::Locked) => {
                        announced = true;
                        let _ = sender.send(ReadyOutcome::Locked);
                    }
                    Some(KernelLine::BootError(error)) => {
                        announced = true;
                        let _ = sender.send(ReadyOutcome::BootError(error));
                    }
                }
            }
        }
    }
}

pub(super) fn drain_kernel_stderr(stderr: impl Read) {
    let mut reader = BufReader::new(stderr);
    let mut buffer = Vec::new();
    while let Ok(read) = reader.read_until(b'\n', &mut buffer) {
        if read == 0 {
            break;
        }
        let trimmed = String::from_utf8_lossy(&buffer).trim().to_string();
        if !trimmed.is_empty() {
            eprintln!("[kernel] {trimmed}");
        }
        buffer.clear();
    }
}
