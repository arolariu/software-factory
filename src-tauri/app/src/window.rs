use std::sync::Arc;

use factory_desktop_protocol::{PageEvent, PortalPath};
use tauri::{
    AppHandle, LogicalPosition, Manager as _, PhysicalPosition, PhysicalRect, PhysicalSize,
    Position, Runtime, WebviewUrl, WebviewWindow,
    webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder},
};
use url::Url;

use crate::{
    adapter::{DesktopOrigin, WindowBinding},
    external,
    page::PageEvents,
};

pub const MAIN: &str = "main";
const APP_NAME: &str = "Software Factory";

pub fn open_window<R: Runtime>(
    handle: &AppHandle<R>,
    binding: WindowBinding,
) -> Result<(), Box<dyn std::error::Error>> {
    let origin = binding.origin;
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
    let page_origin = origin.clone();
    let app = handle.clone();
    let window_builder =
        WebviewWindowBuilder::new(handle, MAIN, WebviewUrl::External("about:blank".parse()?))
            .title(APP_NAME)
            .inner_size(1280.0, 840.0)
            .min_inner_size(960.0, 640.0)
            .visible(false)
            // Tauri's own handler keeps dropped files from the page.
            .disable_drag_drop_handler()
            .initialization_script(&binding.init_script)
            .on_navigation(move |url| {
                if url.as_str() == "about:blank" || navigation_origin.allows_navigation(url) {
                    return true;
                }
                open_external(url);
                false
            })
            .on_new_window(move |url, _| {
                match portal_path(&url, &new_window_origin) {
                    Some(href) => send(&app, &PageEvent::Open { href }),
                    // This refuses files. On Windows, a file dropped beside a drop zone arrives
                    // here, and nothing else keeps it out of the window.
                    None => open_external(&url),
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |window, page| {
                let events = window.state::<Arc<PageEvents>>();
                for script in page_loaded(&events, &page_origin, page.url(), page.event()) {
                    let _ = window.eval(script);
                }
            })
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&window_title(&title, 0));
            });
    let window = window_builder.build()?;
    if cfg!(not(target_os = "linux")) {
        let _ = keep_in_reach(&window);
    }
    window.set_cookie(binding.proof)?;
    window.navigate(origin.as_url().clone())?;
    window.show()?;
    Ok(())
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
    // A title bar is about 30 pixels high. Half of that, 100 pixels wide, is enough to drag it.
    let in_reach = |(area, scale): &(PhysicalRect<i32, u32>, f64)| {
        let scaled = |pixels: f64| (pixels * scale) as i32;
        shared(place.x, width, area.position.x, area.size.width) >= scaled(100.0)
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
        title if title.is_empty() || title.starts_with("127.0.0.1:") => APP_NAME,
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
    let script = app.state::<Arc<PageEvents>>().deliver(event);
    if let (Some(script), Some(window)) = (script, app.get_webview_window(MAIN)) {
        let _ = window.eval(script);
    }
}

/// Follows the window from page to page, and returns the scripts to run in this one. The window
/// also shows pages that aren't the portal's, such as the blank one it starts on. They can't take
/// events, so they don't count.
fn page_loaded(
    events: &PageEvents,
    origin: &DesktopOrigin,
    url: &Url,
    event: PageLoadEvent,
) -> Vec<String> {
    if !origin.allows_navigation(url) {
        return Vec::new();
    }
    match event {
        PageLoadEvent::Started => {
            events.page_started();
            Vec::new()
        }
        PageLoadEvent::Finished => events.page_finished(),
    }
}

/// The part of a portal address that the page can open: its path, search and hash.
fn portal_path(url: &Url, origin: &DesktopOrigin) -> Option<PortalPath> {
    if !origin.allows_navigation(url) {
        return None;
    }
    url[url::Position::BeforePath..].to_owned().try_into().ok()
}

fn open_external(url: &Url) {
    if external::should_open_externally(url) {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn the_portal_opens_in_the_window_everything_else_looks_for() {
        let app = tauri::test::mock_app();
        let binding = WindowBinding {
            origin: DesktopOrigin::loopback(43123).unwrap(),
            proof: cookie::Cookie::new("proof", "invented"),
            init_script: String::new(),
        };
        open_window(app.handle(), binding).unwrap();
        let window = app.get_webview_window(MAIN).unwrap();
        assert_eq!(window.url().unwrap().as_str(), "http://127.0.0.1:43123/");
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
    fn events_wait_for_the_portal_and_not_for_the_pages_before_it() {
        let app = tauri::test::mock_app();
        app.manage(Arc::new(PageEvents::default()));
        // From the tray, for example, before there's a window.
        send(app.handle(), &open("/runs/3f"));

        let events = app.state::<Arc<PageEvents>>();
        let origin = DesktopOrigin::loopback(43123).unwrap();
        let load = |address: &str| {
            let url = address.parse().unwrap();
            let started = page_loaded(&events, &origin, &url, PageLoadEvent::Started);
            assert!(started.is_empty(), "{address}");
            page_loaded(&events, &origin, &url, PageLoadEvent::Finished)
        };
        for before in [
            "about:blank",
            "tauri://localhost/index.html",
            "http://127.0.0.1:43124/",
        ] {
            assert!(load(before).is_empty(), "{before}");
            assert_eq!(events.deliver(&open("/jobs")), None, "{before}");
        }
        assert_eq!(load("http://127.0.0.1:43123/overview").len(), 4);
        assert!(events.deliver(&open("/jobs")).is_some());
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
            ((-1100, 200), (1280, 840), None),
            ((300, -10), (1280, 840), None),
            ((300, -600), (1280, 840), Some((300, 0))),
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
        let (place, size) = ((1770, 100).into(), (1280, 840).into());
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
