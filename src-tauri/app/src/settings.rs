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
}

/// What the file says.
#[derive(Clone, Default)]
struct Saved {
    settings: Settings,
    /// Fields that this version doesn't know. A newer one may have added them.
    unknown: Map<String, Value>,
}

impl Saved {
    /// None if there's no file, or none that can be used right now.
    fn find(path: &Path) -> Option<Self> {
        Self::parse(&fs::read(path).ok()?).ok()
    }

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
                // At 5,000% nobody could use the page to change it back.
                if let Some(percent @ 50..=200) = percent.as_u64() {
                    settings.zoom_percent = percent as u16;
                }
            }
            Some(_) => return Err(WRONG_TYPE),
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
        serde_json::to_vec(&fields)
    }
}

pub struct SettingsStore {
    path: PathBuf,
    /// None until there's a file that can be used.
    saved: Mutex<Option<Saved>>,
}

impl SettingsStore {
    /// Reads the file if it can, and never changes it. The data folder needn't be there yet.
    pub fn open(data_dir: &Path) -> Self {
        let path = data_dir.join(FILE);
        let saved = Mutex::new(Saved::find(&path));
        Self { path, saved }
    }

    /// The owner's choices, or the defaults until there's a file that can be used.
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "nothing depends on a setting yet")
    )]
    pub fn get(&self) -> Settings {
        let mut saved = self.saved();
        if saved.is_none() {
            // Something may have locked the file, or the data folder came after the app started.
            *saved = Saved::find(&self.path);
        }
        saved.clone().unwrap_or_default().settings
    }

    /// Changes the settings, in the file first, and returns them. If the file can't be saved, or not
    /// even read, nothing changes. Every other call waits, so `edit` must not use the store.
    #[cfg_attr(not(test), expect(dead_code, reason = "nothing changes a setting yet"))]
    pub fn change(&self, edit: impl FnOnce(&mut Settings)) -> io::Result<Settings> {
        let mut saved = self.saved();
        // If the file is gone or can't be used, what the app remembers still counts.
        let mut next = self
            .read_before_change()?
            .or_else(|| saved.clone())
            .unwrap_or_default();
        edit(&mut next.settings);
        write_atomic(&self.path, &next.to_json()?)?;
        Ok(saved.insert(next).settings.clone())
    }

    /// Looks at the file again, so that a change never replaces choices it hasn't seen. If there's one
    /// that can't be used, this keeps a copy beside it.
    fn read_before_change(&self) -> io::Result<Option<Saved>> {
        let content = match fs::read(&self.path) {
            Ok(content) => content,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        match Saved::parse(&content) {
            Ok(found) => Ok(Some(found)),
            Err(problem) => {
                write_atomic(&self.path.with_file_name(OLD_FILE), &content)?;
                log::warn!("The settings file can't be used ({problem}). It's kept as {OLD_FILE}.");
                Ok(None)
            }
        }
    }

    fn saved(&self) -> MutexGuard<'_, Option<Saved>> {
        // If `edit` panics, nothing has changed yet.
        self.saved.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::thread;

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
    fn starts_with_the_agreed_choices() {
        let folder = Folder::new("first");
        let settings = SettingsStore::open(folder.path()).get();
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
    }

    #[test]
    fn sets_aside_a_file_it_cannot_read() {
        let folder = Folder::new("unusable");
        for text in [
            "not json",
            r#"{"v":2,"notifyWaiting":false}"#,
            r#"{"v":1,"notifyWaiting":"no"}"#,
            "",
            "[]",
            r#"{"notifyWaiting":false}"#,
            r#"{"v":1,"notifyWaiting":false,"keepAwake":null}"#,
            r#"{"v":1,"notifyWaiting":false,"zoomPercent":"90"}"#,
        ] {
            folder.write(text);
            let store = SettingsStore::open(folder.path());
            assert!(store.get().notify_waiting, "{text}");
            assert_eq!(folder.read(), text, "opening must not touch the file");
            store
                .change(|settings| settings.notify_failed = false)
                .unwrap();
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
        folder.write(r#"{"v":1,"keepAwake":false,"notifyWaiting":false}"#);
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
            fs::remove_file(folder.file()).unwrap();
        }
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
            assert!(
                store
                    .change(|settings| settings.keep_awake = false)
                    .is_err()
            );
        }
        unlock();
        assert_eq!(folder.read(), text);
        assert!(!folder.old_file().exists());

        // Both see the owner's choice now, whether they're asked for it or for a change.
        let [asked, changed] = stores;
        assert!(!asked.get().notify_waiting);
        let settings = changed
            .change(|settings| settings.keep_awake = false)
            .unwrap();
        assert!(!settings.notify_waiting && !settings.keep_awake);
        assert_eq!(folder.saved()["notifyWaiting"], false);
    }

    #[test]
    fn works_once_the_data_folder_is_there() {
        let folder = Folder::new("later");
        let data = folder.path().join("data");
        let [first, asked, changed] = [(); 3].map(|()| SettingsStore::open(&data));
        assert!(
            first
                .change(|settings| settings.notify_finished = true)
                .is_err()
        );
        assert!(!first.get().notify_finished);

        fs::create_dir(&data).unwrap();
        first
            .change(|settings| settings.notify_finished = true)
            .unwrap();
        // For the others, the folder came with a file in it.
        assert!(asked.get().notify_finished);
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
