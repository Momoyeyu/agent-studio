use super::*;
use std::cell::Cell;

fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

#[test]
fn image_basename_matches_only_node_exe() {
    for good in [
        r"C:\Program Files\nodejs\node.exe",
        "C:/nvm/v24.1.0/NODE.EXE",
        r"\\?\C:\nodejs\Node.Exe",
        "node.exe",
        r"C:\用户\中文\node.exe",
    ] {
        assert!(image_basename_is_node(&utf16(good)), "{good}");
    }
    for bad in [
        "",
        r"C:\nodejs\node.exe.bak",
        r"C:\nodejs\notnode.exe",
        r"C:\node.exe\app.exe",
        r"C:\nodejs\node.exe\",
        r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
    ] {
        assert!(!image_basename_is_node(&utf16(bad)), "{bad}");
    }
}

#[test]
fn parses_peb_and_unicode_string_with_strict_bounds() {
    let mut pbi = [0_u8; 48];
    pbi[8..16].copy_from_slice(&0x0000_7ff6_1234_0000_u64.to_le_bytes());
    assert_eq!(parse_pbi_peb_address(&pbi), Some(0x0000_7ff6_1234_0000));
    assert_eq!(parse_pbi_peb_address(&pbi[..12]), None);
    assert_eq!(parse_pbi_peb_address(&[0_u8; 48]), None);
    assert_eq!(peb_process_parameters_address(0x1000), Some(0x1000 + 0x20));
    assert_eq!(command_line_address(u64::MAX - 0x10), None);

    let mut us = [0_u8; 16];
    let cmd: Vec<u8> = "node kernel\\index.js --daemon"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    us[0..2].copy_from_slice(&(cmd.len() as u16).to_le_bytes());
    us[2..4].copy_from_slice(&((cmd.len() + 2) as u16).to_le_bytes());
    us[8..16].copy_from_slice(&0x2000_u64.to_le_bytes());
    assert_eq!(parse_unicode_string(&us), Ok(Some((0x2000, cmd.len()))));
    assert_eq!(
        decode_utf16le(&cmd).as_deref(),
        Ok("node kernel\\index.js --daemon")
    );
    assert!(is_legacy_kernel_command(
        &decode_utf16le(&cmd).expect("decode")
    ));

    let mut empty = us;
    empty[0..2].copy_from_slice(&0_u16.to_le_bytes());
    assert_eq!(parse_unicode_string(&empty), Ok(None));

    let mut odd = us;
    odd[0..2].copy_from_slice(&3_u16.to_le_bytes());
    assert_eq!(
        parse_unicode_string(&odd),
        Err(NativeCmdlineError::InvalidData)
    );

    let mut over_max = us;
    over_max[2..4].copy_from_slice(&2_u16.to_le_bytes());
    assert_eq!(
        parse_unicode_string(&over_max),
        Err(NativeCmdlineError::InvalidData)
    );

    let mut null_buf = us;
    null_buf[8..16].copy_from_slice(&0_u64.to_le_bytes());
    assert_eq!(
        parse_unicode_string(&null_buf),
        Err(NativeCmdlineError::InvalidData)
    );

    let mut overflow = us;
    overflow[8..16].copy_from_slice(&(u64::MAX - 1).to_le_bytes());
    assert_eq!(
        parse_unicode_string(&overflow),
        Err(NativeCmdlineError::InvalidData)
    );
    assert_eq!(
        parse_unicode_string(&us[..15]),
        Err(NativeCmdlineError::InvalidData)
    );
    assert_eq!(
        decode_utf16le(&[0x41]),
        Err(NativeCmdlineError::InvalidData)
    );
    // Lone surrogate decodes lossily without panicking.
    assert!(decode_utf16le(&[0x00, 0xd8, 0x41, 0x00]).is_ok());
    let cjk: Vec<u8> = "node C:\\中文\\kernel\\index.mjs"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    assert!(is_legacy_kernel_command(
        &decode_utf16le(&cjk).expect("cjk")
    ));
}

#[test]
fn tiered_verification_avoids_powershell_and_fails_closed() {
    let running = AtomicBool::new(false);
    let ps_calls = Cell::new(0_u32);
    let native_calls = Cell::new(0_u32);
    let ps_budget = Cell::new(Duration::ZERO);
    let run_ps = |_: u32, budget: Duration| {
        ps_calls.set(ps_calls.get() + 1);
        ps_budget.set(budget);
        Some("node kernel/index.js --daemon".to_string())
    };

    // Tier 1: recycled non-node PID -> reject immediately.
    assert!(!verify_legacy_kernel(
        42,
        1,
        Duration::from_secs(10),
        &running,
        |_| (ImageCheck::NotNode, true),
        |_| {
            native_calls.set(native_calls.get() + 1);
            Ok(String::new())
        },
        run_ps,
    ));
    assert_eq!((native_calls.get(), ps_calls.get()), (0, 0));

    // Guard own/invalid PIDs and exited processes.
    assert!(!verify_legacy_kernel(
        1,
        1,
        Duration::from_secs(10),
        &running,
        |_| (ImageCheck::Node, true),
        |_| Ok("--daemon".into()),
        run_ps,
    ));
    assert!(!verify_legacy_kernel(
        42,
        1,
        Duration::from_secs(10),
        &running,
        |_| (ImageCheck::Exited, true),
        |_| Ok("--daemon".into()),
        run_ps,
    ));

    // Tier 2: native command line decides without PowerShell (both match and non-match).
    assert!(verify_legacy_kernel(
        42,
        1,
        Duration::from_secs(10),
        &running,
        |_| (ImageCheck::Node, true),
        |_| {
            native_calls.set(native_calls.get() + 1);
            Ok(r"node C:\app\kernel\index.js".into())
        },
        run_ps,
    ));
    assert!(!verify_legacy_kernel(
        42,
        1,
        Duration::from_secs(10),
        &running,
        |_| (ImageCheck::Node, true),
        |_| Ok("node server.js".into()),
        run_ps,
    ));
    assert_eq!(ps_calls.get(), 0);

    // Tier 3: native failure / WoW64 / no VM read / unknown image -> PowerShell with clamped budget.
    for (image, native) in [
        ((ImageCheck::Node, true), Err(NativeCmdlineError::Wow64)),
        (
            (ImageCheck::Node, true),
            Err(NativeCmdlineError::Unavailable),
        ),
        ((ImageCheck::Node, false), Ok(String::new())),
        ((ImageCheck::Unknown, false), Ok(String::new())),
    ] {
        ps_calls.set(0);
        assert!(verify_legacy_kernel(
            42,
            1,
            Duration::from_secs(3),
            &running,
            |_| image,
            |_| native,
            run_ps,
        ));
        assert_eq!(ps_calls.get(), 1);
        assert_eq!(ps_budget.get(), Duration::from_secs(3));
    }

    // PowerShell timeout -> fail closed; insufficient budget -> skip PowerShell entirely.
    ps_calls.set(0);
    assert!(!verify_legacy_kernel(
        42,
        1,
        Duration::from_secs(20),
        &running,
        |_| (ImageCheck::Unknown, false),
        |_| Err(NativeCmdlineError::Unavailable),
        |_, budget| {
            ps_calls.set(ps_calls.get() + 1);
            assert_eq!(budget, POWERSHELL_FALLBACK_TIMEOUT);
            None
        },
    ));
    assert_eq!(ps_calls.get(), 1);

    ps_calls.set(0);
    assert!(!verify_legacy_kernel(
        42,
        1,
        Duration::from_millis(200),
        &running,
        |_| (ImageCheck::Unknown, false),
        |_| Err(NativeCmdlineError::Unavailable),
        run_ps,
    ));
    assert_eq!(ps_calls.get(), 0);

    let stopping = AtomicBool::new(true);
    assert!(!verify_legacy_kernel(
        42,
        1,
        Duration::from_secs(10),
        &stopping,
        |_| (ImageCheck::Node, true),
        |_| Ok("--daemon".into()),
        run_ps,
    ));
    assert_eq!(ps_calls.get(), 0);
}
