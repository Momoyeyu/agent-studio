use tauri::webview::NewWindowResponse;
use tauri::{Url, Wry};

use crate::external_url::open_denied_if_external;

pub const DEV_SERVER_SCHEME: &str = "http";
pub const DEV_SERVER_HOST: &str = "localhost";
pub const DEV_SERVER_PORT: u16 = 5173;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellPlatform {
    Unix,
    Windows,
}

impl ShellPlatform {
    pub const fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Unix
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevOrigin {
    pub scheme: String,
    pub host: String,
    pub port: Option<u16>,
}

impl DevOrigin {
    pub fn from_url(url: &Url) -> Option<Self> {
        Some(Self {
            scheme: url.scheme().to_string(),
            host: url.host_str()?.to_string(),
            port: url.port_or_known_default(),
        })
    }

    pub fn default_vite() -> Self {
        Self {
            scheme: DEV_SERVER_SCHEME.to_string(),
            host: DEV_SERVER_HOST.to_string(),
            port: Some(DEV_SERVER_PORT),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavigationPolicy {
    Dev(DevOrigin),
    Prod { use_https_scheme: bool },
}

impl NavigationPolicy {
    pub fn current(dev_url: Option<&Url>, use_https_scheme: bool) -> Self {
        if !tauri::is_dev() {
            return Self::Prod { use_https_scheme };
        }
        Self::Dev(
            dev_url
                .and_then(DevOrigin::from_url)
                .unwrap_or_else(DevOrigin::default_vite),
        )
    }
}

pub fn is_allowed_app_navigation(url: &Url, is_dev: bool) -> bool {
    let policy = if is_dev {
        NavigationPolicy::Dev(DevOrigin::default_vite())
    } else {
        NavigationPolicy::Prod {
            use_https_scheme: false,
        }
    };
    is_allowed_navigation_on(url, &policy, ShellPlatform::current())
}

pub fn is_allowed_navigation_on(
    url: &Url,
    policy: &NavigationPolicy,
    platform: ShellPlatform,
) -> bool {
    // Block credential-based origin spoofing such as `http://localhost:5173@evil.com/`.
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.as_str() == "about:blank" {
        return true;
    }
    match policy {
        NavigationPolicy::Dev(origin) => {
            url.scheme() == origin.scheme
                && url.host_str() == Some(origin.host.as_str())
                && url.port_or_known_default() == origin.port
        }
        NavigationPolicy::Prod { use_https_scheme } => {
            let origin_ok = match platform {
                ShellPlatform::Unix => {
                    url.scheme() == "tauri"
                        && url
                            .domain()
                            .is_some_and(|host| host.eq_ignore_ascii_case("localhost"))
                        && url.port().is_none()
                }
                ShellPlatform::Windows => {
                    let scheme = if *use_https_scheme { "https" } else { "http" };
                    url.scheme() == scheme
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                }
            };
            origin_ok && matches!(url.path(), "" | "/" | "/index.html")
        }
    }
}

pub fn guard_navigation(url: &Url, policy: &NavigationPolicy) -> bool {
    if is_allowed_navigation_on(url, policy, ShellPlatform::current()) {
        return true;
    }
    open_denied_if_external(url);
    false
}

pub fn guard_new_window(url: &Url) -> NewWindowResponse<Wry> {
    open_denied_if_external(url);
    NewWindowResponse::Deny
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).expect(raw)
    }

    const PROD: NavigationPolicy = NavigationPolicy::Prod {
        use_https_scheme: false,
    };

    fn dev() -> NavigationPolicy {
        NavigationPolicy::Dev(DevOrigin::default_vite())
    }

    #[test]
    fn allows_embedded_app_origins_in_prod_per_platform() {
        for raw in [
            "tauri://localhost/",
            "tauri://localhost",
            "tauri://localhost/index.html",
            "tauri://localhost/?a=1#b",
            "tauri://LOCALHOST/",
        ] {
            assert!(
                is_allowed_navigation_on(&url(raw), &PROD, ShellPlatform::Unix),
                "{raw}"
            );
        }
        for raw in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html?x=1#top",
            "http://tauri.localhost:80/",
        ] {
            assert!(
                is_allowed_navigation_on(&url(raw), &PROD, ShellPlatform::Windows),
                "{raw}"
            );
        }
        let https_prod = NavigationPolicy::Prod {
            use_https_scheme: true,
        };
        assert!(is_allowed_navigation_on(
            &url("https://tauri.localhost/"),
            &https_prod,
            ShellPlatform::Windows
        ));
        assert!(!is_allowed_navigation_on(
            &url("tauri://localhost/"),
            &PROD,
            ShellPlatform::Windows
        ));
        assert!(!is_allowed_navigation_on(
            &url("http://tauri.localhost/"),
            &PROD,
            ShellPlatform::Unix
        ));
    }

    #[test]
    fn allows_configured_dev_origin_and_about_blank_only_when_expected() {
        assert!(is_allowed_navigation_on(
            &url("http://localhost:5173/some/path?a=1#hash"),
            &dev(),
            ShellPlatform::Unix
        ));
        let custom = NavigationPolicy::Dev(
            DevOrigin::from_url(&url("http://127.0.0.1:5174/")).expect("dev origin"),
        );
        assert!(is_allowed_navigation_on(
            &url("http://127.0.0.1:5174/index.html"),
            &custom,
            ShellPlatform::Unix
        ));
        assert!(is_allowed_navigation_on(
            &url("about:blank"),
            &PROD,
            ShellPlatform::Unix
        ));
        for raw in [
            "http://localhost:5173/",
            "http://127.0.0.1:5173/",
            "http://localhost:5173@evil.com/",
        ] {
            let allowed = if raw.ends_with("5173/") && raw.contains("localhost") {
                is_allowed_navigation_on(&url(raw), &PROD, ShellPlatform::Unix)
            } else {
                is_allowed_navigation_on(&url(raw), &dev(), ShellPlatform::Unix)
            };
            assert!(!allowed, "{raw}");
        }
        assert!(is_allowed_app_navigation(&url("about:blank"), false));
    }

    #[test]
    fn denies_external_and_dangerous_navigations_in_prod() {
        for raw in [
            "https://github.com/Momoyeyu/agent-studio",
            "http://localhost:5174/",
            "http://127.0.0.1:49152/rpc/snapshot",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
            "mailto:a@b.com",
            "tauri://localhost/settings",
            "tauri://localhost:8080/",
            "tauri://user@localhost/",
            "https://tauri.localhost/",
            "http://tauri.localhost./",
        ] {
            assert!(
                !is_allowed_navigation_on(&url(raw), &PROD, ShellPlatform::Windows),
                "{raw}"
            );
            if !raw.starts_with("http://tauri.localhost") && !raw.starts_with("https://tauri") {
                assert!(
                    !is_allowed_navigation_on(&url(raw), &PROD, ShellPlatform::Unix),
                    "{raw}"
                );
            }
        }
        assert!(matches!(
            guard_new_window(&url("about:blank")),
            NewWindowResponse::Deny
        ));
        assert!(matches!(
            guard_new_window(&url("javascript:alert(1)")),
            NewWindowResponse::Deny
        ));
        assert!(!guard_navigation(&url("file:///etc/passwd"), &PROD));
        assert!(!guard_navigation(&url("javascript:alert(1)"), &PROD));
        // The other platform's app origin is denied without opening a browser.
        let other_origin = if cfg!(windows) {
            "tauri://localhost/"
        } else {
            "http://tauri.localhost/"
        };
        assert!(!guard_navigation(&url(other_origin), &PROD));
    }
}
