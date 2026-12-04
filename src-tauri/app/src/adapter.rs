use std::io;

use url::Url;

#[cfg(windows)]
pub struct DesktopAdapter {
    _sidecar: Option<factory_desktop_supervisor::Sidecar>,
    _origin: Option<DesktopOrigin>,
}

#[cfg(windows)]
impl Default for DesktopAdapter {
    fn default() -> Self {
        Self {
            _sidecar: None,
            _origin: None,
        }
    }
}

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
        let value = format!("http://127.0.0.1:{port}/");
        let url = Url::parse(&value).map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Invalid desktop origin: {error}"),
            )
        })?;
        Self::from_url(url)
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
