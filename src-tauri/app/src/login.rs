//! Starting together with the computer. Off until the owner turns it on.

use std::{error::Error, sync::Arc, thread};

use tauri::{AppHandle, Manager as _, Runtime, plugin::TauriPlugin};
use tauri_plugin_autostart::ManagerExt as _;

use crate::settings::SettingsStore;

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

/// Lets the system start the app at sign-in, or no longer. If that fails, the log says why.
pub fn apply<R: Runtime>(app: &AppHandle<R>, wanted: bool) -> bool {
    let system = app.autolaunch();
    is_done(if wanted {
        system.enable().map_err(Into::into)
    } else {
        let registered = system.is_enabled().map_err(Into::into);
        registered.and_then(|registered| match registered {
            true => system.disable().map_err(Into::into),
            false => Ok(()),
        })
    })
}

fn is_done(result: Result<(), Box<dyn Error>>) -> bool {
    if let Err(error) = &result {
        log::warn!("The app can't change whether it starts at sign-in: {error}.");
    }
    result.is_ok()
}

/// What a start of the app does about starting at sign-in.
#[derive(Debug, PartialEq)]
enum Renewal {
    /// Registers again, because the app may have moved. An AppImage is just a file.
    Enable,
    Disable,
    Leave,
    /// The owner turned it off in the system's own settings, after they had turned it on here.
    Forget,
}

fn renewal(wanted: bool, registered: bool) -> Renewal {
    match (wanted, registered) {
        (true, true) => Renewal::Enable,
        (true, false) => Renewal::Forget,
        (false, true) => Renewal::Disable,
        (false, false) => Renewal::Leave,
    }
}

/// Brings the system and the owner's settings in line, in the background.
pub fn renew<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    thread::spawn(move || {
        let Some(settings) = app.try_state::<Arc<SettingsStore>>() else {
            return;
        };
        let Some(wanted) = choice(&settings) else {
            return;
        };
        let renew = || -> Result<(), Box<dyn Error>> {
            let system = app.autolaunch();
            match renewal(wanted, system.is_enabled()?) {
                Renewal::Enable => system.enable()?,
                Renewal::Disable => system.disable()?,
                Renewal::Leave => {}
                Renewal::Forget => {
                    settings.change(|settings| settings.start_at_login = false)?;
                }
            }
            Ok(())
        };
        is_done(renew());
    });
}

/// What the owner chose. None if the file couldn't be read: "off" is only the default then.
fn choice(settings: &SettingsStore) -> Option<bool> {
    // In this order. The server's thread may read the file in between, and the other order could pair
    // the default with "no problem".
    let problem = settings.problem();
    let wanted = settings.get().start_at_login;
    problem.is_none().then_some(wanted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::tests::temp_dir;

    #[test]
    fn each_start_follows_the_newest_choice() {
        assert_eq!(renewal(true, true), Renewal::Enable);
        // Windows has a list of what starts with it, and the owner can turn the app off there.
        assert_eq!(renewal(true, false), Renewal::Forget);
        assert_eq!(renewal(false, true), Renewal::Disable);
        assert_eq!(renewal(false, false), Renewal::Leave);
    }

    #[test]
    fn knows_who_started_it() {
        let arguments = |arguments: &[&str]| arguments.iter().map(|it| (*it).to_owned()).collect();
        let is_quiet = |list: Vec<String>| is_at_sign_in(list);
        assert!(is_quiet(arguments(&["app.exe", "--at-sign-in"])));
        assert!(!is_quiet(arguments(&["app.exe"])));
        assert!(!is_quiet(arguments(&["app.exe", "--at-sign-in-page"])));
    }

    #[test]
    fn settings_that_cannot_be_read_are_not_a_choice() {
        let data = temp_dir("login");
        let file = data.join("desktop-settings.json");
        let read = || choice(&SettingsStore::open(&data));
        assert_eq!(read(), Some(false));
        std::fs::write(&file, r#"{"v":1,"startAtLogin":true}"#).unwrap();
        assert_eq!(read(), Some(true));
        std::fs::write(&file, "not a file of ours").unwrap();
        assert_eq!(read(), None);
        std::fs::remove_dir_all(data).unwrap();
    }
}
