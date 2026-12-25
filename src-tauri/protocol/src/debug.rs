//! What `{:?}` shows of the types that can hold a title, a name, an address or a path. It ends up in
//! logs and in the messages of panics, so it has only types and counts. `..` stands for the rest.
//!
//! A field that isn't named here stays hidden, so a new one can't show a text by accident.

use std::fmt;

use super::{Ended, PageEvent, PortalPath, Reveal, SettingsView, Status, UpdateStart, WaitingItem};

impl fmt::Debug for Status {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Status")
            .field("signed_in", &self.signed_in)
            .field("waiting", &self.waiting)
            .field("waiting_total", &self.waiting_total)
            .field("in_progress", &self.in_progress)
            .field("local_sessions", &self.local_sessions)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for WaitingItem {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WaitingItem")
            .field("kind", &self.kind)
            .field("decision", &self.decision)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for Ended {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Ended")
            .field("kind", &self.kind)
            .field("outcome", &self.outcome)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for PageEvent {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Host { platform } => write!(formatter, "Host {{ platform: {platform:?} }}"),
            Self::Open { .. } => formatter.write_str("Open { .. }"),
            Self::Saved { .. } => formatter.write_str("Saved { .. }"),
            Self::SaveFailed { .. } => formatter.write_str("SaveFailed { .. }"),
            Self::Server {} => formatter.write_str("Server"),
            Self::Command { name } => write!(formatter, "Command {{ name: {name:?} }}"),
        }
    }
}

impl fmt::Debug for SettingsView {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SettingsView")
            .field("notify_waiting", &self.notify_waiting)
            .field("notify_failed", &self.notify_failed)
            .field("notify_finished", &self.notify_finished)
            .field("start_at_login", &self.start_at_login)
            .field("keep_awake", &self.keep_awake)
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for Reveal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Workspace { .. } => "Workspace { .. }",
            Self::Saved { .. } => "Saved { .. }",
            Self::Data {} => "Data",
            Self::Logs {} => "Logs",
        })
    }
}

impl fmt::Debug for UpdateStart {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("UpdateStart { .. }")
    }
}

impl fmt::Debug for PortalPath {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("PortalPath(..)")
    }
}
