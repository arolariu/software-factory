use std::{
    env,
    ffi::OsStr,
    fmt::Write as _,
    io::{self, Read, Write},
    mem,
    path::Path,
    process::{ChildStdout, Command, ExitStatus, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use zeroize::Zeroizing;

use platform::{InstanceLock, OwnedChild, RuntimePaths};
use readiness::read_ready;

mod platform;
mod readiness;

const START_TIMEOUT: Duration = Duration::from_secs(15);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);

fn startup_error(stage: &'static str, error: io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("Desktop {stage} failed: {error}"))
}

pub struct Sidecar {
    child: OwnedChild,
    control: Option<std::process::ChildStdin>,
    lock: Option<InstanceLock>,
    token: Zeroizing<[u8; 32]>,
    port: u16,
    stopping: Arc<AtomicBool>,
}

impl Sidecar {
    /// Starts the bundled runtime. Both paths must come from the native app, never from a web request.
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
        let key = factory_desktop_vault_key::load_or_initialize(&data_dir)
            .map_err(|error| startup_error("vault key", error))?;
        let mut token = Zeroizing::new([0_u8; 32]);
        getrandom::fill(token.as_mut_slice())
            .map_err(|_| io::Error::other("Could not generate the desktop channel token."))?;

        let mut command = Command::new(runtime.node());
        command.env_clear();
        for (name, value) in env::vars_os() {
            if environment_is_allowed(&name) {
                command.env(name, value);
            }
        }
        command
            .arg(runtime.sidecar())
            .arg(&data_dir)
            .current_dir(runtime.stage())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(client_id) = github_client_id {
            command.arg(client_id);
        }

        let mut child = OwnedChild::spawn(&mut command)
            .map_err(|error| startup_error("sidecar launch", error))?;
        let control = child.take_stdin();
        let output = child.take_stdout();
        let stopping = Arc::new(AtomicBool::new(false));
        let mut started = Self {
            child,
            control,
            lock: Some(lock),
            token,
            port: 0,
            stopping,
        };
        let input = started
            .control
            .as_mut()
            .ok_or_else(|| io::Error::other("Desktop control pipe is unavailable."))?;
        let output =
            output.ok_or_else(|| io::Error::other("Desktop readiness pipe is unavailable."))?;

        let mut frame = Zeroizing::new([0_u8; 64]);
        frame[..32].copy_from_slice(started.token.as_slice());
        frame[32..].copy_from_slice(key.as_slice());
        input
            .write_all(frame.as_slice())
            .and_then(|_| input.flush())
            .map_err(|error| startup_error("startup frame", error))?;
        drop(frame);
        drop(key);

        let (port, remaining_output) = started
            .wait_for_readiness(output, START_TIMEOUT)
            .map_err(|error| startup_error("readiness", error))?;
        started.port = port;
        watch_sidecar_output(remaining_output, Arc::clone(&started.stopping), on_exit);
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

    fn wait_for_readiness(
        &mut self,
        mut output: ChildStdout,
        timeout: Duration,
    ) -> io::Result<(u16, ChildStdout)> {
        let (send, receive) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("factory-desktop-ready".into())
            .spawn(move || {
                let result = read_ready(&mut output);
                let _ = send.send((result, output));
            })?;
        match receive.recv_timeout(timeout) {
            Ok((Ok(port), output)) => Ok((port, output)),
            Ok((Err(error), _)) => {
                self.stopping.store(true, Ordering::Release);
                self.control.take();
                let _ = self.child.force_stop_tree();
                Err(error)
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.stopping.store(true, Ordering::Release);
                self.control.take();
                let _ = self.child.force_stop_tree();
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Desktop readiness was not received.",
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.stopping.store(true, Ordering::Release);
                self.control.take();
                let _ = self.child.force_stop_tree();
                Err(io::Error::other(
                    "Desktop readiness pipe closed unexpectedly.",
                ))
            }
        }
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
