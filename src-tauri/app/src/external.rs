//! Links that lead out of the app, into the owner's browser.

use std::thread;

use url::{Host, Url};

/// Opens an address in the browser. Starting one can take a while, and the window would stand still, so
/// this doesn't wait for it.
pub fn open_in_browser(address: impl Into<String>) {
    let address = address.into();
    thread::spawn(move || {
        if tauri_plugin_opener::open_url(address, None::<&str>).is_err() {
            // The error itself can name the address.
            log::warn!("The browser can't open a link.");
        }
    });
}

pub fn should_open_externally(target: &Url) -> bool {
    if target.scheme() != "https"
        || target.port_or_known_default() != Some(443)
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return false;
    }

    let Some(Host::Domain(domain)) = target.host() else {
        return false;
    };
    let domain = domain.trim_end_matches('.');
    !domain.is_empty()
        && domain.contains('.')
        && domain != "localhost"
        && !domain.ends_with(".localhost")
        && !domain.ends_with(".local")
}
