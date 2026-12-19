#[cfg(any(windows, test))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(windows, test))]
use std::time::Duration;

#[cfg(any(windows, test))]
use super::is_legacy_kernel_command;

#[cfg(any(windows, test))]
pub(super) const POWERSHELL_FALLBACK_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(any(windows, test))]
pub(super) const MIN_FALLBACK_BUDGET: Duration = Duration::from_millis(500);
#[cfg(any(windows, test))]
pub(super) const MAX_CMDLINE_BYTES: usize = 64 * 1024;
#[cfg(any(windows, test))]
const PBI_PEB_ADDRESS_OFFSET: usize = 0x08;
#[cfg(any(windows, test))]
const PEB_PROCESS_PARAMETERS_OFFSET: u64 = 0x20;
#[cfg(any(windows, test))]
const UPP_COMMAND_LINE_OFFSET: u64 = 0x70;

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ImageCheck {
    Node,
    NotNode,
    Unknown,
    Exited,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NativeCmdlineError {
    Wow64,
    Unavailable,
    InvalidData,
}

#[cfg(windows)]
pub(super) fn powershell_command(pid: u32) -> String {
    format!("(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\").CommandLine")
}

// Tiered verification so PowerShell cold starts cannot stall or fail-close normal Windows checks:
// 1. `QueryFullProcessImageNameW` rejects recycled non-`node.exe` PIDs in <1ms (even elevated ones).
// 2. Native PEB `CommandLine` read (same source WMI uses) on the same handle.
// 3. Only if native inspection is unavailable (e.g. WoW64 or denied `PROCESS_VM_READ`), fall back to
//    `powershell.exe` bounded by `remaining`; every failure is fail-closed (never kill).
#[cfg(any(windows, test))]
pub(super) fn verify_legacy_kernel(
    pid: u32,
    own_pid: u32,
    remaining: Duration,
    stopping: &AtomicBool,
    check_image: impl FnOnce(u32) -> (ImageCheck, bool),
    read_native_cmdline: impl FnOnce(u32) -> Result<String, NativeCmdlineError>,
    run_powershell: impl FnOnce(u32, Duration) -> Option<String>,
) -> bool {
    if pid <= 1 || pid == own_pid || stopping.load(Ordering::SeqCst) {
        return false;
    }
    match check_image(pid) {
        (ImageCheck::NotNode | ImageCheck::Exited, _) => return false,
        (ImageCheck::Node, true) => {
            if let Ok(command) = read_native_cmdline(pid) {
                return is_legacy_kernel_command(&command);
            }
        }
        (ImageCheck::Node, false) | (ImageCheck::Unknown, _) => {}
    }
    if stopping.load(Ordering::SeqCst) {
        return false;
    }
    let budget = POWERSHELL_FALLBACK_TIMEOUT.min(remaining);
    if budget < MIN_FALLBACK_BUDGET {
        return false;
    }
    run_powershell(pid, budget)
        .map(|command| is_legacy_kernel_command(&command))
        .unwrap_or(false)
}

#[cfg(any(windows, test))]
pub(super) fn image_basename_is_node(path: &[u16]) -> bool {
    const NODE_EXE: [u16; 8] = [
        b'n' as u16,
        b'o' as u16,
        b'd' as u16,
        b'e' as u16,
        b'.' as u16,
        b'e' as u16,
        b'x' as u16,
        b'e' as u16,
    ];
    let trimmed_len = path
        .iter()
        .rposition(|unit| *unit != 0)
        .map(|index| index + 1)
        .unwrap_or(0);
    let path = &path[..trimmed_len];
    if path
        .last()
        .is_some_and(|unit| *unit == b'\\' as u16 || *unit == b'/' as u16)
    {
        return false;
    }
    let start = path
        .iter()
        .rposition(|unit| *unit == b'\\' as u16 || *unit == b'/' as u16)
        .map(|index| index + 1)
        .unwrap_or(0);
    let base = &path[start..];
    base.len() == NODE_EXE.len()
        && base
            .iter()
            .zip(NODE_EXE.iter())
            .all(|(a, b)| *a < 128 && (*a as u8).eq_ignore_ascii_case(&(*b as u8)))
}

#[cfg(any(windows, test))]
pub(super) fn parse_pbi_peb_address(buffer: &[u8]) -> Option<u64> {
    let slice = buffer.get(PBI_PEB_ADDRESS_OFFSET..PBI_PEB_ADDRESS_OFFSET + 8)?;
    parse_remote_pointer(slice)
}

#[cfg(any(windows, test))]
pub(super) fn parse_remote_pointer(buffer: &[u8]) -> Option<u64> {
    let bytes: [u8; 8] = buffer.try_into().ok()?;
    let address = u64::from_le_bytes(bytes);
    (address != 0).then_some(address)
}

#[cfg(any(windows, test))]
pub(super) const fn remote_address(base: u64, offset: u64) -> Option<u64> {
    match base.checked_add(offset) {
        Some(address) if address != 0 => Some(address),
        _ => None,
    }
}

// Parses a 64-bit `UNICODE_STRING` (`Length`, `MaximumLength`, 4B pad, `Buffer`). Returns
// `Ok(None)` for an empty command line.
#[cfg(any(windows, test))]
pub(super) fn parse_unicode_string(
    buffer: &[u8],
) -> Result<Option<(u64, usize)>, NativeCmdlineError> {
    if buffer.len() < 16 {
        return Err(NativeCmdlineError::InvalidData);
    }
    let length = usize::from(u16::from_le_bytes([buffer[0], buffer[1]]));
    let max_length = usize::from(u16::from_le_bytes([buffer[2], buffer[3]]));
    if length == 0 {
        return Ok(None);
    }
    let data = u64::from_le_bytes(
        buffer[8..16]
            .try_into()
            .map_err(|_| NativeCmdlineError::InvalidData)?,
    );
    if length > max_length
        || !length.is_multiple_of(2)
        || length > MAX_CMDLINE_BYTES
        || data == 0
        || data.checked_add(length as u64).is_none()
    {
        return Err(NativeCmdlineError::InvalidData);
    }
    Ok(Some((data, length)))
}

#[cfg(any(windows, test))]
pub(super) fn decode_utf16le(bytes: &[u8]) -> Result<String, NativeCmdlineError> {
    if !bytes.len().is_multiple_of(2) || bytes.len() > MAX_CMDLINE_BYTES {
        return Err(NativeCmdlineError::InvalidData);
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    Ok(String::from_utf16_lossy(&units))
}

#[cfg(any(windows, test))]
pub(super) const fn peb_process_parameters_address(peb: u64) -> Option<u64> {
    remote_address(peb, PEB_PROCESS_PARAMETERS_OFFSET)
}

#[cfg(any(windows, test))]
pub(super) const fn command_line_address(parameters: u64) -> Option<u64> {
    remote_address(parameters, UPP_COMMAND_LINE_OFFSET)
}

#[cfg(windows)]
pub(super) mod native;

#[cfg(test)]
mod tests;
