use std::sync::Arc;

use tauri::{AppHandle, State, Wry};

use crate::kernel_proc::{KernelError, KernelInfo, KernelManager};
use crate::release_channel::{build_app_info, AppInfo, ReleaseIdentity};

#[tauri::command]
pub async fn host_get_kernel_info(
    kernel: State<'_, Arc<KernelManager>>,
) -> Result<KernelInfo, KernelError> {
    let kernel = Arc::clone(&kernel);
    tauri::async_runtime::spawn_blocking(move || kernel.kernel_info())
        .await
        .map_err(|error| KernelError::internal(format!("Kernel boot task failed: {error}")))?
}

#[tauri::command]
pub fn host_get_app_info(app: AppHandle<Wry>, identity: State<'_, ReleaseIdentity>) -> AppInfo {
    build_app_info(&identity, &app.package_info().version.to_string())
}
