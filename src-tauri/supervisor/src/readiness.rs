use std::io::{self, BufRead};

use factory_desktop_protocol::{PipeMessage, Read};

use crate::output::{CUT_OFF, read_line};

const MAX_READINESS_BYTES: u64 = 33;

/// What the server says while it starts.
#[derive(Debug, PartialEq)]
pub(crate) enum StartupLine {
    /// It brings the owner's data up to date first.
    Upgrading,
    /// It has checked that there may be a new vault key, and waits for it.
    Key,
    /// It answers on this port.
    Ready(u16),
}

/// Reads one of these lines. If the server says instead that it can't start, that's the error.
pub(crate) fn read_startup_line(output: impl BufRead) -> io::Result<StartupLine> {
    let mut line = Vec::with_capacity(MAX_READINESS_BYTES as usize);
    output
        .take(MAX_READINESS_BYTES)
        .read_until(b'\n', &mut line)?;
    if line.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "The desktop sidecar closed its output without a start-up line.",
        ));
    }

    let startup_error = match line.as_slice() {
        b"error owner\n" => Some(
            "The GitHub App does not match the Factory owner. Restore the original app or rebind the owner.",
        ),
        b"error vault\n" => Some(
            "The credential vault could not be opened. Check the operating system secure store and vault key.",
        ),
        b"error assets\n" => {
            Some("Packaged portal files are missing or invalid. Reinstall the desktop runtime.")
        }
        b"error locked\n" => Some("Another Factory process owns this data directory."),
        b"error too-new\n" => Some("Database from a newer version."),
        b"error too-old\n" => Some("Database too old to upgrade."),
        b"error upgrade\n" => Some("Database upgrade blocked."),
        b"error cleanup\n" => Some("Credential cleanup failed."),
        b"error git\n" => Some("Git is not available."),
        b"error startup\n" => Some(
            "The Factory sidecar could not start. Check the data directory and runtime configuration.",
        ),
        _ => None,
    };
    if let Some(message) = startup_error {
        return Err(io::Error::other(message));
    }
    match line.as_slice() {
        b"upgrading\n" => Ok(StartupLine::Upgrading),
        b"key\n" => Ok(StartupLine::Key),
        line => port(line)
            .map(StartupLine::Ready)
            .ok_or_else(invalid_readiness_error),
    }
}

fn port(line: &[u8]) -> Option<u16> {
    let port = line.strip_prefix(b"ready ")?.strip_suffix(b"\n")?;
    let port = std::str::from_utf8(port).ok()?.parse().ok()?;
    (port != 0 && line == format!("ready {port}\n").as_bytes()).then_some(port)
}

/// Reads the line that follows `ready`. If that isn't a status of version 1, the server isn't the one
/// that comes with this app.
pub(crate) fn read_first_status(output: impl BufRead) -> io::Result<PipeMessage> {
    match read_line(output)? {
        Some(Read::Message(status @ PipeMessage::Status(_))) => Ok(status),
        None | Some(Read::Refused(CUT_OFF)) => Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "The desktop sidecar closed its output before its first status.",
        )),
        Some(Read::Refused(reason)) => Err(no_status_error(reason)),
        Some(_) => Err(no_status_error("another message")),
    }
}

/// The owner only reads that the installation is incomplete, so the reason goes in the log.
pub(crate) fn no_status_error(reason: &str) -> io::Error {
    log::warn!("The server has to begin with a status, but it didn't: {reason}.");
    invalid_readiness_error()
}

pub(crate) fn invalid_readiness_error() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid desktop readiness frame.",
    )
}
