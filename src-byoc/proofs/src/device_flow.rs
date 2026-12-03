//! GitHub's device flow, for development only. The proofs get their Copilot grants, GitHub App user
//! tokens, from it, as the factory will get a runner's BYOC grant.

use std::{error::Error as StdError, fmt, time::Duration};

use async_trait::async_trait;
use factory_runner::token::SecretToken;
use reqwest::header::ACCEPT;
use serde_json::Value;
use thiserror::Error;
use zeroize::Zeroizing;

pub const DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
pub const TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// The polling interval when GitHub doesn't give one, as RFC 8628 says.
const DEFAULT_INTERVAL_SECS: u64 = 5;
/// What each `slow_down` adds to the polling interval.
const SLOW_DOWN: Duration = Duration::from_secs(5);
const MISSING_EXPIRES_IN: &str =
    "no expires_in: enable expiring user-to-server tokens on the GitHub App";

/// A GitHub App user token, and the refresh token that replaces it. Refreshing ends both. A clone
/// is wiped from memory too.
#[derive(Clone)]
pub struct Grant {
    pub access: SecretToken,
    pub refresh: Zeroizing<String>,
}

impl fmt::Debug for Grant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Grant(***)")
    }
}

/// Why the device flow or a refresh failed. The message never holds a token or a device code.
#[derive(Debug, Error)]
pub enum FlowError {
    #[error("could not reach GitHub: {0}")]
    Unreachable(String),
    #[error("GitHub answered unexpectedly: {0}")]
    Unexpected(String),
    #[error("GitHub refused: {0}")]
    Refused(String),
    #[error("the device code was denied")]
    Denied,
    #[error("the device code expired before it was approved")]
    Expired,
    #[error("the run has no grant to refresh")]
    NoGrant,
}

/// Posts forms to GitHub.
#[async_trait]
pub trait FormPost: Send + Sync {
    /// Posts `form` to `url`, accepting JSON, and returns GitHub's answer, which may be an OAuth
    /// error.
    async fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<Value, FlowError>;
}

#[async_trait]
pub trait Sleeper: Send + Sync {
    async fn sleep(&self, duration: Duration);
}

/// Sleeps on tokio's timer.
pub struct TokioSleeper;

#[async_trait]
impl Sleeper for TokioSleeper {
    async fn sleep(&self, duration: Duration) {
        tokio::time::sleep(duration).await;
    }
}

#[async_trait]
impl FormPost for reqwest::Client {
    async fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<Value, FlowError> {
        let response = reqwest::Client::post(self, url)
            .header(ACCEPT, "application/json")
            .form(form)
            .send()
            .await
            .map_err(|error| FlowError::Unreachable(with_causes(&error)))?;
        let status = response.status();
        let answer: Value = response
            .json()
            .await
            .map_err(|_| FlowError::Unexpected(format!("HTTP {status}, without JSON")))?;
        if !status.is_success() && oauth_error(&answer).is_none() {
            return Err(FlowError::Unexpected(format!("HTTP {status}")));
        }
        Ok(answer)
    }
}

/// Runs the device flow. It shows the verification URL and the user code through `show`, then
/// polls until the user approves the code, denies it, or lets it expire.
pub async fn authorize(
    http: &dyn FormPost,
    sleeper: &dyn Sleeper,
    client_id: &str,
    show: &(dyn Fn(&str) + Send + Sync),
) -> Result<Grant, FlowError> {
    let code = http
        .post(DEVICE_CODE_URL, &[("client_id", client_id)])
        .await?;
    if oauth_error(&code).is_some() {
        return Err(refused(&code));
    }
    let device_code = Zeroizing::new(text(&code, "device_code")?);
    let user_code = text(&code, "user_code")?;
    let uri = text(&code, "verification_uri")?;
    let mut interval = Duration::from_secs(
        code.get("interval")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_INTERVAL_SECS),
    );
    show(&format!("Open {uri} and enter the code {user_code}."));

    let poll = [
        ("client_id", client_id),
        ("device_code", device_code.as_str()),
        ("grant_type", DEVICE_CODE_GRANT),
    ];
    loop {
        let answer = http.post(TOKEN_URL, &poll).await?;
        match oauth_error(&answer) {
            None => return granted(&answer),
            Some("authorization_pending") => {}
            Some("slow_down") => interval += SLOW_DOWN,
            Some("access_denied") => return Err(FlowError::Denied),
            Some("expired_token") => return Err(FlowError::Expired),
            Some(_) => return Err(refused(&answer)),
        }
        sleeper.sleep(interval).await;
    }
}

/// Refreshes `grant`, which ends both of its tokens. It sends no client secret: GitHub refreshes
/// tokens from the device flow without one.
pub async fn refresh(
    http: &dyn FormPost,
    client_id: &str,
    grant: &Grant,
) -> Result<Grant, FlowError> {
    let form = [
        ("client_id", client_id),
        ("grant_type", "refresh_token"),
        ("refresh_token", grant.refresh.as_str()),
    ];
    let answer = http.post(TOKEN_URL, &form).await?;
    if oauth_error(&answer).is_some() {
        return Err(refused(&answer));
    }
    granted(&answer)
}

/// Whether `id` is a GitHub App's client ID, `^Iv[0-9A-Za-z.]{8,}$`. Only a GitHub App's user
/// tokens expire, and refresh.
pub fn is_app_client_id(id: &str) -> bool {
    id.strip_prefix("Iv").is_some_and(|rest| {
        rest.len() >= 8
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.')
    })
}

/// The grant in GitHub's answer.
fn granted(answer: &Value) -> Result<Grant, FlowError> {
    let expires_in = answer
        .get("expires_in")
        .and_then(Value::as_u64)
        .ok_or_else(|| FlowError::Unexpected(MISSING_EXPIRES_IN.to_owned()))?;
    Ok(Grant {
        access: SecretToken::new(
            text(answer, "access_token")?,
            u32::try_from(expires_in).unwrap_or(u32::MAX),
        ),
        refresh: Zeroizing::new(text(answer, "refresh_token")?),
    })
}

/// The string `field` of GitHub's answer, which mustn't be empty.
fn text(answer: &Value, field: &str) -> Result<String, FlowError> {
    answer
        .get(field)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| FlowError::Unexpected(format!("no {field}")))
}

/// The OAuth error that GitHub answered with, if any.
fn oauth_error(answer: &Value) -> Option<&str> {
    answer.get("error").and_then(Value::as_str)
}

fn refused(answer: &Value) -> FlowError {
    let error = oauth_error(answer).unwrap_or("an unnamed error");
    FlowError::Refused(
        match answer.get("error_description").and_then(Value::as_str) {
            Some(description) => format!("{error}: {description}"),
            None => error.to_owned(),
        },
    )
}

/// An error and its causes, leaving out a cause that the message already includes.
fn with_causes(error: &dyn StdError) -> String {
    let mut text = error.to_string();
    let mut cause = error.source();
    while let Some(next) = cause {
        let more = next.to_string();
        if !text.contains(&more) {
            text = format!("{text}: {more}");
        }
        cause = next.source();
    }
    text
}

#[cfg(test)]
pub(crate) mod tests;
