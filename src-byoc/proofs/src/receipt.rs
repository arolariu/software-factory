//! Receipts: what each proof observed, and whether it passed, as JSON that never holds a secret.

use std::{
    collections::BTreeMap,
    env::consts::{ARCH, OS},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use factory_runner::engine::{Engine, EngineKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use zeroize::Zeroizing;

/// The start of GitHub's fine-grained personal access tokens.
const PAT_PREFIX: &str = "github_pat_";
/// The fewest letters and digits after `gh?_` that make a string look like a GitHub token.
const TOKEN_BODY: usize = 20;

/// One proof's outcome: the same shape as team runs' receipts, plus the platform.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofReceipt {
    pub proof: u8,
    pub title: String,
    pub passed: bool,
    /// When the proof ended, as [`now`] gives it.
    pub observed_at: String,
    /// As [`platform`] gives it.
    pub platform: String,
    /// Each observation, by its name in camel case.
    pub evidence: BTreeMap<String, Evidence>,
    /// Why the proof failed, or what it found wanting though it passed.
    pub problem: Option<String>,
}

impl ProofReceipt {
    /// This receipt as a failure, without its evidence and its problem, either of which may hold a
    /// secret.
    fn withheld(self) -> ProofReceipt {
        ProofReceipt {
            passed: false,
            evidence: BTreeMap::new(),
            problem: Some(
                "the receipt held a secret or a GitHub token, so its evidence was withheld"
                    .to_owned(),
            ),
            ..self
        }
    }
}

/// An observation. `Missing`, for one that couldn't be made, is `null`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Evidence {
    Text(String),
    Number(f64),
    Flag(bool),
    Missing,
}

/// Every secret value that this run has seen, so that no receipt holds one.
#[derive(Default)]
pub struct Secrets {
    values: Mutex<Vec<Zeroizing<String>>>,
}

impl Secrets {
    /// Remembers `value` until the run ends. An empty value, which every string holds, is ignored.
    pub fn remember(&self, value: &str) {
        if value.is_empty() {
            return;
        }
        let mut values = self.values.lock().unwrap_or_else(PoisonError::into_inner);
        if !values.iter().any(|known| known.as_str() == value) {
            values.push(Zeroizing::new(value.to_owned()));
        }
    }

    fn found_in(&self, text: &str) -> bool {
        let values = self.values.lock().unwrap_or_else(PoisonError::into_inner);
        values.iter().any(|value| text.contains(value.as_str()))
    }
}

#[derive(Debug, Error)]
pub enum ReceiptError {
    /// A string in the receipt holds a remembered secret, or looks like a GitHub token.
    #[error("Proof {proof}'s receipt holds a secret or a GitHub token")]
    HoldsSecret { proof: u8 },
    #[error("could not write {}: {source}", .path.display())]
    Write { path: PathBuf, source: io::Error },
}

/// Replaces the file at `path` with `receipts`: a JSON array with 2-space indentation and a
/// trailing newline. It writes nothing when any string in them, key or value, holds a remembered
/// secret or matches `gh[opusr]_[A-Za-z0-9]{20,}` or `github_pat_`.
pub fn write_receipts(
    path: &Path,
    receipts: &[ProofReceipt],
    secrets: &Secrets,
) -> Result<(), ReceiptError> {
    if let Some(receipt) = receipts
        .iter()
        .find(|receipt| holds_secret(receipt, secrets))
    {
        return Err(ReceiptError::HoldsSecret {
            proof: receipt.proof,
        });
    }
    let mut text = serde_json::to_string_pretty(receipts).expect("receipts always serialize");
    text.push('\n');
    fs::write(path, text).map_err(|source| ReceiptError::Write {
        path: path.to_owned(),
        source,
    })
}

/// Adds `receipt` to `receipts`, and rewrites the file. A receipt that holds a secret is withheld:
/// it's recorded as failed, without its evidence and its problem, so that the run can go on.
pub fn record(
    path: &Path,
    receipts: &mut Vec<ProofReceipt>,
    receipt: ProofReceipt,
    secrets: &Secrets,
) -> Result<(), ReceiptError> {
    receipts.push(if holds_secret(&receipt, secrets) {
        receipt.withheld()
    } else {
        receipt
    });
    write_receipts(path, receipts, secrets)
}

fn holds_secret(receipt: &ProofReceipt, secrets: &Secrets) -> bool {
    let value = serde_json::to_value(receipt).expect("receipts always serialize");
    any_string(&value, &|text| {
        looks_like_a_token(text) || secrets.found_in(text)
    })
}

/// Whether `test` holds for any string in `value`: a key or a value.
fn any_string(value: &Value, test: &dyn Fn(&str) -> bool) -> bool {
    match value {
        Value::String(text) => test(text),
        Value::Array(items) => items.iter().any(|item| any_string(item, test)),
        Value::Object(fields) => fields
            .iter()
            .any(|(key, item)| test(key) || any_string(item, test)),
        Value::Null | Value::Bool(_) | Value::Number(_) => false,
    }
}

/// Whether `text` matches `gh[opusr]_[A-Za-z0-9]{20,}`, or holds `github_pat_`.
fn looks_like_a_token(text: &str) -> bool {
    text.contains(PAT_PREFIX)
        || text.match_indices("gh").any(|(at, _)| {
            let rest = &text.as_bytes()[at + 2..];
            matches!(rest, [b'o' | b'p' | b'u' | b's' | b'r', b'_', ..])
                && rest[2..]
                    .iter()
                    .take_while(|byte| byte.is_ascii_alphanumeric())
                    .count()
                    >= TOKEN_BODY
        })
}

/// Now, in UTC, as RFC 3339 writes it: `2026-11-29T13:18:31Z`.
pub fn now() -> String {
    let since_epoch = SystemTime::now().duration_since(UNIX_EPOCH);
    utc(since_epoch.map_or(0, |since| since.as_secs()))
}

/// The time `secs` after the Unix epoch, in UTC, as RFC 3339 writes it.
fn utc(secs: u64) -> String {
    let (year, month, day) = civil_date(secs / 86_400);
    let time = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        time / 3_600,
        time % 3_600 / 60,
        time % 60
    )
}

/// The year, month and day `days` after 1970-01-01, by Howard Hinnant's `civil_from_days`. It
/// counts from 0000-03-01 in 400-year eras, so that each year's leap day comes last.
fn civil_date(days: u64) -> (u64, u64, u64) {
    let days = days + 719_468;
    let era = days / 146_097;
    let day_of_era = days % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_from_march = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_from_march + 2) / 5 + 1;
    let month = if month_from_march < 10 {
        month_from_march + 3
    } else {
        month_from_march - 9
    };
    let year = era * 400 + year_of_era + u64::from(month <= 2);
    (year, month, day)
}

/// This computer as `<os>-<arch>`, such as `windows-x86_64`, plus `/<engine kind> <engine
/// release>` when the proof used an engine, such as `windows-x86_64/rancher-desktop 29.9.2`.
pub fn platform(engine: Option<&Engine>) -> String {
    describe_platform(engine.map(|engine| (engine.kind(), engine.version())))
}

fn describe_platform(engine: Option<(EngineKind, &str)>) -> String {
    let host = format!("{OS}-{ARCH}");
    match engine {
        Some((kind, version)) => format!("{host}/{} {version}", kind_name(kind)),
        None => host,
    }
}

pub(crate) fn kind_name(kind: EngineKind) -> &'static str {
    match kind {
        EngineKind::DockerDesktop => "docker-desktop",
        EngineKind::RancherDesktop => "rancher-desktop",
        EngineKind::Podman => "podman",
        EngineKind::DockerEngine => "docker-engine",
        EngineKind::Unknown => "unknown-engine",
    }
}

#[cfg(test)]
mod tests;
