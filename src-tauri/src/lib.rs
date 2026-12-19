pub mod node_runtime;
pub mod window;

pub fn run() {
    #[cfg(not(debug_assertions))]
    if tauri::is_dev() {
        eprintln!(
            "release builds must be produced with `tauri build` so the bundled renderer is embedded"
        );
        std::process::exit(1);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::focus_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            window::create_main(app.handle())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run Agent Studio")
}
