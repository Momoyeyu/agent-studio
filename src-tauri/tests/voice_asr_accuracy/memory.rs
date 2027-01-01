#[cfg(windows)]
pub(super) fn pid_memory_mb() -> (Option<f64>, Option<f64>) {
    use windows_sys::Win32::System::{
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };

    let size = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    let mut counters = PROCESS_MEMORY_COUNTERS {
        cb: size,
        ..Default::default()
    };
    // SAFETY: the pseudo-handle is for this process and the output buffer matches cb.
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, size) };
    (
        (ok != 0).then(|| counters.WorkingSetSize as f64 / 1_048_576.0),
        None,
    )
}

#[cfg(not(windows))]
pub(super) fn pid_memory_mb() -> (Option<f64>, Option<f64>) {
    let pid = std::process::id().to_string();
    let rss_mb = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &pid])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .map(|kb| kb / 1_024.0);
    let fp_mb = phys_footprint_mb(&pid);
    (rss_mb, fp_mb)
}

#[cfg(target_os = "macos")]
fn phys_footprint_mb(pid: &str) -> Option<f64> {
    let out = std::process::Command::new("vmmap")
        .args(["--summary", pid])
        .output()
        .ok()?;
    let text = String::from_utf8(out.stdout).ok()?;
    let line = text.lines().find(|l| l.contains("Physical footprint:"))?;
    let raw = line.split(':').nth(1)?.trim();
    let value: f64 = raw
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect::<String>()
        .parse()
        .ok()?;
    Some(match raw.chars().last() {
        Some('K' | 'k') => value / 1_024.0,
        Some('G' | 'g') => value * 1_024.0,
        _ => value,
    })
}

#[cfg(not(any(target_os = "macos", windows)))]
fn phys_footprint_mb(_pid: &str) -> Option<f64> {
    None
}

pub(super) fn loadavg_text() -> String {
    #[cfg(target_os = "macos")]
    let out = std::process::Command::new("sysctl")
        .args(["-n", "vm.loadavg"])
        .output()
        .ok();
    #[cfg(not(target_os = "macos"))]
    let out = None::<std::process::Output>;
    out.and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .or_else(|| std::fs::read_to_string("/proc/loadavg").ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "n/a".into())
}

fn median(samples: &[f64]) -> Option<f64> {
    let mut values = samples.to_owned();
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied()
}

pub(super) fn endpoint_medians(values: &[f64], samples: usize) -> (Option<f64>, Option<f64>) {
    let n = samples.min(values.len());
    (median(&values[..n]), median(&values[values.len() - n..]))
}

#[test]
fn summary_handles_missing_and_partial_memory_samples() {
    assert_eq!(endpoint_medians(&[], 5), (None, None));
    assert_eq!(endpoint_medians(&[25.0], 5), (Some(25.0), Some(25.0)));
    assert_eq!(
        endpoint_medians(&[8., 3., 5., 1., 2., 9.], 3),
        (Some(5.), Some(2.))
    );
}
