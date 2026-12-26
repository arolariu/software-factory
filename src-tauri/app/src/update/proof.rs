//! The update proof of the release workflow. A build made for the proof, and only such a build, starts
//! the update that the environment names, once the portal works. Everything after that is the owner's
//! path: the download, the signature check, the install and the start of the new version.

use std::sync::Arc;

#[cfg(not(test))]
use tauri::Manager as _;
use tauri::{AppHandle, Runtime};

use super::Updates;

#[cfg(not(test))]
const REQUEST: &str = "FACTORY_PROOF_UPDATE";

/// Starts the update that `FACTORY_PROOF_UPDATE` names. A build without the `update-proof` feature
/// doesn't read it.
#[cfg(not(test))]
pub fn start_if_asked<R: Runtime>(app: &AppHandle<R>) {
    let asked = if cfg!(feature = "update-proof") {
        std::env::var(REQUEST).ok()
    } else {
        None
    };
    start_requested(&app.state::<Arc<Updates>>(), app, asked);
}

/// Starts the update to the requested version, unless this isn't a build for the proof or nothing is
/// requested.
pub(super) fn start_requested<R: Runtime>(
    updates: &Arc<Updates>,
    app: &AppHandle<R>,
    version: Option<String>,
) {
    let Some(version) =
        version.filter(|version| cfg!(feature = "update-proof") && !version.is_empty())
    else {
        return;
    };
    log::info!("The update proof starts the update to {version}.");
    updates.start(app, &version);
}
