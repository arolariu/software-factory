//! The window's size on Linux. On Wayland, GTK draws the title bar and the shadow itself. The
//! window-state plugin counts them when it saves the size, but not when it sets it, so the window would
//! grow at each start (tauri-apps/plugins-workspace#3553). This measures and sets the same thing.

use std::{
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use gtk::{glib, prelude::*};
use tauri::{AppHandle, Manager as _, Runtime};

use crate::{settings::SettingsStore, window::MAIN};

/// The window's last size while it didn't fill the screen.
#[derive(Default)]
pub struct LastSize(Mutex<Option<(u32, u32)>>);

impl LastSize {
    fn set(&self, size: (u32, u32)) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(size);
    }

    fn take(&self) -> Option<(u32, u32)> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

/// Notes the size a moment after it changed. Right then, the window may not know yet that it's
/// maximized. Call this on the main thread.
pub fn follow<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    glib::timeout_add_local_once(Duration::from_millis(300), move || {
        let Some(window) = app.get_webview_window(MAIN) else {
            return;
        };
        let fills_screen = |answer: tauri::Result<bool>| answer.unwrap_or(true);
        if fills_screen(window.is_maximized()) || fills_screen(window.is_fullscreen()) {
            return;
        }
        if let Ok(window) = window.gtk_window()
            && let (width, height) = window.size()
            && let (Ok(width), Ok(height)) = (width.try_into(), height.try_into())
        {
            app.state::<Arc<LastSize>>().set((width, height));
        }
    });
}

/// Keeps the last size for the next window, also for one after the app starts again.
pub fn keep<R: Runtime>(app: &AppHandle<R>) {
    let size = app
        .try_state::<Arc<LastSize>>()
        .and_then(|last| last.take());
    if let Some(size) = size
        && let Some(settings) = app.try_state::<Arc<SettingsStore>>()
    {
        let _ = settings.note(|settings| settings.window_size = Some(size));
    }
}
