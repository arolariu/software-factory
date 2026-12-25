//! Downloads an update in the background and says how far it is. It touches nothing on disk that the
//! installed app uses: installing is a later step that the owner has to agree to.
#![expect(
    dead_code,
    reason = "The updater that the app uses, and the question before the install, come in the next change."
)]

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
};

use factory_desktop_protocol::{UpdateReason, UpdateState, UpdateView};

/// The package is downloaded, unpacked and installed while the old copy stays, so it needs this many
/// times its own size.
const ROOM_FACTOR: u64 = 3;

/// Why a step of an update didn't work.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// There is no such update.
    Offered,
    Download,
    /// The package isn't signed with the key that is built into the app.
    Signature,
    Install,
}

impl From<Failure> for UpdateReason {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Offered => Self::Offered,
            Failure::Download => Self::Download,
            Failure::Signature => Self::Signature,
            Failure::Install => Self::Install,
        }
    }
}

/// An update that the endpoint offers.
pub trait Candidate: Send {
    fn version(&self) -> &str;

    /// The size of the package, if the endpoint says.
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

enum Phase {
    Idle,
    Downloading(u8),
    /// Downloaded and checked, and waiting for the owner.
    Asking(Box<dyn Candidate>),
    Failed(UpdateReason),
}

/// The update of the installed app. A second start does nothing while one is under way.
pub struct Updates {
    source: Box<dyn Source>,
    machine: Box<dyn Machine>,
    phase: Mutex<Phase>,
}

impl Updates {
    pub fn new(source: Box<dyn Source>, machine: Box<dyn Machine>) -> Self {
        Self {
            source,
            machine,
            phase: Mutex::new(Phase::Idle),
        }
    }

    /// Where the update is. It never waits for the network, and the disk is asked only when nothing
    /// is under way.
    pub fn view(&self) -> UpdateView {
        let under_way = shown(&self.lock());
        under_way.unwrap_or_else(|| idle(self.cannot_be_replaced()))
    }

    /// Starts the update to this version in the background, unless there's one already or this app
    /// can't be replaced. Returns where it is.
    pub fn start(self: &Arc<Self>, version: &str) -> UpdateView {
        // Before the lock, because the disk can be slow.
        let blocked = self.cannot_be_replaced();
        let mut phase = self.lock();
        if blocked.is_none() && matches!(*phase, Phase::Idle | Phase::Failed(_)) {
            *phase = Phase::Downloading(0);
            let (updates, version) = (Arc::clone(self), version.to_owned());
            thread::spawn(move || updates.run(&version));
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

    fn run(&self, version: &str) {
        // A panic in the updater must not leave the owner looking at a download that never ends.
        let _unwinding = Unwinding(self);
        let next = match self.download(version) {
            Ok(candidate) => Phase::Asking(candidate),
            Err(reason) => {
                log::warn!("The update didn't download: {reason:?}.");
                Phase::Failed(reason)
            }
        };
        *self.lock() = next;
    }

    fn download(&self, version: &str) -> Result<Box<dyn Candidate>, UpdateReason> {
        let found = self.source.find().map_err(UpdateReason::from)?;
        let mut candidate = found
            .filter(|candidate| candidate.version() == version)
            .ok_or(UpdateReason::Offered)?;
        if let Some(size) = candidate.size()
            && !self.has_room_for(size)
        {
            return Err(UpdateReason::Space);
        }
        candidate
            .download(&mut |percent| self.show_percent(percent))
            .map_err(UpdateReason::from)?;
        Ok(candidate)
    }

    /// Whether the folder that the update replaces has room. If the system can't say, it doesn't.
    fn has_room_for(&self, size: u64) -> bool {
        let free = self
            .machine
            .installed_in()
            .and_then(|folder| self.machine.free_bytes(&folder));
        free.is_some_and(|free| free >= size.saturating_mul(ROOM_FACTOR))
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
