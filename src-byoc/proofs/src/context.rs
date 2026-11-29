//! The proof context: what every proof gets from the run.

use std::{path::PathBuf, sync::Arc, time::Duration};

use factory_runner::engine::Engine;

use crate::{cli::RepoRef, device_flow::Grant, receipt::Secrets};

/// What the run set up before the proofs, from the command line, the device flow and the engine.
#[allow(dead_code, reason = "Tasks 11 and 12's proofs read them")]
pub struct ProofContext {
    /// The engine, when a selected proof needs one: the one `--engine` selected, or else the
    /// first that answered.
    pub engine: Option<Engine>,
    /// The run's grant from the device flow, when a selected proof needs one.
    pub grant: Option<Grant>,
    /// The GitHub App's client ID, for refreshes and further device flows. It's empty when no
    /// selected proof needs a grant.
    pub client_id: String,
    /// GitHub's client, from [`github_client`]. It's also a `FormPost`.
    pub http: reqwest::Client,
    /// Proof 8's disposable repository.
    pub repo: Option<RepoRef>,
    /// The model for the proofs' sessions, instead of the runtime's default.
    pub model: Option<String>,
    /// Proof 7's numbers of sessions at once.
    pub parallel: Vec<u32>,
    /// The runner's data directory, with its settings and the sessions' directories.
    pub data: PathBuf,
    /// Every secret that the run has seen. A proof remembers each secret as soon as it has it.
    pub secrets: Secrets,
    /// The longest that a proof waits for something it expects, such as the runtime's own token
    /// refresh in Proof 2.
    pub deadline: Duration,
    /// Shows the operator a line of progress.
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

/// An HTTP client for GitHub, with reqwest's own TLS setup. It follows no redirects, so that a
/// form or a token goes nowhere but where it was sent.
pub fn github_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("byoc-proofs/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
}
