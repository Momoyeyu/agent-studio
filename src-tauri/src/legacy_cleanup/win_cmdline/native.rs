use std::cell::Cell;
use std::ffi::c_void;

use super::{
    command_line_address, decode_utf16le, image_basename_is_node, parse_pbi_peb_address,
    parse_remote_pointer, parse_unicode_string, peb_process_parameters_address, ImageCheck,
    NativeCmdlineError,
};

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const PROCESS_VM_READ: u32 = 0x0010;
const SYNCHRONIZE: u32 = 0x0010_0000;
const PROCESS_NAME_WIN32: u32 = 0;
const PROCESS_BASIC_INFORMATION_CLASS: i32 = 0;
const WAIT_TIMEOUT: u32 = 0x0000_0102;
const ERROR_ACCESS_DENIED: u32 = 5;
const ERROR_INVALID_PARAMETER: u32 = 87;
const IMAGE_FILE_MACHINE_UNKNOWN: u16 = 0;
const IMAGE_FILE_MACHINE_I386: u16 = 0x014C;
const IMAGE_FILE_MACHINE_ARMNT: u16 = 0x01C4;
const IMAGE_PATH_BUFFER_UNITS: usize = 1024;

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn QueryFullProcessImageNameW(
        process: *mut c_void,
        flags: u32,
        buffer: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn ReadProcessMemory(
        process: *mut c_void,
        address: *const c_void,
        buffer: *mut c_void,
        size: usize,
        read: *mut usize,
    ) -> i32;
    fn IsWow64Process2(
        process: *mut c_void,
        process_machine: *mut u16,
        native_machine: *mut u16,
    ) -> i32;
    fn IsWow64Process(process: *mut c_void, wow64: *mut i32) -> i32;
    fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
    fn CloseHandle(handle: *mut c_void) -> i32;
    fn GetLastError() -> u32;
}

// MSVC SDKs without the WDK do not ship `ntdll.lib`; `raw-dylib` links `ntdll.dll` directly.
#[link(name = "ntdll.dll", kind = "raw-dylib", modifiers = "+verbatim")]
extern "system" {
    fn NtQueryInformationProcess(
        process: *mut c_void,
        info_class: i32,
        info: *mut c_void,
        info_length: u32,
        return_length: *mut u32,
    ) -> i32;
}

struct OwnedHandle(*mut c_void);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: `self.0` is a valid non-null handle owned exclusively by this guard.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

// Holds one process handle across Tier 1 and Tier 2 so the PID cannot be recycled in between.
pub(in crate::legacy_cleanup) struct NativeProbe {
    handle: Option<OwnedHandle>,
    can_read_memory: bool,
    open_failed_invalid_pid: bool,
    has_exited: Cell<bool>,
}

impl NativeProbe {
    pub(in crate::legacy_cleanup) fn open(pid: u32) -> Self {
        // SAFETY: `OpenProcess` returns null on failure; non-null handles are wrapped in `OwnedHandle`.
        unsafe {
            let full = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ | SYNCHRONIZE,
                0,
                pid,
            );
            if !full.is_null() {
                return Self {
                    handle: Some(OwnedHandle(full)),
                    can_read_memory: true,
                    open_failed_invalid_pid: false,
                    has_exited: Cell::new(false),
                };
            }
            let error = GetLastError();
            if error == ERROR_INVALID_PARAMETER {
                return Self {
                    handle: None,
                    can_read_memory: false,
                    open_failed_invalid_pid: true,
                    has_exited: Cell::new(true),
                };
            }
            if error == ERROR_ACCESS_DENIED {
                let limited = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
                if !limited.is_null() {
                    return Self {
                        handle: Some(OwnedHandle(limited)),
                        can_read_memory: false,
                        open_failed_invalid_pid: false,
                        has_exited: Cell::new(false),
                    };
                }
            }
            Self {
                handle: None,
                can_read_memory: false,
                open_failed_invalid_pid: false,
                has_exited: Cell::new(false),
            }
        }
    }

    pub(in crate::legacy_cleanup) fn check_image(&self) -> (ImageCheck, bool) {
        let Some(handle) = self.handle.as_ref() else {
            return if self.open_failed_invalid_pid {
                (ImageCheck::Exited, false)
            } else {
                (ImageCheck::Unknown, false)
            };
        };
        if self.exited(handle) {
            return (ImageCheck::Exited, self.can_read_memory);
        }
        let mut buffer = [0_u16; IMAGE_PATH_BUFFER_UNITS];
        let mut size = IMAGE_PATH_BUFFER_UNITS as u32;
        // SAFETY: `buffer` is writable for `size` UTF-16 units; `handle.0` is a live handle.
        let ok = unsafe {
            QueryFullProcessImageNameW(handle.0, PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut size)
        };
        if ok == 0 {
            return if self.exited(handle) {
                (ImageCheck::Exited, self.can_read_memory)
            } else {
                (ImageCheck::Unknown, self.can_read_memory)
            };
        }
        let used = (size as usize).min(buffer.len());
        if image_basename_is_node(&buffer[..used]) {
            (ImageCheck::Node, self.can_read_memory)
        } else {
            (ImageCheck::NotNode, self.can_read_memory)
        }
    }

    pub(in crate::legacy_cleanup) fn read_command_line(
        &self,
    ) -> Result<String, NativeCmdlineError> {
        let handle = self
            .handle
            .as_ref()
            .ok_or(NativeCmdlineError::Unavailable)?;
        if !self.can_read_memory {
            return Err(NativeCmdlineError::Unavailable);
        }
        if is_wow64(handle) {
            return Err(NativeCmdlineError::Wow64);
        }
        let mut pbi = [0_u8; 48];
        let mut returned = 0_u32;
        // SAFETY: `pbi` is a 48-byte writable buffer matching 64-bit `PROCESS_BASIC_INFORMATION`.
        let status = unsafe {
            NtQueryInformationProcess(
                handle.0,
                PROCESS_BASIC_INFORMATION_CLASS,
                pbi.as_mut_ptr().cast(),
                pbi.len() as u32,
                &mut returned,
            )
        };
        if status != 0 {
            return Err(NativeCmdlineError::Unavailable);
        }
        let peb = parse_pbi_peb_address(&pbi).ok_or(NativeCmdlineError::InvalidData)?;
        let params_ptr = read_exact_remote(handle, peb_process_parameters_address(peb), 8)?;
        let params = parse_remote_pointer(&params_ptr).ok_or(NativeCmdlineError::InvalidData)?;
        let unicode_bytes = read_exact_remote(handle, command_line_address(params), 16)?;
        let Some((data, length)) = parse_unicode_string(&unicode_bytes)? else {
            return Ok(String::new());
        };
        let raw = read_exact_remote_vec(handle, data, length)?;
        decode_utf16le(&raw)
    }

    fn exited(&self, handle: &OwnedHandle) -> bool {
        if self.has_exited.get() {
            return true;
        }
        // SAFETY: zero-timeout poll on a live handle opened with `SYNCHRONIZE`.
        let exited = unsafe { WaitForSingleObject(handle.0, 0) != WAIT_TIMEOUT };
        if exited {
            self.has_exited.set(true);
        }
        exited
    }
}

fn is_wow64(handle: &OwnedHandle) -> bool {
    if cfg!(target_pointer_width = "32") {
        return true;
    }
    let mut process_machine = IMAGE_FILE_MACHINE_UNKNOWN;
    let mut native_machine = IMAGE_FILE_MACHINE_UNKNOWN;
    // SAFETY: both out-pointers reference initialized stack `u16`s.
    let ok = unsafe { IsWow64Process2(handle.0, &mut process_machine, &mut native_machine) };
    if ok != 0 {
        return matches!(
            process_machine,
            IMAGE_FILE_MACHINE_I386 | IMAGE_FILE_MACHINE_ARMNT
        );
    }
    let mut wow64 = 0_i32;
    // SAFETY: fallback for Windows < 10 1709; `wow64` is a valid `i32` out-pointer.
    if unsafe { IsWow64Process(handle.0, &mut wow64) } != 0 {
        return wow64 != 0;
    }
    true
}

fn read_exact_remote(
    handle: &OwnedHandle,
    address: Option<u64>,
    length: usize,
) -> Result<Vec<u8>, NativeCmdlineError> {
    let address = address.ok_or(NativeCmdlineError::InvalidData)?;
    read_exact_remote_vec(handle, address, length)
}

fn read_exact_remote_vec(
    handle: &OwnedHandle,
    address: u64,
    length: usize,
) -> Result<Vec<u8>, NativeCmdlineError> {
    let mut buffer = vec![0_u8; length];
    let mut read = 0_usize;
    // SAFETY: remote address is only passed to the OS; `buffer` is writable for `length` bytes.
    let ok = unsafe {
        ReadProcessMemory(
            handle.0,
            address as usize as *const c_void,
            buffer.as_mut_ptr().cast(),
            length,
            &mut read,
        )
    };
    if ok == 0 || read != length {
        return Err(NativeCmdlineError::Unavailable);
    }
    Ok(buffer)
}
