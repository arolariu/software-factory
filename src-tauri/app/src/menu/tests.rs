use super::*;

fn open(path: &str) -> PageEvent {
    PageEvent::Open {
        href: path.to_owned().try_into().unwrap(),
    }
}

fn command(name: PageCommand) -> Option<MenuAction> {
    Some(MenuAction::Page(PageEvent::Command { name }))
}

#[test]
fn each_item_does_one_thing() {
    for (id, action) in [
        ("go.back", command(PageCommand::Back)),
        ("go.forward", command(PageCommand::Forward)),
        ("view.reload", command(PageCommand::Reload)),
        ("edit.find", command(PageCommand::Find)),
        ("app.settings", Some(MenuAction::Page(open("/settings")))),
        (
            "go:/issues/brainstorming",
            Some(MenuAction::Page(open("/issues/brainstorming"))),
        ),
        ("view.zoom-in", Some(MenuAction::Zoom(ZoomStep::In))),
        ("view.zoom-out", Some(MenuAction::Zoom(ZoomStep::Out))),
        ("view.actual-size", Some(MenuAction::Zoom(ZoomStep::Reset))),
        ("help.github", Some(MenuAction::GitHub)),
        ("app.quit", Some(MenuAction::Quit)),
        // The tray's own items come by here too.
        ("open:/runs", None),
        ("quit", None),
        ("go:https://evil.example", None),
    ] {
        assert_eq!(menu_action(id), action, "{id}");
    }
}

/// It would come out of nowhere, once the page is back after a crash or a restart of the server.
#[test]
fn a_command_for_a_page_that_is_away_is_dropped() {
    let (app, data) = crate::tests::started_app("menu-away");
    let events = app.state::<Arc<PageEvents>>();
    app.state::<Arc<StartScreen>>().portal_started();
    let reload = || command(PageCommand::Reload).unwrap();
    events.page_started();
    perform(app.handle(), reload());
    assert!(events.page_finished().is_empty());
    std::fs::remove_dir_all(data).unwrap();
}

/// Only macOS shows the menu. Windows can build it as well, and macOS only on the main thread, where no
/// test runs.
#[cfg(windows)]
#[test]
fn every_item_of_the_menu_is_known() {
    use tauri::menu::{HELP_SUBMENU_ID, MenuItemKind, WINDOW_SUBMENU_ID};

    let (app, data) = crate::tests::mock_app("menu");
    create(app.handle()).unwrap();
    let menu = app.menu().unwrap();
    let menus: Vec<_> = menu.items().unwrap();
    let titles: Vec<_> = menus
        .iter()
        .map(|menu| menu.as_submenu().unwrap().text().unwrap())
        .collect();
    assert_eq!(
        titles,
        ["Software Factory", "Edit", "View", "Go", "Window", "Help"]
    );
    assert!(menu.get(WINDOW_SUBMENU_ID).is_some() && menu.get(HELP_SUBMENU_ID).is_some());

    let items = menus
        .iter()
        .flat_map(|menu| menu.as_submenu().unwrap().items().unwrap());
    let ours: Vec<_> = items
        .filter(|item| matches!(item, MenuItemKind::MenuItem(_)))
        .map(|item| item.id().as_ref().to_owned())
        .collect();
    assert_eq!(ours.len(), 17);
    for id in &ours {
        assert!(menu_action(id).is_some(), "{id}");
    }
    std::fs::remove_dir_all(data).unwrap();
}
