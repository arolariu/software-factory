use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, SyncSender, sync_channel},
    },
};

use factory_desktop_protocol::{UpdateReason, UpdateState, UpdateView};

use super::*;
use crate::tests::wait_until;

const OFFERED: &str = "0.4.0";
const MEGABYTE: u64 = 1024 * 1024;

/// What the fakes were asked, from every thread.
#[derive(Default)]
struct Calls {
    finds: AtomicUsize,
    downloads: AtomicUsize,
    installs: AtomicUsize,
}

/// A download that stops after each step, until the test lets it go on.
struct Pace {
    reached: SyncSender<u8>,
    go: Receiver<()>,
}

struct FakeCandidate {
    version: String,
    size: Option<u64>,
    steps: Vec<u8>,
    outcome: Result<(), Failure>,
    pace: Option<Pace>,
    panics: bool,
    calls: Arc<Calls>,
}

impl Candidate for FakeCandidate {
    fn version(&self) -> &str {
        &self.version
    }

    fn size(&self) -> Option<u64> {
        self.size
    }

    fn download(&mut self, progress: &mut dyn FnMut(u8)) -> Result<(), Failure> {
        self.calls.downloads.fetch_add(1, Ordering::SeqCst);
        for &percent in &self.steps {
            progress(percent);
            if let Some(pace) = &self.pace {
                pace.reached.send(percent).unwrap();
                pace.go.recv().unwrap();
            }
        }
        assert!(!self.panics, "the download broke");
        self.outcome
    }

    fn install(&mut self) -> Result<(), Failure> {
        self.calls.installs.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

/// What the update endpoint says, and how the candidate behaves.
struct FakeSource {
    found: Result<Option<String>, Failure>,
    size: Option<u64>,
    steps: Vec<u8>,
    outcome: Result<(), Failure>,
    pace: Mutex<Option<Pace>>,
    panics: bool,
    calls: Arc<Calls>,
    /// `find` waits for this, if there is one.
    held: Mutex<Option<Receiver<()>>>,
}

impl Source for FakeSource {
    fn find(&self) -> Result<Option<Box<dyn Candidate>>, Failure> {
        self.calls.finds.fetch_add(1, Ordering::SeqCst);
        if let Some(release) = self.held.lock().unwrap().take() {
            release.recv().unwrap();
        }
        Ok(self.found.clone()?.map(|version| {
            Box::new(FakeCandidate {
                version,
                size: self.size,
                steps: self.steps.clone(),
                outcome: self.outcome,
                pace: self.pace.lock().unwrap().take(),
                panics: self.panics,
                calls: Arc::clone(&self.calls),
            }) as Box<dyn Candidate>
        }))
    }
}

struct FakeMachine {
    development: bool,
    folder: Option<PathBuf>,
    writable: bool,
    free: Option<u64>,
}

impl Machine for FakeMachine {
    fn is_development_build(&self) -> bool {
        self.development
    }

    fn installed_in(&self) -> Option<PathBuf> {
        self.folder.clone()
    }

    fn is_writable(&self, _: &Path) -> bool {
        self.writable
    }

    fn free_bytes(&self, _: &Path) -> Option<u64> {
        self.free
    }
}

fn source() -> FakeSource {
    FakeSource {
        found: Ok(Some(OFFERED.into())),
        size: Some(10 * MEGABYTE),
        steps: vec![0, 50, 100],
        outcome: Ok(()),
        pace: Mutex::new(None),
        panics: false,
        calls: Arc::default(),
        held: Mutex::new(None),
    }
}

fn machine() -> FakeMachine {
    FakeMachine {
        development: false,
        folder: Some(PathBuf::from("/opt/software-factory")),
        writable: true,
        free: Some(100 * MEGABYTE),
    }
}

fn updates(source: FakeSource, machine: FakeMachine) -> (Arc<Updates>, Arc<Calls>) {
    let calls = Arc::clone(&source.calls);
    (
        Arc::new(Updates::new(Box::new(source), Box::new(machine))),
        calls,
    )
}

/// An updater that can replace the app and offers this version, for tests of what uses one.
pub(crate) fn offering(version: &str) -> Updates {
    let found = Ok(Some(version.to_owned()));
    Updates::new(
        Box::new(FakeSource { found, ..source() }),
        Box::new(machine()),
    )
}

fn view(state: UpdateState, percent: u8, reason: Option<UpdateReason>) -> UpdateView {
    UpdateView {
        state,
        percent,
        reason,
    }
}

fn idle() -> UpdateView {
    view(UpdateState::Idle, 0, None)
}

fn failed(reason: UpdateReason) -> UpdateView {
    view(UpdateState::Failed, 0, Some(reason))
}

/// Waits until the update has stopped changing by itself.
fn settled(updates: &Updates) -> UpdateView {
    wait_until(|| updates.view().state != UpdateState::Downloading);
    updates.view()
}

#[test]
fn view_is_unsupported_for_a_development_build() {
    let machine = FakeMachine {
        development: true,
        ..machine()
    };
    let (updates, calls) = updates(source(), machine);
    let unsupported = view(UpdateState::Idle, 0, Some(UpdateReason::Unsupported));
    assert_eq!(updates.view(), unsupported);
    // Starting one changes nothing, and never asks the endpoint.
    assert_eq!(updates.start(OFFERED), unsupported);
    assert_eq!(calls.finds.load(Ordering::SeqCst), 0);
}

#[test]
fn view_is_unsupported_when_the_app_cannot_be_replaced() {
    for machine in [
        FakeMachine {
            writable: false,
            ..machine()
        },
        FakeMachine {
            folder: None,
            ..machine()
        },
    ] {
        let (updates, calls) = updates(source(), machine);
        let unsupported = view(UpdateState::Idle, 0, Some(UpdateReason::Unsupported));
        assert_eq!(updates.view(), unsupported);
        assert_eq!(updates.start(OFFERED), unsupported);
        assert_eq!(calls.finds.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn view_is_idle_without_a_reason_when_the_app_can_be_replaced() {
    assert_eq!(updates(source(), machine()).0.view(), idle());
}

#[test]
fn refuses_a_version_the_endpoint_does_not_offer() {
    for found in [Ok(Some("0.5.0".to_owned())), Ok(None)] {
        let (updates, calls) = updates(FakeSource { found, ..source() }, machine());
        updates.start(OFFERED);
        assert_eq!(settled(&updates), failed(UpdateReason::Offered));
        assert_eq!(calls.downloads.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn says_why_the_endpoint_could_not_be_asked() {
    let found = Err(Failure::Download);
    let (updates, calls) = updates(FakeSource { found, ..source() }, machine());
    updates.start(OFFERED);
    assert_eq!(settled(&updates), failed(UpdateReason::Download));
    assert_eq!(calls.downloads.load(Ordering::SeqCst), 0);
}

#[test]
fn refuses_with_too_little_room() {
    // The package needs three times its size: it is downloaded, unpacked, and the old copy stays.
    for free in [Some(30 * MEGABYTE - 1), Some(0), None] {
        let (updates, calls) = updates(source(), FakeMachine { free, ..machine() });
        updates.start(OFFERED);
        assert_eq!(settled(&updates), failed(UpdateReason::Space), "{free:?}");
        assert_eq!(calls.downloads.load(Ordering::SeqCst), 0);
    }
    let enough = FakeMachine {
        free: Some(30 * MEGABYTE),
        ..machine()
    };
    let (updates, calls) = updates(source(), enough);
    updates.start(OFFERED);
    assert_eq!(settled(&updates).state, UpdateState::Asking);
    assert_eq!(calls.downloads.load(Ordering::SeqCst), 1);
}

#[test]
fn does_not_measure_a_package_of_unknown_size() {
    let (updates, calls) = updates(
        FakeSource {
            size: None,
            ..source()
        },
        FakeMachine {
            free: Some(0),
            ..machine()
        },
    );
    updates.start(OFFERED);
    assert_eq!(settled(&updates).state, UpdateState::Asking);
    assert_eq!(calls.downloads.load(Ordering::SeqCst), 1);
}

#[test]
fn reports_whole_percent_and_ends_asking() {
    let (reached, steps) = sync_channel(0);
    let (go, wait) = sync_channel(0);
    let source = FakeSource {
        pace: Mutex::new(Some(Pace { reached, go: wait })),
        steps: vec![0, 42, 100],
        ..source()
    };
    let (updates, calls) = updates(source, machine());
    assert_eq!(
        updates.start(OFFERED),
        view(UpdateState::Downloading, 0, None)
    );
    for percent in [0, 42, 100] {
        assert_eq!(steps.recv().unwrap(), percent);
        assert_eq!(
            updates.view(),
            view(UpdateState::Downloading, percent, None)
        );
        go.send(()).unwrap();
    }
    assert_eq!(settled(&updates), view(UpdateState::Asking, 100, None));
    assert_eq!(calls.installs.load(Ordering::SeqCst), 0);
}

#[test]
fn never_shows_more_than_a_hundred_percent() {
    let source = FakeSource {
        steps: vec![250],
        ..source()
    };
    let (updates, _) = updates(source, machine());
    updates.start(OFFERED);
    assert_eq!(settled(&updates), view(UpdateState::Asking, 100, None));
}

#[test]
fn tells_a_bad_signature_from_a_failed_download() {
    for (outcome, reason) in [
        (Err(Failure::Signature), UpdateReason::Signature),
        (Err(Failure::Download), UpdateReason::Download),
    ] {
        let (updates, calls) = updates(
            FakeSource {
                outcome,
                ..source()
            },
            machine(),
        );
        updates.start(OFFERED);
        assert_eq!(settled(&updates), failed(reason));
        assert_eq!(calls.installs.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn a_second_start_changes_nothing_while_one_runs() {
    let (release, held) = sync_channel(0);
    let source = FakeSource {
        held: Mutex::new(Some(held)),
        ..source()
    };
    let (updates, calls) = updates(source, machine());
    let downloading = view(UpdateState::Downloading, 0, None);
    assert_eq!(updates.start(OFFERED), downloading);
    wait_until(|| calls.finds.load(Ordering::SeqCst) == 1);
    assert_eq!(updates.start(OFFERED), downloading);
    assert_eq!(updates.start("0.9.0"), downloading);
    release.send(()).unwrap();
    assert_eq!(settled(&updates).state, UpdateState::Asking);
    // Once it is asking the owner, it is not started over either.
    updates.start(OFFERED);
    assert_eq!(calls.finds.load(Ordering::SeqCst), 1);
    assert_eq!(calls.downloads.load(Ordering::SeqCst), 1);
}

#[test]
fn can_be_started_again_after_a_failure() {
    let (updates, calls) = updates(
        FakeSource {
            found: Ok(None),
            ..source()
        },
        machine(),
    );
    updates.start(OFFERED);
    assert_eq!(settled(&updates), failed(UpdateReason::Offered));
    updates.start(OFFERED);
    wait_until(|| calls.finds.load(Ordering::SeqCst) == 2);
    assert_eq!(settled(&updates), failed(UpdateReason::Offered));
}

#[test]
fn a_download_that_panics_does_not_leave_the_update_running() {
    let source = FakeSource {
        panics: true,
        ..source()
    };
    let (updates, _) = updates(source, machine());
    updates.start(OFFERED);
    assert_eq!(settled(&updates), failed(UpdateReason::Download));
}
