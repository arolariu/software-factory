use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, SyncSender, sync_channel},
    },
};

use factory_desktop_protocol::{UpdateReason, UpdateState, UpdateView};
use tauri::{App, Manager as _, test::MockRuntime};

use super::*;
use crate::{
    quit::{Quitting, request_quit},
    status::{Phase, StatusBoard, tests::with_local_sessions},
    tests::{asked, mock_app, next_question, wait_until},
};

const OFFERED: &str = "0.4.0";
const MEGABYTE: u64 = 1024 * 1024;
const INSTALL: &str = "Install and restart";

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
    installed: Result<(), Failure>,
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
        self.installed
    }
}

/// What the update endpoint says, and how the candidate behaves.
struct FakeSource {
    found: Result<Option<String>, Failure>,
    size: Option<u64>,
    steps: Vec<u8>,
    outcome: Result<(), Failure>,
    installed: Result<(), Failure>,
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
                installed: self.installed,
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
        installed: Ok(()),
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

/// An updater that can replace the app and offers this version, for tests of what uses one.
pub(crate) fn offering(version: &str) -> Updates {
    let found = Ok(Some(version.to_owned()));
    Updates::new(
        Box::new(FakeSource { found, ..source() }),
        Box::new(machine()),
        InstallNote::in_folder(None),
    )
}

/// An app with an updater, and what the fakes were asked.
struct Rig {
    app: App<MockRuntime>,
    data: PathBuf,
    updates: Arc<Updates>,
    calls: Arc<Calls>,
}

impl Rig {
    /// An app with a local session that runs. Whatever is installed interrupts it, so the owner is
    /// asked first, and the update waits for the answer.
    fn busy(name: &str, source: FakeSource, machine: FakeMachine) -> Self {
        let rig = Self::idle(name, source, machine);
        let board = rig.app.state::<Arc<StatusBoard>>();
        board.set_phase(Phase::Running);
        board.set_status(with_local_sessions(1));
        rig
    }

    /// An app that nothing is running in, so installing interrupts nothing.
    fn idle(name: &str, source: FakeSource, machine: FakeMachine) -> Self {
        let (app, data) = mock_app(name);
        let calls = Arc::clone(&source.calls);
        let note = InstallNote::in_folder(Some(data.clone()));
        let updates = Arc::new(Updates::new(Box::new(source), Box::new(machine), note));
        Self {
            app,
            data,
            updates,
            calls,
        }
    }

    /// The note in this app's data folder, as the app that starts next opens it.
    fn note(&self) -> InstallNote {
        InstallNote::in_folder(Some(self.data.clone()))
    }

    fn start(&self, version: &str) -> UpdateView {
        self.updates.start(self.app.handle(), version)
    }

    /// Waits until the update has stopped changing by itself.
    fn settled(&self) -> UpdateView {
        wait_until(|| self.updates.view().state != UpdateState::Downloading);
        self.updates.view()
    }

    fn finds(&self) -> usize {
        self.calls.finds.load(Ordering::SeqCst)
    }

    fn downloads(&self) -> usize {
        self.calls.downloads.load(Ordering::SeqCst)
    }

    fn installs(&self) -> usize {
        self.calls.installs.load(Ordering::SeqCst)
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.data);
    }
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

fn asking() -> UpdateView {
    view(UpdateState::Asking, 100, None)
}

fn failed(reason: UpdateReason) -> UpdateView {
    view(UpdateState::Failed, 0, Some(reason))
}

#[test]
fn view_is_unsupported_for_a_development_build() {
    let machine = FakeMachine {
        development: true,
        ..machine()
    };
    let rig = Rig::idle("update-development", source(), machine);
    let unsupported = view(UpdateState::Idle, 0, Some(UpdateReason::Unsupported));
    assert_eq!(rig.updates.view(), unsupported);
    // Starting one changes nothing, and never asks the endpoint.
    assert_eq!(rig.start(OFFERED), unsupported);
    assert_eq!(rig.finds(), 0);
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
        let rig = Rig::idle("update-unwritable", source(), machine);
        let unsupported = view(UpdateState::Idle, 0, Some(UpdateReason::Unsupported));
        assert_eq!(rig.updates.view(), unsupported);
        assert_eq!(rig.start(OFFERED), unsupported);
        assert_eq!(rig.finds(), 0);
    }
}

#[test]
fn view_is_idle_without_a_reason_when_the_app_can_be_replaced() {
    let rig = Rig::idle("update-replaceable", source(), machine());
    assert_eq!(rig.updates.view(), idle());
}

#[test]
fn refuses_a_version_the_endpoint_does_not_offer() {
    for found in [Ok(Some("0.5.0".to_owned())), Ok(None)] {
        let rig = Rig::idle(
            "update-not-offered",
            FakeSource { found, ..source() },
            machine(),
        );
        rig.start(OFFERED);
        assert_eq!(rig.settled(), failed(UpdateReason::Offered));
        assert_eq!(rig.downloads(), 0);
    }
}

#[test]
fn says_why_the_endpoint_could_not_be_asked() {
    let found = Err(Failure::Download);
    let rig = Rig::idle(
        "update-unreachable",
        FakeSource { found, ..source() },
        machine(),
    );
    rig.start(OFFERED);
    assert_eq!(rig.settled(), failed(UpdateReason::Download));
    assert_eq!(rig.downloads(), 0);
}

#[test]
fn refuses_with_too_little_room() {
    // The package needs three times its size: it is downloaded, unpacked, and the old copy stays.
    for free in [Some(30 * MEGABYTE - 1), Some(0), None] {
        let rig = Rig::busy(
            "update-no-room",
            source(),
            FakeMachine { free, ..machine() },
        );
        rig.start(OFFERED);
        assert_eq!(rig.settled(), failed(UpdateReason::Space), "{free:?}");
        assert_eq!(rig.downloads(), 0);
    }
    let enough = FakeMachine {
        free: Some(30 * MEGABYTE),
        ..machine()
    };
    let rig = Rig::busy("update-room", source(), enough);
    rig.start(OFFERED);
    assert_eq!(rig.settled(), asking());
    assert_eq!(rig.downloads(), 1);
}

#[test]
fn does_not_measure_a_package_of_unknown_size() {
    let source = FakeSource {
        size: None,
        ..source()
    };
    let machine = FakeMachine {
        free: Some(0),
        ..machine()
    };
    let rig = Rig::busy("update-unknown-size", source, machine);
    rig.start(OFFERED);
    assert_eq!(rig.settled(), asking());
    assert_eq!(rig.downloads(), 1);
}

#[test]
fn says_when_the_downloaded_package_has_no_room() {
    let outcome = Err(Failure::Space);
    let rig = Rig::busy(
        "update-late-space",
        FakeSource {
            outcome,
            ..source()
        },
        machine(),
    );
    rig.start(OFFERED);
    assert_eq!(rig.settled(), failed(UpdateReason::Space));
    assert_eq!(rig.installs(), 0);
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
    let rig = Rig::busy("update-percent", source, machine());
    assert_eq!(rig.start(OFFERED), view(UpdateState::Downloading, 0, None));
    for percent in [0, 42, 100] {
        assert_eq!(steps.recv().unwrap(), percent);
        assert_eq!(
            rig.updates.view(),
            view(UpdateState::Downloading, percent, None)
        );
        go.send(()).unwrap();
    }
    assert_eq!(rig.settled(), asking());
    assert_eq!(rig.installs(), 0);
}

#[test]
fn never_shows_more_than_a_hundred_percent() {
    let source = FakeSource {
        steps: vec![250],
        ..source()
    };
    let rig = Rig::busy("update-over-percent", source, machine());
    rig.start(OFFERED);
    assert_eq!(rig.settled(), asking());
}

#[test]
fn tells_a_bad_signature_from_a_failed_download() {
    for (outcome, reason) in [
        (Err(Failure::Signature), UpdateReason::Signature),
        (Err(Failure::Download), UpdateReason::Download),
    ] {
        let source = FakeSource {
            outcome,
            ..source()
        };
        let rig = Rig::busy("update-bad-download", source, machine());
        rig.start(OFFERED);
        assert_eq!(rig.settled(), failed(reason));
        assert_eq!(rig.installs(), 0);
    }
}

#[test]
fn a_second_start_changes_nothing_while_one_runs() {
    let (release, held) = sync_channel(0);
    let source = FakeSource {
        held: Mutex::new(Some(held)),
        ..source()
    };
    let rig = Rig::busy("update-twice", source, machine());
    let downloading = view(UpdateState::Downloading, 0, None);
    assert_eq!(rig.start(OFFERED), downloading);
    wait_until(|| rig.finds() == 1);
    assert_eq!(rig.start(OFFERED), downloading);
    assert_eq!(rig.start("0.9.0"), downloading);
    release.send(()).unwrap();
    assert_eq!(rig.settled(), asking());
    // Once it is asking the owner, it is not started over either.
    assert_eq!(rig.start(OFFERED), asking());
    assert_eq!(rig.finds(), 1);
    assert_eq!(rig.downloads(), 1);
}

#[test]
fn can_be_started_again_after_a_failure() {
    let source = FakeSource {
        found: Ok(None),
        ..source()
    };
    let rig = Rig::idle("update-again", source, machine());
    rig.start(OFFERED);
    assert_eq!(rig.settled(), failed(UpdateReason::Offered));
    rig.start(OFFERED);
    wait_until(|| rig.finds() == 2);
    assert_eq!(rig.settled(), failed(UpdateReason::Offered));
}

#[test]
fn a_download_that_panics_does_not_leave_the_update_running() {
    let source = FakeSource {
        panics: true,
        ..source()
    };
    let rig = Rig::idle("update-panic", source, machine());
    rig.start(OFFERED);
    assert_eq!(rig.settled(), failed(UpdateReason::Download));
}

#[test]
fn the_owner_agreeing_installs_once_and_reports_installing() {
    let rig = Rig::busy("update-agreed", source(), machine());
    rig.start(OFFERED);
    assert_eq!(rig.settled(), asking());

    let question = next_question(&rig.app);
    assert!(question.text.starts_with("One local session is running"));
    assert_eq!(rig.installs(), 0);
    question.answer(INSTALL);

    wait_until(|| rig.installs() == 1);
    assert_eq!(rig.updates.view(), view(UpdateState::Installing, 100, None));
    assert!(rig.app.state::<Arc<Quitting>>().ends());
    // Nothing starts it again, and nothing asks again.
    assert_eq!(rig.start(OFFERED), view(UpdateState::Installing, 100, None));
    assert!(asked(&rig.app).is_empty());
    assert_eq!((rig.finds(), rig.installs()), (1, 1));
}

#[test]
fn installs_without_a_question_when_nothing_is_interrupted() {
    let rig = Rig::idle("update-quiet", source(), machine());
    rig.start(OFFERED);
    wait_until(|| rig.installs() == 1);
    assert_eq!(rig.updates.view().state, UpdateState::Installing);
    assert!(asked(&rig.app).is_empty());
}

#[test]
fn install_is_never_called_unless_the_owner_agreed_after_the_download() {
    // Not now.
    let rig = Rig::busy("update-declined", source(), machine());
    rig.start(OFFERED);
    assert_eq!(rig.settled(), asking());
    next_question(&rig.app).answer("Not now");
    wait_until(|| rig.updates.view() == idle());
    assert_eq!(rig.installs(), 0);
    assert!(!rig.app.state::<Arc<Quitting>>().ends());

    // Quitting while the download runs ends the app, and the download that finishes then installs nothing.
    let (reached, steps) = sync_channel(0);
    let (go, wait) = sync_channel(0);
    let source = FakeSource {
        pace: Mutex::new(Some(Pace { reached, go: wait })),
        steps: vec![0, 100],
        ..source()
    };
    let rig = Rig::idle("update-quit", source, machine());
    rig.start(OFFERED);
    assert_eq!(steps.recv().unwrap(), 0);
    request_quit(rig.app.handle());
    go.send(()).unwrap();
    assert_eq!(steps.recv().unwrap(), 100);
    go.send(()).unwrap();
    wait_until(|| rig.updates.view() == idle());
    assert_eq!(rig.installs(), 0);
    assert!(asked(&rig.app).is_empty());
}

#[test]
fn an_install_that_fails_says_so() {
    let source = FakeSource {
        installed: Err(Failure::Install),
        ..source()
    };
    let rig = Rig::idle("update-install-fails", source, machine());
    rig.start(OFFERED);
    wait_until(|| rig.updates.view() == failed(UpdateReason::Install));
    assert_eq!(rig.installs(), 1);
}

/// After an install that failed the old app starts again, and after one that worked the new one.
/// On Windows the installer starts it with the old app's arguments, so only the note in the data
/// folder can say that the owner asked for this start, and how the install went.
#[test]
fn the_app_that_starts_after_an_install_hears_once_how_it_went() {
    for (installed, running, shown) in [
        (Ok(()), OFFERED, idle()),
        // The page there would show the update with no word about it if the app didn't hear.
        (
            Err(Failure::Install),
            "0.3.0",
            failed(UpdateReason::Install),
        ),
    ] {
        let installing = FakeSource {
            installed,
            ..source()
        };
        let rig = Rig::idle(&format!("update-note-{running}"), installing, machine());
        rig.start(OFFERED);
        wait_until(|| rig.installs() == 1);
        let start =
            || Updates::starting(Box::new(source()), Box::new(machine()), rig.note(), running);
        let (updates, after_install) = start();
        assert!(after_install);
        assert_eq!(updates.view(), shown);
        let (updates, after_install) = start();
        assert!(!after_install);
        assert_eq!(updates.view(), idle());
    }
}

#[test]
fn an_app_that_starts_after_a_failed_install_can_try_again() {
    let (app, data) = mock_app("update-after-failed-install");
    let note = InstallNote::in_folder(Some(data.clone()));
    note.write(OFFERED);
    let calls = Arc::new(Calls::default());
    let source = FakeSource {
        found: Ok(None),
        calls: Arc::clone(&calls),
        ..source()
    };
    let (updates, _) = Updates::starting(Box::new(source), Box::new(machine()), note, "0.3.0");
    let updates = Arc::new(updates);
    assert_eq!(updates.view(), failed(UpdateReason::Install));
    // The owner can ask again, as after any other failure.
    assert_eq!(
        updates.start(app.handle(), OFFERED),
        view(UpdateState::Downloading, 0, None)
    );
    wait_until(|| updates.view() == failed(UpdateReason::Offered));
    assert_eq!(calls.finds.load(Ordering::SeqCst), 1);
    fs::remove_dir_all(data).unwrap();
}

#[cfg(not(feature = "update-proof"))]
#[test]
fn the_proof_hook_does_nothing_without_the_feature() {
    let rig = Rig::idle("proof-off", source(), machine());
    proof::start_requested(&rig.updates, rig.app.handle(), Some(OFFERED.into()));
    assert_eq!(rig.updates.view(), idle());
    assert_eq!(rig.finds(), 0);
}

#[cfg(feature = "update-proof")]
#[test]
fn the_proof_hook_starts_the_update_it_is_asked_for_once() {
    let rig = Rig::idle("proof-on", source(), machine());
    proof::start_requested(&rig.updates, rig.app.handle(), Some(OFFERED.into()));
    wait_until(|| rig.installs() == 1);
    assert_eq!(rig.updates.view().state, UpdateState::Installing);
    // Asked again, it starts nothing while the first is under way.
    proof::start_requested(&rig.updates, rig.app.handle(), Some(OFFERED.into()));
    assert_eq!((rig.finds(), rig.installs()), (1, 1));
}

#[cfg(feature = "update-proof")]
#[test]
fn the_proof_hook_ignores_a_missing_or_empty_request() {
    let rig = Rig::idle("proof-nothing", source(), machine());
    proof::start_requested(&rig.updates, rig.app.handle(), None);
    proof::start_requested(&rig.updates, rig.app.handle(), Some(String::new()));
    assert_eq!(rig.updates.view(), idle());
    assert_eq!(rig.finds(), 0);
}
