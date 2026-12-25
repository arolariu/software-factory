use std::cell::Cell;

use factory_desktop_protocol::ZoomStep;
use tauri::{App, test::MockRuntime};
use zeroize::Zeroizing;

use super::*;
use crate::{
    actions::ActionError,
    issue::StartupIssue,
    proxy::tests::FakeNative,
    start_screen::start_script,
    tests::{mock_app, started_app, wait_until},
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
    assert!(bring_forward(app.handle()).is_none());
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

/// The other systems know a download from the start, and don't ask about it here.
#[test]
fn on_linux_the_portal_can_save_what_it_made() {
    let origin = DesktopOrigin::loopback(43123).unwrap();
    let ours = if cfg!(target_os = "linux") {
        Navigation::Allow
    } else {
        Navigation::Block
    };
    for (address, showing_portal, expected) in [
        ("blob:http://127.0.0.1:43123/5beaba2", true, ours),
        (
            "blob:http://127.0.0.1:43123/5beaba2",
            false,
            Navigation::Block,
        ),
        ("blob:http://127.0.0.1:9/5beaba2", true, Navigation::Block),
        ("blob:https://github.com/5beaba2", true, Navigation::Block),
        ("blob:null/5beaba2", true, Navigation::Block),
        ("data:text/html,hello", true, Navigation::Block),
    ] {
        let url = address.parse().unwrap();
        let decision = navigation(&url, &origin, showing_portal);
        assert_eq!(decision, expected, "{address}");
    }
}

/// F5 ends the portal's way into the window. If the start screen couldn't load again either, the
/// window would say "Starting" forever.
#[test]
fn a_reload_is_allowed_until_the_portal_is_in_the_window() {
    let (events, start) = (PageEvents::default(), StartScreen::default());
    let origin = DesktopOrigin::loopback(43123).unwrap();
    let start_screen = start_screen::ADDRESS.parse().unwrap();
    let reload = || navigation(&start_screen, &origin, start.has_portal());
    start.window_opens(true);
    assert!(start.leave().is_some());
    assert_eq!(reload(), Navigation::Allow);
    page_loaded(
        &events,
        &start,
        Some(&origin),
        origin.as_url(),
        PageLoadEvent::Started,
        false,
    );
    assert_eq!(reload(), Navigation::Block);
}

/// WebKit can give the start of the page that comes next the address of the one that was on its way.
/// If that counted, the start screen would stay, because the portal seems to be there.
#[test]
fn a_reload_counts_even_if_it_is_reported_with_the_portals_address() {
    let (events, start) = (PageEvents::default(), StartScreen::default());
    let origin = DesktopOrigin::loopback(43123).unwrap();
    let begins = |url: &Url| {
        page_loaded(
            &events,
            &start,
            Some(&origin),
            url,
            PageLoadEvent::Started,
            false,
        )
    };
    start.window_opens(true);
    start.lets_in(origin.as_url());
    let number = start.leave().unwrap();
    start.lets_in(&start_screen::ADDRESS.parse().unwrap());
    begins(origin.as_url());
    assert!(!start.has_portal());
    assert!(!start.is_current(number));
    // The next try gets there.
    start.lets_in(origin.as_url());
    begins(origin.as_url());
    assert!(start.has_portal());
}

/// While the server starts again, a reload shows a page that only says so. It takes no events, and the
/// portal follows with the same address.
#[test]
fn events_wait_while_another_page_stands_in_for_the_portal() {
    let (events, start) = (PageEvents::default(), StartScreen::default());
    let origin = DesktopOrigin::loopback(43123).unwrap();
    let open = PageEvent::Open {
        href: "/runs/3f".to_owned().try_into().unwrap(),
    };
    let loads = |has_stand_in| {
        let page = origin.as_url();
        let follow = |event| page_loaded(&events, &start, Some(&origin), page, event, has_stand_in);
        assert!(follow(PageLoadEvent::Started).is_empty());
        follow(PageLoadEvent::Finished)
    };
    assert!(loads(true).is_empty());
    assert_eq!(events.deliver(&open), None);
    // It loads itself again every second.
    assert!(loads(true).is_empty());
    assert_eq!(loads(false).len(), 1);
}

#[test]
fn closing_hides_when_there_is_a_tray_to_come_back_from() {
    assert_eq!(on_close(true), OnClose::Hide);
    assert_eq!(on_close(false), OnClose::Minimize);
}

#[test]
fn a_slow_portal_gets_more_time_with_each_try() {
    assert_eq!(
        [1, 2, 3].map(patience),
        [10, 20, 40].map(Duration::from_secs)
    );
    assert!(patience(1_000) > Duration::from_secs(3_600));
}

/// The proof in the window that this app would have.
fn proof(app: &App<MockRuntime>) -> tauri::Result<Vec<Cookie<'static>>> {
    let binding = app.state::<Arc<DesktopAdapter>>().binding()?;
    Ok(vec![Cookie::new("theme", "light"), binding.proof])
}

fn address(app: &App<MockRuntime>) -> String {
    app.get_webview_window(MAIN).unwrap().url().unwrap().into()
}

/// Reports a page as the runtime would. Mock windows load none.
fn report(app: &App<MockRuntime>, address: &str, event: PageLoadEvent) {
    let portal = app.state::<Arc<DesktopAdapter>>().binding().unwrap();
    let window = app.get_webview_window(MAIN).unwrap();
    follow_page(
        &window,
        Some(&portal.origin),
        &address.parse().unwrap(),
        event,
    );
}

/// Time enough for whatever does come.
const LONG: Duration = Duration::from_secs(30);

/// Sends the window to the portal, for this many tries at most, and returns the address it went to.
/// `meanwhile` plays what happens on the way, and gets the number of the try. It says how long to
/// wait for the portal then.
fn goes(
    app: &App<MockRuntime>,
    limit: usize,
    meanwhile: impl Fn(usize) -> Duration,
) -> tauri::Result<String> {
    let count = Cell::new(0);
    show_portal_with(
        app.handle(),
        |_| {
            count.set(count.get() + 1);
            assert!(count.get() <= limit, "it goes to the portal again");
            proof(app)
        },
        |_| meanwhile(count.get()),
    )?;
    Ok(address(app))
}

/// The portal's start page, or a page below it.
fn portal(app: &App<MockRuntime>, page: &str) -> String {
    let portal = app.state::<Arc<DesktopAdapter>>().binding().unwrap();
    format!("{}{page}", portal.origin.as_url())
}

/// Calls [`show`] and waits until there's a window. A mock window keeps no cookie, so what follows from
/// there is up to the test.
fn show_and_wait(app: &App<MockRuntime>, href: Option<&str>) {
    let (shown, is_shown) = mpsc::channel();
    let href = href.map(|href| href.to_owned().try_into().unwrap());
    show_with(app.handle(), href, move |_| shown.send(()).unwrap());
    is_shown.recv_timeout(LONG).unwrap();
}

#[test]
fn the_window_starts_on_the_start_screen_and_leaves_with_its_proof() {
    let (app, data) = started_app("window");
    let adapter = app.state::<Arc<DesktopAdapter>>();
    let start = app.state::<Arc<StartScreen>>();
    let start_page = portal(&app, "");
    assert_eq!(address(&app), start_screen::ADDRESS);

    // The proxy would answer these with an empty page.
    let wrong = |_: &_| Ok(vec![Cookie::new("factory_desktop_proxy", "invented")]);
    assert!(show_portal_with(app.handle(), |_| Ok(Vec::new()), |_| LONG).is_err());
    assert!(show_portal_with(app.handle(), wrong, |_| LONG).is_err());
    // The portal has no TLS, so the window keeps a secure cookie to itself. On macOS, a cookie is secure
    // if it says anything about that, even no.
    let secure = |_: &_| {
        let mut cookies = proof(&app)?;
        cookies.iter_mut().for_each(|it| it.set_secure(true));
        Ok(cookies)
    };
    assert!(show_portal_with(app.handle(), secure, |_| LONG).is_err());
    assert_eq!(proof(&app).unwrap()[1].secure(), None);
    assert!(!start.has_portal());
    assert_eq!(address(&app), start_screen::ADDRESS);

    let arrives = |_| {
        report(&app, &start_page, PageLoadEvent::Started);
        LONG
    };
    assert_eq!(goes(&app, 1, arrives).unwrap(), start_page);
    assert!(start.has_portal());

    // From now on the window is the portal's. A server that starts again doesn't reload it.
    let window = app.get_webview_window(MAIN).unwrap();
    let run = portal(&app, "runs/3f");
    window.navigate(run.parse().unwrap()).unwrap();
    show_portal_with(app.handle(), |_| Ok(Vec::new()), |_| LONG).unwrap();
    super::open(app.handle()).unwrap();
    assert_eq!(address(&app), run);
    assert_eq!(app.webview_windows().len(), 1);
    adapter.stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn a_way_to_the_portal_that_is_cut_short_begins_again() {
    use PageLoadEvent::{Finished, Started};
    // WebView2 reports the end of the portal's way with the start screen's address, because
    // that's still in the window.
    for (cut_by, reports, patience) in [
        ("a reload", &[Finished, Started, Finished][..], LONG),
        ("**Stop**", &[Finished], Duration::from_millis(1)),
    ] {
        let (app, data) = started_app("cut-short");
        let start_page = portal(&app, "");
        let second_arrives = |number| {
            if number == 2 {
                report(&app, &start_page, Started);
                return LONG;
            }
            for event in reports {
                report(&app, start_screen::ADDRESS, *event);
            }
            patience
        };
        assert_eq!(
            goes(&app, 2, second_arrives).unwrap(),
            start_page,
            "{cut_by}"
        );
        assert!(app.state::<Arc<StartScreen>>().has_portal(), "{cut_by}");
        app.state::<Arc<DesktopAdapter>>().stop();
        std::fs::remove_dir_all(data).unwrap();
    }
}

#[test]
fn two_servers_in_a_row_open_the_portal_once() {
    let (app, data) = started_app("twice");
    let start_page = portal(&app, "");
    let interrupted = |_| {
        // The second one. Going there again would end what the first one began.
        show_portal_with(app.handle(), |_| panic!("it went twice"), |_| LONG).unwrap();
        report(&app, &start_page, PageLoadEvent::Started);
        LONG
    };
    assert_eq!(goes(&app, 1, interrupted).unwrap(), start_page);
    app.state::<Arc<DesktopAdapter>>().stop();
    std::fs::remove_dir_all(data).unwrap();
}

/// F5 comes while the window still gets its cookie. Whoever goes on from the start screen would be cut
/// off if this one went there too.
#[test]
fn a_try_that_was_overtaken_does_not_go_to_the_portal() {
    let (app, data) = started_app("overtaken");
    let start = app.state::<Arc<StartScreen>>();
    let went = show_portal_with(
        app.handle(),
        |_| {
            start.page_started(true);
            start.page_finished();
            assert!(start.leave().is_some());
            proof(&app)
        },
        |_| {
            assert_eq!(address(&app), start_screen::ADDRESS);
            report(&app, &portal(&app, ""), PageLoadEvent::Started);
            LONG
        },
    );
    went.unwrap();
    app.state::<Arc<DesktopAdapter>>().stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn the_window_goes_on_from_any_page_but_the_portal() {
    const BLANK: &str = "about:blank";
    let (app, data) = started_app("goes-on");
    let adapter = app.state::<Arc<DesktopAdapter>>();
    let start = app.state::<Arc<StartScreen>>();
    let window = app.get_webview_window(MAIN).unwrap();
    let load = |page: &str| {
        window.navigate(page.parse().unwrap()).unwrap();
        report(&app, page, PageLoadEvent::Started);
        report(&app, page, PageLoadEvent::Finished);
    };
    // F5 before the start screen has loaded. WebView2 then loads the page before it.
    load(BLANK);
    assert_eq!(address(&app), start_screen::ADDRESS);

    // The server was ready before the window was, or F5 came on the way to the portal. A mock
    // window keeps no cookie, so it comes no further than that.
    adapter.attach(43123, Zeroizing::new("ab".repeat(32)));
    let problem = start_script(Some(StartupIssue::Window.message()));
    load(start_screen::ADDRESS);
    wait_until(|| start.page_finished() == problem);
    start_screen::show(app.handle(), None);
    load(BLANK);
    // The try before may load the start screen first, and then it has no problem yet.
    wait_until(|| address(&app) == start_screen::ADDRESS && start.page_finished() == problem);

    // Now it's up to the owner, so only the start screen comes back.
    load(BLANK);
    assert_eq!(address(&app), start_screen::ADDRESS);

    // A page that got into the portal's place empties the window. The way back is the same.
    start.portal_started();
    load(&portal(&app, "overview"));
    assert_eq!(address(&app), portal(&app, "overview"));
    load(BLANK);
    wait_until(|| address(&app) == start_screen::ADDRESS);
    assert_eq!(start.page_finished(), problem);
    adapter.stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn a_window_that_opens_later_goes_straight_to_the_page_that_was_asked_for() {
    for has_proof in [true, false] {
        let (app, data) = mock_app("later");
        let adapter = app.state::<Arc<DesktopAdapter>>();
        let start = app.state::<Arc<StartScreen>>();
        adapter.open(&data, FakeNative::none()).unwrap();
        adapter.attach(43123, Zeroizing::new("ab".repeat(32)));
        // The window that was there before had the portal in it, and couldn't get there at first.
        let events = app.state::<Arc<PageEvents>>();
        start.portal_started();
        events.page_finished();
        start_screen::show(app.handle(), Some(StartupIssue::Window));

        show_and_wait(&app, Some("/runs/3f"));
        assert_eq!(address(&app), "about:blank");
        // Nothing says when a blank page has loaded, so nobody waits for it.
        assert!(start.wait_until_loaded(Duration::ZERO));
        if has_proof {
            let run = portal(&app, "runs/3f");
            let arrives = |_| {
                report(&app, &run, PageLoadEvent::Started);
                LONG
            };
            assert_eq!(goes(&app, 1, arrives).unwrap(), run);
        } else {
            crate::enter_portal(app.handle());
            assert_eq!(address(&app), start_screen::ADDRESS);
            let problem = start_script(Some(StartupIssue::Window.message()));
            assert_eq!(start.page_finished(), problem);
        }
        assert!(events.page_finished().is_empty());
        adapter.stop();
        std::fs::remove_dir_all(data).unwrap();
    }
}

#[test]
fn an_address_gets_there_wherever_the_window_is() {
    let (app, data) = started_app("asked-for");
    let start = app.state::<Arc<StartScreen>>();
    let events = app.state::<Arc<PageEvents>>();
    let jobs = portal(&app, "jobs?job=a%3Ab#top");

    // On the start screen, it waits for the server.
    show_and_wait(&app, Some("/jobs?job=a%3Ab#top"));
    show_and_wait(&app, None);
    assert_eq!(address(&app), start_screen::ADDRESS);
    assert!(events.page_finished().is_empty());
    let arrives = |_| {
        // The portal is on its way when this one comes.
        show_and_wait(&app, Some("/runs/3f"));
        report(&app, &jobs, PageLoadEvent::Started);
        LONG
    };
    assert_eq!(goes(&app, 1, arrives).unwrap(), jobs);
    let waiting = events.page_finished();
    assert_eq!(waiting.len(), 1);
    assert!(waiting[0].contains(r#""href":"/runs/3f""#), "{waiting:?}");

    // The portal is in the window. It goes there by itself, so nothing that was typed is lost.
    events.page_started();
    show_and_wait(&app, Some("/settings"));
    show_and_wait(&app, None);
    assert_eq!(address(&app), jobs);
    let waiting = events.page_finished();
    assert_eq!(waiting.len(), 1);
    assert!(waiting[0].contains(r#""href":"/settings""#), "{waiting:?}");
    assert_eq!(start.destination(), None);
    assert_eq!(app.webview_windows().len(), 1);
    app.state::<Arc<DesktopAdapter>>().stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn two_calls_at_once_make_one_window() {
    let (app, data) = mock_app("two-calls");
    let start = app.state::<Arc<StartScreen>>();
    let (shown, is_shown) = mpsc::channel();
    let turn = start.turn();
    for href in ["/runs/3f", "/jobs"] {
        let shown = shown.clone();
        let href = Some(href.to_owned().try_into().unwrap());
        show_with(app.handle(), href, move |_| shown.send(()).unwrap());
    }
    // Somebody else is making it.
    assert!(is_shown.recv_timeout(Duration::from_millis(50)).is_err());
    assert!(app.webview_windows().is_empty());
    drop(turn);
    for _ in 0..2 {
        is_shown.recv_timeout(LONG).unwrap();
    }
    assert_eq!(app.webview_windows().len(), 1);
    assert_eq!(start.destination().unwrap().as_str(), "/jobs");
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn an_app_that_exits_shows_no_window() {
    let (app, data) = mock_app("no-window");
    app.state::<Arc<DesktopAdapter>>().stop();
    let (shown, is_shown) = mpsc::channel();
    show_with(app.handle(), None, move |_| shown.send(()).unwrap());
    assert!(is_shown.recv_timeout(LONG).is_err());
    assert!(app.webview_windows().is_empty());
    std::fs::remove_dir_all(data).unwrap();
}
#[test]
fn the_window_opens_without_the_data_folder_too() {
    let (app, data) = mock_app("no-data");
    super::open(app.handle()).unwrap();
    assert_eq!(address(&app), start_screen::ADDRESS);
    // There's no portal to go to.
    assert!(show_portal_with(app.handle(), |_| Ok(Vec::new()), |_| LONG).is_err());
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
        let follow = |event| page_loaded(&events, &start, Some(&origin), &url, event, false);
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
    // WebKit says this when F5 cuts the portal's way short. The start screen is still there.
    let portal = "http://127.0.0.1:43123/overview";
    let cut_short = page_loaded(
        &events,
        &start,
        Some(&origin),
        &portal.parse().unwrap(),
        PageLoadEvent::Finished,
        false,
    );
    assert!(cut_short.is_empty());
    assert_eq!(events.deliver(&open("/jobs")), None);
    assert_eq!(load(portal).len(), 5);
    assert!(events.deliver(&open("/jobs")).is_some());
    // The portal is gone again.
    load("http://127.0.0.1:43124/");
    assert_eq!(events.deliver(&open("/jobs")), None);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn zoom_moves_through_the_usual_steps() {
    for (current, step, next) in [
        (100, ZoomStep::In, 110),
        (100, ZoomStep::Out, 90),
        (110, ZoomStep::Reset, 100),
        (175, ZoomStep::In, 200),
        (200, ZoomStep::In, 200),
        (50, ZoomStep::Out, 50),
        // An owner can write any number into the file.
        (103, ZoomStep::In, 110),
        (103, ZoomStep::Out, 100),
    ] {
        assert_eq!(next_zoom(current, &step), next, "{current} {step:?}");
    }
}

#[test]
fn the_window_keeps_its_zoom() {
    let (app, data) = mock_app("zoom");
    // Without a place to keep it, there's no zoom.
    assert_eq!(zoom(app.handle(), &ZoomStep::In), Err(ActionError::Failed));
    app.manage(Arc::new(SettingsStore::open(&data)));
    assert_eq!(zoom(app.handle(), &ZoomStep::In), Ok(110));
    assert_eq!(zoom(app.handle(), &ZoomStep::In), Ok(125));
    assert_eq!(SettingsStore::open(&data).get().zoom_percent, 125);
    std::fs::remove_dir_all(data).unwrap();
}

/// Notifications stay away from an owner who looks at the window. Not every system says that a window
/// lost the focus when it hides.
#[test]
fn a_window_that_was_put_away_is_not_in_front() {
    let (app, data) = started_app("put-away");
    let events = app.state::<Arc<PageEvents>>();
    events.set_in_front(true);
    put_away(app.handle());
    assert!(!events.is_in_front());
    std::fs::remove_dir_all(data).unwrap();
}
