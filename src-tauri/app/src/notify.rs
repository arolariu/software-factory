//! Notifications: when there's one, what it says and where a click on it leads.

use std::{collections::HashSet, fmt};

use factory_desktop_protocol::{
    Ended, ItemKind, Outcome, Platform, PortalPath, Status, WaitingItem,
};

use tauri::{AppHandle, Manager as _, Runtime};

use crate::settings::Settings;

/// One notification. A click on it shows the window, on `href` if there is one.
#[derive(Clone, PartialEq)]
pub struct Notice {
    pub title: String,
    pub body: String,
    pub href: Option<PortalPath>,
}

/// What the first close says, so that nobody wonders where the app went. None once it has been said,
/// and on macOS, where the app stays in the Dock.
pub fn close_notice(platform: Platform, shown: bool) -> Option<Notice> {
    (!shown && platform != Platform::Macos).then(|| Notice {
        title: "Software Factory is still running".into(),
        body: "It tells you when something needs you. To stop it, choose Quit in the tray.".into(),
        href: None,
    })
}

/// What an owner hears who doesn't see the window when the app gives up on its server.
pub fn stopped_notice() -> Notice {
    Notice {
        title: "Software Factory has stopped working".into(),
        body: "Open it to see why and to try again.".into(),
        href: None,
    }
}

/// It ends up in the messages of panics, and must not show what the owner works on.
impl fmt::Debug for Notice {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Notice { .. }")
    }
}

/// Decides what the owner hears about. It remembers what waited before, also when the server starts
/// again, so nothing is announced twice.
pub struct Notifier {
    announce_first: bool,
    before: Option<Before>,
}

/// What waited in the last status that came while the owner was signed in.
struct Before {
    ids: HashSet<String>,
    total: u32,
    /// More waited than the status listed.
    is_cut: bool,
}

impl Before {
    /// What's new in this status, and how much that is. Not all of it has to be listed.
    fn news<'a>(&self, status: &'a Status) -> (Vec<&'a WaitingItem>, u32) {
        let was_listed = |item: &WaitingItem| self.ids.contains(&item.id);
        let others = |items: &'a [WaitingItem]| -> Vec<_> {
            items.iter().filter(|item| !was_listed(item)).collect()
        };
        let growth = status.waiting_total.saturating_sub(self.total);
        let mut fresh = others(&status.waiting);
        if self.is_cut {
            // Something that wasn't listed may have waited all along. But it came after everything that
            // was, so whatever comes before any of that is new.
            let end = status.waiting.iter().rposition(was_listed);
            let surely = others(&status.waiting[..end.unwrap_or(0)]);
            if (surely.len() as u32) < growth {
                return (fresh, growth);
            }
            fresh = surely;
        }
        let count = growth.max(fresh.len() as u32);
        (fresh, count)
    }
}

impl Notifier {
    /// `announce_first`: the app started at sign-in, so the first status may speak. Otherwise the owner
    /// has just opened the window and sees what waits.
    pub fn new(announce_first: bool) -> Self {
        Self {
            announce_first,
            before: None,
        }
    }

    pub fn on_status(
        &mut self,
        status: &Status,
        settings: &Settings,
        in_front: bool,
    ) -> Option<Notice> {
        let may_begin = std::mem::take(&mut self.announce_first);
        let before = self.before.take();
        if !status.signed_in {
            return None;
        }
        self.before = Some(Before {
            ids: status.waiting.iter().map(|item| item.id.clone()).collect(),
            total: status.waiting_total,
            is_cut: status.waiting_total as usize > status.waiting.len(),
        });
        if in_front || !settings.notify_waiting {
            return None;
        }
        let (fresh, count) = match before {
            None if may_begin => (status.waiting.iter().collect(), status.waiting_total),
            None => return None,
            Some(before) => before.news(status),
        };
        announce(status, &fresh, count)
    }

    pub fn on_ended(&self, ended: &Ended, settings: &Settings, in_front: bool) -> Option<Notice> {
        let wanted = match ended.outcome {
            Outcome::Failed => settings.notify_failed,
            Outcome::Finished => settings.notify_finished,
        };
        (wanted && !in_front).then(|| Notice {
            title: ended.label.clone(),
            body: body(&ended.title, &ended.place),
            href: Some(ended.href.clone()),
        })
    }
}

/// One notification for everything that's new: `count` items, of which some are listed.
fn announce(status: &Status, fresh: &[&WaitingItem], count: u32) -> Option<Notice> {
    let title = match count {
        0 => return None,
        1 => "1 thing needs you".into(),
        _ => format!("{count} things need you"),
    };
    let (body, href) = match (fresh, count) {
        ([only], 1) => {
            return Some(Notice {
                title: only.label.clone(),
                body: body(&only.title, &only.place),
                href: Some(only.href.clone()),
            });
        }
        // The list was full before they came, so all it can show is the others.
        ([], _) => (String::new(), status.waiting.first()?.list_href.clone()),
        ([first, ..], 1) => (String::new(), first.list_href.clone()),
        ([first, ..], _) => {
            // The overview shows runs and leads to the rest.
            let run = fresh.iter().find(|item| item.kind == ItemKind::Run);
            (
                format!("{} and {} more", first.title, count - 1),
                run.unwrap_or(first).list_href.clone(),
            )
        }
    };
    Some(Notice {
        title,
        body,
        href: Some(href),
    })
}

fn body(title: &str, place: &str) -> String {
    if place.is_empty() {
        title.into()
    } else {
        format!("{title} · {place}")
    }
}

/// Makes a text safe for Linux, where the second line of a notification takes markup.
#[cfg(any(target_os = "linux", test))]
fn escape_markup(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

type Show<R> = Box<dyn Fn(&AppHandle<R>, &Notice) + Send + Sync>;

/// How the app shows notifications. The tests only collect them, so nothing shows up on their desktop.
pub struct Notices<R: Runtime>(pub Show<R>);

impl<R: Runtime> Default for Notices<R> {
    fn default() -> Self {
        Self(Box::new(show_notice))
    }
}

/// Shows a notification in the background. The server's thread calls this and must not wait.
pub fn show<R: Runtime>(app: &AppHandle<R>, notice: &Notice) {
    (app.state::<Notices<R>>().0)(app, notice);
}

#[cfg(windows)]
use crate::notify_windows::show_notice;
#[cfg(not(windows))]
use plugin::show_notice;
#[cfg(not(windows))]
pub use plugin::{follow_clicks, plugin};

/// Tauri's plugin shows notifications on macOS and Linux, and reports late clicks there too.
#[cfg(not(windows))]
mod plugin {
    use std::error::Error;

    use serde_json::Value;
    use tauri::{AppHandle, Runtime, plugin::Plugin};
    use tauri_plugin_notification::NotificationExt as _;

    use super::*;
    use crate::window;

    const HREF: &str = "href";

    /// A plugin without the script that it puts into every page. The one for notifications asks the app
    /// something at each page load. The portal may not call the app, so it would record a refusal as
    /// an error each time. Without `extend_api`, no page can call the plugin either.
    struct WithoutScript<P>(P);

    impl<R: Runtime, P: Plugin<R>> Plugin<R> for WithoutScript<P> {
        fn name(&self) -> &'static str {
            self.0.name()
        }

        fn initialize(&mut self, app: &AppHandle<R>, config: Value) -> Result<(), Box<dyn Error>> {
            self.0.initialize(app, config)
        }
    }

    pub fn plugin<R: Runtime>() -> impl Plugin<R> {
        WithoutScript(tauri_plugin_notification::init())
    }

    /// Opens what a notification is about once it's clicked. Notifications that were shown before this
    /// report nothing.
    pub fn follow_clicks<R: Runtime>(app: &AppHandle<R>) {
        let handle = app.clone();
        let _ = app.notification().on_action(move |click| {
            let extra = click.notification().map(|notice| notice.extra());
            let href = extra
                .and_then(|extra| extra.get(HREF)?.as_str())
                .and_then(|href| href.to_owned().try_into().ok());
            window::show(&handle, href);
        });
    }

    pub fn show_notice<R: Runtime>(app: &AppHandle<R>, notice: &Notice) {
        #[cfg(target_os = "linux")]
        let body = super::escape_markup(&notice.body);
        #[cfg(not(target_os = "linux"))]
        let body = &notice.body;
        let mut notification = app.notification().builder().title(&notice.title).body(body);
        if let Some(href) = &notice.href {
            notification = notification.extra(HREF, href.as_str());
        }
        match notification.show() {
            Ok(()) => log::info!("A notification went out."),
            Err(error) => log::warn!("A notification couldn't be shown: {error}."),
        }
    }

    #[cfg(test)]
    mod tests {
        use tauri::test::MockRuntime;

        use super::*;

        #[test]
        fn pages_get_nothing_from_the_plugin() {
            let theirs = tauri_plugin_notification::init::<MockRuntime>();
            assert!(theirs.initialization_script_2().is_some());
            let ours = plugin::<MockRuntime>();
            assert_eq!(ours.name(), "notification");
            assert!(ours.initialization_script_2().is_none());
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::status::tests::signed_out;

    pub fn ended(id: &str, outcome: Outcome) -> Ended {
        Ended {
            id: id.into(),
            kind: ItemKind::Run,
            outcome,
            label: "Run failed".into(),
            title: "Fix login timeout".into(),
            place: "acme/web-portal #214".into(),
            href: path("/runs/3f"),
        }
    }

    fn path(path: &str) -> PortalPath {
        path.to_owned().try_into().unwrap()
    }

    fn on() -> Settings {
        Settings {
            notify_waiting: true,
            notify_failed: true,
            notify_finished: true,
            ..Settings::default()
        }
    }

    /// These items in the list, and this many in all.
    fn waiting_of(ids: &[impl AsRef<str>], total: u32) -> Status {
        let item = |id: &str| {
            let is_run = id.starts_with("run:");
            WaitingItem {
                id: id.into(),
                kind: if is_run { ItemKind::Run } else { ItemKind::Job },
                decision: is_run,
                label: "Plan approval".into(),
                title: "Fix login timeout".into(),
                place: "acme/web-portal #214".into(),
                href: path(&format!("/{}", id.replace(':', "/"))),
                list_href: path(if is_run { "/overview" } else { "/jobs" }),
            }
        };
        Status {
            signed_in: true,
            waiting: ids.iter().map(|id| item(id.as_ref())).collect(),
            waiting_total: total,
            in_progress: 0,
            local_sessions: 0,
        }
    }

    fn waiting(ids: &[impl AsRef<str>]) -> Status {
        waiting_of(ids, ids.len() as u32)
    }

    fn ids(numbers: std::ops::Range<u32>) -> Vec<String> {
        numbers.map(|number| format!("job:{number}")).collect()
    }

    const NOTHING: [&str; 0] = [];

    #[test]
    fn announces_only_what_is_new() {
        let mut notifier = Notifier::new(false);
        assert_eq!(notifier.on_status(&waiting(&["run:a"]), &on(), false), None);
        let both = waiting(&["run:a", "run:b"]);
        let notice = notifier.on_status(&both, &on(), false).unwrap();
        assert_eq!(notice.title, "Plan approval");
        assert_eq!(notice.body, "Fix login timeout · acme/web-portal #214");
        assert_eq!(notice.href.unwrap().as_str(), "/run/b");
        assert_eq!(notifier.on_status(&both, &on(), false), None);
    }

    #[test]
    fn one_notice_for_everything_that_arrives_together() {
        let mut notifier = Notifier::new(false);
        notifier.on_status(&waiting(&NOTHING), &on(), false);
        let overnight = waiting(&ids(0..20));
        let notice = notifier.on_status(&overnight, &on(), false).unwrap();
        assert_eq!(notice.title, "20 things need you");
        assert_eq!(notice.body, "Fix login timeout and 19 more");
        assert_eq!(notice.href.unwrap().as_str(), "/jobs");
        let mixed = waiting(&["job:x", "run:y"]);
        let notice = notifier.on_status(&mixed, &on(), false).unwrap();
        assert_eq!(notice.title, "2 things need you");
        assert_eq!(notice.href.unwrap().as_str(), "/overview");
    }

    #[test]
    fn stays_quiet_in_front_and_remembers() {
        let mut notifier = Notifier::new(false);
        notifier.on_status(&waiting(&NOTHING), &on(), false);
        assert_eq!(notifier.on_status(&waiting(&["run:a"]), &on(), true), None);
        assert_eq!(notifier.on_status(&waiting(&["run:a"]), &on(), false), None);
    }

    #[test]
    fn an_item_that_only_moved_into_the_list_is_not_new() {
        let mut notifier = Notifier::new(false);
        notifier.on_status(&waiting_of(&ids(0..20), 25), &on(), false);
        let one_less = waiting_of(&ids(1..21), 24);
        assert_eq!(notifier.on_status(&one_less, &on(), false), None);
        // Three more came. Nobody can tell which of those in the list they are.
        let more = waiting_of(&ids(3..23), 27);
        let notice = notifier.on_status(&more, &on(), false).unwrap();
        assert_eq!(notice.title, "3 things need you");
        let one_more = waiting_of(&ids(5..25), 28);
        let notice = notifier.on_status(&one_more, &on(), false).unwrap();
        assert_eq!(notice.title, "1 thing needs you");
        assert_eq!(notice.href.unwrap().as_str(), "/jobs");
    }

    /// The list has the decisions first, and the oldest first among them. What didn't fit comes after
    /// everything in it, so nothing that was left out can move up before an item that was listed.
    #[test]
    fn a_new_decision_counts_even_if_something_else_was_settled() {
        let mut notifier = Notifier::new(false);
        let jobs = ids(0..20);
        notifier.on_status(&waiting_of(&jobs, 25), &on(), false);
        // One job is settled, one that was left out moves up, and a decision comes in.
        let mut next = vec!["run:new".to_owned()];
        next.extend(ids(1..20));
        let notice = notifier.on_status(&waiting_of(&next, 25), &on(), false);
        assert_eq!(notice.unwrap().href.unwrap().as_str(), "/run/new");
        // The next time, two are settled and three decisions come.
        let mut then: Vec<_> = ["run:new", "run:b", "run:c", "run:d"]
            .map(String::from)
            .into();
        then.extend(ids(4..20));
        let notice = notifier.on_status(&waiting_of(&then, 26), &on(), false);
        assert_eq!(notice.unwrap().title, "3 things need you");
    }

    #[test]
    fn announces_what_a_full_list_leaves_out() {
        let mut notifier = Notifier::new(false);
        notifier.on_status(&waiting(&ids(0..20)), &on(), false);
        for (total, title) in [
            (21, "1 thing needs you"),
            (22, "1 thing needs you"),
            (25, "3 things need you"),
        ] {
            let full = waiting_of(&ids(0..20), total);
            let notice = notifier.on_status(&full, &on(), false).unwrap();
            assert_eq!(notice.title, title);
            // Nobody knows its name, only where the others are.
            assert_eq!(notice.body, "");
            assert_eq!(notice.href.unwrap().as_str(), "/jobs");
            assert_eq!(notifier.on_status(&full, &on(), false), None);
        }
    }

    #[test]
    fn counts_what_did_not_fit_into_the_list() {
        let mut notifier = Notifier::new(false);
        notifier.on_status(&waiting(&NOTHING), &on(), false);
        let many = waiting_of(&ids(0..20), 30);
        let notice = notifier.on_status(&many, &on(), false).unwrap();
        assert_eq!(notice.title, "30 things need you");
    }

    #[test]
    fn signing_in_again_is_quiet_but_a_start_at_sign_in_gives_one_summary() {
        let three = waiting(&["run:a", "run:b", "run:c"]);
        let mut again = Notifier::new(false);
        again.on_status(&signed_out(), &on(), false);
        assert_eq!(again.on_status(&three, &on(), false), None);
        let mut at_sign_in = Notifier::new(true);
        let notice = at_sign_in.on_status(&three, &on(), false).unwrap();
        assert_eq!(notice.title, "3 things need you");
        // The owner signs in to the portal later, and sees it there.
        let mut signed_out_first = Notifier::new(true);
        signed_out_first.on_status(&signed_out(), &on(), false);
        assert_eq!(signed_out_first.on_status(&three, &on(), false), None);
    }

    #[test]
    fn each_switch_silences_its_own_kind() {
        let only_waiting = Settings {
            notify_failed: false,
            notify_finished: false,
            ..on()
        };
        let notifier = Notifier::new(false);
        for outcome in [Outcome::Failed, Outcome::Finished] {
            let ended = ended("run:a", outcome);
            assert_eq!(notifier.on_ended(&ended, &only_waiting, false), None);
            assert_eq!(notifier.on_ended(&ended, &on(), true), None);
            let notice = notifier.on_ended(&ended, &on(), false).unwrap();
            assert_eq!(notice.title, "Run failed");
            assert_eq!(notice.body, "Fix login timeout · acme/web-portal #214");
            assert_eq!(notice.href.unwrap().as_str(), "/runs/3f");
        }
        let without_waiting = Settings {
            notify_waiting: false,
            ..on()
        };
        let mut notifier = Notifier::new(true);
        let one = waiting(&["run:a"]);
        assert_eq!(notifier.on_status(&one, &without_waiting, false), None);
        // Turning it on later announces only what comes then.
        assert_eq!(notifier.on_status(&one, &on(), false), None);
    }

    #[test]
    fn the_first_close_says_where_the_app_went() {
        let notice = close_notice(Platform::Windows, false).unwrap();
        assert_eq!(notice.title, "Software Factory is still running");
        assert_eq!(
            notice.body,
            "It tells you when something needs you. To stop it, choose Quit in the tray."
        );
        assert!(close_notice(Platform::Linux, false).is_some());
        assert!(close_notice(Platform::Windows, true).is_none());
        // There the app stays in the Dock.
        assert!(close_notice(Platform::Macos, false).is_none());
    }

    #[test]
    fn linux_text_is_not_markup() {
        assert_eq!(escape_markup("a <b>&</b>"), "a &lt;b&gt;&amp;&lt;/b&gt;");
    }

    #[test]
    fn a_panic_shows_nothing_of_a_notice() {
        let notice = Notifier::new(false)
            .on_ended(&ended("run:a", Outcome::Failed), &on(), false)
            .unwrap();
        assert_eq!(format!("{notice:?}"), "Notice { .. }");
    }
}
