//! Receipts: what each proof observed, and whether it passed, as JSON that never holds a secret.

use std::{
    collections::BTreeMap,
    env::{
        self,
        consts::{ARCH, OS},
    },
    fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use factory_runner::engine::{Engine, EngineKind, MountPathStyle, host_path};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use zeroize::Zeroizing;

/// The start of GitHub's fine-grained personal access tokens.
const PAT_PREFIX: &str = "github_pat_";
/// The fewest letters and digits after `gh?_` that make a string look like a GitHub token.
const TOKEN_BODY: usize = 20;
/// What a receipt says instead of this computer's host name.
const THIS_COMPUTER: &str = "<this computer>";
/// What a receipt says instead of the user's home directory.
const HOME: &str = "~";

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

    /// This receipt with `identity`'s names replaced in what it observed: its platform, its
    /// evidence and its problem.
    fn redacted(self, identity: &Identity) -> ProofReceipt {
        let evidence = self
            .evidence
            .into_iter()
            .map(|(key, value)| match value {
                Evidence::Text(text) => (key, Evidence::Text(identity.redact(&text))),
                other => (key, other),
            })
            .collect();
        ProofReceipt {
            platform: identity.redact(&self.platform),
            evidence,
            problem: self.problem.map(|problem| identity.redact(&problem)),
            ..self
        }
    }
}

/// What would tell whose computer a receipt came from: its host names, and the user's home
/// directory, which holds the user's name on every platform.
pub struct Identity {
    /// Longest first, so that the longest name that stands alone at a position wins.
    names: Vec<Name>,
}

/// A host name, or a form of the home directory, as [`Identity::redact`] looks for it.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Name {
    /// In lowercase when case doesn't matter.
    text: String,
    ignore_case: bool,
    kind: NameKind,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum NameKind {
    /// Replaced as a whole token: with no letter, digit, `-` or `_` on either side.
    Host,
    /// Replaced where a path starts with it: not followed by a letter, digit, `-` or `_`.
    Home,
}

impl Name {
    fn new(text: &str, ignore_case: bool, kind: NameKind) -> Name {
        let text = if ignore_case {
            text.to_ascii_lowercase()
        } else {
            text.to_owned()
        };
        Name {
            text,
            ignore_case,
            kind,
        }
    }

    /// Whether this name stands alone at `at` in `text`, whose ASCII lowercase is `lower`.
    fn stands_at(&self, text: &str, lower: &str, at: usize) -> bool {
        let searched = if self.ignore_case { lower } else { text };
        if !searched[at..].starts_with(&self.text) {
            return false;
        }
        let after = text[at + self.text.len()..].chars().next();
        match self.kind {
            NameKind::Host => {
                let before = text[..at].chars().next_back();
                !before.is_some_and(in_token) && !after.is_some_and(in_token)
            }
            NameKind::Home => !after.is_some_and(in_token),
        }
    }

    fn replacement(&self) -> &'static str {
        match self.kind {
            NameKind::Host => THIS_COMPUTER,
            NameKind::Home => HOME,
        }
    }
}

/// Whether `character` continues a token, such as a host name or the last segment of a home
/// directory.
fn in_token(character: char) -> bool {
    character.is_alphanumeric() || matches!(character, '-' | '_')
}

impl Identity {
    /// The identity whose `hosts`, and the first label of each, become `<this computer>`, in any
    /// case, and whose `home`, as Windows, Git, MSYS, WSL, Docker Desktop and Rust debug output
    /// write it, becomes `~`. A Windows home, with a drive letter or as a UNC path, ignores case,
    /// as Windows does; other homes don't. Empty names, and a home at the root, which would replace
    /// too much, are left out.
    pub fn new(hosts: &[&str], home: Option<&Path>) -> Identity {
        let mut names = Vec::new();
        for host in hosts.iter().map(|host| host.trim()) {
            let label = host.split('.').next().unwrap_or(host);
            names.extend([host, label].map(|name| Name::new(name, true, NameKind::Host)));
        }
        let home = home
            .filter(|home| home.parent().is_some())
            .map(|home| home.to_string_lossy());
        if let Some(home) = home
            .as_deref()
            .map(|home| home.trim_end_matches(['/', '\\']))
        {
            let wsl = host_path(Path::new(home), MountPathStyle::WslMnt).ok();
            let windows = wsl.is_some() || home.starts_with(r"\\");
            let mut forms = vec![home.to_owned(), home.replace('\\', "/")];
            if windows {
                forms.push(home.replace('\\', r"\\"));
            }
            if let Some(wsl_path) = wsl {
                if let Some(rest) = wsl_path.strip_prefix("/mnt/") {
                    forms.push(format!("/run/desktop/mnt/host/{rest}"));
                    forms.push(format!("/host_mnt/{rest}"));
                    forms.push(format!("/{rest}"));
                }
                forms.push(wsl_path);
            }
            names.extend(
                forms
                    .into_iter()
                    .map(|form| Name::new(&form, windows, NameKind::Home)),
            );
        }
        names.retain(|name| !name.text.is_empty());
        names.sort_by(|one, other| {
            other
                .text
                .len()
                .cmp(&one.text.len())
                .then_with(|| one.cmp(other))
        });
        names.dedup();
        Identity { names }
    }

    /// This computer's names, from the `hostname` command, `COMPUTERNAME`, `HOSTNAME` and, on
    /// Linux, the kernel, and the user's home directory.
    pub fn this_computer() -> Identity {
        let mut hosts: Vec<String> = ["COMPUTERNAME", "HOSTNAME"]
            .into_iter()
            .filter_map(|variable| env::var(variable).ok())
            .collect();
        hosts.extend(hostname());
        if cfg!(target_os = "linux") {
            hosts.extend(fs::read_to_string("/proc/sys/kernel/hostname").ok());
        }
        let hosts: Vec<&str> = hosts.iter().map(String::as_str).collect();
        Identity::new(&hosts, env::home_dir().as_deref())
    }

    /// `text` with each name replaced where it stands alone: a host name as a whole token, and the
    /// home when not followed by a token character. At each position the longest such name wins,
    /// so that `ana-devbox.example.com` doesn't leave `.example.com` behind.
    pub fn redact(&self, text: &str) -> String {
        // ASCII lowercase keeps each character's bytes where they were.
        let lower = text.to_ascii_lowercase();
        let mut redacted = String::with_capacity(text.len());
        let mut at = 0;
        while let Some(next) = text[at..].chars().next() {
            match self
                .names
                .iter()
                .find(|name| name.stands_at(text, &lower, at))
            {
                Some(name) => {
                    redacted.push_str(name.replacement());
                    at += name.text.len();
                }
                None => {
                    redacted.push(next);
                    at += next.len_utf8();
                }
            }
        }
        redacted
    }
}

/// What the `hostname` command prints, when it runs.
fn hostname() -> Option<String> {
    let output = Command::new("hostname")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8(output.stdout).ok())
        .flatten()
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
/// it's recorded as failed, without its evidence and its problem, so that the run can go on. Then
/// [`Identity::redact`] replaces `identity`'s names in it, so that receipts can be committed.
pub fn record(
    path: &Path,
    receipts: &mut Vec<ProofReceipt>,
    receipt: ProofReceipt,
    secrets: &Secrets,
    identity: &Identity,
) -> Result<(), ReceiptError> {
    let receipt = if holds_secret(&receipt, secrets) {
        receipt.withheld()
    } else {
        receipt
    };
    receipts.push(receipt.redacted(identity));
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
