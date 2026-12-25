//! The updates that the app takes: the Tauri updater plugin finds, downloads and installs them, and
//! this computer says where the app is.

use std::{
    cell::Cell,
    fs::{self, OpenOptions},
    future::{Future as _, poll_fn},
    path::{Path, PathBuf},
    pin::pin,
    process,
    task::Poll,
    time::Duration,
};

use tauri::{AppHandle, Manager as _, Runtime, async_runtime::block_on};
use tauri_plugin_updater::{Error, Update, UpdaterExt as _};

use super::{Candidate, Failure, Machine, Source, has_room};

const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// More than twice the largest package so far, the AppImage at about 214 MiB. The updater keeps the
/// package in memory until it has checked the signature, so a download stops at this length.
const PACKAGE_LIMIT: u64 = 512 * 1024 * 1024;
/// Builds that run from the source use this ending of the identifier.
const DEVELOPMENT_ENDING: &str = ".dev";

/// The release that the update file of the repository names.
pub struct PluginSource<R: Runtime> {
    app: AppHandle<R>,
    machine: SystemMachine,
    /// The longest package that it downloads.
    limit: u64,
}

impl<R: Runtime> PluginSource<R> {
    pub fn new(app: AppHandle<R>, machine: SystemMachine) -> Self {
        Self {
            app,
            machine,
            limit: PACKAGE_LIMIT,
        }
    }
}

impl<R: Runtime> Source for PluginSource<R> {
    fn find(&self) -> Result<Option<Box<dyn Candidate>>, Failure> {
        let updater = self
            .app
            .updater_builder()
            .timeout(CHECK_TIMEOUT)
            .build()
            .map_err(|error| failure_of(&error, Failure::Download))?;
        let found =
            block_on(updater.check()).map_err(|error| failure_of(&error, Failure::Download))?;
        Ok(found.map(|mut update| {
            // The check has a short limit, and the download of a package doesn't.
            update.timeout = Some(DOWNLOAD_TIMEOUT);
            let candidate = PluginCandidate {
                update,
                machine: self.machine.clone(),
                limit: self.limit,
                package: None,
            };
            Box::new(candidate) as Box<dyn Candidate>
        }))
    }
}

/// A release that the updater found. The package waits in memory, so nothing of the installed app
/// changes until the owner has agreed.
struct PluginCandidate {
    update: Update,
    machine: SystemMachine,
    limit: u64,
    package: Option<Vec<u8>>,
}

impl Candidate for PluginCandidate {
    fn version(&self) -> &str {
        &self.update.version
    }

    // The endpoint doesn't say how big the package is, so the download does.
    fn size(&self) -> Option<u64> {
        None
    }

    fn download(&mut self, progress: &mut dyn FnMut(u8)) -> Result<(), Failure> {
        let limit = self.limit;
        let mut received = 0_u64;
        let too_long = Cell::new(false);
        let arrived = Cell::new(false);
        let outcome = {
            let mut download = pin!(self.update.download(
                |chunk, total| {
                    received = received.saturating_add(chunk as u64);
                    // The header may say nothing, or too little, so what came counts too.
                    if received > limit || total.is_some_and(|total| total > limit) {
                        too_long.set(true);
                    } else if let Some(total) = total {
                        progress(percent_of(received, total));
                    }
                },
                || arrived.set(true),
            ));
            // The updater can't be told to stop, so its download is dropped, with what it holds.
            block_on(poll_fn(|context| {
                let poll = download.as_mut().poll(context);
                if too_long.get() {
                    Poll::Ready(None)
                } else {
                    poll.map(Some)
                }
            }))
        };
        let Some(outcome) = outcome else {
            log::warn!("The update package is longer than {limit} bytes, so it was dropped.");
            return Err(Failure::Download);
        };
        // The signature is checked after the last byte, and the owner can see that it came.
        if arrived.get() {
            progress(100);
        }
        let package = outcome.map_err(|error| failure_of(&error, Failure::Download))?;
        if !has_room(&self.machine, package.len() as u64) {
            return Err(Failure::Space);
        }
        self.package = Some(package);
        Ok(())
    }

    fn install(&mut self) -> Result<(), Failure> {
        let package = self.package.take().ok_or(Failure::Install)?;
        self.update
            .install(package)
            .map_err(|error| failure_of(&error, Failure::Install))
    }
}

/// The whole percent of `total` that came, and never more than all of it.
fn percent_of(received: u64, total: u64) -> u8 {
    let percent = received
        .saturating_mul(100)
        .checked_div(total)
        .unwrap_or(100);
    u8::try_from(percent.min(100)).unwrap_or(100)
}

/// What an error of the updater means for the owner. Only the kind is kept, never its text.
fn failure_of(error: &Error, otherwise: Failure) -> Failure {
    match error {
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => Failure::Signature,
        _ => otherwise,
    }
}

/// Where the app is on this computer.
#[derive(Clone)]
pub struct SystemMachine {
    identifier: String,
    /// The file that an AppImage was started from.
    appimage: Option<PathBuf>,
    executable: Option<PathBuf>,
}

impl SystemMachine {
    pub fn new(identifier: &str, appimage: Option<PathBuf>, executable: Option<PathBuf>) -> Self {
        Self {
            identifier: identifier.to_owned(),
            appimage,
            executable,
        }
    }

    pub fn of<R: Runtime>(app: &AppHandle<R>) -> Self {
        let env = app.env();
        #[cfg(target_os = "linux")]
        let appimage = env.appimage.clone().map(PathBuf::from);
        #[cfg(not(target_os = "linux"))]
        let appimage = None;
        let executable = tauri::process::current_binary(&env).ok();
        Self::new(&app.config().identifier, appimage, executable)
    }
}

impl Machine for SystemMachine {
    fn is_development_build(&self) -> bool {
        self.identifier.ends_with(DEVELOPMENT_ENDING)
    }

    /// What the updater replaces: the file of an AppImage, the bundle on a Mac, and the program of the
    /// installer on Windows. This is the folder that holds it.
    fn installed_in(&self) -> Option<PathBuf> {
        let folder = if cfg!(target_os = "linux") {
            self.appimage.as_deref()?.parent()
        } else if cfg!(target_os = "macos") {
            app_bundle_folder(self.executable.as_deref()?)
        } else {
            self.executable.as_deref()?.parent()
        };
        folder.map(Path::to_path_buf)
    }

    /// Tries it, because permissions say less than a file that can be made.
    fn is_writable(&self, folder: &Path) -> bool {
        let probe = folder.join(format!(".software-factory-update-{}", process::id()));
        let made = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .is_ok();
        if made {
            let _ = fs::remove_file(&probe);
        }
        made
    }

    fn free_bytes(&self, folder: &Path) -> Option<u64> {
        free_bytes_in(folder)
    }
}

/// The folder that holds the `.app` that this program is in.
fn app_bundle_folder(executable: &Path) -> Option<&Path> {
    executable
        .ancestors()
        .find(|part| part.extension().is_some_and(|ending| ending == "app"))?
        .parent()
}

#[cfg(unix)]
fn free_bytes_in(folder: &Path) -> Option<u64> {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt as _};

    let path = CString::new(folder.as_os_str().as_bytes()).ok()?;
    let mut stat = MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` ends with a nul, and `stat` has room for what `statvfs` writes.
    let worked = unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } == 0;
    // SAFETY: `statvfs` filled it in, or the call would have failed.
    let stat = worked.then(|| unsafe { stat.assume_init() })?;
    #[allow(
        clippy::useless_conversion,
        reason = "The fields are as wide as the system makes them, which isn't the same everywhere."
    )]
    Some(u64::from(stat.f_bavail).saturating_mul(u64::from(stat.f_frsize)))
}

#[cfg(windows)]
fn free_bytes_in(folder: &Path) -> Option<u64> {
    use windows::{Win32::Storage::FileSystem::GetDiskFreeSpaceExW, core::HSTRING};

    let mut free = 0_u64;
    // SAFETY: `free` outlives the call, and it's the only thing that the call writes.
    unsafe {
        GetDiskFreeSpaceExW(
            &HSTRING::from(folder.as_os_str()),
            Some(&raw mut free),
            None,
            None,
        )
    }
    .ok()?;
    Some(free)
}

#[cfg(test)]
mod tests;
