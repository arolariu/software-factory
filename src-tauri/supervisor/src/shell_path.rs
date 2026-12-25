//! Where the owner's tools are on macOS. An app that starts from Finder or the Dock only gets the
//! system's folders. The others, such as the ones with npm and cargo, are set up in the files that the
//! owner's shell reads.

#[cfg(target_os = "macos")]
use std::{env, sync::OnceLock};
use std::{
    ffi::OsString,
    io::Read as _,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

use crate::platform::OwnedChild;

/// Stands before and after the answer, because the owner's files can print something too.
const MARK: &str = "factory-desktop-path";

/// The `PATH` that the owner's shell has. None if the app has more than the system's folders already,
/// or if the shell doesn't say.
#[cfg(target_os = "macos")]
pub(crate) fn of_the_owner() -> Option<OsString> {
    /// What macOS gives to an app that nobody started from a terminal.
    const BARE: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
    /// The owner's files can start programs of their own.
    const PATIENCE: Duration = Duration::from_secs(5);
    static PATH: OnceLock<Option<OsString>> = OnceLock::new();

    let find = || {
        if env::var_os("PATH").is_some_and(|path| path != BARE) {
            return None;
        }
        let shell = env::var_os("SHELL").unwrap_or_else(|| "/bin/zsh".into());
        let path = ask(Command::new(shell), PATIENCE);
        if path.is_none() {
            log::warn!("The owner's shell doesn't say where their tools are.");
        }
        path
    };
    PATH.get_or_init(find).clone()
}

/// Asks a shell that reads all of the owner's files, as one in a new terminal does.
fn ask(mut shell: Command, patience: Duration) -> Option<OsString> {
    let question = format!("printf {MARK}; /usr/bin/printenv PATH; printf {MARK}");
    shell
        .args(["-ilc", &question])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // It ends with this function, along with everything that the owner's files started.
    let mut shell = OwnedChild::spawn(shell).ok()?;
    let mut output = shell.take_stdout()?;
    let (answer, answers) = mpsc::channel();
    thread::spawn(move || {
        let (mut said, mut part) = (Vec::new(), [0; 4096]);
        // Not to the end of the output: a program in the background can keep it open.
        while let Ok(count @ 1..) = output.read(&mut part) {
            said.extend_from_slice(&part[..count]);
            if let Some(path) = answer_in(&said) {
                let _ = answer.send(path);
                return;
            }
        }
    });
    answers.recv_timeout(patience).ok()
}

fn answer_in(said: &[u8]) -> Option<OsString> {
    let (_, rest) = str::from_utf8(said).ok()?.split_once(MARK)?;
    let (path, _) = rest.split_once(MARK)?;
    Some(path.trim_end())
        .filter(|path| !path.is_empty())
        .map(OsString::from)
}

#[cfg(test)]
mod tests {
    use std::{fs, time::Instant};

    use super::*;

    /// Asks a shell whose owner has this in their files.
    fn ask_with(files: &str, patience: Duration) -> Option<String> {
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join(".bash_profile"), files).unwrap();
        let mut shell = Command::new("/bin/bash");
        shell.env("HOME", home.path());
        ask(shell, patience).map(|path| path.into_string().unwrap())
    }

    #[test]
    fn finds_the_folders_that_the_owner_added() {
        let began = Instant::now();
        let files =
            "echo Welcome back\nsleep 60 &\nexport PATH=\"/opt/tools of mine:/usr/bin:/bin\"\n";
        let path = ask_with(files, Duration::from_secs(30));
        assert_eq!(path.as_deref(), Some("/opt/tools of mine:/usr/bin:/bin"));
        assert!(began.elapsed() < Duration::from_secs(30));
    }

    #[test]
    fn a_shell_that_hangs_or_ends_early_does_not_hold_up_the_server() {
        let began = Instant::now();
        assert_eq!(ask_with("sleep 60\n", Duration::from_millis(300)), None);
        assert_eq!(ask_with("exit 1\n", Duration::from_secs(30)), None);
        assert_eq!(ask(Command::new("/no/such/shell"), Duration::ZERO), None);
        assert!(began.elapsed() < Duration::from_secs(20));
    }
}
