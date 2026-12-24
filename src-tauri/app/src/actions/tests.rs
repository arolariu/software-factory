use std::{
    cell::{Cell, RefCell},
    fs,
    path::PathBuf,
    sync::Arc,
};

use factory_desktop_protocol::{Reveal, SettingsChange, SettingsView};
use serde_json::{Value, json};
use tauri::{App, Manager as _, test::MockRuntime};

use super::*;
use crate::{settings::SettingsStore, tests::mock_app};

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
        Self {
            app,
            data,
            opened: RefCell::default(),
            registered: RefCell::default(),
            works: Cell::new(true),
        }
    }

    fn perform(&self, action: Action) -> Result<Reply, ActionError> {
        perform(
            self.app.handle(),
            action,
            |folder| {
                self.opened.borrow_mut().push(folder.to_owned());
                self.works.get()
            },
            |wanted| {
                self.registered.borrow_mut().push(wanted);
                self.works.get()
            },
        )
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

    fn saved(&self) -> Value {
        serde_json::from_slice(&fs::read(self.file()).unwrap()).unwrap()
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
    // Nothing is saved from the page yet.
    let id = "1".to_owned();
    assert_eq!(
        desk.reveal(Reveal::Saved { id }),
        Err(ActionError::NotFound)
    );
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
