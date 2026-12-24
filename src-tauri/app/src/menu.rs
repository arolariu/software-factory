//! The menu bar on macOS. The other systems have these commands in the portal's command palette.

use std::{sync::Arc, thread};

use factory_desktop_protocol::{PageCommand, PageEvent, ZoomStep};
use tauri::{
    AppHandle, Manager as _, Runtime,
    menu::{
        AboutMetadata, HELP_SUBMENU_ID, Menu, MenuItem, MenuItemBuilder, SubmenuBuilder,
        WINDOW_SUBMENU_ID,
    },
};

use crate::{quit, start_screen::StartScreen, window};

const GITHUB: &str = "https://github.com/arolariu/software-factory";
/// The portal's pages in the **Go** menu.
const PAGES: [(&str, &str); 7] = [
    ("Overview", "/overview"),
    ("Runs", "/runs"),
    ("Issues", "/issues"),
    ("Brainstorming", "/issues/brainstorming"),
    ("Pull requests", "/pull-requests"),
    ("Insights", "/insights"),
    ("Jobs", "/jobs"),
];

#[derive(Debug, PartialEq)]
pub enum MenuAction {
    Page(PageEvent),
    Zoom(ZoomStep),
    GitHub,
    Quit,
}

/// What an item does. None for one of the system's or the tray's.
pub fn menu_action(id: &str) -> Option<MenuAction> {
    let command = |name| Some(MenuAction::Page(PageEvent::Command { name }));
    let open = |path: &str| {
        let href = path.to_owned().try_into().ok()?;
        Some(MenuAction::Page(PageEvent::Open { href }))
    };
    match id {
        "app.settings" => open("/settings"),
        "app.quit" => Some(MenuAction::Quit),
        "edit.find" => command(PageCommand::Find),
        "view.reload" => command(PageCommand::Reload),
        "view.actual-size" => Some(MenuAction::Zoom(ZoomStep::Reset)),
        "view.zoom-in" => Some(MenuAction::Zoom(ZoomStep::In)),
        "view.zoom-out" => Some(MenuAction::Zoom(ZoomStep::Out)),
        "go.back" => command(PageCommand::Back),
        "go.forward" => command(PageCommand::Forward),
        "help.github" => Some(MenuAction::GitHub),
        _ => id.strip_prefix("go:").and_then(open),
    }
}

fn perform<R: Runtime>(app: &AppHandle<R>, action: MenuAction) {
    match action {
        MenuAction::Page(PageEvent::Open { href }) => window::show(app, Some(href)),
        MenuAction::Page(event) => {
            // Without the portal it would wait, and reload the page out of nowhere later.
            if app.state::<Arc<StartScreen>>().has_left() {
                window::send(app, &event);
            }
        }
        MenuAction::Zoom(step) => {
            let app = app.clone();
            // This saves the zoom, and may wait for the disk.
            thread::spawn(move || window::zoom(&app, &step));
        }
        MenuAction::GitHub => {
            let _ = tauri_plugin_opener::open_url(GITHUB, None::<&str>);
        }
        MenuAction::Quit => quit::request_quit(app),
    }
}

/// Puts our menu in the place of Tauri's, which would quit without asking.
#[cfg(any(target_os = "macos", windows))]
pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    app.set_menu(build(app)?)?;
    app.on_menu_event(|app, event| {
        if let Some(action) = menu_action(event.id().as_ref()) {
            perform(app, action);
        }
    });
    Ok(())
}

/// Tauri ignores keys that it can't read, such as `CmdOrCtrl++`. So the page listens for ⌘+ itself.
#[cfg(any(target_os = "macos", windows))]
fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let item = |id: &str, text: &str, keys: &str| -> tauri::Result<MenuItem<R>> {
        MenuItemBuilder::with_id(id, text)
            .accelerator(keys)
            .build(app)
    };
    let info = app.package_info();
    let about = AboutMetadata {
        name: Some(info.name.clone()),
        version: Some(info.version.to_string()),
        ..AboutMetadata::default()
    };
    let factory = SubmenuBuilder::new(app, "Software Factory")
        .about(Some(about))
        .separator()
        .item(&item("app.settings", "Settings…", "CmdOrCtrl+,")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item("app.quit", "Quit Software Factory", "CmdOrCtrl+Q")?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .separator()
        .item(&item("edit.find", "Find…", "CmdOrCtrl+F")?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item("view.reload", "Reload", "CmdOrCtrl+R")?)
        .separator()
        .item(&item("view.actual-size", "Actual Size", "CmdOrCtrl+0")?)
        .item(&item("view.zoom-in", "Zoom In", "CmdOrCtrl+=")?)
        .item(&item("view.zoom-out", "Zoom Out", "CmdOrCtrl+-")?)
        .separator()
        .fullscreen()
        .build()?;
    let mut go = SubmenuBuilder::new(app, "Go")
        .item(&item("go.back", "Back", "CmdOrCtrl+[")?)
        .item(&item("go.forward", "Forward", "CmdOrCtrl+]")?)
        .separator();
    for (name, path) in PAGES {
        go = go.text(format!("go:{path}"), name);
    }
    let windows = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "Help")
        .text("help.github", "Software Factory on GitHub")
        .build()?;
    Menu::with_items(
        app,
        &[&factory, &edit, &view, &go.build()?, &windows, &help],
    )
}

#[cfg(test)]
mod tests;
