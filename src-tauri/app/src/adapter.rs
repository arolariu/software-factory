use std::io;

use url::Url;

#[cfg(windows)]
use std::{fs, path::Path, sync::Mutex};

#[cfg(windows)]
use crate::proxy::NativeProxy;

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

pub fn should_open_externally(target: &Url) -> bool {
    target.scheme() == "https"
        && target.host_str().is_some()
        && target.host_str() != Some("127.0.0.1")
        && target.host_str() != Some("localhost")
        && !target
            .host_str()
            .is_some_and(|host| host == "[::1]" || host == "::1")
        && target.username().is_empty()
        && target.password().is_none()
}

#[cfg(windows)]
pub struct WindowBinding {
    pub origin: DesktopOrigin,
    pub proof: cookie::Cookie<'static>,
}

#[cfg(windows)]
struct DesktopSession {
    sidecar: factory_desktop_supervisor::Sidecar,
    proxy: NativeProxy,
}

#[cfg(windows)]
pub struct DesktopAdapter {
    session: Mutex<Option<DesktopSession>>,
}

#[cfg(windows)]
impl Default for DesktopAdapter {
    fn default() -> Self {
        Self {
            session: Mutex::new(None),
        }
    }
}

#[cfg(windows)]
impl DesktopAdapter {
    pub fn start(
        &self,
        stage_dir: &Path,
        data_dir: &Path,
        github_client_id: Option<&str>,
    ) -> io::Result<WindowBinding> {
        fs::create_dir_all(data_dir)?;
        let mut slot = self
            .session
            .lock()
            .map_err(|_| io::Error::other("Desktop lifecycle state is unavailable."))?;
        if slot.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "Software Factory is already running.",
            ));
        }
        let sidecar =
            factory_desktop_supervisor::Sidecar::start(stage_dir, data_dir, github_client_id)?;
        let proxy = tauri::async_runtime::block_on(NativeProxy::start(
            sidecar.port(),
            sidecar.channel_token(),
        ))?;
        let origin = DesktopOrigin::from_url(
            proxy
                .origin()
                .parse()
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?,
        )?;
        let proof = proxy.proof_cookie();
        *slot = Some(DesktopSession { sidecar, proxy });
        Ok(WindowBinding { origin, proof })
    }

    pub fn stop(&self) {
        let Ok(mut slot) = self.session.lock() else {
            return;
        };
        if let Some(mut session) = slot.take() {
            tauri::async_runtime::block_on(session.proxy.stop());
            let _ = session.sidecar.stop();
        }
    }
}

#[cfg(windows)]
impl Drop for DesktopAdapter {
    fn drop(&mut self) {
        self.stop();
    }
}
