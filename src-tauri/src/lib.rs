//! Native shell for PV Station: creates the window, registers plugins and the
//! native file and media commands. Image processing lives in the web frontend.

mod commands;
#[cfg(windows)]
#[path = "video/backend/mod.rs"]
mod video_backend;

/// Builds and runs the Tauri application.
///
/// # Panics
/// Panics if the Tauri runtime fails to start (e.g. WebView2 is missing).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    video_backend::run_helper_if_requested();

    let app = tauri::Builder::default().plugin(tauri_plugin_dialog::init());

    #[cfg(windows)]
    let app = app
        .register_asynchronous_uri_scheme_protocol(
            "pv-media",
            video_backend::preview::playback_protocol,
        )
        .manage(video_backend::Jobs::default())
        .manage(video_backend::preview::Preview::default())
        .manage(video_backend::export::ExportJobs::default())
        .invoke_handler(tauri::generate_handler![
            commands::files::read_file,
            commands::files::write_file_atomic,
            commands::files::remove_file,
            commands::files::list_dir,
            video_backend::video_probe,
            video_backend::video_export,
            video_backend::video_cancel,
            video_backend::export::quick_export,
            video_backend::export::quick_export_cancel,
            video_backend::preview::video_preview_seek,
            video_backend::preview::video_preview_cancel,
            video_backend::preview::video_playback_open,
            video_backend::preview::video_playback_close,
        ]);
    #[cfg(not(windows))]
    let app = app.invoke_handler(tauri::generate_handler![
        commands::files::read_file,
        commands::files::write_file_atomic,
        commands::files::remove_file,
        commands::files::list_dir,
    ]);

    app.run(tauri::generate_context!())
        .expect("error while running PV Station");
}
