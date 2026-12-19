#![cfg_attr(
    all(not(debug_assertions), not(feature = "kernel-smoke")),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(any(debug_assertions, feature = "kernel-smoke"))]
    if std::env::args_os().any(|arg| arg == "--kernel-smoke") {
        std::process::exit(agent_studio_lib::run_kernel_smoke());
    }
    agent_studio_lib::run()
}
