use std::path::PathBuf;

use tauri::{AppHandle, Manager as _};
use tauri_plugin_dialog::DialogExt as _;

use crate::window;

/// What the proxy may ask the app to do. Tests use a fake.
pub trait Native: Send + Sync + 'static {
    /// Shows the folder picker and waits. Never call it on the main thread.
    fn pick_folder(&self) -> Option<PathBuf>;
}

pub struct AppNative {
    app: AppHandle,
}

impl AppNative {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl Native for AppNative {
    fn pick_folder(&self) -> Option<PathBuf> {
        let mut picker = self.app.dialog().file();
        if let Some(window) = self.app.get_webview_window(window::MAIN) {
            picker = picker.set_parent(&window);
        }
        // Only phones answer with something other than a path.
        picker.blocking_pick_folder()?.into_path().ok()
    }
}
