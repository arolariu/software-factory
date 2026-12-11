//! Pairing ticket parsing and validation (`sf-pair-1.<base64url-nopad>`).
//!
//! Ticket secrets are kept in [`Zeroizing<String>`] and redacted from `Debug` and error output so
//! they never leak to logs, UI responses, or persisted files.

use std::fmt;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use factory_link::{LinkAddr, validate_endpoint_id, validate_relay_url};
use serde::{Deserialize, Deserializer, Serialize};
use thiserror::Error;
use zeroize::Zeroizing;

/// Required prefix for version-1 pairing tickets.
pub const TICKET_PREFIX: &str = "sf-pair-1.";

/// Supported ticket payload schema version.
pub const TICKET_VERSION: u32 = 1;

/// Maximum accepted raw ticket length in bytes before decoding.
pub const MAX_TICKET_BYTES: usize = 4096;

/// Errors returned while parsing or validating a pairing ticket.
///
/// None of these variants retain raw ticket text, decoded JSON, or secret values.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum TicketError {
    #[error("pairing ticket exceeds maximum length of {max} bytes")]
    TooLarge { max: usize },
    #[error("pairing ticket must start with \"{TICKET_PREFIX}\"")]
    InvalidPrefix,
    #[error("pairing ticket payload is not valid base64url")]
    InvalidBase64,
    #[error("pairing ticket payload is not valid UTF-8")]
    InvalidUtf8,
    #[error("pairing ticket payload is not valid JSON")]
    InvalidJson,
    #[error("unsupported pairing ticket version: {version}")]
    UnsupportedVersion { version: u32 },
    #[error("pairing ticket secret must not be empty")]
    EmptySecret,
    #[error("pairing ticket gateway ID is not a valid endpoint ID")]
    InvalidGatewayId,
    #[error("pairing ticket gateway relay URL is not valid")]
    InvalidRelayUrl,
    #[error("pairing ticket gateway must include at least one direct address or a relay URL")]
    UnroutableGateway,
}

/// A validated pairing ticket ready for a single `pair.claim` exchange over `factory-link`.
#[derive(Clone, PartialEq)]
pub struct PairingTicket {
    pub gateway: LinkAddr,
    pub secret: Zeroizing<String>,
    pub instance_name: Option<String>,
}

impl fmt::Debug for PairingTicket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingTicket")
            .field("gateway", &self.gateway)
            .field("secret", &"<redacted>")
            .field("instance_name", &self.instance_name)
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTicketPayload {
    v: u32,
    gateway: LinkAddr,
    #[serde(deserialize_with = "deserialize_zeroizing_string")]
    secret: Zeroizing<String>,
    #[serde(default)]
    instance_name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EncodeTicketPayload<'a> {
    v: u32,
    gateway: &'a LinkAddr,
    secret: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    instance_name: Option<&'a str>,
}

fn deserialize_zeroizing_string<'de, D>(deserializer: D) -> Result<Zeroizing<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Zeroizing::new)
}

impl PairingTicket {
    /// Parses and validates a pasted pairing ticket, trimming surrounding clipboard whitespace.
    pub fn parse(raw: &str) -> Result<PairingTicket, TicketError> {
        if raw.len() > MAX_TICKET_BYTES {
            return Err(TicketError::TooLarge {
                max: MAX_TICKET_BYTES,
            });
        }

        let trimmed = raw.trim();
        let encoded = trimmed
            .strip_prefix(TICKET_PREFIX)
            .ok_or(TicketError::InvalidPrefix)?;

        let decoded = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(encoded)
                .map_err(|_| TicketError::InvalidBase64)?,
        );
        let json_text = std::str::from_utf8(&decoded).map_err(|_| TicketError::InvalidUtf8)?;
        let payload: RawTicketPayload =
            serde_json::from_str(json_text).map_err(|_| TicketError::InvalidJson)?;

        if payload.v != TICKET_VERSION {
            return Err(TicketError::UnsupportedVersion { version: payload.v });
        }
        if payload.secret.trim().is_empty() {
            return Err(TicketError::EmptySecret);
        }
        validate_endpoint_id(&payload.gateway.id).map_err(|_| TicketError::InvalidGatewayId)?;
        if let Some(relay) = payload.gateway.relay.as_deref() {
            validate_relay_url(relay).map_err(|_| TicketError::InvalidRelayUrl)?;
        }
        if payload.gateway.direct.is_empty() && payload.gateway.relay.is_none() {
            return Err(TicketError::UnroutableGateway);
        }

        let instance_name = payload
            .instance_name
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty());

        Ok(PairingTicket {
            gateway: payload.gateway,
            secret: payload.secret,
            instance_name,
        })
    }

    /// Returns the display instance name, falling back to a short prefix of the gateway ID.
    pub fn display_instance_name(&self) -> String {
        if let Some(name) = &self.instance_name {
            return name.clone();
        }
        let short: String = self.gateway.id.chars().take(12).collect();
        short
    }

    /// Encodes a version-1 pairing ticket string for use in tests.
    pub fn encode_for_test(
        gateway: &LinkAddr,
        secret: &str,
        instance_name: Option<&str>,
    ) -> String {
        let payload = EncodeTicketPayload {
            v: TICKET_VERSION,
            gateway,
            secret,
            instance_name,
        };
        let bytes = serde_json::to_vec(&payload).expect("ticket payload serializes to JSON");
        format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
    }
}

#[cfg(test)]
mod tests;
