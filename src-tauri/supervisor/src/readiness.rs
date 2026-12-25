use std::io::{self, BufRead};

use factory_desktop_protocol::{PipeMessage, Read};

use crate::output::{CUT_OFF, read_line};

const MAX_READINESS_BYTES: u64 = 33;

fn read_startup_line(output: impl BufRead) -> io::Result<Vec<u8>> {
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
    Ok(line)
}

pub(crate) fn read_key_request(output: impl BufRead) -> io::Result<()> {
    if read_startup_line(output)? != b"key\n" {
        return Err(invalid_readiness_error());
    }
    Ok(())
}

pub(crate) fn read_ready(output: impl BufRead) -> io::Result<u16> {
    let line = read_startup_line(output)?;
    let port = line
        .strip_prefix(b"ready ")
        .and_then(|value| value.strip_suffix(b"\n"))
        .and_then(|value| std::str::from_utf8(value).ok())
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|value| *value != 0 && line == format!("ready {value}\n").as_bytes());
    port.ok_or_else(invalid_readiness_error)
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

fn invalid_readiness_error() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid desktop readiness frame.",
    )
}
