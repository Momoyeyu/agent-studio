use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

use crate::kernel_proc::{loopback_http_agent, KernelManager};

const SNAPSHOT_RPC_TIMEOUT: Duration = Duration::from_secs(5);
// `ureq`'s default `read_json` limit is 10 MiB, which large workspaces' snapshots can exceed.
const SNAPSHOT_MAX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
struct RpcEnvelope<T> {
    ok: bool,
    data: Option<T>,
}

#[derive(Deserialize)]
pub(super) struct SnapshotRoots {
    tasks: Vec<SnapshotTask>,
}

#[derive(Deserialize)]
struct SnapshotTask {
    id: String,
    storage_dir: Option<String>,
}

// `snapshot` is a master-only RPC; if the kernel is not ready yet or any step fails, return `None`
// immediately so paste falls back to the temp dir instead of blocking on kernel boot.
pub fn resolve_task_storage_dir(
    kernel: &KernelManager,
    task_id: &str,
    studio_home: &Path,
) -> Option<PathBuf> {
    let info = kernel.ready_info()?;
    let endpoint = format!("{}/rpc/snapshot", info.url.trim_end_matches('/'));
    let agent = loopback_http_agent(SNAPSHOT_RPC_TIMEOUT);
    let mut response = agent
        .post(&endpoint)
        .header("content-type", "application/json")
        .header("authorization", &format!("Bearer {}", info.token))
        .send("{}")
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let envelope: RpcEnvelope<SnapshotRoots> = response
        .body_mut()
        .with_config()
        .limit(SNAPSHOT_MAX_BYTES)
        .read_json()
        .ok()?;
    if !envelope.ok {
        return None;
    }
    storage_dir_from_snapshot(&envelope.data?, task_id, studio_home)
}

// Tasks without `storage_dir` (older kernels or unbackfilled rows) fall back to the current preset's
// `<studio_home>/tasks/<task_id>`; `project_id` may be a string, null, or absent.
pub(super) fn storage_dir_from_snapshot(
    snapshot: &SnapshotRoots,
    task_id: &str,
    studio_home: &Path,
) -> Option<PathBuf> {
    let task = snapshot.tasks.iter().find(|task| task.id == task_id)?;
    let storage_dir = task.storage_dir.as_deref().map(str::trim).unwrap_or("");
    if storage_dir.is_empty() {
        return Some(studio_home.join("tasks").join(task_id));
    }
    Some(PathBuf::from(storage_dir))
}
