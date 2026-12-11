//! The iroh transport for the runner link: one QUIC connection between a runner and the factory's
//! gateway, dialed by key and encrypted end to end. Paths are direct when they can be, and
//! otherwise go through a relay. Addresses come only from tickets and the relay, never from DNS
//! discovery.

use std::{fmt, net::SocketAddr, time::Duration};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, KeyParsingError, RelayMap, RelayMode, RelayUrl,
    RelayUrlParseError, SecretKey, TransportAddr,
    endpoint::{
        BindError, ConnectError, Connection, ConnectionError, InvalidSocketAddr, PortmapperConfig,
        VarInt, presets,
    },
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::time::timeout;

pub use iroh::endpoint::{RecvStream, SendStream};

/// The runner link's protocol, which both ends negotiate during the handshake.
pub const ALPN: &[u8] = b"software-factory/runner-link/1";

const RELAY_WAIT: Duration = Duration::from_secs(10);
const MAX_BACKOFF_SECS: u64 = 30;
/// The code that closes a connection whose key isn't allowed.
const NOT_ALLOWED: VarInt = VarInt::from_u32(1);

/// The relay an endpoint registers with, for peers it can't reach directly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayChoice {
    /// Direct paths only.
    None,
    /// n0's public relays.
    N0,
    /// A relay of our own, such as a self-hosted `iroh-relay`.
    Url(String),
}

/// How to reach an endpoint: its ID, which is its public key, its direct addresses, and its
/// relay's URL.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LinkAddr {
    pub id: String,
    pub direct: Vec<SocketAddr>,
    pub relay: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathKind {
    Direct,
    Relay,
}

/// How [`LinkEndpoint::accept_with`] disposes of an incoming connection after the handshake.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AcceptDecision {
    /// Hand the connection to the caller.
    Allow,
    /// Close cleanly with application error code 0 (for example, temporary capacity limits).
    CloseGraceful,
    /// Close with `NOT_ALLOWED` (error code 1) to signal that the peer's key is refused.
    Refuse,
}

#[derive(Debug, Error)]
pub enum LinkError {
    #[error("{url:?} is not a valid relay URL: {source}")]
    InvalidRelayUrl {
        url: String,
        source: RelayUrlParseError,
    },
    #[error("{id:?} is not a valid endpoint ID: {source}")]
    InvalidId { id: String, source: KeyParsingError },
    #[error("could not bind the endpoint to {address}: {source}")]
    BindAddress {
        address: SocketAddr,
        source: InvalidSocketAddr,
    },
    #[error("could not bind the endpoint: {0}")]
    Bind(#[from] BindError),
    #[error("the relay did not answer within {} seconds", RELAY_WAIT.as_secs())]
    RelayTimeout,
    #[error("could not connect: {0}")]
    Connect(#[from] ConnectError),
    #[error("the peer refused this endpoint's key")]
    Refused,
    #[error("the connection failed: {0}")]
    Connection(#[source] ConnectionError),
    #[error("the endpoint is closed")]
    Closed,
}

impl From<ConnectionError> for LinkError {
    fn from(error: ConnectionError) -> Self {
        match error {
            ConnectionError::ApplicationClosed(close) if close.error_code == NOT_ALLOWED => {
                LinkError::Refused
            }
            error => LinkError::Connection(error),
        }
    }
}

/// One end of the runner link.
pub struct LinkEndpoint {
    endpoint: Endpoint,
    has_relay: bool,
}

// iroh's own `Debug` runs to tens of kilobytes of internal state.
impl fmt::Debug for LinkEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkEndpoint")
            .field("id", &self.id())
            .finish_non_exhaustive()
    }
}

impl LinkEndpoint {
    /// Binds an endpoint with this key on every interface. With `direct_paths` false, it binds
    /// none, and everything goes through the relay.
    pub async fn bind(
        secret: [u8; 32],
        relay: RelayChoice,
        direct_paths: bool,
    ) -> Result<LinkEndpoint, LinkError> {
        Self::bind_on(secret, relay, direct_paths, None).await
    }

    /// Like [`Self::bind`], but direct paths use `address` alone when it's set. Bound to
    /// `127.0.0.1`, direct paths never leave this computer, and Windows Firewall never asks about
    /// the program.
    pub async fn bind_on(
        secret: [u8; 32],
        relay: RelayChoice,
        direct_paths: bool,
        address: Option<SocketAddr>,
    ) -> Result<LinkEndpoint, LinkError> {
        let has_relay = relay != RelayChoice::None;
        let relay_mode = match relay {
            RelayChoice::None => RelayMode::Disabled,
            RelayChoice::N0 => RelayMode::Default,
            RelayChoice::Url(url) => RelayMode::Custom(RelayMap::from(relay_url(&url)?)),
        };
        let mut builder = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(&secret))
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(relay_mode);
        if !direct_paths {
            builder = builder.clear_ip_transports();
        } else if let Some(address) = address {
            builder = builder
                .clear_ip_transports()
                .bind_addr(address)
                .map_err(|source| LinkError::BindAddress { address, source })?;
            if address.ip().is_loopback() {
                // A router can't forward a port to loopback, and asking it would reach the network.
                builder = builder.portmapper_config(PortmapperConfig::Disabled);
            }
        }
        Ok(LinkEndpoint {
            endpoint: builder.bind().await?,
            has_relay,
        })
    }

    pub fn id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// This endpoint's address, for a ticket. With a relay, it waits up to 10 seconds for the
    /// relay, so that the address includes it.
    pub async fn addr(&self) -> Result<LinkAddr, LinkError> {
        if self.has_relay {
            timeout(RELAY_WAIT, self.endpoint.online())
                .await
                .map_err(|_| LinkError::RelayTimeout)?;
        }
        let addr = self.endpoint.addr();
        Ok(LinkAddr {
            id: addr.id.to_string(),
            direct: addr.ip_addrs().copied().collect(),
            relay: addr.relay_urls().next().map(ToString::to_string),
        })
    }

    /// Connects to the endpoint whose key is `to.id`. A peer that refuses this endpoint's key
    /// closes the connection right after the handshake, so the refusal comes afterwards: as
    /// [`LinkError::Refused`] from `open` and `accept_stream`, and as a lost connection on streams
    /// already open.
    pub async fn dial(&self, to: &LinkAddr) -> Result<LinkConnection, LinkError> {
        let id: EndpointId = to.id.parse().map_err(|source| LinkError::InvalidId {
            id: to.id.clone(),
            source,
        })?;
        let relay = to.relay.as_deref().map(relay_url).transpose()?;
        let addr = EndpointAddr::from_parts(
            id,
            to.direct
                .iter()
                .copied()
                .map(TransportAddr::Ip)
                .chain(relay.map(TransportAddr::Relay)),
        );
        Ok(LinkConnection {
            connection: self.endpoint.connect(addr, ALPN).await?,
        })
    }

    /// Waits for a connection from an ID that `allowed` accepts. It closes connections from
    /// other IDs with error code 1.
    pub async fn accept(
        &self,
        allowed: &(dyn Fn(&str) -> bool + Send + Sync),
    ) -> Result<LinkConnection, LinkError> {
        self.accept_with(&|id| {
            if allowed(id) {
                AcceptDecision::Allow
            } else {
                AcceptDecision::Refuse
            }
        })
        .await
    }

    /// Waits for a connection for which `decide` returns [`AcceptDecision::Allow`]. Connections
    /// receiving [`AcceptDecision::CloseGraceful`] are closed cleanly with error code 0, and
    /// connections receiving [`AcceptDecision::Refuse`] are closed with error code 1.
    pub async fn accept_with(
        &self,
        decide: &(dyn Fn(&str) -> AcceptDecision + Send + Sync),
    ) -> Result<LinkConnection, LinkError> {
        loop {
            let incoming = self.endpoint.accept().await.ok_or(LinkError::Closed)?;
            // A failed handshake is the peer's problem: keep accepting.
            let Ok(connection) = incoming.await else {
                continue;
            };
            match decide(&connection.remote_id().to_string()) {
                AcceptDecision::Allow => return Ok(LinkConnection { connection }),
                AcceptDecision::CloseGraceful => {
                    connection.close(VarInt::from_u32(0), b"closed");
                }
                AcceptDecision::Refuse => {
                    connection.close(NOT_ALLOWED, b"this key is not allowed");
                }
            }
        }
    }

    /// Closes every connection, and waits briefly for the peers to acknowledge.
    pub async fn close(self) {
        self.endpoint.close().await;
    }
}

pub struct LinkConnection {
    connection: Connection,
}

impl fmt::Debug for LinkConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkConnection")
            .field("remote_id", &self.remote_id())
            .finish_non_exhaustive()
    }
}

impl LinkConnection {
    pub fn remote_id(&self) -> String {
        self.connection.remote_id().to_string()
    }

    /// The path the connection sends on now, if one is selected.
    pub fn path(&self) -> Option<PathKind> {
        let paths = self.connection.paths();
        let selected = paths.iter().find(|path| path.is_selected())?;
        if selected.is_relay() {
            Some(PathKind::Relay)
        } else if selected.is_ip() {
            Some(PathKind::Direct)
        } else {
            None
        }
    }

    /// Opens a stream in both directions. The peer sees it once something is written to it.
    pub async fn open(&self) -> Result<(SendStream, RecvStream), LinkError> {
        Ok(self.connection.open_bi().await?)
    }

    /// Waits for the peer to open a stream.
    pub async fn accept_stream(&self) -> Result<(SendStream, RecvStream), LinkError> {
        Ok(self.connection.accept_bi().await?)
    }

    /// Closes the connection with `NOT_ALLOWED` (code 1), signalling that the peer's key is not
    /// allowed.
    pub fn close_refused(&self) {
        self.connection
            .close(NOT_ALLOWED, b"this key is not allowed");
    }

    /// Closes the connection cleanly with application error code 0.
    pub fn close_graceful(&self) {
        self.connection.close(VarInt::from_u32(0), b"closed");
    }
}

/// How long to wait before reconnect attempt `attempt`, counting from 0: 1, 2, 4, 8 and 16
/// seconds, then 30 seconds from then on.
pub fn backoff(attempt: u32) -> Duration {
    let secs = 1u64
        .checked_shl(attempt)
        .map_or(MAX_BACKOFF_SECS, |secs| secs.min(MAX_BACKOFF_SECS));
    Duration::from_secs(secs)
}

/// A new endpoint key, from the operating system's random source.
pub fn generate_secret() -> [u8; 32] {
    let mut secret = [0; 32];
    getrandom::fill(&mut secret).expect("the operating system's random source works");
    secret
}

/// Validates that `id` parses as an iroh endpoint ID (public key).
pub fn validate_endpoint_id(id: &str) -> Result<(), LinkError> {
    let _: EndpointId = id.parse().map_err(|source| LinkError::InvalidId {
        id: id.to_owned(),
        source,
    })?;
    Ok(())
}

/// Validates that `url` parses as an iroh relay URL.
pub fn validate_relay_url(url: &str) -> Result<(), LinkError> {
    relay_url(url).map(|_| ())
}

/// Derives the public endpoint ID string for a 32-byte Ed25519 secret key.
pub fn public_id_from_secret(secret: &[u8; 32]) -> String {
    SecretKey::from_bytes(secret).public().to_string()
}

fn relay_url(url: &str) -> Result<RelayUrl, LinkError> {
    url.parse().map_err(|source| LinkError::InvalidRelayUrl {
        url: url.to_owned(),
        source,
    })
}

#[cfg(test)]
mod tests;
