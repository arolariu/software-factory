//! Newline-delimited JSON-RPC 2.0 wire types and framing for the `factory-link` runner stream.

use std::{fmt, io};

use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{self, Error as _},
    ser::SerializeMap,
};
use serde_json::{Map, Value};
use thiserror::Error;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

use crate::pairing::PairingState;

/// Runner-link protocol version spoken by this runner.
pub const PROTOCOL_VERSION: u32 = 1;

/// JSON-RPC version string required on every envelope.
pub const JSONRPC_VERSION: &str = "2.0";

/// Maximum newline-delimited JSON-RPC frame size in bytes (1 MiB, per threat-model B7.5).
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Default heartbeat interval in seconds when the gateway omits `heartbeatIntervalSecs`.
pub const DEFAULT_HEARTBEAT_INTERVAL_SECS: u64 = 30;

/// JSON-RPC method names exchanged on the runner link.
pub const METHOD_PAIR_CLAIM: &str = "pair.claim";
pub const METHOD_HELLO: &str = "hello";
pub const METHOD_HEARTBEAT: &str = "heartbeat";
pub const METHOD_RUNNER_UNPAIR: &str = "runner.unpair";
pub const METHOD_PAIRING_UPDATED: &str = "pairing.updated";
pub const METHOD_RUNNER_UNPAIRED: &str = "runner.unpaired";

/// Standard JSON-RPC 2.0 error codes.
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL_ERROR: i64 = -32603;

/// Canonical host platform label (`"windows"`, `"macos"`, or `"linux"`).
pub fn host_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// Canonical host CPU architecture label (`"x64"` or `"arm64"`).
pub fn host_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    }
}

/// Errors returned when encoding, writing, reading, or decoding JSON-RPC frames.
#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("stream I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("JSON-RPC frame exceeds maximum size of {max} bytes")]
    FrameTooLarge { max: usize },
    #[error("unexpected end of stream inside a JSON-RPC frame")]
    UnexpectedEof,
    #[error("invalid JSON-RPC frame: {0}")]
    InvalidJson(String),
}

/// A JSON-RPC 2.0 request/response identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcId {
    Number(u64),
    String(String),
}

impl From<u64> for JsonRpcId {
    fn from(value: u64) -> Self {
        Self::Number(value)
    }
}

impl From<String> for JsonRpcId {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<&str> for JsonRpcId {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

/// Standard JSON-RPC 2.0 error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcErrorObject {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// A JSON-RPC 2.0 message multiplexed on the bidirectional runner-link stream.
///
/// [`fmt::Debug`] redacts `params` when `method == METHOD_PAIR_CLAIM` so pairing ticket secrets
/// never appear in logs or panic/error traces.
#[derive(Clone, PartialEq)]
pub enum JsonRpcMessage {
    Request {
        id: JsonRpcId,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    Response {
        id: JsonRpcId,
        result: Value,
    },
    Error {
        id: Option<JsonRpcId>,
        error: JsonRpcErrorObject,
    },
}

impl fmt::Debug for JsonRpcMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Request { id, method, params } => {
                let mut s = f.debug_struct("Request");
                s.field("id", id).field("method", method);
                if method == METHOD_PAIR_CLAIM {
                    s.field("params", &"<redacted>");
                } else {
                    s.field("params", params);
                }
                s.finish()
            }
            Self::Notification { method, params } => {
                let mut s = f.debug_struct("Notification");
                s.field("method", method);
                if method == METHOD_PAIR_CLAIM {
                    s.field("params", &"<redacted>");
                } else {
                    s.field("params", params);
                }
                s.finish()
            }
            Self::Response { id, result } => f
                .debug_struct("Response")
                .field("id", id)
                .field("result", result)
                .finish(),
            Self::Error { id, error } => f
                .debug_struct("Error")
                .field("id", id)
                .field("error", error)
                .finish(),
        }
    }
}

impl JsonRpcMessage {
    /// Builds a JSON-RPC request envelope with typed `params`.
    pub fn request<T: Serialize>(
        id: impl Into<JsonRpcId>,
        method: impl Into<String>,
        params: &T,
    ) -> Result<Self, ProtocolError> {
        let params = serde_json::to_value(params)
            .map_err(|err| ProtocolError::InvalidJson(err.to_string()))?;
        Ok(Self::Request {
            id: id.into(),
            method: method.into(),
            params,
        })
    }

    /// Builds a JSON-RPC notification envelope with typed `params`.
    pub fn notification<T: Serialize>(
        method: impl Into<String>,
        params: &T,
    ) -> Result<Self, ProtocolError> {
        let params = serde_json::to_value(params)
            .map_err(|err| ProtocolError::InvalidJson(err.to_string()))?;
        Ok(Self::Notification {
            method: method.into(),
            params,
        })
    }

    /// Builds a JSON-RPC success response envelope with a typed `result`.
    pub fn response<T: Serialize>(
        id: impl Into<JsonRpcId>,
        result: &T,
    ) -> Result<Self, ProtocolError> {
        let result = serde_json::to_value(result)
            .map_err(|err| ProtocolError::InvalidJson(err.to_string()))?;
        Ok(Self::Response {
            id: id.into(),
            result,
        })
    }

    /// Builds a JSON-RPC error response envelope.
    pub fn error(
        id: Option<JsonRpcId>,
        code: i64,
        message: impl Into<String>,
        data: Option<Value>,
    ) -> Self {
        Self::Error {
            id,
            error: JsonRpcErrorObject {
                code,
                message: message.into(),
                data,
            },
        }
    }
}

impl Serialize for JsonRpcMessage {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Request { id, method, params } => {
                let len = if params.is_null() { 3 } else { 4 };
                let mut map = serializer.serialize_map(Some(len))?;
                map.serialize_entry("jsonrpc", JSONRPC_VERSION)?;
                map.serialize_entry("id", id)?;
                map.serialize_entry("method", method)?;
                if !params.is_null() {
                    map.serialize_entry("params", params)?;
                }
                map.end()
            }
            Self::Notification { method, params } => {
                let len = if params.is_null() { 2 } else { 3 };
                let mut map = serializer.serialize_map(Some(len))?;
                map.serialize_entry("jsonrpc", JSONRPC_VERSION)?;
                map.serialize_entry("method", method)?;
                if !params.is_null() {
                    map.serialize_entry("params", params)?;
                }
                map.end()
            }
            Self::Response { id, result } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("jsonrpc", JSONRPC_VERSION)?;
                map.serialize_entry("id", id)?;
                map.serialize_entry("result", result)?;
                map.end()
            }
            Self::Error { id, error } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("jsonrpc", JSONRPC_VERSION)?;
                map.serialize_entry("id", id)?;
                map.serialize_entry("error", error)?;
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for JsonRpcMessage {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut map = Map::<String, Value>::deserialize(deserializer)?;

        match map.remove("jsonrpc") {
            Some(Value::String(version)) if version == JSONRPC_VERSION => {}
            _ => return Err(D::Error::custom("jsonrpc must be \"2.0\"")),
        }

        let id_field = map.remove("id");
        let method_field = map.remove("method");
        let params_field = map.remove("params");
        let result_field = map.remove("result");
        let error_field = map.remove("error");

        if let Some(method_val) = method_field {
            if result_field.is_some() || error_field.is_some() {
                return Err(D::Error::custom(
                    "JSON-RPC request or notification must not contain result or error",
                ));
            }
            let method = match method_val {
                Value::String(method) if !method.is_empty() => method,
                _ => return Err(D::Error::custom("method must be a non-empty string")),
            };
            let params = params_field.unwrap_or(Value::Null);
            return match id_field {
                None => Ok(Self::Notification { method, params }),
                Some(Value::Null) => Err(D::Error::custom("request id must not be null")),
                Some(id_val) => Ok(Self::Request {
                    id: parse_rpc_id::<D::Error>(id_val)?,
                    method,
                    params,
                }),
            };
        }

        if params_field.is_some() {
            return Err(D::Error::custom(
                "JSON-RPC response must not contain params",
            ));
        }

        match (result_field, error_field) {
            (Some(result), None) => {
                let id_val = id_field.ok_or_else(|| D::Error::missing_field("id"))?;
                if id_val.is_null() {
                    return Err(D::Error::custom("response id must not be null"));
                }
                Ok(Self::Response {
                    id: parse_rpc_id::<D::Error>(id_val)?,
                    result,
                })
            }
            (None, Some(error_val)) => {
                let error: JsonRpcErrorObject =
                    serde_json::from_value(error_val).map_err(D::Error::custom)?;
                let id = match id_field {
                    None | Some(Value::Null) => None,
                    Some(id_val) => Some(parse_rpc_id::<D::Error>(id_val)?),
                };
                Ok(Self::Error { id, error })
            }
            _ => Err(D::Error::custom(
                "JSON-RPC response must contain exactly one of result or error",
            )),
        }
    }
}

fn parse_rpc_id<E: de::Error>(value: Value) -> Result<JsonRpcId, E> {
    match value {
        Value::Number(num) => num
            .as_u64()
            .map(JsonRpcId::Number)
            .ok_or_else(|| E::custom("JSON-RPC numeric id must be an unsigned integer")),
        Value::String(text) => Ok(JsonRpcId::String(text)),
        _ => Err(E::custom("JSON-RPC id must be a string or integer")),
    }
}

fn serialize_zeroizing_string<S: Serializer>(
    value: &Zeroizing<String>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(value.as_str())
}

fn deserialize_zeroizing_string<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Zeroizing<String>, D::Error> {
    String::deserialize(deserializer).map(Zeroizing::new)
}

fn default_heartbeat_interval_secs() -> u64 {
    DEFAULT_HEARTBEAT_INTERVAL_SECS
}

/// Parameters for the `pair.claim` JSON-RPC request.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairClaimParams {
    #[serde(
        serialize_with = "serialize_zeroizing_string",
        deserialize_with = "deserialize_zeroizing_string"
    )]
    pub secret: Zeroizing<String>,
    pub runner_name: String,
    pub platform: String,
    pub arch: String,
    pub version: String,
    pub protocol_versions: Vec<u32>,
}

impl fmt::Debug for PairClaimParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairClaimParams")
            .field("secret", &"<redacted>")
            .field("runner_name", &self.runner_name)
            .field("platform", &self.platform)
            .field("arch", &self.arch)
            .field("version", &self.version)
            .field("protocol_versions", &self.protocol_versions)
            .finish()
    }
}

/// Result returned by the gateway on successful `pair.claim`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairClaimResult {
    pub instance_name: String,
    pub runner_id: String,
    pub state: PairingState,
}

/// Parameters for the `hello` JSON-RPC request sent after connecting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloParams {
    pub runner_id: String,
    pub runner_name: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub protocol_versions: Vec<u32>,
    pub capacity: u32,
}

/// Result returned by the gateway in response to `hello`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WelcomeResult {
    pub protocol_version: u32,
    pub pairing_state: PairingState,
    #[serde(default = "default_heartbeat_interval_secs")]
    pub heartbeat_interval_secs: u64,
    /// Authoritative runner ID assigned by the gateway, used to reconcile a provisional
    /// `PendingClaim` identity after an uncertain `pair.claim` outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_id: Option<String>,
}

/// Parameters for periodic `heartbeat` JSON-RPC requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatParams {
    pub capacity: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Result returned by the gateway in response to `heartbeat`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_state: Option<PairingState>,
}

/// Parameters for the runner-initiated `runner.unpair` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpairParams {
    pub runner_id: String,
}

/// Parameters for the factory-pushed `pairing.updated` JSON-RPC notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingUpdatedParams {
    pub state: PairingState,
}

/// Writes one newline-delimited JSON-RPC frame, enforcing [`MAX_FRAME_BYTES`].
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    message: &JsonRpcMessage,
) -> Result<(), ProtocolError> {
    let mut bytes = Zeroizing::new(
        serde_json::to_vec(message).map_err(|err| ProtocolError::InvalidJson(err.to_string()))?,
    );
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(ProtocolError::FrameTooLarge {
            max: MAX_FRAME_BYTES,
        });
    }
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await?;
    Ok(())
}

/// Reads one newline-delimited JSON-RPC frame, enforcing [`MAX_FRAME_BYTES`] without unbounded
/// buffering. Returns `Ok(None)` on clean EOF between frames.
pub async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<JsonRpcMessage>, ProtocolError> {
    let mut buf = Zeroizing::new(Vec::new());
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err(ProtocolError::UnexpectedEof);
        }

        if let Some(newline_pos) = available.iter().position(|&byte| byte == b'\n') {
            if buf.len() + newline_pos > MAX_FRAME_BYTES {
                return Err(ProtocolError::FrameTooLarge {
                    max: MAX_FRAME_BYTES,
                });
            }
            buf.extend_from_slice(&available[..newline_pos]);
            reader.consume(newline_pos + 1);
            break;
        }

        if buf.len() + available.len() > MAX_FRAME_BYTES {
            return Err(ProtocolError::FrameTooLarge {
                max: MAX_FRAME_BYTES,
            });
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
    }

    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    let message = serde_json::from_slice::<JsonRpcMessage>(&buf)
        .map_err(|err| ProtocolError::InvalidJson(err.to_string()))?;
    Ok(Some(message))
}

#[cfg(test)]
mod tests;
