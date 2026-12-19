use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReleaseChannel {
    Stable,
    Beta,
}

impl ReleaseChannel {
    pub fn resolve(raw: Option<&str>) -> Self {
        let is_beta = raw
            .map(|value| value.trim().eq_ignore_ascii_case("beta"))
            .unwrap_or(false);
        if is_beta {
            Self::Beta
        } else {
            Self::Stable
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }

    pub const fn is_beta(self) -> bool {
        matches!(self, Self::Beta)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseIdentity {
    pub channel: ReleaseChannel,
    pub app_name: &'static str,
    pub app_id: &'static str,
    pub user_data_dir_name: &'static str,
    pub home_dir_name: &'static str,
    pub build_sha: String,
}

impl ReleaseIdentity {
    pub fn for_channel(channel: ReleaseChannel, build_sha: &str) -> Self {
        let (app_name, app_id, user_data_dir_name, home_dir_name) = match channel {
            ReleaseChannel::Stable => (
                "Agent Studio",
                "dev.agentstudio.app",
                "agent-studio",
                ".agent-studio",
            ),
            ReleaseChannel::Beta => (
                "Agent Studio Beta",
                "dev.agentstudio.app.beta",
                "agent-studio-beta",
                ".agent-studio-beta",
            ),
        };
        Self {
            channel,
            app_name,
            app_id,
            user_data_dir_name,
            home_dir_name,
            build_sha: build_sha.trim().to_string(),
        }
    }

    pub fn current() -> Self {
        let channel = ReleaseChannel::resolve(option_env!("AGENT_STUDIO_CHANNEL"));
        let build_sha = option_env!("AGENT_STUDIO_BUILD_SHA").unwrap_or_default();
        Self::for_channel(channel, build_sha)
    }

    pub fn display_version(&self, base_version: &str) -> String {
        format_channel_version(self.channel, base_version, &self.build_sha)
    }

    pub fn resolve_studio_home(&self) -> PathBuf {
        resolve_studio_home(
            std::env::var("AGENT_STUDIO_HOME").ok().as_deref(),
            os_home_dir().as_deref(),
            self.home_dir_name,
        )
    }

    pub fn resolve_db_path(&self, studio_home: &Path) -> PathBuf {
        resolve_db_path(
            std::env::var("AGENT_STUDIO_DB").ok().as_deref(),
            studio_home,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AppInfo {
    pub version: String,
    pub display_version: String,
    pub channel: ReleaseChannel,
    pub app_name: String,
    pub platform: &'static str,
}

pub fn build_app_info(identity: &ReleaseIdentity, version: &str) -> AppInfo {
    AppInfo {
        version: version.to_string(),
        display_version: identity.display_version(version),
        channel: identity.channel,
        app_name: identity.app_name.to_string(),
        platform: platform_name(),
    }
}

pub const fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "win32"
    } else {
        "linux"
    }
}

// Matches Node `os.homedir()` / `app.getPath('home')` on Windows where `USERPROFILE` wins.
fn os_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    for key in ["USERPROFILE", "HOME"] {
        if let Some(value) = std::env::var_os(key).filter(|value| !value.is_empty()) {
            return Some(PathBuf::from(value));
        }
    }
    std::env::home_dir()
}

pub fn format_channel_version(
    channel: ReleaseChannel,
    base_version: &str,
    build_sha: &str,
) -> String {
    if !channel.is_beta() {
        return base_version.to_string();
    }
    let trimmed = crate::node_runtime::trim_js_whitespace(base_version);
    let base = trimmed.split('-').next().filter(|part| !part.is_empty());
    let base = base.unwrap_or(trimmed);
    let sha: String = crate::node_runtime::trim_js_whitespace(build_sha)
        .chars()
        .take(7)
        .collect();
    let sha = if sha.is_empty() { "dev" } else { sha.as_str() };
    format!("{base}-beta.{sha}")
}

pub fn resolve_studio_home(
    env_home: Option<&str>,
    os_home: Option<&Path>,
    home_dir_name: &str,
) -> PathBuf {
    if let Some(value) = env_home
        .map(crate::node_runtime::trim_js_whitespace)
        .filter(|value| !value.is_empty())
    {
        return PathBuf::from(value);
    }
    os_home
        .map(|home| home.join(home_dir_name))
        .unwrap_or_else(|| PathBuf::from(home_dir_name))
}

pub fn resolve_db_path(env_db: Option<&str>, studio_home: &Path) -> PathBuf {
    if let Some(value) = env_db
        .map(crate::node_runtime::trim_js_whitespace)
        .filter(|value| !value.is_empty())
    {
        return PathBuf::from(value);
    }
    studio_home.join("studio.db")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_resolution_matches_release_channel_ts() {
        for raw in [Some("beta"), Some(" BETA "), Some("Beta\n")] {
            assert_eq!(ReleaseChannel::resolve(raw), ReleaseChannel::Beta);
        }
        for raw in [None, Some(""), Some("stable"), Some("canary"), Some("0")] {
            assert_eq!(ReleaseChannel::resolve(raw), ReleaseChannel::Stable);
        }
    }

    #[test]
    fn identities_match_contract() {
        let stable = ReleaseIdentity::for_channel(ReleaseChannel::Stable, "");
        assert_eq!(stable.app_name, "Agent Studio");
        assert_eq!(stable.app_id, "dev.agentstudio.app");
        assert_eq!(stable.user_data_dir_name, "agent-studio");
        assert_eq!(stable.home_dir_name, ".agent-studio");
        assert_eq!(stable.display_version("0.8.0"), "0.8.0");

        let beta = ReleaseIdentity::for_channel(ReleaseChannel::Beta, "  0123456789abcdef  ");
        assert_eq!(beta.app_name, "Agent Studio Beta");
        assert_eq!(beta.app_id, "dev.agentstudio.app.beta");
        assert_eq!(beta.user_data_dir_name, "agent-studio-beta");
        assert_eq!(beta.home_dir_name, ".agent-studio-beta");
        assert_eq!(
            beta.display_version("0.8.0-beta.1234567"),
            "0.8.0-beta.0123456"
        );
        assert_eq!(
            format_channel_version(ReleaseChannel::Beta, "0.8.0", ""),
            "0.8.0-beta.dev"
        );
    }

    #[test]
    fn home_and_db_resolution_honor_overrides() {
        let os_home = PathBuf::from("/Users/dev");
        assert_eq!(
            resolve_studio_home(Some("  "), Some(&os_home), ".agent-studio-beta"),
            PathBuf::from("/Users/dev/.agent-studio-beta")
        );
        assert_eq!(
            resolve_studio_home(Some(" /tmp/iso "), Some(&os_home), ".agent-studio"),
            PathBuf::from("/tmp/iso")
        );
        let home = PathBuf::from("/tmp/iso");
        assert_eq!(
            resolve_db_path(None, &home),
            PathBuf::from("/tmp/iso/studio.db")
        );
        assert_eq!(
            resolve_db_path(Some(""), &home),
            PathBuf::from("/tmp/iso/studio.db")
        );
        assert_eq!(
            resolve_db_path(Some("/tmp/custom.db"), &home),
            PathBuf::from("/tmp/custom.db")
        );
    }

    #[test]
    fn app_info_serializes_five_contract_fields() {
        let identity = ReleaseIdentity::for_channel(ReleaseChannel::Beta, "abcdef1234");
        let info = build_app_info(&identity, "0.8.0");
        let json = serde_json::to_value(&info).expect("serialize");
        assert_eq!(json["version"], "0.8.0");
        assert_eq!(json["display_version"], "0.8.0-beta.abcdef1");
        assert_eq!(json["channel"], "beta");
        assert_eq!(json["app_name"], "Agent Studio Beta");
        assert!(matches!(
            json["platform"].as_str(),
            Some("darwin" | "win32" | "linux")
        ));
    }

    #[test]
    fn beta_overlay_only_changes_identity_fields() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let stable: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("tauri.conf.json")).expect("stable conf"),
        )
        .expect("stable json");
        let beta: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("tauri.beta.conf.json")).expect("beta conf"),
        )
        .expect("beta json");
        assert_eq!(beta["productName"], "Agent Studio Beta");
        assert_eq!(beta["identifier"], "dev.agentstudio.app.beta");
        assert_eq!(stable["identifier"], "dev.agentstudio.app");

        let mut stable_window = stable["app"]["windows"][0].clone();
        let mut beta_window = beta["app"]["windows"][0].clone();
        assert_eq!(beta_window["title"], "Agent Studio Beta");
        stable_window["title"] = serde_json::Value::Null;
        beta_window["title"] = serde_json::Value::Null;
        assert_eq!(stable_window, beta_window, "beta window options drifted");

        for icon in beta["bundle"]["icon"].as_array().expect("beta icons") {
            let relative = icon.as_str().expect("icon path");
            assert!(relative.starts_with("icons-beta/"), "{relative}");
            assert!(root.join(relative).exists(), "missing {relative}");
        }
    }
}
