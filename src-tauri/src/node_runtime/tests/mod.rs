mod bundled;
mod candidates;
mod exec;
mod normalize;

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

pub(super) use super::normalize::join_path;
pub(super) use super::paths::{
    compare_nvm_versions_desc, is_nvm_version_dir, requires_existing_path,
};
pub(super) use super::*;

#[derive(Default)]
pub(super) struct FakeHost {
    pub platform_value: Option<HostPlatform>,
    pub home_value: String,
    pub env: HashMap<String, String>,
    pub existing: HashSet<String>,
    pub dirs: HashMap<String, Vec<String>>,
    pub where_results: Vec<String>,
    pub where_calls: Cell<usize>,
    pub versions: HashMap<String, u32>,
    pub probed: RefCell<Vec<String>>,
    pub resource_dir: Option<String>,
}

impl FakeHost {
    pub fn unix(home: &str) -> Self {
        Self {
            platform_value: Some(HostPlatform::Unix),
            home_value: home.to_string(),
            ..Self::default()
        }
    }

    pub fn windows(home: &str) -> Self {
        Self {
            platform_value: Some(HostPlatform::Windows),
            home_value: home.to_string(),
            ..Self::default()
        }
    }
}

impl NodeHost for FakeHost {
    fn platform(&self) -> HostPlatform {
        self.platform_value.unwrap_or(HostPlatform::Unix)
    }

    fn home(&self) -> &str {
        &self.home_value
    }

    fn env(&self, key: &str) -> Option<String> {
        self.env.get(key).cloned()
    }

    fn path_exists(&self, path: &str) -> bool {
        self.existing.contains(path) || self.dirs.contains_key(path)
    }

    fn list_dir(&self, path: &str) -> Option<Vec<String>> {
        self.dirs.get(path).cloned()
    }

    fn where_node(&self) -> Vec<String> {
        self.where_calls.set(self.where_calls.get() + 1);
        self.where_results.clone()
    }

    fn probe_major(&self, candidate: &str) -> u32 {
        self.probed.borrow_mut().push(candidate.to_string());
        self.versions.get(candidate).copied().unwrap_or(0)
    }

    fn resource_dir(&self) -> Option<&str> {
        self.resource_dir.as_deref()
    }
}

pub(super) fn env_map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
        .collect()
}
