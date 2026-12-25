//! What's waiting for the owner, as the tray, the badge and the window's title put it.

use std::sync::{Mutex, MutexGuard, PoisonError};

use factory_desktop_protocol::{PortalPath, Status, WaitingItem};

/// How many items the tray lists before its submenu.
const LISTED: usize = 5;
/// How many characters of an item the tray shows.
const TEXT_MAX: usize = 80;

/// What the server is doing.
#[derive(Clone, Copy, Default, Eq, PartialEq)]
pub enum Phase {
    #[default]
    Starting,
    Running,
    Restarting,
    /// It stopped too often, or can't start. The owner has to try again.
    Stopped,
}

/// One line of the tray. It has no `Debug`, because it holds a title.
#[derive(Clone, PartialEq)]
pub struct TrayItem {
    /// Ready for a menu, where `&&` stands for `&`.
    pub text: String,
    pub href: PortalPath,
}

/// What the tray shows. It has no `Debug`, because it holds titles.
#[derive(Clone, PartialEq)]
pub struct TrayView {
    pub heading: &'static str,
    pub items: Vec<TrayItem>,
    /// The rest, for a submenu.
    pub more: Vec<TrayItem>,
    pub more_label: Option<String>,
    /// Where **See all** leads, if more wait than the submenu shows.
    pub see_all: Option<PortalPath>,
    pub progress: Option<String>,
    pub tooltip: String,
    pub waiting: u32,
    /// Whether a decision waits, and not only actions.
    pub decision: bool,
}

pub fn tray_view(phase: Phase, status: Option<&Status>) -> TrayView {
    let status = status.filter(|_| phase == Phase::Running);
    let signed_in = status.filter(|status| status.signed_in);
    let waiting = signed_in.map_or(0, |status| status.waiting_total);
    let heading = match (phase, status) {
        // The first status is on its way.
        (Phase::Starting, _) | (Phase::Running, None) => "Starting",
        (Phase::Restarting, _) => "Restarting",
        (Phase::Stopped, _) => "Stopped working",
        (Phase::Running, Some(_)) if signed_in.is_none() => "Sign in to see what's waiting",
        (Phase::Running, Some(_)) if waiting == 0 => "Nothing needs you",
        (Phase::Running, Some(_)) => "Needs you",
    };
    let listed = signed_in.map_or(&[][..], |status| &status.waiting);
    let mut items: Vec<_> = listed.iter().map(tray_item).collect();
    let more = items.split_off(items.len().min(LISTED));
    let hidden = waiting.saturating_sub(items.len() as u32);
    TrayView {
        heading,
        more_label: (hidden > 0).then(|| format!("{hidden} more")),
        see_all: listed
            .first()
            .filter(|_| waiting as usize > listed.len())
            .map(|first| first.list_href.clone()),
        progress: signed_in
            .map(|status| status.in_progress)
            .filter(|count| *count > 0)
            .map(|count| {
                format!(
                    "{count} run{} in progress",
                    if count == 1 { "" } else { "s" }
                )
            }),
        tooltip: match waiting {
            0 => format!("Software Factory: {}", lower_first(heading)),
            1 => "Software Factory: 1 thing needs you".into(),
            count => format!("Software Factory: {count} things need you"),
        },
        waiting,
        decision: listed.iter().any(|item| item.decision),
        items,
        more,
    }
}

fn tray_item(item: &WaitingItem) -> TrayItem {
    let line = format!("{}: {}", item.label, item.title).replace(char::is_control, " ");
    let text = if line.chars().count() > TEXT_MAX {
        line.chars().take(TEXT_MAX - 1).chain(['…']).collect()
    } else {
        line
    };
    TrayItem {
        // Menus take a single `&` for the mark of a shortcut.
        text: text.replace('&', "&&"),
        href: item.href.clone(),
    }
}

fn lower_first(text: &str) -> String {
    let mut characters = text.chars();
    let first = characters.next().map(|first| first.to_lowercase());
    first.into_iter().flatten().chain(characters).collect()
}

/// The last thing the server said, and whether it still counts.
#[derive(Default)]
pub struct StatusBoard(Mutex<Board>);

#[derive(Default)]
struct Board {
    phase: Phase,
    status: Option<Status>,
    /// What the tray, the badge and the title show now.
    shown: Option<TrayView>,
}

impl StatusBoard {
    pub fn set_phase(&self, phase: Phase) {
        let mut board = self.board();
        board.phase = phase;
        if phase != Phase::Running {
            board.status = None;
        }
    }

    pub fn set_status(&self, status: Status) {
        self.board().status = Some(status);
    }

    /// How much work runs on this computer. It ends with the server, so there's none without one.
    pub fn local_sessions(&self) -> u32 {
        let board = self.board();
        board
            .status
            .as_ref()
            .map_or(0, |status| status.local_sessions)
    }

    pub fn view(&self) -> TrayView {
        let board = self.board();
        tray_view(board.phase, board.status.as_ref())
    }

    /// What to show now, unless it's what was asked for last. A status comes every minute, and a new
    /// menu would close the one that the owner is reading.
    pub fn news(&self) -> Option<TrayView> {
        let view = self.view();
        let mut board = self.board();
        (board.shown.as_ref() != Some(&view)).then(|| board.shown.insert(view).clone())
    }

    /// The last view didn't get onto the screen, so [`news`](Self::news) hands it out once more.
    pub fn forget_shown(&self) {
        self.board().shown = None;
    }

    fn board(&self) -> MutexGuard<'_, Board> {
        // Nothing panics while it holds the lock.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
pub mod tests {
    use factory_desktop_protocol::ItemKind;

    use super::*;

    fn path(path: String) -> PortalPath {
        path.try_into().unwrap()
    }

    fn item(number: usize, title: &str) -> WaitingItem {
        WaitingItem {
            id: format!("run:{number}"),
            kind: ItemKind::Run,
            decision: number == 0,
            label: "Plan approval".into(),
            title: title.into(),
            place: "acme/web-portal #214".into(),
            href: path(format!("/runs/{number}")),
            list_href: path("/overview".into()),
        }
    }

    /// Waiting items, of which this many are in the list.
    pub fn many_waiting(listed: usize, total: u32) -> Status {
        Status {
            signed_in: true,
            waiting: (0..listed)
                .map(|number| item(number, "Fix login timeout"))
                .collect(),
            waiting_total: total,
            in_progress: 1,
            local_sessions: 0,
        }
    }

    pub fn with_local_sessions(count: u32) -> Status {
        Status {
            local_sessions: count,
            ..many_waiting(0, 0)
        }
    }

    fn nine_waiting() -> Status {
        many_waiting(9, 9)
    }

    fn waiting_titled(title: &str) -> Status {
        Status {
            waiting: vec![item(0, title)],
            ..many_waiting(1, 1)
        }
    }

    fn quiet() -> Status {
        Status {
            in_progress: 0,
            ..many_waiting(0, 0)
        }
    }

    pub fn signed_out() -> Status {
        Status {
            signed_in: false,
            ..quiet()
        }
    }

    #[test]
    fn lists_five_and_puts_the_rest_in_a_submenu() {
        let view = tray_view(Phase::Running, Some(&nine_waiting()));
        assert_eq!(view.heading, "Needs you");
        assert_eq!(view.items[0].text, "Plan approval: Fix login timeout");
        assert_eq!(view.items[4].href.as_str(), "/runs/4");
        assert_eq!(view.more[0].href.as_str(), "/runs/5");
        assert_eq!((view.items.len(), view.more.len()), (5, 4));
        assert_eq!(view.more_label.as_deref(), Some("4 more"));
        assert!(view.see_all.is_none());
        assert_eq!(view.progress.as_deref(), Some("1 run in progress"));
        assert_eq!(view.tooltip, "Software Factory: 9 things need you");
        assert!(view.decision);
        let five = tray_view(Phase::Running, Some(&many_waiting(5, 5)));
        assert_eq!((five.items.len(), five.more_label), (5, None));
    }

    #[test]
    fn the_submenu_leads_on_when_more_wait_than_it_shows() {
        let view = tray_view(Phase::Running, Some(&many_waiting(20, 25)));
        assert_eq!((view.items.len(), view.more.len()), (5, 15));
        assert_eq!(view.more_label.as_deref(), Some("20 more"));
        assert_eq!(view.see_all.unwrap().as_str(), "/overview");
        assert_eq!(view.waiting, 25);
    }

    #[test]
    fn says_why_there_is_nothing_to_list() {
        for (phase, status, heading, tooltip) in [
            (Phase::Starting, None, "Starting", "starting"),
            (Phase::Running, None, "Starting", "starting"),
            (
                Phase::Restarting,
                Some(nine_waiting()),
                "Restarting",
                "restarting",
            ),
            (Phase::Stopped, None, "Stopped working", "stopped working"),
            (
                Phase::Running,
                Some(signed_out()),
                "Sign in to see what's waiting",
                "sign in to see what's waiting",
            ),
            (
                Phase::Running,
                Some(quiet()),
                "Nothing needs you",
                "nothing needs you",
            ),
        ] {
            let view = tray_view(phase, status.as_ref());
            assert_eq!(view.heading, heading);
            assert_eq!(view.tooltip, format!("Software Factory: {tooltip}"));
            assert_eq!((view.waiting, view.items.len()), (0, 0), "{heading}");
            assert_eq!(view.progress, None, "{heading}");
            assert!(!view.decision, "{heading}");
        }
        let one = tray_view(Phase::Running, Some(&waiting_titled("One")));
        assert_eq!(one.tooltip, "Software Factory: 1 thing needs you");
    }

    #[test]
    fn menu_text_is_one_short_line() {
        let text = |title: &str| {
            let view = tray_view(Phase::Running, Some(&waiting_titled(title)));
            view.items[0].text.clone()
        };
        assert_eq!(text("Q&A for \"R&D\""), "Plan approval: Q&&A for \"R&&D\"");
        assert_eq!(text("one\ttwo\nthree"), "Plan approval: one two three");
        assert_eq!(text(&"x".repeat(65)).chars().count(), 80);
        let long = text(&"é".repeat(120));
        assert_eq!(long.chars().count(), 80);
        assert!(long.ends_with("é…"));
    }

    #[test]
    fn what_a_server_said_ends_with_it() {
        let board = StatusBoard::default();
        board.set_phase(Phase::Running);
        board.set_status(nine_waiting());
        assert_eq!(board.view().waiting, 9);
        board.set_status(Status {
            local_sessions: 2,
            ..signed_out()
        });
        assert_eq!(board.local_sessions(), 2);
        board.set_phase(Phase::Restarting);
        assert_eq!(board.local_sessions(), 0);
        board.set_phase(Phase::Running);
        assert_eq!(board.view().heading, "Starting");
    }

    #[test]
    fn a_status_that_changes_nothing_is_no_news() {
        let board = StatusBoard::default();
        assert_eq!(board.news().unwrap().heading, "Starting");
        assert!(board.news().is_none());
        board.set_phase(Phase::Running);
        board.set_status(nine_waiting());
        assert_eq!(board.news().unwrap().waiting, 9);
        board.set_status(Status {
            local_sessions: 1,
            ..nine_waiting()
        });
        assert!(board.news().is_none());
        board.set_status(waiting_titled("Another title"));
        assert!(board.news().is_some());
        // The taskbar may not have been ready for it.
        board.forget_shown();
        assert!(board.news().is_some());
        assert!(board.news().is_none());
    }
}
