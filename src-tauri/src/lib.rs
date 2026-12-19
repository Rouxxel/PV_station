//! Native shell for PV Station: creates the window, registers plugins and the
//! native file commands. All image processing lives in the web frontend.

mod commands;

/// Builds and runs the Tauri application.
///
/// # Panics
/// Panics if the Tauri runtime fails to start (e.g. WebView2 is missing).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::files::read_file,
            commands::files::write_file_atomic,
            commands::files::remove_file,
            commands::files::list_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running PV Station");
}
