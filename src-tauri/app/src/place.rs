//! The window's size and place on Linux, where the window-state plugin alone gets two things wrong.
//!
//! On Wayland, GTK draws the title bar and the shadow itself. The plugin counts them when it saves the
//! size, but not when it sets it, so the window would grow at each start
//! (tauri-apps/plugins-workspace#3553). This measures and sets the same thing.
//!
//! With X11, a hidden window forgets where it was, and that it was maximized. The app hides it when the
//! owner closes it, and before it quits. So this notes both first. It puts them back when the window
//! comes again, and corrects what the plugin saves when the app ends.

use std::{
    error::Error,
    fs,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use gtk::{glib, prelude::*};
use serde_json::Value;
use tauri::{AppHandle, Manager as _, PhysicalPosition, Runtime, WebviewWindow};
use tauri_plugin_window_state::AppHandleExt as _;

use crate::{settings::SettingsStore, storage::write_atomic, window::MAIN};

#[derive(Default)]
pub struct Place(Mutex<Noted>);

#[derive(Default)]
struct Noted {
    /// The window's last size while it didn't fill the screen. None once it's saved.
    size: Option<(u32, u32)>,
    /// How the window was before it was hidden. None while it's there.
    hidden: Option<Hidden>,
}

#[derive(Clone, Copy)]
struct Hidden {
    position: PhysicalPosition<i32>,
    is_maximized: bool,
}

impl Place {
    fn noted(&self) -> MutexGuard<'_, Noted> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Notes the size a moment after it changed. Right then, the window may not know yet that it's
/// maximized. Call this on the main thread.
pub fn follow<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    glib::timeout_add_local_once(Duration::from_millis(300), move || {
        let window = app.get_webview_window(MAIN);
        let Some(Ok(window)) = window.map(|window| window.gtk_window()) else {
            return;
        };
        let is_fullscreen = window
            .window()
            .is_some_and(|it| it.state().contains(gtk::gdk::WindowState::FULLSCREEN));
        if !window.is_visible() || window.is_maximized() || is_fullscreen {
            return;
        }
        if let (width, height) = window.size()
            && let (Ok(width), Ok(height)) = (width.try_into(), height.try_into())
        {
            app.state::<Arc<Place>>().noted().size = Some((width, height));
        }
    });
}

/// Keeps the last size for the next window, also for one after the app starts again. That one gets it
/// once the plugin has set its own.
pub fn keep<R: Runtime>(app: &AppHandle<R>) {
    let size = app
        .try_state::<Arc<Place>>()
        .and_then(|place| place.noted().size.take());
    if let Some(size) = size
        && let Some(settings) = app.try_state::<Arc<SettingsStore>>()
    {
        let _ = settings.note(|settings| settings.window_size = Some(size));
    }
}

/// Notes how the window is, and hides it. Any thread can call this.
pub fn hide<R: Runtime>(window: &WebviewWindow<R>) {
    keep(window.app_handle());
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(window) = target.gtk_window() else {
            return;
        };
        if window.is_visible()
            && let Ok(position) = target.outer_position()
        {
            target.state::<Arc<Place>>().noted().hidden = Some(Hidden {
                position,
                is_maximized: window.is_maximized(),
            });
        }
        window.hide();
    });
}

/// Puts a window that was hidden back to how it was. Call this on the main thread, before it shows.
pub fn restore<R: Runtime>(window: &WebviewWindow<R>) {
    let Some(hidden) = window.state::<Arc<Place>>().noted().hidden.take() else {
        return;
    };
    let Ok(target) = window.gtk_window() else {
        return;
    };
    let settings = window.try_state::<Arc<SettingsStore>>();
    if let Some((width, height)) = settings.and_then(|settings| settings.get().window_size) {
        target.resize(width as i32, height as i32);
    }
    if hidden.is_maximized {
        target.maximize();
    } else {
        let scale = window.scale_factor().unwrap_or(1.0);
        let position = hidden.position.to_logical::<i32>(scale);
        target.move_(position.x, position.y);
    }
}

/// Corrects what the plugin has saved about a hidden window. It does that when the app ends, so this
/// comes after it.
pub fn correct<R: Runtime>(app: &AppHandle<R>) {
    let Some(hidden) = app.state::<Arc<Place>>().noted().hidden else {
        return;
    };
    let correct = || -> Result<(), Box<dyn Error>> {
        let path = app.path().app_config_dir()?.join(app.filename());
        let mut windows: Value = serde_json::from_slice(&fs::read(&path)?)?;
        let window = windows.get_mut(MAIN).and_then(Value::as_object_mut);
        let window = window.ok_or("it doesn't know the window")?;
        window.insert("maximized".into(), hidden.is_maximized.into());
        if !hidden.is_maximized {
            window.insert("x".into(), hidden.position.x.into());
            window.insert("y".into(), hidden.position.y.into());
        }
        write_atomic(&path, &serde_json::to_vec_pretty(&windows)?)?;
        Ok(())
    };
    if let Err(error) = correct() {
        log::warn!("The next window may have another place: {error}.");
    }
}
