use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

use crate::{page, start_screen};

pub const STORAGE_ROUTE: &str = "/__factory_desktop_storage";
pub const MAX_STORAGE_BYTES: usize = 1024 * 1024;
const STORAGE_FILE: &str = "desktop-storage.json";
const KEY_PREFIX: &str = "factory.";

pub struct DesktopStorage {
    path: PathBuf,
    existed_on_open: bool,
    entries: Mutex<BTreeMap<String, String>>,
}

impl DesktopStorage {
    pub fn open(data_dir: &Path) -> io::Result<Self> {
        let path = data_dir.join(STORAGE_FILE);
        let (existed_on_open, entries) = load_entries(&path)?;
        Ok(Self {
            path,
            existed_on_open,
            entries: Mutex::new(entries),
        })
    }

    pub fn snapshot_json(&self) -> io::Result<String> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| io::Error::other("Desktop storage state is unavailable."))?;
        serde_json::to_string(&*entries)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
    }

    pub fn replace_from_json(&self, body: &[u8]) -> Result<(), StorageWriteError> {
        if body.len() > MAX_STORAGE_BYTES {
            return Err(StorageWriteError::TooLarge);
        }
        let parsed = parse_entries(body).ok_or(StorageWriteError::Invalid)?;
        let encoded = serde_json::to_vec(&parsed).map_err(|_| StorageWriteError::Invalid)?;
        if encoded.len() > MAX_STORAGE_BYTES {
            return Err(StorageWriteError::TooLarge);
        }
        let mut entries = self.entries.lock().map_err(|_| StorageWriteError::Io)?;
        write_atomic(&self.path, &encoded).map_err(|_| StorageWriteError::Io)?;
        *entries = parsed;
        Ok(())
    }

    /// Generates a WebView initialization script for the portal's pages. It sets up the place where
    /// the app's events arrive, hydrates `factory.*` `localStorage` keys once per app launch and
    /// mirrors subsequent mutations back to `DesktopStorage`.
    ///
    /// It also runs in any other page that gets into the window, and empties the window, so that the app
    /// brings the portal back. The runtime doesn't ask the app about an address that it can't read. The
    /// page can't go to the portal itself, because the proof doesn't go along from another site.
    pub fn init_script(&self, origin: &str, launch_nonce: &str) -> io::Result<String> {
        let snapshot = self.snapshot_json()?;
        let origin_json = serde_json::to_string(origin)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let start_json = serde_json::to_string(start_screen::ADDRESS.trim_end_matches('/'))
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let nonce_json = serde_json::to_string(launch_nonce)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let route_json = serde_json::to_string(STORAGE_ROUTE)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let authoritative = self.existed_on_open;
        let receiver = page::receiver_script();
        Ok(format!(
            r#"(function() {{
  if (window.location.origin !== {origin_json}) {{
    const isPage = window === window.top && /^https?:$/.test(window.location.protocol);
    if (isPage && window.location.origin !== {start_json}) {{
      window.stop();
      window.location.replace("about:blank");
    }}
    return;
  }}
  {receiver}
  const storage = window.localStorage;
  const proto = Storage.prototype;
  const origSet = proto.setItem;
  const origRemove = proto.removeItem;
  const origClear = proto.clear;
  const prefix = "{KEY_PREFIX}";
  const nonceKey = "__factory_desktop_hydrated";
  const nonce = {nonce_json};
  const initial = {snapshot};
  const authoritative = {authoritative};
  const collect = () => {{
    const out = Object.create(null);
    for (let i = 0; i < storage.length; i++) {{
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) {{
        const v = storage.getItem(k);
        if (typeof v === "string") out[k] = v;
      }}
    }}
    return out;
  }};
  const persist = () => {{
    try {{
      void fetch({route_json}, {{
        method: "PUT",
        credentials: "same-origin",
        keepalive: true,
        headers: {{ "content-type": "application/json" }},
        body: JSON.stringify(collect()),
      }});
    }} catch {{}}
  }};
  try {{
    if (window.sessionStorage.getItem(nonceKey) !== nonce) {{
      const initialKeys = Object.keys(initial);
      if (authoritative || initialKeys.length > 0) {{
        for (let i = storage.length - 1; i >= 0; i--) {{
          const k = storage.key(i);
          if (k && k.startsWith(prefix) && !(k in initial)) {{
            origRemove.call(storage, k);
          }}
        }}
        for (const k of initialKeys) {{
          origSet.call(storage, k, initial[k]);
        }}
      }} else if (Object.keys(collect()).length > 0) {{
        persist();
      }}
      window.sessionStorage.setItem(nonceKey, nonce);
    }}
  }} catch {{}}
  proto.setItem = function(key, value) {{
    origSet.call(this, key, value);
    if (this === storage && String(key).startsWith(prefix)) persist();
  }};
  proto.removeItem = function(key) {{
    origRemove.call(this, key);
    if (this === storage && String(key).startsWith(prefix)) persist();
  }};
  proto.clear = function() {{
    origClear.call(this);
    if (this === storage) persist();
  }};
}})();"#
        ))
    }
}

#[derive(Debug)]
pub enum StorageWriteError {
    Invalid,
    TooLarge,
    Io,
}

fn load_entries(path: &Path) -> io::Result<(bool, BTreeMap<String, String>)> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok((false, BTreeMap::new()));
        }
        Err(error) => return Err(error),
    };
    if bytes.len() > MAX_STORAGE_BYTES {
        return Ok((true, BTreeMap::new()));
    }
    Ok((true, parse_entries(&bytes).unwrap_or_default()))
}

fn parse_entries(bytes: &[u8]) -> Option<BTreeMap<String, String>> {
    let map: BTreeMap<String, String> = serde_json::from_slice(bytes).ok()?;
    if map.keys().any(|key| !key.starts_with(KEY_PREFIX)) {
        return None;
    }
    Some(map)
}

/// Replaces a JSON file in one step. If anything goes wrong, the old file is still there.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temp = path.with_extension("json.tmp");
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&temp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "software-factory-storage-{name}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn persists_factory_keys_and_rejects_foreign_or_oversized_payloads() {
        let dir = temp_dir("persist");
        let storage = DesktopStorage::open(&dir).unwrap();
        assert_eq!(storage.snapshot_json().unwrap(), "{}");

        storage
            .replace_from_json(
                br#"{"factory.jobs.v1":"[{\"id\":\"1\"}]","factory.shortcuts":"off"}"#,
            )
            .unwrap();
        assert!(matches!(
            storage.replace_from_json(br#"{"other.key":"bad"}"#),
            Err(StorageWriteError::Invalid)
        ));
        assert!(matches!(
            storage.replace_from_json(&vec![b'a'; MAX_STORAGE_BYTES + 1]),
            Err(StorageWriteError::TooLarge)
        ));

        let reopened = DesktopStorage::open(&dir).unwrap();
        assert_eq!(
            reopened.snapshot_json().unwrap(),
            r#"{"factory.jobs.v1":"[{\"id\":\"1\"}]","factory.shortcuts":"off"}"#
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn tells_only_the_portal_which_system_it_runs_on() {
        let dir = temp_dir("script");
        let script = DesktopStorage::open(&dir)
            .unwrap()
            .init_script("http://127.0.0.1:43123", "invented")
            .unwrap();
        let platform = if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "macos") {
            "macos"
        } else {
            "linux"
        };
        let host =
            format!(r#"events: [{{"v":1,"type":"host","data":{{"platform":"{platform}"}}}}],"#);
        let (guard, rest) = script.split_once("window.__factoryDesktop = {").unwrap();
        assert!(guard.contains(r#"if (window.location.origin !== "http://127.0.0.1:43123") {"#));
        assert!(guard.trim_end().ends_with("return;\n  }"), "{guard}");
        assert!(rest.contains(&host), "{rest}");
        // Any other page makes way for the portal, but the app starts on a page of its own.
        assert!(guard.contains(r#"window.location.replace("about:blank")"#));
        let start_screen = start_screen::ADDRESS.trim_end_matches('/');
        let stays = format!(r#"window.location.origin !== "{start_screen}") {{"#);
        assert!(guard.contains(&stays), "{guard}");
        fs::remove_dir_all(dir).unwrap();
    }
}
