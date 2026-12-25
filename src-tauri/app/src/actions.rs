//! Does what the server approved. The page asked for it, but gets only the result.

use std::{
    mem,
    path::{Path, PathBuf},
    sync::Arc,
};

use factory_desktop_protocol::{Action, Reply, Reveal, SettingsChange, SettingsView, UpdateStart};
use tauri::{AppHandle, Manager as _, Runtime};

use crate::{
    awake, logging, login,
    saved::SavedFiles,
    settings::{Settings, SettingsStore},
    update::Updates,
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ActionError {
    NotFound,
    Failed,
}

/// What an action does to this computer. Each says whether it worked. The tests have their own.
pub trait System {
    fn open_folder(&self, folder: &Path) -> bool;

    /// Shows a file in its folder, without opening it.
    fn show_file(&self, file: &Path) -> bool;

    /// Lets the system start the app at sign-in, or no longer.
    fn start_at_login(&self, wanted: bool) -> bool;
}

pub fn perform<R: Runtime>(
    app: &AppHandle<R>,
    action: Action,
    system: &impl System,
) -> Result<Reply, ActionError> {
    let done = |worked: bool| worked.then_some(Reply::Done {}).ok_or(ActionError::Failed);
    match action {
        Action::SettingsRead {} => {
            let settings = settings_of(app)?;
            // The file may have been locked earlier. The defaults aren't what the owner chose then.
            settings.read_again();
            view(app, &settings.get())
        }
        Action::SettingsWrite(change) => {
            let store = settings_of(app)?;
            let settings = change_settings(&store, &change, system)?;
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || awake::follow(&handle));
            view(app, &settings)
        }
        Action::Reveal(Reveal::Saved { id }) => {
            let file = app.state::<Arc<SavedFiles>>().path(&id);
            let file = file.filter(|file| file.is_file());
            done(system.show_file(&file.ok_or(ActionError::NotFound)?))
        }
        Action::Reveal(what) => {
            let folder = folder_of(app, what)?;
            // Never a file, because opening one would run it.
            if !folder.is_dir() {
                return Err(ActionError::NotFound);
            }
            done(system.open_folder(&folder))
        }
        Action::UpdateRead {} => Ok(Reply::Update(updates_of(app)?.view())),
        Action::UpdateStart(UpdateStart { version }) => {
            Ok(Reply::Update(updates_of(app)?.start(app, &version)))
        }
    }
}

fn folder_of<R: Runtime>(app: &AppHandle<R>, what: Reveal) -> Result<PathBuf, ActionError> {
    match what {
        Reveal::Workspace { path } => {
            let folder = PathBuf::from(path);
            // An agent works there, and could put a link in its place. On macOS a program is a folder
            // too, so that could start one.
            if folder.is_symlink() {
                return Err(ActionError::NotFound);
            }
            Ok(folder)
        }
        Reveal::Saved { .. } => Err(ActionError::NotFound),
        Reveal::Data {} => data_folder(app),
        Reveal::Logs {} => logging::folder_to_show(&data_folder(app)?).ok_or(ActionError::NotFound),
    }
}

fn data_folder<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, ActionError> {
    let data = app.path().app_local_data_dir();
    data.map_err(|_| ActionError::Failed)
}

fn settings_of<R: Runtime>(app: &AppHandle<R>) -> Result<Arc<SettingsStore>, ActionError> {
    let settings = app.try_state::<Arc<SettingsStore>>();
    settings
        .map(|settings| Arc::clone(&settings))
        .ok_or(ActionError::Failed)
}

fn updates_of<R: Runtime>(app: &AppHandle<R>) -> Result<Arc<Updates>, ActionError> {
    let updates = app.try_state::<Arc<Updates>>();
    updates
        .map(|updates| Arc::clone(&updates))
        .ok_or(ActionError::Failed)
}

fn view<R: Runtime>(app: &AppHandle<R>, settings: &Settings) -> Result<Reply, ActionError> {
    Ok(Reply::Settings(SettingsView {
        notify_waiting: settings.notify_waiting,
        notify_failed: settings.notify_failed,
        notify_finished: settings.notify_finished,
        start_at_login: settings.start_at_login,
        keep_awake: settings.keep_awake,
        version: app.package_info().version.to_string(),
        data_folder: data_folder(app)?.to_string_lossy().into_owned(),
    }))
}

/// Makes the whole change or nothing of it.
fn change_settings(
    settings: &SettingsStore,
    change: &SettingsChange,
    system: &impl System,
) -> Result<Settings, ActionError> {
    let _turn = change.start_at_login.map(|_| login::turn());
    let mut before = change.clone();
    let after = save(settings, |settings| before = exchange(settings, change))?;
    if let Some(wanted) = change.start_at_login
        && !system.start_at_login(wanted)
    {
        save(settings, |settings| {
            exchange(settings, &before);
        })?;
        return Err(ActionError::Failed);
    }
    Ok(after)
}

/// Changes the settings. If that fails, the log says why.
pub fn save(
    settings: &SettingsStore,
    edit: impl FnOnce(&mut Settings),
) -> Result<Settings, ActionError> {
    settings.change(edit).map_err(|error| {
        log::warn!("The app can't save its settings: {error}.");
        ActionError::Failed
    })
}

/// Puts the new values in, and returns the ones they replace.
fn exchange(settings: &mut Settings, change: &SettingsChange) -> SettingsChange {
    let put = |switch: &mut bool, wanted: Option<bool>| wanted.map(|on| mem::replace(switch, on));
    SettingsChange {
        notify_waiting: put(&mut settings.notify_waiting, change.notify_waiting),
        notify_failed: put(&mut settings.notify_failed, change.notify_failed),
        notify_finished: put(&mut settings.notify_finished, change.notify_finished),
        start_at_login: put(&mut settings.start_at_login, change.start_at_login),
        keep_awake: put(&mut settings.keep_awake, change.keep_awake),
    }
}

#[cfg(test)]
mod tests;
