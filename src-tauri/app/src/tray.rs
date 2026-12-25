//! The tray icon with its menu, and the count on the window and its taskbar button.

use std::sync::Arc;

use factory_desktop_protocol::PortalPath;
use tauri::{
    AppHandle, Manager as _, Runtime, WebviewWindow,
    image::Image,
    menu::{Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    tray::{TrayIcon, TrayIconBuilder},
};

#[cfg(not(target_os = "macos"))]
use crate::badge;
#[cfg(target_os = "macos")]
use crate::dock;
use crate::{
    awake, quit,
    status::{StatusBoard, TrayItem, TrayView},
    window::{self, MAIN},
};

const TRAY: &str = "tray";
/// The menu's own entries. The others are `open:` with an address of the portal.
const OPEN: &str = "open";
const SETTINGS: &str = "open:/settings";
const QUIT: &str = "quit";
/// The system gives it the color of the menu bar, so a dot would have none of its own.
#[cfg(target_os = "macos")]
const TEMPLATE: Image<'_> = tauri::include_image!("icons/tray-template.png");

/// Creates the tray icon. The app runs without one too: on Linux that takes a D-Bus session.
pub fn create<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = build(app) {
        log::warn!("There's no tray icon: {error}.");
    }
}

/// The icon is complete from the start. If Windows has no taskbar yet, as happens at sign-in, it shows
/// the icon later the way it was made.
fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<TrayIcon<R>> {
    let view = app.state::<Arc<StatusBoard>>().view();
    let tray = TrayIconBuilder::<R>::with_id(TRAY)
        .menu(&menu(app, &view)?)
        // Windows and KDE show the window. GNOME always opens the menu.
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match chosen(event.id().as_ref()) {
            Some(Choice::Show(href)) => window::show(app, href),
            Some(Choice::Quit) => quit::request_quit(app),
            None => {}
        });
    #[cfg(target_os = "macos")]
    let tray = tray.icon_templated(TEMPLATE);
    #[cfg(not(target_os = "macos"))]
    let tray = tray
        .icon(icon(&view))
        .tooltip(&view.tooltip)
        .on_tray_icon_event(|tray, event| {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};

            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                window::show(tray.app_handle(), None);
            }
        });
    tray.build(app)
}

/// Whether the owner can bring back a hidden window from the tray. On Linux that takes a desktop that
/// shows tray icons, and asking it can take a while.
pub fn is_available<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.tray_by_id(TRAY).is_some() && desktop_shows_trays()
}

#[cfg(not(target_os = "linux"))]
fn desktop_shows_trays() -> bool {
    true
}

#[cfg(target_os = "linux")]
fn desktop_shows_trays() -> bool {
    use zbus::{blocking::Connection, blocking::fdo::DBusProxy, names::BusName};

    let asked = || -> zbus::Result<bool> {
        let connection = Connection::session()?;
        let watcher = BusName::try_from("org.kde.StatusNotifierWatcher")?;
        Ok(DBusProxy::new(&connection)?.name_has_owner(watcher)?)
    };
    asked().unwrap_or(false)
}

/// Changes what the tray, the badge and the title go by, and brings them up to date. It never waits
/// for the window.
pub fn tell<R: Runtime>(app: &AppHandle<R>, change: impl FnOnce(&StatusBoard)) {
    let board = Arc::clone(&app.state::<Arc<StatusBoard>>());
    change(&board);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        awake::follow(&handle);
        let Some(view) = board.news() else {
            return;
        };
        if let Some(tray) = handle.tray_by_id(TRAY)
            && let Err(error) = draw(&handle, &tray, &view)
        {
            log::warn!("The tray doesn't show what's new: {error}.");
            // The next status tries again, even if nothing has changed by then.
            board.forget_shown();
        }
        #[cfg(target_os = "macos")]
        dock::show_count(view.waiting);
        if let Some(window) = handle.get_webview_window(MAIN) {
            mark(&window, &view);
        }
    });
}

/// Puts the count on the window's title and on its taskbar button. Call it again once the window
/// shows, because on Windows a new button has no badge. On macOS the app's icon in the Dock has it.
pub fn mark<R: Runtime>(window: &WebviewWindow<R>, view: &TrayView) {
    if let Ok(title) = window.title() {
        let _ = window.set_title(&window::window_title(&title, view.waiting));
    }
    #[cfg(windows)]
    {
        let (rgba, width, height) = badge::badge_rgba(view.waiting, view.decision);
        let badge = (view.waiting > 0).then(|| Image::new_owned(rgba, width, height));
        let _ = window.set_overlay_icon(badge);
    }
    #[cfg(target_os = "linux")]
    let _ = window.set_badge_count((view.waiting > 0).then_some(view.waiting.into()));
}

fn draw<R: Runtime>(app: &AppHandle<R>, tray: &TrayIcon<R>, view: &TrayView) -> tauri::Result<()> {
    tray.set_menu(Some(menu(app, view)?))?;
    #[cfg(target_os = "macos")]
    {
        tray.set_title((view.waiting > 0).then(|| view.waiting.to_string()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        tray.set_icon(Some(icon(view)))?;
        tray.set_tooltip(Some(&view.tooltip))
    }
}

#[cfg(not(target_os = "macos"))]
fn icon(view: &TrayView) -> Image<'static> {
    const ICON: Image<'_> = if cfg!(windows) {
        tauri::include_image!("icons/32x32.png")
    } else {
        tauri::include_image!("icons/128x128.png")
    };
    if view.waiting == 0 {
        return ICON;
    }
    let rgba = badge::with_dot(ICON.rgba(), ICON.width(), view.decision);
    Image::new_owned(rgba, ICON.width(), ICON.height())
}

fn menu<R: Runtime>(app: &AppHandle<R>, view: &TrayView) -> tauri::Result<Menu<R>> {
    // Nothing happens when one of these is chosen.
    let label = |text: &str| MenuItemBuilder::new(text).enabled(false).build(app);
    let mut menu = MenuBuilder::new(app).item(&label(view.heading)?);
    for item in &view.items {
        menu = menu.text(id(&item.href), &item.text);
    }
    if let Some(text) = &view.more_label {
        let mut more = SubmenuBuilder::new(app, text);
        for TrayItem { text, href } in &view.more {
            more = more.text(id(href), text);
        }
        if let Some(href) = &view.see_all {
            more = more.separator().text(id(href), "See all");
        }
        menu = menu.item(&more.build()?);
    }
    if let Some(progress) = &view.progress {
        menu = menu.item(&label(progress)?);
    }
    menu.separator()
        .text(OPEN, "Open Software Factory")
        .text(SETTINGS, "Settings")
        .text(QUIT, "Quit")
        .build()
}

fn id(href: &PortalPath) -> String {
    format!("{OPEN}:{}", href.as_str())
}

#[derive(Debug, PartialEq)]
enum Choice {
    Show(Option<PortalPath>),
    Quit,
}

/// What an entry of the menu does.
fn chosen(id: &str) -> Option<Choice> {
    match id {
        QUIT => Some(Choice::Quit),
        OPEN => Some(Choice::Show(None)),
        _ => {
            let href = id.strip_prefix(OPEN)?.strip_prefix(':')?;
            Some(Choice::Show(Some(href.to_owned().try_into().ok()?)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_entry_of_the_menu_does_something() {
        let path = |path: &str| PortalPath::try_from(path.to_owned()).unwrap();
        for (entry, choice) in [
            (OPEN.into(), Some(Choice::Show(None))),
            (SETTINGS.into(), Some(Choice::Show(Some(path("/settings"))))),
            (
                id(&path("/jobs?job=a%3Ab")),
                Some(Choice::Show(Some(path("/jobs?job=a%3Ab")))),
            ),
            (QUIT.into(), Some(Choice::Quit)),
            // The labels have numbers.
            ("1001".into(), None),
            ("open://evil.example".into(), None),
        ] {
            assert_eq!(chosen(&entry), choice, "{entry}");
        }
    }
}
