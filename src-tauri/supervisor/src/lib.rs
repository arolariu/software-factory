use std::{
    env,
    ffi::OsStr,
    fmt::{self, Write as _},
    io::{self, BufRead, BufReader, Write},
    mem,
    path::Path,
    process::{ChildStdin, ChildStdout, Command, ExitStatus, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use factory_desktop_protocol::PipeMessage;
use factory_desktop_vault_key::VaultKey;
use zeroize::Zeroizing;

pub use output::{LogLimit, describe};

use output::read_messages;
use platform::{InstanceLock, OwnedChild, RuntimePaths};
use readiness::{no_status_error, read_first_status, read_key_request, read_ready};

mod output;
mod platform;
mod readiness;
// Linux builds it only in its tests, so that a mistake shows before anyone gets to a Mac.
#[cfg(any(target_os = "macos", all(test, unix)))]
mod shell_path;

const START_TIMEOUT: Duration = Duration::from_secs(15);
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

fn startup_error(stage: &'static str, error: io::Error) -> io::Error {
    // The sidecar's end is the problem then, and not the vault key or whatever else was next.
    if EndedBeforeReady::in_error(&error).is_some() {
        return error;
    }
    io::Error::new(error.kind(), format!("Desktop {stage} failed: {error}"))
}

pub struct Sidecar {
    child: OwnedChild,
    control: Option<ChildStdin>,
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
        Self::start_with_handlers(stage, data_dir, github_client_id, |_| {}, || {})
    }

    /// Starts the bundled runtime. `on_message` gets every message, from the sidecar's first status on.
    /// `on_exit` follows the last one if the sidecar ends without [`stop`](Self::stop).
    ///
    /// Both run on the thread that reads the sidecar's output, so they may only hand on what they get.
    /// They must not wait for anything: not for the window or the owner, and not for a lock that the
    /// window's thread can hold for long. While they wait, nobody reads. Then the pipe fills up, and on
    /// Windows the whole sidecar stands still until there's room again.
    pub fn start_with_handlers(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
        on_message: impl FnMut(PipeMessage) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        let data_dir = platform::real_folder(data_dir)
            .map_err(|error| startup_error("data directory", error))?;
        let lock = InstanceLock::acquire(&data_dir)
            .map_err(|error| startup_error("instance lock", error))?;
        let runtime =
            RuntimePaths::resolve(stage).map_err(|error| startup_error("runtime paths", error))?;
        let mut token = Zeroizing::new([0_u8; 32]);
        getrandom::fill(token.as_mut_slice())
            .map_err(|_| io::Error::other("Could not generate the desktop channel token."))?;

        let Ready {
            child,
            input,
            output,
            port,
            status,
        } = start_process(
            |preflight| sidecar_command(&runtime, &data_dir, github_client_id, preflight),
            token.as_slice(),
            |check| factory_desktop_vault_key::load_or_initialize(&data_dir, check),
        )?;
        let started = Self {
            child,
            control: Some(input),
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
        self.control.take();
        let status = self.child.stop_tree(STOP_TIMEOUT)?;
        self.lock.take();
        Ok(status)
    }
}

/// A process that's ready, with its first status.
struct Ready {
    child: OwnedChild,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    port: u16,
    status: PipeMessage,
}

/// Starts the process and takes it through its start-up lines, until it has a port and has sent its
/// first status. `load_key` can have the vault key checked first, and then the same process carries on.
fn start_process(
    command: impl Fn(bool) -> Command,
    token: &[u8],
    load_key: impl FnOnce(&mut dyn FnMut() -> io::Result<()>) -> io::Result<VaultKey>,
) -> io::Result<Ready> {
    let launch = |preflight: bool| -> io::Result<_> {
        let mut child = OwnedChild::spawn(command(preflight))
            .map_err(|error| startup_error("sidecar launch", error))?;
        let mut input = child
            .take_stdin()
            .ok_or_else(|| io::Error::other("Desktop control pipe is unavailable."))?;
        let output = child
            .take_stdout()
            .ok_or_else(|| io::Error::other("Desktop readiness pipe is unavailable."))?;
        or_its_end(input.write_all(token), &mut child)
            .map_err(|error| startup_error("startup frame", error))?;
        // Every line goes through this one. A second reader would miss what this one has read ahead.
        Ok((child, input, BufReader::new(output)))
    };

    // Keep the same sidecar and its database lock through key publication.
    let mut checked = None;
    let key = load_key(&mut || {
        let (mut child, input, output) = launch(true)?;
        let asked = wait_for_frame(output, START_TIMEOUT, |pipe| read_key_request(pipe));
        let ((), output) = or_its_end(asked, &mut child)?;
        checked = Some((child, input, output));
        Ok(())
    })
    .map_err(|error| startup_error("vault key", error))?;
    let (mut child, mut input, output) = match checked {
        Some(process) => process,
        None => launch(false)?,
    };
    let written = input.write_all(key.as_slice()).and_then(|()| input.flush());
    or_its_end(written, &mut child).map_err(|error| startup_error("startup frame", error))?;
    drop(key);

    let ready = wait_for_frame(output, START_TIMEOUT, |pipe| read_ready(pipe))
        .and_then(|(port, output)| Ok((port, wait_for_status(output, START_TIMEOUT)?)));
    let (port, (status, output)) =
        or_its_end(ready, &mut child).map_err(|error| startup_error("readiness", error))?;
    Ok(Ready {
        child,
        input,
        output,
        port,
        status,
    })
}

/// A step also fails because the sidecar has ended, or is about to. Then this says how it ended, and
/// why, if the sidecar said so.
fn or_its_end<T>(step: io::Result<T>, child: &mut OwnedChild) -> io::Result<T> {
    step.map_err(|error| {
        let reason = match error.kind() {
            io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof => None,
            // It said what's wrong. It still writes its own record of that, and then it ends.
            io::ErrorKind::Other => Some(error.to_string()),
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
    let mut command = Command::new(runtime.node());
    command.env_clear();
    for (name, value) in env::vars_os() {
        if environment_is_allowed(&name) {
            command.env(name, value);
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(path) = shell_path::of_the_owner() {
        command.env("PATH", path);
    }
    command.arg(runtime.sidecar());
    if preflight {
        command.arg("--vault-key-preflight");
    }
    command
        .arg(data_dir)
        .args(client_id)
        .current_dir(runtime.stage())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

/// Waits for the status that follows `ready` at once. A server that stays silent instead isn't the one
/// that comes with this app.
fn wait_for_status<R: BufRead + Send + 'static>(
    output: R,
    limit: Duration,
) -> io::Result<(PipeMessage, R)> {
    wait_for_frame(output, limit, |pipe| read_first_status(pipe)).map_err(|error| {
        match error.kind() {
            io::ErrorKind::TimedOut => no_status_error("no whole line came"),
            _ => error,
        }
    })
}

fn wait_for_frame<R: Send + 'static, T: Send + 'static>(
    mut output: R,
    limit: Duration,
    read: impl FnOnce(&mut R) -> io::Result<T> + Send + 'static,
) -> io::Result<(T, R)> {
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("factory-desktop-ready".into())
        .spawn(move || {
            let result = read(&mut output);
            let _ = send.send((result, output));
        })?;
    match receive.recv_timeout(limit) {
        Ok((frame, output)) => Ok((frame?, output)),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Desktop readiness was not received.",
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(io::Error::other(
            "Desktop readiness pipe closed unexpectedly.",
        )),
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
