use std::{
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

#[doc(hidden)]
pub mod guardian;
mod platform;
mod readiness;
#[cfg(unix)]
mod unix_process;

const START_TIMEOUT: Duration = Duration::from_secs(15);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);

fn startup_error(stage: &'static str, error: io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("Desktop {stage} failed: {error}"))
}

#[cfg(target_os = "linux")]
fn install_subreaper() -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

pub struct Sidecar {
    child: OwnedChild,
    control: Option<std::process::ChildStdin>,
    lock: Option<InstanceLock>,
    token: Zeroizing<[u8; 32]>,
    port: u16,
    guardian_closed: Arc<AtomicBool>,
}

impl Sidecar {
    /// Starts the bundled runtime. Both paths must come from the native app, never from a web request.
    pub fn start(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
    ) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        install_subreaper().map_err(|error| startup_error("process ownership", error))?;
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
        let mut command = Command::new(runtime.guardian());
        command
            .arg(runtime.node())
            .arg(runtime.stage())
            .arg("--")
            .arg(runtime.sidecar())
            .arg(&data_dir)
            .current_dir(runtime.stage())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("NODE_TLS_REJECT_UNAUTHORIZED");
        if let Some(client_id) = github_client_id {
            command.arg(client_id);
        }
        #[cfg(target_os = "linux")]
        let mut child = OwnedChild::spawn_with_reaper(&mut command)
            .map_err(|error| startup_error("guardian launch", error))?;
        #[cfg(not(target_os = "linux"))]
        let mut child = OwnedChild::spawn(&mut command)
            .map_err(|error| startup_error("guardian launch", error))?;
        let control = child.take_stdin();
        let output = child.take_stdout();
        let mut started = Self {
            child,
            control,
            lock: Some(lock),
            token,
            port: 0,
            guardian_closed: Arc::new(AtomicBool::new(false)),
        };
        let input = started
            .control
            .as_mut()
            .ok_or_else(|| io::Error::other("Desktop control pipe is unavailable."))?;
        let mut output =
            output.ok_or_else(|| io::Error::other("Desktop readiness pipe is unavailable."))?;
        let mut frame = Zeroizing::new([0_u8; 64]);
        frame[..32].copy_from_slice(started.token.as_slice());
        frame[32..].copy_from_slice(key.as_slice());
        input
            .write_all(frame.as_slice())
            .map_err(|error| startup_error("startup frame", error))?;
        drop(frame);
        drop(key);
        started.port = started
            .wait_for_readiness(&mut output)
            .map_err(|error| startup_error("readiness", error))?;
        started.guardian_closed = watch_guardian_output(output);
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

    pub fn guardian_closed(&self) -> bool {
        self.guardian_closed.load(Ordering::Acquire)
    }

    pub fn stop(&mut self) -> io::Result<ExitStatus> {
        self.control.take();
        let status = self.child.stop_tree(STOP_TIMEOUT)?;
        if !status.success() {
            return Err(io::Error::other(
                "The desktop guardian did not complete child-tree cleanup.",
            ));
        }
        self.lock.take();
        Ok(status)
    }

    fn wait_for_readiness(&mut self, output: &mut ChildStdout) -> io::Result<u16> {
        thread::scope(|scope| {
            let (send, receive) = mpsc::sync_channel(1);
            let reader = scope.spawn(move || {
                let _ = send.send(read_ready(output));
            });
            match receive.recv_timeout(START_TIMEOUT) {
                Ok(result) => {
                    reader.join().map_err(|_| {
                        io::Error::other("Desktop readiness reader could not finish.")
                    })?;
                    result
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.control.take();
                    self.child.force_stop_tree()?;
                    reader.join().map_err(|_| {
                        io::Error::other("Desktop readiness reader could not finish.")
                    })?;
                    Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Desktop readiness was not received.",
                    ))
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    reader.join().map_err(|_| {
                        io::Error::other("Desktop readiness reader could not finish.")
                    })?;
                    Err(io::Error::other(
                        "Desktop readiness pipe closed unexpectedly.",
                    ))
                }
            }
        })
    }
}

fn watch_guardian_output(mut output: impl Read + Send + 'static) -> Arc<AtomicBool> {
    let closed = Arc::new(AtomicBool::new(false));
    let closed_in_thread = Arc::clone(&closed);
    thread::spawn(move || {
        let _ = io::copy(&mut output, &mut io::sink());
        closed_in_thread.store(true, Ordering::Release);
    });
    closed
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
