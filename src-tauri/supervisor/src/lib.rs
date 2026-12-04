use std::{
    fmt::Write as _,
    io::{self, Write},
    path::Path,
    process::{Command, ExitStatus, Stdio},
    sync::mpsc,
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

pub struct Sidecar {
    child: OwnedChild,
    control: Option<std::process::ChildStdin>,
    _lock: InstanceLock,
    token: Zeroizing<[u8; 32]>,
    port: u16,
}

impl Sidecar {
    /// Starts the bundled runtime. Both paths must come from the native app, never from a web request.
    pub fn start(
        stage: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
    ) -> io::Result<Self> {
        let data_dir = std::fs::canonicalize(data_dir)?;
        let lock = InstanceLock::acquire(&data_dir)?;
        let runtime = RuntimePaths::resolve(stage)?;
        let mut command = Command::new(runtime.node());
        command
            .arg(runtime.sidecar())
            .arg(&data_dir)
            .current_dir(runtime.stage())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
            .env_remove("FACTORY_DESKTOP_SMOKE_READY_FILE");
        if let Some(client_id) = github_client_id {
            command.arg(client_id);
        }
        let (mut child, (key, token)) = OwnedChild::spawn(&mut command, Some(lock.file()), || {
            let key = factory_desktop_vault_key::load_or_initialize(&data_dir)?;
            let mut token = Zeroizing::new([0_u8; 32]);
            getrandom::fill(token.as_mut_slice())
                .map_err(|_| io::Error::other("Could not generate the desktop channel token."))?;
            Ok::<_, io::Error>((key, token))
        })?;
        let control = child.take_stdin();
        let output = child.take_stdout();
        let mut started = Self {
            child,
            control,
            _lock: lock,
            token,
            port: 0,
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
        input.write_all(frame.as_slice())?;
        drop(frame);
        drop(key);
        let (send, receive) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("factory-desktop-ready".into())
            .spawn(move || {
                let _ = send.send(read_ready(output));
            })?;
        started.port = receive.recv_timeout(START_TIMEOUT).map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "Desktop readiness was not received.",
            )
        })??;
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
        self.control.take();
        self.child.stop_tree(STOP_TIMEOUT)
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests;
