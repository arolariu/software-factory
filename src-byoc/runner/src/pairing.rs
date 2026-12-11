//! Persistent non-secret pairing metadata stored in `<data>/pairing.json`.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use factory_link::{LinkAddr, validate_endpoint_id, validate_relay_url};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::atomic;

/// Filename for persisted pairing metadata inside the runner data directory.
pub const PAIRING_FILE: &str = "pairing.json";

/// Current `pairing.json` schema version.
pub const PAIRING_VERSION: u32 = 1;

/// Pairing lifecycle state reported by the Software Factory gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingState {
    /// Provisional local identity written before `pair.claim` completes; reconciled on next
    /// `hello`/`welcome` (or wiped on `NOT_ALLOWED` / `unpair`).
    PendingClaim,
    NeedsCopilot,
    Paired,
}

/// Errors returned while reading, validating, writing, or deleting `pairing.json`.
#[derive(Debug, Error)]
pub enum PairingError {
    #[error("could not read {}: {source}", .path.display())]
    Read { path: PathBuf, source: io::Error },
    #[error("could not write {}: {source}", .path.display())]
    Write { path: PathBuf, source: io::Error },
    #[error("could not remove {}: {source}", .path.display())]
    Remove { path: PathBuf, source: io::Error },
    #[error("{} is invalid: {reason}", .path.display())]
    Invalid { path: PathBuf, reason: String },
}

/// Non-secret pairing metadata stored in `<data>/pairing.json`.
///
/// Unknown fields are rejected so secrets can never sneak into the persisted record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairingRecord {
    pub version: u32,
    pub runner_id: String,
    pub instance_name: String,
    pub runner_name: String,
    pub gateway: LinkAddr,
    pub paired_at: String,
    pub state: PairingState,
}

impl PairingRecord {
    /// Where `pairing.json` lives inside the data directory.
    pub fn path(data: &Path) -> PathBuf {
        data.join(PAIRING_FILE)
    }

    /// Loads `pairing.json` from `data`, returning `Ok(None)` when the runner is not paired.
    pub fn load(data: &Path) -> Result<Option<PairingRecord>, PairingError> {
        let path = Self::path(data);
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(source) => return Err(PairingError::Read { path, source }),
        };

        let record: PairingRecord =
            serde_json::from_str(&text).map_err(|error| PairingError::Invalid {
                path: path.clone(),
                reason: error.to_string(),
            })?;
        record.validate(&path)?;
        Ok(Some(record))
    }

    /// Validates and atomically writes `pairing.json` inside `data`.
    pub fn save(&self, data: &Path) -> Result<(), PairingError> {
        let path = Self::path(data);
        self.validate(&path)?;
        let mut bytes = serde_json::to_vec_pretty(self).map_err(|error| PairingError::Invalid {
            path: path.clone(),
            reason: error.to_string(),
        })?;
        bytes.push(b'\n');
        atomic::write_atomic(&path, &bytes).map_err(|source| PairingError::Write { path, source })
    }

    /// Removes `pairing.json` from `data`. Succeeds idempotently when the file is already absent.
    pub fn remove(data: &Path) -> Result<(), PairingError> {
        let path = Self::path(data);
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(PairingError::Remove { path, source }),
        }
    }

    fn validate(&self, path: &Path) -> Result<(), PairingError> {
        if self.version != PAIRING_VERSION {
            return Err(PairingError::Invalid {
                path: path.to_path_buf(),
                reason: format!("unsupported pairing record version {}", self.version),
            });
        }
        if self.state != PairingState::PendingClaim && self.runner_id.trim().is_empty() {
            return Err(PairingError::Invalid {
                path: path.to_path_buf(),
                reason: "runnerId must not be empty".to_owned(),
            });
        }
        if self.instance_name.trim().is_empty() {
            return Err(PairingError::Invalid {
                path: path.to_path_buf(),
                reason: "instanceName must not be empty".to_owned(),
            });
        }
        if self.runner_name.trim().is_empty() {
            return Err(PairingError::Invalid {
                path: path.to_path_buf(),
                reason: "runnerName must not be empty".to_owned(),
            });
        }
        if self.paired_at.trim().is_empty() {
            return Err(PairingError::Invalid {
                path: path.to_path_buf(),
                reason: "pairedAt must not be empty".to_owned(),
            });
        }
        validate_endpoint_id(&self.gateway.id).map_err(|_| PairingError::Invalid {
            path: path.to_path_buf(),
            reason: "gateway.id is not a valid endpoint ID".to_owned(),
        })?;
        if let Some(relay) = self.gateway.relay.as_deref() {
            validate_relay_url(relay).map_err(|_| PairingError::Invalid {
                path: path.to_path_buf(),
                reason: "gateway.relay is not a valid relay URL".to_owned(),
            })?;
        }
        if self.gateway.direct.is_empty() && self.gateway.relay.is_none() {
            return Err(PairingError::Invalid {
                path: path.to_path_buf(),
                reason: "gateway must include at least one direct address or a relay URL"
                    .to_owned(),
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
