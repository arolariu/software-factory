use std::{
    fmt::Write as _,
    fs, io,
    path::Path,
    sync::{Arc, Mutex},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use url::Url;

use crate::{native::Native, proxy::NativeProxy, storage::DesktopStorage};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DesktopOrigin(Url);

impl DesktopOrigin {
    pub fn loopback(port: u16) -> io::Result<Self> {
        if port == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The desktop sidecar must report a non-zero port.",
            ));
        }
        Self::from_url(
            format!("http://127.0.0.1:{port}/")
                .parse()
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?,
        )
    }

    pub fn from_url(value: Url) -> io::Result<Self> {
        if value.scheme() != "http"
            || value.host_str() != Some("127.0.0.1")
            || value.port() == Some(0)
            || value.port().is_none()
            || !value.username().is_empty()
            || value.password().is_some()
            || value.query().is_some()
            || value.fragment().is_some()
            || value.path() != "/"
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Desktop origin must be http://127.0.0.1:<port>/ with no credentials or URL state.",
            ));
        }
        Ok(Self(value))
    }

    pub fn allows_navigation(&self, target: &Url) -> bool {
        target.scheme() == self.0.scheme()
            && target.host_str() == self.0.host_str()
            && target.port_or_known_default() == self.0.port_or_known_default()
            && target.username().is_empty()
            && target.password().is_none()
    }

    pub fn as_url(&self) -> &Url {
        &self.0
    }
}

pub struct WindowBinding {
    pub origin: DesktopOrigin,
    pub proof: cookie::Cookie<'static>,
    pub init_script: String,
}

struct DesktopSession {
    sidecar: factory_desktop_supervisor::Sidecar,
    proxy: NativeProxy,
}

enum LifecycleState {
    Idle,
    Starting,
    Running(Box<DesktopSession>),
    Stopped,
}

pub struct DesktopAdapter {
    state: Mutex<LifecycleState>,
}

impl Default for DesktopAdapter {
    fn default() -> Self {
        Self {
            state: Mutex::new(LifecycleState::Idle),
        }
    }
}

impl DesktopAdapter {
    pub fn start(
        &self,
        stage_dir: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
        native: Arc<dyn Native>,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> io::Result<WindowBinding> {
        {
            let mut state = self
                .state
                .lock()
                .map_err(|_| io::Error::other("Desktop lifecycle state is unavailable."))?;
            match *state {
                LifecycleState::Idle => *state = LifecycleState::Starting,
                LifecycleState::Stopped => {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "Desktop startup was cancelled.",
                    ));
                }
                LifecycleState::Starting | LifecycleState::Running(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        "Software Factory is already running.",
                    ));
                }
            }
        }

        let result = (|| -> io::Result<(DesktopSession, WindowBinding)> {
            create_data_directory(data_dir)?;
            let storage = Arc::new(DesktopStorage::open(data_dir)?);
            let sidecar = factory_desktop_supervisor::Sidecar::start_with_exit_handler(
                stage_dir,
                data_dir,
                github_client_id,
                on_exit,
            )?;
            let proxy = tauri::async_runtime::block_on(NativeProxy::start(
                sidecar.port(),
                sidecar.channel_token(),
                Some(Arc::clone(&storage)),
                native,
            ))?;
            let origin = DesktopOrigin::loopback(proxy.port())?;
            let proof = proxy.proof_cookie();
            let launch_nonce = random_nonce()?;
            let init_script = storage.init_script(
                origin.as_url().as_str().trim_end_matches('/'),
                &launch_nonce,
            )?;
            Ok((
                DesktopSession { sidecar, proxy },
                WindowBinding {
                    origin,
                    proof,
                    init_script,
                },
            ))
        })();

        match result {
            Ok((mut session, binding)) => {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| io::Error::other("Desktop lifecycle state is unavailable."))?;
                if matches!(*state, LifecycleState::Stopped) {
                    drop(state);
                    tauri::async_runtime::block_on(session.proxy.stop());
                    let _ = session.sidecar.stop();
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "Desktop startup was cancelled.",
                    ));
                }
                *state = LifecycleState::Running(Box::new(session));
                Ok(binding)
            }
            Err(error) => {
                if let Ok(mut state) = self.state.lock()
                    && matches!(*state, LifecycleState::Starting)
                {
                    *state = LifecycleState::Idle;
                }
                Err(error)
            }
        }
    }

    pub fn stop(&self) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        let previous = std::mem::replace(&mut *state, LifecycleState::Stopped);
        drop(state);
        if let LifecycleState::Running(mut session) = previous {
            tauri::async_runtime::block_on(session.proxy.stop());
            let _ = session.sidecar.stop();
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|state| matches!(*state, LifecycleState::Stopped))
    }
}

fn random_nonce() -> io::Result<String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|_| io::Error::other("Could not generate the desktop launch nonce."))?;
    let mut nonce = String::with_capacity(32);
    for byte in bytes {
        let _ = write!(nonce, "{byte:02x}");
    }
    Ok(nonce)
}

pub(crate) fn create_data_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

impl Drop for DesktopAdapter {
    fn drop(&mut self) {
        self.stop();
    }
}
