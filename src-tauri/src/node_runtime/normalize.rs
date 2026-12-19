use super::HostPlatform;

struct WindowsRoot {
    device: String,
    root_end: usize,
    is_absolute: bool,
    unc_root: Option<String>,
}

impl WindowsRoot {
    fn rooted_slash() -> Self {
        Self {
            device: String::new(),
            root_end: 1,
            is_absolute: true,
            unc_root: None,
        }
    }
}

pub(super) fn join_path(platform: HostPlatform, base: &str, segments: &[&str]) -> String {
    let parts: Vec<&str> = std::iter::once(base)
        .chain(segments.iter().copied())
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        return ".".to_string();
    }
    if platform.is_windows() {
        return join_windows(&parts);
    }
    normalize_posix(&parts.join("/"))
}

fn normalize_posix(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let is_absolute = path.starts_with('/');
    let trailing_separator = path.ends_with('/');
    let mut normalized = normalize_string(path.as_bytes(), !is_absolute, is_posix_sep, '/');
    if normalized.is_empty() {
        if is_absolute {
            return "/".to_string();
        }
        return if trailing_separator { "./" } else { "." }.to_string();
    }
    if trailing_separator {
        normalized.push('/');
    }
    if is_absolute {
        return format!("/{normalized}");
    }
    normalized
}

fn join_windows(parts: &[&str]) -> String {
    let first_bytes = parts[0].as_bytes();
    let mut joined = parts.join("\\");
    let mut needs_replace = true;
    let mut slash_count = 0;
    if first_bytes.first().copied().is_some_and(is_win_sep) {
        slash_count = 1;
        if first_bytes.get(1).copied().is_some_and(is_win_sep) {
            slash_count = 2;
            if first_bytes.len() > 2 {
                if is_win_sep(first_bytes[2]) {
                    slash_count = 3;
                } else {
                    needs_replace = false;
                }
            }
        }
    }
    if needs_replace {
        let bytes = joined.as_bytes();
        while slash_count < bytes.len() && is_win_sep(bytes[slash_count]) {
            slash_count += 1;
        }
        if slash_count >= 2 {
            joined = format!("\\{}", &joined[slash_count..]);
        }
    }
    normalize_windows(&joined)
}

fn normalize_windows(path: &str) -> String {
    let bytes = path.as_bytes();
    let len = bytes.len();
    if len == 0 {
        return ".".to_string();
    }
    if len == 1 {
        return if is_win_sep(bytes[0]) {
            "\\".to_string()
        } else {
            path.to_string()
        };
    }
    let root = parse_windows_root(path);
    if let Some(unc_root) = root.unc_root {
        return unc_root;
    }
    let mut tail = if root.root_end < len {
        normalize_string(&bytes[root.root_end..], !root.is_absolute, is_win_sep, '\\')
    } else {
        String::new()
    };
    if tail.is_empty() && !root.is_absolute {
        tail.push('.');
    }
    if !tail.is_empty() && is_win_sep(bytes[len - 1]) {
        tail.push('\\');
    }
    if !root.is_absolute && root.device.is_empty() && needs_dot_prefix(bytes, &tail) {
        return format!(r".\{tail}");
    }
    if root.is_absolute {
        return format!("{}\\{tail}", root.device);
    }
    format!("{}{tail}", root.device)
}

// Node CVE-2024-36139 guard: keep relative tails from turning into drive/ADS paths on Windows.
fn needs_dot_prefix(path: &[u8], tail: &str) -> bool {
    let tail_bytes = tail.as_bytes();
    if tail_bytes.len() >= 2 && tail_bytes[0].is_ascii_alphabetic() && tail_bytes[1] == b':' {
        return true;
    }
    path.iter()
        .enumerate()
        .any(|(index, &byte)| byte == b':' && path.get(index + 1).copied().is_none_or(is_win_sep))
}

fn parse_windows_root(path: &str) -> WindowsRoot {
    let bytes = path.as_bytes();
    if is_win_sep(bytes[0]) {
        if is_win_sep(bytes[1]) {
            return parse_unc_root(path);
        }
        return WindowsRoot::rooted_slash();
    }
    if bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let rooted = bytes.len() > 2 && is_win_sep(bytes[2]);
        return WindowsRoot {
            device: path[..2].to_string(),
            root_end: if rooted { 3 } else { 2 },
            is_absolute: rooted,
            unc_root: None,
        };
    }
    WindowsRoot {
        device: String::new(),
        root_end: 0,
        is_absolute: false,
        unc_root: None,
    }
}

fn parse_unc_root(path: &str) -> WindowsRoot {
    let bytes = path.as_bytes();
    let len = bytes.len();
    let server_end = scan_until_sep(bytes, 2);
    if server_end >= len || server_end == 2 {
        return WindowsRoot::rooted_slash();
    }
    let share_start = skip_seps(bytes, server_end);
    if share_start >= len {
        return WindowsRoot::rooted_slash();
    }
    let server = &path[2..server_end];
    if server == "." || server == "?" {
        return WindowsRoot {
            device: format!(r"\\{server}"),
            root_end: 4,
            is_absolute: true,
            unc_root: None,
        };
    }
    let share_end = scan_until_sep(bytes, share_start);
    let share = &path[share_start..share_end];
    if share_end == len {
        return WindowsRoot {
            device: String::new(),
            root_end: len,
            is_absolute: true,
            unc_root: Some(format!(r"\\{server}\{share}\")),
        };
    }
    WindowsRoot {
        device: format!(r"\\{server}\{share}"),
        root_end: share_end + 1,
        is_absolute: true,
        unc_root: None,
    }
}

fn scan_until_sep(bytes: &[u8], start: usize) -> usize {
    let mut index = start;
    while index < bytes.len() && !is_win_sep(bytes[index]) {
        index += 1;
    }
    index
}

fn skip_seps(bytes: &[u8], start: usize) -> usize {
    let mut index = start;
    while index < bytes.len() && is_win_sep(bytes[index]) {
        index += 1;
    }
    index
}

fn normalize_string(
    bytes: &[u8],
    allow_above_root: bool,
    is_sep: fn(u8) -> bool,
    separator: char,
) -> String {
    let mut segments: Vec<&[u8]> = Vec::new();
    let mut index = 0;
    while index <= bytes.len() {
        let start = index;
        while index < bytes.len() && !is_sep(bytes[index]) {
            index += 1;
        }
        match &bytes[start..index] {
            b"" | b"." => {}
            b".." => match segments.last() {
                Some(&last) if last != b".." => {
                    segments.pop();
                }
                _ if allow_above_root => segments.push(b".."),
                _ => {}
            },
            segment => segments.push(segment),
        }
        index += 1;
    }
    let mut out = String::new();
    for (position, segment) in segments.iter().enumerate() {
        if position > 0 {
            out.push(separator);
        }
        out.push_str(std::str::from_utf8(segment).unwrap_or_default());
    }
    out
}

fn is_posix_sep(byte: u8) -> bool {
    byte == b'/'
}

fn is_win_sep(byte: u8) -> bool {
    byte == b'/' || byte == b'\\'
}
