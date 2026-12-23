use tauri::{
    AppHandle, Manager as _, PhysicalPosition, PhysicalRect, PhysicalSize, Runtime, WebviewUrl,
    WebviewWindow,
    webview::{NewWindowResponse, WebviewWindowBuilder},
};
use url::Url;

use crate::{adapter::WindowBinding, external};

pub const MAIN: &str = "main";
const APP_NAME: &str = "Software Factory";

pub fn open_window<R: Runtime>(
    handle: &AppHandle<R>,
    binding: WindowBinding,
) -> Result<(), Box<dyn std::error::Error>> {
    let origin = binding.origin;
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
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
                if !new_window_origin.allows_navigation(&url) {
                    open_external(&url);
                }
                NewWindowResponse::Deny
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
/// neither.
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
    if let Some(place) = place_in_reach(place, size, &screens) {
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

fn open_external(url: &Url) {
    if external::should_open_externally(url) {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::DesktopOrigin;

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
}
