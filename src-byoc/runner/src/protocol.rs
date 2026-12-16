//! Newline-delimited JSON-RPC 2.0 wire types and framing for the `factory-link` runner stream.

use std::{fmt, io};

use factory_link::LinkAddr;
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

/// Maximum `blob.get` chunk size in bytes (256 KiB).
pub const MAX_BLOB_CHUNK_BYTES: usize = 256 * 1024;

/// Default heartbeat interval in seconds when the gateway omits `heartbeatIntervalSecs`.
pub const DEFAULT_HEARTBEAT_INTERVAL_SECS: u64 = 30;

/// Runner capability labels advertised in `hello` and `welcome`.
pub const CAPABILITY_SESSIONS_V1: &str = "sessions.v1";
pub const CAPABILITY_MCP_SHIM_V1: &str = "mcp.shim.v1";

/// JSON-RPC method names exchanged on the runner link.
pub const METHOD_PAIR_CLAIM: &str = "pair.claim";
pub const METHOD_HELLO: &str = "hello";
pub const METHOD_HEARTBEAT: &str = "heartbeat";
pub const METHOD_RUNNER_UNPAIR: &str = "runner.unpair";
pub const METHOD_PAIRING_UPDATED: &str = "pairing.updated";
pub const METHOD_RUNNER_UNPAIRED: &str = "runner.unpaired";

/// Factory -> Runner session & relay RPC method names.
pub const METHOD_LEASE_OFFER: &str = "lease.offer";
pub const METHOD_LEASE_REVOKE: &str = "lease.revoke";
pub const METHOD_QUESTION_ANSWER: &str = "question.answer";
pub const METHOD_TOKEN_ROTATED: &str = "token.rotated";
pub const METHOD_GATEWAY_RELAY_UPDATED: &str = "gateway.relay_updated";

/// Runner -> Factory session RPC method names.
pub const METHOD_LOADOUT_GET: &str = "loadout.get";
pub const METHOD_BLOB_GET: &str = "blob.get";
pub const METHOD_TOKEN_GET: &str = "token.get";
pub const METHOD_SESSION_STATE: &str = "session.state";
pub const METHOD_SESSION_EVENTS: &str = "session.events";
pub const METHOD_USAGE_REPORT: &str = "usage.report";
pub const METHOD_TOOL_CALL: &str = "tool.call";
pub const METHOD_QUESTION_ASK: &str = "question.ask";
pub const METHOD_GIT_PUSHED: &str = "git.pushed";

/// Standard & BYOC JSON-RPC 2.0 error codes.
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL_ERROR: i64 = -32603;
pub const ERR_LEASE_NOT_CURRENT: i64 = -32010;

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

/// Detail codes carried in `-32010 LEASE_NOT_CURRENT` error `data`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeaseNotCurrentDetail {
    Lapsed,
    Revoked,
    Moved,
    EpochStale,
}

/// Structured `data` payload for `-32010 LEASE_NOT_CURRENT` JSON-RPC errors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseNotCurrentErrorData {
    pub code: String,
    pub detail: LeaseNotCurrentDetail,
}

fn value_contains_secret_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map
            .iter()
            .any(|(k, v)| k == "token" || k == "secret" || value_contains_secret_key(v)),
        Value::Array(items) => items.iter().any(value_contains_secret_key),
        _ => false,
    }
}

/// A JSON-RPC 2.0 message multiplexed on the bidirectional runner-link stream.
///
/// [`fmt::Debug`] redacts `params` when `method == METHOD_PAIR_CLAIM` (or when a payload contains
/// `"token"`/`"secret"` keys) and redacts `result` when it looks like a token payload so pairing
/// secrets and minted session tokens never appear in logs or panic/error traces.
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
                if method == METHOD_PAIR_CLAIM || value_contains_secret_key(params) {
                    s.field("params", &"<redacted>");
                } else {
                    s.field("params", params);
                }
                s.finish()
            }
            Self::Notification { method, params } => {
                let mut s = f.debug_struct("Notification");
                s.field("method", method);
                if method == METHOD_PAIR_CLAIM || value_contains_secret_key(params) {
                    s.field("params", &"<redacted>");
                } else {
                    s.field("params", params);
                }
                s.finish()
            }
            Self::Response { id, result } => {
                let mut s = f.debug_struct("Response");
                s.field("id", id);
                if value_contains_secret_key(result) {
                    s.field("result", &"<redacted>");
                } else {
                    s.field("result", result);
                }
                s.finish()
            }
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

    /// Builds a `-32010 LEASE_NOT_CURRENT` JSON-RPC error response envelope.
    pub fn lease_not_current_error(
        id: Option<JsonRpcId>,
        detail: LeaseNotCurrentDetail,
        message: impl Into<String>,
    ) -> Self {
        let data = serde_json::to_value(LeaseNotCurrentErrorData {
            code: "LEASE_NOT_CURRENT".to_owned(),
            detail,
        })
        .ok();
        Self::error(id, ERR_LEASE_NOT_CURRENT, message, data)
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

/// Summary of a lease currently held by the runner on reconnect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeldSessionSummary {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub state: String,
    pub last_acked_seq: u64,
}

/// Parameters for the `hello` JSON-RPC request sent after connecting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloParams {
    pub runner_id: String,
    pub runner_name: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub protocol_versions: Vec<u32>,
    pub capacity: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_sessions: Option<Vec<HeldSessionSummary>>,
}

/// Readopted lease epoch returned by the gateway in [`WelcomeResult`] on reconnect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadoptedSession {
    pub lease_id: String,
    pub epoch: u64,
}

/// Result returned by the gateway in response to `hello`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WelcomeResult {
    pub protocol_version: u32,
    pub pairing_state: PairingState,
    #[serde(default = "default_heartbeat_interval_secs")]
    pub heartbeat_interval_secs: u64,
    /// Authoritative runner ID assigned by the gateway, used to reconcile a provisional
    /// `PendingClaim` identity after an uncertain `pair.claim` outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_addr: Option<LinkAddr>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readopted_sessions: Option<Vec<ReadoptedSession>>,
}

/// Parameters for periodic `heartbeat` JSON-RPC requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeartbeatParams {
    pub capacity: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_sessions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parked_sessions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_available: Option<bool>,
}

/// Result returned by the gateway in response to `heartbeat`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeartbeatResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_state: Option<PairingState>,
}

/// Parameters for the runner-initiated `runner.unpair` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnpairParams {
    pub runner_id: String,
}

/// Parameters for the factory-pushed `pairing.updated` JSON-RPC notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairingUpdatedParams {
    pub state: PairingState,
}

/// Simple `{ "ok": true }` result envelope shared across acknowledgement RPCs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OkResult {
    pub ok: bool,
}

/// Git commit author identity carried in `lease.offer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitAuthor {
    pub name: String,
    pub email: String,
}

/// Parameters for the factory-initiated `lease.offer` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseOfferParams {
    pub lease_id: String,
    pub epoch: u64,
    pub run_id: String,
    pub session_id: String,
    pub role: String,
    pub pass_kind: String,
    pub repo_url: String,
    pub default_branch: String,
    pub branch_name: String,
    pub base_sha: String,
    #[serde(default)]
    pub expected_head_sha: Option<String>,
    pub head_must_exist: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_write_prefixes: Option<Vec<String>>,
    pub model: String,
    pub reasoning_effort: String,
    pub instructions: String,
    pub prompt: String,
    pub loadout_digest: String,
    pub author: CommitAuthor,
    pub commit_message: String,
    pub push_branch: bool,
    pub timeout_secs: u64,
}

/// Result returned by the runner in response to `lease.offer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseOfferResult {
    pub accepted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl LeaseOfferResult {
    pub fn accept() -> Self {
        Self {
            accepted: true,
            reason: None,
        }
    }

    pub fn decline(reason: impl Into<String>) -> Self {
        Self {
            accepted: false,
            reason: Some(reason.into()),
        }
    }
}

/// Parameters for the factory-initiated `lease.revoke` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseRevokeParams {
    pub lease_id: String,
    pub epoch: u64,
    pub reason: String,
}

/// Parameters for the factory-initiated `question.answer` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionAnswerParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub question_id: String,
    pub answer: String,
}

/// Kind of token rotated in `token.rotated`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenRotatedKind {
    Copilot,
}

/// Parameters for the factory-pushed `token.rotated` JSON-RPC notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenRotatedParams {
    pub kind: TokenRotatedKind,
}

/// Parameters for the factory-pushed `gateway.relay_updated` JSON-RPC notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GatewayRelayUpdatedParams {
    pub relay: Option<String>,
}

/// Parameters for the runner-initiated `loadout.get` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadoutGetParams {
    pub lease_id: String,
    pub epoch: u64,
    pub loadout_digest: String,
}

/// Pinned skill/plugin file entry inside [`LoadoutManifest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadoutFileEntry {
    pub path: String,
    pub sha256: String,
    pub size: u64,
    pub mode: String,
}

/// Pinned MCP tool definition inside [`LoadoutManifest`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadoutMcpToolEntry {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub schema_hash: String,
}

/// Pinned loadout manifest returned by `loadout.get` (never carries secrets).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadoutManifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    pub files: Vec<LoadoutFileEntry>,
    pub mcp_tools: Vec<LoadoutMcpToolEntry>,
    pub builtin_tools: Vec<String>,
}

/// Result returned by the factory in response to `loadout.get`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadoutGetResult {
    pub digest: String,
    pub manifest: LoadoutManifest,
}

/// Parameters for the runner-initiated `blob.get` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlobGetParams {
    pub lease_id: String,
    pub epoch: u64,
    pub sha256: String,
    pub offset: u64,
    pub length: u32,
}

/// Result returned by the factory in response to `blob.get`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlobGetResult {
    pub data_base64: String,
    pub total_size: u64,
    pub eof: bool,
}

/// Kind of token requested via `token.get`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenKind {
    Copilot,
    Repository,
}

/// Optional purpose qualifier for `token.get`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenPurpose {
    Initial,
    Refresh,
    Clone,
    Push,
}

/// Parameters for the runner-initiated `token.get` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenGetParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub kind: TokenKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<TokenPurpose>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
}

/// Result returned by the factory in response to `token.get`.
///
/// Holds the minted token inside [`Zeroizing`] and redacts it in [`fmt::Debug`].
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenGetResult {
    #[serde(
        serialize_with = "serialize_zeroizing_string",
        deserialize_with = "deserialize_zeroizing_string"
    )]
    pub token: Zeroizing<String>,
    pub expires_in_secs: u64,
}

impl fmt::Debug for TokenGetResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenGetResult")
            .field("token", &"<redacted>")
            .field("expires_in_secs", &self.expires_in_secs)
            .finish()
    }
}

/// Parameters for the runner-initiated `session.state` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionStateParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

/// Single ordered event entry inside [`SessionEventsParams`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEventItem {
    pub seq: u64,
    pub kind: String,
    pub payload: Value,
    pub occurred_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sdk_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_event_id: Option<String>,
}

/// Parameters for the runner-initiated `session.events` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEventsParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub events: Vec<SessionEventItem>,
}

/// Result returned by the factory in response to `session.events`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEventsResult {
    pub acked_seq: u64,
}

/// Origin of usage metrics reported via `usage.report`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageSource {
    Sdk,
}

/// Parameters for the runner-initiated `usage.report` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageReportParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_credits: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub premium_requests: Option<u64>,
    pub source: UsageSource,
}

/// Parameters for the runner-initiated `tool.call` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolCallParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub call_id: String,
    pub tool: String,
    pub arguments: Value,
}

/// Outcome classification returned by the factory MCP gateway for `tool.call`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallOutcome {
    Ok,
    ToolError,
    Refused,
    Failed,
}

/// Reference to an oversized tool result held in factory memory for `blob.get` retrieval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolCallResultBlob {
    pub sha256: String,
    pub size: u64,
}

/// Result returned by the factory in response to `tool.call`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolCallResult {
    pub call_id: String,
    pub outcome: ToolCallOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_blob: Option<ToolCallResultBlob>,
}

/// Parameters for the runner-initiated `question.ask` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionAskParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub question_id: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
}

/// File entry reported by `git.pushed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitChangedFile {
    pub path: String,
    pub status: String,
}

/// Parameters for the runner-initiated `git.pushed` JSON-RPC request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitPushedParams {
    pub lease_id: String,
    pub epoch: u64,
    pub session_id: String,
    pub branch: String,
    pub base_sha: String,
    pub head_sha: String,
    pub changed_files: Vec<GitChangedFile>,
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
