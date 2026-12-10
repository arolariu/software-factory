//! The runner's settings, from `settings.json` in the data directory.

use std::{
    fmt::Display,
    fs, io,
    ops::RangeInclusive,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::{atomic, engine::MountPathStyle};

const FILE_NAME: &str = "settings.json";
const LOCK_FILE: &str = "settings.lock";
const DEFAULT_CPUS_PER_SESSION: f64 = 2.0;
const DEFAULT_MEMORY_GIB_PER_SESSION: u32 = 3;

#[derive(Debug, Error)]
pub enum SettingsError {
    #[error("could not read {}: {source}", .path.display())]
    Read { path: PathBuf, source: io::Error },
    #[error("could not write {}: {source}", .path.display())]
    Write { path: PathBuf, source: io::Error },
    #[error("{} is invalid: {}", .path.display(), detail(.field.as_deref(), .problem))]
    Invalid {
        path: PathBuf,
        /// The setting at fault, as it's spelled in the file. `None` when the whole file is at
        /// fault, for example when it isn't JSON.
        field: Option<String>,
        problem: String,
    },
}

fn detail(field: Option<&str>, problem: &str) -> String {
    match field {
        Some(field) => format!("{field}: {problem}"),
        None => problem.to_owned(),
    }
}

/// Every setting is optional.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    /// Sessions at once, from 1 to 256, instead of the capacity worked out from the resources.
    pub capacity: Option<u32>,
    /// CPUs for each session, from 0.5 to 64.
    pub cpus_per_session: Option<f64>,
    /// GiB of memory for each session, from 1 to 256.
    pub memory_gib_per_session: Option<u32>,
    /// How the engine wants the host paths of bind mounts, `"native"` or `"wsl-mnt"`, instead of
    /// the engine's default.
    pub mount_paths: Option<MountPathStyle>,
}

/// A partial update to [`Settings`].
///
/// Each field is three-state: `None` leaves the setting unchanged, `Some(None)` clears the
/// override back to the default, and `Some(Some(value))` sets a new override.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatch {
    #[serde(default, deserialize_with = "deserialize_patch_field")]
    pub capacity: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_patch_field")]
    pub cpus_per_session: Option<Option<f64>>,
    #[serde(default, deserialize_with = "deserialize_patch_field")]
    pub memory_gib_per_session: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_patch_field")]
    pub mount_paths: Option<Option<MountPathStyle>>,
}

fn deserialize_patch_field<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

impl Settings {
    /// Where `settings.json` lives inside the data directory.
    pub fn path(data: &Path) -> PathBuf {
        data.join(FILE_NAME)
    }

    /// Reads `settings.json` in the data directory. A missing file gives the defaults.
    pub fn load(data: &Path) -> Result<Settings, SettingsError> {
        let path = Self::path(data);
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Settings::default());
            }
            Err(source) => return Err(SettingsError::Read { path, source }),
        };
        parse(&text).map_err(|(field, problem)| SettingsError::Invalid {
            path,
            field,
            problem,
        })
    }

    /// Applies `patch` to a copy of these settings and validates the result without touching disk.
    pub fn apply_patch(&self, patch: SettingsPatch) -> Result<Settings, SettingsError> {
        let mut next = self.clone();
        if let Some(capacity) = patch.capacity {
            next.capacity = capacity;
        }
        if let Some(cpus_per_session) = patch.cpus_per_session {
            next.cpus_per_session = cpus_per_session;
        }
        if let Some(memory_gib_per_session) = patch.memory_gib_per_session {
            next.memory_gib_per_session = memory_gib_per_session;
        }
        if let Some(mount_paths) = patch.mount_paths {
            next.mount_paths = mount_paths;
        }
        next.validate()
            .map_err(|(field, problem)| SettingsError::Invalid {
                path: PathBuf::from(FILE_NAME),
                field,
                problem,
            })?;
        Ok(next)
    }

    /// Atomically loads, patches, validates, and saves `settings.json` while holding a
    /// per-data-directory interprocess lock (`settings.lock`) so concurrent CLI and UI edits do
    /// not lose updates.
    pub fn update(data: &Path, patch: SettingsPatch) -> Result<Settings, SettingsError> {
        let _lock = Self::lock(data)?;
        let current = Self::load(data)?;
        let next = current.apply_patch(patch)?;
        next.save_unlocked(data)?;
        Ok(next)
    }

    /// Validates and atomically writes `settings.json` in the data directory.
    pub fn save(&self, data: &Path) -> Result<(), SettingsError> {
        let _lock = Self::lock(data)?;
        self.save_unlocked(data)
    }

    fn save_unlocked(&self, data: &Path) -> Result<(), SettingsError> {
        let path = Self::path(data);
        self.validate()
            .map_err(|(field, problem)| SettingsError::Invalid {
                path: path.clone(),
                field,
                problem,
            })?;
        let mut bytes =
            serde_json::to_vec_pretty(self).map_err(|error| SettingsError::Invalid {
                path: path.clone(),
                field: None,
                problem: error.to_string(),
            })?;
        bytes.push(b'\n');
        atomic::write_atomic(&path, &bytes).map_err(|source| SettingsError::Write { path, source })
    }

    /// Removes `settings.json` from the data directory while holding `settings.lock` so future
    /// loads use defaults. Succeeds when the file is already absent.
    pub fn reset(data: &Path) -> Result<(), SettingsError> {
        let _lock = Self::lock(data)?;
        let path = Self::path(data);
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(SettingsError::Write { path, source }),
        }
    }

    fn lock(data: &Path) -> Result<fs::File, SettingsError> {
        let lock_path = data.join(LOCK_FILE);
        atomic::acquire_lock(&lock_path).map_err(|source| SettingsError::Write {
            path: lock_path,
            source,
        })
    }

    /// CPUs for each session: 2 by default.
    pub fn cpus(&self) -> f64 {
        self.cpus_per_session.unwrap_or(DEFAULT_CPUS_PER_SESSION)
    }

    /// GiB of memory for each session: 3 by default.
    pub fn memory_gib(&self) -> u32 {
        self.memory_gib_per_session
            .unwrap_or(DEFAULT_MEMORY_GIB_PER_SESSION)
    }

    fn validate(&self) -> Result<(), Problem> {
        within("capacity", self.capacity, 1..=256)?;
        within("cpusPerSession", self.cpus_per_session, 0.5..=64.0)?;
        within("memoryGibPerSession", self.memory_gib_per_session, 1..=256)?;
        Ok(())
    }
}

type Problem = (Option<String>, String);

fn parse(text: &str) -> Result<Settings, Problem> {
    let fields: Map<String, Value> =
        serde_json::from_str(text).map_err(|error| (None, error.to_string()))?;
    // serde's errors don't say which field they're about, so each field is read alone first.
    for (name, value) in &fields {
        let alone = Map::from_iter([(name.clone(), value.clone())]);
        serde_json::from_value::<Settings>(Value::Object(alone))
            .map_err(|error| (Some(name.clone()), error.to_string()))?;
    }
    let settings: Settings =
        serde_json::from_value(Value::Object(fields)).map_err(|error| (None, error.to_string()))?;
    settings.validate()?;
    Ok(settings)
}

fn within<T: PartialOrd + Display>(
    field: &str,
    value: Option<T>,
    range: RangeInclusive<T>,
) -> Result<(), Problem> {
    match value {
        Some(value) if !range.contains(&value) => Err((
            Some(field.to_owned()),
            format!(
                "must be from {} to {}, not {value}",
                range.start(),
                range.end()
            ),
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests;
