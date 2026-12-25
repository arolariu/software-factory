//! Files that the page saves. The app names them, and remembers where they went.

use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use factory_desktop_protocol::PageEvent;
use tauri::{AppHandle, Manager as _, Runtime, webview::DownloadEvent};
use url::Url;

use crate::window;

/// How many files the page can still ask for.
const REMEMBERED: usize = 50;
const MAX_NAME_CHARS: usize = 120;
/// Linux allows 255 bytes. The browser adds to the name while the file is on its way.
const MAX_NAME_BYTES: usize = 200;

/// Where the page's files are, or will be.
#[derive(Default)]
pub struct SavedFiles(Mutex<Files>);

#[derive(Default)]
struct Files {
    /// With the address that each comes from. macOS never says where a file went.
    on_their_way: Vec<(Url, PathBuf)>,
    /// By the ID that the page has. The newest is last.
    saved: VecDeque<(String, PathBuf)>,
    count: u64,
}

impl SavedFiles {
    /// Decides where a file goes: under a safe and unused name in the owner's folder for downloads.
    pub fn requested(&self, url: &Url, suggested: &Path, downloads: &Path) -> PathBuf {
        let mut files = self.files();
        let path = if is_chosen(suggested, downloads) {
            suggested.to_owned()
        } else {
            let name = suggested.file_name().unwrap_or_default();
            let taken = |path: &Path| {
                // A broken link doesn't exist, but would lead the file elsewhere.
                path.symlink_metadata().is_ok()
                    || files.on_their_way.iter().any(|(_, other)| other == path)
            };
            free_path(downloads, &safe_name(&name.to_string_lossy()), taken)
        };
        files.on_their_way.push((url.clone(), path.clone()));
        path
    }

    /// What to tell the page about a file that's done. None if the app doesn't know it.
    pub fn finished(&self, url: &Url, success: bool) -> Option<PageEvent> {
        let mut files = self.files();
        let position = files
            .on_their_way
            .iter()
            .position(|(from, _)| from == url)?;
        let (_, path) = files.on_their_way.remove(position);
        let name = last_part(&path);
        if !success {
            return Some(PageEvent::SaveFailed { name });
        }
        let folder = path.parent().map(last_part).unwrap_or_default();
        files.count += 1;
        let id = format!("file-{}", files.count);
        if files.saved.len() == REMEMBERED {
            files.saved.pop_front();
        }
        files.saved.push_back((id.clone(), path));
        Some(PageEvent::Saved { id, name, folder })
    }

    pub fn path(&self, id: &str) -> Option<PathBuf> {
        let files = self.files();
        let (_, path) = files.saved.iter().find(|(known, _)| known == id)?;
        Some(path.clone())
    }

    fn files(&self) -> MutexGuard<'_, Files> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Follows a file from the page to the disk, and tells the page what became of it. Returns whether
/// the file may come.
pub fn follow<R: Runtime>(app: &AppHandle<R>, event: DownloadEvent<'_>) -> bool {
    let files = app.state::<Arc<SavedFiles>>();
    match event {
        DownloadEvent::Requested { url, destination } => {
            let paths = app.path();
            // Not every Linux has a folder for downloads.
            let Ok(downloads) = paths.download_dir().or_else(|_| paths.home_dir()) else {
                return false;
            };
            *destination = files.requested(&url, destination, &downloads);
        }
        DownloadEvent::Finished { url, success, .. } => {
            if let Some(event) = files.finished(&url, success) {
                window::send(app, &event);
            }
        }
        _ => {}
    }
    true
}

/// Whether the owner chose this place. On Windows, **Save as** in the page's menu asks for it, and also
/// before it replaces a file. The other systems never ask, so there only the page can have named it.
fn is_chosen(suggested: &Path, downloads: &Path) -> bool {
    let real = |folder: &Path| fs::canonicalize(folder).unwrap_or_else(|_| folder.to_owned());
    let folder = suggested.parent();
    cfg!(windows)
        && folder.is_some_and(|folder| folder.is_absolute() && real(folder) != real(downloads))
}

/// A name that's safe on every system. Never a path.
fn safe_name(suggested: &str) -> String {
    let name = suggested.rsplit(['/', '\\']).next().unwrap_or_default();
    let name: String = name
        .chars()
        .map(|char| if is_unsafe(char) { '_' } else { char })
        .collect();
    let name = name.trim_matches(|char: char| char == '.' || char.is_whitespace());
    let name = if name.is_empty() { "download" } else { name };
    let device = if is_device(name) { "_" } else { "" };
    shorten(&format!("{device}{name}"))
}

/// Whether Windows refuses the character in a name, or it can make a name look like another one.
fn is_unsafe(char: char) -> bool {
    let turns_text = matches!(char, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    char.is_control() || turns_text || r#"<>:"|?*"#.contains(char)
}

/// Whether Windows takes the name for a device. What comes after the first dot doesn't matter to it.
fn is_device(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default();
    let stem = stem.trim_end().to_ascii_uppercase();
    let numbered = |device| {
        stem.strip_prefix(device).is_some_and(|number| {
            matches!(
                number,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    };
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered("COM")
        || numbered("LPT")
}

/// Cuts a long name, but keeps the end that says what the file is.
fn shorten(name: &str) -> String {
    let (stem, end) = split_name(name);
    let mut stem = stem.to_owned();
    let end_chars = end.chars().count();
    while stem.chars().count() + end_chars > MAX_NAME_CHARS
        || stem.len() + end.len() > MAX_NAME_BYTES
    {
        stem.pop();
    }
    stem + end
}

/// The name, and its file type with the dot. That's empty if there's none.
fn split_name(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 && name.len() - dot <= 20 => name.split_at(dot),
        _ => (name, ""),
    }
}

/// `insights.csv`, or `insights (1).csv` if that's taken.
fn free_path(folder: &Path, name: &str, taken: impl Fn(&Path) -> bool) -> PathBuf {
    let (stem, end) = split_name(name);
    let mut path = folder.join(name);
    let mut number = 0;
    while taken(&path) {
        number += 1;
        path = folder.join(format!("{stem} ({number}){end}"));
    }
    path
}

/// The name of a file or a folder, or the whole path if that's only a drive.
fn last_part(path: &Path) -> String {
    let name = path.file_name().unwrap_or(path.as_os_str());
    name.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests;
