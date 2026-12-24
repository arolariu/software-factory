use std::path::{Path, PathBuf};

use factory_desktop_protocol::{Action, Reply};
use tauri::{AppHandle, Manager as _, Runtime};
use tauri_plugin_dialog::DialogExt as _;

use crate::{
    actions::{self, ActionError},
    login, window,
};

/// What the proxy may ask the app to do. Tests use a fake.
pub trait Native: Send + Sync + 'static {
    /// Shows the folder picker and waits. Never call it on the main thread.
    fn pick_folder(&self) -> Option<PathBuf>;

    /// Does what the server approved. This can take a while, so never call it on the main thread.
    fn act(&self, action: Action) -> Result<Reply, ActionError>;
}

pub struct AppNative<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> AppNative<R> {
    pub fn new(app: AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: Runtime> Native for AppNative<R> {
    fn pick_folder(&self) -> Option<PathBuf> {
        let mut picker = self.app.dialog().file();
        if let Some(window) = self.app.get_webview_window(window::MAIN) {
            picker = picker.set_parent(&window);
        }
        // Only phones answer with something other than a path.
        picker.blocking_pick_folder()?.into_path().ok()
    }

    fn act(&self, action: Action) -> Result<Reply, ActionError> {
        actions::perform(&self.app, action, open_folder, |wanted| {
            login::apply(&self.app, wanted)
        })
    }
}

fn open_folder(folder: &Path) -> bool {
    let opened = tauri_plugin_opener::open_path(folder, None::<&str>).is_ok();
    if !opened {
        // The error itself can name the folder.
        log::warn!("The file manager can't open a folder.");
    }
    opened
}
