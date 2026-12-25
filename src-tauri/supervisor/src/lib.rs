use std::{
    env,
    ffi::{OsStr, OsString},
    fmt::{self, Write as _},
    fs,
    io::{self, BufRead, BufReader, Write},
    mem,
    path::Path,
    process::{ChildStdout, Command, ExitStatus, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use factory_desktop_protocol::PipeMessage;
use factory_desktop_vault_key::VaultKey;
use zeroize::Zeroizing;

pub use appimage::owners_variables;
pub use output::{LogLimit, describe};

use output::read_messages;
use platform::{InstanceLock, OwnedChild, RuntimePaths};
use readiness::{
    StartupLine, invalid_readiness_error, no_status_error, read_first_status, read_startup_line,
};

mod appimage;
mod output;
mod platform;
mod readiness;
#[cfg(unix)]
mod shell_path;

/// How long the server may stay silent while it starts. Usually it takes a second or two, but on a slow
/// computer that has just started, much longer.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);

/// The sidecar ended while it was starting.
#[derive(Debug)]
pub struct EndedBeforeReady {
    pub status: ExitStatus,
    /// What the sidecar said was wrong, if it said anything.
    pub reason: Option<String>,
}

impl EndedBeforeReady {
    pub fn in_error(error: &io::Error) -> Option<&Self> {
        error.get_ref()?.downcast_ref()
    }
}

impl fmt::Display for EndedBeforeReady {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.reason {
            Some(reason) => formatter.write_str(reason),
            None => write!(
                formatter,
                "The desktop sidecar ended before it was ready ({}).",
                self.status
            ),
        }
    }
}

impl std::error::Error for EndedBeforeReady {}

/// How long a start waits for the sidecar's next line.
#[derive(Clone, Copy)]
struct Patience<'a> {
    limit: Duration,
    /// Nobody needs the sidecar any more.
    is_cancelled: &'a dyn Fn() -> bool,
}

fn startup_error(stage: &'static str, error: io::Error) -> io::Error {
    // The sidecar's end is the problem then, and not the vault key or whatever else was next.
    if EndedBeforeReady::in_error(&error).is_some() {
        return error;
    }
    io::Error::new(error.kind(), format!("Desktop {stage} failed: {error}"))
}

pub struct Sidecar {
    child: OwnedChild,
    lock: Option<InstanceLock>,
    token: Zeroizing<[u8; 32]>,
    port: u16,
    stopping: Arc<AtomicBool>,
}

impl Sidecar {
    /// Starts the bundled runtime. Both paths must come from the native app, never from a web request.
    /// If the sidecar ends before it's ready, the error holds [`EndedBeforeReady`].
    pub fn start(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
    ) -> io::Result<Self> {
        Self::start_with_handlers(
            stage,
            data_dir,
            github_client_id,
            &|| false,
            || {},
            |_| {},
            || {},
        )
    }

    /// Starts the bundled runtime. `on_upgrade` is called if the sidecar has to bring the owner's data up
    /// to date first. That can take minutes, and this waits for it. Once `is_cancelled` says so, the
    /// sidecar ends as with [`stop`](Self::stop), and this fails. If that cut an upgrade off, the next
    /// start begins it again. `on_message` gets every message, from the sidecar's first status on.
    /// `on_exit` follows the last one if the sidecar ends without [`stop`](Self::stop).
    ///
    /// The last two run on the thread that reads the sidecar's output, so they may only hand on what
    /// they get. They must not wait for anything: not for the window or the owner, and not for a lock
    /// that the window's thread can hold for long. While they wait, nobody reads. Then the pipe fills
    /// up, and on Windows the whole sidecar stands still until there's room again.
    pub fn start_with_handlers(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
        is_cancelled: &dyn Fn() -> bool,
        on_upgrade: impl FnMut(),
        on_message: impl FnMut(PipeMessage) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        let data_dir =
            fs::canonicalize(data_dir).map_err(|error| startup_error("data directory", error))?;
        let lock = InstanceLock::acquire(&data_dir)
            .map_err(|error| startup_error("instance lock", error))?;
        let runtime =
            RuntimePaths::resolve(stage).map_err(|error| startup_error("runtime paths", error))?;
        let mut token = Zeroizing::new([0_u8; 32]);
        getrandom::fill(token.as_mut_slice())
            .map_err(|_| io::Error::other("Could not generate the desktop channel token."))?;

        let Ready {
            child,
            output,
            port,
            status,
        } = start_process(
            |preflight| sidecar_command(&runtime, &data_dir, github_client_id, preflight),
            token.as_slice(),
            |check| factory_desktop_vault_key::load_or_initialize(&data_dir, check),
            on_upgrade,
            Patience {
                limit: START_TIMEOUT,
                is_cancelled,
            },
        )?;
        let started = Self {
            child,
            lock: Some(lock),
            token,
            port,
            stopping: Arc::new(AtomicBool::new(false)),
        };
        let stopping = Arc::clone(&started.stopping);
        watch_sidecar_output(output, status, stopping, on_message, on_exit)?;
        Ok(started)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Only the native proxy may attach this token to sidecar requests.
    pub fn channel_token(&self) -> Zeroizing<String> {
        let mut token = Zeroizing::new(String::with_capacity(64));
        for byte in self.token.iter() {
            let _ = write!(token, "{byte:02x}");
        }
        token
    }

    pub fn stop(&mut self) -> io::Result<ExitStatus> {
        self.stopping.store(true, Ordering::Release);
        let status = self.child.stop_tree(STOP_TIMEOUT)?;
        self.lock.take();
        Ok(status)
    }
}

/// A process that's ready, with its first status.
struct Ready {
    child: OwnedChild,
    output: BufReader<ChildStdout>,
    port: u16,
    status: PipeMessage,
}

/// Starts the process and takes it through its start-up lines, until it has a port and has sent its
/// first status. `load_key` can have the vault key checked first, and then the same process carries on.
/// Unless it upgrades, the process may take up to the limit for each line.
fn start_process(
    command: impl Fn(bool) -> Command,
    token: &[u8],
    load_key: impl FnOnce(&mut dyn FnMut() -> io::Result<()>) -> io::Result<VaultKey>,
    mut on_upgrade: impl FnMut(),
    patience: Patience<'_>,
) -> io::Result<Ready> {
    let launch = |preflight: bool| -> io::Result<_> {
        let mut child = OwnedChild::spawn(command(preflight))
            .map_err(|error| startup_error("sidecar launch", error))?;
        let output = child
            .take_stdout()
            .ok_or_else(|| io::Error::other("Desktop readiness pipe is unavailable."))?;
        tell(&mut child, token)?;
        // Every line goes through this one. A second reader would miss what this one has read ahead.
        Ok((child, BufReader::new(output)))
    };
    let mut next_line = |output| {
        let (line, output) = wait_for_frame(output, patience, |pipe| read_startup_line(pipe))?;
        if line != StartupLine::Upgrading {
            return Ok((line, output));
        }
        on_upgrade();
        // This takes as long as it takes. Cut off, it would begin again with the next start, and never
        // get any further.
        let patience = Patience {
            limit: Duration::MAX,
            ..patience
        };
        wait_for_frame(output, patience, |pipe| read_startup_line(pipe))
    };

    // Keep the same sidecar and its database lock through key publication.
    let mut checked = None;
    let key = load_key(&mut || {
        let (mut child, output) = launch(true)?;
        let asked = next_line(output).and_then(|(line, output)| match line {
            StartupLine::Key => Ok(output),
            _ => Err(invalid_readiness_error()),
        });
        let output = or_its_end(asked, &mut child)?;
        checked = Some((child, output));
        Ok(())
    })
    .map_err(|error| startup_error("vault key", error))?;
    let (mut child, output) = match checked {
        Some(process) => process,
        None => launch(false)?,
    };
    tell(&mut child, key.as_slice())?;
    drop(key);

    let ready = next_line(output).and_then(|(line, output)| match line {
        StartupLine::Ready(port) => Ok((port, wait_for_status(output, patience)?)),
        _ => Err(invalid_readiness_error()),
    });
    let (port, (status, output)) =
        or_its_end(ready, &mut child).map_err(|error| startup_error("readiness", error))?;
    Ok(Ready {
        child,
        output,
        port,
        status,
    })
}

/// Sends the sidecar a part of its startup frame.
fn tell(child: &mut OwnedChild, part: &[u8]) -> io::Result<()> {
    let input = child
        .stdin()
        .ok_or_else(|| io::Error::other("Desktop control pipe is unavailable."))?;
    let written = input.write_all(part).and_then(|()| input.flush());
    or_its_end(written, child).map_err(|error| startup_error("startup frame", error))
}

/// A step also fails because the sidecar has ended, or is about to. Then this says how it ended, and
/// why, if the sidecar said so.
fn or_its_end<T>(step: io::Result<T>, child: &mut OwnedChild) -> io::Result<T> {
    step.map_err(|error| {
        let reason = match error.kind() {
            io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof => None,
            // It said what's wrong. It still writes its own record of that, and then it ends.
            io::ErrorKind::Other => Some(error.to_string()),
            // Killed at once, it could leave something half done.
            io::ErrorKind::Interrupted => {
                let _ = child.stop_tree(STOP_TIMEOUT);
                return error;
            }
            _ => return error,
        };
        child.stop_tree(STOP_TIMEOUT).map_or(error, |status| {
            io::Error::other(EndedBeforeReady { status, reason })
        })
    })
}

fn sidecar_command(
    runtime: &RuntimePaths,
    data_dir: &Path,
    client_id: Option<&str>,
    preflight: bool,
) -> Command {
    // Windows names a full path with `\\?\`, but Git makes no clone in such a folder, and `cmd` can't
    // work there. The runs get these paths from the server.
    let plain = dunce::simplified;
    let mut command = Command::new(plain(runtime.node()));
    command.env_clear().envs(allowed_environment());
    #[cfg(unix)]
    if let Some(path) = shell_path::of_the_owner() {
        command.env("PATH", path);
    }
    command.arg(plain(runtime.sidecar()));
    if preflight {
        command.arg("--vault-key-preflight");
    }
    command
        .arg(plain(data_dir))
        .args(client_id)
        .current_dir(plain(runtime.stage()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

/// Waits for the status that follows `ready` at once. A server that stays silent instead isn't the one
/// that comes with this app.
fn wait_for_status<R: BufRead + Send + 'static>(
    output: R,
    patience: Patience<'_>,
) -> io::Result<(PipeMessage, R)> {
    wait_for_frame(output, patience, |pipe| read_first_status(pipe)).map_err(|error| {
        match error.kind() {
            io::ErrorKind::TimedOut => no_status_error("no whole line came"),
            _ => error,
        }
    })
}

fn wait_for_frame<R: Send + 'static, T: Send + 'static>(
    mut output: R,
    patience: Patience<'_>,
    read: impl FnOnce(&mut R) -> io::Result<T> + Send + 'static,
) -> io::Result<(T, R)> {
    /// How often this looks whether anybody still needs the sidecar.
    const LOOK: Duration = Duration::from_millis(100);
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("factory-desktop-ready".into())
        .spawn(move || {
            let result = read(&mut output);
            let _ = send.send((result, output));
        })?;
    let began = Instant::now();
    loop {
        let left = patience.limit.saturating_sub(began.elapsed());
        match receive.recv_timeout(left.min(LOOK)) {
            Ok((frame, output)) => return Ok((frame?, output)),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(io::Error::other(
                    "Desktop readiness pipe closed unexpectedly.",
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) if (patience.is_cancelled)() => {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "Nobody needs the desktop sidecar any more.",
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) if left <= LOOK => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Desktop readiness was not received.",
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

fn watch_sidecar_output(
    output: impl BufRead + Send + 'static,
    first_status: PipeMessage,
    stopping: Arc<AtomicBool>,
    mut on_message: impl FnMut(PipeMessage) + Send + 'static,
    on_exit: impl FnOnce() + Send + 'static,
) -> io::Result<()> {
    thread::Builder::new()
        .name("factory-desktop-watch".into())
        .spawn(move || {
            on_message(first_status);
            read_messages(output, on_message);
            if !stopping.load(Ordering::Acquire) {
                on_exit();
            }
        })?;
    Ok(())
}

/// What the server may know of the owner's environment.
fn allowed_environment() -> impl Iterator<Item = (OsString, OsString)> {
    owners_variables(env::vars_os())
        .into_iter()
        .filter(|(name, _)| environment_is_allowed(name))
}

pub(crate) fn environment_is_allowed(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_uppercase();
    matches!(
        name.as_str(),
        "PATH"
            | "PATHEXT"
            | "SYSTEMROOT"
            | "COMSPEC"
            | "WINDIR"
            | "TEMP"
            | "TMP"
            | "TMPDIR"
            | "HOME"
            | "USERPROFILE"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "PROGRAMDATA"
            | "PROGRAMFILES"
            | "PROGRAMFILES(X86)"
            | "COMMONPROGRAMFILES"
            | "SYSTEMDRIVE"
            | "OS"
            | "XDG_CACHE_HOME"
            | "XDG_CONFIG_HOME"
            | "XDG_DATA_HOME"
            | "XDG_RUNTIME_DIR"
            | "XDG_STATE_HOME"
            | "DBUS_SESSION_BUS_ADDRESS"
            | "GNOME_KEYRING_CONTROL"
            | "SSH_AUTH_SOCK"
            | "DISPLAY"
            | "WAYLAND_DISPLAY"
            | "XAUTHORITY"
            | "LANG"
            | "LC_ALL"
            | "LC_CTYPE"
            | "TZ"
            | "HTTP_PROXY"
            | "HTTPS_PROXY"
            | "ALL_PROXY"
            | "NO_PROXY"
            | "SSL_CERT_FILE"
            | "SSL_CERT_DIR"
            | "NODE_EXTRA_CA_CERTS"
            | "NODE_USE_ENV_PROXY"
            | "NODE_USE_SYSTEM_CA"
            | "NODE_ENV"
            | "OTEL_SDK_DISABLED"
            | "OTEL_SERVICE_NAME"
            | "OTEL_RESOURCE_ATTRIBUTES"
            | "OTEL_TRACES_SAMPLER"
            | "OTEL_TRACES_SAMPLER_ARG"
            | "OTEL_TRACES_EXPORTER"
            | "OTEL_METRICS_EXPORTER"
            | "OTEL_METRIC_EXPORT_INTERVAL"
            | "OTEL_LOGS_EXPORTER"
            | "OTEL_EXPORTER_OTLP_ENDPOINT"
            | "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"
            | "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"
            | "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"
            | "OTEL_EXPORTER_OTLP_PROTOCOL"
            | "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"
            | "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL"
            | "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"
            | "OTEL_EXPORTER_OTLP_HEADERS"
            | "OTEL_EXPORTER_OTLP_TRACES_HEADERS"
            | "OTEL_EXPORTER_OTLP_METRICS_HEADERS"
            | "OTEL_EXPORTER_OTLP_LOGS_HEADERS"
            | "OTEL_EXPORTER_OTLP_TIMEOUT"
            | "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT"
            | "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT"
            | "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT"
            | "OTEL_EXPORTER_OTLP_COMPRESSION"
            | "OTEL_EXPORTER_OTLP_TRACES_COMPRESSION"
            | "OTEL_EXPORTER_OTLP_METRICS_COMPRESSION"
            | "OTEL_EXPORTER_OTLP_LOGS_COMPRESSION"
            | "OTEL_EXPORTER_OTLP_INSECURE"
            | "OTEL_EXPORTER_OTLP_TRACES_INSECURE"
            | "OTEL_EXPORTER_OTLP_METRICS_INSECURE"
            | "OTEL_EXPORTER_OTLP_LOGS_INSECURE"
            | "OTEL_EXPORTER_OTLP_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_METRICS_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_LOGS_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_METRICS_CLIENT_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_LOGS_CLIENT_CERTIFICATE"
            | "OTEL_EXPORTER_OTLP_CLIENT_KEY"
            | "OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY"
            | "OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY"
            | "OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY"
            | "FACTORY_REPOSITORY_AUTO_SYNC"
            | "FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS"
    )
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        if self.stop().is_err()
            && let Some(lock) = self.lock.take()
        {
            mem::forget(lock);
        }
    }
}

#[cfg(test)]
mod tests;
