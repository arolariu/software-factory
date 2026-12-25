//! Where the owner's tools are on macOS and Linux. An app that starts from the desktop gets the system's
//! folders, and on Linux those from the owner's `.profile`. The others, such as the ones with npm and
//! cargo, are often set up in files that only a shell in a terminal reads.

use std::{
    env,
    ffi::OsString,
    io::Read as _,
    process::{Command, Stdio},
    sync::{OnceLock, mpsc},
    thread,
    time::Duration,
};

use crate::{owners_variables, platform::OwnedChild};

/// Stands before and after the answer, because the owner's files can print something too.
const MARK: &str = "factory-desktop-path";

/// The `PATH` that the owner's shell has. None if the app started from a terminal and has it already, or
/// if the shell doesn't say.
pub(crate) fn of_the_owner() -> Option<OsString> {
    /// The owner's files can start programs of their own, and everything is slow right after sign-in.
    const PATIENCE: Duration = Duration::from_secs(10);
    static PATH: OnceLock<OsString> = OnceLock::new();

    if is_from_a_terminal() {
        return None;
    }
    let path = once_known(&PATH, || ask(owners_shell(env::vars_os()), PATIENCE));
    if path.is_none() {
        log::warn!("The owner's shell doesn't say where their tools are.");
    }
    path
}

#[cfg(target_os = "macos")]
fn is_from_a_terminal() -> bool {
    /// What macOS gives to an app that nobody started from a terminal.
    const BARE: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

    env::var_os("PATH").is_some_and(|path| path != BARE)
}

#[cfg(target_os = "linux")]
fn is_from_a_terminal() -> bool {
    use std::io::{IsTerminal as _, stderr};

    stderr().is_terminal()
}

/// The shell as the owner's terminal would start it. Their files can build on what their session has
/// set, such as `$GOPATH/bin`, and some tools look into the folder where the shell starts.
fn owners_shell(of_the_app: impl Iterator<Item = (OsString, OsString)>) -> Command {
    const USUAL: &str = if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    };

    let variables = owners_variables(of_the_app);
    let find = |wanted: &str| {
        let found = variables.iter().find(|(name, _)| name == wanted);
        found.map(|(_, value)| value.clone())
    };
    let mut shell = Command::new(find("SHELL").unwrap_or_else(|| USUAL.into()));
    // An AppImage's own folder can't go while something is in there.
    shell.current_dir(find("HOME").unwrap_or_else(|| "/".into()));
    shell.env_clear().envs(variables);
    shell
}

/// Remembers the answer. If there's none, the server's next start asks again.
fn once_known(
    known: &OnceLock<OsString>,
    find: impl FnOnce() -> Option<OsString>,
) -> Option<OsString> {
    if known.get().is_none()
        && let Some(path) = find()
    {
        let _ = known.set(path);
    }
    known.get().cloned()
}

/// Asks a shell that reads the same files as one in a new terminal. On macOS that's a login shell. On
/// Linux it isn't, and the owner's session has read the files for one already.
fn ask(mut shell: Command, patience: Duration) -> Option<OsString> {
    // Every shell runs a single command like this alike.
    let question = format!(r#"/bin/sh -c 'printf "{MARK}%s{MARK}" "$PATH"'"#);
    // The C shell takes `-l` only by itself. Without it, that one skips just `.login`.
    let is_c_shell = shell.get_program().to_string_lossy().ends_with("csh");
    let is_login_shell = cfg!(target_os = "macos") && !is_c_shell;
    shell
        .args([if is_login_shell { "-ilc" } else { "-ic" }, &question])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // It ends with this function, along with its process group. What the owner's files start usually
    // belongs to that.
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

/// Finds the folders between two marks. A shell that shows its commands prints the question too, and
/// that has the same marks.
fn answer_in(said: &[u8]) -> Option<OsString> {
    let said = String::from_utf8_lossy(said);
    // What follows the last one may still be on its way.
    let (said, _) = said.rsplit_once(MARK)?;
    let is_path = |part: &&str| {
        !part.contains(char::is_control) && part.split(':').any(|folder| folder.starts_with('/'))
    };
    said.split(MARK).skip(1).find(is_path).map(OsString::from)
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, time::Instant};

    use super::*;

    /// Where a shell in a new terminal looks.
    const BASH_FILE: &str = if cfg!(target_os = "macos") {
        ".bash_profile"
    } else {
        ".bashrc"
    };

    /// Asks this shell, whose owner has this in one of their files.
    fn ask_one(shell: &str, file: &str, content: &str, patience: Duration) -> Option<String> {
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join(file), content).unwrap();
        let mut shell = Command::new(shell);
        shell.env("HOME", home.path());
        ask(shell, patience).map(|path| path.into_string().unwrap())
    }

    fn ask_with(files: &str, patience: Duration) -> Option<String> {
        ask_one("/bin/bash", BASH_FILE, files, patience)
    }

    #[test]
    fn the_shell_starts_like_one_of_the_owner() {
        const APP: &str = "/tmp/.mount_SoftwaX";
        let home = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(home.path()).unwrap();
        let files = r#"export PATH="$PWD/here:$GOPATH/bin:${LD_LIBRARY_PATH:+/of-the-app:}$PATH""#;
        fs::write(home.join(BASH_FILE), files).unwrap();
        let variables = [
            ("SHELL", "/bin/bash"),
            ("HOME", home.to_str().unwrap()),
            ("GOPATH", "/opt/go"),
            ("PATH", &format!("{APP}/usr/bin:/usr/bin:/bin")),
            ("LD_LIBRARY_PATH", &format!("{APP}/usr/lib")),
            ("APPDIR", APP),
        ]
        .map(|(name, value)| (name.into(), value.into()));

        let shell = owners_shell(variables.into_iter());
        let path = ask(shell, Duration::from_secs(30)).unwrap();

        let path = path.to_str().unwrap();
        let first = format!("{}/here:/opt/go/bin:/", home.display());
        assert!(path.starts_with(&first), "{path}");
        assert!(
            !path.contains(APP) && !path.contains("of-the-app"),
            "{path}"
        );
    }

    #[test]
    fn finds_the_folders_that_the_owner_added() {
        const FOLDERS: &str = "/opt/tools of mine:/usr/bin:/bin";
        let began = Instant::now();
        let export = format!("echo Welcome back\nsleep 60 &\nexport PATH=\"{FOLDERS}\"\n");
        let setenv = format!("echo Welcome back\nsleep 60 &\nsetenv PATH \"{FOLDERS}\"\n");
        // macOS has all three. Elsewhere there may only be the first.
        for (shell, file, content) in [
            ("/bin/bash", BASH_FILE, &export),
            ("/bin/zsh", ".zshrc", &export),
            ("/bin/tcsh", ".cshrc", &setenv),
        ] {
            if Path::new(shell).exists() {
                let path = ask_one(shell, file, content, Duration::from_secs(30));
                assert_eq!(path.as_deref(), Some(FOLDERS), "{shell}");
            }
        }
        assert!(began.elapsed() < Duration::from_secs(30));
    }

    /// Some owners show the running command in the terminal's title. That prints the question too.
    #[test]
    fn a_shell_that_shows_its_commands_can_answer() {
        let trap = r#"trap 'printf "\e]0;%s\a" "$BASH_COMMAND"' DEBUG"#;
        let files = format!("export PATH=/opt/tools:/usr/bin:/bin\n{trap}\n");
        let path = ask_with(&files, Duration::from_secs(30));
        assert_eq!(path.as_deref(), Some("/opt/tools:/usr/bin:/bin"));
    }

    #[test]
    fn takes_only_folders_for_an_answer() {
        let answer = |said: &str| {
            let said = said.replace('|', MARK);
            answer_in(said.as_bytes()).map(|path| path.into_string().unwrap())
        };
        for (said, expected) in [
            ("|/usr/bin|", Some("/usr/bin")),
            ("|bin:/usr/bin|", Some("bin:/usr/bin")),
            ("\u{7}|%s|\u{7}|/usr/bin|", Some("/usr/bin")),
            // The rest is on its way.
            ("|/usr/bin", None),
            ("|/usr/bin\u{7}|", None),
            ("||", None),
        ] {
            assert_eq!(answer(said).as_deref(), expected, "{said:?}");
        }
    }

    /// A shell can be slow right after sign-in.
    #[test]
    fn only_an_answer_is_remembered() {
        let known = OnceLock::new();
        let folders = || Some(OsString::from("/usr/bin"));
        assert_eq!(once_known(&known, || None), None);
        assert_eq!(once_known(&known, folders), folders());
        assert_eq!(once_known(&known, || panic!("it asks again")), folders());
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
