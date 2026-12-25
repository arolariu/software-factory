//! What leads out of the app: links in the owner's browser, and folders in their file manager.

#[cfg(target_os = "linux")]
use std::{
    env,
    os::unix::process::CommandExt as _,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};
use std::{ffi::OsStr, path::Path, process::Command, thread};

#[cfg(target_os = "linux")]
use factory_desktop_supervisor::owners_variables;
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

/// Gives a program the owner's own environment, and not the app's.
pub fn leave_app(command: &mut Command) {
    #[cfg(target_os = "linux")]
    {
        command.env_clear().envs(owners_variables(env::vars_os()));
        if HAS_SET_IT.load(Ordering::Relaxed) {
            command.env_remove(NO_EXPLICIT_SYNC);
        }
        // An AppImage runs in one of its folders, and they can't go while a program is in there.
        if env::var_os("APPDIR").is_some() {
            command.current_dir("/");
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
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
