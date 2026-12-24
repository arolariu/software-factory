use std::io::{self, BufRead, BufReader, Read};

const MAX_READINESS_BYTES: u64 = 33;

fn read_startup_line(output: impl Read) -> io::Result<Vec<u8>> {
    let mut line = Vec::with_capacity(MAX_READINESS_BYTES as usize);
    BufReader::new(output.take(MAX_READINESS_BYTES)).read_until(b'\n', &mut line)?;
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
        b"error upgrade\n" => Some("Database upgrade blocked."),
        b"error cleanup\n" => Some("Credential cleanup failed."),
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

pub(crate) fn read_key_request(output: impl Read) -> io::Result<()> {
    if read_startup_line(output)? != b"key\n" {
        return Err(invalid_readiness_error());
    }
    Ok(())
}

pub(crate) fn read_ready(output: impl Read) -> io::Result<u16> {
    let line = read_startup_line(output)?;
    let port = line
        .strip_prefix(b"ready ")
        .and_then(|value| value.strip_suffix(b"\n"))
        .and_then(|value| std::str::from_utf8(value).ok())
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|value| *value != 0 && line == format!("ready {value}\n").as_bytes());
    port.ok_or_else(invalid_readiness_error)
}

fn invalid_readiness_error() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid desktop readiness frame.",
    )
}
