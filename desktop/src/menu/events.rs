use tauri::{Emitter, Manager};

use crate::system::figma_community;

pub fn handle_menu_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, event_id: &str) {
    if let Some(window) = app
        .get_webview_window(figma_community::WINDOW_LABEL)
        .filter(|window| window.is_focused().unwrap_or(false))
    {
        if event_id == "close" {
            let _ = window.close();
        }
        // Document shortcuts in the catalog must never edit or close the canvas behind it.
        if event_id != "quit" {
            return;
        }
    }
    #[cfg(debug_assertions)]
    if event_id == "dev-tools" {
        if let Some(window) = app.get_webview_window("main") {
            if window.is_devtools_open() {
                window.close_devtools();
            } else {
                window.open_devtools();
            }
        }
        return;
    }
    let _ = app.emit("menu-event", event_id);
}
