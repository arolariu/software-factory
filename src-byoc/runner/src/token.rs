//! Tokens: the Copilot tokens that the factory issues for sessions, and the connection tokens that
//! let only the runner drive the runtimes it starts.

use std::fmt;

use async_trait::async_trait;
use thiserror::Error;
use zeroize::Zeroizing;

/// A token, with the seconds it had left when it was issued. It's wiped from memory when it's
/// dropped, and its `Debug` hides it.
#[derive(Clone)]
pub struct SecretToken {
    value: Zeroizing<String>,
    pub expires_in_secs: u32,
}

impl SecretToken {
    pub fn new(value: String, expires_in_secs: u32) -> Self {
        SecretToken {
            value: Zeroizing::new(value),
            expires_in_secs,
        }
    }

    /// The token itself, only for where it's used: never for argv, a log, an error message or a
    /// file.
    pub fn expose(&self) -> &str {
        &self.value
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretToken(***)")
    }
}

/// Why a session's runtime asks for a Copilot token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenReason {
    /// Its first token, when the session is created or resumed.
    Initial,
    /// A new token, when its own nears expiry.
    Refresh,
}

/// Gets Copilot tokens from the factory, for the sessions whose leases the runner holds.
#[async_trait]
pub trait TokenSource: Send + Sync {
    async fn copilot_token(
        &self,
        session_id: &str,
        reason: TokenReason,
    ) -> Result<SecretToken, TokenError>;
}

/// Why no token was issued. The message never holds a token.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("could not get a Copilot token: {0}")]
pub struct TokenError(pub String);

/// A new connection token for a session container's runtime: 32 random bytes from the operating
/// system, as 64 lower-case hex characters. Hex never starts with `gh` or `github_pat_`, so the
/// runtime's entrypoint, which rejects values shaped like GitHub tokens, accepts it.
pub fn connection_token() -> Zeroizing<String> {
    let mut bytes = Zeroizing::new([0_u8; 32]);
    getrandom::fill(&mut *bytes).expect("the operating system's random source works");
    Zeroizing::new(hex::encode(bytes.as_slice()))
}

#[cfg(test)]
mod tests;
