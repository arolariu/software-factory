//! Downloads an update in the background, asks the owner if installing it would interrupt something,
//! and installs it. Until the install, it touches nothing on disk that the installed app uses.

use std::{
    fs, mem,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
};

use factory_desktop_protocol::{UpdateReason, UpdateState, UpdateView};
use tauri::{AppHandle, Runtime};

use crate::quit;

pub mod plugin;
pub mod proof;

/// The file in the data folder that names the version that is installing.
const INSTALL_NOTE: &str = "update-installing";

/// A note in the data folder for the app that starts after an install. Its arguments can't say
/// anything, because the installer on Windows starts it with the old app's.
pub struct InstallNote(Option<PathBuf>);

impl InstallNote {
    /// The note in this data folder, or none if the system can't say where that is.
    pub fn in_folder(data: Option<PathBuf>) -> Self {
        Self(data.map(|data| data.join(INSTALL_NOTE)))
    }

    fn write(&self, version: &str) {
        if let Some(path) = &self.0
            && fs::write(path, version).is_ok()
        {
            return;
        }
        log::warn!("The install isn't noted, so the app that starts next won't know of it.");
    }

    /// The version that was installing. It counts only once it is removed, or every later start
    /// would follow an install too.
    fn take(&self) -> Option<String> {
        let path = self.0.as_ref()?;
        let version = fs::read_to_string(path).ok()?;
        fs::remove_file(path).ok()?;
        Some(version)
    }
}

/// The package is downloaded, unpacked and installed while the old copy stays, so it needs this many
/// times its own size.
const ROOM_FACTOR: u64 = 3;

/// Why a step of an update didn't work.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// There is no such update.
    Offered,
    /// The folder of the app has no room for the package.
    Space,
    Download,
    /// The package isn't signed with the key that is built into the app.
    Signature,
    Install,
}

impl From<Failure> for UpdateReason {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Offered => Self::Offered,
            Failure::Space => Self::Space,
            Failure::Download => Self::Download,
            Failure::Signature => Self::Signature,
            Failure::Install => Self::Install,
        }
    }
}

/// An update that the endpoint offers.
pub trait Candidate: Send {
    fn version(&self) -> &str;

    /// The size of the package, if the endpoint says. If not, the download says that it has no room.
    fn size(&self) -> Option<u64>;

    /// Downloads the package, and checks its signature. `progress` gets the whole percent.
    fn download(&mut self, progress: &mut dyn FnMut(u8)) -> Result<(), Failure>;

    /// Replaces the app with the package that `download` checked.
    fn install(&mut self) -> Result<(), Failure>;
}

/// Where the updates come from.
pub trait Source: Send + Sync {
    /// The update that the endpoint offers, or none. It waits for the network.
    fn find(&self) -> Result<Option<Box<dyn Candidate>>, Failure>;
}

/// What this computer says about the installed app.
pub trait Machine: Send + Sync {
    /// Whether this is a build that runs from the source, which has no update to take.
    fn is_development_build(&self) -> bool;

    /// The folder that an update replaces, or none if the app can't tell.
    fn installed_in(&self) -> Option<PathBuf>;

    fn is_writable(&self, folder: &Path) -> bool;

    fn free_bytes(&self, folder: &Path) -> Option<u64>;
}

/// Whether the folder of the app has room for a package of this size. If the system can't say how
/// much room there is, it hasn't.
fn has_room(machine: &dyn Machine, size: u64) -> bool {
    let free = machine
        .installed_in()
        .and_then(|folder| machine.free_bytes(&folder));
    free.is_some_and(|free| free >= size.saturating_mul(ROOM_FACTOR))
}

enum Phase {
    Idle,
    Downloading(u8),
    /// Downloaded and checked, and waiting for the owner.
    Asking(Box<dyn Candidate>),
    Installing,
    Failed(UpdateReason),
}

/// The update of the installed app. A second start does nothing while one is under way.
pub struct Updates {
    source: Box<dyn Source>,
    machine: Box<dyn Machine>,
    note: InstallNote,
    phase: Mutex<Phase>,
}

impl Updates {
    pub fn new(source: Box<dyn Source>, machine: Box<dyn Machine>, note: InstallNote) -> Self {
        Self {
            source,
            machine,
            note,
            phase: Mutex::new(Phase::Idle),
        }
    }

    /// The updater of the app that starts now, and whether it starts after an install. If that
    /// install was of another version, it failed, and this says so: the owner would otherwise see
    /// the update offered again with no word about what happened.
    pub fn starting(
        source: Box<dyn Source>,
        machine: Box<dyn Machine>,
        note: InstallNote,
        running: &str,
    ) -> (Self, bool) {
        let installed = note.take();
        let updates = Self::new(source, machine, note);
        if installed
            .as_deref()
            .is_some_and(|version| version != running)
        {
            *updates.lock() = Phase::Failed(UpdateReason::Install);
        }
        (updates, installed.is_some())
    }

    /// Where the update is. It never waits for the network, and the disk is asked only when nothing
    /// is under way.
    pub fn view(&self) -> UpdateView {
        let under_way = shown(&self.lock());
        under_way.unwrap_or_else(|| idle(self.cannot_be_replaced()))
    }

    /// Starts the update to this version in the background, unless there's one already or this app
    /// can't be replaced. Returns where it is.
    pub fn start<R: Runtime>(self: &Arc<Self>, app: &AppHandle<R>, version: &str) -> UpdateView {
        // Before the lock, because the disk can be slow.
        let blocked = self.cannot_be_replaced();
        let mut phase = self.lock();
        if blocked.is_none() && matches!(*phase, Phase::Idle | Phase::Failed(_)) {
            *phase = Phase::Downloading(0);
            let (updates, app, version) = (Arc::clone(self), app.clone(), version.to_owned());
            thread::spawn(move || updates.run(&app, &version));
        }
        shown(&phase).unwrap_or_else(|| idle(blocked))
    }

    /// Why this app can't be updated, if it can't.
    fn cannot_be_replaced(&self) -> Option<UpdateReason> {
        let folder = self.machine.installed_in();
        let replaceable = !self.machine.is_development_build()
            && folder
                .as_deref()
                .is_some_and(|folder| self.machine.is_writable(folder));
        (!replaceable).then_some(UpdateReason::Unsupported)
    }

    fn run<R: Runtime>(self: &Arc<Self>, app: &AppHandle<R>, version: &str) {
        // A panic in the updater must not leave the owner looking at a download that never ends.
        let _unwinding = Unwinding(self);
        match self.download(version) {
            Ok(candidate) => {
                *self.lock() = Phase::Asking(candidate);
                self.ask(app);
            }
            Err(reason) => {
                log::warn!("The update didn't download: {reason:?}.");
                *self.lock() = Phase::Failed(reason);
            }
        }
    }

    fn download(&self, version: &str) -> Result<Box<dyn Candidate>, UpdateReason> {
        let found = self.source.find().map_err(UpdateReason::from)?;
        let mut candidate = found
            .filter(|candidate| candidate.version() == version)
            .ok_or(UpdateReason::Offered)?;
        if let Some(size) = candidate.size()
            && !has_room(&*self.machine, size)
        {
            return Err(UpdateReason::Space);
        }
        candidate
            .download(&mut |percent| self.show_percent(percent))
            .map_err(UpdateReason::from)?;
        Ok(candidate)
    }

    /// Installs the update once the owner agrees, if installing interrupts something. If the app is
    /// quitting already, or the owner isn't ready, nothing is installed.
    fn ask<R: Runtime>(self: &Arc<Self>, app: &AppHandle<R>) {
        let (installing, declining) = (Arc::clone(self), Arc::clone(self));
        quit::request_update(
            app,
            move |_| installing.install(),
            move || declining.decline(),
        );
    }

    /// Replaces the app. By now the server has stopped and the window is gone. If this works, the app
    /// starts again as the new version. If not, it starts again as it was, and the note says why.
    fn install(&self) {
        let taken = mem::replace(&mut *self.lock(), Phase::Installing);
        let Phase::Asking(mut candidate) = taken else {
            *self.lock() = taken;
            return;
        };
        log::info!("The update to {} is installing.", candidate.version());
        // First, because the installer on Windows ends this app.
        self.note.write(candidate.version());
        if let Err(failure) = candidate.install() {
            log::warn!("The update didn't install: {failure:?}.");
            *self.lock() = Phase::Failed(failure.into());
        }
    }

    fn decline(&self) {
        let mut phase = self.lock();
        if matches!(*phase, Phase::Asking(_)) {
            *phase = Phase::Idle;
        }
    }

    fn show_percent(&self, percent: u8) {
        if let Phase::Downloading(shown) = &mut *self.lock() {
            *shown = percent.min(100);
        }
    }

    fn lock(&self) -> MutexGuard<'_, Phase> {
        self.phase.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Where an update that is under way, or that failed, is. Nothing when none is.
fn shown(phase: &Phase) -> Option<UpdateView> {
    let (state, percent, reason) = match phase {
        Phase::Idle => return None,
        Phase::Downloading(percent) => (UpdateState::Downloading, *percent, None),
        Phase::Asking(_) => (UpdateState::Asking, 100, None),
        Phase::Installing => (UpdateState::Installing, 100, None),
        Phase::Failed(reason) => (UpdateState::Failed, 0, Some(*reason)),
    };
    Some(UpdateView {
        state,
        percent,
        reason,
    })
}

fn idle(reason: Option<UpdateReason>) -> UpdateView {
    UpdateView {
        state: UpdateState::Idle,
        percent: 0,
        reason,
    }
}

/// Ends a download that panicked, in a way that the owner can try again.
struct Unwinding<'a>(&'a Updates);

impl Drop for Unwinding<'_> {
    fn drop(&mut self) {
        if thread::panicking() {
            *self.0.lock() = Phase::Failed(UpdateReason::Download);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
