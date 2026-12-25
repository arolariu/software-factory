//! The app's own settings, such as its notifications and the zoom. Their file is in the data folder and
//! outlives updates of the app, so an older or a newer version may have written it.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
};

use serde_json::{Map, Value};

use crate::storage::write_atomic;

const FILE: &str = "desktop-settings.json";
/// The copy of a file that can't be used. A newer version may still need it.
const OLD_FILE: &str = "desktop-settings.old.json";
/// Version of the file, not of the app. It stays the same when fields are added.
const VERSION: u64 = 1;
const ZOOM: &str = "zoomPercent";
const WINDOW_SIZE: &str = "windowSize";

#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub notify_waiting: bool,
    pub notify_failed: bool,
    pub notify_finished: bool,
    pub start_at_login: bool,
    pub keep_awake: bool,
    pub zoom_percent: u16,
    /// The owner knows that the app keeps running when its window closes.
    pub close_notice_shown: bool,
    /// The width and height that the next window starts with. Only Linux needs this, see `place.rs`.
    pub window_size: Option<(u32, u32)>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            notify_waiting: true,
            notify_failed: true,
            notify_finished: false,
            start_at_login: false,
            keep_awake: true,
            zoom_percent: 100,
            close_notice_shown: false,
            window_size: None,
        }
    }
}

impl Settings {
    /// Every switch, with its name in the file.
    fn switches(&mut self) -> [(&'static str, &mut bool); 6] {
        [
            ("notifyWaiting", &mut self.notify_waiting),
            ("notifyFailed", &mut self.notify_failed),
            ("notifyFinished", &mut self.notify_finished),
            ("startAtLogin", &mut self.start_at_login),
            ("keepAwake", &mut self.keep_awake),
            ("closeNoticeShown", &mut self.close_notice_shown),
        ]
    }

    /// Resets a zoom that's out of range. At 5,000% nobody could use the page to change it back.
    fn limit_zoom(&mut self) {
        if !(50..=200).contains(&self.zoom_percent) {
            self.zoom_percent = Self::default().zoom_percent;
        }
    }
}

/// What the file says.
#[derive(Clone, Default)]
struct Saved {
    settings: Settings,
    /// Fields that this version doesn't know. A newer one may have added them.
    unknown: Map<String, Value>,
}

impl Saved {
    /// A missing field has its default, because an older version may not have known it. The error can
    /// go in the log, because it never quotes the file.
    fn parse(content: &[u8]) -> Result<Self, &'static str> {
        const WRONG_TYPE: &str = "a field has the wrong type";

        let mut fields: Map<String, Value> =
            serde_json::from_slice(content).map_err(|_| "not a JSON object")?;
        if fields.remove("v").and_then(|version| version.as_u64()) != Some(VERSION) {
            return Err("another version");
        }
        let mut settings = Settings::default();
        for (name, switch) in settings.switches() {
            match fields.remove(name) {
                None => {}
                Some(Value::Bool(on)) => *switch = on,
                Some(_) => return Err(WRONG_TYPE),
            }
        }
        match fields.remove(ZOOM) {
            None => {}
            Some(Value::Number(percent)) => {
                let percent = percent.as_u64().and_then(|percent| percent.try_into().ok());
                // Zero is out of range, like everything that doesn't fit.
                settings.zoom_percent = percent.unwrap_or(0);
                settings.limit_zoom();
            }
            Some(_) => return Err(WRONG_TYPE),
        }
        if let Some(size) = fields.remove(WINDOW_SIZE) {
            settings.window_size = serde_json::from_value(size).map_err(|_| WRONG_TYPE)?;
        }
        Ok(Self {
            settings,
            unknown: fields,
        })
    }

    fn to_json(&self) -> serde_json::Result<Vec<u8>> {
        let mut settings = self.settings.clone();
        let mut fields = self.unknown.clone();
        fields.insert("v".into(), VERSION.into());
        for (name, switch) in settings.switches() {
            fields.insert(name.into(), (*switch).into());
        }
        fields.insert(ZOOM.into(), settings.zoom_percent.into());
        if let Some((width, height)) = settings.window_size {
            fields.insert(WINDOW_SIZE.into(), [width, height].as_slice().into());
        }
        serde_json::to_vec(&fields)
    }
}

/// Reads the file. None if there isn't one. The error says why it can't be in use, and never quotes it.
fn find(path: &Path) -> Result<Option<Saved>, String> {
    let content = read(path).map_err(|error| format!("can't be read: {error}"))?;
    content
        .map(|content| Saved::parse(&content))
        .transpose()
        .map_err(|reason| format!("can't be used: {reason}"))
}

/// None if there's no file. Without its folder nobody can tell, because that may be on a drive that
/// isn't there yet. So that's an error.
fn read(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let has_folder = || path.parent().is_some_and(Path::is_dir);
    match fs::read(path) {
        Ok(content) => Ok(Some(content)),
        Err(error) if error.kind() == io::ErrorKind::NotFound && has_folder() => Ok(None),
        Err(error) => Err(error),
    }
}

/// Looks at the file, so that a change never replaces choices it hasn't seen. If there's one that
/// can't be used, this keeps a copy beside it.
fn read_before_change(path: &Path) -> io::Result<Option<Saved>> {
    let Some(content) = read(path)? else {
        return Ok(None);
    };
    match Saved::parse(&content) {
        Ok(saved) => Ok(Some(saved)),
        Err(reason) => {
            write_atomic(&path.with_file_name(OLD_FILE), &content)?;
            log::warn!("The settings file can't be used ({reason}). It's kept as {OLD_FILE}.");
            Ok(None)
        }
    }
}

/// The settings in memory, and their file. Each has its own lock, so that asking for a setting never
/// waits for the disk.
pub struct SettingsStore {
    /// The file's path. Whoever reads or writes the file holds this until they're done, so only one
    /// change happens at a time.
    file: Mutex<PathBuf>,
    /// What came of the file: its content, None if there was none, or why it isn't in use. This is
    /// held only to copy or replace it.
    found: Mutex<Result<Option<Saved>, String>>,
    /// What applies while the file isn't in use.
    assumed: Mutex<Settings>,
}

impl SettingsStore {
    /// Reads the file if it can, and never changes it. The data folder needn't be there yet.
    pub fn open(data_dir: &Path) -> Self {
        let path = data_dir.join(FILE);
        let found = Mutex::new(find(&path));
        Self {
            file: Mutex::new(path),
            found,
            assumed: Mutex::default(),
        }
    }

    /// The owner's choices, or what the app assumes if their file isn't in use: the defaults, unless it
    /// knows better. The window's thread can ask, because this never waits for the disk.
    pub fn get(&self) -> Settings {
        self.current().settings
    }

    /// Changes what applies while the owner's file isn't in use, and leaves the file alone.
    pub fn assume(&self, edit: impl FnOnce(&mut Settings)) {
        edit(&mut self.assumed());
    }

    /// Remembers something that the owner didn't choose. Only a choice of theirs replaces a file that
    /// can't be used, so until then it's only kept in memory.
    pub fn note(&self, edit: impl FnOnce(&mut Settings)) -> io::Result<()> {
        if self.problem().is_some() {
            self.assume(edit);
            return Ok(());
        }
        self.change(edit).map(drop)
    }

    /// Why the owner's file isn't in use: it couldn't be read, or its content can't be used. The
    /// defaults aren't the owner's choice then. None if it's in use, or if the data folder has none.
    pub fn problem(&self) -> Option<String> {
        self.found().as_ref().err().cloned()
    }

    /// Reads the file again, unless it's in use. It may only have been locked, or the data folder came
    /// later. The app does this whenever a server is ready, and when the owner tries again on the start
    /// screen. A change always reads the file first.
    pub fn read_again(&self) {
        let file = self.file();
        if self.in_use().is_none() {
            let found = find(&file);
            *self.found() = found;
        }
    }

    /// Changes the settings, in the file first, and returns them. If the file can't be saved, or not
    /// even read, nothing changes. Other changes wait, so `edit` must not make one.
    pub fn change(&self, edit: impl FnOnce(&mut Settings)) -> io::Result<Settings> {
        let file = self.file();
        if let Some(found) = read_before_change(&file)? {
            *self.found() = Ok(Some(found));
        }
        // If the file is gone or can't be used, what the app remembers still counts.
        let mut next = self.current();
        edit(&mut next.settings);
        next.settings.limit_zoom();
        write_atomic(&file, &next.to_json()?)?;
        let settings = next.settings.clone();
        *self.found() = Ok(Some(next));
        Ok(settings)
    }

    fn current(&self) -> Saved {
        self.in_use().unwrap_or_else(|| Saved {
            settings: self.assumed().clone(),
            ..Saved::default()
        })
    }

    fn in_use(&self) -> Option<Saved> {
        self.found().as_ref().ok().cloned().flatten()
    }

    fn file(&self) -> MutexGuard<'_, PathBuf> {
        // If `edit` panics, nothing has changed yet.
        self.file.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn assumed(&self) -> MutexGuard<'_, Settings> {
        // If `edit` panics, each setting still has a value.
        self.assumed.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn found(&self) -> MutexGuard<'_, Result<Option<Saved>, String>> {
        // Nothing panics while it holds the lock.
        self.found.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::mpsc, thread, time::Duration};

    use serde_json::json;

    use super::*;
    use crate::proxy::tests::temp_dir;

    /// A data folder that goes when its test ends.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            Self(temp_dir(name))
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn file(&self) -> PathBuf {
            self.0.join("desktop-settings.json")
        }

        fn old_file(&self) -> PathBuf {
            self.0.join("desktop-settings.old.json")
        }

        fn write(&self, text: &str) {
            fs::write(self.file(), text).unwrap();
        }

        fn read(&self) -> String {
            fs::read_to_string(self.file()).unwrap()
        }

        fn read_old(&self) -> String {
            fs::read_to_string(self.old_file()).unwrap()
        }

        fn saved(&self) -> Value {
            serde_json::from_str(&self.read()).unwrap()
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_note_replaces_no_file_that_cannot_be_used() {
        let folder = Folder::new("note");
        let shown = |settings: &mut Settings| settings.close_notice_shown = true;
        for content in ["{broken", r#"{"v":1}"#] {
            folder.write(content);
            let store = SettingsStore::open(folder.path());
            store.note(shown).unwrap();
            assert!(store.get().close_notice_shown);
        }
        assert!(SettingsStore::open(folder.path()).get().close_notice_shown);
        assert!(!folder.old_file().exists());
    }

    /// The defaults aren't the owner's choice. What the system knows about it must not get lost with a
    /// file that can't be used.
    #[test]
    fn what_the_app_assumes_goes_into_the_file_that_replaces_an_unusable_one() {
        let folder = Folder::new("assumed");
        folder.write("not a file of ours");
        let settings = SettingsStore::open(folder.path());
        settings.assume(|settings| settings.start_at_login = true);
        assert!(settings.get().start_at_login);
        assert!(settings.problem().is_some());
        assert_eq!(folder.read(), "not a file of ours");
        settings
            .change(|settings| settings.zoom_percent = 110)
            .unwrap();
        let settings = SettingsStore::open(folder.path()).get();
        assert_eq!(
            (settings.start_at_login, settings.zoom_percent),
            (true, 110)
        );
    }

    #[test]
    fn starts_with_the_agreed_choices() {
        let folder = Folder::new("first");
        let store = SettingsStore::open(folder.path());
        assert_eq!(store.problem(), None);
        let settings = store.get();
        assert!(settings.notify_waiting && settings.notify_failed && settings.keep_awake);
        assert!(
            !settings.notify_finished && !settings.start_at_login && !settings.close_notice_shown
        );
        assert_eq!(settings.zoom_percent, 100);
    }

    #[test]
    fn every_choice_survives_a_restart() {
        let folder = Folder::new("restart");
        let chosen = Settings {
            notify_waiting: false,
            notify_failed: false,
            notify_finished: true,
            start_at_login: true,
            keep_awake: false,
            zoom_percent: 150,
            close_notice_shown: true,
            window_size: Some((1280, 840)),
        };
        let store = SettingsStore::open(folder.path());
        let changed = store.change(|settings| *settings = chosen.clone()).unwrap();
        assert_eq!(changed, chosen);
        assert_eq!(store.get(), chosen);
        assert_eq!(SettingsStore::open(folder.path()).get(), chosen);
        assert_eq!(
            folder.saved(),
            json!({
                "v": 1,
                "notifyWaiting": false,
                "notifyFailed": false,
                "notifyFinished": true,
                "startAtLogin": true,
                "keepAwake": false,
                "zoomPercent": 150,
                "closeNoticeShown": true,
                "windowSize": [1280, 840],
            })
        );
    }

    #[test]
    fn keeps_fields_it_does_not_know() {
        let folder = Folder::new("unknown");
        folder.write(r#"{"v":1,"notifyWaiting":false,"theme":"dark"}"#);
        SettingsStore::open(folder.path())
            .change(|settings| settings.keep_awake = false)
            .unwrap();
        let saved = folder.saved();
        assert_eq!(
            (
                &saved["theme"],
                &saved["notifyWaiting"],
                &saved["keepAwake"]
            ),
            (&json!("dark"), &json!(false), &json!(false))
        );
        assert_eq!(saved["v"], 1);
    }

    #[test]
    fn a_file_from_an_older_version_still_counts() {
        let folder = Folder::new("older");
        folder.write(r#"{"v":1,"notifyFinished":true}"#);
        let expected = Settings {
            notify_finished: true,
            ..Settings::default()
        };
        assert_eq!(SettingsStore::open(folder.path()).get(), expected);
    }

    #[test]
    fn a_zoom_out_of_range_counts_as_none() {
        let folder = Folder::new("zoom");
        for (written, zoom) in [
            ("50", 50),
            ("200", 200),
            ("49", 100),
            ("201", 100),
            ("5000", 100),
            // Too large for the field, below zero, and between two steps.
            ("70000", 100),
            ("-75", 100),
            ("110.5", 100),
        ] {
            folder.write(&format!(
                r#"{{"v":1,"keepAwake":false,"zoomPercent":{written}}}"#
            ));
            let settings = SettingsStore::open(folder.path()).get();
            assert_eq!(settings.zoom_percent, zoom, "{written}");
            assert!(!settings.keep_awake, "the rest of the file still counts");
        }

        let store = SettingsStore::open(folder.path());
        for (chosen, zoom) in [(200, 200), (500, 100), (50, 50), (0, 100)] {
            let settings = store
                .change(|settings| settings.zoom_percent = chosen)
                .unwrap();
            assert_eq!(settings.zoom_percent, zoom, "{chosen}");
            assert_eq!(store.get().zoom_percent, zoom, "{chosen}");
            assert_eq!(folder.saved()["zoomPercent"], zoom, "{chosen}");
        }
    }

    #[test]
    fn sets_aside_a_file_it_cannot_read() {
        let folder = Folder::new("unusable");
        let (not_json, version, wrong_type) = (
            "can't be used: not a JSON object",
            "can't be used: another version",
            "can't be used: a field has the wrong type",
        );
        for (text, problem) in [
            ("not json", not_json),
            (r#"{"v":2,"notifyWaiting":false}"#, version),
            (r#"{"v":1,"notifyWaiting":"no"}"#, wrong_type),
            ("", not_json),
            ("[]", not_json),
            (r#"{"notifyWaiting":false}"#, version),
            (
                r#"{"v":1,"notifyWaiting":false,"keepAwake":null}"#,
                wrong_type,
            ),
            (
                r#"{"v":1,"notifyWaiting":false,"zoomPercent":"90"}"#,
                wrong_type,
            ),
        ] {
            folder.write(text);
            let store = SettingsStore::open(folder.path());
            assert!(store.get().notify_waiting, "{text}");
            assert_eq!(store.problem().as_deref(), Some(problem), "{text}");
            assert_eq!(folder.read(), text, "opening must not touch the file");
            store
                .change(|settings| settings.notify_failed = false)
                .unwrap();
            assert_eq!(store.problem(), None, "{text}");
            assert_eq!(folder.read_old(), text);
            let expected = Settings {
                notify_failed: false,
                ..Settings::default()
            };
            assert_eq!(SettingsStore::open(folder.path()).get(), expected, "{text}");
        }

        // Windows PowerShell saves text as UTF-16.
        let content = b"\xff\xfe{\0}\0";
        fs::write(folder.file(), content).unwrap();
        SettingsStore::open(folder.path())
            .change(|settings| settings.notify_failed = false)
            .unwrap();
        assert_eq!(fs::read(folder.old_file()).unwrap(), content);
    }

    #[test]
    fn a_change_that_cannot_be_saved_changes_nothing() {
        let folder = Folder::new("unsaved");
        let in_the_way = folder.path().join("desktop-settings.json.tmp");
        fs::create_dir(&in_the_way).unwrap();
        let store = SettingsStore::open(folder.path());
        let change = || store.change(|settings| settings.keep_awake = false);
        assert!(change().is_err());
        assert!(store.get().keep_awake);

        // A newer version still finds its own file, whether the new one or the copy can't be saved.
        let newer = r#"{"v":2,"notifyWaiting":false}"#;
        folder.write(newer);
        assert!(change().is_err());
        assert_eq!(folder.read(), newer);
        fs::remove_dir(in_the_way).unwrap();
        fs::remove_file(folder.old_file()).unwrap();
        fs::create_dir(folder.old_file()).unwrap();
        assert!(change().is_err());
        assert_eq!(folder.read(), newer);
    }

    #[test]
    fn a_change_starts_from_what_the_file_says_by_then() {
        let folder = Folder::new("edited");
        let store = SettingsStore::open(folder.path());
        store
            .change(|settings| settings.keep_awake = false)
            .unwrap();
        // The owner edits the file while the app runs, and deletes it later.
        folder.write(r#"{"v":1,"keepAwake":false,"notifyWaiting":false,"theme":"dark"}"#);
        for finished in [true, false] {
            let settings = store
                .change(|settings| settings.notify_finished = finished)
                .unwrap();
            let expected = Settings {
                notify_waiting: false,
                notify_finished: finished,
                keep_awake: false,
                ..Settings::default()
            };
            assert_eq!(settings, expected);
            assert_eq!(folder.saved()["theme"], "dark");
            fs::remove_file(folder.file()).unwrap();
        }
    }

    #[test]
    fn a_setting_can_be_read_while_another_one_changes() {
        let folder = Folder::new("meanwhile");
        let store = SettingsStore::open(folder.path());
        let (report, is_kept_awake) = mpsc::channel();
        thread::scope(|scope| {
            store
                .change(|settings| {
                    settings.keep_awake = false;
                    scope.spawn(|| report.send(store.get().keep_awake));
                    // Nothing is saved yet, so it's still the old one.
                    let answer = is_kept_awake.recv_timeout(Duration::from_secs(30));
                    assert_eq!(answer, Ok(true));
                })
                .unwrap();
        });
        assert!(!store.get().keep_awake);
    }

    /// Keeps the file from being read, though not from being replaced. Returns what ends that.
    #[cfg(windows)]
    fn lock(file: PathBuf) -> impl FnOnce() {
        use std::os::windows::fs::OpenOptionsExt as _;

        const FILE_SHARE_DELETE: u32 = 4;
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_DELETE)
            .open(file)
            .unwrap();
        move || drop(held)
    }

    /// Permissions wouldn't do here, because root can read everything. A link to itself can't be read
    /// by anybody.
    #[cfg(unix)]
    fn lock(file: PathBuf) -> impl FnOnce() {
        let aside = file.with_extension("aside");
        fs::rename(&file, &aside).unwrap();
        std::os::unix::fs::symlink(&file, &file).unwrap();
        move || fs::rename(aside, file).unwrap()
    }

    #[test]
    fn a_file_that_cannot_be_read_right_now_is_not_missing() {
        let folder = Folder::new("locked");
        let text = r#"{"v":1,"notifyWaiting":false}"#;
        folder.write(text);
        let unlock = lock(folder.file());
        let stores = [(); 2].map(|()| SettingsStore::open(folder.path()));
        for store in &stores {
            assert_eq!(store.get(), Settings::default());
            let problem = store.problem().unwrap();
            assert!(problem.starts_with("can't be read: "), "{problem}");
            store.read_again();
            assert_eq!(store.problem(), Some(problem));
            assert!(
                store
                    .change(|settings| settings.keep_awake = false)
                    .is_err()
            );
        }
        unlock();
        assert_eq!(folder.read(), text);
        assert!(!folder.old_file().exists());

        // Asking for a setting doesn't look at the file. Reading again does, and so does a change.
        let [again, changed] = stores;
        assert!(again.get().notify_waiting);
        again.read_again();
        assert!(!again.get().notify_waiting);
        assert_eq!(again.problem(), None);
        let settings = changed
            .change(|settings| settings.keep_awake = false)
            .unwrap();
        assert!(!settings.notify_waiting && !settings.keep_awake);
        assert_eq!(changed.problem(), None);
        assert_eq!(folder.saved()["notifyWaiting"], false);

        // Once the file is in use, it can be locked again without any harm.
        let unlock = lock(folder.file());
        changed.read_again();
        assert!(!changed.get().notify_waiting);
        assert_eq!(changed.problem(), None);
        unlock();
    }

    #[test]
    fn what_a_change_has_read_counts_even_if_it_cannot_be_saved() {
        let folder = Folder::new("read-only-once");
        folder.write(r#"{"v":1,"notifyWaiting":false}"#);
        let unlock = lock(folder.file());
        let store = SettingsStore::open(folder.path());
        unlock();
        fs::create_dir(folder.path().join("desktop-settings.json.tmp")).unwrap();
        assert!(
            store
                .change(|settings| settings.keep_awake = false)
                .is_err()
        );
        let expected = Settings {
            notify_waiting: false,
            ..Settings::default()
        };
        assert_eq!(store.get(), expected);
        assert_eq!(store.problem(), None);
    }

    #[test]
    fn works_once_the_data_folder_is_there() {
        let folder = Folder::new("later");
        let data = folder.path().join("data");
        let [first, again, changed] = [(); 3].map(|()| SettingsStore::open(&data));
        // Nobody can tell what would be in it.
        assert!(first.problem().unwrap().starts_with("can't be read: "));
        assert!(
            first
                .change(|settings| settings.notify_finished = true)
                .is_err()
        );
        assert!(!first.get().notify_finished);

        fs::create_dir(&data).unwrap();
        first.read_again();
        assert_eq!(first.problem(), None);
        first
            .change(|settings| settings.notify_finished = true)
            .unwrap();
        // For the others, the folder came with a file in it.
        again.read_again();
        assert!(again.get().notify_finished);
        let settings = changed
            .change(|settings| settings.keep_awake = false)
            .unwrap();
        assert!(settings.notify_finished && !settings.keep_awake);
    }

    #[test]
    fn changes_from_several_threads_all_count() {
        let folder = Folder::new("threads");
        let store = SettingsStore::open(folder.path());
        thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| store.change(|settings| settings.zoom_percent += 1).unwrap());
            }
        });
        assert_eq!(store.get().zoom_percent, 108);
        assert_eq!(folder.saved()["zoomPercent"], 108);
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_the_files() {
        use std::os::unix::fs::PermissionsExt as _;

        let folder = Folder::new("mode");
        folder.write("not json");
        SettingsStore::open(folder.path())
            .change(|settings| settings.keep_awake = false)
            .unwrap();
        for file in [folder.file(), folder.old_file()] {
            let mode = fs::metadata(file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
