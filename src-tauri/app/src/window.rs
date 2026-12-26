#[cfg(target_os = "macos")]
use std::time::Instant;
use std::{
    io,
    sync::{Arc, mpsc},
    thread,
    time::Duration,
};

use cookie::Cookie;
use factory_desktop_protocol::{PageEvent, PortalPath, ZoomStep};
use tauri::{
    AppHandle, LogicalSize, Manager as _, Runtime, WebviewUrl, WebviewWindow, WindowEvent,
    plugin::TauriPlugin,
    webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder},
    window::Color,
};
use tauri_plugin_window_state::{AppHandleExt as _, StateFlags};
use url::Url;

#[cfg(not(target_os = "macos"))]
use crate::crash;
use crate::{
    actions::{self, ActionError},
    adapter::{DesktopAdapter, DesktopOrigin, WindowBinding},
    external,
    issue::StartupIssue,
    notify,
    page::{PLATFORM, PageEvents},
    questions,
    reach::keep_in_reach,
    saved,
    settings::SettingsStore,
    start_screen::{self, StartScreen},
    status::StatusBoard,
    stopped, tray,
};

pub const MAIN: &str = "main";
pub const APP_NAME: &str = "Software Factory";

/// The `--canvas` of the start screen and the portal.
pub const CANVAS: Color = Color(0xf7, 0xf8, 0xfd, 0xff);

/// What the next window has from this one. Not `VISIBLE`: the plugin would show the window before it's
/// ready.
const KEPT: StateFlags = StateFlags::SIZE
    .union(StateFlags::POSITION)
    .union(StateFlags::MAXIMIZED)
    .union(StateFlags::FULLSCREEN);

/// Remembers the window's size and place.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri_plugin_window_state::Builder::new()
        .with_state_flags(KEPT)
        .build()
}

/// Shows the window, on `href` if there is one. Creates it if it doesn't exist. Calling it twice at
/// once makes one window. Any thread can call it, because it never waits.
pub fn show<R: Runtime>(app: &AppHandle<R>, href: Option<PortalPath>) {
    show_with(app, href, |app| {
        bring_forward(app);
        if app.state::<Arc<DesktopAdapter>>().has_server() {
            // If the server got ready before the window did, nobody else sends it there.
            crate::enter_portal(app);
        } else {
            // The app may have given up while the owner wasn't looking. Not every system reports that
            // the window has the focus again.
            stopped::ask(app);
        }
    });
}

/// What closing the window does.
#[derive(Debug, PartialEq)]
pub enum OnClose {
    Hide,
    Minimize,
}

/// Without a tray, nothing would bring a hidden window back.
pub fn on_close(tray: bool) -> OnClose {
    if tray {
        OnClose::Hide
    } else {
        OnClose::Minimize
    }
}

/// Puts the window away. Its page stays, so nothing that was typed is lost. Never call this on the
/// main thread, because it may have to wait for the desktop to say whether there's a tray.
pub fn put_away<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let on_close = on_close(tray::is_available(app));
    // Not every system says that a window lost the focus when it goes away.
    app.state::<Arc<PageEvents>>().set_in_front(false);
    if on_close == OnClose::Minimize {
        let _ = window.minimize();
        return;
    }
    hide(&window);
    let Some(settings) = app.try_state::<Arc<SettingsStore>>() else {
        return;
    };
    let notice = notify::close_notice(PLATFORM, settings.get().close_notice_shown);
    if let Some(notice) = notice {
        notify::show(app, &notice);
        // If that can't be saved, the next close says it again.
        let _ = settings.note(|settings| settings.close_notice_shown = true);
    }
}

/// Hides the window. On macOS it leaves full screen first, or its screen would stay behind, all black.
/// Never call this on the main thread, because that takes a moment.
pub fn hide<R: Runtime>(window: &WebviewWindow<R>) {
    #[cfg(target_os = "macos")]
    leave_full_screen(window);
    #[cfg(all(target_os = "linux", not(test)))]
    crate::place::hide(window);
    #[cfg(any(not(target_os = "linux"), test))]
    let _ = window.hide();
}

#[cfg(target_os = "macos")]
fn leave_full_screen<R: Runtime>(window: &WebviewWindow<R>) {
    if !window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let _ = window.set_fullscreen(false);
    // From here on, `is_fullscreen` says that it's over. The window's own style knows better.
    let began = Instant::now();
    while has_full_screen_style(window) && began.elapsed() < Duration::from_secs(3) {
        thread::sleep(Duration::from_millis(50));
    }
    // The style can change before the animation ends.
    thread::sleep(Duration::from_millis(700));
}

#[cfg(target_os = "macos")]
fn has_full_screen_style<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    use objc2_app_kit::{NSWindow, NSWindowStyleMask};

    let (answer, answers) = mpsc::channel();
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let is_full = target.ns_window().is_ok_and(|window| {
            // SAFETY: It's this window's `NSWindow`, which lives as long as `target`, and this is the
            // main thread.
            let window = unsafe { &*window.cast::<NSWindow>() };
            window.styleMask().contains(NSWindowStyleMask::FullScreen)
        });
        let _ = answer.send(is_full);
    });
    answers
        .recv_timeout(Duration::from_secs(1))
        .unwrap_or(false)
}

/// Calls `then` once there's a window, on a thread that may wait for it.
fn show_with<R: Runtime>(
    app: &AppHandle<R>,
    href: Option<PortalPath>,
    then: impl FnOnce(&AppHandle<R>) + Send + 'static,
) {
    let handle = app.clone();
    // On the main thread, no page can come or go between the question and the answer.
    let _ = app.run_on_main_thread(move || {
        if handle.state::<Arc<DesktopAdapter>>().is_stopped() {
            return;
        }
        let start = Arc::clone(&handle.state::<Arc<StartScreen>>());
        if let Some(href) = href {
            if handle.get_webview_window(MAIN).is_some() && start.has_portal() {
                send(&handle, &PageEvent::Open { href });
            } else {
                start.go_first_to(href);
            }
        }
        // Creating a window in an event handler never ends on Windows.
        thread::spawn(move || {
            let turn = start.turn();
            let opened = open(&handle);
            drop(turn);
            match opened {
                Ok(()) => then(&handle),
                Err(error) => {
                    log::error!("The app can't open its window: {error}.");
                    questions::tell(&handle, StartupIssue::Window, || {});
                }
            }
        });
    });
}

/// Creates the window on the start screen, or on a blank page if there's a server, because the portal
/// comes next. Does nothing if there is a window already, or if the app is exiting.
///
/// The app's setup calls this on the main thread. Any other thread needs its
/// [`turn`](StartScreen::turn).
pub fn open<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let adapter = app.state::<Arc<DesktopAdapter>>();
    if adapter.is_stopped() || app.get_webview_window(MAIN).is_some() {
        return Ok(());
    }
    let start = app.state::<Arc<StartScreen>>();
    let is_ready = adapter.has_server();
    let first_page = if is_ready {
        // What kept the last window out of the portal needn't keep this one.
        start_screen::show(app, None);
        // The runtime doesn't load this one, so there's nothing to wait for.
        WebviewUrl::External("about:blank".parse().map_err(tauri::Error::InvalidUrl)?)
    } else {
        WebviewUrl::default()
    };
    start.window_opens(!is_ready);
    app.state::<Arc<PageEvents>>().page_started();
    let window = build(app, first_page, adapter.binding().ok())?;
    if cfg!(not(target_os = "linux")) {
        let _ = keep_in_reach(&window);
    }
    apply_zoom(&window);
    if !is_ready {
        // On a thread of its own, the page can load before Tauri passes on its events.
        let _ = window.eval(start.script());
    }
    window.show()?;
    tray::mark(&window, &app.state::<Arc<StatusBoard>>().view());
    Ok(())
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
    let has_portal = origin.is_some();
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
                return start_screen::is_start_screen(url) || is_blank(url);
            };
            match navigation(url, origin, start.has_portal()) {
                Navigation::Allow => {
                    start.lets_in(url);
                    true
                }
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
        .on_download(move |webview, event| has_portal && saved::follow(webview.app_handle(), event))
        .on_page_load(move |window, page| {
            follow_page(&window, origin.as_ref(), page.url(), page.event());
        })
        .on_document_title_changed(|window, title| {
            let waiting = window.state::<Arc<StatusBoard>>().view().waiting;
            let _ = window.set_title(&window_title(&title, waiting));
        });
    let window = match init_script {
        Some(script) => window.initialization_script(script),
        // The data folder can be the reason. On Windows a web view needs one it can write to.
        None => window
            .incognito(true)
            .data_directory(std::env::temp_dir().join(&app.config().identifier)),
    };
    let window = window.build()?;
    #[cfg(not(target_os = "macos"))]
    crash::watch(&window);
    // The plugin has set a size too, but on Linux that's a larger one, see `place.rs`.
    let settings = app.try_state::<Arc<SettingsStore>>();
    if let Some((width, height)) = settings.and_then(|settings| settings.get().window_size) {
        let _ = window.set_size(LogicalSize::new(width, height));
    }
    Ok(window)
}

/// Sends the window from the start screen to the portal, and waits until it's there. Does nothing if
/// it's there already, if another thread is at it, or if there's no window.
///
/// Never call this on the main thread. That's where the window answers and reports its pages.
pub fn show_portal<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    show_portal_with(app, WebviewWindow::cookies, patience)
}

/// How long the portal may take to come into the window before the app asks for it again. Asking ends
/// what's under way, so a slow portal gets more time after each try.
fn patience(attempt: u32) -> Duration {
    Duration::from_secs(10) * 2_u32.saturating_pow(attempt - 1)
}

/// Mock windows keep no cookies, so the tests bring their own.
fn show_portal_with<R: Runtime>(
    app: &AppHandle<R>,
    cookies: impl Fn(&WebviewWindow<R>) -> tauri::Result<Vec<Cookie<'static>>>,
    patience: impl Fn(u32) -> Duration,
) -> tauri::Result<()> {
    let start = app.state::<Arc<StartScreen>>();
    let mut attempt = 1;
    while let Some(window) = app.get_webview_window(MAIN) {
        // WebKit reports a page with the address of the next one. A start screen that still loads
        // would count as the portal then.
        start.wait_until_loaded(Duration::from_secs(3));
        let Some(number) = start.leave() else {
            break;
        };
        if let Err(error) = go_to_portal(app, &window, number, &cookies) {
            start.stay(number);
            return Err(error);
        }
        let limit = patience(attempt);
        if start.wait_until_left(number, limit) {
            break;
        }
        // F5 loads the start screen again and ends the portal's way into the window. If nothing did,
        // the portal is slow, or something ended it that this system doesn't report.
        if start.stay(number) {
            log::warn!("The portal didn't come within {limit:?} (attempt {attempt}).");
            attempt += 1;
        }
    }
    Ok(())
}

fn go_to_portal<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    number: u64,
    cookies: impl Fn(&WebviewWindow<R>) -> tauri::Result<Vec<Cookie<'static>>>,
) -> tauri::Result<()> {
    let WindowBinding { origin, proof, .. } = app.state::<Arc<DesktopAdapter>>().binding()?;
    window.set_cookie(proof.clone())?;
    // If that fails, the runtime only logs it, and the proxy would answer with an empty page. Don't
    // ask for the cookies of the address: on macOS that finds none, because it has no name.
    let sends_proof = cookies(window)?
        .iter()
        .any(|cookie| cookie.name_value() == proof.name_value() && cookie.secure() != Some(true));
    if !sends_proof {
        return Err(io::Error::other("the window doesn't send its cookie").into());
    }
    let start = Arc::clone(&app.state::<Arc<StartScreen>>());
    let target = window.clone();
    // The window reports its pages on the main thread. So no reload comes between the question and
    // this answer, and nobody else who's on the way is cut off.
    window.run_on_main_thread(move || {
        if start.is_current(number) {
            let page = start.destination().map(|path| origin.page(&path));
            let _ = target.navigate(page.unwrap_or_else(|| origin.as_url().clone()));
        }
    })
}

/// Closes the window, so that [`open`] can put another one in its place. A window can't learn the
/// portal's address later, because its start-up script needs it. Never call this on the main thread.
/// That's where the window goes.
pub fn close_to_reopen<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(MAIN) else {
        return Ok(());
    };
    #[cfg(all(target_os = "linux", not(test)))]
    crate::place::keep(app);
    let (closed, is_closed) = mpsc::channel();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = closed.send(());
        }
    });
    // By itself, the plugin only notes a maximized window when the owner closes it. It asks the window
    // while it holds a lock that the main thread takes too, so it has to run there.
    let handle = app.clone();
    let closing = window.clone();
    app.run_on_main_thread(move || {
        // On Windows, a minimized window doesn't know that it was maximized.
        if closing.is_minimized().unwrap_or(false) {
            let _ = closing.unminimize();
        }
        if let Err(error) = handle.save_window_state(KEPT) {
            log::warn!("The next window may have another size or place: {error}.");
        }
    })?;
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
    } else if is_blank(url)
        || origin.allows_navigation(url)
        || showing_portal && may_become_a_file(url, origin)
    {
        Navigation::Allow
    } else if external::should_open_externally(url) {
        Navigation::OpenOutside
    } else {
        Navigation::Block
    }
}

/// On Linux, WebKit asks about a file that the page made as if it were the next page. Without an answer
/// it never becomes a download. The other systems don't ask.
fn may_become_a_file(url: &Url, origin: &DesktopOrigin) -> bool {
    let made_by = || Url::parse(url.path());
    cfg!(target_os = "linux")
        && url.scheme() == "blob"
        && made_by().is_ok_and(|page| origin.allows_navigation(&page))
}

/// On Windows, F5 loads a blank page if it comes before the first page.
fn is_blank(url: &Url) -> bool {
    matches!(url.as_str(), "about:blank" | "about:srcdoc")
}

/// Shows, restores and focuses the window. None when there isn't one yet.
pub fn bring_forward<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
    let window = app.get_webview_window(MAIN)?;
    // GTK has no windows for the tests.
    #[cfg(all(target_os = "linux", not(test)))]
    present(&window);
    #[cfg(any(not(target_os = "linux"), test))]
    {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Some(window)
}

/// GNOME and KDE hold a window back if another app was used since. `set_focus` asks with the time
/// ours was last used, so it would only be marked as wanting attention. This asks with the current
/// time. On Wayland that's on GNOME's own clock, which counts from the computer's start. KDE takes no
/// request there. But it shows a new window in front, and for it that's any window that was hidden.
#[cfg(all(target_os = "linux", not(test)))]
fn present<R: Runtime>(window: &WebviewWindow<R>) {
    use gdkx11::{X11Window, x11_get_server_time};
    use gtk::{glib, prelude::*};

    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(window) = target.gtk_window() else {
            return;
        };
        let was_hidden = !window.is_visible();
        if was_hidden {
            crate::place::restore(&target);
        }
        // GTK ignores the time for a window that's still hidden.
        window.show();
        let on_x11 = window
            .window()
            .and_then(|it| it.downcast::<X11Window>().ok());
        if let Some(it) = on_x11 {
            window.present_with_time(x11_get_server_time(&it));
            return;
        }
        window.present_with_time((glib::monotonic_time() / 1000) as u32);
        if was_hidden {
            return;
        }
        glib::timeout_add_local_once(Duration::from_millis(250), move || {
            // A question over the window would close with it.
            let has_question = gtk::Window::list_toplevels().into_iter().any(|other| {
                let other = other.downcast::<gtk::Window>().ok();
                other.is_some_and(|other| {
                    other.is_visible()
                        && other.transient_for().as_ref() == Some(window.upcast_ref())
                })
            });
            // The owner may have closed it since.
            if window.is_visible() && !window.is_active() && !has_question {
                window.hide();
                window.show();
            }
        });
    });
}

/// The steps that browsers have, in percent.
const ZOOM_STEPS: [u16; 11] = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];

pub fn next_zoom(current: u16, step: &ZoomStep) -> u16 {
    let next = match step {
        ZoomStep::In => ZOOM_STEPS.into_iter().find(|step| *step > current),
        ZoomStep::Out => ZOOM_STEPS.into_iter().rfind(|step| *step < current),
        ZoomStep::Reset => Some(100),
    };
    // It's at the end already.
    next.unwrap_or(current)
}

/// Makes the page larger or smaller, also the next time the app starts. Returns the new size in
/// percent.
pub fn zoom<R: Runtime>(app: &AppHandle<R>, step: &ZoomStep) -> Result<u16, ActionError> {
    let settings = app.try_state::<Arc<SettingsStore>>();
    let settings = actions::save(&*settings.ok_or(ActionError::Failed)?, |settings| {
        settings.zoom_percent = next_zoom(settings.zoom_percent, step);
    })?;
    if let Some(window) = app.get_webview_window(MAIN) {
        apply_zoom(&window);
    }
    Ok(settings.zoom_percent)
}

/// Shows the page in the size that the owner chose.
fn apply_zoom<R: Runtime>(window: &WebviewWindow<R>) {
    if let Some(settings) = window.try_state::<Arc<SettingsStore>>() {
        let _ = window.set_zoom(f64::from(settings.get().zoom_percent) / 100.0);
    }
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

/// Runs what belongs into this page. If it's any page but the portal, the window goes on from there:
/// the server can be ready before the window is, and F5 can bring back a page that was left.
fn follow_page<R: Runtime>(
    window: &WebviewWindow<R>,
    origin: Option<&DesktopOrigin>,
    url: &Url,
    event: PageLoadEvent,
) {
    let events = window.state::<Arc<PageEvents>>();
    let start = window.state::<Arc<StartScreen>>();
    let adapter = window.state::<Arc<DesktopAdapter>>();
    let (has_server, has_stand_in) = (adapter.has_server(), adapter.has_stand_in());
    let problem = start.problem();
    for script in page_loaded(&events, &start, origin, url, event, has_stand_in) {
        let _ = window.eval(script);
    }
    if event == PageLoadEvent::Started
        && start.has_portal()
        && !has_server
        && let Some(issue) = problem
    {
        // The app gave up on the server while the portal was on its way. What comes now only says that
        // the app is starting again.
        start.keep(issue);
        stopped::ask_if_seen(window.app_handle());
    }
    if event == PageLoadEvent::Finished {
        // When the window opened, the settings may not have been readable yet.
        apply_zoom(window);
        // Mock windows run no scripts.
        #[cfg(not(test))]
        if start.has_portal() && !has_stand_in {
            note_arrival(window.clone());
        }
    }
    if event == PageLoadEvent::Started || start.has_portal() {
        return;
    }
    if has_server && problem.is_none() {
        let app = window.app_handle().clone();
        // Not here on the main thread, because this waits for the window.
        thread::spawn(move || crate::enter_portal(&app));
    } else if start.is_blank() {
        start_screen::load(window);
    }
}

/// Says in the log when the portal works for the first time, or that it doesn't. The window can have the
/// page and still be empty, and only the owner would see that. The workflow waits for this too.
#[cfg(not(test))]
fn note_arrival<R: Runtime>(window: WebviewWindow<R>) {
    use std::{
        sync::atomic::{AtomicBool, Ordering},
        time::Instant,
    };

    /// The portal sets this up once it runs.
    const WORKS: &str = "typeof window.__factoryDesktop?.drafts === 'function'";
    static IS_KNOWN: AtomicBool = AtomicBool::new(false);

    if IS_KNOWN.load(Ordering::Relaxed) {
        return;
    }
    thread::spawn(move || {
        let began = Instant::now();
        while began.elapsed() < Duration::from_secs(30) {
            let (answer, answers) = mpsc::channel();
            let _ = window.eval_with_callback(WORKS, move |works| {
                let _ = answer.send(works == "true");
            });
            if answers.recv_timeout(Duration::from_secs(1)) == Ok(true) {
                if !IS_KNOWN.swap(true, Ordering::Relaxed) {
                    log::info!("The portal works.");
                    crate::update::proof::start_if_asked(window.app_handle());
                }
                return;
            }
            thread::sleep(Duration::from_millis(250));
        }
        log::warn!("The window has the portal's page, but the portal doesn't work.");
    });
}

/// Follows the window from page to page, and returns the scripts to run in this one. Only the portal
/// can take events, so on any other page they wait. That goes for the page that stands in for it, too.
fn page_loaded(
    events: &PageEvents,
    start: &StartScreen,
    origin: Option<&DesktopOrigin>,
    url: &Url,
    event: PageLoadEvent,
    has_stand_in: bool,
) -> Vec<String> {
    let on_start_screen = start_screen::is_start_screen(url);
    let on_portal = origin.is_some_and(|origin| origin.allows_navigation(url));
    match event {
        PageLoadEvent::Started => {
            events.page_started();
            if on_portal && !start.is_next() {
                if let Some(href) = start.portal_started() {
                    // It waits until the page can take it.
                    events.deliver(&PageEvent::Open { href });
                }
            } else {
                if is_blank(url) && start.has_portal() {
                    log::warn!("Another page came into the window. The portal follows.");
                    start.portal_is_gone();
                }
                start.page_started(on_start_screen || start.is_next());
            }
            Vec::new()
        }
        PageLoadEvent::Finished if on_start_screen => vec![start.page_finished()],
        // If F5 keeps the portal out, WebKit reports its end all the same.
        PageLoadEvent::Finished if on_portal && start.has_portal() && !has_stand_in => {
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
        external::open_in_browser(url.as_str());
    }
}

#[cfg(test)]
mod tests;
