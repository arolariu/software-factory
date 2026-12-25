use std::{
    cell::{Cell, RefCell},
    fs,
    path::PathBuf,
    sync::Arc,
};

use factory_desktop_protocol::{
    PageEvent, Reveal, SettingsChange, SettingsView, UpdateStart, UpdateState, UpdateView,
};
use serde_json::{Value, json};
use tauri::{App, test::MockRuntime};

use super::*;
use crate::{
    saved::SavedFiles,
    settings::SettingsStore,
    status::{Phase, StatusBoard, tests::with_local_sessions},
    tests::{mock_app, wait_until},
    update::tests::offering,
};

const NOTHING: SettingsChange = SettingsChange {
    notify_waiting: None,
    notify_failed: None,
    notify_finished: None,
    start_at_login: None,
    keep_awake: None,
};

/// An app with a settings file of its own. It notes what an action would do to this computer.
struct Desk {
    app: App<MockRuntime>,
    data: PathBuf,
    opened: RefCell<Vec<PathBuf>>,
    shown: RefCell<Vec<PathBuf>>,
    registered: RefCell<Vec<bool>>,
    /// Whether the system does what the app asks.
    works: Cell<bool>,
}

impl Desk {
    fn new(name: &str) -> Self {
        let (app, root) = mock_app(name);
        let data = app.path().app_local_data_dir().unwrap();
        assert!(data.starts_with(root));
        fs::create_dir_all(&data).unwrap();
        app.manage(Arc::new(SettingsStore::open(&data)));
        app.manage(Arc::new(offering("0.4.0")));
        Self {
            app,
            data,
            opened: RefCell::default(),
            shown: RefCell::default(),
            registered: RefCell::default(),
            works: Cell::new(true),
        }
    }

    fn perform(&self, action: Action) -> Result<Reply, ActionError> {
        perform(self.app.handle(), action, self)
    }

    fn reveal(&self, what: Reveal) -> Result<Reply, ActionError> {
        self.perform(Action::Reveal(what))
    }

    fn settings(&self, action: Action) -> SettingsView {
        match self.perform(action) {
            Ok(Reply::Settings(settings)) => settings,
            other => panic!("not the settings: {other:?}"),
        }
    }

    fn file(&self) -> PathBuf {
        self.data.join("desktop-settings.json")
    }

    /// A local session runs, so an update has to ask before it installs, and waits for the answer.
    fn run_a_session(&self) {
        let board = self.app.state::<Arc<StatusBoard>>();
        board.set_phase(Phase::Running);
        board.set_status(with_local_sessions(1));
    }

    fn saved(&self) -> Value {
        serde_json::from_slice(&fs::read(self.file()).unwrap()).unwrap()
    }
}

impl System for Desk {
    fn open_folder(&self, folder: &Path) -> bool {
        self.opened.borrow_mut().push(folder.to_owned());
        self.works.get()
    }

    fn show_file(&self, file: &Path) -> bool {
        self.shown.borrow_mut().push(file.to_owned());
        self.works.get()
    }

    fn start_at_login(&self, wanted: bool) -> bool {
        self.registered.borrow_mut().push(wanted);
        self.works.get()
    }
}

impl Drop for Desk {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.data);
    }
}

#[test]
fn reads_the_settings_with_the_version_and_the_data_folder() {
    let desk = Desk::new("read-settings");
    // The store looked at the file before the owner's choices were in it.
    fs::write(
        desk.file(),
        r#"{"v":1,"notifyFinished":true,"keepAwake":false}"#,
    )
    .unwrap();
    let settings = desk.settings(Action::SettingsRead {});
    assert!(settings.notify_waiting && settings.notify_failed && settings.notify_finished);
    assert!(!settings.start_at_login && !settings.keep_awake);
    assert_eq!(
        settings.version,
        desk.app.package_info().version.to_string()
    );
    assert_eq!(settings.data_folder, desk.data.to_str().unwrap());
}

#[test]
fn changes_only_the_named_settings() {
    let desk = Desk::new("change-settings");
    let settings = desk.settings(Action::SettingsWrite(SettingsChange {
        notify_finished: Some(true),
        keep_awake: Some(false),
        ..NOTHING
    }));
    assert!(settings.notify_waiting && settings.notify_failed && settings.notify_finished);
    assert!(!settings.start_at_login && !settings.keep_awake);
    assert_eq!(desk.saved()["notifyFinished"], json!(true));
    assert_eq!(desk.saved()["keepAwake"], json!(false));
    // The system has nothing to do with these.
    assert!(desk.registered.borrow().is_empty());
}

#[test]
fn starting_at_sign_in_is_up_to_the_system() {
    let desk = Desk::new("sign-in");
    for wanted in [true, false] {
        let settings = desk.settings(Action::SettingsWrite(SettingsChange {
            start_at_login: Some(wanted),
            ..NOTHING
        }));
        assert_eq!(settings.start_at_login, wanted);
        assert_eq!(desk.saved()["startAtLogin"], json!(wanted));
    }
    assert_eq!(*desk.registered.borrow(), [true, false]);
}

#[test]
fn a_change_that_the_system_refuses_changes_nothing() {
    let desk = Desk::new("refused-sign-in");
    desk.works.set(false);
    let change = Action::SettingsWrite(SettingsChange {
        start_at_login: Some(true),
        notify_failed: Some(false),
        ..NOTHING
    });
    assert_eq!(desk.perform(change), Err(ActionError::Failed));
    assert_eq!(*desk.registered.borrow(), [true]);
    let settings = desk.settings(Action::SettingsRead {});
    assert!(!settings.start_at_login && settings.notify_failed);
    assert_eq!(desk.saved()["startAtLogin"], json!(false));
    assert_eq!(desk.saved()["notifyFailed"], json!(true));
}

#[test]
fn a_change_that_cannot_be_saved_never_gets_to_the_system() {
    let desk = Desk::new("unsaved-settings");
    // Nothing can replace a folder that has something in it.
    fs::create_dir_all(desk.file().join("in-the-way")).unwrap();
    let change = Action::SettingsWrite(SettingsChange {
        start_at_login: Some(true),
        ..NOTHING
    });
    assert_eq!(desk.perform(change), Err(ActionError::Failed));
    assert!(desk.registered.borrow().is_empty());
}

#[test]
fn shows_the_folders() {
    let desk = Desk::new("show-folders");
    let workspace = desk.data.join("workspaces").join("r1");
    fs::create_dir_all(&workspace).unwrap();
    let path = workspace.to_str().unwrap().to_owned();
    for what in [Reveal::Workspace { path }, Reveal::Data {}, Reveal::Logs {}] {
        assert_eq!(desk.reveal(what), Ok(Reply::Done {}));
    }
    // The log's folder is new here.
    let logs = desk.data.join("telemetry");
    assert_eq!(*desk.opened.borrow(), [workspace, desk.data.clone(), logs]);

    desk.works.set(false);
    assert_eq!(desk.reveal(Reveal::Data {}), Err(ActionError::Failed));
}

/// Opening a file would run it.
#[test]
fn opens_nothing_but_folders() {
    let desk = Desk::new("only-folders");
    let program = desk.data.join("setup.cmd");
    fs::write(&program, "exit").unwrap();
    let missing = desk.data.join("missing");
    for path in [program, missing] {
        let path = path.to_str().unwrap().to_owned();
        assert_eq!(
            desk.reveal(Reveal::Workspace { path }),
            Err(ActionError::NotFound)
        );
    }
    assert!(desk.opened.borrow().is_empty());
}

#[test]
fn shows_a_saved_file_in_its_folder() {
    let desk = Desk::new("show-saved");
    let address = "blob:http://127.0.0.1:27419/1".parse().unwrap();
    let files = desk.app.state::<Arc<SavedFiles>>();
    let path = files.requested(&address, Path::new("insights.csv"), &desk.data);
    let Some(PageEvent::Saved { id, .. }) = files.finished(&address, true) else {
        panic!("not saved");
    };
    let reveal = |id: &str| desk.reveal(Reveal::Saved { id: id.to_owned() });
    // The owner moved it.
    assert_eq!(reveal(&id), Err(ActionError::NotFound));
    fs::write(&path, "a,b").unwrap();
    assert_eq!(reveal(&id), Ok(Reply::Done {}));
    assert_eq!(reveal("guess"), Err(ActionError::NotFound));
    assert_eq!(*desk.shown.borrow(), [path]);
    // Never opened, because that would run it.
    assert!(desk.opened.borrow().is_empty());
}

/// An agent works in the folder, and could put a link in its place. On macOS, a program is a folder too.
#[cfg(unix)]
#[test]
fn does_not_follow_a_link_out_of_the_workspace() {
    let desk = Desk::new("linked-workspace");
    let link = desk.data.join("r1");
    std::os::unix::fs::symlink("/", &link).unwrap();
    let path = link.to_str().unwrap().to_owned();
    assert_eq!(
        desk.reveal(Reveal::Workspace { path }),
        Err(ActionError::NotFound)
    );
    assert!(desk.opened.borrow().is_empty());
}

fn update_of(reply: Result<Reply, ActionError>) -> UpdateView {
    match reply {
        Ok(Reply::Update(update)) => update,
        other => panic!("not an update: {other:?}"),
    }
}

#[test]
fn reads_and_starts_the_update() {
    let desk = Desk::new("update");
    desk.run_a_session();
    let waiting = update_of(desk.perform(Action::UpdateRead {}));
    assert_eq!(waiting.state, UpdateState::Idle);
    assert_eq!(waiting.reason, None);

    let start = Action::UpdateStart(UpdateStart {
        version: "0.4.0".into(),
    });
    let started = update_of(desk.perform(start));
    assert_eq!(started.state, UpdateState::Downloading);
    wait_until(|| update_of(desk.perform(Action::UpdateRead {})).state == UpdateState::Asking);
    assert_eq!(update_of(desk.perform(Action::UpdateRead {})).percent, 100);
}

#[test]
fn starts_only_the_version_it_was_given() {
    let desk = Desk::new("update-other-version");
    let start = Action::UpdateStart(UpdateStart {
        version: "0.9.0".into(),
    });
    update_of(desk.perform(start));
    wait_until(|| update_of(desk.perform(Action::UpdateRead {})).state == UpdateState::Failed);
}
