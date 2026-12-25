//! What leads out of the app: links in the owner's browser, and folders in their file manager.

#[cfg(target_os = "linux")]
use std::{
    env,
    ffi::OsString,
    os::unix::process::CommandExt as _,
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};
use std::{ffi::OsStr, path::Path, process::Command, thread};

use url::{Host, Url};

/// NVIDIA's driver reads this, and no other.
#[cfg(target_os = "linux")]
const NO_EXPLICIT_SYNC: &str = "__NV_DISABLE_EXPLICIT_SYNC";
#[cfg(target_os = "linux")]
static HAS_SET_IT: AtomicBool = AtomicBool::new(false);

/// On Wayland with NVIDIA's driver, the WebKitGTK that an AppImage brings along can end the app at its
/// first page ("Error 71"). Without explicit sync it doesn't (tauri-apps/tauri#10702). An owner's own
/// choice stays. Call this before anything else.
#[cfg(target_os = "linux")]
pub fn avoid_driver_crash() {
    if env::var_os(NO_EXPLICIT_SYNC).is_none() {
        // SAFETY: The app has no other thread yet, so nobody reads the variables at the same time.
        unsafe { env::set_var(NO_EXPLICIT_SYNC, "1") };
        HAS_SET_IT.store(true, Ordering::Relaxed);
    }
}

/// Opens an address in the browser. Starting one can take a while, and the window would stand still, so
/// this doesn't wait for it.
pub fn open_in_browser(address: impl Into<String>) {
    let address = address.into();
    thread::spawn(move || {
        if !hand_over(address.as_ref()) {
            log::warn!("The browser can't open a link.");
        }
    });
}

/// Opens a folder in the file manager. Starting that can take a while too, so never call this on the
/// main thread.
pub fn open_folder(folder: &Path) -> bool {
    folder.is_dir() && hand_over(folder.as_os_str())
}

#[cfg(not(target_os = "linux"))]
fn hand_over(target: &OsStr) -> bool {
    open::that_detached(target).is_ok()
}

/// Gives it to the first of the desktop's programs that takes it.
#[cfg(target_os = "linux")]
fn hand_over(target: &OsStr) -> bool {
    open::commands(target).into_iter().any(|mut command| {
        leave_app(&mut command);
        takes_it(command)
    })
}

/// Whether the command works. Some wait until the program that they've started ends, so one that's still
/// busy after a while works too.
#[cfg(target_os = "linux")]
fn takes_it(mut command: Command) -> bool {
    const PATIENCE: Duration = Duration::from_secs(2);
    let started = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // In a terminal, what ends the app doesn't end the owner's browser.
        .process_group(0)
        .spawn();
    let Ok(mut child) = started else {
        return false;
    };
    let (end, ended) = mpsc::channel();
    // Something has to wait for it, or its entry stays in the list of processes.
    thread::spawn(move || {
        let _ = end.send(child.wait());
    });
    match ended.recv_timeout(PATIENCE) {
        Ok(status) => status.is_ok_and(|status| status.success()),
        Err(_) => true,
    }
}

/// Gives a program the owner's own environment. An AppImage puts its folders into that, and a program of
/// the system that finds its libraries there often can't start.
pub fn leave_app(command: &mut Command) {
    #[cfg(target_os = "linux")]
    if HAS_SET_IT.load(Ordering::Relaxed) {
        command.env_remove(NO_EXPLICIT_SYNC);
    }
    #[cfg(target_os = "linux")]
    if let Some(app) = env::var_os("APPDIR") {
        for (name, value) in changes(env::vars_os(), Path::new(&app)) {
            match value {
                Some(value) => command.env(name, value),
                None => command.env_remove(name),
            };
        }
        // It runs in one of its folders, and they can't go while a program is in there.
        command.current_dir("/");
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
}

/// What the variables are without the app, which is in this folder. None: nothing is left of it.
#[cfg(target_os = "linux")]
fn changes(
    variables: impl Iterator<Item = (OsString, OsString)>,
    app: &Path,
) -> Vec<(OsString, Option<OsString>)> {
    // They only say where the AppImage is, how it was started and how it looks.
    const ITS_OWN: [&str; 5] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GTK_THEME"];
    let without = |value: &OsString| {
        let folders: Vec<PathBuf> = env::split_paths(value).collect();
        let is_others = |folder: &&PathBuf| !folder.starts_with(app);
        if folders.iter().all(|folder| is_others(&folder)) {
            return Some(value.clone());
        }
        let others = folders.iter().filter(is_others);
        env::join_paths(others.filter(|folder| !folder.as_os_str().is_empty()))
            .ok()
            .filter(|others| !others.is_empty())
    };
    variables
        .filter_map(|(name, value)| {
            let next = if ITS_OWN.iter().any(|own| name == *own) {
                None
            } else {
                without(&value)
            };
            (next.as_ref() != Some(&value)).then_some((name, next))
        })
        .collect()
}

pub fn should_open_externally(target: &Url) -> bool {
    if target.scheme() != "https"
        || target.port_or_known_default() != Some(443)
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return false;
    }

    let Some(Host::Domain(domain)) = target.host() else {
        return false;
    };
    let domain = domain.trim_end_matches('.');
    !domain.is_empty()
        && domain.contains('.')
        && domain != "localhost"
        && !domain.ends_with(".localhost")
        && !domain.ends_with(".local")
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::time::Instant;

    use super::*;

    #[test]
    fn a_program_of_the_system_gets_the_owners_environment() {
        const APP: &str = "/tmp/.mount_SoftwaX";
        for (name, value, expected) in [
            (
                "PATH",
                "APP/usr/bin/:/home/o/.cargo/bin:/usr/bin",
                Some("/home/o/.cargo/bin:/usr/bin"),
            ),
            (
                "XDG_DATA_DIRS",
                "APP/usr/share/:APP/usr/share:/usr/share:",
                Some("/usr/share"),
            ),
            ("LD_LIBRARY_PATH", "APP/usr/lib/:APP/lib64/:", None),
            ("GTK_PATH", "APP//usr/lib/gtk-3.0", None),
            ("PYTHONHOME", "APP/usr/", None),
            // These name no folder of the app, but they're about nothing else.
            ("GTK_THEME", "Adwaita:light", None),
            ("APPIMAGE", "/home/o/Software Factory.AppImage", None),
        ] {
            let value = value.replace("APP", APP);
            let found = changes([(name.into(), value.into())].into_iter(), Path::new(APP));
            assert_eq!(found, [(name.into(), expected.map(OsString::from))]);
        }
        // The rest stays as it is.
        for (name, value) in [
            ("HOME", "/home/o"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ("OLD_MOUNT", "/tmp/.mount_SoftwaXY/usr"),
        ] {
            let found = changes([(name.into(), value.into())].into_iter(), Path::new(APP));
            assert_eq!(found, []);
        }
    }

    #[test]
    fn notices_a_program_that_cannot_open_anything() {
        let runs = |program: &str, argument: &str| {
            let mut command = Command::new(program);
            command.arg(argument);
            takes_it(command)
        };
        assert!(runs("true", ""));
        assert!(!runs("false", ""));
        assert!(!runs("/no/such/program", ""));
        // A file manager can stay open for hours.
        let began = Instant::now();
        assert!(runs("sleep", "20"));
        assert!(began.elapsed() < Duration::from_secs(15));
    }
}
