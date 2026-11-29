//! The proof context: what every proof gets from the run.

use std::{
    path::PathBuf,
    sync::{Arc, PoisonError, RwLock},
    time::Duration,
};

use factory_runner::engine::Engine;
use tokio::sync::OnceCell;

use crate::{
    cli::RepoRef,
    device_flow::{FlowError, FormPost, Grant, refresh},
    receipt::Secrets,
};

/// What the run set up before the proofs, from the command line, the device flow and the engine.
pub struct ProofContext {
    /// The engine, when a selected proof needs one: the one `--engine` selected, or else the
    /// first that answered.
    pub engine: Option<Engine>,
    /// The run's grant from the device flow, when a selected proof needs one. Proof 2 replaces it
    /// with [`Self::refresh_grant`], so a proof reads it with [`Self::grant`] when it uses it. It's
    /// shared, so that a session's token provider can read it at each call.
    pub grant: Arc<RwLock<Option<Grant>>>,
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
    #[allow(dead_code, reason = "Task 12's Proof 7 reads it")]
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
    /// The session image's tag, once the run's first session has made sure that the engine has
    /// the image.
    pub session_image: OnceCell<String>,
}

impl ProofContext {
    /// The run's grant as it is now.
    pub fn grant(&self) -> Option<Grant> {
        self.grant
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Refreshes the run's grant, which ends both of its old tokens, and keeps the new grant for
    /// the proofs that follow. The new tokens are remembered as secrets before anything else.
    pub async fn refresh_grant(&self, http: &dyn FormPost) -> Result<Grant, FlowError> {
        let current = self.grant().ok_or(FlowError::NoGrant)?;
        let new = refresh(http, &self.client_id, &current).await?;
        self.secrets.remember(new.access.expose());
        self.secrets.remember(&new.refresh);
        *self.grant.write().unwrap_or_else(PoisonError::into_inner) = Some(new.clone());
        Ok(new)
    }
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

#[cfg(test)]
mod tests;
