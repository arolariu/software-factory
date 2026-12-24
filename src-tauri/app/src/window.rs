use std::{
    io,
    sync::{Arc, mpsc},
    time::Duration,
};

use cookie::Cookie;
use factory_desktop_protocol::{PageEvent, PortalPath};
use tauri::{
    AppHandle, LogicalPosition, Manager as _, PhysicalPosition, PhysicalRect, PhysicalSize,
    Position, Runtime, WebviewUrl, WebviewWindow, WindowEvent,
    webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder},
    window::Color,
};
use url::Url;

use crate::{
    adapter::{DesktopAdapter, DesktopOrigin, WindowBinding},
    external,
    page::PageEvents,
    start_screen::{self, StartScreen},
};

pub const MAIN: &str = "main";
const APP_NAME: &str = "Software Factory";
/// The `--canvas` of the start screen and the portal.
pub const CANVAS: Color = Color(0xf7, 0xf8, 0xfd, 0xff);

/// Creates the window on the start screen, or on the portal once the server is ready. Does nothing if
/// there is one already, or if the app is exiting.
///
/// On Windows, this waits forever in a command or an event handler.
pub fn open<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    open_with(app, WebviewWindow::cookies)
}

/// Mock windows keep no cookies, so the tests bring their own.
fn open_with<R: Runtime>(
    app: &AppHandle<R>,
    cookies: impl Fn(&WebviewWindow<R>) -> tauri::Result<Vec<Cookie<'static>>>,
) -> tauri::Result<()> {
    let adapter = app.state::<Arc<DesktopAdapter>>();
    if adapter.is_stopped() || app.get_webview_window(MAIN).is_some() {
        return Ok(());
    }
    let start = app.state::<Arc<StartScreen>>();
    let is_ready = adapter.has_server();
    let first_page = if is_ready {
        // The runtime doesn't load this one, so the window needn't wait before it leaves.
        WebviewUrl::External("about:blank".parse().map_err(tauri::Error::InvalidUrl)?)
    } else {
        WebviewUrl::default()
    };
    start.window_opens(!is_ready);
    app.state::<Arc<PageEvents>>().page_started();
    let window = build(app, first_page, adapter.binding().ok())?;
    start.set_replacing(false);
    if cfg!(not(target_os = "linux")) {
        let _ = keep_in_reach(&window);
    }
    if is_ready && let Err(error) = show_portal_with(app, cookies) {
        start_screen::show_portal_problem(app, &error);
        let start_screen = start_screen::ADDRESS.parse();
        window.navigate(start_screen.map_err(tauri::Error::InvalidUrl)?)?;
    }
    window.show()
}

/// Without a portal, the window only shows the start screen.
fn build<R: Runtime>(
    app: &AppHandle<R>,
    page: WebviewUrl,
    portal: Option<WindowBinding>,
) -> tauri::Result<WebviewWindow<R>> {
    let (origin, init_script) = portal.map(|it| (it.origin, it.init_script)).unzip();
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
    let handle = app.clone();
    let start = Arc::clone(&app.state::<Arc<StartScreen>>());
    let window = WebviewWindowBuilder::new(app, MAIN, page)
        .title(APP_NAME)
        .inner_size(1280.0, 840.0)
        .min_inner_size(960.0, 640.0)
        .background_color(CANVAS)
        // Not before it's in its place.
        .visible(false)
        // Tauri's own handler keeps dropped files from the page.
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            let Some(origin) = &navigation_origin else {
                return start_screen::is_start_screen(url);
            };
            match navigation(url, origin, start.has_left()) {
                Navigation::Allow => true,
                Navigation::OpenOutside => {
                    open_external(url);
                    false
                }
                Navigation::Block => false,
            }
        })
        .on_new_window(move |url, _| {
            let path = new_window_origin
                .as_ref()
                .and_then(|origin| portal_path(&url, origin));
            match path {
                Some(href) => send(&handle, &PageEvent::Open { href }),
                // This refuses files. On Windows, a file dropped beside a drop zone arrives
                // here, and nothing else keeps it out of the window.
                None => open_external(&url),
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |window, page| {
            let events = window.state::<Arc<PageEvents>>();
            let start = window.state::<Arc<StartScreen>>();
            for script in page_loaded(&events, &start, origin.as_ref(), page.url(), page.event()) {
                let _ = window.eval(script);
            }
        })
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&window_title(&title, 0));
        });
    let window = match init_script {
        Some(script) => window.initialization_script(script),
        // The data folder can be the reason. On Windows a web view needs one it can write to.
        None => window
            .incognito(true)
            .data_directory(std::env::temp_dir().join(&app.config().identifier)),
    };
    window.build()
}

/// Sends the window from the start screen to the portal. Does nothing if it's there already, or if
/// there is none.
///
/// This waits for the page and the window, so never call it on the main thread while either is busy.
pub fn show_portal<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    show_portal_with(app, WebviewWindow::cookies)
}

fn show_portal_with<R: Runtime>(
    app: &AppHandle<R>,
    cookies: impl Fn(&WebviewWindow<R>) -> tauri::Result<Vec<Cookie<'static>>>,
) -> tauri::Result<()> {
    let start = app.state::<Arc<StartScreen>>();
    let Some(window) = app.get_webview_window(MAIN) else {
        return Ok(());
    };
    // WebKit reports the end of a page with the address of the next one. Events that wait for the
    // portal would go to the start screen then, and get lost.
    start.wait_until_loaded(Duration::from_secs(3));
    if start.has_left() {
        return Ok(());
    }
    let WindowBinding { origin, proof, .. } = app.state::<Arc<DesktopAdapter>>().binding()?;
    window.set_cookie(proof.clone())?;
    // If that fails, the runtime only logs it, and the proxy would answer with an empty page. Don't
    // ask for the cookies of the address: on macOS that finds none, because it has no name.
    let has_proof = cookies(&window)?
        .iter()
        .any(|cookie| cookie.name_value() == proof.name_value());
    if !has_proof {
        return Err(io::Error::other("the window didn't keep its cookie").into());
    }
    if start.leave() {
        window.navigate(origin.as_url().clone())?;
    }
    Ok(())
}

/// Closes the window, so that [`open`] can put another one in its place. A window can't learn the
/// portal's address later, because its start-up script needs it.
pub fn close_to_reopen<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(MAIN) else {
        return Ok(());
    };
    app.state::<Arc<StartScreen>>().set_replacing(true);
    let (closed, is_closed) = mpsc::channel();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = closed.send(());
        }
    });
    window.destroy()?;
    // Until then its name is taken.
    is_closed
        .recv_timeout(Duration::from_secs(5))
        .map_err(io::Error::other)?;
    Ok(())
}

/// What happens when something in the window asks for another page.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Navigation {
    Allow,
    OpenOutside,
    Block,
}

pub fn navigation(url: &Url, origin: &DesktopOrigin, showing_portal: bool) -> Navigation {
    if start_screen::is_start_screen(url) {
        // The portal can't go there, and **Back** can't either. Only that page may call the app.
        if showing_portal {
            Navigation::Block
        } else {
            Navigation::Allow
        }
    } else if matches!(url.as_str(), "about:blank" | "about:srcdoc")
        || origin.allows_navigation(url)
    {
        Navigation::Allow
    } else if external::should_open_externally(url) {
        Navigation::OpenOutside
    } else {
        Navigation::Block
    }
}

/// The window-state plugin restores a place if any corner of the window is on a screen. If the rest
/// was on a screen that's gone, the title bar can be out of reach. Linux window managers correct
/// that. macOS puts the top edge on a screen, but never moves a window sideways. Windows does
/// neither. On a Mac, a place from a 2x screen can also come back twice as far away, because the
/// plugin saves pixels.
fn keep_in_reach<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    // No title bar to reach. A taskbar at the top would look like it's in the way.
    if window.is_fullscreen()? {
        return Ok(());
    }
    let nearest = window.current_monitor()?;
    let screens: Vec<_> = nearest
        .into_iter()
        .chain(window.available_monitors()?)
        .map(|screen| (*screen.work_area(), screen.scale_factor()))
        .collect();
    let (place, size) = (window.outer_position()?, window.outer_size()?);
    let moved = if cfg!(target_os = "macos") {
        place_in_points(place, size, window.scale_factor()?, &screens).map(Position::from)
    } else {
        place_in_reach(place, size, &screens).map(Position::from)
    };
    if let Some(place) = moved {
        // Moving a maximized window ends that.
        let maximized = window.is_maximized()?;
        window.set_position(place)?;
        if maximized {
            window.maximize()?;
        }
    }
    Ok(())
}

/// Where to move a window whose title bar can't be reached: as near as it fits on the first of the
/// `screens`, which are usable areas and their scale factors.
fn place_in_reach(
    place: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    screens: &[(PhysicalRect<i32, u32>, f64)],
) -> Option<PhysicalPosition<i32>> {
    let (width, height) = (size.width as i32, size.height as i32);
    let shared = |start: i32, length: i32, from: i32, span: u32| {
        (start + length).min(from + span as i32) - start.max(from)
    };
    // A title bar is about 30 pixels high, and half of that is enough to drag it. On Windows, its
    // last 153 pixels are buttons.
    let in_reach = |(area, scale): &(PhysicalRect<i32, u32>, f64)| {
        let scaled = |pixels: f64| (pixels * scale) as i32;
        shared(place.x, width, area.position.x, area.size.width) >= scaled(200.0)
            && shared(place.y, scaled(30.0), area.position.y, area.size.height) >= scaled(15.0)
    };
    let (area, _) = screens.first()?;
    if screens.iter().any(in_reach) {
        return None;
    }
    let fit = |start: i32, length: i32, from: i32, span: u32| {
        start.min(from + span as i32 - length).max(from)
    };
    Some(PhysicalPosition::new(
        fit(place.x, width, area.position.x, area.size.width),
        fit(place.y, height, area.position.y, area.size.height),
    ))
}

/// [`place_in_reach`] for macOS, where all screens share points instead of pixels. tao gives each
/// screen in pixels of its own, and the window in pixels of the window, so they can't be compared.
fn place_in_points(
    place: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    scale: f64,
    screens: &[(PhysicalRect<i32, u32>, f64)],
) -> Option<LogicalPosition<i32>> {
    // At a scale of 1, a pixel is a point.
    let in_points = |place: PhysicalPosition<i32>, size: PhysicalSize<u32>, scale| PhysicalRect {
        position: place.to_logical::<f64>(scale).to_physical(1.0),
        size: size.to_logical::<f64>(scale).to_physical(1.0),
    };
    let window = in_points(place, size, scale);
    let screens: Vec<_> = screens
        .iter()
        .map(|(area, scale)| (in_points(area.position, area.size, *scale), 1.0))
        .collect();
    place_in_reach(window.position, window.size, &screens).map(|place| place.to_logical(1.0))
}

/// Shows, restores and focuses the window. False when there isn't one yet.
pub fn bring_forward<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(window) = app.get_webview_window(MAIN) else {
        return false;
    };
    #[cfg(target_os = "linux")]
    present(&window);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    true
}

/// GNOME and KDE hold a window back if another app was used since. `set_focus` asks with the time
/// ours was last used, so it would only be marked as wanting attention. This asks with the current
/// time. Wayland has none to ask for.
#[cfg(target_os = "linux")]
fn present<R: Runtime>(window: &WebviewWindow<R>) {
    use gdkx11::{X11Window, x11_get_server_time};
    use gtk::prelude::*;

    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(window) = target.gtk_window() else {
            return;
        };
        // GTK ignores the time for a window that's still hidden.
        window.show();
        let on_x11 = window
            .window()
            .and_then(|it| it.downcast::<X11Window>().ok());
        match on_x11 {
            Some(it) => window.present_with_time(x11_get_server_time(&it)),
            None => window.present(),
        }
    });
}

/// The page's title with one count in front. Drops the portal's own `(3) ` or `(≥3) `.
pub fn window_title(page_title: &str, waiting: u32) -> String {
    let title = match without_count(page_title) {
        // Until a page has a title, WebView2 gives its address.
        title
            if title.is_empty()
                || title.starts_with("127.0.0.1:")
                || title.starts_with("tauri.localhost") =>
        {
            APP_NAME
        }
        title => title,
    };
    match waiting {
        0 => title.to_owned(),
        waiting => format!("({waiting}) {title}"),
    }
}

fn without_count(title: &str) -> &str {
    let is_count = |text: &str| {
        let digits = text.strip_prefix('≥').unwrap_or(text);
        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
    };
    match title
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(") "))
    {
        Some((count, rest)) if is_count(count) => rest,
        _ => title,
    }
}

/// Sends an event to the page, now or once the portal has loaded.
pub fn send<R: Runtime>(app: &AppHandle<R>, event: &PageEvent) {
    let events = app.state::<Arc<PageEvents>>();
    let window = app.get_webview_window(MAIN);
    if window.is_none() {
        // The page that could take events went with its window.
        events.page_started();
    }
    if let (Some(script), Some(window)) = (events.deliver(event), window) {
        let _ = window.eval(script);
    }
}

/// Follows the window from page to page, and returns the scripts to run in this one. Only the portal
/// can take events, so on any other page they wait.
fn page_loaded(
    events: &PageEvents,
    start: &StartScreen,
    origin: Option<&DesktopOrigin>,
    url: &Url,
    event: PageLoadEvent,
) -> Vec<String> {
    let on_start_screen = start_screen::is_start_screen(url);
    match event {
        PageLoadEvent::Started => {
            events.page_started();
            if on_start_screen {
                start.page_started();
            }
            Vec::new()
        }
        PageLoadEvent::Finished if on_start_screen => vec![start.page_finished()],
        PageLoadEvent::Finished if origin.is_some_and(|origin| origin.allows_navigation(url)) => {
            events.page_finished()
        }
        PageLoadEvent::Finished => Vec::new(),
    }
}

/// The part of a portal address that the page can open: its path, search and hash.
fn portal_path(url: &Url, origin: &DesktopOrigin) -> Option<PortalPath> {
    if !origin.allows_navigation(url) {
        return None;
    }
    url[url::Position::BeforePath..].to_owned().try_into().ok()
}

/// Opens a link in the browser, if it's one for there.
fn open_external(url: &Url) {
    if external::should_open_externally(url) {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

#[cfg(test)]
mod tests {
    use tauri::{App, test::MockRuntime};
    use zeroize::Zeroizing;

    use super::*;
    use crate::{
        issue::StartupIssue,
        proxy::tests::FakeNative,
        start_screen::start_script,
        tests::{mock_app, started_app},
    };

    #[test]
    fn window_title_carries_one_count() {
        for (page, waiting, title) in [
            ("Runs · Software Factory", 0, "Runs · Software Factory"),
            (
                "(3) Runs · Software Factory",
                2,
                "(2) Runs · Software Factory",
            ),
            ("(≥3) Runs · Software Factory", 0, "Runs · Software Factory"),
            (
                "(draft) Notes · Software Factory",
                1,
                "(1) (draft) Notes · Software Factory",
            ),
            ("", 1, "(1) Software Factory"),
            ("127.0.0.1:27419/runs", 0, "Software Factory"),
            ("tauri.localhost", 0, "Software Factory"),
        ] {
            assert_eq!(window_title(page, waiting), title);
        }
    }

    #[test]
    fn a_second_launch_before_the_window_exists_does_nothing() {
        let app = tauri::test::mock_app();
        assert!(!bring_forward(app.handle()));
    }

    #[test]
    fn the_window_never_goes_back_to_the_start_screen() {
        let origin = DesktopOrigin::loopback(43123).unwrap();
        for (address, showing_portal, expected) in [
            ("tauri://localhost/index.html", false, Navigation::Allow),
            (
                "http://tauri.localhost/index.html",
                false,
                Navigation::Allow,
            ),
            ("http://tauri.localhost/index.html", true, Navigation::Block),
            ("tauri://localhost/index.html", true, Navigation::Block),
            ("http://127.0.0.1:43123/runs", true, Navigation::Allow),
            // This is how it leaves.
            ("http://127.0.0.1:43123/", false, Navigation::Allow),
            ("about:srcdoc", true, Navigation::Allow),
            (
                "https://github.com/login/device",
                true,
                Navigation::OpenOutside,
            ),
            ("http://127.0.0.1:9/", true, Navigation::Block),
            ("http://tauri.localhost:9/", false, Navigation::Block),
            // A file dropped on the page.
            ("file:///C:/Downloads/plugin.zip", false, Navigation::Block),
        ] {
            let url = address.parse().unwrap();
            assert_eq!(
                navigation(&url, &origin, showing_portal),
                expected,
                "{address}"
            );
        }
    }

    /// The proof in the window that this app would have.
    fn proof(app: &App<MockRuntime>) -> tauri::Result<Vec<Cookie<'static>>> {
        let binding = app.state::<Arc<DesktopAdapter>>().binding()?;
        Ok(vec![Cookie::new("theme", "light"), binding.proof])
    }

    fn address(app: &App<MockRuntime>) -> String {
        app.get_webview_window(MAIN).unwrap().url().unwrap().into()
    }

    #[test]
    fn the_window_starts_on_the_start_screen_and_leaves_with_its_proof() {
        let (app, data) = started_app("window");
        let adapter = app.state::<Arc<DesktopAdapter>>();
        let start = app.state::<Arc<StartScreen>>();
        let portal = adapter.binding().unwrap().origin.as_url().to_string();
        assert_eq!(address(&app), start_screen::ADDRESS);

        // The proxy would answer these with an empty page.
        let wrong = |_: &_| Ok(vec![Cookie::new("factory_desktop_proxy", "invented")]);
        assert!(show_portal_with(app.handle(), |_| Ok(Vec::new())).is_err());
        assert!(show_portal_with(app.handle(), wrong).is_err());
        assert!(!start.has_left());
        assert_eq!(address(&app), start_screen::ADDRESS);

        show_portal_with(app.handle(), |_| proof(&app)).unwrap();
        assert!(start.has_left());
        assert_eq!(address(&app), portal);

        // From now on the window is the portal's. A server that starts again doesn't reload it.
        let window = app.get_webview_window(MAIN).unwrap();
        window
            .navigate(format!("{portal}runs/3f").parse().unwrap())
            .unwrap();
        show_portal_with(app.handle(), |_| Ok(Vec::new())).unwrap();
        super::open(app.handle()).unwrap();
        assert_eq!(address(&app), format!("{portal}runs/3f"));
        assert_eq!(app.webview_windows().len(), 1);
        adapter.stop();
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn two_servers_in_a_row_open_the_portal_once() {
        let (app, data) = started_app("twice");
        let start = app.state::<Arc<StartScreen>>();
        show_portal_with(app.handle(), |_| {
            // The other one gets there first.
            assert!(start.leave());
            proof(&app)
        })
        .unwrap();
        assert_eq!(address(&app), start_screen::ADDRESS);
        app.state::<Arc<DesktopAdapter>>().stop();
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_window_that_opens_later_goes_straight_to_the_portal() {
        for has_proof in [true, false] {
            let (app, data) = mock_app("later");
            let adapter = app.state::<Arc<DesktopAdapter>>();
            let start = app.state::<Arc<StartScreen>>();
            adapter.open(&data, FakeNative::none()).unwrap();
            adapter.attach(43123, Zeroizing::new("ab".repeat(32)));
            // The window that was there before had the portal in it.
            let events = app.state::<Arc<PageEvents>>();
            assert!(start.leave());
            events.page_finished();
            send(app.handle(), &open("/runs/3f"));

            open_with(app.handle(), |_| match has_proof {
                true => proof(&app),
                false => Ok(Vec::new()),
            })
            .unwrap();
            // Nothing says when a blank page has loaded.
            assert!(start.wait_until_loaded(Duration::ZERO));
            assert_eq!(start.has_left(), has_proof);
            if has_proof {
                let portal = adapter.binding().unwrap().origin;
                assert_eq!(address(&app), portal.as_url().as_str());
            } else {
                assert_eq!(address(&app), start_screen::ADDRESS);
                let problem = start_script(Some(StartupIssue::Window.message()));
                assert_eq!(start.page_finished(), problem);
            }
            // What was sent meanwhile is still there, and so is what comes before the page.
            send(app.handle(), &open("/jobs"));
            assert_eq!(events.page_finished().len(), 2);
            adapter.stop();
            std::fs::remove_dir_all(data).unwrap();
        }
    }

    #[test]
    fn the_window_opens_without_the_data_folder_too() {
        let (app, data) = mock_app("no-data");
        super::open(app.handle()).unwrap();
        assert_eq!(address(&app), start_screen::ADDRESS);
        // There's no portal to go to.
        assert!(show_portal_with(app.handle(), |_| Ok(Vec::new())).is_err());
        std::fs::remove_dir_all(data).unwrap();
    }

    fn open(href: &str) -> PageEvent {
        PageEvent::Open {
            href: href.to_owned().try_into().unwrap(),
        }
    }

    #[test]
    fn a_link_for_a_new_tab_keeps_its_path_only_if_it_stays_on_the_portal() {
        let origin = DesktopOrigin::loopback(43123).unwrap();
        for (address, path) in [
            ("http://127.0.0.1:43123", Some("/")),
            ("http://127.0.0.1:43123/settings", Some("/settings")),
            (
                "http://127.0.0.1:43123/issues?repo=r1&issue=7#comments",
                Some("/issues?repo=r1&issue=7#comments"),
            ),
            // Without its address, this path would lead away from the portal.
            ("http://127.0.0.1:43123//evil.example/", None),
            ("http://127.0.0.1:43124/settings", None),
            ("https://github.com/login/device", None),
            // A file dropped on the page.
            ("file:///C:/Downloads/plugin.zip", None),
            ("about:blank", None),
        ] {
            let found = portal_path(&address.parse().unwrap(), &origin);
            assert_eq!(found.as_ref().map(PortalPath::as_str), path, "{address}");
        }
    }

    #[test]
    fn events_wait_for_the_portal_and_not_for_another_page() {
        let (app, data) = mock_app("events");
        // From the tray, for example, before there's a window.
        send(app.handle(), &open("/runs/3f"));

        let events = app.state::<Arc<PageEvents>>();
        let start = app.state::<Arc<StartScreen>>();
        let origin = DesktopOrigin::loopback(43123).unwrap();
        let load = |address: &str| {
            let url = address.parse().unwrap();
            let follow = |event| page_loaded(&events, &start, Some(&origin), &url, event);
            assert!(follow(PageLoadEvent::Started).is_empty(), "{address}");
            let is_loading = !start.wait_until_loaded(Duration::ZERO);
            assert_eq!(is_loading, start_screen::is_start_screen(&url), "{address}");
            follow(PageLoadEvent::Finished)
        };
        start_screen::show(app.handle(), Some(StartupIssue::Vault));
        let problem = start_script(Some(StartupIssue::Vault.message()));
        for (page, scripts) in [
            ("about:blank", vec![]),
            (start_screen::ADDRESS, vec![problem]),
            ("http://127.0.0.1:43124/", vec![]),
        ] {
            assert_eq!(load(page), scripts, "{page}");
            assert_eq!(events.deliver(&open("/jobs")), None, "{page}");
        }
        assert_eq!(load("http://127.0.0.1:43123/overview").len(), 4);
        assert!(events.deliver(&open("/jobs")).is_some());
        // The portal is gone again.
        load("http://127.0.0.1:43124/");
        assert_eq!(events.deliver(&open("/jobs")), None);
        std::fs::remove_dir_all(data).unwrap();
    }

    fn screen(x: i32, y: i32, width: u32, height: u32) -> (PhysicalRect<i32, u32>, f64) {
        let area = PhysicalRect {
            position: PhysicalPosition::new(x, y),
            size: PhysicalSize::new(width, height),
        };
        (area, 1.0)
    }

    #[test]
    fn a_title_bar_out_of_reach_comes_back_onto_the_screen() {
        let above_the_taskbar = [screen(0, 0, 1920, 1032)];
        for (place, size, moved) in [
            ((300, 200), (1280, 840), None),
            // Partly off the screen, but there's enough left to drag.
            ((1700, 200), (1280, 840), None),
            ((-1060, 200), (1280, 840), None),
            ((300, -10), (1280, 840), None),
            ((300, -600), (1280, 840), Some((300, 0))),
            // All that shows is the buttons that minimize, maximize and close it.
            ((-1120, 100), (1280, 840), Some((0, 100))),
            ((1900, 100), (1280, 840), Some((640, 100))),
            // 5 pixels of a window that was on a screen beside this one.
            ((1915, 100), (1280, 840), Some((640, 100))),
            ((-1220, 100), (1280, 840), Some((0, 100))),
            ((300, 1025), (1280, 840), Some((300, 192))),
            // Larger than the screen: the title bar matters most.
            ((300, -1350), (2500, 1400), Some((0, 0))),
        ] {
            assert_eq!(
                place_in_reach(place.into(), size.into(), &above_the_taskbar),
                moved.map(PhysicalPosition::from),
                "{place:?}"
            );
        }
    }

    #[test]
    fn a_title_bar_on_another_screen_is_in_reach() {
        let (lower, upper) = (screen(0, 0, 1920, 1032), screen(0, -1080, 1920, 1080));
        let (place, size) = ((300, -100).into(), (1280, 840).into());
        assert_eq!(place_in_reach(place, size, &[lower, upper]), None);
        assert!(place_in_reach(place, size, &[lower]).is_some());
    }

    #[test]
    fn a_dense_screen_needs_more_pixels_of_the_title_bar() {
        let (place, size) = ((1620, 100).into(), (1280, 840).into());
        let (area, _) = screen(0, 0, 1920, 1032);
        assert_eq!(place_in_reach(place, size, &[(area, 1.0)]), None);
        assert!(place_in_reach(place, size, &[(area, 2.0)]).is_some());
    }

    #[test]
    fn macos_compares_windows_and_screens_in_points() {
        // A 1x screen of 1920 x 1080 points and a 2x screen of 1512 x 982, side by side. tao gives
        // each in pixels of its own.
        let dense = |x, y, width, height| (screen(x, y, width, height).0, 2.0);
        let plain_main = [screen(0, 0, 1920, 1080), dense(3840, 0, 3024, 1964)];
        let dense_main = [dense(0, 0, 3024, 1964), screen(1512, 0, 1920, 1080)];
        for (screens, place, size, scale, moved) in [
            // It was at 2000 points on the second screen. tao brings it back at 4000.
            (&plain_main, (4000, 200), (2560, 1680), 1.0, Some((0, 0))),
            // The second screen shows 20 points of its title bar. In pixels it's between the two.
            (&plain_main, (2200, 962), (1280, 840), 1.0, None),
            // At 1800 points it's on the second screen. In pixels it's past both.
            (&dense_main, (3600, 200), (1920, 1280), 2.0, None),
            // The main screen shows 40 points of it.
            (&dense_main, (-2480, 200), (2560, 1680), 2.0, Some((0, 100))),
        ] {
            assert_eq!(
                place_in_points(place.into(), size.into(), scale, screens),
                moved.map(LogicalPosition::from),
                "{place:?}"
            );
        }
    }
}
