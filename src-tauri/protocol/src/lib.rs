//! The desktop app's messages in Rust. `src/shared/core/desktop.ts` defines them and says what
//! each one is for. The tests of both languages read the samples beside it.
//!
//! Derive `Debug` only for a type that can't hold a title, a name, an address or a path. The others
//! have theirs in `debug.rs`, which leaves those out.

use std::mem;

use serde::{
    Deserialize, Deserializer, Serialize,
    de::{DeserializeOwned, Error},
};
use serde_json::Value;

mod debug;

/// Version of the contract, not of the app.
pub const VERSION: u64 = 1;

/// Maximum bytes in one line of the server's output pipe, including its line break. Whoever reads
/// the pipe has to enforce it, before a longer line fills the memory.
pub const MAX_LINE_BYTES: usize = 256 * 1024;

/// What came of reading one message. A reader skips everything but `Message`, and carries on.
#[derive(Debug, Clone, PartialEq)]
pub enum Read<T> {
    Message(T),
    /// The name of a type that isn't known here. A later version 1 can add types. It's the sender's
    /// own text, at any length, so escape and shorten it before it goes in a log.
    Unknown(String),
    /// Why it isn't a message. This text can go in a log, because it never quotes what it refuses.
    Refused(&'static str),
}

/// The messages of one channel, as an enum tagged with `type` and `data`.
///
/// A message without data still needs braces, like `Quit {}`, because serde would write a plain
/// `Quit` without its `data`. A field that can be missing is an `Option` with
/// `skip_serializing_if`, as in [`SettingsChange`]. Without that, `write` would send a `null`,
/// which the contract doesn't have.
pub trait Message: Serialize + DeserializeOwned {
    /// Every `type` in the enum. It tells a type that isn't known here from a broken message.
    const TYPES: &'static [&'static str];
}

/// Reads one message. It ignores fields it doesn't know, because a later version 1 can add them.
///
/// The caller has to limit the size, because reading can take over a hundred times as much memory.
pub fn read<T: Message>(bytes: &[u8]) -> Read<T> {
    let Ok(message @ Value::Object(_)) = serde_json::from_slice(bytes) else {
        return Read::Refused("not a JSON object");
    };
    // The version comes first, because another one can have another outer shape.
    if message["v"].as_u64() != Some(VERSION) {
        return Read::Refused("unsupported version");
    }
    let Some(name) = message["type"].as_str() else {
        return Read::Refused("no type");
    };
    if !message["data"].is_object() {
        return Read::Refused("no data object");
    }
    if !T::TYPES.contains(&name) {
        return Read::Unknown(name.to_owned());
    }
    if let Ok(known) = T::deserialize(&message)
        && let Ok(written) = serde_json::to_value(&known)
        && has_same_shape(&written, &message)
    {
        Read::Message(known)
    } else {
        // Serde's own error quotes the message.
        Read::Refused("data doesn't fit its type")
    }
}

/// Whether everything that's in both `known` and `sent` has the same shape.
///
/// Serde is more lenient than the contract. By position, it fills a struct from an array and takes
/// a number for a listed value. It also takes `{"in":null}` for `"in"`. A field that `sent` lacks
/// is an optional one, because serde refuses a message without a required one.
fn has_same_shape(known: &Value, sent: &Value) -> bool {
    match (known, sent) {
        (Value::Object(known), Value::Object(sent)) => known.iter().all(|(name, field)| {
            sent.get(name)
                .is_none_or(|sent| has_same_shape(field, sent))
        }),
        (Value::Array(known), Value::Array(sent)) => known
            .iter()
            .zip(sent)
            .all(|(entry, sent)| has_same_shape(entry, sent)),
        // The values can differ: an unknown kind reads as `other`.
        _ => mem::discriminant(known) == mem::discriminant(sent),
    }
}

/// Writes one message as JSON: `v`, `type` and `data` in that order, without a line break.
pub fn write<T: Message>(message: &T) -> String {
    #[derive(Serialize)]
    struct Envelope<'a, T> {
        v: u64,
        #[serde(flatten)]
        message: &'a T,
    }

    serde_json::to_string(&Envelope {
        v: VERSION,
        message,
    })
    .expect("a message holds nothing that JSON can't")
}

/// Server to app: lines on the server's output pipe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum PipeMessage {
    Status(Status),
    Ended(Ended),
}

impl Message for PipeMessage {
    const TYPES: &'static [&'static str] = &["status", "ended"];
}

/// Server to app: actions that the server approved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data")]
pub enum Action {
    #[serde(rename = "settings.read")]
    SettingsRead {},
    #[serde(rename = "settings.write")]
    SettingsWrite(SettingsChange),
    #[serde(rename = "reveal")]
    Reveal(Reveal),
    #[serde(rename = "update.read")]
    UpdateRead {},
    #[serde(rename = "update.start")]
    UpdateStart(UpdateStart),
}

impl Message for Action {
    const TYPES: &'static [&'static str] = &[
        "settings.read",
        "settings.write",
        "reveal",
        "update.read",
        "update.start",
    ];
}

/// Page to app: requests that the app handles itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum WindowRequest {
    Zoom { step: ZoomStep },
    Quit {},
}

impl Message for WindowRequest {
    const TYPES: &'static [&'static str] = &["zoom", "quit"];
}

/// App to page: results of an action or a window request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum Reply {
    Settings(SettingsView),
    Zoomed { percent: u16 },
    Update(UpdateView),
    Done {},
}

impl Message for Reply {
    const TYPES: &'static [&'static str] = &["settings", "zoomed", "update", "done"];
}

/// App to page: events.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum PageEvent {
    Host {
        platform: Platform,
    },
    Open {
        href: PortalPath,
    },
    Saved {
        id: String,
        name: String,
        folder: String,
    },
    SaveFailed {
        name: String,
    },
    /// The server has stopped, or it's back.
    Server {},
    Command {
        name: PageCommand,
    },
}

impl Message for PageEvent {
    const TYPES: &'static [&'static str] =
        &["host", "open", "saved", "saveFailed", "server", "command"];
}

/// Page to app: its answer when the app asks about unsaved work before quitting.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum Answer {
    Drafts { unsaved: bool },
}

impl Message for Answer {
    const TYPES: &'static [&'static str] = &["drafts"];
}

/// What the tray, the badge and the window title show.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub signed_in: bool,
    pub waiting: Vec<WaitingItem>,
    pub waiting_total: u32,
    pub in_progress: u32,
    pub local_sessions: u32,
}

/// One thing that waits for the owner.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitingItem {
    pub id: String,
    pub kind: ItemKind,
    pub decision: bool,
    pub label: String,
    pub title: String,
    pub place: String,
    pub href: PortalPath,
    pub list_href: PortalPath,
}

/// Something that has just ended.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ended {
    pub id: String,
    pub kind: ItemKind,
    pub outcome: Outcome,
    pub label: String,
    pub title: String,
    pub place: String,
    pub href: PortalPath,
}

/// What an item is. The list is open: an unknown kind reads as `Other`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemKind {
    Run,
    Job,
    Discussion,
    #[serde(other)]
    Other,
}

/// How something ended. The list is open: an unknown outcome reads as `Finished`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Failed,
    #[serde(other)]
    Finished,
}

/// The settings to change. The others stay as they are.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsChange {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notify_waiting: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notify_failed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notify_finished: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_at_login: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_awake: Option<bool>,
}

/// The app's settings, with its version and data folder.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub notify_waiting: bool,
    pub notify_failed: bool,
    pub notify_finished: bool,
    pub start_at_login: bool,
    pub keep_awake: bool,
    pub version: String,
    pub data_folder: String,
}

/// What to show in the system's file manager. A saved file is named by the ID that the app gave
/// the page.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "target", rename_all = "camelCase")]
pub enum Reveal {
    Workspace { path: String },
    Saved { id: String },
    Data {},
    Logs {},
}

/// The release that the owner asked to install. The server only asks for the one it offers.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateStart {
    pub version: String,
}

/// Where the app is with installing an update.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateView {
    pub state: UpdateState,
    #[serde(deserialize_with = "percent")]
    pub percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<UpdateReason>,
}

/// Reads a percentage, and refuses a number that no percentage is.
fn percent<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u8, D::Error> {
    match u8::deserialize(deserializer)? {
        number @ 0..=100 => Ok(number),
        _ => Err(D::Error::custom("not a percentage")),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateState {
    Idle,
    Downloading,
    Asking,
    Installing,
    Failed,
}

/// Why the app can't install an update, or why an installation failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateReason {
    Unsupported,
    Space,
    Download,
    Signature,
    Install,
    Offered,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ZoomStep {
    In,
    Out,
    Reset,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Platform {
    Windows,
    Macos,
    Linux,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PageCommand {
    Back,
    Forward,
    Reload,
    Find,
}

/// A path on the portal's own address.
///
/// It has one leading slash, because `//host` and `/\host` leave the portal. It has no control
/// characters, because browsers drop tabs and line breaks, which turns `/<tab>/host` into `//host`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct PortalPath(String);

impl PortalPath {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for PortalPath {
    type Error = &'static str;

    fn try_from(path: String) -> Result<Self, Self::Error> {
        match path.strip_prefix('/') {
            Some(rest) if !rest.starts_with(['/', '\\']) && !rest.contains(char::is_control) => {
                Ok(Self(path))
            }
            _ => Err("not a path on the portal"),
        }
    }
}

#[cfg(test)]
mod tests;
