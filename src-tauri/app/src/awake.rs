//! Keeps the computer awake while work runs on it. The screen can still turn off, and closing the lid
//! still sends it to sleep.

use std::{
    any::Any,
    cell::RefCell,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use tauri::{AppHandle, Manager as _, Runtime};

use crate::{settings::SettingsStore, status::StatusBoard};

const NAME: &str = "Software Factory";
const ID: &str = "dev.arolariu.softwarefactory";
const REASON: &str = "A session is running";

/// A request that lasts as long as it's held.
struct Awake<T> {
    held: Option<T>,
}

impl<T> Awake<T> {
    const NOTHING: Self = Self { held: None };

    /// Makes the request, unless it's held already, or lets go of it.
    fn update(&mut self, wanted: bool, hold: impl FnOnce() -> Option<T>) {
        if !wanted {
            self.held = None;
        } else if self.held.is_none() {
            self.held = hold();
        }
    }
}

thread_local! {
    /// Windows ties the request to the thread that made it, so only the main thread has one.
    static AWAKE: RefCell<Awake<Box<dyn Any>>> = const { RefCell::new(Awake::NOTHING) };
}

/// Goes by what runs now and what the owner wants. Call this on the main thread.
pub fn follow<R: Runtime>(app: &AppHandle<R>) {
    let settings = app.try_state::<Arc<SettingsStore>>();
    let settings = settings.map(|settings| settings.get()).unwrap_or_default();
    let runs = app.state::<Arc<StatusBoard>>().local_sessions() > 0;
    AWAKE.with_borrow_mut(|awake| awake.update(settings.keep_awake && runs, hold));
}

fn hold() -> Option<Box<dyn Any>> {
    static HAS_FAILED: AtomicBool = AtomicBool::new(false);

    #[cfg(target_os = "linux")]
    if let Ok(asked) = desktop::session().and_then(desktop::ask) {
        return Some(Box::new(asked));
    }
    let held = keepawake::Builder::default()
        .idle(true)
        .reason(REASON)
        .app_name(NAME)
        .app_reverse_domain(ID)
        .create();
    match held {
        Ok(held) => Some(Box::new(held)),
        Err(error) => {
            // The app tries again with each status, and those come every minute.
            if !HAS_FAILED.swap(true, Ordering::Relaxed) {
                log::warn!("The computer may go to sleep during a session: {error}.");
            }
            None
        }
    }
}

/// On these desktops, the desktop decides when the computer sleeps, and not systemd. GNOME doesn't look
/// at systemd's list of requests. KDE takes one on it for a wish to keep the screen on.
#[cfg(target_os = "linux")]
mod desktop {
    use std::time::Duration;

    use zbus::blocking::{Connection, connection::Builder};

    use super::{ID, NAME, REASON};

    /// A connection of its own, because the request ends with it. Nothing here may take long, since the
    /// window waits for it.
    pub fn session() -> zbus::Result<Connection> {
        Builder::session()?
            .method_timeout(Duration::from_secs(2))
            .build()
    }

    /// Asks not to sleep. The screen may still turn off.
    pub fn ask(connection: Connection) -> zbus::Result<Connection> {
        const NOT_SUSPEND: u32 = 4;
        const NO_WINDOW: u32 = 0;
        const GNOME: &str = "org.gnome.SessionManager";
        const OTHERS: &str = "org.freedesktop.PowerManagement";
        const OTHERS_INHIBIT: &str = "org.freedesktop.PowerManagement.Inhibit";

        // GNOME, Cinnamon and MATE have the first, KDE and Xfce the second.
        connection
            .call_method(
                Some(GNOME),
                "/org/gnome/SessionManager",
                Some(GNOME),
                "Inhibit",
                &(ID, NO_WINDOW, REASON, NOT_SUSPEND),
            )
            .or_else(|_| {
                connection.call_method(
                    Some(OTHERS),
                    "/org/freedesktop/PowerManagement/Inhibit",
                    Some(OTHERS_INHIBIT),
                    "Inhibit",
                    &(NAME, REASON),
                )
            })?;
        Ok(connection)
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn holds_the_computer_awake_once_and_lets_go() {
        let requests = Cell::new(0);
        let hold = || {
            requests.set(requests.get() + 1);
            Some(())
        };
        let mut awake = Awake::NOTHING;
        awake.update(false, hold);
        assert_eq!(requests.get(), 0);
        awake.update(true, hold);
        awake.update(true, hold);
        assert_eq!(requests.get(), 1);
        awake.update(false, hold);
        assert!(awake.held.is_none());
        // One that failed is made again.
        awake.update(true, || None);
        awake.update(true, hold);
        assert_eq!(requests.get(), 2);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn asks_the_desktop_not_to_sleep_until_the_session_is_over() {
        use std::{
            io::{BufRead as _, BufReader},
            process::{Command, Stdio},
            sync::mpsc::{Sender, channel},
            thread,
            time::Duration,
        };

        use zbus::blocking::{connection::Builder, fdo::DBusProxy};

        /// They answer like the services of these desktops, and pass on what they were asked.
        struct Gnome(Sender<String>);
        struct Kde(Sender<String>);

        #[zbus::interface(name = "org.gnome.SessionManager")]
        impl Gnome {
            fn inhibit(&self, id: &str, window: u32, reason: &str, flags: u32) -> u32 {
                let asked = format!("{id}, {window}, {reason}, {flags}");
                self.0.send(asked).unwrap();
                7
            }
        }

        #[zbus::interface(name = "org.freedesktop.PowerManagement.Inhibit")]
        impl Kde {
            fn inhibit(&self, name: &str, reason: &str) -> u32 {
                self.0.send(format!("{name}, {reason}")).unwrap();
                7
            }
        }

        let mut bus = Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--print-address"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut address = String::new();
        let mut said = BufReader::new(bus.stdout.take().unwrap());
        said.read_line(&mut address).unwrap();
        let join = || Builder::address(address.trim()).unwrap();
        let connect = || join().build().unwrap();
        let (sender, asked) = channel();
        let heard = || asked.recv_timeout(Duration::from_secs(5)).unwrap();

        assert!(desktop::ask(connect()).is_err());

        let _kde = join()
            .name("org.freedesktop.PowerManagement")
            .unwrap()
            .serve_at(
                "/org/freedesktop/PowerManagement/Inhibit",
                Kde(sender.clone()),
            )
            .unwrap()
            .build()
            .unwrap();
        let held = desktop::ask(connect()).unwrap();
        assert_eq!(heard(), "Software Factory, A session is running");

        // Both services drop a request once the connection that made it is gone.
        let id = held.unique_name().unwrap().to_owned();
        let bus_knows_it = || {
            let bus = connect();
            let names = DBusProxy::new(&bus).unwrap();
            names.name_has_owner(id.clone().into()).unwrap()
        };
        assert!(bus_knows_it());
        drop(held);
        while bus_knows_it() {
            thread::sleep(Duration::from_millis(10));
        }

        let _gnome = join()
            .name("org.gnome.SessionManager")
            .unwrap()
            .serve_at("/org/gnome/SessionManager", Gnome(sender))
            .unwrap()
            .build()
            .unwrap();
        let _held = desktop::ask(connect()).unwrap();
        let request = "dev.arolariu.softwarefactory, 0, A session is running, 4";
        assert_eq!(heard(), request);

        bus.kill().unwrap();
        bus.wait().unwrap();
    }
}
