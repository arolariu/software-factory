use std::path::{Path, PathBuf};

use factory_desktop_protocol::{Action, Reply, WindowRequest};
use tauri::{AppHandle, Manager as _, Runtime};
use tauri_plugin_dialog::DialogExt as _;

use crate::{
    actions::{self, ActionError, System},
    external, login, quit, window,
};

/// What the proxy may ask the app to do. Tests use a fake.
pub trait Native: Send + Sync + 'static {
    /// Shows the folder picker and waits. Never call it on the main thread.
    fn pick_folder(&self) -> Option<PathBuf>;

    /// Does what the server approved. This can take a while, so never call it on the main thread.
    fn act(&self, action: Action) -> Result<Reply, ActionError>;

    /// Does what the page asks of its window. It may wait for the disk.
    fn window(&self, request: WindowRequest) -> Result<Reply, ActionError>;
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
        actions::perform(&self.app, action, self)
    }

    fn window(&self, request: WindowRequest) -> Result<Reply, ActionError> {
        match request {
            WindowRequest::Zoom { step } => {
                let percent = window::zoom(&self.app, &step)?;
                Ok(Reply::Zoomed { percent })
            }
            WindowRequest::Quit {} => {
                quit::request_quit(&self.app);
                Ok(Reply::Done {})
            }
        }
    }
}

impl<R: Runtime> System for AppNative<R> {
    fn open_folder(&self, folder: &Path) -> bool {
        in_files(external::open_folder(folder))
    }

    fn show_file(&self, file: &Path) -> bool {
        // On Linux this asks the file manager itself, which has the right environment.
        in_files(tauri_plugin_opener::reveal_item_in_dir(file).is_ok())
    }

    fn start_at_login(&self, wanted: bool) -> bool {
        login::apply(&self.app, wanted)
    }
}

fn in_files(is_shown: bool) -> bool {
    if !is_shown {
        // Not which one, or why: the error can name it.
        log::warn!("The file manager can't show a file or a folder.");
    }
    is_shown
}
