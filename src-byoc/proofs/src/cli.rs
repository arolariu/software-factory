//! The command line: `run`, `link-listen` and `link-dial`.

use std::path::PathBuf;

use clap::{
    Args, CommandFactory, Parser, Subcommand,
    builder::{NonEmptyStringValueParser, PossibleValuesParser, TypedValueParser},
    error::ErrorKind,
};
use factory_link::RelayChoice;
use thiserror::Error;

use crate::proofs::{PROOFS, proof};

/// Proof 5's scenarios.
const SCENARIOS: [&str; 5] = [
    "same-computer",
    "lan",
    "internet",
    "relay-n0",
    "relay-self-hosted",
];
const REPO_PREFIX: &str = "https://github.com/";
/// The most sessions that Proof 7 runs at once, as for the runner's capacity.
const MAX_PARALLEL: u32 = 256;
/// clap's exit code for a usage error.
const USAGE: u8 = 2;

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Run(RunArgs),
    LinkListen(LinkArgs),
    LinkDial(LinkArgs),
}

/// A repository on GitHub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRef {
    pub owner: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RunArgs {
    /// The proofs to run, in this order.
    pub proofs: Vec<u8>,
    /// The receipt file: a JSON array of receipts.
    pub receipt: PathBuf,
    /// Proof 8's disposable repository.
    pub repo: Option<RepoRef>,
    /// The model for the proofs' sessions, instead of the runtime's default.
    pub model: Option<String>,
    /// Proof 7's numbers of sessions at once, in increasing order.
    pub parallel: Vec<u32>,
    /// The engine's endpoint, instead of the first that answers.
    pub engine: Option<String>,
}

/// Proof 5's options, for `link-listen` and `link-dial`.
#[derive(Debug, Clone, PartialEq)]
pub struct LinkArgs {
    pub receipt: PathBuf,
    /// `same-computer`, `lan`, `internet`, `relay-n0` or `relay-self-hosted`.
    pub scenario: String,
    pub relay: RelayChoice,
    /// Whether direct paths are off, so that everything goes through the relay.
    pub relay_only: bool,
    /// `link-listen`'s key, so that a restarted listener keeps its ID.
    pub key_file: Option<PathBuf>,
    /// `link-dial`'s file with the listener's address.
    pub to: Option<PathBuf>,
    /// `link-dial`: whether Windows asked to let the program through its firewall.
    pub firewall_prompt: Option<bool>,
}

/// A command line that [`parse`] refused, or a request for the help or the version, as clap words
/// it.
#[derive(Debug, Error)]
#[error(transparent)]
pub struct UsageError(clap::Error);

impl UsageError {
    /// 2, or 0 for the help and the version.
    pub fn exit_code(&self) -> u8 {
        u8::try_from(self.0.exit_code()).unwrap_or(USAGE)
    }

    /// Prints the message to stderr, or the help or the version to stdout.
    pub fn print(&self) {
        // When the terminal is gone, there's nowhere left to report it.
        let _ = self.0.print();
    }
}

/// Parses the arguments that follow the program's name.
pub fn parse(args: &[String]) -> Result<Command, UsageError> {
    let line = std::iter::once("byoc-proofs").chain(args.iter().map(String::as_str));
    let cli = Cli::try_parse_from(line).map_err(UsageError)?;
    Ok(match cli.command {
        Line::Run {
            proofs: Proofs(proofs),
            receipt,
            repo,
            model,
            parallel: Counts(parallel),
            engine,
        } => {
            let needs_repo = proofs
                .iter()
                .copied()
                .find(|&id| proof(id).is_some_and(|proof| proof.needs_repo));
            if let (Some(id), None) = (needs_repo, &repo) {
                return Err(run_error(format!(
                    "Proof {id} needs --repo, a disposable repository"
                )));
            }
            Command::Run(RunArgs {
                proofs,
                receipt,
                repo,
                model,
                parallel,
                engine,
            })
        }
        Line::LinkListen { link, key_file } => Command::LinkListen(link.args(key_file, None, None)),
        Line::LinkDial {
            link,
            to,
            firewall_prompt,
        } => Command::LinkDial(link.args(None, Some(to), firewall_prompt)),
    })
}

/// Proves the BYOC runner's platform assumptions on this computer, and writes a receipt for each
/// proof.
#[derive(Parser)]
#[command(name = "byoc-proofs", version)]
struct Cli {
    #[command(subcommand)]
    command: Line,
}

#[derive(Subcommand)]
enum Line {
    /// Runs proofs, and rewrites the receipt file after each one.
    Run {
        /// The proofs to run, in this order: numbers from 1 to 10, comma-separated, or `all`.
        #[arg(long, value_name = "LIST", value_parser = proof_list)]
        proofs: Proofs,
        /// The receipt file to write.
        #[arg(long, value_name = "PATH")]
        receipt: PathBuf,
        /// Proof 8's disposable repository: https://github.com/OWNER/NAME.
        #[arg(long, value_name = "URL", value_parser = repository)]
        repo: Option<RepoRef>,
        /// The model for the proofs' sessions, instead of the runtime's default.
        #[arg(long, value_name = "ID", value_parser = NonEmptyStringValueParser::new())]
        model: Option<String>,
        /// Proof 7's numbers of sessions at once, comma-separated, in increasing order.
        #[arg(long, value_name = "LIST", value_parser = session_counts, default_value = "3,6,9")]
        parallel: Counts,
        /// The engine's endpoint, such as npipe:////./pipe/docker_engine, instead of the first
        /// that answers.
        #[arg(long, value_name = "URI", value_parser = NonEmptyStringValueParser::new())]
        engine: Option<String>,
    },
    /// Listens for Proof 5's dialer, and echoes what it sends.
    LinkListen {
        #[command(flatten)]
        link: Link,
        /// The listener's key, created when it's missing, so that a restarted listener keeps its
        /// ID.
        #[arg(long, value_name = "PATH")]
        key_file: Option<PathBuf>,
    },
    /// Dials Proof 5's listener, and measures the link.
    LinkDial {
        #[command(flatten)]
        link: Link,
        /// The listener's address: the .addr.json file beside its receipt.
        #[arg(long, value_name = "PATH")]
        to: PathBuf,
        /// Whether Windows asked to let byoc-proofs through its firewall.
        #[arg(
            long,
            value_name = "ANSWER",
            value_parser = PossibleValuesParser::new(["yes", "no"]).map(|answer| answer == "yes")
        )]
        firewall_prompt: Option<bool>,
    },
}

/// The options that both link commands take.
#[derive(Args)]
struct Link {
    /// The receipt file to write.
    #[arg(long, value_name = "PATH")]
    receipt: PathBuf,
    /// Proof 5's scenario.
    #[arg(long, value_name = "NAME", value_parser = SCENARIOS)]
    scenario: String,
    /// The relay: none, n0 for n0's public relays, or a relay's URL.
    #[arg(long, value_name = "RELAY", value_parser = relay, default_value = "n0")]
    relay: RelayChoice,
    /// Turns direct paths off, so that everything goes through the relay.
    #[arg(long)]
    relay_only: bool,
}

impl Link {
    fn args(
        self,
        key_file: Option<PathBuf>,
        to: Option<PathBuf>,
        firewall_prompt: Option<bool>,
    ) -> LinkArgs {
        LinkArgs {
            receipt: self.receipt,
            scenario: self.scenario,
            relay: self.relay,
            relay_only: self.relay_only,
            key_file,
            to,
            firewall_prompt,
        }
    }
}

#[derive(Clone)]
struct Proofs(Vec<u8>);

#[derive(Clone)]
struct Counts(Vec<u32>);

/// A usage error of `run`, with its usage.
fn run_error(message: String) -> UsageError {
    let mut cli = Cli::command();
    cli.build();
    let run = cli
        .find_subcommand_mut("run")
        .expect("byoc-proofs has a run command");
    UsageError(run.error(ErrorKind::MissingRequiredArgument, message))
}

/// `all`, or proof numbers separated by commas, each listed once.
fn proof_list(list: &str) -> Result<Proofs, String> {
    if list == "all" {
        return Ok(Proofs(PROOFS.iter().map(|proof| proof.id).collect()));
    }
    let mut ids = Vec::new();
    for item in list.split(',') {
        let id = item
            .trim()
            .parse()
            .ok()
            .filter(|&id| proof(id).is_some())
            .ok_or_else(|| {
                format!("{item:?} is not a proof's number: proofs are numbered from 1 to 10")
            })?;
        if ids.contains(&id) {
            return Err(format!("Proof {id} is listed twice"));
        }
        ids.push(id);
    }
    Ok(Proofs(ids))
}

/// Numbers of sessions separated by commas, each from 1 to 256, in increasing order.
fn session_counts(list: &str) -> Result<Counts, String> {
    let mut counts: Vec<u32> = Vec::new();
    for item in list.split(',') {
        let count = item
            .trim()
            .parse()
            .ok()
            .filter(|count| (1..=MAX_PARALLEL).contains(count))
            .ok_or_else(|| {
                format!("{item:?} is not a number of sessions from 1 to {MAX_PARALLEL}")
            })?;
        if counts.last().is_some_and(|&last| count <= last) {
            return Err("the numbers of sessions must increase".to_owned());
        }
        counts.push(count);
    }
    Ok(Counts(counts))
}

/// `https://github.com/OWNER/NAME`, as GitHub spells a repository's URL.
fn repository(url: &str) -> Result<RepoRef, String> {
    let (owner, name) = url
        .strip_prefix(REPO_PREFIX)
        .and_then(|path| path.split_once('/'))
        .filter(|&(owner, name)| is_owner(owner) && is_name(name))
        .ok_or_else(|| format!("expected a GitHub repository's URL, {REPO_PREFIX}OWNER/NAME"))?;
    Ok(RepoRef {
        owner: owner.to_owned(),
        name: name.to_owned(),
    })
}

/// A user's or an organization's login: up to 39 letters, digits and hyphens, starting with a
/// letter or a digit.
fn is_owner(owner: &str) -> bool {
    owner.len() <= 39
        && owner
            .bytes()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        && owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// A repository's name: up to 100 letters, digits, `_`, `.` and `-`, but neither `.` nor `..`.
fn is_name(name: &str) -> bool {
    (1..=100).contains(&name.len())
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

/// `none`, `n0`, or a relay's URL.
fn relay(choice: &str) -> Result<RelayChoice, String> {
    match choice {
        "none" => Ok(RelayChoice::None),
        "n0" => Ok(RelayChoice::N0),
        url if url.starts_with("https://") || url.starts_with("http://") => {
            Ok(RelayChoice::Url(url.to_owned()))
        }
        _ => Err("expected none, n0, or a relay's http:// or https:// URL".to_owned()),
    }
}

#[cfg(test)]
mod tests;
