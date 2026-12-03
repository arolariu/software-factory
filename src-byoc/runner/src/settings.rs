//! The runner's settings, from `settings.json` in the data directory.

use std::{
    fmt::Display,
    fs, io,
    ops::RangeInclusive,
    path::{Path, PathBuf},
};

use serde::Deserialize;
use serde_json::{Map, Value};
use thiserror::Error;

use crate::engine::MountPathStyle;

const FILE_NAME: &str = "settings.json";
const DEFAULT_CPUS_PER_SESSION: f64 = 2.0;
const DEFAULT_MEMORY_GIB_PER_SESSION: u32 = 3;

#[derive(Debug, Error)]
pub enum SettingsError {
    #[error("could not read {}: {source}", .path.display())]
    Read { path: PathBuf, source: io::Error },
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
#[derive(Debug, Clone, Default, Deserialize)]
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

impl Settings {
    /// Reads `settings.json` in the data directory. A missing file gives the defaults.
    pub fn load(data: &Path) -> Result<Settings, SettingsError> {
        let path = data.join(FILE_NAME);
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

    /// CPUs for each session: 2 by default.
    pub fn cpus(&self) -> f64 {
        self.cpus_per_session.unwrap_or(DEFAULT_CPUS_PER_SESSION)
    }

    /// GiB of memory for each session: 3 by default.
    pub fn memory_gib(&self) -> u32 {
        self.memory_gib_per_session
            .unwrap_or(DEFAULT_MEMORY_GIB_PER_SESSION)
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
    within("capacity", settings.capacity, 1..=256)?;
    within("cpusPerSession", settings.cpus_per_session, 0.5..=64.0)?;
    within(
        "memoryGibPerSession",
        settings.memory_gib_per_session,
        1..=256,
    )?;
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
