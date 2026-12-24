use std::{
    env,
    ffi::OsStr,
    fmt::{self, Write as _},
    io::{self, Read, Write},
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

use factory_desktop_vault_key::VaultKey;
use zeroize::Zeroizing;

use platform::{InstanceLock, OwnedChild, RuntimePaths};
use readiness::{read_key_request, read_ready};

mod platform;
mod readiness;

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
        Self::start_internal(stage, data_dir, github_client_id, None)
    }

    /// Starts the bundled runtime and invokes `on_exit` immediately if the sidecar terminates unexpectedly.
    pub fn start_with_exit_handler(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        Self::start_internal(stage, data_dir, github_client_id, Some(Box::new(on_exit)))
    }

    fn start_internal(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
        on_exit: Option<Box<dyn FnOnce() + Send>>,
    ) -> io::Result<Self> {
        let data_dir = std::fs::canonicalize(data_dir)
            .map_err(|error| startup_error("data directory", error))?;
        let lock = InstanceLock::acquire(&data_dir)
            .map_err(|error| startup_error("instance lock", error))?;
        let runtime =
            RuntimePaths::resolve(stage).map_err(|error| startup_error("runtime paths", error))?;
        let mut token = Zeroizing::new([0_u8; 32]);
        getrandom::fill(token.as_mut_slice())
            .map_err(|_| io::Error::other("Could not generate the desktop channel token."))?;

        let (child, input, output, port) = start_process(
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
        watch_sidecar_output(output, Arc::clone(&started.stopping), on_exit);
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

/// Starts the process and takes it through its start-up lines, until it has a port. `load_key` can have
/// the vault key checked first, and then the same process carries on.
fn start_process(
    command: impl Fn(bool) -> Command,
    token: &[u8],
    load_key: impl FnOnce(&mut dyn FnMut() -> io::Result<()>) -> io::Result<VaultKey>,
) -> io::Result<(OwnedChild, ChildStdin, ChildStdout, u16)> {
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
        Ok((child, input, output))
    };

    // Keep the same sidecar and its database lock through key publication.
    let mut checked = None;
    let key = load_key(&mut || {
        let (mut child, input, output) = launch(true)?;
        let asked = wait_for_frame(output, |pipe| read_key_request(pipe));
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

    let ready = wait_for_frame(output, |pipe| read_ready(pipe));
    let (port, output) =
        or_its_end(ready, &mut child).map_err(|error| startup_error("readiness", error))?;
    Ok((child, input, output, port))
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

fn wait_for_frame<T: Send + 'static>(
    mut output: ChildStdout,
    read: impl FnOnce(&mut ChildStdout) -> io::Result<T> + Send + 'static,
) -> io::Result<(T, ChildStdout)> {
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("factory-desktop-ready".into())
        .spawn(move || {
            let result = read(&mut output);
            let _ = send.send((result, output));
        })?;
    match receive.recv_timeout(START_TIMEOUT) {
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
    mut output: impl Read + Send + 'static,
    stopping: Arc<AtomicBool>,
    on_exit: Option<Box<dyn FnOnce() + Send>>,
) {
    let _ = thread::Builder::new()
        .name("factory-desktop-watch".into())
        .spawn(move || {
            let _ = io::copy(&mut output, &mut io::sink());
            if !stopping.load(Ordering::Acquire)
                && let Some(callback) = on_exit
            {
                callback();
            }
        });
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
