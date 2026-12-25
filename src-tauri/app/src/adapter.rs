use std::{
    fmt::Write as _,
    fs, io,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use factory_desktop_protocol::PortalPath;
use url::Url;
use zeroize::Zeroizing;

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

    /// The full address of a page.
    pub fn page(&self, path: &PortalPath) -> Url {
        let page = self.0.join(path.as_str()).ok();
        page.filter(|page| self.allows_navigation(page))
            .unwrap_or_else(|| self.0.clone())
    }
}

/// A file that's only there for a moment, to see whether files can be saved.
pub(crate) const WRITE_TEST: &str = ".write-test";

pub struct WindowBinding {
    pub origin: DesktopOrigin,
    pub proof: cookie::Cookie<'static>,
    pub init_script: String,
}

/// The portal as the window sees it. It stays the same while servers come and go behind it.
struct Portal {
    storage: Arc<DesktopStorage>,
    proxy: NativeProxy,
}

enum LifecycleState {
    Idle,
    Open(Box<Portal>),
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
    /// Prepares the data folder and takes the portal's address, unless that's done. Nothing answers
    /// there until a server is attached.
    pub fn open(&self, data_dir: &Path, native: Arc<dyn Native>) -> io::Result<()> {
        let mut state = self.state()?;
        match *state {
            LifecycleState::Idle => {}
            LifecycleState::Open(_) => return Ok(()),
            LifecycleState::Stopped => {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "Desktop startup was cancelled.",
                ));
            }
        }
        let storage = create_data_directory(data_dir)
            .and_then(|()| check_writable(data_dir))
            .and_then(|()| DesktopStorage::open(data_dir))
            .map(Arc::new)
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!("Desktop data directory failed: {error}"),
                )
            })?;
        let proxy =
            tauri::async_runtime::block_on(NativeProxy::start(Some(Arc::clone(&storage)), native))?;
        *state = LifecycleState::Open(Box::new(Portal { storage, proxy }));
        Ok(())
    }

    /// What a window needs to show the portal.
    pub fn binding(&self) -> io::Result<WindowBinding> {
        let state = self.state()?;
        let LifecycleState::Open(portal) = &*state else {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "The desktop portal is not open.",
            ));
        };
        let origin = DesktopOrigin::loopback(portal.proxy.port())?;
        let init_script = portal.storage.init_script(
            origin.as_url().as_str().trim_end_matches('/'),
            &random_nonce()?,
        )?;
        Ok(WindowBinding {
            origin,
            proof: portal.proxy.proof_cookie(),
            init_script,
        })
    }

    /// Sends the portal's requests to this server from now on.
    pub fn attach(&self, port: u16, channel: Zeroizing<String>) {
        if let Ok(state) = self.state()
            && let LifecycleState::Open(portal) = &*state
        {
            portal.proxy.attach(port, channel);
        }
    }

    /// Leaves the portal without a server until the next [`attach`](Self::attach).
    pub fn detach(&self) {
        if let Ok(state) = self.state()
            && let LifecycleState::Open(portal) = &*state
        {
            portal.proxy.detach();
        }
    }

    pub fn stop(&self) {
        let Ok(mut state) = self.state() else {
            return;
        };
        let previous = std::mem::replace(&mut *state, LifecycleState::Stopped);
        drop(state);
        if let LifecycleState::Open(mut portal) = previous {
            tauri::async_runtime::block_on(portal.proxy.stop());
        }
    }

    /// Whether the portal has a server behind it.
    pub fn has_server(&self) -> bool {
        self.state().is_ok_and(
            |state| matches!(&*state, LifecycleState::Open(portal) if portal.proxy.has_server()),
        )
    }

    /// Whether the window has a page that only says that the app is starting again. The portal's own
    /// comes as soon as there's a server.
    pub fn has_stand_in(&self) -> bool {
        self.state().is_ok_and(
            |state| matches!(&*state, LifecycleState::Open(portal) if portal.proxy.has_stand_in()),
        )
    }

    pub fn is_stopped(&self) -> bool {
        self.state()
            .is_ok_and(|state| matches!(*state, LifecycleState::Stopped))
    }

    fn state(&self) -> io::Result<MutexGuard<'_, LifecycleState>> {
        self.state
            .lock()
            .map_err(|_| io::Error::other("Desktop lifecycle state is unavailable."))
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

/// Fails if no file can be saved in this folder. The window needs that before the server does: on
/// Windows its web view doesn't start without a place for its own files.
fn check_writable(folder: &Path) -> io::Result<()> {
    let file = folder.join(WRITE_TEST);
    fs::write(&file, "")?;
    // A virus scanner can hold on to a new file for a moment. Then the next start removes it.
    let _ = fs::remove_file(file);
    Ok(())
}

impl Drop for DesktopAdapter {
    fn drop(&mut self) {
        self.stop();
    }
}
