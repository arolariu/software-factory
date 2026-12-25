//! Starting together with the computer. Off until the owner turns it on.

use std::{
    env,
    error::Error,
    ffi::OsStr,
    io,
    path::Path,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
};

use tauri::{AppHandle, Manager as _, Runtime, plugin::TauriPlugin};
use tauri_plugin_autostart::ManagerExt as _;

use crate::{settings::SettingsStore, window::APP_NAME};

/// The system starts the app with this argument when the owner signs in to the computer. Nobody is
/// waiting for a window then.
const AT_SIGN_IN: &str = "--at-sign-in";

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri_plugin_autostart::Builder::new()
        .arg(AT_SIGN_IN)
        .build()
}

pub fn is_at_sign_in(arguments: impl IntoIterator<Item = String>) -> bool {
    arguments.into_iter().any(|argument| argument == AT_SIGN_IN)
}

/// Lets the owner's settings and the system change together. A start of the app and a switch in the
/// portal could overtake each other otherwise, and then the two would differ.
pub fn turn() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Lets the system start the app at sign-in, or no longer. If that fails, the log says why. Only call
/// it with the [`turn`].
pub fn apply<R: Runtime>(app: &AppHandle<R>, wanted: bool) -> bool {
    is_done(if wanted { enable(app) } else { disable(app) })
}

fn enable<R: Runtime>(app: &AppHandle<R>) -> Result<(), Box<dyn Error>> {
    if cfg!(target_os = "macos") && is_passing(&env::current_exe()?) {
        return Err("it has to be in the Applications folder".into());
    }
    app.autolaunch().enable().map_err(Into::into)
}

/// Whether macOS runs the app from its disk image, or from a place of its own because nobody has moved it
/// since the download. After a restart, it's in neither.
fn is_passing(program: &Path) -> bool {
    let mut folders = program.iter().skip(1).map(OsStr::to_string_lossy);
    let in_image = folders.next().is_some_and(|folder| folder == "Volumes")
        && folders
            .next()
            .is_some_and(|name| name.starts_with(APP_NAME));
    in_image || folders.any(|folder| folder == "AppTranslocation")
}

fn disable<R: Runtime>(app: &AppHandle<R>) -> Result<(), Box<dyn Error>> {
    let system = app.autolaunch();
    system.disable()?;
    // Windows can also start the app for everyone on this computer. Only an administrator can end that,
    // and the plugin doesn't say that it couldn't.
    if system.is_enabled()? {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied).into());
    }
    Ok(())
}

fn is_done(result: Result<(), Box<dyn Error>>) -> bool {
    if let Err(error) = &result {
        log::warn!("The app can't change whether it starts at sign-in: {error}.");
    }
    result.is_ok()
}

/// What the system has noted about starting the app.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Registration {
    Missing,
    On,
    /// The owner turned it off in the system's own settings.
    TurnedOff,
}

fn registration<R: Runtime>(app: &AppHandle<R>) -> Result<Registration, Box<dyn Error>> {
    Ok(if is_turned_off(app) {
        Registration::TurnedOff
    } else if app.autolaunch().is_enabled()? {
        Registration::On
    } else {
        Registration::Missing
    })
}

#[cfg(windows)]
fn is_turned_off<R: Runtime>(app: &AppHandle<R>) -> bool {
    use windows_registry::{CURRENT_USER, LOCAL_MACHINE};

    const APPROVED: &str =
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    let name = &app.package_info().name;
    [CURRENT_USER, LOCAL_MACHINE].into_iter().any(|root| {
        let value = root.open(APPROVED).and_then(|key| key.get_value(name));
        value.is_ok_and(|value| has_time(&value))
    })
}

#[cfg(target_os = "linux")]
fn is_turned_off<R: Runtime>(app: &AppHandle<R>) -> bool {
    let entry = format!(".config/autostart/{}.desktop", app.package_info().name);
    let entry = app.path().home_dir().map(|home| home.join(entry));
    entry.is_ok_and(|entry| std::fs::read_to_string(entry).is_ok_and(|entry| is_hidden(&entry)))
}

/// macOS doesn't tell.
#[cfg(target_os = "macos")]
fn is_turned_off<R: Runtime>(_: &AppHandle<R>) -> bool {
    false
}

/// Windows notes when the owner turned an app off. For an app that may start, that time is empty.
#[cfg(any(windows, test))]
fn has_time(value: &[u8]) -> bool {
    value
        .get(4..12)
        .is_some_and(|time| time.iter().any(|byte| *byte != 0))
}

/// How desktops on Linux turn an app off without removing its entry.
#[cfg(any(target_os = "linux", test))]
fn is_hidden(entry: &str) -> bool {
    entry.lines().any(|line| {
        let field = line.split_once('=');
        matches!(
            field.map(|(name, value)| (name.trim(), value.trim())),
            Some(("Hidden", "true") | ("X-GNOME-Autostart-enabled", "false"))
        )
    })
}

/// What a start of the app does about starting at sign-in.
#[derive(Debug, PartialEq)]
enum Renewal {
    /// Registers again, because the app may have moved. An AppImage is just a file.
    Enable,
    Disable,
    Leave,
    /// The owner turned it off in the system's own settings, after they had turned it on here. So the app
    /// leaves those settings, or a change there would no longer count.
    Forget,
}

fn renewal(wanted: bool, registration: Registration) -> Renewal {
    match (wanted, registration) {
        (true, Registration::On) => Renewal::Enable,
        // On Windows, an installer that removes the older version first takes its entry along. On the
        // other systems, only the owner does that. The settings of GNOME and KDE have a button for it.
        (true, Registration::Missing) if cfg!(windows) => Renewal::Enable,
        (true, Registration::Missing | Registration::TurnedOff) => Renewal::Forget,
        (false, Registration::On) => Renewal::Disable,
        (false, Registration::Missing | Registration::TurnedOff) => Renewal::Leave,
    }
}

/// Brings the system and the owner's settings in line, in the background.
pub fn renew<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    thread::spawn(move || {
        let Some(settings) = app.try_state::<Arc<SettingsStore>>() else {
            return;
        };
        let _turn = turn();
        let renew = || -> Result<(), Box<dyn Error>> {
            let registration = registration(&app)?;
            if settings.problem().is_some() {
                // The choice is in a file that can't be used, but the system still goes by it.
                settings.assume(|settings| {
                    settings.start_at_login = registration == Registration::On;
                });
                return Ok(());
            }
            match renewal(settings.get().start_at_login, registration) {
                Renewal::Enable => enable(&app)?,
                Renewal::Disable => disable(&app)?,
                Renewal::Leave => {}
                Renewal::Forget => {
                    settings.change(|settings| settings.start_at_login = false)?;
                    disable(&app)?;
                }
            }
            Ok(())
        };
        is_done(renew());
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_start_follows_the_newest_choice() {
        use Registration::{Missing, On, TurnedOff};
        for (wanted, registration, expected) in [
            (true, On, Renewal::Enable),
            (true, TurnedOff, Renewal::Forget),
            (false, On, Renewal::Disable),
            (false, Missing, Renewal::Leave),
            (false, TurnedOff, Renewal::Leave),
        ] {
            assert_eq!(renewal(wanted, registration), expected);
        }
        // A missing entry can be the installer's work on Windows.
        let expected = if cfg!(windows) {
            Renewal::Enable
        } else {
            Renewal::Forget
        };
        assert_eq!(renewal(true, Missing), expected);
    }

    #[test]
    fn a_disk_image_is_no_place_to_start_from() {
        const PROGRAM: &str = "Software Factory.app/Contents/MacOS/software-factory";
        for (folder, passing) in [
            ("/Applications", false),
            ("/Users/o/Applications", false),
            ("/Volumes/Work/Applications", false),
            ("/Volumes/Software Factory", true),
            ("/Volumes/Software Factory 1", true),
            ("/private/var/folders/x/T/AppTranslocation/3F/d", true),
        ] {
            let program = Path::new(folder).join(PROGRAM);
            assert_eq!(is_passing(&program), passing, "{folder}");
        }
    }

    #[test]
    fn knows_what_the_owner_turned_off_in_the_system() {
        // Windows notes the time.
        assert!(!has_time(&[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
        assert!(has_time(&[
            3, 0, 0, 0, 0x57, 0xd4, 0x97, 0xc4, 0xfa, 0x93, 0xdd, 1
        ]));
        assert!(!has_time(&[]));
        // Desktops on Linux keep the entry.
        let entry = "[Desktop Entry]\nType=Application\nName=Software Factory\n";
        assert!(!is_hidden(entry));
        assert!(!is_hidden(&format!(
            "{entry}Hidden=false\nX-GNOME-Autostart-enabled=true\n"
        )));
        assert!(is_hidden(&format!("{entry}Hidden=true\n")));
        assert!(is_hidden(&format!(
            "{entry}X-GNOME-Autostart-enabled = false\n"
        )));
    }

    #[test]
    fn knows_who_started_it() {
        let arguments = |arguments: &[&str]| arguments.iter().map(|it| (*it).to_owned()).collect();
        let is_quiet = |list: Vec<String>| is_at_sign_in(list);
        assert!(is_quiet(arguments(&["app.exe", "--at-sign-in"])));
        assert!(!is_quiet(arguments(&["app.exe"])));
        assert!(!is_quiet(arguments(&["app.exe", "--at-sign-in-page"])));
    }
}
