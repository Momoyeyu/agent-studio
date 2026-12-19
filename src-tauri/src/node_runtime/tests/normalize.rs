use super::*;

#[test]
fn posix_join_matches_node_path_posix_join() {
    let cases: &[(&[&str], &str)] = &[
        (&["/first/bin", "node"], "/first/bin/node"),
        (&["/first/bin/", "node"], "/first/bin/node"),
        (&["/first/bin//", "node"], "/first/bin/node"),
        (&[".", "node"], "node"),
        (&["./bin", "node"], "bin/node"),
        (&["/a/./b", "node"], "/a/b/node"),
        (&["/a//b", "node"], "/a/b/node"),
        (&["//", "node"], "/node"),
        (&["///a//b/", "node"], "/a/b/node"),
        (&["/a/b/../c", "node"], "/a/c/node"),
        (&["/../a", "node"], "/a/node"),
        (&["..", "node"], "../node"),
        (&["../..", "node"], "../../node"),
        (&["", "node"], "node"),
        (&["/", "node"], "/node"),
        (&["a/b/..", "node"], "a/node"),
        (&["/a/b/c/../../..", "node"], "/node"),
        (&["./././", "node"], "node"),
        (&["...", "node"], ".../node"),
        (&[".hidden", "node"], ".hidden/node"),
        (&["/tmp/dir\\", "node"], "/tmp/dir\\/node"),
        (
            &["with space 中文 (x86)", "node"],
            "with space 中文 (x86)/node",
        ),
        (&["~", "node"], "~/node"),
        (&["~/bin", "node"], "~/bin/node"),
    ];
    for (parts, expected) in cases {
        assert_eq!(
            join_path(HostPlatform::Unix, parts[0], &parts[1..]),
            *expected,
            "{parts:?}"
        );
    }
}

#[test]
fn windows_join_matches_node_path_win32_join() {
    let cases: &[(&[&str], &str)] = &[
        (&[r"C:\a", "node.exe"], r"C:\a\node.exe"),
        (&[r"C:\a\", "node.exe"], r"C:\a\node.exe"),
        (&["C:", "nodejs", "node.exe"], r"C:\nodejs\node.exe"),
        (&[r"C:\", "node.exe"], r"C:\node.exe"),
        (&[".", "node.exe"], "node.exe"),
        (&[r".\bin", "node.exe"], r"bin\node.exe"),
        (
            &["C:/nvm/", "current", "node.exe"],
            r"C:\nvm\current\node.exe",
        ),
        (&[r"\", "node.exe"], r"\node.exe"),
        (&[r"\\", "node.exe"], r"\node.exe"),
        (&[r"\\server\share", "node.exe"], r"\\server\share\node.exe"),
        (
            &[r"\\server\share\a\..", "node.exe"],
            r"\\server\share\node.exe",
        ),
        (
            &[r"\\server\share\", "node.exe"],
            r"\\server\share\node.exe",
        ),
        (&[r"\\?\C:\a\..", "node.exe"], r"\\?\C:\node.exe"),
        (&[r"\\.\C:\a", "node.exe"], r"\\.\C:\a\node.exe"),
        (&["", "nodejs", "node.exe"], r"nodejs\node.exe"),
        (
            &[r"C:\Program Files (x86)", "nodejs", "node.exe"],
            r"C:\Program Files (x86)\nodejs\node.exe",
        ),
        (&[r"D:\tools\..\node", "node.exe"], r"D:\node\node.exe"),
        (&[r"C:foo\..\bar", "node.exe"], r"C:bar\node.exe"),
        (&[r"C:\a\..\..", "node.exe"], r"C:\node.exe"),
        (&[r"\a\..", "node.exe"], r"\node.exe"),
        (
            &[r"\\server\share\..", "node.exe"],
            r"\\server\share\node.exe",
        ),
        (
            &[r"C:\Users\中文 用户\", "AppData", "Local"],
            r"C:\Users\中文 用户\AppData\Local",
        ),
        (&["foo:", "bar"], r".\foo:\bar"),
        (&["foo:", ""], r".\foo:"),
        (&["a", "..", "C:foo", "node.exe"], r".\C:foo\node.exe"),
        (&["a", "..", "C:", "node.exe"], r".\C:\node.exe"),
        (&["1:", "node.exe"], r".\1:\node.exe"),
        (&[r"a\b:", "c"], r".\a\b:\c"),
        (&["a:b", "c"], r"a:b\c"),
        (&["C:foo", "node.exe"], r"C:foo\node.exe"),
        (&["a", "..", "ab:foo"], "ab:foo"),
        (&["a", "..", "x:y", "z"], r".\x:y\z"),
        (&[r"\\?\C:\", "..", "node.exe"], r"\\?\node.exe"),
        (&[r"\\?\C:\a", r"..\..", "node.exe"], r"\\?\node.exe"),
        (&[r"\\.\C:\..", "node.exe"], r"\\.\node.exe"),
        (&[r"\\?\UNC\..", "node.exe"], r"\\?\node.exe"),
        (&[r"\\?\", "node.exe"], r"\\?\node.exe"),
        (&[r"\\.", "node.exe"], r"\\.\node.exe"),
        (&[r"\\?", "node.exe"], r"\\?\node.exe"),
        (
            &[r"\\?\UNC\srv\share\dir", "node.exe"],
            r"\\?\UNC\srv\share\dir\node.exe",
        ),
    ];
    for (parts, expected) in cases {
        assert_eq!(
            join_path(HostPlatform::Windows, parts[0], &parts[1..]),
            *expected,
            "{parts:?}"
        );
    }
}
