//! Where the window may be: never with its title bar out of reach.

use tauri::{
    LogicalPosition, PhysicalPosition, PhysicalRect, PhysicalSize, Position, Runtime, WebviewWindow,
};

/// The window-state plugin restores a place if any corner of the window is on a screen. If the rest
/// was on a screen that's gone, the title bar can be out of reach. Linux window managers correct
/// that. macOS puts the top edge on a screen, but never moves a window sideways. Windows does
/// neither. On a Mac, a place from a 2x screen can also come back twice as far away, because the
/// plugin saves pixels.
pub fn keep_in_reach<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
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

#[cfg(test)]
mod tests {
    use super::*;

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
