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
    projects: Vec<SnapshotProject>,
}

#[derive(Deserialize)]
struct SnapshotTask {
    id: String,
    project_id: String,
}

#[derive(Deserialize)]
struct SnapshotProject {
    id: String,
    root_dir: String,
}

// `snapshot` is a master-only RPC; if the kernel is not ready yet or any step fails, return `None`
// immediately so paste falls back to the temp dir instead of blocking on kernel boot.
pub fn resolve_project_root(kernel: &KernelManager, task_id: &str) -> Option<String> {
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
    project_root_from_snapshot(&envelope.data?, task_id)
}

pub(super) fn project_root_from_snapshot(
    snapshot: &SnapshotRoots,
    task_id: &str,
) -> Option<String> {
    let task = snapshot.tasks.iter().find(|task| task.id == task_id)?;
    let project = snapshot
        .projects
        .iter()
        .find(|project| project.id == task.project_id)?;
    let trimmed = project.root_dir.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}
